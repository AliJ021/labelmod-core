BEGIN;
SET LOCAL lock_timeout = '5s';

-- Existing records are evidence. Index them without rewriting or merging historical collisions.
CREATE INDEX posted_inbound_reference ON treasury.transaction
  (to_account_id, treasury.deposit_reference(ref_no))
  WHERE status='posted' AND purpose IN ('transfer','customer_receipt') AND ref_no IS NOT NULL;

CREATE OR REPLACE FUNCTION treasury.check_transfer_reference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ref text := treasury.deposit_reference(NEW.ref_no);
  bank boolean;
BEGIN
  SELECT kind='bank' INTO bank FROM treasury.account WHERE id=NEW.to_account_id FOR UPDATE;
  IF NOT FOUND OR (NOT bank AND NEW.purpose='transfer') THEN RETURN NEW; END IF;
  IF ref='' THEN RAISE EXCEPTION 'شماره پیگیری معتبر نیست.'; END IF;
  IF EXISTS (SELECT FROM treasury.transaction t
      WHERE t.to_account_id=NEW.to_account_id AND t.status='posted'
        AND t.purpose IN ('transfer','customer_receipt') AND (bank OR t.purpose='customer_receipt')
        AND t.id IS DISTINCT FROM NEW.id AND treasury.deposit_reference(t.ref_no)=ref) THEN
    RAISE EXCEPTION 'این شماره پیگیری قبلاً برای همین حساب ثبت شده است.';
  END IF;
  IF bank AND EXISTS (SELECT FROM treasury.bank_deposit d WHERE d.bank_id=NEW.to_account_id AND d.bank_ref=ref) THEN
    RAISE EXCEPTION 'این واریز قبلاً در تطبیق بانک ثبت شده است.';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER check_transfer_reference ON treasury.transaction;
CREATE TRIGGER check_transfer_reference BEFORE INSERT OR UPDATE OF status,ref_no,to_account_id,purpose
  ON treasury.transaction FOR EACH ROW
  WHEN (NEW.status='posted' AND NEW.purpose IN ('transfer','customer_receipt') AND NEW.ref_no IS NOT NULL)
  EXECUTE FUNCTION treasury.check_transfer_reference();

-- Use the same lock in both directions. A conflict rolls back the entire settlement, including its entry.
CREATE FUNCTION treasury.check_deposit_reference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM FROM treasury.account WHERE id=NEW.bank_id FOR UPDATE;
  NEW.bank_ref := treasury.deposit_reference(NEW.bank_ref);
  IF EXISTS (SELECT FROM treasury.transaction t WHERE t.to_account_id=NEW.bank_id
      AND t.status='posted' AND t.purpose IN ('transfer','customer_receipt')
      AND treasury.deposit_reference(t.ref_no)=NEW.bank_ref) THEN
    RAISE EXCEPTION 'این شماره پیگیری در خزانه ثبت شده است. گردش بانک را بررسی کنید.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_deposit_reference BEFORE INSERT ON treasury.bank_deposit
  FOR EACH ROW EXECUTE FUNCTION treasury.check_deposit_reference();

-- Existing paid drafts can predate checkout holds. Let sync_checkout_hold reserve only
-- the missing delta. A shortage must abort the upgrade, never release a paid cart.
LOCK TABLE sales.invoice, sales.invoice_line, treasury.payment, sales.checkout_hold IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO sales.checkout_hold(invoice_id,state,expires_at)
SELECT i.id,'active',NULL FROM sales.invoice i
WHERE i.status='draft' AND i.channel IN ('pos','instagram')
  AND EXISTS (SELECT FROM treasury.payment p WHERE p.invoice_id=i.id AND p.status NOT IN ('failed','reversed'))
  AND NOT EXISTS (SELECT FROM sales.instagram_order o WHERE o.invoice_id=i.id)
  AND NOT EXISTS (SELECT FROM sales.exchange e WHERE e.replacement_invoice_id=i.id)
ORDER BY i.id
ON CONFLICT(invoice_id) DO UPDATE SET state='active',expires_at=NULL;

CREATE OR REPLACE FUNCTION platform.receipt_sms_block(i sales.invoice, for_hook boolean DEFAULT false) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN i.customer_id IS NULL THEN 'فاکتور بدون مشتری است'
    WHEN i.status NOT IN ('paid','finalized') THEN 'وضعیت فاکتور تغییر کرده است'
    WHEN NOT for_hook AND NOT platform.setting_bool('notify.sms_enabled',false) THEN 'ارسال پیامک فروشگاه خاموش است'
    WHEN NOT for_hook AND NOT platform.setting_bool('notify.invoice_sms',false) THEN 'ارسال پیامک فاکتور خاموش است'
    WHEN NOT platform.setting_bool('notify.customer_receipts',true) THEN 'دریافت رسید برای همه خاموش است'
    WHEN NOT EXISTS (SELECT FROM sales.customer c WHERE c.id=i.customer_id
                      AND c.mobile_normalized IS NOT NULL AND coalesce(c.receipt_preference,true))
      THEN 'دریافت رسید مشتری خاموش است یا موبایل ندارد'
    WHEN i.channel='web' AND NOT platform.setting_bool('notify.accounting_web_receipt',false)
      THEN 'ارسال رسید خرید سایت از حسابداری خاموش است'
    WHEN i.payable_amount > sales.exchange_in(i.id) + sales.receipt_allocated(i.id) + coalesce((
      SELECT sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END)
        FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
       WHERE p.invoice_id=i.id AND m.kind<>'credit'
         AND p.status IN ('succeeded','settled','reconciled')),0)
      THEN 'فاکتور کامل تسویه نشده است'
  END
$$;

COMMIT;
