\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE
  branch uuid := '00000000-0000-7000-8000-000000000001';
  actor uuid := (SELECT id FROM identity.app_user LIMIT 1);
  legs jsonb := '[{"code":"6201","side":"debit","amount":"70000"},{"code":"6202","side":"credit","amount":"70000"}]';
  posted uuid;
  reversed uuid;
BEGIN
  BEGIN
    PERFORM ledger.record_manual(branch,'اصلاح آزمایشی هزینه',legs,actor);
    RAISE EXCEPTION 'expected empty allowlist failure';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%مجاز نیست%' THEN RAISE; END IF;
  END;
  INSERT INTO ledger.manual_account VALUES ('6201'),('6202');
  BEGIN
    PERFORM ledger.record_manual(branch,'اصلاح هزینه',jsonb_set(legs,'{1,amount}','"30000"'),actor);
    RAISE EXCEPTION 'expected mismatch';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%برابر نیست%' THEN RAISE; END IF;
  END;
  posted:=ledger.record_manual(branch,'اصلاح هزینه حقوق و اجاره',legs,actor);
  reversed:=ledger.record_manual(branch,'برگشت اصلاح هزینه',NULL,actor,posted);
  IF (SELECT count(*) FROM ledger.journal_line WHERE entry_id IN (posted,reversed))<>4 OR EXISTS(
    SELECT FROM ledger.journal_line WHERE entry_id IN(posted,reversed) GROUP BY account_code HAVING sum(debit-credit)<>0
  ) THEN RAISE EXCEPTION 'reversal mismatch'; END IF;
  BEGIN
    PERFORM ledger.record_manual(branch,'تکرار برگشت',NULL,actor,posted);
    RAISE EXCEPTION 'expected duplicate rejection';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%قبلاً برگشت%' THEN RAISE; END IF;
  END;
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
