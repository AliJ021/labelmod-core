INSERT INTO identity.permission_rule(role_code,operation,allowed)
VALUES ('accountant','journal.manual.configure',true),('admin','journal.manual.configure',true)
ON CONFLICT (role_code,operation) DO NOTHING;
