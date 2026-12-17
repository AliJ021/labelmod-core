BEGIN;
SET LOCAL lock_timeout='5s';

-- Reserve only for an explicitly authorized store order. All debits use the
-- existing funded payment path, including the time before batch posting.
CREATE TABLE sales.web_credit_use (
  id uuid PRIMARY KEY DEFAULT platform.uuid_v7(),
  customer_id uuid NOT NULL REFERENCES sales.customer,
  branch_id uuid NOT NULL REFERENCES platform.branch,
  external_id text NOT NULL CHECK(external_id ~ '^[1-9][0-9]{0,18}$'),
  amount platform.money NOT NULL CHECK(amount>0),
  total platform.money NOT NULL CHECK(total>=amount),
  transfer_ref text,
  actor_id uuid NOT NULL REFERENCES identity.app_user,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  invoice_id uuid UNIQUE REFERENCES sales.invoice,
  CHECK (cancelled_at IS NULL OR invoice_id IS NULL),
  CHECK (amount=total OR length(trim(coalesce(transfer_ref,'')))>0)
);
CREATE UNIQUE INDEX web_credit_order ON sales.web_credit_use(external_id) WHERE cancelled_at IS NULL;
CREATE UNIQUE INDEX web_credit_transfer ON sales.web_credit_use(branch_id,translate(trim(transfer_ref),'۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩','01234567890123456789'))
  WHERE cancelled_at IS NULL AND transfer_ref IS NOT NULL;
CREATE INDEX web_credit_customer ON sales.web_credit_use(customer_id) WHERE invoice_id IS NULL AND cancelled_at IS NULL;
CREATE TABLE sales.web_customer_profile (
  invoice_id uuid PRIMARY KEY REFERENCES sales.invoice,
  customer_id uuid NOT NULL REFERENCES sales.customer,
  recommendations jsonb NOT NULL DEFAULT '[]',
  height_cm numeric(5,1) CHECK(height_cm BETWEEN 40 AND 260),
  weight_kg numeric(5,1) CHECK(weight_kg BETWEEN 2 AND 400),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (height_cm IS NOT NULL OR weight_kg IS NOT NULL)
);
CREATE INDEX web_profile_history ON sales.web_customer_profile(customer_id,recorded_at DESC);

CREATE FUNCTION sales.spendable_credit(p_customer uuid,p_exclude uuid DEFAULT NULL,p_branches uuid[] DEFAULT NULL) RETURNS numeric
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT greatest(0,
    (SELECT coalesce(sum(l.credit-l.debit),0) FROM ledger.journal_line l
      JOIN ledger.journal_entry j ON j.id=l.entry_id AND j.status IN ('confirmed','final')
      JOIN ledger.posting_rule pr ON pr.account_code=l.account_code AND pr.event_type='sale_shift'
        AND pr.leg='points_redeem' AND pr.is_active AND pr.side='debit'
      WHERE l.party_type='customer' AND l.party_id=p_customer AND (p_branches IS NULL OR j.branch_id=ANY(p_branches)))
    - (SELECT coalesce(sum(r.credit_applied),0) FROM sales.open_exchange c
        JOIN sales.sale_return r ON r.id=c.return_id JOIN sales.invoice i ON i.id=r.invoice_id
        WHERE c.closed_at IS NULL AND i.customer_id=p_customer AND (p_branches IS NULL OR i.branch_id=ANY(p_branches)))
    - (SELECT coalesce(sum(a.amount),0) FROM sales.web_credit_use a
        WHERE a.customer_id=p_customer AND (p_branches IS NULL OR a.branch_id=ANY(p_branches)) AND a.cancelled_at IS NULL AND a.invoice_id IS NULL)
    - (SELECT coalesce(sum(p.amount),0) FROM treasury.payment p JOIN sales.invoice i ON i.id=p.invoice_id
        JOIN treasury.payment_method m ON m.code=p.method_code AND m.kind='points'
        LEFT JOIN ledger.posting_batch b ON b.id=i.posting_batch_id
        WHERE i.customer_id=p_customer AND i.status<>'cancelled' AND (p_branches IS NULL OR i.branch_id=ANY(p_branches)) AND b.status IS DISTINCT FROM 'posted'
          AND p.id IS DISTINCT FROM p_exclude AND p.direction='in' AND p.status IN ('succeeded','settled','reconciled'))
  ) FROM sales.customer WHERE id=p_customer AND status='active'
$$;
CREATE OR REPLACE FUNCTION treasury.payment_funding_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  inv sales.invoice%ROWTYPE;
  v_kind text;
  v_account text;
  v_available numeric;
  v_reserved numeric;
BEGIN
  IF NEW.invoice_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.status IN ('succeeded','settled','reconciled')
       AND NEW.status IN ('succeeded','settled','reconciled')
       AND (NEW.invoice_id,NEW.method_code,NEW.amount,NEW.direction)
           IS NOT DISTINCT FROM (OLD.invoice_id,OLD.method_code,OLD.amount,OLD.direction)
    THEN RETURN NEW; END IF;
  END IF;
  SELECT * INTO inv FROM sales.invoice WHERE id=NEW.invoice_id FOR UPDATE;
  IF inv.status <> 'draft' AND NEW.direction='in' AND NEW.status IN ('succeeded','settled','reconciled') THEN
    RAISE EXCEPTION 'دریافت جدید فقط روی پیش‌نویس مجاز است';
  END IF;
  IF NEW.direction<>'in' OR NEW.status NOT IN ('succeeded','settled','reconciled') THEN RETURN NEW; END IF;
  SELECT kind INTO v_kind FROM treasury.payment_method WHERE code=NEW.method_code;
  IF v_kind NOT IN ('points','gift_card') THEN RETURN NEW; END IF;
  IF inv.customer_id IS NULL THEN RAISE EXCEPTION 'مصرف اعتبار یا کارت هدیه بدون مشتری مجاز نیست'; END IF;
  PERFORM 1 FROM sales.customer WHERE id=inv.customer_id FOR NO KEY UPDATE;
  SELECT account_code INTO v_account FROM ledger.posting_rule
   WHERE event_type='sale_shift' AND leg=CASE v_kind WHEN 'points' THEN 'points_redeem' ELSE 'giftcard_redeem' END AND is_active;
  IF v_account IS NULL THEN RAISE EXCEPTION 'حساب پشتوانه اعتبار تعریف نشده است'; END IF;
  IF v_kind='points' THEN
    IF inv.channel='web' AND NOT EXISTS (SELECT FROM sales.web_credit_use a
      WHERE a.invoice_id=inv.id AND a.customer_id=inv.customer_id AND a.amount=NEW.amount
        AND NOT EXISTS (SELECT FROM treasury.payment p WHERE p.invoice_id=inv.id AND p.method_code=NEW.method_code AND p.id<>NEW.id))
      THEN RAISE EXCEPTION 'مصرف اعتبار سایت تأیید نشده است'; END IF;
    IF NEW.amount>coalesce(sales.spendable_credit(inv.customer_id,NEW.id,ARRAY[inv.branch_id]),0) THEN
      RAISE EXCEPTION 'پشتوانه اعتبار قابل استفاده کافی نیست';
    END IF;
    RETURN NEW;
  END IF;
  -- مصرفی که هنوز در سند دوره ننشسته نیز رزرو است؛ بستن دوره نباید دوباره از مانده کم کند.
  SELECT (SELECT coalesce(sum(credit-debit),0) FROM ledger.journal_line
     WHERE account_code=v_account AND party_type='customer' AND party_id=inv.customer_id),
     coalesce(sum(p.amount),0) INTO v_available,v_reserved
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
    JOIN sales.invoice i ON i.id=p.invoice_id LEFT JOIN ledger.posting_batch b ON b.id=i.posting_batch_id
   WHERE i.customer_id=inv.customer_id AND i.status<>'cancelled' AND (b.id IS NULL OR b.status<>'posted')
     AND p.id<>NEW.id AND p.direction='in' AND p.status IN ('succeeded','settled','reconciled') AND m.kind=v_kind;
  IF NEW.amount>v_available-v_reserved THEN
    RAISE EXCEPTION 'پشتوانه اعتبار کافی نیست: موجود %، رزرو %، درخواست %',v_available,v_reserved,NEW.amount;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION sales.report_events(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(occurred_at timestamp with time zone, channel text, kind text, invoice_id uuid, return_id uuid, gross numeric, discount numeric, net numeric, cost numeric, invoice_status text)
    LANGUAGE sql STABLE
    AS $$
  SELECT i.occurred_at, coalesce(root.channel, i.channel),
         CASE WHEN e.id IS NULL THEN 'sale' ELSE 'exchange' END, i.id, r.id,
         i.gross_amount - coalesce(r.net_amount, 0) - coalesce(back.discount, 0),
         i.discount_amount - coalesce(back.discount, 0),
         i.net_amount - coalesce(r.net_amount, 0), i.cogs_amount - coalesce(r.cogs_amount, 0),
         i.status
    FROM sales.invoice i
    LEFT JOIN sales.exchange e ON e.replacement_invoice_id = i.id
    LEFT JOIN sales.sale_return r ON r.id = e.return_id AND r.status = 'posted'
      AND platform.business_date(r.occurred_at)=platform.business_date(i.occurred_at)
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
     AND NOT EXISTS (SELECT FROM sales.exchange e JOIN sales.invoice x ON x.id=e.replacement_invoice_id
       WHERE e.return_id=r.id AND platform.business_date(x.occurred_at)=platform.business_date(r.occurred_at))
     AND (p_branch IS NULL OR r.branch_id = p_branch)
     AND r.occurred_at >= platform.business_day_start(p_from)
     AND r.occurred_at < platform.business_day_start(p_to + 1);
$$;
-- A customer credit is a liability release, not a second cash receipt.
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
   WHERE p.method_code<>'points' AND p.status IN ('succeeded','settled','reconciled')
     AND coalesce(CASE WHEN p.invoice_id IS NOT NULL THEN i.branch_id END,r.branch_id)=p_branch
     AND p.occurred_at >= platform.business_day_start(p_from)
     AND p.occurred_at < platform.business_day_start(p_to+1);
$$;
CREATE OR REPLACE FUNCTION sales.daily_received_split(p_branch uuid, p_date date DEFAULT platform.business_date()) RETURNS TABLE(business_date date, received_amount platform.money, same_day_amount platform.money, earlier_amount platform.money)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  WITH cash AS (
    SELECT CASE WHEN p.direction = 'in' THEN p.amount ELSE -p.amount END AS net,
           platform.business_date(coalesce(i.occurred_at, ri.occurred_at)) < p_date AS earlier
      FROM treasury.payment p
      LEFT JOIN sales.invoice i     ON i.id = p.invoice_id
      LEFT JOIN sales.sale_return r ON r.id = p.return_id
      LEFT JOIN sales.invoice ri    ON ri.id = r.invoice_id
     WHERE p.method_code<>'points' AND p.status IN ('succeeded', 'settled', 'reconciled')
       AND coalesce(i.branch_id, r.branch_id) = p_branch
       AND platform.business_date(p.occurred_at) = p_date
  )
  SELECT p_date,
         coalesce(sum(net), 0)::platform.money,
         coalesce(sum(net) FILTER (WHERE NOT earlier), 0)::platform.money,
         coalesce(sum(net) FILTER (WHERE earlier), 0)::platform.money
    FROM cash;
$$;
CREATE OR REPLACE FUNCTION sales.dashboard_payment_mix(p_branch uuid, p_from date, p_to date) RETURNS TABLE(method_code text, method_name text, received_amount platform.money, refunded_amount platform.money, net_amount platform.money, payment_count bigint, refund_count bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_start timestamptz;
  v_end   timestamptz;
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
  v_start := platform.business_day_start(p_from);
  v_end   := platform.business_day_start(p_to + 1);

  -- فقط روش‌هایی که در بازه پول موفق داشته‌اند؛ «در انتظار» و «نامشخص» پول
  -- نیستند (همان تعریف خلاصهٔ روز). ترتیب: بیشترین ورودی، بعد کد — پایدار.
  RETURN QUERY
  SELECT p.method_code,
         m.name,
         coalesce(sum(p.amount) FILTER (WHERE p.direction = 'in'), 0)::platform.money,
         coalesce(sum(p.amount) FILTER (WHERE p.direction = 'out'), 0)::platform.money,
         sum(CASE WHEN p.direction = 'in' THEN p.amount ELSE -p.amount END)::platform.money,
         count(*) FILTER (WHERE p.direction = 'in'),
         count(*) FILTER (WHERE p.direction = 'out')
    FROM treasury.payment p
    JOIN treasury.payment_method m ON m.code = p.method_code
    LEFT JOIN sales.invoice i     ON i.id = p.invoice_id
    LEFT JOIN sales.sale_return r ON r.id = p.return_id
   WHERE p.method_code<>'points' AND p.status IN ('succeeded', 'settled', 'reconciled')
     AND (p_branch IS NULL OR coalesce(i.branch_id, r.branch_id) = p_branch)
     AND p.occurred_at >= v_start AND p.occurred_at < v_end
     AND platform.business_date(p.occurred_at) BETWEEN p_from AND p_to
   GROUP BY p.method_code, m.name
   ORDER BY 3 DESC, 1;
END
$$;
COMMIT;
