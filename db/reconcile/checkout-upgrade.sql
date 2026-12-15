-- Read-only preflight for databases with or without checkout holds.
-- Every row with shortage > 0 needs review before reopening sales.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH drafts AS (
  SELECT i.id, i.branch_id, i.warehouse_id, i.occurred_at, l.variation_id, sum(l.qty) wanted
  FROM sales.invoice i JOIN sales.invoice_line l ON l.invoice_id=i.id
  WHERE i.status='draft' AND i.channel IN ('pos','instagram')
    AND EXISTS (SELECT FROM treasury.payment p WHERE p.invoice_id=i.id AND p.status NOT IN ('failed','reversed'))
    AND NOT EXISTS (SELECT FROM sales.instagram_order o WHERE o.invoice_id=i.id)
    AND NOT EXISTS (SELECT FROM sales.exchange e WHERE e.replacement_invoice_id=i.id)
  GROUP BY i.id,l.variation_id
), claims AS (
  SELECT d.*, coalesce((SELECT sum(r.qty) FROM inventory.stock_reservation r
    WHERE r.source::text='pos_checkout' AND r.source_ref=d.id::text AND r.released_at IS NULL
      AND r.warehouse_id=d.warehouse_id AND r.variation_id=d.variation_id),0) held,
    coalesce(b.on_hand-b.reserved,0) available
  FROM drafts d LEFT JOIN inventory.stock_balance b USING (warehouse_id,variation_id)
)
SELECT c.branch_id,c.id AS invoice_id,c.occurred_at,c.warehouse_id,v.sku,c.wanted,c.held,c.available,
  greatest(0,sum(greatest(0,c.wanted-c.held)) OVER (PARTITION BY c.warehouse_id,c.variation_id)-c.available) shortage
FROM claims c JOIN catalog.variation v ON v.id=c.variation_id
ORDER BY shortage DESC,c.occurred_at,c.id,v.sku;
ROLLBACK;
