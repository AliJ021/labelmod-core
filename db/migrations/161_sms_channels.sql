BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE platform.invoice_sms_dispatch ADD COLUMN webhook_pending boolean NOT NULL DEFAULT false;
ALTER TABLE platform.invoice_sms_dispatch ADD COLUMN recipient_tail varchar(4);
UPDATE platform.invoice_sms_dispatch SET state='skipped',reason='سرویس زمان خرید مشخص نیست',updated_at=now()
WHERE state='pending' AND provider IS NULL;

ALTER TABLE platform.manager_digest DROP CONSTRAINT manager_digest_state_check,
  ADD CONSTRAINT manager_digest_state_check CHECK (state IN ('queued','sending','accepted','unknown','skipped','failed'));

-- Do not revive a dry run if the operator switches to live service before a drain.
CREATE FUNCTION platform.mark_test_sms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF platform.setting_text('notify.sms_provider','log')='log' THEN
    NEW.payload := NEW.payload || '{"sms_test_mode":true}'::jsonb;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mark_test_sms BEFORE INSERT ON platform.outbox_message
FOR EACH ROW WHEN (NEW.topic IN ('health.alert','cheque.due','customer.receipt_otp','auth.sms_otp'))
EXECUTE FUNCTION platform.mark_test_sms();


UPDATE platform.manager_digest d SET state='unknown',updated_at=now()
WHERE state='queued' AND EXISTS (SELECT FROM platform.outbox_message o
  WHERE o.topic='manager.digest' AND o.payload->>'date'=d.report_date::text AND o.status IN ('sent','dead'))
  AND NOT EXISTS (SELECT FROM platform.outbox_message o
  WHERE o.topic='manager.digest' AND o.payload->>'date'=d.report_date::text AND o.status IN ('pending','sending'));

DROP FUNCTION platform.receipt_sms_block(sales.invoice);
-- Evaluate the same policy at finalization and again immediately before dispatch.
CREATE FUNCTION platform.receipt_sms_block(i sales.invoice, for_hook boolean DEFAULT false) RETURNS text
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
    WHEN i.payable_amount > sales.exchange_in(i.id) + coalesce((
      SELECT sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END)
        FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
       WHERE p.invoice_id=i.id AND m.kind<>'credit'
         AND p.status IN ('succeeded','settled','reconciled')),0)
      THEN 'فاکتور کامل تسویه نشده است'
  END
$$;

CREATE OR REPLACE FUNCTION platform.capture_invoice_sms() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF pg_input_is_valid(NEW.payload->>'invoice_id','uuid') THEN
    WITH decision AS MATERIALIZED (
      SELECT i.id, platform.receipt_sms_block(i) AS blocked,
        CASE WHEN platform.setting_bool('notify.webhook_enabled',false)
          AND btrim(platform.setting_text('notify.webhook_url',''))<>''
        THEN platform.receipt_sms_block(i,true) IS NULL ELSE false END AS hook
      FROM sales.invoice i
      WHERE i.id=(NEW.payload->>'invoice_id')::uuid
    ), captured AS (
      INSERT INTO platform.invoice_sms_dispatch(invoice_id,state,reason,provider,webhook_pending)
      SELECT id,CASE WHEN blocked IS NULL THEN 'pending' ELSE 'skipped' END,
        blocked,platform.setting_text('notify.sms_provider','log'),hook FROM decision
      ON CONFLICT (invoice_id) DO NOTHING RETURNING invoice_id,webhook_pending
    )
    INSERT INTO platform.outbox_message(topic,payload)
    SELECT 'invoice.webhook',jsonb_build_object('invoice_id',invoice_id)
      FROM captured WHERE webhook_pending;
  END IF;
  RETURN NEW;
END $$;

CREATE INDEX invoice_hook_pending ON platform.invoice_sms_dispatch(invoice_id) WHERE webhook_pending;
CREATE OR REPLACE FUNCTION platform.stop_pending_receipts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_SCHEMA='sales' THEN
    UPDATE platform.invoice_sms_dispatch d SET webhook_pending=false FROM sales.invoice i
    WHERE d.webhook_pending AND d.invoice_id=i.id AND i.customer_id=NEW.id;
    UPDATE platform.invoice_sms_dispatch d
    SET state='skipped',reason='دریافت رسید برای مشتری متوقف شد',updated_at=now()
    FROM sales.invoice i
    WHERE d.state='pending' AND d.invoice_id=i.id AND i.customer_id=NEW.id;
  ELSE
    IF NEW.key IN ('notify.webhook_enabled','notify.webhook_url','notify.customer_receipts','notify.accounting_web_receipt') THEN
      UPDATE platform.invoice_sms_dispatch d SET webhook_pending=false WHERE d.webhook_pending
        AND (NEW.key<>'notify.accounting_web_receipt' OR EXISTS (
          SELECT FROM sales.invoice i WHERE i.id=d.invoice_id AND i.channel='web'));
    END IF;
    IF NEW.key IN ('notify.sms_enabled','notify.sms_provider') THEN
      UPDATE platform.manager_digest SET state='skipped',updated_at=now() WHERE state='queued';
    END IF;
    IF NEW.key IN ('notify.webhook_enabled','notify.webhook_url','notify.sms_provider') THEN RETURN NEW; END IF;
    UPDATE platform.invoice_sms_dispatch d
    SET state='skipped',reason=CASE WHEN NEW.key='notify.accounting_web_receipt'
        THEN 'ارسال رسید خرید سایت متوقف شد' ELSE 'ارسال رسید در تنظیمات فروشگاه متوقف شد' END,
        updated_at=now()
    WHERE d.state='pending' AND (NEW.key<>'notify.accounting_web_receipt'
        OR EXISTS (SELECT FROM sales.invoice i WHERE i.id=d.invoice_id AND i.channel='web'));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER stop_changed_channel AFTER UPDATE OF value ON platform.setting
FOR EACH ROW WHEN (OLD.value IS DISTINCT FROM NEW.value AND
  (NEW.key IN ('notify.webhook_url','notify.sms_provider') OR (NEW.key='notify.webhook_enabled' AND NEW.value='false'::jsonb)))
EXECUTE FUNCTION platform.stop_pending_receipts();

CREATE FUNCTION platform.stop_pending_digest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE platform.manager_digest SET state='skipped',updated_at=now() WHERE state='queued';
  RETURN NEW;
END $$;
CREATE TRIGGER stop_pending_digest AFTER UPDATE OF digest_enabled ON platform.melipayamak_credential
FOR EACH ROW WHEN (OLD.digest_enabled AND NOT NEW.digest_enabled) EXECUTE FUNCTION platform.stop_pending_digest();

UPDATE platform.setting SET help='برای متن آزاد ملی‌پیامک خط عددی تأییدشده لازم است. پترن خدماتی به این خط نیاز ندارد.' WHERE key='notify.sms_sender';
UPDATE platform.setting SET help='در حالت آزمایشی پیامک ارسال نمی‌شود و متن در لاگ نمی‌آید. پیام‌رسان مسیر مستقلی دارد.' WHERE key='notify.sms_provider';
COMMIT;
