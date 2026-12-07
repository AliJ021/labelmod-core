BEGIN;

CREATE TABLE ledger.manual_account (
  code text PRIMARY KEY REFERENCES ledger.account(code)
);
CREATE VIEW ledger.manual_account_choice AS
SELECT a.code,a.name, m.code IS NOT NULL AS enabled
FROM ledger.account a LEFT JOIN ledger.manual_account m ON m.code=a.code
WHERE a.is_active AND a.is_postable AND a.type IN ('expense','revenue','equity')
  AND NOT EXISTS (SELECT FROM ledger.posting_rule r WHERE r.account_code=a.code);

CREATE UNIQUE INDEX manual_entry_reversed_once ON ledger.journal_entry(reverses_id)
WHERE kind='manual' AND ref_type='manual_correction' AND reverses_id IS NOT NULL;

CREATE FUNCTION ledger.record_manual(p_branch uuid, p_reason text, p_legs jsonb,
  p_actor uuid, p_reverse uuid DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  day date := platform.business_date();
  fy smallint;
  entry uuid;
  leg jsonb;
  i smallint := 0;
  dr numeric := 0;
  cr numeric := 0;
  amt numeric;
BEGIN
  IF p_actor IS NULL OR length(trim(coalesce(p_reason,''))) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'دلیل اصلاح را وارد کنید.';
  END IF;
  SELECT id INTO STRICT fy FROM ledger.fiscal_year WHERE day BETWEEN starts_on AND ends_on FOR SHARE;
  IF p_reverse IS NOT NULL THEN
    PERFORM 1 FROM ledger.journal_entry WHERE id=p_reverse AND branch_id=p_branch
      AND kind='manual' AND ref_type='manual_correction' AND reverses_id IS NULL FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT FROM ledger.journal_entry WHERE reverses_id=p_reverse) THEN
      RAISE EXCEPTION 'سند دستی قابل برگشت پیدا نشد یا قبلاً برگشت خورده است.';
    END IF;
    SELECT jsonb_agg(jsonb_build_object('code',account_code,'side',CASE WHEN debit>0 THEN 'credit' ELSE 'debit' END,
      'amount',greatest(debit,credit)::text) ORDER BY line_no) INTO p_legs FROM ledger.journal_line WHERE entry_id=p_reverse;
  END IF;
  IF jsonb_typeof(p_legs) IS DISTINCT FROM 'array' OR jsonb_array_length(p_legs) NOT BETWEEN 2 AND 50 THEN
    RAISE EXCEPTION 'سند باید بین دو تا پنجاه سطر داشته باشد.';
  END IF;
  IF (SELECT count(DISTINCT value->>'code') FROM jsonb_array_elements(p_legs))<2 THEN
    RAISE EXCEPTION 'حداقل دو حساب متفاوت انتخاب کنید.';
  END IF;
  INSERT INTO ledger.journal_entry(number,fiscal_year,branch_id,entry_date,kind,status,description,
    ref_type,reverses_id,created_by) VALUES (platform.next_document_no(p_branch,'journal',fy),fy,p_branch,day,
    'manual','confirmed',trim(p_reason),'manual_correction',p_reverse,p_actor) RETURNING id INTO entry;
  FOR leg IN SELECT value FROM jsonb_array_elements(p_legs) LOOP
    IF coalesce(leg->>'amount','') !~ '^[1-9][0-9]{0,17}$' OR coalesce(leg->>'side','') NOT IN ('debit','credit') THEN
      RAISE EXCEPTION 'مبلغ هر سطر باید مثبت و طرف آن مشخص باشد.';
    END IF;
    IF p_reverse IS NULL THEN
      PERFORM 1 FROM ledger.manual_account_choice c JOIN ledger.manual_account m USING(code)
        WHERE c.code=leg->>'code' AND c.enabled FOR SHARE OF m;
      IF NOT FOUND THEN RAISE EXCEPTION 'حساب برای ثبت دستی مجاز نیست.'; END IF;
    END IF;
    i:=i+1;
    amt:=(leg->>'amount')::numeric;
    INSERT INTO ledger.journal_line(entry_id,line_no,account_code,debit,credit)
    VALUES(entry,i,leg->>'code',CASE WHEN leg->>'side'='debit' THEN amt ELSE 0 END,
      CASE WHEN leg->>'side'='credit' THEN amt ELSE 0 END);
    IF leg->>'side'='debit' THEN dr:=dr+amt; ELSE cr:=cr+amt; END IF;
  END LOOP;
  IF dr<>cr THEN RAISE EXCEPTION 'جمع بدهکار و بستانکار برابر نیست.'; END IF;
  PERFORM platform.audit('journal.manual','ledger.journal_entry',entry::text,
    jsonb_build_object('branch',p_branch,'reverses',p_reverse,'amount',dr),p_actor,trim(p_reason));
  RETURN entry;
END $$;
COMMIT;
