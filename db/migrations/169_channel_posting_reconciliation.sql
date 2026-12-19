BEGIN;
SET LOCAL lock_timeout='5s';

-- No backfill. Retain the last isolated error class, never the raw SQL message.
ALTER TABLE ledger.posting_batch
  ADD COLUMN close_error_code text,
  ADD COLUMN close_attempted_at timestamptz;

-- Concurrent posting is already serialized by post_batch's row lock. Also reject
-- pre-existing journal references on an open batch, including incomplete pairs.
CREATE FUNCTION sales.verify_channel_posting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.sale_entry_id IS NOT NULL OR OLD.cogs_entry_id IS NOT NULL OR EXISTS (
    SELECT FROM ledger.journal_entry e
    WHERE e.ref_type='posting_batch' AND e.ref_id=NEW.id AND e.kind IN ('sale_shift','shift_cogs')
      AND (e.id IS DISTINCT FROM CASE e.kind WHEN 'sale_shift' THEN NEW.sale_entry_id ELSE NEW.cogs_entry_id END
        OR e.entry_date<>NEW.business_date OR e.branch_id<>NEW.branch_id OR e.status NOT IN ('confirmed','final'))
  ) OR EXISTS (
    SELECT FROM sales.invoice i WHERE i.posting_batch_id=NEW.id
      AND i.status IN ('finalized','paid','partially_returned','returned') AND (
        i.branch_id<>NEW.branch_id OR i.channel<>NEW.channel OR platform.business_date(i.occurred_at)<>NEW.business_date
        OR (i.gross_amount>0 AND NEW.sale_entry_id IS NULL) OR (i.cogs_amount>0 AND NEW.cogs_entry_id IS NULL)
        OR EXISTS (SELECT FROM ledger.journal_entry e WHERE e.ref_id=i.id AND e.kind IN ('sale_shift','shift_cogs'))
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE='LM401', MESSAGE='تاریخ یا سند قبلی فروش نیاز به تطبیق دارد.';
  END IF;
  NEW.close_error_code := NULL;
  NEW.close_attempted_at := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_channel_posting BEFORE UPDATE OF status ON ledger.posting_batch
  FOR EACH ROW WHEN (OLD.status='open' AND NEW.status='posted' AND NEW.kind='channel_day')
  EXECUTE FUNCTION sales.verify_channel_posting();

CREATE OR REPLACE FUNCTION sales.close_due_channel_days(
  p_actor uuid, p_now timestamptz, p_branches uuid[]
) RETURNS TABLE (
  batch_id uuid, branch_id uuid, channel text, business_date date,
  sale_entry uuid, cogs_entry uuid, skipped text
) LANGUAGE plpgsql AS $$
DECLARE
  b record;
  grace interval := make_interval(hours => platform.setting_int('sales.auto_close_after_hours',2));
  today date := platform.business_date(p_now);
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'بستن دوره ثبت بدون کاربر عامل مجاز نیست.'; END IF;
  IF NOT platform.setting_bool('sales.auto_close_channel_day',true) THEN RETURN; END IF;
  FOR b IN
    SELECT pb.id,pb.branch_id,pb.channel,pb.business_date
    FROM ledger.posting_batch pb
    WHERE pb.kind='channel_day' AND pb.status='open'
      AND (p_branches IS NULL OR pb.branch_id=ANY(p_branches))
      AND pb.business_date<today AND p_now>=platform.business_day_start(pb.business_date+1)+grace
    ORDER BY pb.business_date,pb.branch_id,pb.channel
    FOR UPDATE OF pb SKIP LOCKED
  LOOP
    batch_id:=b.id; branch_id:=b.branch_id; channel:=b.channel; business_date:=b.business_date;
    sale_entry:=NULL; cogs_entry:=NULL; skipped:=NULL;
    BEGIN
      IF EXISTS (SELECT FROM sales.invoice WHERE posting_batch_id=b.id AND status IN ('draft','confirmed','partially_paid')) THEN
        skipped:='فاکتور نهایی‌نشده دارد';
      ELSIF NOT EXISTS (SELECT FROM sales.invoice WHERE posting_batch_id=b.id
                         AND status IN ('finalized','paid','partially_returned','returned')) THEN
        skipped:='فاکتور نهایی‌شده‌ای ندارد';
      ELSE
        SELECT s.sale_entry,s.cogs_entry INTO sale_entry,cogs_entry FROM sales.post_batch(b.id,p_actor) s;
      END IF;
    EXCEPTION
      WHEN transaction_rollback THEN RAISE;
      WHEN OTHERS THEN
        -- A subtransaction rolls back both entries, numbering and the audit together.
        sale_entry:=NULL; cogs_entry:=NULL;
        skipped:=format('ثبت این دوره انجام نشد (%s)',SQLSTATE);
        UPDATE ledger.posting_batch SET close_error_code=SQLSTATE,close_attempted_at=clock_timestamp()
          WHERE id=b.id AND status='open';
    END;
    RETURN NEXT;
  END LOOP;
END $$;
COMMIT;
