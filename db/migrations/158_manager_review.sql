BEGIN;
SET LOCAL lock_timeout = '5s';

-- Existing holds remain temporary. A fresh token binds a decision to one review.
ALTER TABLE sales.invoice_review ADD COLUMN manager_request_id uuid;
CREATE INDEX invoice_manager_queue ON sales.invoice_review(marked_at, invoice_id)
  WHERE manager_request_id IS NOT NULL;

CREATE INDEX invoice_review_history ON platform.audit_log(entity_id, id DESC)
  WHERE entity='invoice' AND action IN ('invoice.hold','invoice.resume','invoice.manager_hold',
    'invoice.manager_resume','invoice.manager_cancel','invoice.manager_refund');

COMMIT;
