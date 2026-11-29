BEGIN;

-- Existing numbered exchanges continue to resolve through their original links.
ALTER TABLE sales.exchange ADD COLUMN receipt_root_id uuid REFERENCES sales.invoice(id);
CREATE INDEX exchange_receipt_root_idx ON sales.exchange(receipt_root_id) WHERE receipt_root_id IS NOT NULL;

CREATE FUNCTION sales.exchange_receipt_root(p_invoice uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT coalesce((SELECT receipt_root_id FROM sales.exchange WHERE replacement_invoice_id=p_invoice),p_invoice)
$$;

CREATE OR REPLACE FUNCTION sales.invoice_display_number(p_invoice uuid) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT number FROM sales.invoice_number WHERE invoice_id=sales.exchange_receipt_root(p_invoice)
$$;

CREATE OR REPLACE FUNCTION sales.assign_invoice_number() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE v_number text;
BEGIN
  IF TG_OP='UPDATE' AND OLD.number IS NOT NULL THEN
    IF NEW.number IS DISTINCT FROM OLD.number THEN
      RAISE EXCEPTION 'شمارهٔ قطعی فاکتور تغییرپذیر نیست';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.number IS NULL THEN RETURN NEW; END IF;
  IF TG_OP<>'UPDATE' OR NEW.status<>'finalized' OR OLD.status NOT IN ('draft','confirmed','partially_paid') THEN
    RAISE EXCEPTION 'شمارهٔ فروش فقط هنگام نهایی‌سازی تخصیص می‌یابد';
  END IF;
  -- Internal posting identity stays unique without consuming a retail sale number.
  IF EXISTS (SELECT FROM sales.exchange e WHERE e.replacement_invoice_id=NEW.id AND e.receipt_root_id IS NOT NULL) THEN
    NEW.number := 'X-' || NEW.id::text;
    RETURN NEW;
  END IF;
  UPDATE sales.invoice_number_counter SET last_value=last_value+1 RETURNING last_value::text INTO v_number;
  IF v_number IS NULL OR length(v_number)>64 THEN RAISE EXCEPTION 'ظرفیت شمارهٔ فاکتور پایان یافته است'; END IF;
  INSERT INTO sales.invoice_number(invoice_id,number) VALUES(NEW.id,v_number);
  NEW.number := v_number;
  RETURN NEW;
END $$;

CREATE FUNCTION sales.receipt_members(p_root uuid) RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT p_root WHERE EXISTS (SELECT FROM sales.exchange WHERE receipt_root_id=p_root)
  UNION ALL SELECT replacement_invoice_id FROM sales.exchange WHERE receipt_root_id=p_root
$$;

-- Net presentation only. Posted invoices, stock movements and ledger dates remain authoritative.
CREATE FUNCTION sales.exchanged_receipt_totals(p_root uuid)
RETURNS TABLE(payable numeric, received numeric, due numeric, shipping numeric)
LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
  SELECT sum(i.payable_amount-r.value),sum(p.amount-r.refunds),
    sum(greatest(i.payable_amount-i.paid_amount-sales.exchange_in(i.id)-r.debt,0)),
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
CREATE OR REPLACE FUNCTION sales.notify_instore_purchase() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, platform, sales
AS $$
BEGIN
  IF NEW.finalized_at IS NOT NULL AND OLD.finalized_at IS NULL
     AND NEW.status IN ('finalized', 'paid') AND NEW.channel NOT IN ('web', 'instagram')
     AND sales.exchange_receipt_root(NEW.id)=NEW.id
     AND platform.setting_bool('web.push_enabled', false)
     AND EXISTS (SELECT 1 FROM sales.customer c
                  WHERE c.id=NEW.customer_id AND c.mobile_normalized IS NOT NULL) THEN
    INSERT INTO platform.outbox_message(topic, payload)
    VALUES ('web.instore_push', jsonb_build_object('invoiceId', NEW.id, 'branchId', NEW.branch_id));
  END IF;
  RETURN NEW;
END $$;
COMMIT;
