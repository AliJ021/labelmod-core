INSERT INTO identity.permission_rule(role_code,operation,allowed)
SELECT code,op,code='admin' FROM identity.role CROSS JOIN unnest(ARRAY['crm.followup','crm.manage']) op
 WHERE code<>'web' ON CONFLICT DO NOTHING;
