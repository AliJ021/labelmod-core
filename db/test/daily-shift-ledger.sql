\set ON_ERROR_STOP on
BEGIN;
\ir ../reconcile/shift-tools.sql
DO $test$
DECLARE
  br uuid := '00000000-0000-7000-8000-000000000001';
  wh uuid := '00000000-0000-7000-8000-000000000101';
  cashbox uuid := '00000000-0000-7000-8000-000000000201';
  d date := '2026-09-16';
  v_user uuid; v_sup uuid; v_prod uuid; v_a uuid; v_rcpt uuid; v_shift uuid;
  c_a uuid; v_inv2 uuid; pos uuid := '00000000-0000-7000-8000-000000000203';
  v_inv1 uuid; v_line1 uuid; v_current uuid; digest text; n int;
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
VALUES (v_inv1, 1, v_a, 2, 1000000, 2000000) RETURNING id INTO v_line1;
PERFORM sales.refresh_invoice_totals(v_inv1);
INSERT INTO treasury.payment (invoice_id, shift_id, method_code, account_id, direction, amount, status, occurred_at)
VALUES (v_inv1, v_shift, 'cash', CASHBOX, 'in', 2000000, 'succeeded', platform.business_day_start(D) + interval '9 hours 1 minute');
PERFORM sales.finalize_invoice(v_inv1, v_user);
  UPDATE sales.cash_shift SET sale_cutoff_at=now()-interval '1 second' WHERE id=v_shift;
  PERFORM sales.auto_close_due_shifts(v_user,v_user,br);
  IF NOT EXISTS (SELECT FROM sales.cash_shift WHERE id=v_shift AND sale_ended_at IS NOT NULL
                 AND status='open' AND counted_cash IS NULL AND close_review IS NOT NULL)
     OR EXISTS (SELECT FROM sales.unposted_revenue WHERE invoice_id=v_inv1) THEN
    RAISE EXCEPTION 'cash review must remain open after automatic ledger posting';
  END IF;
  SELECT count(*) INTO n FROM ledger.journal_entry;
  PERFORM sales.close_shift(v_shift,2000000,v_user);
  IF (SELECT count(*) FROM ledger.journal_entry)<>n THEN RAISE EXCEPTION 'double posting on count'; END IF;

  -- Simulate a pre-cutoff shift, sold the following day. It must not be closed as day one.
INSERT INTO sales.cash_shift (branch_id, user_id, opening_cash, opened_at)
VALUES (BR, v_user, 0, platform.business_day_start(D-1) + interval '8 hours 30 minutes') RETURNING id INTO v_shift;

-- Customer paid part on day one and the remainder the next day.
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
VALUES (v_inv1, 1, v_a, 2, 1000000, 2000000) RETURNING id INTO v_line1;
PERFORM sales.refresh_invoice_totals(v_inv1);
INSERT INTO treasury.payment (invoice_id, shift_id, method_code, account_id, direction, amount, status, occurred_at)
VALUES (v_inv1, v_shift, 'cash', CASHBOX, 'in', 2000000, 'succeeded', platform.business_day_start(D) + interval '9 hours 1 minute');
PERFORM sales.finalize_invoice(v_inv1, v_user);
  UPDATE sales.cash_shift SET sale_cutoff_at=now()-interval '1 second' WHERE id=v_shift;
  PERFORM sales.auto_close_due_shifts(v_user,v_user,br);
  IF NOT EXISTS (SELECT FROM sales.unposted_revenue WHERE invoice_id=v_inv1) THEN
    RAISE EXCEPTION 'backdated batch'; END IF;
  BEGIN
    PERFORM sales.close_shift(v_shift,2000000,v_user);
    RAISE EXCEPTION 'ordinary close should have failed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%ثبت تفکیکی%' THEN RAISE; END IF;
  END;
  INSERT INTO sales.cash_shift(branch_id,user_id,opening_cash) VALUES(br,v_user,0) RETURNING id INTO v_current;
  SELECT count(*) INTO n FROM inventory.stock_movement;
  BEGIN
    PERFORM pg_temp.reconcile_shift(v_shift,v_user,v_inv1,d,2000000,'BANK-1','stale');
    RAISE EXCEPTION 'accepted stale approval';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Preview mismatch%' THEN RAISE; END IF;
  END;
  digest := pg_temp.reconcile_shift(v_shift,v_user,v_inv1,d,2000000,'BANK-1',NULL);
  IF length(digest)<>64 OR pg_temp.reconcile_shift(v_shift,v_user,v_inv1,d,2000000,'BANK-1',digest)<>'already posted'
     OR (SELECT count(*) FROM inventory.stock_movement)<>n
     OR sales.shift_expected_cash(v_current)<>0 OR sales.shift_expected_cash(v_shift)<>0
     OR EXISTS (SELECT FROM sales.unposted_revenue WHERE invoice_id=v_inv1)
     OR NOT EXISTS (SELECT FROM sales.cash_shift WHERE id=v_shift AND counted_cash IS NULL AND status='open')
     OR (SELECT count(*) FROM treasury.transaction WHERE shift_id=v_shift AND status='posted')<>1
     OR (SELECT sum(l.debit-l.credit) FROM ledger.journal_line l JOIN ledger.journal_entry e ON e.id=l.entry_id
         WHERE e.entry_date=d-1 AND l.party_id=c_a AND l.account_code='1201') IS DISTINCT FROM 600000
     OR (SELECT sum(l.debit-l.credit) FROM ledger.journal_line l JOIN ledger.journal_entry e ON e.id=l.entry_id
         WHERE e.entry_date=d AND l.party_id=c_a AND l.account_code='1201') IS DISTINCT FROM -600000
     OR (SELECT count(*) FROM ledger.journal_entry e JOIN ledger.posting_batch b ON e.ref_id=b.id
         WHERE b.shift_id=v_shift AND e.entry_date=d AND e.kind IN ('sale_shift','shift_cogs'))<>2
  THEN RAISE EXCEPTION 'reconciliation invariants failed'; END IF;
END $test$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
