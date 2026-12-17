BEGIN;
SET LOCAL lock_timeout='5s';
INSERT INTO identity.permission_rule(role_code,operation,allowed)
SELECT code,'invoice.view_branch',false FROM identity.role WHERE code<>'web'
ON CONFLICT DO NOTHING;
COMMIT;
