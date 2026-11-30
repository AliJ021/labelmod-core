BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TABLE platform.receipt_print_station (
  branch_id uuid PRIMARY KEY REFERENCES platform.branch,
  seen_at timestamptz NOT NULL
);
CREATE TABLE platform.receipt_print_job (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES sales.invoice,
  branch_id uuid NOT NULL REFERENCES platform.branch,
  requester uuid NOT NULL REFERENCES identity.app_user,
  station_session uuid,
  state text NOT NULL CHECK (state IN ('offered','claimed','ready','released','printing','done','unavailable','unknown')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  touched_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX receipt_print_waiting ON platform.receipt_print_job(branch_id,created_at) WHERE state='offered';
CREATE INDEX receipt_print_expiry ON platform.receipt_print_job(created_at);
COMMIT;
