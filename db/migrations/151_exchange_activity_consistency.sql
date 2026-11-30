BEGIN;

-- Old exchanges could have a numbered replacement and no receipt_root_id.
-- Walk their indexed links for reporting without changing either receipt.
CREATE OR REPLACE FUNCTION sales.report_root(p_parent uuid) RETURNS uuid
LANGUAGE sql STABLE STRICT AS $$
  WITH RECURSIVE ancestors(id) AS (
    SELECT p_parent
    UNION
    SELECT coalesce(e.receipt_root_id, e.original_invoice_id)
      FROM ancestors a JOIN sales.exchange e ON e.replacement_invoice_id = a.id
  )
  SELECT a.id FROM ancestors a
   WHERE NOT EXISTS (SELECT FROM sales.exchange e WHERE e.replacement_invoice_id = a.id);
$$;

CREATE OR REPLACE FUNCTION sales.report_events(p_from date, p_to date, p_branch uuid DEFAULT NULL)
RETURNS TABLE (occurred_at timestamptz, channel text, kind text, invoice_id uuid,
               return_id uuid, gross numeric, discount numeric, net numeric, cost numeric,
               invoice_status text)
LANGUAGE sql STABLE AS $$
  SELECT i.occurred_at, coalesce(root.channel, i.channel),
         CASE WHEN e.id IS NULL THEN 'sale' ELSE 'exchange' END, i.id, r.id,
         i.gross_amount - coalesce(r.net_amount, 0) - coalesce(back.discount, 0),
         i.discount_amount - coalesce(back.discount, 0),
         i.net_amount - coalesce(r.net_amount, 0), i.cogs_amount - coalesce(r.cogs_amount, 0),
         i.status
    FROM sales.invoice i
    LEFT JOIN sales.exchange e ON e.replacement_invoice_id = i.id
    LEFT JOIN sales.sale_return r ON r.id = e.return_id AND r.status = 'posted'
    LEFT JOIN LATERAL (
      SELECT sum(round(l.qty*l.unit_price)-l.net_amount) AS discount
        FROM sales.sale_return_line l WHERE l.return_id=r.id
    ) back ON true
    LEFT JOIN sales.invoice root ON root.id = sales.report_root(coalesce(e.receipt_root_id, e.original_invoice_id))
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
    LEFT JOIN sales.invoice root ON root.id = sales.report_root(coalesce(prior.receipt_root_id, prior.original_invoice_id))
   WHERE r.status = 'posted'
     AND NOT EXISTS (SELECT FROM sales.exchange e WHERE e.return_id = r.id)
     AND (p_branch IS NULL OR r.branch_id = p_branch)
     AND r.occurred_at >= platform.business_day_start(p_from)
     AND r.occurred_at < platform.business_day_start(p_to + 1);
$$;

-- Receipts and refunds can be paid on a different day from the sale.
-- Keep tender on its own timestamp for cash reports and hourly cutoffs.
CREATE OR REPLACE FUNCTION sales.dashboard_events(p_branch uuid,p_from date,p_to date)
RETURNS TABLE (occurred_at timestamptz,channel text,kind text,net numeric,profit numeric,received numeric)
LANGUAGE sql STABLE AS $$
  SELECT a.occurred_at,a.channel,a.kind,a.net,a.net-a.cost,0
    FROM sales.report_events(p_from,p_to,p_branch) a WHERE p_branch IS NOT NULL
  UNION ALL
  SELECT p.occurred_at,coalesce(root.channel,i.channel),'payment',0,0,
         CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END
    FROM treasury.payment p
    LEFT JOIN sales.sale_return r ON r.id=p.return_id
    LEFT JOIN sales.invoice i ON i.id=coalesce(p.invoice_id,r.invoice_id)
    LEFT JOIN sales.exchange e ON e.replacement_invoice_id=i.id
    LEFT JOIN sales.invoice root ON root.id=sales.report_root(coalesce(e.receipt_root_id,e.original_invoice_id))
   WHERE p.status IN ('succeeded','settled','reconciled')
     AND coalesce(CASE WHEN p.invoice_id IS NOT NULL THEN i.branch_id END,r.branch_id)=p_branch
     AND p.occurred_at >= platform.business_day_start(p_from)
     AND p.occurred_at < platform.business_day_start(p_to+1);
$$;

CREATE OR REPLACE FUNCTION sales.dashboard_channel_activity(p_branch uuid, p_date date DEFAULT platform.business_date())
RETURNS TABLE (business_date date, channel text, sales_amount platform.money, received_amount platform.money,
               profit_amount platform.money, invoice_count bigint, return_count bigint, exchange_count bigint)
LANGUAGE sql STABLE AS $$
  SELECT p_date,a.channel,sum(a.net),sum(a.received),sum(a.profit),count(*) FILTER (WHERE a.kind='sale'),
         count(*) FILTER (WHERE a.kind='return'),count(*) FILTER (WHERE a.kind='exchange')
    FROM sales.dashboard_events(p_branch,p_date,p_date) a GROUP BY a.channel ORDER BY 3 DESC,2;
$$;

CREATE OR REPLACE FUNCTION sales.daily_summary_by_channel(p_branch uuid,p_date date DEFAULT platform.business_date())
RETURNS TABLE (business_date date,channel text,sales_amount platform.money,received_amount platform.money,
               profit_amount platform.money,invoice_count bigint,return_count bigint)
LANGUAGE sql STABLE AS $$
  SELECT a.business_date,a.channel,a.sales_amount,a.received_amount,a.profit_amount,a.invoice_count,a.return_count
    FROM sales.dashboard_channel_activity(p_branch,p_date) a ORDER BY a.sales_amount DESC,a.channel;
$$;

CREATE OR REPLACE FUNCTION sales.daily_summary(p_branch uuid,p_date date DEFAULT platform.business_date())
RETURNS TABLE (business_date date,sales_amount platform.money,received_amount platform.money,
               profit_amount platform.money,invoice_count bigint,return_count bigint)
LANGUAGE sql STABLE AS $$
  SELECT p_date,coalesce(sum(a.net),0),coalesce(sum(a.received),0),coalesce(sum(a.profit),0),
         count(*) FILTER (WHERE a.kind='sale'),count(*) FILTER (WHERE a.kind='return')
    FROM sales.dashboard_events(p_branch,p_date,p_date) a;
$$;

CREATE OR REPLACE FUNCTION sales.daily_summary_hourly_until(p_branch uuid,p_date date,p_cutoff timestamptz)
RETURNS TABLE (business_date date,hour_of_day smallint,sales_amount platform.money,received_amount platform.money,
               profit_amount platform.money,invoice_count bigint,return_count bigint,payment_count bigint)
LANGUAGE sql STABLE AS $$
  WITH events AS (
    SELECT platform.business_hour(a.occurred_at) AS hour,a.*
      FROM sales.dashboard_events(p_branch,p_date,p_date) a WHERE a.occurred_at < p_cutoff
  )
  SELECT p_date,h::smallint,coalesce(sum(a.net),0),coalesce(sum(a.received),0),coalesce(sum(a.profit),0),
         count(*) FILTER (WHERE a.kind='sale'),count(*) FILTER (WHERE a.kind='return'),count(*) FILTER (WHERE a.kind='payment')
    FROM generate_series(0,23) h LEFT JOIN events a ON a.hour=h GROUP BY h ORDER BY h;
$$;

CREATE OR REPLACE FUNCTION sales.daily_summary_range(
  p_branch uuid, p_from date, p_to date
) RETURNS TABLE (
  business_date   date,
  sales_amount    platform.money,
  received_amount platform.money,
  profit_amount   platform.money,
  invoice_count   bigint,
  return_count    bigint,
  payment_count   bigint
)
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog AS $$
BEGIN
  IF p_branch IS NULL OR p_from IS NULL OR p_to IS NULL THEN
    RAISE EXCEPTION 'شعبه و بازهٔ تاریخ خلاصه روز اجباری است';
  END IF;
  IF p_to < p_from THEN
    RAISE EXCEPTION 'تاریخ پایان نمی‌تواند پیش از تاریخ شروع باشد';
  END IF;
  IF p_to - p_from >= 400 THEN
    RAISE EXCEPTION 'بازهٔ خلاصه روز حداکثر ۴۰۰ روز است';
  END IF;
  RETURN QUERY
  WITH events AS (
    SELECT platform.business_date(a.occurred_at) AS day,a.*
      FROM sales.dashboard_events(p_branch,p_from,p_to) a
  )
  SELECT day.d::date,coalesce(sum(a.net),0)::platform.money,coalesce(sum(a.received),0)::platform.money,
         coalesce(sum(a.profit),0)::platform.money,count(*) FILTER (WHERE a.kind='sale'),
         count(*) FILTER (WHERE a.kind='return'),count(*) FILTER (WHERE a.kind='payment')
    FROM generate_series(p_from,p_to,interval '1 day') day(d)
    LEFT JOIN events a ON a.day=day.d::date GROUP BY day.d ORDER BY day.d;
END
$$;

CREATE OR REPLACE FUNCTION sales.basket_events(p_from date,p_to date,p_branch uuid)
RETURNS TABLE (day date,channel text,kind text,customer_id uuid,purchase_day date,net numeric,
               sold_qty numeric,net_qty numeric,sale_lines bigint)
LANGUAGE sql STABLE AS $$
  SELECT platform.business_date(a.occurred_at),a.channel,a.kind,i.customer_id,
         platform.business_date(coalesce(root.occurred_at,i.occurred_at)),a.net,
         coalesce(s.qty,0),coalesce(s.qty,0)-coalesce(b.qty,0),s.lines
    FROM sales.report_events(p_from,p_to,p_branch) a
    LEFT JOIN sales.sale_return r ON r.id=a.return_id
    JOIN sales.invoice i ON i.id=coalesce(a.invoice_id,r.invoice_id)
    LEFT JOIN sales.exchange e ON e.replacement_invoice_id=i.id
    LEFT JOIN sales.invoice root ON root.id=sales.report_root(coalesce(e.receipt_root_id,e.original_invoice_id))
    LEFT JOIN LATERAL (SELECT sum(l.qty) AS qty,count(*) AS lines FROM sales.invoice_line l
                        WHERE l.invoice_id=a.invoice_id) s ON true
    LEFT JOIN LATERAL (SELECT sum(l.qty) AS qty FROM sales.sale_return_line l
                        WHERE l.return_id=a.return_id) b ON true
   WHERE a.kind='return' OR a.invoice_status IN ('finalized','paid','partially_returned','returned');
$$;

CREATE OR REPLACE FUNCTION sales.report_basket(p_from date,p_to date,p_branch uuid DEFAULT NULL)
RETURNS TABLE (business_date date,channel text,invoice_count bigint,known_customers bigint,anonymous_count bigint,
               item_qty platform.qty,line_count bigint,net_amount platform.money,qty_per_invoice numeric)
LANGUAGE sql STABLE AS $$
  SELECT a.day,a.channel,count(*) FILTER (WHERE a.kind='sale'),
         count(DISTINCT a.customer_id) FILTER (WHERE a.kind='sale'),
         count(*) FILTER (WHERE a.kind='sale' AND a.customer_id IS NULL),sum(a.net_qty),
         coalesce(sum(a.sale_lines) FILTER (WHERE a.kind='sale'),0)::bigint,sum(a.net),
         coalesce(round(avg(a.sold_qty) FILTER (WHERE a.kind='sale'),2),0)
    FROM sales.basket_events(p_from,p_to,p_branch) a GROUP BY 1,2 ORDER BY 1 DESC,2;
$$;

CREATE OR REPLACE FUNCTION sales.report_customer_basket(p_from date,p_to date,p_branch uuid DEFAULT NULL,p_limit int DEFAULT 100)
RETURNS TABLE (customer_id uuid,full_name text,mobile text,invoice_count bigint,item_qty platform.qty,
               net_amount platform.money,last_purchase date)
LANGUAGE sql STABLE AS $$
  SELECT c.id,c.full_name,c.mobile_normalized,count(*) FILTER (WHERE a.kind='sale'),
         sum(a.net_qty),sum(a.net),max(a.purchase_day)
    FROM sales.basket_events(p_from,p_to,p_branch) a JOIN sales.customer c ON c.id=a.customer_id
   GROUP BY c.id ORDER BY 6 DESC,c.id LIMIT p_limit;
$$;

-- Each SKU keeps its own quantity and cost snapshot on the day it moved.
CREATE OR REPLACE FUNCTION sales.report_profit_by_product(p_from date,p_to date,p_branch uuid DEFAULT NULL,p_limit int DEFAULT 100)
RETURNS TABLE (variation_id uuid,sku text,product_name text,color text,size text,qty_sold platform.qty,
               qty_returned platform.qty,net_amount platform.money,cogs_amount platform.money,
               profit_amount platform.money,margin_percent numeric)
LANGUAGE sql STABLE AS $$
  WITH legs AS (
    SELECT l.variation_id,l.qty AS sold,0 AS returned,l.net_amount AS net,l.cogs_amount AS cost
      FROM sales.invoice i JOIN sales.invoice_line l ON l.invoice_id=i.id
     WHERE i.status IN ('finalized','paid','partially_returned','returned')
       AND i.occurred_at >= platform.business_day_start(p_from)
       AND i.occurred_at < platform.business_day_start(p_to+1)
       AND (p_branch IS NULL OR i.branch_id=p_branch)
    UNION ALL
    SELECT l.variation_id,0,rl.qty,-rl.net_amount,-rl.cogs_amount
      FROM sales.sale_return r JOIN sales.sale_return_line rl ON rl.return_id=r.id
      JOIN sales.invoice_line l ON l.id=rl.invoice_line_id
     WHERE r.status='posted' AND r.occurred_at >= platform.business_day_start(p_from)
       AND r.occurred_at < platform.business_day_start(p_to+1)
       AND (p_branch IS NULL OR r.branch_id=p_branch)
  ), totals AS (
    SELECT l.variation_id,sum(l.sold) AS sold,sum(l.returned) AS returned,
           sum(l.net) AS net,sum(l.cost) AS cost
      FROM legs l GROUP BY l.variation_id
  )
  SELECT v.id,v.sku,p.name_internal,v.color,v.size,t.sold,t.returned,t.net,t.cost,t.net-t.cost,
         CASE WHEN t.net>0 THEN round((t.net-t.cost)*100/t.net,1) END
    FROM totals t JOIN catalog.variation v ON v.id=t.variation_id
    JOIN catalog.product p ON p.id=v.product_id ORDER BY 11 DESC NULLS LAST,v.id LIMIT p_limit;
$$;

COMMIT;
