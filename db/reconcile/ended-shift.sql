-- Run via psql -X with shift_id, actor_id, invoice_id (UUIDs), deposit_day (ISO),
-- deposit_rial (integer) and bank_code. Supply no approved_digest for the first run.
-- Review the source invoices, any manual journals, bank evidence, dates and trial balance.
-- Only after review, pass approved_digest from that exact preview to commit.
-- A deployment never invokes this file. Physical reconciliation remains separate.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL TIME ZONE 'Asia/Tehran';
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='60s';
\ir shift-tools.sql
\if :{?approved_digest}
\else
  \set approved_digest ''
\endif
SELECT pg_temp.reconcile_shift(:'shift_id',:'actor_id',:'invoice_id',:'deposit_day',
  :'deposit_rial',:'bank_code',nullif(:'approved_digest','')) AS preview_digest;
SET CONSTRAINTS ALL IMMEDIATE;
SELECT e.entry_date,e.kind,sum(l.debit) debit,sum(l.credit) credit
FROM ledger.journal_entry e JOIN ledger.journal_line l ON l.entry_id=e.id
WHERE e.ref_id IN (SELECT id FROM ledger.posting_batch WHERE shift_id=:'shift_id'
                   UNION ALL SELECT id FROM treasury.transaction WHERE shift_id=:'shift_id')
GROUP BY e.entry_date,e.kind ORDER BY e.entry_date,e.kind;
SELECT length(:'approved_digest')=64 AS apply_reviewed \gset
\if :apply_reviewed
  COMMIT;
\else
  ROLLBACK;
\endif
