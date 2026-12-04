\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE mark bigint; actor uuid := (SELECT id FROM identity.app_user LIMIT 1);
BEGIN
  PERFORM platform.audit('fixture','audit',NULL,NULL,actor);
  PERFORM platform.refresh_audit_checkpoint();
  SELECT last_id INTO STRICT mark FROM platform.audit_checkpoint;
  PERFORM platform.audit('fixture','audit','suffix',NULL,actor);
  IF EXISTS(SELECT FROM platform.recent_audit_problems()) OR
      (SELECT max(id) FROM platform.audit_log)<=mark THEN RAISE EXCEPTION 'new audit record failed'; END IF;
  UPDATE platform.audit_checkpoint SET verified_at=now()-interval '2 days';
  IF EXISTS(SELECT problem FROM platform.recent_audit_problems() EXCEPT ALL SELECT problem FROM platform.audit_check) OR
     EXISTS(SELECT problem FROM platform.audit_check EXCEPT ALL SELECT problem FROM platform.recent_audit_problems())
  THEN RAISE EXCEPTION 'expired checkpoint did not fall back'; END IF;
END $$;
ROLLBACK;
