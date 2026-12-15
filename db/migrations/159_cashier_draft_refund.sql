BEGIN;
SET LOCAL lock_timeout = '5s';
INSERT INTO identity.permission_rule(role_code,operation,allowed)
SELECT code, 'sale.refund_draft', code <> 'web' FROM identity.role
ON CONFLICT (role_code,operation) DO NOTHING;
COMMIT;
