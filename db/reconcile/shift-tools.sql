-- Maintenance session only. No permanent callable repair API. All amounts in rials.
CREATE FUNCTION pg_temp.reconcile_shift(
  target uuid, actor uuid, cash_invoice uuid, deposit_day date, deposit_amount bigint,
  bank_code text, approved_digest text
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  s sales.cash_shift%ROWTYPE;
  b ledger.posting_batch%ROWTYPE;
  src uuid; dst uuid; tx uuid; deposit_time timestamptz;
  fingerprint text; tx_key text := 'historical-cash:'||target;
  d record; sale_id uuid; cost_id uuid; first_sale uuid; first_cost uuid;
  legs jsonb; receipts jsonb; outstanding jsonb; entries jsonb := '[]';
BEGIN
  IF target IS NULL OR cash_invoice IS NULL OR actor IS NULL OR bank_code IS NULL THEN
    RAISE EXCEPTION 'Missing shift, invoice, actor or bank';
  END IF;
  SELECT * INTO STRICT s FROM sales.cash_shift WHERE id=target FOR UPDATE;
  SELECT * INTO STRICT b FROM ledger.posting_batch WHERE shift_id=s.id AND kind='shift' FOR UPDATE;
  IF NOT EXISTS (SELECT FROM identity.app_user u JOIN identity.user_role r ON r.user_id=u.id
      WHERE u.id=actor AND u.is_active AND r.role_code='admin' AND r.branch_id IS NULL)
    OR NOT EXISTS (SELECT FROM identity.can(actor,'period.close') WHERE verdict='allow')
    OR NOT EXISTS (SELECT FROM identity.can(actor,'treasury.manage',deposit_amount) WHERE verdict='allow')
  THEN RAISE EXCEPTION 'Global administrator with period and treasury access required'; END IF;
  PERFORM platform.set_actor(actor);
  IF b.status='posted' AND EXISTS (SELECT FROM treasury.transaction t JOIN treasury.account a ON a.id=t.to_account_id
      WHERE t.client_event_id=tx_key AND t.shift_id=target AND t.status='posted'
        AND t.amount=deposit_amount AND a.code=bank_code AND t.ref_no=cash_invoice::text
        AND platform.business_date(t.occurred_at)=deposit_day)
  THEN RETURN 'already posted'; END IF;
  IF s.status<>'open' OR s.sale_ended_at IS NULL OR s.sale_ended_at>now() OR s.counted_cash IS NOT NULL
     OR s.opening_cash<>0 OR b.branch_id<>s.branch_id OR b.status<>'open'
     OR b.sale_entry_id IS NOT NULL OR b.cogs_entry_id IS NOT NULL
     OR deposit_amount IS NULL OR deposit_amount<=0 OR deposit_day IS NULL OR deposit_day>=platform.business_date()
     OR EXISTS (SELECT FROM treasury.transaction WHERE shift_id=target AND status<>'cancelled')
     OR EXISTS (SELECT FROM ledger.journal_entry WHERE ref_id IN (b.id,s.id))
  THEN RAISE EXCEPTION 'Expected an ended, uncounted, unposted shift without other treasury movements'; END IF;

  SELECT id INTO STRICT src FROM treasury.account WHERE branch_id=s.branch_id AND is_active
    AND kind='cash_box' AND ledger_account_code='1101' FOR SHARE;
  SELECT id INTO STRICT dst FROM treasury.account WHERE branch_id=s.branch_id AND is_active
    AND kind='bank' AND ledger_account_code='1102' AND code=bank_code FOR SHARE;
  IF EXISTS (SELECT FROM ledger.journal_entry e JOIN ledger.journal_line l ON e.id=l.entry_id
      WHERE e.branch_id=s.branch_id AND e.entry_date>=deposit_day AND
        ((l.account_code='1102' AND l.debit=deposit_amount) OR (l.account_code='1101' AND l.credit=deposit_amount)))
    OR EXISTS (SELECT FROM treasury.transaction WHERE to_account_id=dst AND amount=deposit_amount
               AND platform.business_date(occurred_at)>=deposit_day AND status<>'cancelled')
  THEN RAISE EXCEPTION 'Possible existing deposit. Reconcile manually'; END IF;

  PERFORM 1 FROM sales.invoice WHERE shift_id=target OR posting_batch_id=b.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM treasury.payment WHERE shift_id=target OR invoice_id IN
    (SELECT id FROM sales.invoice WHERE posting_batch_id=b.id) ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT FROM sales.invoice i WHERE (i.shift_id=target OR i.posting_batch_id=b.id)
      AND (i.shift_id IS DISTINCT FROM target OR i.branch_id<>s.branch_id OR i.channel<>'pos'
           OR (i.status<>'cancelled' AND (i.posting_batch_id IS DISTINCT FROM b.id OR
               i.status NOT IN ('finalized','paid','partially_returned','returned')))
           OR (i.status='cancelled' AND i.posting_batch_id=b.id)))
    OR EXISTS (SELECT FROM treasury.payment p LEFT JOIN sales.invoice i ON i.id=p.invoice_id
       WHERE (p.shift_id=target OR i.posting_batch_id=b.id)
       AND (p.status IN ('initiated','pending','unknown') OR
            (i.posting_batch_id=b.id AND p.shift_id IS DISTINCT FROM target)))
  THEN RAISE EXCEPTION 'Unresolved or out-of-scope shift activity'; END IF;

  CREATE TEMP TABLE repair_sales ON COMMIT DROP AS
    SELECT i.id,i.customer_id,platform.business_date(i.occurred_at) AS sold,
      i.gross_amount,i.discount_amount,i.tax_amount,i.shipping_amount,i.cogs_amount,
      i.payable_amount,sales.exchange_in(i.id) AS exchanged
    FROM sales.invoice i WHERE i.posting_batch_id=b.id;
  CREATE TEMP TABLE repair_tenders ON COMMIT DROP AS
    SELECT p.id,p.invoice_id,p.occurred_at,platform.business_date(p.occurred_at) AS received,
      CASE m.kind WHEN 'cash' THEN 'cash' WHEN 'card_reader' THEN 'card_clearing'
        WHEN 'gateway' THEN 'gateway_clearing' WHEN 'transfer' THEN 'p2p_clearing' END AS leg,
      CASE p.direction WHEN 'in' THEN p.amount ELSE -p.amount END AS amount
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
      JOIN repair_sales i ON i.id=p.invoice_id
    WHERE p.status IN ('succeeded','settled','reconciled');

  -- Only settled merchandise. Do not guess unpaid balances, custom tenders or partial refunds.
  IF NOT EXISTS (SELECT FROM repair_sales)
     OR EXISTS (SELECT FROM repair_sales i WHERE
       i.payable_amount IS DISTINCT FROM (i.exchanged + coalesce((SELECT sum(t.amount) FROM repair_tenders t WHERE t.invoice_id=i.id),0))
       OR i.cogs_amount IS DISTINCT FROM (SELECT -sum(value_delta) FROM inventory.stock_movement
                   WHERE ref_type='invoice' AND ref_id=i.id AND kind='sale')
       OR EXISTS (SELECT FROM ledger.journal_entry WHERE ref_id=i.id AND kind IN ('sale_shift','shift_cogs')))
     OR EXISTS (SELECT FROM repair_tenders t JOIN repair_sales i ON i.id=t.invoice_id
        WHERE t.leg IS NULL OR t.received<i.sold OR (t.received<>i.sold AND i.customer_id IS NULL)
        OR t.received NOT IN (SELECT sold FROM repair_sales))
     OR EXISTS (SELECT FROM repair_sales i WHERE NOT EXISTS (SELECT FROM ledger.fiscal_year f
          WHERE i.sold BETWEEN f.starts_on AND f.ends_on AND f.status='open'))
  THEN RAISE EXCEPTION 'Review invoice, inventory cost, tender dates or closed period'; END IF;

  SELECT occurred_at INTO STRICT deposit_time FROM repair_tenders WHERE invoice_id=cash_invoice
    AND leg='cash' AND amount=deposit_amount AND received=deposit_day;
  IF deposit_time<s.opened_at OR deposit_time>=s.sale_ended_at OR sales.shift_expected_cash(target) IS DISTINCT FROM deposit_amount
     OR EXISTS (SELECT FROM repair_tenders WHERE leg='cash' AND invoice_id=cash_invoice AND occurred_at<>deposit_time)
  THEN RAISE EXCEPTION 'Cash does not match the confirmed deposit'; END IF;
  SELECT encode(sha256(convert_to(jsonb_build_array(target,b.id,cash_invoice,deposit_day,deposit_amount,src,dst,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY event_type,leg) FROM ledger.posting_rule r
       WHERE r.is_active AND r.event_type IN ('sale_shift','shift_cogs','treasury_transfer')),
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM repair_sales i),
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM repair_tenders t))::text,'UTF8')),'hex') INTO fingerprint;
  IF approved_digest IS NOT NULL AND fingerprint<>approved_digest THEN
    RAISE EXCEPTION 'Preview mismatch. Stop and review the current batch';
  END IF;

  FOR d IN SELECT sold,sum(gross_amount) gross,sum(discount_amount) discount,sum(tax_amount) tax,
      sum(shipping_amount) shipping,sum(exchanged) exchange_amount,sum(cogs_amount) cost
      FROM repair_sales GROUP BY sold ORDER BY sold
  LOOP
    SELECT coalesce(jsonb_agg(jsonb_build_object('leg',leg,'amount',amount) ORDER BY leg),'[]')
    INTO receipts FROM (SELECT leg,sum(amount) amount FROM repair_tenders WHERE received=d.sold GROUP BY leg) r;
    -- Debit unpaid consideration on sale day. Credit the same party on actual receipt.
    SELECT coalesce(jsonb_agg(jsonb_build_object('leg','receivable','amount',amount,
            'party_type','customer','party_id',customer_id) ORDER BY customer_id),'[]')
    INTO outstanding FROM (
      SELECT i.customer_id,sum(CASE WHEN i.sold=d.sold THEN t.amount ELSE -t.amount END) amount
      FROM repair_tenders t JOIN repair_sales i ON i.id=t.invoice_id
      WHERE i.sold<>t.received AND d.sold IN (i.sold,t.received) GROUP BY i.customer_id
    ) ar;
    legs := jsonb_build_array(
      jsonb_build_object('leg','exchange_clearing','amount',d.exchange_amount),
      jsonb_build_object('leg','discount','amount',d.discount),
      jsonb_build_object('leg','sales','amount',d.gross),
      jsonb_build_object('leg','shipping','amount',d.shipping),
      jsonb_build_object('leg','tax','amount',d.tax)) || receipts || outstanding;
    sale_id := ledger.post_entry('sale_shift',s.branch_id,d.sold,'فروش روزانهٔ شیفت پیشین',
        legs,'posting_batch',b.id,actor);
    cost_id := NULL;
    IF d.cost>0 THEN
      cost_id := ledger.post_entry('shift_cogs',s.branch_id,d.sold,'بهای تمام‌شدهٔ روزانهٔ شیفت پیشین',
        jsonb_build_array(jsonb_build_object('leg','cogs','amount',d.cost),
                          jsonb_build_object('leg','inventory','amount',d.cost)),'posting_batch',b.id,actor);
    END IF;
    first_sale := coalesce(first_sale,sale_id);
    first_cost := coalesce(first_cost,cost_id);
    entries := entries || jsonb_build_array(jsonb_build_object('date',d.sold,'sale',sale_id,'cost',cost_id));
  END LOOP;
  -- The owner confirmed same-day deposit. Use the source receipt timestamp as
  -- a day anchor only, not as evidence of the time on a bank statement.
  INSERT INTO treasury.transaction(branch_id,purpose,from_account_id,to_account_id,amount,shift_id,
    occurred_at,client_event_id,ref_no,note,created_by)
  VALUES(s.branch_id,'transfer',src,dst,deposit_amount,target,deposit_time,tx_key,cash_invoice::text,
    'واریز نقد شیفت پیشین به حساب اصلی طبق اعلام مالک. ساعت مبنا از دریافت نقدی است.',actor)
  RETURNING id INTO tx;
  PERFORM treasury.post_transaction(tx,actor);
  IF sales.shift_expected_cash(target) IS DISTINCT FROM 0 THEN RAISE EXCEPTION 'Residual cash'; END IF;
  -- All daily journals link to the batch through ref_id. Keep the first pair for legacy callers.
  UPDATE ledger.posting_batch SET status='posted',posted_at=now(),posted_by=actor,
    sale_entry_id=first_sale,cogs_entry_id=first_cost WHERE id=b.id;
  UPDATE sales.cash_shift SET close_review='فروش و واریز ثبت شد. شمارش واقعی کشوی قدیمی هنوز تأیید نشده است.'
    WHERE id=target;
  PERFORM platform.audit('batch.post','posting_batch',b.id::text,
    jsonb_build_object('days',entries,'invoice_count',(SELECT count(*) FROM repair_sales),
      'digest',fingerprint,'transaction',tx,'cash_invoice',cash_invoice,'shift',target),actor);
  RETURN fingerprint;
END $$;
