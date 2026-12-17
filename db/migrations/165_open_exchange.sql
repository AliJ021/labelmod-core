BEGIN;
SET LOCAL lock_timeout='5s';

-- برگشت با اعتبار مشتری قطعی است. هر تحویل موقت تا پایان پرونده در انبار غیرقابل فروش می‌ماند.
CREATE TABLE sales.open_exchange (
 id uuid PRIMARY KEY DEFAULT platform.uuid_v7(),
 root_id uuid NOT NULL REFERENCES sales.invoice,
 return_id uuid NOT NULL UNIQUE REFERENCES sales.sale_return,
 warehouse_id uuid NOT NULL REFERENCES inventory.warehouse,
 custody_id uuid NOT NULL UNIQUE REFERENCES inventory.warehouse,
 actor_id uuid NOT NULL REFERENCES identity.app_user,
 opened_at timestamptz NOT NULL DEFAULT now(),
 version integer NOT NULL DEFAULT 1,
 closed_at timestamptz,
 adjustment_id uuid UNIQUE REFERENCES ledger.journal_entry,
 refund_id uuid UNIQUE REFERENCES treasury.payment,
 CHECK ((closed_at IS NULL)=(adjustment_id IS NULL))
);
CREATE UNIQUE INDEX one_open_exchange ON sales.open_exchange(root_id) WHERE closed_at IS NULL;
CREATE TABLE sales.exchange_loan (
 id uuid PRIMARY KEY DEFAULT platform.uuid_v7(),
 case_id uuid NOT NULL REFERENCES sales.open_exchange,
 variation_id uuid NOT NULL REFERENCES catalog.variation,
 price platform.money NOT NULL CHECK(price>0),
 actor_id uuid NOT NULL REFERENCES identity.app_user,
 delivered_at timestamptz NOT NULL DEFAULT now(),
 returned_at timestamptz
);
CREATE INDEX open_exchange_history ON sales.open_exchange(root_id);
CREATE INDEX exchange_loan_case ON sales.exchange_loan(case_id);

CREATE FUNCTION sales.move_exchange_loan(p_id uuid,p_actor uuid,p_back boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  item sales.exchange_loan%ROWTYPE;
  c sales.open_exchange%ROWTYPE;
  src uuid; dst uuid; moved inventory.movement_result;
BEGIN
  SELECT * INTO STRICT item FROM sales.exchange_loan WHERE id=p_id FOR UPDATE;
  SELECT * INTO STRICT c FROM sales.open_exchange WHERE id=item.case_id FOR UPDATE;
  IF c.closed_at IS NOT NULL OR item.returned_at IS NOT NULL OR
    (NOT p_back AND EXISTS (SELECT FROM inventory.stock_movement WHERE ref_type='exchange_loan' AND ref_id=p_id))
    THEN RAISE EXCEPTION 'این تحویل قبلاً تعیین تکلیف شده است'; END IF;
  src:=CASE WHEN p_back THEN c.custody_id ELSE c.warehouse_id END;
  dst:=CASE WHEN p_back THEN c.warehouse_id ELSE c.custody_id END;
  PERFORM inventory.lock_stock(item.variation_id,src);
  IF NOT EXISTS(SELECT FROM inventory.stock_balance WHERE variation_id=item.variation_id AND warehouse_id=src
    AND on_hand-reserved>=1 FOR UPDATE) THEN RAISE EXCEPTION 'موجودی آزاد کافی نیست'; END IF;
  moved:=inventory.apply_movement(item.variation_id,src,-1,'transfer_out','exchange_loan',p_id,p_actor);
  PERFORM inventory.apply_movement(item.variation_id,dst,1,'transfer_in','exchange_loan',p_id,p_actor,
    p_unit_cost=>moved.unit_cost,p_value_delta=>-moved.value_delta);
  IF p_back THEN UPDATE sales.exchange_loan SET returned_at=now() WHERE id=p_id; END IF;
END $$;

CREATE OR REPLACE FUNCTION sales.exchange_complete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE r sales.sale_return%ROWTYPE; i sales.invoice%ROWTYPE; o sales.invoice%ROWTYPE;
BEGIN
 SELECT * INTO r FROM sales.sale_return WHERE id=NEW.return_id;
 SELECT * INTO i FROM sales.invoice WHERE id=NEW.replacement_invoice_id;
 SELECT * INTO o FROM sales.invoice WHERE id=NEW.original_invoice_id;
 IF r.status<>'posted' OR r.invoice_id<>NEW.original_invoice_id
 OR i.status NOT IN ('finalized','paid','partially_returned','returned')
 OR i.payable_amount<>NEW.replacement_value OR r.net_amount+r.tax_amount<>NEW.returned_value
 OR r.receivable_applied<>NEW.debt_applied
 OR i.paid_amount<>NEW.collect_amount
 OR i.branch_id<>o.branch_id OR i.customer_id IS DISTINCT FROM o.customer_id
 OR EXISTS(SELECT 1 FROM inventory.warehouse WHERE id=i.warehouse_id AND kind IN ('defective','in_transit'))
 THEN RAISE EXCEPTION 'تعویض ناقص یا تسویه ناسازگار است'; END IF;
 IF EXISTS (SELECT FROM sales.open_exchange c WHERE c.return_id=r.id) THEN
   IF NOT EXISTS (SELECT FROM sales.open_exchange c
     JOIN ledger.journal_entry j ON j.id=c.adjustment_id AND j.ref_id=c.id AND j.ref_type='exchange_close'
     LEFT JOIN treasury.payment p ON p.id=c.refund_id AND p.return_id=r.id AND p.direction='out' AND p.status='succeeded'
     WHERE c.return_id=r.id AND c.root_id=NEW.receipt_root_id AND c.closed_at IS NOT NULL
       AND r.refund_amount=0 AND r.credit_applied=NEW.returned_value AND NEW.debt_applied=0
       AND coalesce(p.amount,0)=NEW.refund_amount)
   THEN RAISE EXCEPTION 'تسویهٔ تعویض باز ناقص است'; END IF;
 ELSIF r.kind<>'exchange' OR r.credit_applied<>0 OR r.refund_amount<>NEW.refund_amount THEN
   RAISE EXCEPTION 'تعویض ناقص یا تسویه ناسازگار است';
 END IF;
 PERFORM platform.audit('exchange.post','exchange',NEW.id::text,to_jsonb(NEW),NEW.actor_id);
 RETURN NULL;
END $$;

-- A cash-only close has no replacement invoice but still needs a net receipt.
CREATE OR REPLACE FUNCTION sales.receipt_members(p_root uuid) RETURNS TABLE(id uuid)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT p_root WHERE EXISTS (SELECT FROM sales.exchange WHERE receipt_root_id=p_root)
    OR EXISTS (SELECT FROM sales.open_exchange WHERE root_id=p_root AND closed_at IS NOT NULL)
  UNION ALL SELECT replacement_invoice_id FROM sales.exchange WHERE receipt_root_id=p_root
$$;

CREATE OR REPLACE FUNCTION sales.exchanged_receipt_totals(p_root uuid) RETURNS TABLE(payable numeric, received numeric, due numeric, shipping numeric)
    LANGUAGE sql STABLE STRICT
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT sum(i.payable_amount-r.value),sum(p.amount+sales.receipt_allocated(i.id)-r.refunds),
    sum(greatest(i.payable_amount-i.paid_amount-sales.exchange_in(i.id)-sales.receipt_allocated(i.id)-r.debt,0)),
    sum(i.shipping_amount-r.shipping)
  FROM sales.receipt_members(p_root) member JOIN sales.invoice i ON i.id=member.id
  CROSS JOIN LATERAL (SELECT coalesce(sum(net_amount+tax_amount+shipping_amount),0) AS value,
    coalesce(sum(receivable_applied),0) AS debt,coalesce(sum(refund_amount+coalesce((SELECT p.amount FROM sales.open_exchange c JOIN treasury.payment p ON p.id=c.refund_id WHERE c.return_id=sales.sale_return.id),0)),0) AS refunds,
    coalesce(sum(shipping_amount),0) AS shipping FROM sales.sale_return WHERE invoice_id=i.id AND status='posted') r
  CROSS JOIN LATERAL (SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) amount
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
    WHERE p.invoice_id=i.id AND m.kind<>'credit' AND p.status IN ('succeeded','settled','reconciled')) p
  HAVING count(*)>0
$$;
COMMIT;
