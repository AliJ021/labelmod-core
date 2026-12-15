\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  br uuid := '00000000-0000-7000-8000-000000000001';
  wh uuid := '00000000-0000-7000-8000-000000000101';
  d date := '2026-09-16';
  v_user uuid; v_sup uuid; v_prod uuid; v_a uuid; v_rcpt uuid; v_shift uuid;
  c_a uuid; v_inv2 uuid; pos uuid := '00000000-0000-7000-8000-000000000203';
  v_inv1 uuid;
BEGIN
INSERT INTO identity.app_user (username, full_name) VALUES ('shift-day-test','تست انتظار نقد')
  RETURNING id INTO v_user;
INSERT INTO identity.user_role (user_id, role_code, branch_id) VALUES (v_user,'admin',NULL);
PERFORM platform.set_actor(v_user);

INSERT INTO purchasing.supplier (code, name) VALUES ('S-SEC','تأمین‌کننده') RETURNING id INTO v_sup;
INSERT INTO catalog.product (code, name_internal) VALUES ('P-SEC','کالای تست') RETURNING id INTO v_prod;
INSERT INTO catalog.variation (product_id, color, size, sku) VALUES (v_prod,'مشکی','M','SEC-A') RETURNING id INTO v_a;
INSERT INTO catalog.price (variation_id, price_list, amount) VALUES (v_a,'default',1000000);
INSERT INTO purchasing.receipt (number, branch_id, supplier_id, warehouse_id, occurred_at)
VALUES (platform.next_document_no(BR,'purchase',1405::smallint), BR, v_sup, WH, platform.business_day_start(D-1) + interval '8 hours')
RETURNING id INTO v_rcpt;
INSERT INTO purchasing.receipt_line (receipt_id, variation_id, qty, unit_price, line_amount)
VALUES (v_rcpt, v_a, 20, 400000, 8000000);
PERFORM purchasing.post_receipt(v_rcpt, v_user);

-- فروش روز دوم در شیفت قدیمی نباید با تاریخ روز اول بسته شود.
INSERT INTO sales.cash_shift (branch_id, user_id, opening_cash, opened_at)
VALUES (BR, v_user, 0, platform.business_day_start(D-1) + interval '8 hours 30 minutes') RETURNING id INTO v_shift;

-- بیعانه در روز نخست و باقی وجه در روز بعد دریافت شد.
INSERT INTO sales.customer(full_name,credit_limit) VALUES('مشتری تست',10000000) RETURNING id INTO c_a;
INSERT INTO sales.invoice(branch_id,warehouse_id,shift_id,customer_id,occurred_at,created_by)
VALUES(br,wh,v_shift,c_a,platform.business_day_start(d-1)+interval '10 hours',v_user) RETURNING id INTO v_inv2;
INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,net_amount)
VALUES(v_inv2,1,v_a,1,1000000,1000000);
PERFORM sales.refresh_invoice_totals(v_inv2);
INSERT INTO treasury.payment(invoice_id,shift_id,method_code,account_id,direction,amount,status,ref_no,occurred_at)
VALUES(v_inv2,v_shift,'card',pos,'in',400000,'succeeded','day-one',platform.business_day_start(d-1)+interval '11 hours'),
      (v_inv2,v_shift,'card',pos,'in',600000,'succeeded','day-two',platform.business_day_start(d)+interval '8 hours');
PERFORM sales.finalize_invoice(v_inv2,v_user);

INSERT INTO sales.invoice (branch_id, warehouse_id, shift_id, occurred_at, created_by)
VALUES (BR, WH, v_shift, platform.business_day_start(D) + interval '9 hours', v_user) RETURNING id INTO v_inv1;
INSERT INTO sales.invoice_line (invoice_id, line_no, variation_id, qty, unit_price, net_amount)
VALUES (v_inv1, 1, v_a, 2, 1000000, 2000000);
PERFORM sales.refresh_invoice_totals(v_inv1);
INSERT INTO treasury.payment (invoice_id, shift_id, method_code, account_id, direction, amount, status, occurred_at)
VALUES (v_inv1, v_shift, 'card', pos, 'in', 2000000, 'succeeded', platform.business_day_start(D) + interval '9 hours 1 minute');
PERFORM sales.finalize_invoice(v_inv1, v_user);
  BEGIN
    PERFORM sales.close_shift(v_shift,0,v_user);
    RAISE EXCEPTION 'manual close backdated a card sale';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%ثبت تفکیکی%' THEN RAISE; END IF;
  END;
  UPDATE sales.cash_shift SET sale_cutoff_at=now()-interval '1 second' WHERE id=v_shift;
  PERFORM sales.auto_close_due_shifts(v_user,v_user,br);
  IF NOT EXISTS (SELECT FROM sales.cash_shift WHERE id=v_shift AND status='open'
                 AND sale_ended_at IS NOT NULL AND counted_cash IS NULL AND close_review LIKE '%ثبت تفکیکی%')
     OR EXISTS (SELECT FROM ledger.posting_batch b WHERE b.shift_id=v_shift AND
        (b.status='posted' OR EXISTS (SELECT FROM ledger.journal_entry e WHERE e.ref_type='posting_batch' AND e.ref_id=b.id)))
  THEN RAISE EXCEPTION 'unexpected posting or missing review on a mixed-day shift'; END IF;
END $test$;
ROLLBACK;

\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  br uuid := '00000000-0000-7000-8000-000000000001';
  wh uuid := '00000000-0000-7000-8000-000000000101';
  d date := '2026-09-16';
  v_user uuid; v_sup uuid; v_prod uuid; v_a uuid; v_rcpt uuid; v_shift uuid;
  batch uuid; net numeric; cash_payment uuid; pos uuid := '00000000-0000-7000-8000-000000000203';
  v_inv1 uuid;
BEGIN
INSERT INTO identity.app_user (username, full_name) VALUES ('shift-day-test','تست انتظار نقد')
  RETURNING id INTO v_user;
INSERT INTO identity.user_role (user_id, role_code, branch_id) VALUES (v_user,'admin',NULL);
PERFORM platform.set_actor(v_user);

INSERT INTO purchasing.supplier (code, name) VALUES ('S-SEC','تأمین‌کننده') RETURNING id INTO v_sup;
INSERT INTO catalog.product (code, name_internal) VALUES ('P-SEC','کالای تست') RETURNING id INTO v_prod;
INSERT INTO catalog.variation (product_id, color, size, sku) VALUES (v_prod,'مشکی','M','SEC-A') RETURNING id INTO v_a;
INSERT INTO catalog.price (variation_id, price_list, amount) VALUES (v_a,'default',1000000);
INSERT INTO purchasing.receipt (number, branch_id, supplier_id, warehouse_id, occurred_at)
VALUES (platform.next_document_no(BR,'purchase',1405::smallint), BR, v_sup, WH, platform.business_day_start(D-1) + interval '8 hours')
RETURNING id INTO v_rcpt;
INSERT INTO purchasing.receipt_line (receipt_id, variation_id, qty, unit_price, line_amount)
VALUES (v_rcpt, v_a, 20, 400000, 8000000);
PERFORM purchasing.post_receipt(v_rcpt, v_user);

INSERT INTO sales.cash_shift (branch_id, user_id, opening_cash, opened_at)
VALUES (BR, v_user, 0, platform.business_day_start(D) + interval '8 hours 30 minutes') RETURNING id INTO v_shift;

INSERT INTO sales.invoice (branch_id, warehouse_id, shift_id, occurred_at, created_by)
VALUES (BR, WH, v_shift, platform.business_day_start(D) + interval '9 hours', v_user) RETURNING id INTO v_inv1;
INSERT INTO sales.invoice_line (invoice_id, line_no, variation_id, qty, unit_price, net_amount)
VALUES (v_inv1, 1, v_a, 2, 1000000, 2000000);
PERFORM sales.refresh_invoice_totals(v_inv1);
INSERT INTO treasury.payment (invoice_id, shift_id, method_code, account_id, direction, amount, status, occurred_at)
VALUES (v_inv1, v_shift, 'cash', pos, 'in', 2000000, 'succeeded', platform.business_day_start(D) + interval '9 hours 1 minute');
PERFORM sales.finalize_invoice(v_inv1,v_user);
PERFORM treasury.prepare_deposits(v_user,d+5,br);
IF EXISTS (SELECT FROM treasury.payment WHERE invoice_id=v_inv1 AND settlement_id IS NOT NULL) THEN
  RAISE EXCEPTION 'legacy cash payment on terminal leaked into bank settlement';
END IF;
SELECT id INTO cash_payment FROM treasury.payment WHERE invoice_id=v_inv1;
BEGIN
  INSERT INTO treasury.settlement(branch_id,source_account_id,bank_account_id,period_from,period_to,
                                  bank_reported_amount,occurred_at,created_by)
  SELECT br,pos,settlement_account_id,d,d,2000000,platform.business_day_start(d+1),v_user
  FROM treasury.account WHERE id=pos RETURNING id INTO batch;
  PERFORM treasury.post_settlement(batch,v_user);
  RAISE EXCEPTION 'legacy posting accepted cash on a terminal';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%روش پرداخت با حساب پایانه%' THEN RAISE; END IF;
END;
INSERT INTO sales.invoice (branch_id, warehouse_id, shift_id, occurred_at, created_by)
VALUES (BR, WH, v_shift, platform.business_day_start(D) + interval '9 hours', v_user) RETURNING id INTO v_inv1;
INSERT INTO sales.invoice_line (invoice_id, line_no, variation_id, qty, unit_price, net_amount)
VALUES (v_inv1, 1, v_a, 2, 1000000, 2000000);
PERFORM sales.refresh_invoice_totals(v_inv1);
INSERT INTO treasury.payment (invoice_id, shift_id, method_code, account_id, direction, amount, status, occurred_at)
VALUES (v_inv1, v_shift, 'card', pos, 'in', 2000000, 'succeeded', platform.business_day_start(D) + interval '9 hours 1 minute');
PERFORM treasury.prepare_deposits(v_user,d+5,br);
IF EXISTS (SELECT FROM treasury.payment WHERE invoice_id=v_inv1 AND settlement_id IS NOT NULL) THEN
  RAISE EXCEPTION 'unresolved draft included';
END IF;
PERFORM sales.post_draft_payout(v_inv1,(SELECT id FROM treasury.payment WHERE invoice_id=v_inv1),'cash',NULL,'test',v_user);
UPDATE sales.invoice SET status='cancelled' WHERE id=v_inv1;
PERFORM treasury.prepare_deposits(v_user,d+5,br);
SELECT settlement_id INTO batch FROM treasury.payment WHERE invoice_id=v_inv1 AND direction='in';
SELECT net_amount INTO net FROM treasury.settlement WHERE id=batch AND gross_amount=2000000;
IF net IS NULL OR (SELECT count(*) FROM ledger.journal_entry e JOIN treasury.payment p ON p.id=e.ref_id
      WHERE e.ref_type='draft_payout' AND p.invoice_id=v_inv1 AND e.status IN ('confirmed','final'))<>1
   OR EXISTS (SELECT FROM treasury.payment WHERE invoice_id=v_inv1 AND direction='out' AND settlement_id IS NOT NULL)
THEN RAISE EXCEPTION 'card receipt missing or cash payout counted twice'; END IF;

-- جایگزینی با نقد هم‌مبلغ از کنترل جمع عبور می‌کند و باید هنگام تأیید رد شود.
BEGIN
  UPDATE treasury.payment SET settlement_id=NULL WHERE settlement_id=batch;
  UPDATE treasury.payment SET settlement_id=batch WHERE id=cash_payment;
  PERFORM treasury.confirm_deposit(batch,br,net,net,'DEPTEST123',d+5,v_user);
  RAISE EXCEPTION 'accepted mismatched payment on confirmation';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE '%پرداخت‌های این دوره تغییر%' THEN RAISE; END IF;
END;
IF EXISTS (SELECT FROM treasury.bank_deposit WHERE settlement_id=batch) THEN RAISE EXCEPTION 'unexpected deposit'; END IF;
PERFORM treasury.confirm_deposit(batch,br,net,net,'DEPTEST123',d+5,v_user);
PERFORM treasury.prepare_deposits(v_user,d+5,br);
IF (SELECT count(*) FROM treasury.bank_deposit WHERE settlement_id=batch AND amount=net)<>1
   OR NOT EXISTS (SELECT FROM treasury.payment WHERE invoice_id=v_inv1 AND settlement_id=batch AND status='settled')
   OR EXISTS (SELECT FROM treasury.payment WHERE id=cash_payment AND settlement_id IS NOT NULL)
THEN RAISE EXCEPTION 'invalid or repeated settlement'; END IF;
END $test$;
ROLLBACK;
