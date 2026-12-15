BEGIN;
SET LOCAL lock_timeout='5s';

-- One shift may have pre-cutoff sales from several days on legacy installations.
-- Never let ordinary close backdate them all to the shift start. The maintenance
-- path writes a matching pair for each actual sale day before posting the batch.
CREATE FUNCTION sales.check_shift_posting_dates() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM sales.cash_shift s JOIN sales.invoice i ON i.shift_id=s.id
    WHERE s.id=NEW.shift_id AND s.sale_ended_at IS NOT NULL AND i.posting_batch_id=NEW.id
      AND i.status IN ('finalized','paid','partially_returned','returned')
      AND platform.business_date(i.occurred_at)<>NEW.business_date
      AND NOT EXISTS (SELECT FROM ledger.journal_entry e WHERE e.ref_type='posting_batch'
        AND e.ref_id=NEW.id AND e.kind='sale_shift' AND e.status IN ('confirmed','final')
        AND e.entry_date=platform.business_date(i.occurred_at))
  ) THEN
    RAISE EXCEPTION 'شیفت قدیمی نیاز به ثبت تفکیکی فروش به تاریخ هر فاکتور دارد';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shift_posting_dates BEFORE UPDATE OF status ON ledger.posting_batch
  FOR EACH ROW WHEN (NEW.kind='shift' AND OLD.status='open' AND NEW.status='posted')
  EXECUTE FUNCTION sales.check_shift_posting_dates();

CREATE OR REPLACE FUNCTION sales.auto_close_due_shifts(p_actor uuid, p_user uuid DEFAULT NULL, p_branch uuid DEFAULT NULL) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE s sales.cash_shift%ROWTYPE; issue text; batch uuid; post_sales boolean; ended integer := 0;
BEGIN
  FOR s IN SELECT * FROM sales.cash_shift WHERE status='open' AND sale_ended_at IS NULL
    AND (p_user IS NULL OR user_id=p_user) AND (p_branch IS NULL OR branch_id=p_branch)
    AND sale_cutoff_at<=clock_timestamp() ORDER BY sale_cutoff_at,id FOR UPDATE SKIP LOCKED
  LOOP
    issue := NULL;
    post_sales := false;
    IF EXISTS (SELECT 1 FROM treasury.payment p LEFT JOIN sales.invoice i ON i.id=p.invoice_id
      WHERE (p.shift_id=s.id OR i.shift_id=s.id) AND p.status IN ('initiated','pending','unknown')) THEN
      issue := 'نتیجهٔ دریافت وجه مشخص نیست؛ با مرجع پرداخت تطبیق دهید.';
    ELSIF EXISTS (SELECT FROM sales.invoice i WHERE i.shift_id=s.id AND i.status IN ('confirmed','partially_paid')) THEN
      issue := 'فاکتور نهایی‌نشده در شیفت وجود دارد. وضعیت پرداخت را بررسی کنید.';
    ELSIF s.opening_cash<>0 OR EXISTS (SELECT 1 FROM sales.shift_cash_flows(s.id) f
      WHERE f.cash_in<>0 OR f.cash_out<>0 OR f.tx_in<>0 OR f.tx_out<>0) THEN
      issue := 'گردش نقد یا تنخواه ثبت شده؛ شمارش واقعی کشو لازم است.';
      post_sales := true;
    ELSE
      BEGIN
        PERFORM sales.close_shift(s.id,0,p_actor,'بستن خودکار شیفت بدون نقد در پایان روز تهران');
      EXCEPTION WHEN OTHERS THEN
        issue := 'بستن مالی انجام نشد؛ پرداخت، خزانه و دورهٔ دفتر را بررسی کنید.';
      END;
    END IF;
    -- A physical count can wait. Only post completed sales, with no pending
    -- tenders or unresolved receipts. Never mark a drawer counted here.
    IF post_sales THEN
      SELECT id INTO batch FROM ledger.posting_batch WHERE shift_id=s.id AND kind='shift' AND status='open';
      IF batch IS NOT NULL THEN
        IF EXISTS (SELECT FROM sales.invoice i WHERE i.posting_batch_id=batch
                   AND platform.business_date(i.occurred_at)<>platform.business_date(s.opened_at)) THEN
          issue := 'تاریخ فروش با شروع شیفت فرق دارد. ثبت تفکیکی روزها لازم است.';
        ELSE
          BEGIN
            PERFORM sales.post_batch(batch,p_actor);
          EXCEPTION WHEN OTHERS THEN
            issue := 'ثبت فروش انجام نشد. دورهٔ مالی، فاکتور و قواعد دفتر را بررسی کنید.';
            PERFORM platform.audit('shift.post_failed','cash_shift',s.id::text,
                jsonb_build_object('sqlstate',SQLSTATE),p_actor);
          END;
        END IF;
      END IF;
    END IF;
    UPDATE sales.cash_shift SET sale_ended_at=s.sale_cutoff_at,close_review=issue WHERE id=s.id;
    PERFORM platform.audit('shift.midnight','cash_shift',s.id::text,jsonb_build_object('review',issue),p_actor);
    ended := ended+1;
  END LOOP;
  RETURN ended;
END $$;

COMMIT;
