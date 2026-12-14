BEGIN;
SET LOCAL lock_timeout = '5s';

-- Non-posting links. Never rewrite a sale, a journal, or a historical shift.
CREATE TABLE treasury.receipt_allocation (
  id uuid PRIMARY KEY DEFAULT platform.uuid_v7(),
  receipt_id uuid NOT NULL REFERENCES treasury.transaction(id),
  invoice_id uuid NOT NULL REFERENCES sales.invoice(id),
  amount platform.money NOT NULL CHECK (amount > 0),
  actor_id uuid NOT NULL REFERENCES identity.app_user(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX receipt_allocation_source ON treasury.receipt_allocation(receipt_id);
CREATE INDEX receipt_allocation_sale ON treasury.receipt_allocation(invoice_id);

CREATE VIEW treasury.customer_receipt_source AS
SELECT t.id,t.number,t.branch_id,t.party_id,t.amount,t.occurred_at,t.ref_no,t.to_account_id,
  t.amount-coalesce((SELECT sum(a.amount) FROM treasury.receipt_allocation a WHERE a.receipt_id=t.id),0) AS available
FROM treasury.transaction t JOIN ledger.journal_entry e ON e.id=t.entry_id
WHERE t.purpose='customer_receipt' AND t.status='posted' AND t.party_type='customer'
  AND e.ref_type='treasury_transaction' AND e.ref_id=t.id AND e.branch_id=t.branch_id
  AND e.reverses_id IS NULL AND e.status<>'draft' AND NOT EXISTS (SELECT FROM ledger.journal_entry r WHERE r.reverses_id=e.id);

CREATE FUNCTION sales.receipt_allocated(p_invoice uuid) RETURNS numeric
LANGUAGE sql STABLE STRICT AS $$
  SELECT coalesce(sum(a.amount),0) FROM treasury.receipt_allocation a WHERE a.invoice_id=p_invoice
$$;

-- Each physical member of an exchange owns its own debt and refund ceiling.
CREATE VIEW sales.credit_balance AS
SELECT i.id,coalesce(e.receipt_root_id,i.id) AS root_id,i.customer_id,i.branch_id,
       greatest(0,i.payable_amount-i.paid_amount-coalesce(e.transfer_amount,0)
         -coalesce((SELECT sum(r.receivable_applied) FROM sales.sale_return r
           WHERE r.invoice_id=i.id AND r.status='posted'),0)-sales.receipt_allocated(i.id)) AS due
FROM sales.invoice i LEFT JOIN sales.exchange e ON e.replacement_invoice_id=i.id
WHERE i.status IN ('finalized','paid','partially_returned','returned') AND i.customer_id IS NOT NULL
  AND NOT EXISTS (SELECT FROM sales.invoice_archive ar WHERE ar.invoice_id=coalesce(e.receipt_root_id,i.id));

CREATE FUNCTION treasury.check_receipt_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  src treasury.customer_receipt_source%ROWTYPE;
  sale sales.credit_balance%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'ارتباط ثبت‌شده قابل تغییر نیست.'; END IF;
  PERFORM FROM treasury.transaction WHERE id=NEW.receipt_id FOR UPDATE;
  PERFORM FROM sales.invoice WHERE id=NEW.invoice_id FOR UPDATE;
  SELECT * INTO src FROM treasury.customer_receipt_source WHERE id=NEW.receipt_id;
  SELECT * INTO sale FROM sales.credit_balance WHERE id=NEW.invoice_id;
  IF sale.id IS NULL OR src.id IS NULL OR src.branch_id<>sale.branch_id OR src.party_id<>sale.customer_id
     OR NEW.amount>sale.due OR NEW.amount>src.available THEN
    RAISE EXCEPTION 'مشتری، شعبه یا ماندهٔ رسید و فاکتور سازگار نیست.';
  END IF;
  IF NEW.actor_id IS DISTINCT FROM platform.current_actor() THEN RAISE EXCEPTION 'ثبت‌کننده معتبر نیست.'; END IF;
  PERFORM platform.audit('treasury.receipt_allocate','treasury_transaction',src.id::text,
    jsonb_build_object('invoice',sale.id,'amount',NEW.amount,'allocation',NEW.id),NEW.actor_id,NULL);
  RETURN NEW;
END $$;
CREATE TRIGGER validate_receipt_allocation BEFORE INSERT OR UPDATE OR DELETE ON treasury.receipt_allocation
  FOR EACH ROW EXECUTE FUNCTION treasury.check_receipt_allocation();

-- A journal reversal and a concurrent allocation must serialize on the same receipt.
CREATE FUNCTION treasury.guard_allocated_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  receipt uuid;
BEGIN
  IF TG_TABLE_SCHEMA='ledger' THEN
    SELECT id INTO receipt FROM treasury.transaction WHERE entry_id=NEW.reverses_id FOR UPDATE;
  ELSE
    receipt:=OLD.id;
  END IF;
  IF EXISTS (SELECT FROM treasury.receipt_allocation WHERE receipt_id=receipt) THEN
    RAISE EXCEPTION 'این دریافت به فاکتور وصل شده است و تغییر مستقیم آن مجاز نیست.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER linked_receipt_guard BEFORE UPDATE OF status,amount,party_id,party_type,purpose,branch_id,to_account_id,entry_id
  ON treasury.transaction FOR EACH ROW EXECUTE FUNCTION treasury.guard_allocated_receipt();
CREATE TRIGGER linked_reversal_guard BEFORE INSERT OR UPDATE OF reverses_id ON ledger.journal_entry
  FOR EACH ROW WHEN (NEW.reverses_id IS NOT NULL) EXECUTE FUNCTION treasury.guard_allocated_receipt();

CREATE FUNCTION treasury.allocate_receipt(p_receipt uuid, p_branch uuid, p_customer uuid,
  p_expected numeric, p_items jsonb, p_actor uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  item record;
  part record;
  left_to_apply numeric;
  matched numeric;
BEGIN
  PERFORM FROM treasury.transaction WHERE id=p_receipt AND branch_id=p_branch AND party_id=p_customer FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM treasury.customer_receipt_source WHERE id=p_receipt AND available=p_expected)
    THEN RAISE EXCEPTION 'ماندهٔ رسید تغییر کرده یا رسید در دسترس نیست. اطلاعات را تازه کنید.'; END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100
    THEN RAISE EXCEPTION 'فاکتور را انتخاب کنید.'; END IF;
  IF (SELECT count(DISTINCT x."invoiceId") FROM jsonb_to_recordset(p_items) x("invoiceId" uuid))<>jsonb_array_length(p_items)
    THEN RAISE EXCEPTION 'فاکتور تکراری یا نامعتبر است.'; END IF;

  -- Lock roots in a stable order before inspecting the current exchange membership.
  PERFORM i.id FROM sales.invoice i JOIN jsonb_to_recordset(p_items) x("invoiceId" uuid) ON i.id=x."invoiceId"
    WHERE i.branch_id=p_branch AND i.customer_id=p_customer ORDER BY i.id FOR UPDATE OF i;
  FOR item IN SELECT * FROM jsonb_to_recordset(p_items) x("invoiceId" uuid,amount numeric,"expectedDue" numeric) ORDER BY x."invoiceId" LOOP
    left_to_apply:=item.amount;
    IF item.amount IS NULL OR item.amount<=0 OR item.amount<>trunc(item.amount)
       OR NOT EXISTS (SELECT FROM sales.credit_balance WHERE id=item."invoiceId" AND root_id=id
           AND branch_id=p_branch AND customer_id=p_customer)
      THEN RAISE EXCEPTION 'مبلغ یا فاکتور معتبر نیست.'; END IF;
    PERFORM i.id FROM sales.invoice i JOIN sales.credit_balance b ON i.id=b.id
     WHERE b.root_id=item."invoiceId" ORDER BY i.id FOR UPDATE OF i;
    IF item."expectedDue" IS DISTINCT FROM (SELECT sum(due) FROM sales.credit_balance
        WHERE root_id=item."invoiceId" AND branch_id=p_branch AND customer_id=p_customer) THEN
      RAISE EXCEPTION 'ماندهٔ فاکتور تغییر کرده است. پیش از دریافت دوباره مانده را بررسی کنید.';
    END IF;
    FOR part IN SELECT id,due FROM sales.credit_balance WHERE root_id=item."invoiceId" AND due>0
         AND branch_id=p_branch AND customer_id=p_customer ORDER BY (id=root_id) DESC,id LOOP
      matched:=least(left_to_apply,part.due);
      INSERT INTO treasury.receipt_allocation(receipt_id,invoice_id,amount,actor_id)
        VALUES(p_receipt,part.id,matched,p_actor);
      left_to_apply:=left_to_apply-matched;
      EXIT WHEN left_to_apply=0;
    END LOOP;
    IF left_to_apply<>0 THEN RAISE EXCEPTION 'مبلغ از ماندهٔ فاکتور بیشتر است. مانده را دوباره بررسی کنید.'; END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION sales.exchanged_receipt_totals(p_root uuid) RETURNS TABLE(payable numeric, received numeric, due numeric, shipping numeric)
    LANGUAGE sql STABLE STRICT
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT sum(i.payable_amount-r.value),sum(p.amount+sales.receipt_allocated(i.id)-r.refunds),
    sum(greatest(i.payable_amount-i.paid_amount-sales.exchange_in(i.id)-sales.receipt_allocated(i.id)-r.debt,0)),
    sum(i.shipping_amount-r.shipping)
  FROM sales.receipt_members(p_root) member JOIN sales.invoice i ON i.id=member.id
  CROSS JOIN LATERAL (SELECT coalesce(sum(net_amount+tax_amount+shipping_amount),0) AS value,
    coalesce(sum(receivable_applied),0) AS debt,coalesce(sum(refund_amount),0) AS refunds,
    coalesce(sum(shipping_amount),0) AS shipping FROM sales.sale_return WHERE invoice_id=i.id AND status='posted') r
  CROSS JOIN LATERAL (SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) amount
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
    WHERE p.invoice_id=i.id AND m.kind<>'credit' AND p.status IN ('succeeded','settled','reconciled')) p
  HAVING count(*)>0
$$;

CREATE OR REPLACE FUNCTION sales.post_return(p_return uuid, p_user uuid DEFAULT NULL::uuid) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
  r            sales.sale_return%ROWTYPE;
  inv          sales.invoice%ROWTYPE;
  v_line       record;
  v_net        platform.money := 0;
  v_tax        platform.money := 0;
  v_cogs       platform.money := 0;
  v_fy         smallint;
  v_no         text;
  v_remaining  platform.qty;
  v_line_cogs  platform.money;
  kept sales.exchange_retained_line%ROWTYPE;
  moved_qty platform.qty;
  moved_cost platform.money;
  v_credit_total   platform.money;
  v_received       platform.money;
  v_refunded_before platform.money;
  v_returned_before platform.money;
  v_refund_paid    platform.money;
  v_outstanding    platform.money;
  v_recv           platform.money;
  v_cust_credit    platform.money;
  payout_legs jsonb;
  v_exchange sales.exchange%ROWTYPE;
  v_transfer numeric := 0;
  v_funds numeric;
BEGIN
  SELECT * INTO r FROM sales.sale_return WHERE id = p_return FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'برگ مرجوعی یافت نشد'; END IF;
  IF r.status = 'posted' THEN RETURN r.number; END IF;
  IF r.status = 'cancelled' THEN RAISE EXCEPTION 'برگ مرجوعی باطل‌شده ثبت نمی‌شود'; END IF;

  SELECT * INTO inv FROM sales.invoice WHERE id = r.invoice_id FOR UPDATE;
  IF inv.status NOT IN ('finalized','paid','partially_returned') THEN
    RAISE EXCEPTION 'فاکتور % در وضعیت قابل مرجوعی نیست (%)', sales.invoice_display_number(inv.id), inv.status;
  END IF;

  SELECT * INTO v_exchange FROM sales.exchange WHERE return_id=p_return;
  IF r.kind='exchange' AND v_exchange.id IS NULL THEN RAISE EXCEPTION 'تعویض بدون پیوند تسویه ثبت نمی‌شود'; END IF;

  FOR v_line IN
    SELECT rl.id, rl.invoice_line_id, rl.qty, rl.restock, rl.condition,
           il.variation_id, il.unit_cost, il.unit_price, il.qty AS sold_qty,
           il.returned_qty, il.discount_amount, il.tax_amount, il.net_amount,
           il.cogs_amount AS sold_cogs
      FROM sales.sale_return_line rl
      JOIN sales.invoice_line il ON il.id = rl.invoice_line_id
     WHERE rl.return_id = p_return
     ORDER BY il.variation_id,il.id
       FOR UPDATE OF il
  LOOP
    v_remaining := v_line.sold_qty - v_line.returned_qty;
    IF v_line.qty > v_remaining THEN
      RAISE EXCEPTION
        'تعداد مرجوعی بیش از باقی‌مانده سطر است: درخواست %، باقی‌مانده %',
        v_line.qty, v_remaining;
    END IF;

    -- بهای بازگشت نسبتی از بهای همان فروش است، نه میانگین جاری انبار.
    -- برگشت کامل، دقیقاً همان مبلغی را برمی‌گرداند که خارج شده بود.
    -- Cumulative rounding allocates each part once, even when an earlier
    -- return was not restocked (its cost remains an expense).
    v_line_cogs := round(v_line.sold_cogs*(v_line.returned_qty+v_line.qty)/v_line.sold_qty)
                   - round(v_line.sold_cogs*v_line.returned_qty/v_line.sold_qty);

    moved_qty := v_line.qty;
    moved_cost := v_line_cogs;
    IF v_exchange.id IS NOT NULL THEN
      SELECT * INTO kept FROM sales.exchange_retained_line WHERE return_line_id=v_line.id;
      IF FOUND THEN
        IF kept.exchange_id<>v_exchange.id OR kept.variation_id<>v_line.variation_id OR
           kept.qty>v_line.qty OR NOT v_line.restock OR v_line.condition<>'sellable' OR
           r.warehouse_id<>(SELECT warehouse_id FROM sales.invoice WHERE id=v_exchange.replacement_invoice_id) THEN
          RAISE EXCEPTION 'قلم نگه‌داشته‌شده با کالا و انبار اصلاحیه تطابق ندارد';
        END IF;
        kept.cost := round(v_line_cogs * kept.qty / v_line.qty);
        UPDATE sales.exchange_retained_line SET cost=kept.cost WHERE return_line_id=v_line.id;
        moved_qty := moved_qty - kept.qty;
        moved_cost := moved_cost - kept.cost;
      END IF;
    END IF;
    IF moved_qty > 0 AND v_line.restock THEN
      PERFORM inventory.apply_movement(
        p_variation   => v_line.variation_id,
        p_warehouse   => CASE WHEN v_line.condition = 'defective'
                              THEN (SELECT id FROM inventory.warehouse
                                     WHERE branch_id = r.branch_id AND kind = 'defective' LIMIT 1)
                              ELSE r.warehouse_id END,
        p_qty         => moved_qty,
        p_kind        => 'sale_return',
        p_ref_type    => 'sale_return',
        p_ref_id      => p_return,
        p_user        => p_user,
        p_unit_cost   => round(moved_cost / moved_qty),
        p_occurred_at => r.occurred_at,
        p_value_delta => moved_cost);
    ELSIF NOT v_line.restock THEN
      v_line_cogs := 0;
    END IF;

    UPDATE sales.sale_return_line
       SET unit_price  = v_line.unit_price,
           net_amount  = round(v_line.net_amount*(v_line.returned_qty+v_line.qty)/v_line.sold_qty)-coalesce((
             SELECT sum(x.net_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id=x.return_id
              WHERE x.invoice_line_id=v_line.invoice_line_id AND y.status='posted'),0),
           tax_amount  = round(v_line.tax_amount*(v_line.returned_qty+v_line.qty)/v_line.sold_qty)-coalesce((
             SELECT sum(x.tax_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id=x.return_id
              WHERE x.invoice_line_id=v_line.invoice_line_id AND y.status='posted'),0),
           unit_cost   = v_line.unit_cost,
           cogs_amount = v_line_cogs
     WHERE id = v_line.id;

    UPDATE sales.invoice_line
       SET returned_qty = returned_qty + v_line.qty
     WHERE id = v_line.invoice_line_id;
  END LOOP;

  SELECT coalesce(sum(net_amount),0), coalesce(sum(tax_amount),0),
         coalesce(sum(cogs_amount),0)
    INTO v_net, v_tax, v_cogs
    FROM sales.sale_return_line WHERE return_id = p_return;

  IF r.shipping_amount+coalesce((SELECT sum(shipping_amount) FROM sales.sale_return
       WHERE invoice_id=inv.id AND status='posted'),0)>inv.shipping_amount THEN
    RAISE EXCEPTION 'کرایه برگشتی بیش از کرایه همان فاکتور است';
  END IF;
  v_credit_total := v_net + v_tax + r.shipping_amount;

  -- پول واقعاً دریافت‌شده بابت این فاکتور. «نامشخص» پول نیست.
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) INTO v_received
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=inv.id AND m.kind<>'credit'
     AND p.status IN ('succeeded','settled','reconciled');
  v_received := v_received + sales.receipt_allocated(inv.id);

  SELECT coalesce(sum(refund_amount),0),
         coalesce(sum(net_amount + tax_amount + shipping_amount),0)
    INTO v_refunded_before, v_returned_before
    FROM sales.sale_return
   WHERE invoice_id = inv.id AND status = 'posted' AND id <> p_return;

  IF r.refund_amount > v_credit_total THEN
    RAISE EXCEPTION
      'بازپرداخت (%) بیش از ارزش کالای مرجوعی (%) است', r.refund_amount, v_credit_total;
  END IF;
  -- انتقال جاری هنوز در سقف قبلی اثر ندارد؛ انتقال‌های قدیمی از پشتوانه کم شده‌اند.
  v_funds := v_received + sales.exchange_funding(inv.id)
    + coalesce(v_exchange.funded_transfer,0) - v_refunded_before;
  IF r.refund_amount > v_funds THEN
    RAISE EXCEPTION
      'بازپرداخت (%) بیش از مبلغ دریافت‌شده بابت این فاکتور (%) است. پولی که گرفته نشده، پس داده نمی‌شود.',
      r.refund_amount, v_funds;
  END IF;

  -- بدهی باقی‌مانده مشتری بابت این فاکتور، پیش از این مرجوعی:
  --   تعهد (مبلغ فاکتور منهای کالای قبلاً برگشتی) منهای تسویه (دریافتی
  --   منهای بازپرداخت‌های قبلی)
  v_outstanding := inv.payable_amount - v_returned_before - v_received + v_refunded_before
    + sales.exchange_out(inv.id) - coalesce(v_exchange.transfer_amount,0) - sales.exchange_in(inv.id);
  IF v_outstanding < 0 THEN v_outstanding := 0; END IF;

  v_recv        := least(greatest(v_credit_total - r.refund_amount, 0), v_outstanding);
  v_cust_credit := (v_credit_total - r.refund_amount) - v_recv;

  IF v_exchange.id IS NOT NULL THEN
    IF v_exchange.returned_value<>v_credit_total OR v_exchange.refund_amount<>r.refund_amount THEN
      RAISE EXCEPTION 'ارزش مرجوعی با پیش‌نمایش تعویض عوض شده است';
    END IF;
    PERFORM 1 FROM sales.exchange_allocation(v_credit_total,v_exchange.replacement_value,
      v_outstanding,greatest(v_funds,0),v_exchange.policy) a
      WHERE a.debt_applied=v_exchange.debt_applied AND a.transfer_amount=v_exchange.transfer_amount
        AND a.funded_transfer=v_exchange.funded_transfer AND a.refund_amount=v_exchange.refund_amount;
    IF NOT FOUND THEN RAISE EXCEPTION 'تخصیص تعویض با پشتوانه مالی سازگار نیست'; END IF;
    v_recv:=v_exchange.debt_applied; v_cust_credit:=0; v_transfer:=v_exchange.transfer_amount;
  END IF;

  IF v_cust_credit > 0 AND inv.customer_id IS NULL THEN
    RAISE EXCEPTION
      'فروش ناشناس اعتبار مشتری نمی‌پذیرد. برای مرجوعی این فاکتور، بازپرداخت باید کامل باشد.';
  END IF;

  -- بازپرداخت باید در خزانه هم رد داشته باشد، وگرنه شمارش صندوق و دفتر
  -- از هم جدا می‌افتند.
  SELECT coalesce(sum(amount),0) INTO v_refund_paid
    FROM treasury.payment
   WHERE return_id = p_return AND direction = 'out'
     AND status IN ('succeeded','settled','reconciled');

  IF v_refund_paid = 0 AND r.refund_amount > 0 THEN
    INSERT INTO treasury.payment
      (return_id, shift_id, method_code, direction, amount, status, occurred_at)
    VALUES
      (p_return, r.shift_id, coalesce(r.refund_method, 'cash'), 'out',
       r.refund_amount, 'succeeded', r.occurred_at);
  ELSIF v_refund_paid <> r.refund_amount THEN
    RAISE EXCEPTION
      'مبلغ بازپرداخت (%) با پرداخت‌های ثبت‌شده خزانه (%) نمی‌خواند',
      r.refund_amount, v_refund_paid;
  END IF;

  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE platform.business_date(r.occurred_at) BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(r.occurred_at);
  END IF;

  v_no := platform.next_document_no(r.branch_id, 'sale_return', v_fy);

  UPDATE sales.sale_return
     SET number = v_no, net_amount = v_net, tax_amount = v_tax,
         cogs_amount = v_cogs, receivable_applied = v_recv,
         credit_applied = v_cust_credit, status = 'posted'
   WHERE id = p_return;

  UPDATE sales.invoice
     SET status = CASE
           WHEN NOT EXISTS (SELECT 1 FROM sales.invoice_line
                             WHERE invoice_id = inv.id AND returned_qty < qty)
           THEN 'returned' ELSE 'partially_returned' END
   WHERE id = inv.id;

  -- Each outgoing tender credits its own clearing account in this same journal.
  SELECT jsonb_agg(jsonb_build_object('leg','refund_cash','amount',amount,'account_code',account_code)
                   ORDER BY account_code) INTO payout_legs
    FROM (
      SELECT pr.account_code,sum(p.amount) amount FROM treasury.payment p
      JOIN treasury.payment_method m ON m.code=p.method_code
      LEFT JOIN ledger.posting_rule pr ON pr.is_active AND pr.side='debit' AND pr.event_type='sale_shift'
        AND pr.leg=CASE m.kind WHEN 'cash' THEN 'cash' WHEN 'card_reader' THEN 'card_clearing'
                          WHEN 'gateway' THEN 'gateway_clearing' WHEN 'transfer' THEN 'p2p_clearing' END
      WHERE p.return_id=p_return AND p.direction='out' AND p.status IN ('succeeded','settled','reconciled')
      GROUP BY pr.account_code
    ) tenders;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(payout_legs) x WHERE x->>'account_code' IS NULL) THEN
    RAISE EXCEPTION 'حساب دفتر برای روش بازپرداخت تنظیم نشده است';
  END IF;
  PERFORM ledger.post_entry(
    'sale_return', r.branch_id, platform.business_date(r.occurred_at),
    'برگشت از فروش ' || v_no || ' — فاکتور ' || sales.invoice_display_number(inv.id),
    jsonb_build_array(
      jsonb_build_object('leg','sales_return',   'amount', v_net),
      jsonb_build_object('leg','shipping_return','amount',r.shipping_amount),
      jsonb_build_object('leg','tax',            'amount', v_tax),
      jsonb_build_object('leg','receivable',     'amount', v_recv,
                         'party_type','customer','party_id', inv.customer_id),
      jsonb_build_object('leg','customer_credit','amount', v_cust_credit,
                         'party_type','customer','party_id', inv.customer_id),
      jsonb_build_object('leg','exchange_clearing','amount',v_transfer),
      jsonb_build_object('leg','inventory',      'amount', v_cogs),
      jsonb_build_object('leg','cogs',           'amount', v_cogs)) || coalesce(payout_legs,'[]'::jsonb),
    'sale_return', p_return, p_user);

  PERFORM platform.audit('return.post', 'sale_return', p_return::text,
    jsonb_build_object('number', v_no, 'invoice', sales.invoice_display_number(inv.id),
                       'net', v_net, 'tax', v_tax, 'cogs', v_cogs,
                       'refund', r.refund_amount, 'receivable_applied', v_recv,
                       'credit_applied', v_cust_credit),
    p_user, coalesce(r.reason_note, r.reason_code));

  RETURN v_no;
END $$;

CREATE OR REPLACE FUNCTION sales.return_account_preview(p_invoice uuid, p_lines jsonb, p_refund numeric DEFAULT NULL::numeric) RETURNS TABLE(returned_value numeric, outstanding numeric, funds numeric, max_refund numeric, suggested_refund numeric, refund numeric, debt_applied numeric, customer_credit numeric, problem text)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public'
    AS $$
#variable_conflict use_column
DECLARE
  inv               sales.invoice%ROWTYPE;
  v_n               int;
  v_over            record;
  v_value           numeric;
  v_received        numeric;
  v_refunded_before numeric;
  v_returned_before numeric;
  v_funds           numeric;
  v_outstanding     numeric;
  v_max             numeric;
  v_suggest         numeric;
  v_refund          numeric;
  v_recv            numeric;
  v_credit          numeric;
  v_problem         text;
BEGIN
  SELECT * INTO inv FROM sales.invoice WHERE id = p_invoice;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد'; END IF;
  IF inv.status NOT IN ('finalized','paid','partially_returned') THEN
    RAISE EXCEPTION 'فاکتور % در وضعیت قابل مرجوعی نیست (%)', sales.invoice_display_number(inv.id), inv.status;
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'برگ مرجوعی بدون قلم ساخته نمی‌شود';
  END IF;
  SELECT count(*) - count(DISTINCT x->>'invoiceLineId') INTO v_n FROM jsonb_array_elements(p_lines) x;
  IF v_n > 0 THEN RAISE EXCEPTION 'یک سطر فاکتور دو بار در برگ مرجوعی آمده است'; END IF;
  SELECT count(*) INTO v_n FROM jsonb_array_elements(p_lines) x
   WHERE NOT EXISTS (SELECT 1 FROM sales.invoice_line il WHERE il.invoice_id = p_invoice AND il.id::text = x->>'invoiceLineId');
  IF v_n > 0 THEN RAISE EXCEPTION 'سطر مرجوعی به این فاکتور تعلق ندارد'; END IF;

  -- همان پیام و همان سنجش ثبت: تعداد مثبت و حداکثر باقی‌ماندهٔ سطر.
  SELECT count(*) INTO v_n FROM jsonb_array_elements(p_lines) x
    JOIN sales.invoice_line il ON il.id::text = x->>'invoiceLineId'
   WHERE (x->>'qty')::numeric(14,3) IS NULL OR (x->>'qty')::numeric(14,3) <= 0;
  IF v_n > 0 THEN RAISE EXCEPTION 'تعداد مرجوعی باید بزرگ‌تر از صفر باشد'; END IF;
  SELECT (x->>'qty')::numeric(14,3) AS wanted, il.qty - il.returned_qty AS remaining INTO v_over
    FROM jsonb_array_elements(p_lines) x JOIN sales.invoice_line il ON il.id::text = x->>'invoiceLineId'
   WHERE (x->>'qty')::numeric(14,3) > il.qty - il.returned_qty LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'تعداد مرجوعی بیش از باقی‌مانده سطر است: درخواست %، باقی‌مانده %', v_over.wanted, v_over.remaining;
  END IF;

  -- ارزش هر سطر: همان دو عبارت `UPDATE sales.sale_return_line` در ثبت (خالص و مالیات جدا گرد می‌شوند).
  SELECT coalesce(sum(
           round(il.net_amount * (il.returned_qty + q.qty) / il.qty) - coalesce((
             SELECT sum(x.net_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id = x.return_id
              WHERE x.invoice_line_id = il.id AND y.status = 'posted'), 0)
         + round(il.tax_amount * (il.returned_qty + q.qty) / il.qty) - coalesce((
             SELECT sum(x.tax_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id = x.return_id
              WHERE x.invoice_line_id = il.id AND y.status = 'posted'), 0)), 0)
    INTO v_value
    FROM (SELECT (x->>'invoiceLineId')::uuid AS id, (x->>'qty')::numeric(14,3) AS qty FROM jsonb_array_elements(p_lines) x) q
    JOIN sales.invoice_line il ON il.id = q.id;

  -- پول واقعاً دریافت‌شده بابت این فاکتور. «نامشخص» پول نیست.
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) INTO v_received
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=inv.id AND m.kind<>'credit'
     AND p.status IN ('succeeded','settled','reconciled');
  v_received := v_received + sales.receipt_allocated(inv.id);

  SELECT coalesce(sum(refund_amount),0), coalesce(sum(net_amount + tax_amount + shipping_amount),0)
    INTO v_refunded_before, v_returned_before
    FROM sales.sale_return WHERE invoice_id = inv.id AND status = 'posted';

  v_funds := v_received + sales.exchange_funding(inv.id) - v_refunded_before;
  v_outstanding := inv.payable_amount - v_returned_before - v_received + v_refunded_before
    + sales.exchange_out(inv.id) - sales.exchange_in(inv.id);
  IF v_outstanding < 0 THEN v_outstanding := 0; END IF;

  v_max     := least(v_value, greatest(v_funds, 0));
  v_suggest := least(greatest(v_funds, 0), greatest(v_value - v_outstanding, 0));
  v_refund  := coalesce(p_refund, v_suggest);
  v_recv    := least(greatest(v_value - v_refund, 0), v_outstanding);
  v_credit  := (v_value - v_refund) - v_recv;

  v_problem := CASE
    WHEN v_refund < 0 THEN 'مبلغ بازپرداخت منفی نمی‌شود.'
    WHEN v_refund > v_value THEN 'بازپرداخت بیش از ارزش کالای مرجوعی است.'
    WHEN v_refund > v_funds THEN 'بازپرداخت بیش از مبلغ دریافت‌شده بابت این فاکتور است. پولی که گرفته نشده، پس داده نمی‌شود.'
    WHEN v_credit > 0 AND inv.customer_id IS NULL THEN 'فروش ناشناس اعتبار مشتری نمی‌پذیرد. برای مرجوعی این فاکتور، بازپرداخت باید کامل باشد.'
    ELSE NULL END;

  RETURN QUERY SELECT v_value, v_outstanding, v_funds, v_max, v_suggest, v_refund, v_recv, v_credit, v_problem;
END $$;

COMMIT;
