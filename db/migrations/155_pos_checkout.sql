BEGIN;
SET LOCAL lock_timeout = '5s';

-- A reminder is never an expiry. Physical stock moves only at finalization.
CREATE TABLE sales.checkout_hold (
  invoice_id uuid PRIMARY KEY REFERENCES sales.invoice(id),
  state text NOT NULL CHECK (state IN ('active','released','consumed')),
  expires_at timestamptz,
  review_at timestamptz,
  CHECK (expires_at IS NULL OR review_at IS NULL)
);
CREATE INDEX checkout_due ON sales.checkout_hold(expires_at)
  WHERE state='active' AND expires_at IS NOT NULL;
CREATE UNIQUE INDEX pos_claim ON inventory.stock_reservation(source_ref,variation_id)
  WHERE source='pos_checkout' AND released_at IS NULL;

CREATE FUNCTION sales.sync_checkout_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  item record;
  wh uuid;
  delta numeric;
BEGIN
  IF TG_RELID <> 'sales.checkout_hold'::regclass THEN RAISE EXCEPTION 'invalid trigger'; END IF;
  SELECT warehouse_id INTO STRICT wh FROM sales.invoice WHERE id=NEW.invoice_id FOR UPDATE;
  FOR item IN
    WITH desired AS (
      SELECT variation_id, sum(qty) qty FROM sales.invoice_line
       WHERE invoice_id=NEW.invoice_id AND NEW.state='active' GROUP BY variation_id
    ), held AS (
      SELECT id, variation_id, qty, warehouse_id FROM inventory.stock_reservation
       WHERE source='pos_checkout' AND source_ref=NEW.invoice_id::text AND released_at IS NULL
    )
    SELECT variation_id, held.id, held.warehouse_id, coalesce(desired.qty,0) wanted, coalesce(held.qty,0) owned
      FROM desired FULL JOIN held USING(variation_id) ORDER BY variation_id
  LOOP
    IF item.id IS NOT NULL AND item.warehouse_id <> wh THEN RAISE EXCEPTION 'انبار رزرو تغییر کرده است'; END IF;
    delta := item.wanted - item.owned;
    IF delta <> 0 THEN
      IF delta < 0 AND NEW.state <> 'consumed' AND EXISTS (
        SELECT FROM treasury.payment p WHERE p.invoice_id=NEW.invoice_id AND p.status NOT IN ('failed','reversed')
          AND (NEW.state <> 'released' OR NOT EXISTS (
            SELECT FROM sales.invoice i JOIN treasury.payment other ON other.invoice_id=i.id
             WHERE i.id=p.invoice_id AND i.status='cancelled' AND other.amount=p.amount
               AND p.status IN ('succeeded','settled','reconciled') AND other.status IN ('succeeded','settled','reconciled')
               AND ((p.direction='in' AND other.direction='out' AND other.draft_refund_of=p.id)
                 OR (p.direction='out' AND other.direction='in' AND p.draft_refund_of=other.id))
          ))
      ) THEN RAISE EXCEPTION 'ابتدا پرداخت فاکتور را تعیین تکلیف کنید.'; END IF;
      -- Rechecked against the current row after waiting for any concurrent buyer.
      UPDATE inventory.stock_balance SET reserved=reserved+delta, updated_at=now()
       WHERE variation_id=item.variation_id AND warehouse_id=wh
         AND reserved+delta>=0 AND (delta<0 OR on_hand-reserved>=delta);
      IF NOT FOUND THEN RAISE EXCEPTION 'موجودی قابل فروش کافی نیست. پیش از دریافت وجه سبد را بررسی کنید.'; END IF;
      IF item.id IS NOT NULL THEN
        UPDATE inventory.stock_reservation SET released_at=now() WHERE id=item.id;
      END IF;
      IF item.wanted>0 THEN
        INSERT INTO inventory.stock_reservation(id,variation_id,warehouse_id,qty,source,source_ref,expires_at)
          VALUES(gen_random_uuid(),item.variation_id,wh,item.wanted,'pos_checkout',NEW.invoice_id::text,coalesce(NEW.expires_at,'infinity'));
      END IF;
      -- Consumption and the final movement commit together. Never publish a temporary release.
      IF NEW.state <> 'consumed' THEN
        PERFORM inventory.push_web_stock(item.variation_id,wh);
      END IF;
      PERFORM pg_notify('lmc_pos_stock','');
    ELSIF item.id IS NOT NULL THEN
      UPDATE inventory.stock_reservation SET expires_at=coalesce(NEW.expires_at,'infinity')
        WHERE id=item.id AND expires_at IS DISTINCT FROM coalesce(NEW.expires_at,'infinity');
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION sales.sync_checkout_hold() FROM PUBLIC;
CREATE TRIGGER sync_checkout AFTER INSERT OR UPDATE ON sales.checkout_hold
  FOR EACH ROW EXECUTE FUNCTION sales.sync_checkout_hold();

CREATE FUNCTION sales.prepare_checkout(p_invoice uuid, action text, minutes int DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  inv sales.invoice%ROWTYPE;
  paid boolean;
  expiry timestamptz;
BEGIN
  IF action IS NULL OR action NOT IN ('prepare','pay','review','finish') THEN
    RAISE EXCEPTION 'عملیات رزرو نامعتبر است.';
  END IF;
  SELECT * INTO STRICT inv FROM sales.invoice WHERE id=p_invoice FOR UPDATE;
  IF inv.channel NOT IN ('pos','instagram')
     OR EXISTS (SELECT FROM sales.exchange WHERE replacement_invoice_id=p_invoice)
     OR EXISTS (SELECT FROM sales.instagram_order WHERE invoice_id=p_invoice) THEN
    IF action IN ('pay','finish') THEN RETURN; END IF;
    RAISE EXCEPTION 'این سفارش مسیر رزرو جداگانه دارد.';
  END IF;
  IF inv.status <> 'draft' THEN RAISE EXCEPTION 'سبد دیگر پیش‌نویس نیست.'; END IF;
  SELECT EXISTS (SELECT FROM treasury.payment WHERE invoice_id=p_invoice AND status NOT IN ('failed','reversed')) INTO paid;
  IF action IN ('prepare','review','pay') AND (
      EXISTS (SELECT FROM sales.invoice_review WHERE invoice_id=p_invoice)
      OR (inv.shift_id IS NOT NULL AND NOT EXISTS (SELECT FROM sales.cash_shift WHERE id=inv.shift_id AND status='open'))
  ) THEN RAISE EXCEPTION 'سبد برای دریافت وجه آماده نیست.'; END IF;
  IF action='review' AND (NOT paid OR (minutes IS NOT NULL AND minutes NOT BETWEEN 1 AND 43200)) THEN
    RAISE EXCEPTION 'یادآوری فقط برای سبد دارای پرداخت است.';
  END IF;
  IF NOT paid THEN
    PERFORM v.id FROM sales.invoice_line l JOIN catalog.variation v ON v.id=l.variation_id
      JOIN catalog.product p ON p.id=v.product_id WHERE l.invoice_id=p_invoice
      ORDER BY v.id FOR SHARE OF v,p;
    IF NOT FOUND THEN RAISE EXCEPTION 'سبد خالی است.'; END IF;
    IF EXISTS (SELECT FROM sales.invoice_line l JOIN catalog.variation v ON v.id=l.variation_id
      JOIN catalog.product p ON p.id=v.product_id WHERE l.invoice_id=p_invoice AND (v.status<>'active' OR p.status<>'active'))
      THEN RAISE EXCEPTION 'فروش یکی از کالاهای سبد متوقف شده است. وجه دریافت نکنید.'; END IF;
  END IF;
  IF action='finish' THEN RETURN; END IF;
  IF NOT paid AND action='prepare' THEN expiry := clock_timestamp()+interval '10 minutes'; END IF;
  INSERT INTO sales.checkout_hold(invoice_id,state,expires_at,review_at)
    VALUES(p_invoice,'active',expiry,CASE WHEN action='review' THEN clock_timestamp()+make_interval(mins=>minutes) END)
  ON CONFLICT(invoice_id) DO UPDATE SET state='active',expires_at=excluded.expires_at,
    review_at=CASE WHEN action='review' OR NOT paid THEN excluded.review_at ELSE sales.checkout_hold.review_at END;
END $$;

CREATE FUNCTION sales.refresh_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='invoice' THEN
    UPDATE sales.checkout_hold SET state='released' WHERE invoice_id=NEW.id AND state='active';
  ELSE
    UPDATE sales.checkout_hold SET state='active'
      WHERE invoice_id=coalesce(NEW.invoice_id,OLD.invoice_id) AND state='active';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER edit_checkout AFTER INSERT OR DELETE OR UPDATE OF qty,variation_id ON sales.invoice_line
  FOR EACH ROW EXECUTE FUNCTION sales.refresh_checkout();
CREATE TRIGGER cancel_checkout AFTER UPDATE OF status ON sales.invoice
  FOR EACH ROW WHEN (NEW.status='cancelled') EXECUTE FUNCTION sales.refresh_checkout();

CREATE FUNCTION sales.expire_checkout_holds() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  WITH due AS (
    SELECT i.id FROM sales.checkout_hold h JOIN sales.invoice i ON i.id=h.invoice_id
     WHERE h.state='active' AND h.expires_at<=now() AND i.status='draft'
       AND NOT EXISTS (SELECT FROM treasury.payment p WHERE p.invoice_id=i.id AND p.status NOT IN ('failed','reversed'))
     ORDER BY h.expires_at LIMIT 100 FOR UPDATE OF i SKIP LOCKED
  )
  UPDATE sales.checkout_hold h SET state='released' FROM due
   WHERE h.invoice_id=due.id AND h.state='active' AND h.expires_at<=now();
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION sales.finalize_invoice(p_invoice uuid, p_user uuid DEFAULT NULL::uuid)
 RETURNS text
 LANGUAGE plpgsql
AS $function$
DECLARE
  inv        sales.invoice%ROWTYPE;
  v_line     record;
  v_mv       inventory.movement_result;
  v_cogs     platform.money := 0;
  retained_qty platform.qty;
  retained_cost platform.money;
  physical_cost platform.money;
  v_gross    platform.money := 0;
  v_disc     platform.money := 0;
  v_net      platform.money := 0;
  v_tax      platform.money := 0;
  v_paid     platform.money := 0;
  v_batch    uuid;
  v_fy       smallint;
  v_no       text;
  v_customer sales.customer%ROWTYPE;
  v_due platform.money;
  v_existing_due platform.money;
  v_change platform.money;
  v_cash platform.money;
  v_cash_method text;
  v_transfer numeric;
BEGIN
  SELECT * INTO inv FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد'; END IF;

  -- Idempotency: فراخوانی دوباره همان شماره قبلی را برمی‌گرداند
  IF inv.status IN ('finalized','paid','partially_returned','returned') THEN
    RETURN sales.invoice_display_number(inv.id);
  END IF;
  IF inv.status = 'cancelled' THEN
    RAISE EXCEPTION 'فاکتور باطل‌شده نهایی نمی‌شود';
  END IF;

  -- دوره ثبت پیش از هر اثری تعیین می‌شود: اگر شیفت بسته یا دوره بسته
  -- باشد، باید همین‌جا شکست بخورد، نه بعد از خروج کالا از انبار.
  PERFORM sales.assert_pos_customer(p_invoice);
  v_batch := sales.resolve_posting_batch(p_invoice);

  SELECT coalesce(sum(qty * unit_price),0),
         coalesce(sum(discount_amount),0),
         coalesce(sum(net_amount),0),
         coalesce(sum(tax_amount),0)
    INTO v_gross, v_disc, v_net, v_tax
    FROM sales.invoice_line WHERE invoice_id = p_invoice;

  IF v_gross = 0 THEN
    RAISE EXCEPTION 'فاکتور بدون قلم نهایی نمی‌شود';
  END IF;

  -- قفل مشتری همه فروش‌های هم‌زمان او را، حتی در شیفت باز، مرتب می‌کند.
  IF inv.customer_id IS NOT NULL THEN
    SELECT * INTO v_customer FROM sales.customer WHERE id = inv.customer_id FOR NO KEY UPDATE;
  END IF;
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0)
    INTO v_paid FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=p_invoice AND m.kind<>'credit' AND p.status IN ('succeeded','settled','reconciled');
  v_transfer := sales.exchange_in(p_invoice);
  v_due := greatest(v_net + v_tax + inv.shipping_amount - v_paid - v_transfer, 0);
  IF v_due > 0 THEN
    -- کلید «فروش نسیه» (۰۹۶): نهایی‌سازی با مانده یعنی بدهی تازه. همهٔ مسیرها
    -- (صندوق، سفارش سایت، تعویض) از همین تابع می‌گذرند، پس هیچ‌کدام دورش نمی‌زنند.
    -- فاکتور تسویه‌شده (مانده صفر)، وصول بدهی قبلی، مرجوعی و فاکتور قطعی دست نمی‌خورند.
    IF NOT platform.setting_bool('sales.credit_enabled', true) THEN
      RAISE EXCEPTION 'فروش نسیه در تنظیمات خاموش است؛ پیش از نهایی‌سازی کل مبلغ را دریافت کنید.';
    END IF;
    IF inv.customer_id IS NULL THEN RAISE EXCEPTION 'فروش نسیه بدون مشتری مجاز نیست'; END IF;
    IF v_customer.status='blocked' THEN RAISE EXCEPTION 'فروش نسیه به مشتری مسدود مجاز نیست'; END IF;
    -- Ledger and unposted exposure must share a statement snapshot: posting
    -- a batch between two separate reads would temporarily omit that debt.
    SELECT (SELECT coalesce(sum(l.debit-l.credit),0) FROM ledger.journal_line l
       WHERE l.account_code IN (SELECT account_code FROM ledger.posting_rule
         WHERE event_type='sale_shift' AND leg='receivable' AND is_active)
         AND l.party_type='customer' AND l.party_id=inv.customer_id)
      -- مرجوعی قبلاً در دفتر بستانکار شده؛ کسر دوباره‌اش از فروش ثبت‌نشده، اعتبار کاذب می‌سازد.
      + coalesce(sum(greatest(i.payable_amount-i.paid_amount-sales.exchange_in(i.id),0)),0)
      INTO v_existing_due
      FROM sales.invoice i JOIN ledger.posting_batch b ON b.id=i.posting_batch_id
      WHERE i.customer_id=inv.customer_id AND i.id<>inv.id AND b.status<>'posted'
        AND i.status IN ('finalized','paid','partially_returned','returned');
    IF greatest(v_existing_due,0)+v_due > v_customer.credit_limit THEN
      RAISE EXCEPTION 'سقف اعتبار مشتری کافی نیست: مانده %، فروش %، سقف %', v_existing_due,v_due,v_customer.credit_limit;
    END IF;
  END IF;
  v_change := greatest(v_paid+v_transfer-(v_net+v_tax+inv.shipping_amount),0);
  IF v_change > 0 THEN
    SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0), min(p.method_code)
      INTO v_cash,v_cash_method FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
     WHERE p.invoice_id=p_invoice AND m.kind='cash' AND p.status IN ('succeeded','settled','reconciled');
    IF v_change>v_cash THEN RAISE EXCEPTION 'اضافه‌پرداخت غیرنقدی باید پیش از نهایی‌سازی بررسی شود'; END IF;
    INSERT INTO treasury.payment(invoice_id,shift_id,method_code,direction,amount,status,note,occurred_at)
    VALUES(p_invoice,inv.shift_id,v_cash_method,'out',v_change,'succeeded','باقی پول فروش',inv.occurred_at);
  END IF;

  PERFORM sales.prepare_checkout(p_invoice,'finish');
  UPDATE sales.checkout_hold SET state='consumed' WHERE invoice_id=p_invoice AND state='active';

  FOR v_line IN
    SELECT l.id, l.variation_id, l.qty, k.qty held_qty, k.cost held_cost, k.variation_id held_variation
      FROM sales.invoice_line l
      LEFT JOIN sales.exchange e ON e.replacement_invoice_id=l.invoice_id
      LEFT JOIN sales.exchange_retained_line k ON k.exchange_id=e.id AND k.line_no=l.line_no
     WHERE l.invoice_id=p_invoice ORDER BY l.variation_id,l.id
  LOOP
    retained_qty := coalesce(v_line.held_qty,0);
    retained_cost := coalesce(v_line.held_cost,0);
    IF retained_qty > 0 AND (v_line.held_cost IS NULL OR v_line.held_variation<>v_line.variation_id OR retained_qty>v_line.qty) THEN
      RAISE EXCEPTION 'مقدار یا بهای کالای نگه‌داشته‌شده با اصلاحیه تطابق ندارد';
    END IF;
    physical_cost := 0;
    IF v_line.qty>retained_qty THEN
      v_mv := inventory.apply_movement(v_line.variation_id, inv.warehouse_id, retained_qty-v_line.qty,
        'sale', 'invoice', p_invoice, p_user, NULL, false, inv.occurred_at);
      physical_cost := abs(v_mv.value_delta);
    END IF;
    UPDATE sales.invoice_line
       SET unit_cost=CASE WHEN retained_qty=0 THEN v_mv.unit_cost ELSE round((retained_cost+physical_cost)/v_line.qty) END,
           cogs_amount=retained_cost+physical_cost
     WHERE id=v_line.id;
    v_cogs := v_cogs + retained_cost + physical_cost;
  END LOOP;

  -- پول واقعاً دریافت‌شده. «نامشخص» و «در انتظار» پول نیستند و فاکتور
  -- را پرداخت‌شده نشان نمی‌دهند؛ در سند دوره حساب واسط مستقل می‌گیرند.
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) INTO v_paid
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=p_invoice AND m.kind<>'credit'
     AND p.status IN ('succeeded','settled','reconciled');

  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE platform.business_date(inv.occurred_at) BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(inv.occurred_at);
  END IF;

  -- شماره در Trigger و همان تراکنش تخصیص می‌یابد.

  UPDATE sales.invoice
     SET number           = '',
         gross_amount     = v_gross,
         discount_amount  = v_disc,
         net_amount       = v_net,
         tax_amount       = v_tax,
         payable_amount   = v_net + v_tax + inv.shipping_amount,
         paid_amount      = v_paid,
         cogs_amount      = v_cogs,
         posting_batch_id = v_batch,
         status           = 'finalized',
         finalized_at     = now()
   WHERE id = p_invoice RETURNING number INTO v_no;

  PERFORM platform.audit('invoice.finalize', 'invoice', p_invoice::text,
    jsonb_build_object('number', v_no, 'payable', v_net + v_tax + inv.shipping_amount,
                       'paid', v_paid, 'cogs', v_cogs, 'batch', v_batch),
    p_user);

  INSERT INTO platform.outbox_message (topic, payload)
  VALUES ('invoice.finalized',
          jsonb_build_object('invoice_id', p_invoice, 'number', v_no));

  RETURN v_no;
END $function$;

COMMIT;
