BEGIN;
SET LOCAL lock_timeout='5s';

-- Only the connector that created a checkout hold can consume it.
ALTER TABLE sales.web_credit_use ADD COLUMN checkout boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT web_credit_use_check2,
  ADD CONSTRAINT web_credit_remainder CHECK (
    (checkout AND transfer_ref IS NULL) OR
    (NOT checkout AND (amount=total OR length(trim(coalesce(transfer_ref,'')))>0)));
CREATE TABLE sales.crm_policy (
  branch_id uuid PRIMARY KEY REFERENCES platform.branch,
  delay_days integer NOT NULL CHECK(delay_days BETWEEN 0 AND 365),
  agent_id uuid REFERENCES identity.app_user,
  updated_by uuid NOT NULL REFERENCES identity.app_user,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Immutable attempts. The latest one sets the next action; no separate mutable score counter.
CREATE TABLE sales.crm_call (
  id uuid PRIMARY KEY DEFAULT platform.uuid_v7(),
  invoice_id uuid NOT NULL REFERENCES sales.invoice,
  attempt integer NOT NULL CHECK(attempt>0),
  agent_id uuid NOT NULL REFERENCES identity.app_user,
  seller_id uuid NOT NULL REFERENCES identity.app_user,
  called_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome text NOT NULL CHECK(outcome IN ('done','retry','issue','declined','wrong')),
  note text NOT NULL CHECK(length(note)<=1500),
  score integer CHECK(score IS NULL OR (score BETWEEN 1 AND 5 AND outcome='done')),
  next_day date,
  UNIQUE(invoice_id,attempt),
  CHECK ((outcome IN ('retry','issue'))=(next_day IS NOT NULL))
);
CREATE INDEX crm_seller_month ON sales.crm_call(called_at,seller_id) WHERE score IS NOT NULL;
INSERT INTO identity.permission_rule(role_code,operation,allowed)
SELECT code,op,code='admin' FROM identity.role CROSS JOIN unnest(ARRAY['crm.followup','crm.manage']) op
 WHERE code<>'web' ON CONFLICT DO NOTHING;
COMMIT;
