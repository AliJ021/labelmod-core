BEGIN;
SET LOCAL lock_timeout = '5s';

-- NULL means the customer has no individual choice. Keep historical consent evidence intact.
ALTER TABLE sales.customer ADD COLUMN receipt_preference boolean, ADD COLUMN marketing_preference boolean;
UPDATE sales.customer c SET
  receipt_preference = CASE WHEN c.consent_sms THEN true WHEN EXISTS (
    SELECT FROM platform.audit_log a WHERE a.entity='customer' AND a.entity_id=c.id::text
    AND ((a.action='customer.update' AND a.after->'consentSms'='false'::jsonb)
      OR (a.action='customer.sms_consent' AND a.after->'receipt'='false'::jsonb))) THEN false END,
  marketing_preference = CASE WHEN c.consent_marketing THEN true WHEN EXISTS (
    SELECT FROM platform.audit_log a WHERE a.entity='customer' AND a.entity_id=c.id::text
    AND ((a.action='customer.update' AND a.after->'consentMarketing'='false'::jsonb)
      OR (a.action='customer.sms_consent' AND a.after->'marketing'='false'::jsonb))) THEN false END;
INSERT INTO platform.setting(key,value,description,kind,label,group_key,help,sort_order,permission,is_editable) VALUES
 ('notify.customer_receipts','true','تنظیم دریافت رسید مشتریان','bool','دریافت رسید خرید برای مشتریان','notify','خاموش کردن، رسید را برای همه متوقف می‌کند. استثناهای هر مشتری در پرونده او حفظ می‌شوند.',46,'settings.manage',true),
 ('notify.customer_offers','true','تنظیم دریافت پیشنهادها','bool','دریافت پیشنهادها برای مشتریان','notify','فهرست مخاطبان پیشنهادها را فعال می‌کند. مشتریانی که خاموش کرده‌اید از فهرست کنار می‌مانند.',47,'settings.manage',true);
UPDATE platform.setting SET is_editable=false,help='تنظیم کنونی در «دریافت رسید خرید برای مشتریان» و پرونده هر مشتری است.' WHERE key='notify.invoice_sms_requires_consent';
COMMIT;
