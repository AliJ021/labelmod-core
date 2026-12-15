BEGIN;
SET LOCAL lock_timeout = '5s';

-- The queue acknowledges work. This row records the outcome of the receipt itself.
ALTER TABLE platform.invoice_sms_dispatch
  DROP CONSTRAINT invoice_sms_dispatch_state_check,
  ADD CONSTRAINT invoice_sms_dispatch_state_check CHECK
    (state IN ('pending','sending','accepted','submitted','unknown','skipped','failed')),
  ADD COLUMN provider text DEFAULT 'melipayamak',
  ADD COLUMN reason text;
ALTER TABLE platform.invoice_sms_dispatch ALTER COLUMN provider DROP DEFAULT;

-- Evaluate the same policy at finalization and again immediately before dispatch.
CREATE FUNCTION platform.receipt_sms_block(i sales.invoice) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN i.customer_id IS NULL THEN 'فاکتور بدون مشتری است'
    WHEN i.status NOT IN ('paid','finalized') THEN 'وضعیت فاکتور تغییر کرده است'
    WHEN NOT platform.setting_bool('notify.sms_enabled',false) THEN 'ارسال پیامک فروشگاه خاموش است'
    WHEN NOT platform.setting_bool('notify.invoice_sms',false) THEN 'ارسال پیامک فاکتور خاموش است'
    WHEN NOT platform.setting_bool('notify.customer_receipts',true) THEN 'دریافت رسید برای همه خاموش است'
    WHEN NOT EXISTS (SELECT FROM sales.customer c WHERE c.id=i.customer_id
                      AND c.mobile_normalized IS NOT NULL AND coalesce(c.receipt_preference,true))
      THEN 'دریافت رسید مشتری خاموش است یا موبایل ندارد'
    WHEN i.channel='web' AND NOT platform.setting_bool('notify.accounting_web_receipt',false)
      THEN 'ارسال رسید خرید سایت از حسابداری خاموش است'
    WHEN i.payable_amount > sales.exchange_in(i.id) + coalesce((
      SELECT sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END)
        FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
       WHERE p.invoice_id=i.id AND m.kind<>'credit'
         AND p.status IN ('succeeded','settled','reconciled')),0)
      THEN 'فاکتور کامل تسویه نشده است'
  END
$$;

CREATE FUNCTION platform.capture_invoice_sms() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF pg_input_is_valid(NEW.payload->>'invoice_id','uuid') THEN
    WITH decision AS MATERIALIZED (
      SELECT i.id,platform.receipt_sms_block(i) AS blocked FROM sales.invoice i
      WHERE i.id=(NEW.payload->>'invoice_id')::uuid
    )
    INSERT INTO platform.invoice_sms_dispatch(invoice_id,state,reason)
    SELECT id,CASE WHEN blocked IS NULL THEN 'pending' ELSE 'skipped' END,blocked FROM decision
    ON CONFLICT (invoice_id) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER capture_invoice_sms AFTER INSERT ON platform.outbox_message
FOR EACH ROW WHEN (NEW.topic='invoice.finalized') EXECUTE FUNCTION platform.capture_invoice_sms();

-- A stop followed by a restart before the next worker tick must not revive queued receipts.
CREATE INDEX invoice_sms_pending ON platform.invoice_sms_dispatch(invoice_id) WHERE state='pending';

CREATE FUNCTION platform.stop_pending_receipts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_SCHEMA='sales' THEN
    UPDATE platform.invoice_sms_dispatch d
    SET state='skipped',reason='دریافت رسید برای مشتری متوقف شد',updated_at=now()
    FROM sales.invoice i
    WHERE d.state='pending' AND d.invoice_id=i.id AND i.customer_id=NEW.id;
  ELSE
    UPDATE platform.invoice_sms_dispatch d
    SET state='skipped',reason=CASE WHEN NEW.key='notify.accounting_web_receipt'
        THEN 'ارسال رسید خرید سایت متوقف شد' ELSE 'ارسال رسید در تنظیمات فروشگاه متوقف شد' END,
        updated_at=now()
    WHERE d.state='pending' AND (NEW.key<>'notify.accounting_web_receipt'
        OR EXISTS (SELECT FROM sales.invoice i WHERE i.id=d.invoice_id AND i.channel='web'));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER stop_customer_receipts AFTER UPDATE OF receipt_preference ON sales.customer
FOR EACH ROW WHEN (NEW.receipt_preference IS FALSE AND OLD.receipt_preference IS NOT FALSE)
EXECUTE FUNCTION platform.stop_pending_receipts();

CREATE TRIGGER stop_store_receipts AFTER UPDATE OF value ON platform.setting
FOR EACH ROW WHEN (NEW.key IN ('notify.sms_enabled','notify.invoice_sms','notify.customer_receipts','notify.accounting_web_receipt')
  AND NEW.value='false'::jsonb AND OLD.value IS DISTINCT FROM NEW.value)
EXECUTE FUNCTION platform.stop_pending_receipts();

UPDATE platform.setting SET help='خاموش کردن، ارسال را متوقف می‌کند. رسید خریدهای زمان خاموشی بعداً خودکار ارسال نمی‌شود.'
WHERE key='notify.sms_enabled';
UPDATE platform.setting SET help='برای خرید تسویه‌شده با شمارهٔ معتبر و اجازهٔ دریافت رسید. روشن کردن این گزینه رسیدهای زمان خاموشی را ارسال نمی‌کند.'
WHERE key='notify.invoice_sms';
COMMIT;
