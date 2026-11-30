-- Dashboard counts the two posted legs as one exchange on the original sales channel.
-- Ledger, settlement and historical reporting functions retain their original definitions.
BEGIN;

CREATE FUNCTION sales.dashboard_channel_activity(
  p_branch uuid, p_date date DEFAULT platform.business_date()
) RETURNS TABLE (
  business_date   date,
  channel         text,
  sales_amount    platform.money,
  received_amount platform.money,
  profit_amount   platform.money,
  invoice_count   bigint,
  return_count    bigint,
  exchange_count  bigint
)
LANGUAGE sql STABLE
SET search_path = pg_catalog AS $$
  WITH sold AS (
    SELECT coalesce(root.channel, i.channel) AS channel,
           sum(i.net_amount)  AS net,
           sum(i.cogs_amount) AS cogs,
           count(*) FILTER (WHERE ex.id IS NULL) AS n,
           count(ex.id) AS exchanges
      FROM sales.invoice i
      LEFT JOIN sales.exchange ex ON ex.replacement_invoice_id=i.id
      LEFT JOIN sales.invoice root ON root.id=coalesce(ex.receipt_root_id, ex.original_invoice_id)
     WHERE i.branch_id = p_branch
       AND i.status NOT IN ('draft', 'cancelled')
       AND i.occurred_at >= platform.business_day_start(p_date)
       AND i.occurred_at < platform.business_day_start(p_date + 1)
     GROUP BY 1
  ),
  returned AS (
    SELECT coalesce(root.channel, i.channel) AS channel,
           sum(r.net_amount)  AS net,
           sum(r.cogs_amount) AS cogs,
           count(*) FILTER (WHERE exchanged.id IS NULL) AS n
      FROM sales.sale_return r
      JOIN sales.invoice i ON i.id = r.invoice_id
      LEFT JOIN sales.exchange exchanged ON exchanged.return_id=r.id
      LEFT JOIN sales.exchange prior ON prior.replacement_invoice_id=i.id
      LEFT JOIN sales.invoice root ON root.id=coalesce(exchanged.receipt_root_id, prior.receipt_root_id, prior.original_invoice_id)
     WHERE r.branch_id = p_branch
       AND r.status = 'posted'
       AND r.occurred_at >= platform.business_day_start(p_date)
       AND r.occurred_at < platform.business_day_start(p_date + 1)
     GROUP BY 1
  ),
  cash AS (
    SELECT coalesce(root.channel, i.channel, ri.channel) AS channel,
           sum(CASE WHEN p.direction = 'in' THEN p.amount ELSE -p.amount END) AS net
      FROM treasury.payment p
      LEFT JOIN sales.invoice i     ON i.id = p.invoice_id
      LEFT JOIN sales.sale_return r ON r.id = p.return_id
      LEFT JOIN sales.invoice ri    ON ri.id = r.invoice_id
      LEFT JOIN sales.exchange ex ON ex.replacement_invoice_id=coalesce(i.id,ri.id)
      LEFT JOIN sales.invoice root ON root.id=coalesce(ex.receipt_root_id,ex.original_invoice_id)
     WHERE p.status IN ('succeeded', 'settled', 'reconciled')
       AND coalesce(i.branch_id, r.branch_id) = p_branch
       AND p.occurred_at >= platform.business_day_start(p_date)
       AND p.occurred_at < platform.business_day_start(p_date + 1)
     GROUP BY 1
  ),
  channels AS (
    SELECT channel FROM sold UNION SELECT channel FROM returned UNION SELECT channel FROM cash
  )
  SELECT p_date,
         ch.channel,
         coalesce(s.net, 0) - coalesce(r.net, 0),
         coalesce(c.net, 0),
         (coalesce(s.net, 0) - coalesce(r.net, 0)) - (coalesce(s.cogs, 0) - coalesce(r.cogs, 0)),
         coalesce(s.n, 0),
         coalesce(r.n, 0),
         coalesce(s.exchanges, 0)
    FROM channels ch
    LEFT JOIN sold s     ON s.channel = ch.channel
    LEFT JOIN returned r ON r.channel = ch.channel
    LEFT JOIN cash c     ON c.channel = ch.channel
   ORDER BY 3 DESC, 2;
$$;

COMMIT;
