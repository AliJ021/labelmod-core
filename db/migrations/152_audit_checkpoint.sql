BEGIN;

CREATE TABLE platform.audit_checkpoint (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  last_id bigint NOT NULL,
  last_hash text NOT NULL,
  verified_at timestamptz NOT NULL
);

-- The scheduler runs this transaction as the maintenance owner. One MVCC snapshot
-- supplies both the full verification and its high-water mark.
CREATE FUNCTION platform.refresh_audit_checkpoint() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  LOCK TABLE platform.audit_checkpoint IN SHARE ROW EXCLUSIVE MODE;
  DELETE FROM platform.audit_checkpoint;
  INSERT INTO platform.audit_checkpoint(last_id,last_hash,verified_at)
  SELECT id,hash,statement_timestamp() FROM platform.audit_log
  WHERE NOT EXISTS (SELECT FROM platform.audit_check)
  ORDER BY id DESC LIMIT 1;
END $$;

CREATE FUNCTION platform.recent_audit_problems() RETURNS TABLE(problem text)
LANGUAGE plpgsql STABLE AS $$
DECLARE checkpoint platform.audit_checkpoint%ROWTYPE;
BEGIN
  SELECT cp.* INTO checkpoint
  FROM platform.audit_checkpoint cp
  JOIN platform.audit_log a ON a.id=cp.last_id AND a.hash=cp.last_hash
  WHERE cp.verified_at >= statement_timestamp()-interval '25 hours';
  IF NOT FOUND THEN
    RETURN QUERY SELECT ac.problem FROM platform.audit_check ac;
    RETURN;
  END IF;
  RETURN QUERY
  WITH recent AS (
    SELECT a.*, lag(a.hash,1,checkpoint.last_hash) OVER (ORDER BY a.id) AS expected_prev
    FROM platform.audit_log a WHERE a.id>checkpoint.last_id
  )
  SELECT CASE WHEN r.prev_hash IS DISTINCT FROM r.expected_prev THEN 'broken_link' ELSE 'content_changed' END
  FROM recent r WHERE r.prev_hash IS DISTINCT FROM r.expected_prev OR NOT
    platform.audit_content_matches(r.hash,r.hash_version,r.prev_hash,r.at,r.actor_id,
      r.action,r.entity,r.entity_id,r.after,r.before,r.reason,r.correlation_id);
END $$;

CREATE OR REPLACE FUNCTION platform.health_alerts()
 RETURNS TABLE(code text, severity text, title text, n bigint, detail text)
 LANGUAGE sql
 STABLE
AS $function$
  -- درآمدی که به دفتر نرفته — فقط روزهای گذشته.
  SELECT 'unposted_revenue', 'critical', 'درآمد ثبت‌نشده در دفتر',
         count(*)::bigint,
         'قدیمی‌ترین: ' || coalesce(min(business_date)::text, '—')
    FROM sales.unposted_revenue
   WHERE business_date < platform.business_date()

  UNION ALL
  -- پیامی که هرگز نرفت.
  SELECT 'outbox_dead', 'warn', 'پیام‌های نرفته',
         count(*)::bigint,
         coalesce(string_agg(DISTINCT topic, '، '), '—')
    FROM platform.outbox_dead

  UNION ALL
  -- مانده انبار با جمع حرکت‌ها نمی‌خواند.
  SELECT 'stock_mismatch', 'critical', 'مغایرت مانده انبار با حرکت‌ها',
         count(*)::bigint, '—'
    FROM inventory.balance_check
   WHERE qty_diff <> 0 OR value_diff <> 0

  UNION ALL
  -- حساب موجودی کالا در دفتر با ارزش واقعی انبار نمی‌خواند.
  SELECT 'ledger_divergence', 'critical', 'واگرایی دفتر با ارزش انبار',
         count(*)::bigint,
         coalesce(max(to_char(diff, 'FM999999999999999')), '—')
    FROM inventory.ledger_check
   WHERE diff <> 0

  UNION ALL
  -- سطر سندی که به شخص ناموجود اشاره می‌کند.
  SELECT 'party_orphan', 'critical', 'سطر سند با شخص ناموجود',
         count(*)::bigint,
         coalesce(string_agg(DISTINCT problem, '، '), '—')
    FROM ledger.party_check

  UNION ALL
  -- دست‌کاری یا گسست در زنجیره حسابرسی.
  SELECT 'audit_tamper', 'critical', 'دست‌کاری در دفتر حسابرسی',
         count(*)::bigint,
         coalesce(string_agg(DISTINCT problem, '، '), '—')
    FROM platform.recent_audit_problems()

  UNION ALL
  -- تمرین بازیابی عقب افتاده. اینجا «تعداد» معنا ندارد، پس ۰ یا ۱.
  SELECT 'restore_drill', 'warn', 'تمرین بازیابی بکاپ',
         (SELECT count(*)::bigint FROM platform.restore_drill_status
           WHERE status IN ('never','overdue')),
         (SELECT coalesce(status, '—') FROM platform.restore_drill_status)

  UNION ALL
  -- چک سررسیدشده یا نزدیک.
  SELECT 'cheque_due', 'warn', 'چک سررسیدشده یا نزدیک',
         count(*)::bigint,
         coalesce(min(due_on)::text, '—')
    FROM treasury.cheque_due
   WHERE urgency <> 'future'

  UNION ALL
  -- سال مالی بعد تعریف نشده: روز بعد از آخرین روز، هیچ سندی ثبت نمی‌شود.
  SELECT 'fiscal_year_ending', r.severity, 'سال مالی بعد تعریف نشده است', r.n, r.detail
    FROM ledger.fiscal_year_runway(platform.business_date()) r

  UNION ALL
  -- پرداخت کارت‌خوان/درگاه که دو روز پس از موعد تسویه هنوز تسویه نشده: پایانهٔ
  -- تعریف‌نشده یا مبهم، تسویهٔ خودکار خاموش یا ناموفق (مهاجرت ۱۲۱).
  SELECT 'unsettled_terminal', 'warn', 'پرداخت کارتی یا درگاهی تسویه‌نشده',
         count(*)::bigint,
         coalesce('قدیمی‌ترین: ' || min(x.day)::text, '—')
    FROM (SELECT platform.business_date(p.occurred_at) AS day, a.settlement_days AS sd
            FROM treasury.payment p
            JOIN treasury.payment_method m ON m.code = p.method_code
            LEFT JOIN treasury.account a ON a.id = p.account_id
           WHERE m.kind IN ('card_reader','gateway') AND p.status = 'succeeded'
             AND p.settlement_id IS NULL) x
   WHERE x.day < platform.business_date() - coalesce(x.sd, 0) - 2

  UNION ALL
  -- بکاپ موفقی در مهلت ساخته نشده (مهاجرت ۱۲۲). «هرگز» هم همین است.
  SELECT 'backup_stale', 'critical', 'بکاپ تازه‌ای ساخته نشده است',
         (s.backup_state <> 'ok')::int::bigint,
         CASE s.backup_state WHEN 'never' THEN 'هیچ بکاپی ثبت نشده'
              ELSE 'آخرین: ' || platform.business_date(s.last_created_at)::text END
    FROM platform.backup_status s

  UNION ALL
  -- نسخهٔ بیرون از سرور: کسی در مهلت بکاپ را از پنل دانلود نکرده (مهاجرت ۱۲۲).
  SELECT 'backup_offsite_stale', 'warn', 'نسخهٔ بیرون از سرور قدیمی است',
         (s.offsite_state <> 'ok')::int::bigint,
         CASE s.offsite_state WHEN 'never' THEN 'هیچ بکاپی دانلود نشده'
              ELSE 'آخرین دانلود: ' || platform.business_date(s.last_downloaded_at)::text END
    FROM platform.backup_status s

  UNION ALL
  -- پرداخت «در انتظار/نامعلوم» که بیش از یک ساعت مانده، به‌علاوهٔ قصد درگاهی
  -- که آخرین رویدادش «نامعلوم» است. هیچ‌کدام خودکار حل نمی‌شوند (مهاجرت ۱۲۲).
  SELECT 'payment_unresolved', 'warn', 'پرداخت بلاتکلیف منتظر بررسی',
         count(*)::bigint,
         coalesce('قدیمی‌ترین: ' || platform.business_date(min(x.at))::text, '—')
    FROM (SELECT p.occurred_at AS at
            FROM treasury.payment p
           WHERE p.status IN ('pending','unknown')
             AND p.occurred_at < clock_timestamp() - interval '1 hour'
          UNION ALL
          SELECT e.created_at
            FROM (SELECT DISTINCT ON (intent_id) intent_id, state, created_at
                    FROM sales.provider_intent_event
                   ORDER BY intent_id, version DESC) e
           WHERE e.state = 'unknown'
             AND e.created_at < clock_timestamp() - interval '1 hour') x
$function$;
COMMIT;
