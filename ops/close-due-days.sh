#!/usr/bin/env bash
# =====================================================================
# بستن خودکار دوره ثبت فروش سایت — برای اجرای شبانه با cron
# =====================================================================
# **این اسکریپت موجودی را دست نمی‌زند.** کالا در همان لحظه فروش از
# انبار خارج شده؛ آنچه اینجا بسته می‌شود فقط سند حسابداری درآمد و
# بهای تمام‌شده است.
#
# نصب روی سرور (هر شب ساعت ۳ بامداد به وقت تهران):
#
#   0 3 * * *  DATABASE_URL='…' \
#              /srv/labelmod/ops/close-due-days.sh >> /var/log/labelmod-close.log 2>&1
#
# ساعت را با منطقه زمانی سرور هماهنگ کنید؛ خودِ تابع «امروز» را از
# تنظیم `platform.timezone` می‌خواند، نه از ساعت cron.
#
# `LABELMOD_ACTOR` لازم نیست ست شود: پیش‌فرضش کاربر «سیستم» است که
# `db/seed/040_reference.sql` می‌سازد و هرگز نمی‌تواند وارد شود (نه
# رمز، نه PIN، غیرفعال). نام همان کاربر کنار هر سند شبانه می‌ماند.
#
# اگر `sales.auto_close_channel_day` خاموش باشد، این اسکریپت هیچ کاری
# نمی‌کند و بی‌سروصدا برمی‌گردد — کلید در تنظیمات است، نه در cron.
# =====================================================================
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?DATABASE_URL تنظیم نشده است}"
# کاربر «سیستم» که seed می‌سازد. شناسه‌اش ثابت است تا cron بتواند
# بدون جست‌وجو صدایش بزند. اگر کاربر دیگری می‌خواهید، متغیر را ست کنید.
LABELMOD_ACTOR="${LABELMOD_ACTOR:-00000000-0000-7000-8000-0000000000f1}"

export PGCLIENTENCODING="${PGCLIENTENCODING:-UTF8}"

echo "── $(date '+%Y-%m-%d %H:%M:%S') — بستن دوره‌های سررسیدشده"

# An isolated failure must not block other days. Keep the nightly marker unset
# while a previous channel day still needs work, including a late grace window.
# An unrelated, historical cash shift is not closed by this task.
psql -X -v ON_ERROR_STOP=1 -v actor="$LABELMOD_ACTOR" -q -d "$DATABASE_URL" <<'SQL'
BEGIN;
SELECT platform.set_actor(:'actor'::uuid);
SELECT business_date AS "تاریخ", channel AS "کانال",
       coalesce(skipped, 'بسته شد') AS "نتیجه"
  FROM sales.close_due_channel_days(:'actor'::uuid)
 ORDER BY business_date, channel;
COMMIT;

SELECT platform.setting_bool('sales.auto_close_channel_day',true) AND EXISTS (
  SELECT FROM ledger.posting_batch b WHERE b.kind='channel_day' AND b.status='open'
    AND b.business_date<platform.business_date()
    AND EXISTS (SELECT FROM sales.invoice i WHERE i.posting_batch_id=b.id
      AND i.status IN ('finalized','paid','partially_returned','returned'))
) AS retry_needed \gset
\if :retry_needed
  \echo 'فروش آنلاین روزهای گذشته هنوز منتظر ثبت است. نوبت بعد دوباره بررسی می‌شود.'
  DO $$ BEGIN RAISE EXCEPTION 'channel posting incomplete'; END $$;
\endif
SQL

echo "✓ بررسی ثبت روزهای گذشتهٔ کانال‌های آنلاین انجام شد"
