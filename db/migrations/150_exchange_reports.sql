BEGIN;

-- One economic event per sale, exchange or ordinary return. Sales values exclude
-- tax/shipping like daily_summary; tender, credit and inventory are separate.
CREATE FUNCTION sales.report_events(p_from date, p_to date, p_branch uuid DEFAULT NULL)
RETURNS TABLE (occurred_at timestamptz, channel text, kind text, invoice_id uuid,
               return_id uuid, gross numeric, discount numeric, net numeric, cost numeric,
               invoice_status text)
LANGUAGE sql STABLE AS $$
  SELECT i.occurred_at, coalesce(root.channel, i.channel),
         CASE WHEN e.id IS NULL THEN 'sale' ELSE 'exchange' END, i.id, r.id,
         i.gross_amount - coalesce(r.net_amount, 0), i.discount_amount::numeric,
         i.net_amount - coalesce(r.net_amount, 0), i.cogs_amount - coalesce(r.cogs_amount, 0),
         i.status
    FROM sales.invoice i
    LEFT JOIN sales.exchange e ON e.replacement_invoice_id = i.id
    LEFT JOIN sales.sale_return r ON r.id = e.return_id AND r.status = 'posted'
    LEFT JOIN sales.invoice root ON root.id = coalesce(e.receipt_root_id, e.original_invoice_id)
   WHERE i.status NOT IN ('draft', 'cancelled')
     AND (p_branch IS NULL OR i.branch_id = p_branch)
     AND i.occurred_at >= platform.business_day_start(p_from)
     AND i.occurred_at < platform.business_day_start(p_to + 1)
  UNION ALL
  SELECT r.occurred_at, coalesce(root.channel, i.channel), 'return', NULL::uuid, r.id,
         0, 0, -r.net_amount, -r.cogs_amount, i.status
    FROM sales.sale_return r
    JOIN sales.invoice i ON i.id = r.invoice_id
    LEFT JOIN sales.exchange prior ON prior.replacement_invoice_id = i.id
    LEFT JOIN sales.invoice root ON root.id = coalesce(prior.receipt_root_id, prior.original_invoice_id)
   WHERE r.status = 'posted'
     AND NOT EXISTS (SELECT FROM sales.exchange e WHERE e.return_id = r.id)
     AND (p_branch IS NULL OR r.branch_id = p_branch)
     AND r.occurred_at >= platform.business_day_start(p_from)
     AND r.occurred_at < platform.business_day_start(p_to + 1);
$$;

CREATE OR REPLACE FUNCTION sales.report_summary(
  p_from date, p_to date, p_branch uuid DEFAULT NULL
) RETURNS TABLE (
  business_date  date,
  channel        text,
  invoice_count  bigint,
  gross_amount   platform.money,
  discount_amount platform.money,
  net_amount     platform.money,
  return_count   bigint,
  return_amount  platform.money,
  cogs_amount    platform.money,
  profit_amount  platform.money
)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT platform.business_date(a.occurred_at), a.channel,
         count(*) FILTER (WHERE a.kind = 'sale'), sum(a.gross), sum(a.discount),
         coalesce(sum(a.net) FILTER (WHERE a.kind <> 'return'), 0),
         count(*) FILTER (WHERE a.kind = 'return'),
         coalesce(-sum(a.net) FILTER (WHERE a.kind = 'return'), 0),
         sum(a.cost), sum(a.net - a.cost)
    FROM sales.report_events(p_from, p_to, p_branch) a
   WHERE a.kind = 'return' OR a.invoice_status IN ('finalized','paid','partially_returned','returned')
   GROUP BY 1, 2 ORDER BY 1 DESC, 2;
$$;

CREATE OR REPLACE FUNCTION sales.report_hourly(
  p_from date, p_to date, p_branch uuid DEFAULT NULL
) RETURNS TABLE (
  business_date  date,
  hour_of_day    smallint,
  channel        text,
  invoice_count  bigint,
  item_qty       platform.qty,
  net_amount     platform.money
)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT platform.business_date(a.occurred_at), platform.business_hour(a.occurred_at), a.channel,
         count(*) FILTER (WHERE a.kind = 'sale'),
         sum(coalesce(sold.qty, 0) - coalesce(back.qty, 0)), sum(a.net)
    FROM sales.report_events(p_from, p_to, p_branch) a
    LEFT JOIN LATERAL (SELECT sum(l.qty) AS qty FROM sales.invoice_line l
                        WHERE l.invoice_id = a.invoice_id) sold ON true
    LEFT JOIN LATERAL (SELECT sum(l.qty) AS qty FROM sales.sale_return_line l
                        WHERE l.return_id = a.return_id) back ON true
   WHERE a.kind = 'return' OR a.invoice_status IN ('finalized','paid','partially_returned','returned')
   GROUP BY 1, 2, 3 ORDER BY 1 DESC, 2, 3;
$$;
COMMENT ON FUNCTION sales.report_hourly IS 'Net sales and net units by business hour, including exchanges and posted returns.';

CREATE OR REPLACE FUNCTION sales.dashboard_period(
  p_branch uuid, p_from date, p_to date
) RETURNS TABLE (
  channel          text,
  invoice_count    bigint,
  gross_amount     platform.money,
  return_count     bigint,
  return_amount    platform.money,
  sales_amount     platform.money,
  profit_amount    platform.money,
  average_invoice  platform.money
)
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog AS $$
BEGIN
  IF p_from IS NULL OR p_to IS NULL THEN
    RAISE EXCEPTION 'بازهٔ تاریخ خلاصهٔ دوره اجباری است';
  END IF;
  IF p_to < p_from THEN
    RAISE EXCEPTION 'تاریخ پایان نمی‌تواند پیش از تاریخ شروع باشد';
  END IF;
  IF p_to - p_from >= 400 THEN
    RAISE EXCEPTION 'بازهٔ خلاصهٔ دوره حداکثر ۴۰۰ روز است';
  END IF;

  RETURN QUERY
  WITH activity AS (
    SELECT a.channel AS ch, count(*) FILTER (WHERE a.kind = 'sale') AS invoices,
           coalesce(sum(a.net) FILTER (WHERE a.kind = 'sale'), 0) AS new_sales,
           count(*) FILTER (WHERE a.kind = 'return') AS returns,
           coalesce(-sum(a.net) FILTER (WHERE a.kind = 'return'), 0) AS returned,
           sum(a.net) AS net, sum(a.net - a.cost) AS profit
      FROM sales.report_events(p_from, p_to, p_branch) a GROUP BY 1
  ), channels AS (
    SELECT 'pos'::text AS ch UNION SELECT 'web' UNION SELECT a.ch FROM activity a
  )
  SELECT c.ch, coalesce(a.invoices, 0), coalesce(a.new_sales, 0)::platform.money,
         coalesce(a.returns, 0), coalesce(a.returned, 0)::platform.money,
         coalesce(a.net, 0)::platform.money, coalesce(a.profit, 0)::platform.money,
         round(a.new_sales / nullif(a.invoices, 0))::platform.money
    FROM channels c LEFT JOIN activity a USING (ch)
   ORDER BY CASE c.ch WHEN 'pos' THEN 0 WHEN 'web' THEN 1 ELSE 2 END, c.ch;
END
$$;

COMMIT;
