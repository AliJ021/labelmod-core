--
-- PostgreSQL database dump
--

\restrict dCAngL2ZumppJyYEWbXAXVHBp2N1ZyTsc7NZ6Yi6CSOnHBeYv17hCc6H8ihFGvC

-- Dumped from database version 19.0
-- Dumped by pg_dump version 19.0

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: catalog; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA catalog;


--
-- Name: identity; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA identity;


--
-- Name: inventory; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA inventory;


--
-- Name: ledger; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA ledger;


--
-- Name: platform; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA platform;


--
-- Name: purchasing; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA purchasing;


--
-- Name: sales; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA sales;


--
-- Name: treasury; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA treasury;


--
-- Name: permission_verdict; Type: TYPE; Schema: identity; Owner: -
--

CREATE TYPE identity.permission_verdict AS ENUM (
    'allow',
    'deny',
    'needs_approval'
);


--
-- Name: money; Type: DOMAIN; Schema: platform; Owner: -
--

CREATE DOMAIN platform.money AS numeric(18,0);


--
-- Name: movement_result; Type: TYPE; Schema: inventory; Owner: -
--

CREATE TYPE inventory.movement_result AS (
	movement_id uuid,
	unit_cost platform.money,
	value_delta platform.money,
	residual platform.money
);


--
-- Name: qty; Type: DOMAIN; Schema: platform; Owner: -
--

CREATE DOMAIN platform.qty AS numeric(14,3);


--
-- Name: amend_variation(uuid, text, text); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.amend_variation(p_id uuid, p_color text, p_size text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_actor uuid := platform.current_actor();
  v_old   catalog.variation;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل ست نشده است (platform.set_actor).';
  END IF;

  SELECT * INTO v_old FROM catalog.variation WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'تنوع یافت نشد: %', p_id;
  END IF;

  IF EXISTS (SELECT 1 FROM inventory.stock_movement WHERE variation_id = p_id) THEN
    RAISE EXCEPTION
      'این تنوع حرکت انبار دارد؛ رنگ و سایزش دیگر عوض نمی‌شود. تنوع تازه بسازید و این را بایگانی کنید.';
  END IF;
  IF EXISTS (SELECT 1 FROM sales.invoice_line WHERE variation_id = p_id) THEN
    RAISE EXCEPTION
      'این تنوع روی فاکتور نشسته؛ رنگ و سایزش دیگر عوض نمی‌شود.';
  END IF;

  UPDATE catalog.variation
     SET color = nullif(btrim(coalesce(p_color, '')), ''),
         size  = nullif(btrim(coalesce(p_size,  '')), '')
   WHERE id = p_id;

  PERFORM platform.audit(
    'variation.amend', 'catalog.variation', p_id::text,
    jsonb_build_object('color', p_color, 'size', p_size), v_actor, NULL,
    jsonb_build_object('color', v_old.color, 'size', v_old.size));
END $$;


--
-- Name: check_measure_key(); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.check_measure_key() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.key IS NOT DISTINCT FROM OLD.key THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM sales.measure_key WHERE key = NEW.key AND is_active) THEN
    RAISE EXCEPTION 'اندازه «%» تعریف نشده است.', NEW.key;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: check_season(); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.check_season() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- ⚠️ مقدارِ دست‌نخورده رد نمی‌شود.
  --
  -- کالاهای امروز `season` متن آزاد دارند («پاییز ۱۴۰۵»). اگر هر
  -- `UPDATE` روی کالا این مقدار قدیمی را دوباره می‌سنجید، اصلاح
  -- **نام** یک کالای قدیمی هم شکست می‌خورد — انباردار می‌خواست غلط
  -- تایپی نام را درست کند و خطای «فصل تعریف نشده» می‌گرفت، بدون
  -- اینکه بفهمد ربطش چیست.
  --
  -- پس فقط مقدارِ **تازه** سنجیده می‌شود. مقدار قدیمی سر جایش
  -- می‌ماند تا کسی عمداً عوضش کند.
  IF TG_OP = 'UPDATE' AND NEW.season IS NOT DISTINCT FROM OLD.season THEN
    RETURN NEW;
  END IF;

  IF NEW.season IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM catalog.season
                      WHERE code = NEW.season AND is_active) THEN
    RAISE EXCEPTION 'فصل «%» تعریف نشده است.', NEW.season;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: fit_score(uuid, uuid); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.fit_score(p_variation uuid, p_customer uuid) RETURNS TABLE(score numeric, matched_keys integer)
    LANGUAGE sql STABLE
    AS $$
  SELECT round(avg(greatest(0, 1 - abs(vm.value_cm - cm.value_cm) / mk.tolerance_cm)), 3),
         count(*)::int
    FROM catalog.variation_measure vm
    JOIN sales.customer_measure   cm ON cm.key = vm.key
                                    AND cm.customer_id = p_customer
    JOIN sales.measure_key        mk ON mk.key = vm.key AND mk.is_active
   WHERE vm.variation_id = p_variation
  HAVING count(*) > 0;
$$;


--
-- Name: FUNCTION fit_score(p_variation uuid, p_customer uuid); Type: COMMENT; Schema: catalog; Owner: -
--

COMMENT ON FUNCTION catalog.fit_score(p_variation uuid, p_customer uuid) IS 'امتیاز تناسب یک تنوع با بدن یک مشتری (۰ تا ۱). سطر خالی یعنی اندازه مشترکی نبود — با «نمی‌خورد» یکی نیست.';


--
-- Name: fitting_variations(uuid, uuid, numeric, integer); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.fitting_variations(p_customer uuid, p_warehouse uuid DEFAULT NULL::uuid, p_min_score numeric DEFAULT NULL::numeric, p_limit integer DEFAULT 50) RETURNS TABLE(variation_id uuid, sku text, product_name text, color text, size text, season text, on_hand platform.qty, match_score numeric, matched_keys integer)
    LANGUAGE sql STABLE
    AS $$
  SELECT * FROM catalog.fitting_variations(p_customer,p_warehouse,p_min_score,p_limit,NULL::uuid[]);
$$;


--
-- Name: FUNCTION fitting_variations(p_customer uuid, p_warehouse uuid, p_min_score numeric, p_limit integer); Type: COMMENT; Schema: catalog; Owner: -
--

COMMENT ON FUNCTION catalog.fitting_variations(p_customer uuid, p_warehouse uuid, p_min_score numeric, p_limit integer) IS 'کالاهای موجود، مرتب بر اساس تناسب با بدن مشتری. کالای بدون اندازه حذف نمی‌شود — NULL می‌گیرد و آخر می‌نشیند.';


--
-- Name: fitting_variations(uuid, uuid, numeric, integer, uuid[]); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.fitting_variations(p_customer uuid, p_warehouse uuid, p_min_score numeric, p_limit integer, p_branches uuid[]) RETURNS TABLE(variation_id uuid, sku text, product_name text, color text, size text, season text, on_hand platform.qty, match_score numeric, matched_keys integer)
    LANGUAGE sql STABLE
    AS $$
  WITH avail AS (
    SELECT b.variation_id, sum(b.on_hand) AS qty
      FROM inventory.stock_balance b
      JOIN inventory.warehouse w ON w.id = b.warehouse_id
     WHERE (p_warehouse IS NULL OR b.warehouse_id = p_warehouse)
       AND (p_branches IS NULL OR w.branch_id = ANY(p_branches))
     GROUP BY b.variation_id
    HAVING sum(b.on_hand) > 0
  )
  SELECT v.id, v.sku, p.name_internal, v.color, v.size, p.season,
         a.qty, f.score, f.matched_keys
    FROM avail a
    JOIN catalog.variation v ON v.id = a.variation_id AND v.status = 'active'
    JOIN catalog.product p ON p.id = v.product_id AND p.status = 'active'
    LEFT JOIN LATERAL catalog.fit_score(v.id, p_customer) f ON true
   WHERE p_min_score IS NULL OR f.score >= p_min_score
   ORDER BY f.score DESC NULLS LAST, p.name_internal, v.size
   LIMIT p_limit;
$$;


--
-- Name: FUNCTION fitting_variations(p_customer uuid, p_warehouse uuid, p_min_score numeric, p_limit integer, p_branches uuid[]); Type: COMMENT; Schema: catalog; Owner: -
--

COMMENT ON FUNCTION catalog.fitting_variations(p_customer uuid, p_warehouse uuid, p_min_score numeric, p_limit integer, p_branches uuid[]) IS 'دامنه را API از نقش معتبر می‌گیرد؛ NULL همه شعب، آرایه خالی هیچ شعبه. فیلتر پیش از جمع و LIMIT است.';


--
-- Name: next_product_code(); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.next_product_code() RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_code text;
  v_n    text;
BEGIN
  LOOP
    -- ⚠️ `lpad` رشتهٔ بلندتر از طول خواسته‌شده را **کوتاه** می‌کند
    --    (lpad('123456', 5) = '12345')؛ پس طول از خودِ عدد می‌آید، نه ثابت ۵.
    v_n := nextval('catalog.product_code_seq')::text;
    v_code := 'LM' || lpad(v_n, greatest(5, length(v_n)), '0');
    -- کد دستیِ هم‌نام (حتی با حروف کوچک) یعنی این عدد گرفته شده است.
    EXIT WHEN NOT EXISTS (SELECT 1 FROM catalog.product p WHERE upper(p.code) = v_code);
  END LOOP;
  RETURN v_code;
END
$$;


--
-- Name: FUNCTION next_product_code(); Type: COMMENT; Schema: catalog; Owner: -
--

COMMENT ON FUNCTION catalog.next_product_code() IS 'کد خودکار کالای تازه (LM + رقم) از catalog.product_code_seq؛ اتمیک در هم‌زمانی و از کدهای دستیِ موجود عبور می‌کند.';


--
-- Name: price_history_immutable(); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.price_history_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'سطر قیمت حذف نمی‌شود. برای تغییر قیمت، قیمت تازه ثبت کنید.';
  END IF;

  IF OLD.valid_to IS NOT NULL THEN
    RAISE EXCEPTION 'قیمت بسته‌شده تغییر نمی‌کند (از % تا %).',
      OLD.valid_from, OLD.valid_to;
  END IF;

  IF NEW.variation_id IS DISTINCT FROM OLD.variation_id
     OR NEW.price_list IS DISTINCT FROM OLD.price_list
     OR NEW.amount     IS DISTINCT FROM OLD.amount
     OR NEW.kind       IS DISTINCT FROM OLD.kind
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'روی سطر قیمت فقط valid_to می‌تواند ست شود، نه مبلغ یا تاریخ شروع.';
  END IF;

  RETURN NEW;
END $$;


--
-- Name: push_web_price(uuid); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.push_web_price(p_variation uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'catalog', 'platform'
    AS $$
DECLARE
  v_sku    text;
  v_amount platform.money;
  v_list   text := platform.setting_text('web.price_list', 'default');
BEGIN
  IF NOT platform.setting_bool('web.push_enabled', false) THEN RETURN; END IF;

  SELECT sku INTO v_sku FROM catalog.variation WHERE id = p_variation;

  SELECT amount INTO v_amount
    FROM catalog.price
   WHERE variation_id = p_variation
     AND price_list   = v_list
     AND valid_to IS NULL
   LIMIT 1;

  PERFORM platform.enqueue_web_push(
    'web.price_push',
    jsonb_build_object(
      'variationId', p_variation::text,
      'sku',         v_sku,
      'priceRial',   CASE WHEN v_amount IS NULL THEN NULL ELSE v_amount::text END,
      'at',          to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    ));
END $$;


--
-- Name: set_price(uuid, platform.money, text, text, text); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.set_price(p_variation_id uuid, p_amount platform.money, p_kind text DEFAULT 'regular'::text, p_reason text DEFAULT NULL::text, p_price_list text DEFAULT 'default'::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'catalog', 'platform', 'inventory'
    AS $$
DECLARE
  v_actor uuid := platform.current_actor();
  v_open  catalog.price;
  v_at    timestamptz;
  v_new   uuid;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل ست نشده است (platform.set_actor).';
  END IF;
  IF p_amount IS NULL OR p_amount < 0 THEN
    RAISE EXCEPTION 'قیمت منفی ثبت نمی‌شود.';
  END IF;
  IF p_kind NOT IN ('regular', 'markdown', 'promo') THEN
    RAISE EXCEPTION 'نوع قیمت نامعتبر: %', p_kind;
  END IF;

  PERFORM 1 FROM catalog.variation WHERE id = p_variation_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'تنوع یافت نشد: %', p_variation_id;
  END IF;

  SELECT * INTO v_open FROM catalog.price
   WHERE variation_id = p_variation_id
     AND price_list   = p_price_list
     AND valid_to IS NULL
   FOR UPDATE;

  -- همان قیمت دوباره = هیچ اتفاقی. یک سطر تاریخچه بدون تغییر مبلغ،
  -- فقط گزارش را شلوغ می‌کند.
  IF FOUND AND v_open.amount = p_amount AND v_open.kind = p_kind THEN
    RETURN v_open.id;
  END IF;

  v_at := clock_timestamp();
  IF FOUND AND v_at <= v_open.valid_from THEN
    v_at := v_open.valid_from + interval '1 microsecond';
  END IF;

  IF FOUND THEN
    UPDATE catalog.price SET valid_to = v_at WHERE id = v_open.id;
  END IF;

  INSERT INTO catalog.price (
    variation_id, price_list, amount, kind, reason, valid_from, created_by)
  VALUES (
    p_variation_id, p_price_list, p_amount, p_kind, p_reason, v_at, v_actor)
  RETURNING id INTO v_new;

  PERFORM platform.audit(
    'price.change', 'catalog.variation', p_variation_id::text,
    jsonb_build_object('amount', p_amount::text, 'kind', p_kind,
                       'price_list', p_price_list, 'valid_from', v_at),
    v_actor, p_reason,
    CASE WHEN v_open.id IS NULL THEN NULL
         ELSE jsonb_build_object('amount', v_open.amount::text,
                                 'kind', v_open.kind) END);
  -- ── Push لحظه‌ای قیمت به سایت (ADR-007) ────────────────────────
  --
  -- ⚠️ اینجا و نه در مسیرهای API: `catalog.set_price()` **تنها راه
  --    مجاز** تغییر قیمت است (یک Trigger روی `catalog.price` هر چیز
  --    دیگری را رد می‌کند)، پس هیچ مسیری جا نمی‌ماند.
  --
  -- ⚠️ و بالاتر یک `RETURN` زودهنگام هست: «همان قیمت دوباره» سطر تازه
  --    نمی‌سازد و به اینجا نمی‌رسد — پس Push هم نمی‌شود. درست است:
  --    چیزی عوض نشده که به سایت خبر داده شود.
  PERFORM catalog.push_web_price(p_variation_id);

  RETURN v_new;
END $$;


--
-- Name: set_product_status(uuid, text, text); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.set_product_status(p_id uuid, p_status text, p_reason text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_actor uuid := platform.current_actor();
  v_old   text;
  v_n     int;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل ست نشده است (platform.set_actor).';
  END IF;
  IF p_status NOT IN ('active', 'archived') THEN
    RAISE EXCEPTION 'وضعیت نامعتبر: %', p_status;
  END IF;

  SELECT status INTO v_old FROM catalog.product WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'کالا یافت نشد: %', p_id;
  END IF;
  IF v_old = p_status THEN RETURN; END IF;

  UPDATE catalog.product SET status = p_status WHERE id = p_id;

  IF p_status = 'archived' THEN
    UPDATE catalog.variation SET status = 'archived'
     WHERE product_id = p_id AND status <> 'archived';
    GET DIAGNOSTICS v_n = ROW_COUNT;
  ELSE
    -- بازگرداندن، تنوع‌ها را **باز نمی‌گرداند**: کدام‌شان باید دوباره
    -- فعال شوند یک تصمیم است، نه نتیجه یک محاسبه.
    v_n := 0;
  END IF;

  PERFORM platform.audit(
    'product.status', 'catalog.product', p_id::text,
    jsonb_build_object('status', p_status, 'variations_archived', v_n),
    v_actor, p_reason, jsonb_build_object('status', v_old));
END $$;


--
-- Name: set_variation_status(uuid, text, text); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.set_variation_status(p_id uuid, p_status text, p_reason text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_actor uuid := platform.current_actor();
  v_old   text;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل ست نشده است (platform.set_actor).';
  END IF;
  IF p_status NOT IN ('active', 'paused', 'preorder', 'archived') THEN
    RAISE EXCEPTION 'وضعیت نامعتبر: %', p_status;
  END IF;

  SELECT status INTO v_old FROM catalog.variation WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'تنوع یافت نشد: %', p_id;
  END IF;
  IF v_old = p_status THEN RETURN; END IF;

  UPDATE catalog.variation SET status = p_status WHERE id = p_id;

  PERFORM platform.audit(
    'variation.status', 'catalog.variation', p_id::text,
    jsonb_build_object('status', p_status), v_actor, p_reason,
    jsonb_build_object('status', v_old));
END $$;


--
-- Name: upsert_product(uuid, text, text, text, uuid, uuid, text, text, text, text, text, text, text); Type: FUNCTION; Schema: catalog; Owner: -
--

CREATE FUNCTION catalog.upsert_product(p_id uuid, p_code text, p_name_internal text, p_name_web text DEFAULT NULL::text, p_brand_id uuid DEFAULT NULL::uuid, p_category_id uuid DEFAULT NULL::uuid, p_season text DEFAULT NULL::text, p_collection text DEFAULT NULL::text, p_fabric text DEFAULT NULL::text, p_fit text DEFAULT NULL::text, p_origin_country text DEFAULT NULL::text, p_tax_rate_code text DEFAULT 'standard'::text, p_notes text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_actor uuid := platform.current_actor();
  v_old   catalog.product;
  v_id    uuid;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل ست نشده است (platform.set_actor).';
  END IF;

  IF coalesce(btrim(p_code), '') = '' THEN
    RAISE EXCEPTION 'کد کالا نمی‌تواند خالی باشد.';
  END IF;
  IF coalesce(btrim(p_name_internal), '') = '' THEN
    RAISE EXCEPTION 'نام کالا نمی‌تواند خالی باشد.';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO catalog.product (
      code, name_internal, name_web, brand_id, category_id, season,
      collection, fabric, fit, origin_country, tax_rate_code, notes)
    VALUES (
      btrim(p_code), btrim(p_name_internal), p_name_web, p_brand_id,
      p_category_id, p_season, p_collection, p_fabric, p_fit,
      p_origin_country, coalesce(p_tax_rate_code, 'standard'), p_notes)
    RETURNING id INTO v_id;

    PERFORM platform.audit(
      'product.create', 'catalog.product', v_id::text,
      to_jsonb((SELECT p FROM catalog.product p WHERE p.id = v_id)), v_actor);
    RETURN v_id;
  END IF;

  SELECT * INTO v_old FROM catalog.product WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'کالا یافت نشد: %', p_id;
  END IF;

  -- کد روی SKU و برچسب چاپ‌شده نشسته؛ عوض‌کردنش یعنی برچسب‌های قفسه
  -- به چیزی اشاره کنند که دیگر وجود ندارد.
  IF btrim(p_code) IS DISTINCT FROM v_old.code THEN
    RAISE EXCEPTION 'کد کالا پس از ساخت عوض نمی‌شود (SKU و بارکد از رویش ساخته شده‌اند).';
  END IF;

  UPDATE catalog.product SET
    name_internal  = btrim(p_name_internal),
    name_web       = p_name_web,
    brand_id       = p_brand_id,
    category_id    = p_category_id,
    season         = p_season,
    collection     = p_collection,
    fabric         = p_fabric,
    fit            = p_fit,
    origin_country = p_origin_country,
    tax_rate_code  = coalesce(p_tax_rate_code, 'standard'),
    notes          = p_notes
  WHERE id = p_id;

  PERFORM platform.audit(
    'product.update', 'catalog.product', p_id::text,
    to_jsonb((SELECT p FROM catalog.product p WHERE p.id = p_id)),
    v_actor, NULL, to_jsonb(v_old));
  RETURN p_id;
END $$;


--
-- Name: api_client_from_key(text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.api_client_from_key(p_key_hash text) RETURNS TABLE(client_id uuid, user_id uuid, client_name text)
    LANGUAGE plpgsql
    AS $$
BEGIN
  RETURN QUERY
  UPDATE identity.api_client c
     SET last_used_at = now()
   WHERE c.key_hash = p_key_hash
     AND c.is_active
     -- کاربر پشتی هم باید وجود داشته باشد. حذف کاربر ممکن نیست
     -- (کلید خارجی)، ولی این شرط رفتار را صریح می‌کند.
     AND EXISTS (SELECT 1 FROM identity.app_user u WHERE u.id = c.user_id)
  RETURNING c.id, c.user_id, c.name;
END $$;


--
-- Name: FUNCTION api_client_from_key(p_key_hash text); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.api_client_from_key(p_key_hash text) IS 'کلید فعال → کاربر پشتی. زمان استفاده را در همان رفت‌وبرگشت به‌روز می‌کند.';


--
-- Name: approve_device(uuid, uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.approve_device(p_device uuid, p_actor uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE identity.device
     SET is_approved = true, approved_by = p_actor, approved_at = now(),
         secret_hash = NULL, enrolled_at = NULL
   WHERE id = p_device;
  IF NOT FOUND THEN RETURN false; END IF;

  PERFORM platform.audit('device.approve', 'identity_device', p_device::text,
    jsonb_build_object('reset_enrollment', true), p_actor);
  RETURN true;
END $$;


--
-- Name: auth_attempt_immutable(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.auth_attempt_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_days int;
BEGIN
  IF TG_OP = 'DELETE'
     AND coalesce(current_setting('labelmod.auth_purge', true), '') = 'on' THEN
    SELECT (value)::int INTO v_days FROM platform.setting
     WHERE key = 'auth.attempt_retention_days';
    v_days := coalesce(v_days, 180);
    IF OLD.at < now() - make_interval(days => v_days) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION
      'تلاش احراز هویت تازه‌تر از % روز پاک نمی‌شود. پنجره نگهداری، ردّ حادثه را حفظ می‌کند.',
      v_days;
  END IF;
  RAISE EXCEPTION 'تلاش احراز هویت قابل تغییر یا حذف نیست';
END $$;


--
-- Name: award_bonus(uuid, platform.money, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.award_bonus(p_owner uuid, p_amount platform.money, p_reason text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := identity.bonus_actor(); v_id uuid;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'مبلغ پاداش باید بیشتر از صفر باشد';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'دلیل پاداش را بنویسید';
  END IF;
  INSERT INTO identity.staff_bonus (owner_id, branch_id, origin, amount, reason, created_by)
  VALUES (p_owner, identity.withdrawal_home_branch(p_owner), 'award', p_amount, btrim(p_reason), v_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;


--
-- Name: FUNCTION award_bonus(p_owner uuid, p_amount platform.money, p_reason text); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.award_bonus(p_owner uuid, p_amount platform.money, p_reason text) IS 'اعطای مستقیم پاداش؛ مجوز، دامنه و منع اعطا به خود در Trigger سرآیند. اثر مالی ندارد.';


--
-- Name: bonus_actor(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.bonus_actor() RETURNS uuid
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE v_actor uuid := platform.current_actor();
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'ثبت پاداش بدون کاربر عامل مجاز نیست';
  END IF;
  PERFORM 1 FROM identity.app_user WHERE id = v_actor AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'کاربر غیرفعال در دفتر پاداش ثبت نمی‌کند';
  END IF;
  RETURN v_actor;
END $$;


--
-- Name: bonus_require_manage(uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.bonus_require_manage(p_actor uuid) RETURNS void
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE v_ok identity.permission_verdict;
BEGIN
  SELECT verdict INTO v_ok FROM identity.can(p_actor, 'bonus.manage');
  IF v_ok IS DISTINCT FROM 'allow' THEN
    RAISE EXCEPTION 'این کار فقط با مجوز «bonus.manage» ممکن است';
  END IF;
END $$;


--
-- Name: can(uuid, text, platform.money, numeric, boolean); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.can(p_user uuid, p_operation text, p_amount platform.money DEFAULT NULL::numeric, p_percent numeric DEFAULT NULL::numeric, p_via_pin boolean DEFAULT false) RETURNS TABLE(verdict identity.permission_verdict, approver text, reason text)
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
  r          record;
  v_any_rule boolean := false;
  v_best     identity.permission_verdict := 'deny';
  v_approver text;
  v_reason   text := 'هیچ نقشی این عملیات را مجاز نکرده است';
BEGIN
  -- PIN هرگز عملیات حساس را مجاز نمی‌کند. این فهرست داده است، نه کد:
  -- هر عملیاتی که در permission_rule نیازمند تأیید یا سقف‌دار باشد،
  -- به‌علاوه فهرست صریح pin.forbidden_operations.
  IF p_via_pin THEN
    PERFORM 1 FROM platform.setting
     WHERE key = 'auth.pin_forbidden_operations'
       AND value ? p_operation;
    IF FOUND THEN
      RETURN QUERY SELECT 'deny'::identity.permission_verdict, NULL::text,
        format('عملیات «%s» با PIN مجاز نیست و احراز هویت کامل می‌خواهد', p_operation);
      RETURN;
    END IF;
  END IF;

  FOR r IN
    SELECT pr.* FROM identity.permission_rule pr
      JOIN identity.user_role ur ON ur.role_code = pr.role_code
     WHERE ur.user_id = p_user AND pr.operation = p_operation
  LOOP
    v_any_rule := true;

    IF NOT r.allowed THEN
      CONTINUE;                                  -- این نقش کمکی نمی‌کند
    END IF;

    -- عبور از سقف مبلغ یا درصد، «ممنوع» نیست — «نیازمند تأیید» است،
    -- به‌شرط آنکه قاعده تأییدکننده تعریف کرده باشد.
    IF (r.max_amount  IS NOT NULL AND p_amount  IS NOT NULL AND p_amount  > r.max_amount)
    OR (r.max_percent IS NOT NULL AND p_percent IS NOT NULL AND p_percent > r.max_percent) THEN
      IF r.needs_approval_from IS NOT NULL AND v_best <> 'allow' THEN
        v_best     := 'needs_approval';
        v_approver := r.needs_approval_from;
        v_reason   := format('از سقف نقش «%s» می‌گذرد و تأیید «%s» لازم است',
                             r.role_code, r.needs_approval_from);
      END IF;
      CONTINUE;
    END IF;

    IF r.needs_approval_from IS NOT NULL THEN
      IF v_best <> 'allow' THEN
        v_best     := 'needs_approval';
        v_approver := r.needs_approval_from;
        v_reason   := format('نقش «%s» برای این عملیات تأیید «%s» می‌خواهد',
                             r.role_code, r.needs_approval_from);
      END IF;
      CONTINUE;
    END IF;

    v_best     := 'allow';
    v_approver := NULL;
    v_reason   := format('نقش «%s»', r.role_code);
  END LOOP;

  IF NOT v_any_rule THEN
    v_reason := format('هیچ قاعده‌ای برای عملیات «%s» و نقش‌های این کاربر تعریف نشده است',
                       p_operation);
  END IF;

  RETURN QUERY SELECT v_best, v_approver, v_reason;
END $$;


--
-- Name: FUNCTION can(p_user uuid, p_operation text, p_amount platform.money, p_percent numeric, p_via_pin boolean); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.can(p_user uuid, p_operation text, p_amount platform.money, p_percent numeric, p_via_pin boolean) IS 'مجوز از identity.permission_rule. سخاوتمندترین نقش برنده است؛ عبور از سقف «نیازمند تأیید» می‌شود نه «ممنوع».';


--
-- Name: correct_withdrawal(uuid, integer, platform.money, text, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.correct_withdrawal(p_id uuid, p_expected_version integer, p_amount platform.money, p_reason text, p_note text) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := platform.current_actor(); v_cur identity.staff_withdrawal_revision%ROWTYPE;
BEGIN
  -- قفل سرآیند: دو اصلاح هم‌زمان پشت هم صف می‌کشند و دومی «قدیمی» می‌شود.
  PERFORM 1 FROM identity.staff_withdrawal WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ثبت برداشت یافت نشد';
  END IF;
  SELECT * INTO v_cur FROM identity.staff_withdrawal_revision
   WHERE withdrawal_id = p_id ORDER BY version DESC LIMIT 1;
  IF v_cur.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'نسخهٔ برداشت قدیمی است؛ پیش از اصلاح دوباره بخوانید (آخرین نسخه: %)', v_cur.version;
  END IF;
  IF p_amount IS NULL OR p_amount < 0 THEN
    RAISE EXCEPTION 'مبلغ اصلاح‌شده نمی‌تواند منفی باشد';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'دلیل برداشت نمی‌تواند خالی باشد';
  END IF;
  IF p_note IS NULL OR btrim(p_note) = '' THEN
    RAISE EXCEPTION 'دلیل اصلاح را بنویسید';
  END IF;
  IF p_amount = v_cur.amount AND btrim(p_reason) = v_cur.reason THEN
    RAISE EXCEPTION 'اصلاح تغییری در مبلغ یا دلیل ندارد';
  END IF;
  INSERT INTO identity.staff_withdrawal_revision (withdrawal_id, version, amount, reason, note, actor_id)
  VALUES (p_id, v_cur.version + 1, p_amount, btrim(p_reason), btrim(p_note), v_actor);
  RETURN v_cur.version + 1;
END $$;


--
-- Name: FUNCTION correct_withdrawal(p_id uuid, p_expected_version integer, p_amount platform.money, p_reason text, p_note text); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.correct_withdrawal(p_id uuid, p_expected_version integer, p_amount platform.money, p_reason text, p_note text) IS 'اصلاح برداشت با شرط نسخه. مجوز و دامنه در Trigger نسخه سنجیده می‌شوند؛ مالک هم با مجوز مدیر کل می‌تواند اصلاح کند.';


--
-- Name: decide_bonus(uuid, text, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.decide_bonus(p_id uuid, p_decision text, p_note text) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := identity.bonus_actor();
BEGIN
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'تصمیم پاداش فقط تأیید یا رد است';
  END IF;
  IF p_decision = 'rejected' AND (p_note IS NULL OR btrim(p_note) = '') THEN
    RAISE EXCEPTION 'دلیل رد پاداش را بنویسید';
  END IF;
  INSERT INTO identity.staff_bonus_decision (bonus_id, decision, note, actor_id)
  VALUES (p_id, p_decision, nullif(btrim(coalesce(p_note, '')), ''), v_actor);
  RETURN p_decision;
END $$;


--
-- Name: enroll_device(uuid, text, uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.enroll_device(p_device uuid, p_secret_hash text, p_user uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE d identity.device%ROWTYPE;
BEGIN
  SELECT * INTO d FROM identity.device WHERE id = p_device FOR UPDATE;
  IF NOT FOUND OR NOT d.is_approved THEN RETURN false; END IF;
  IF d.secret_hash IS NOT NULL THEN RETURN false; END IF;   -- قبلاً ثبت‌نام شده

  UPDATE identity.device
     SET secret_hash = p_secret_hash, enrolled_at = now()
   WHERE id = p_device;

  PERFORM platform.audit('device.enroll', 'identity_device', p_device::text,
    jsonb_build_object('label', d.label), p_user);
  RETURN true;
END $$;


--
-- Name: is_locked(uuid, uuid, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.is_locked(p_user uuid, p_device uuid, p_kind text DEFAULT 'password'::text) RETURNS boolean
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE v_max int; v_window int; v_fails int; v_last timestamptz;
BEGIN
  IF p_user IS NULL THEN RETURN false; END IF;

  SELECT (value)::int INTO v_max
    FROM platform.setting WHERE key = 'auth.max_failed_attempts';
  SELECT (value)::int INTO v_window
    FROM platform.setting WHERE key = 'auth.lockout_minutes';
  v_max    := coalesce(v_max, 5);
  v_window := coalesce(v_window, 15);

  -- آخرین موفقیت، شمارش را صفر می‌کند
  SELECT max(at) INTO v_last FROM identity.auth_attempt
   WHERE user_id = p_user AND kind = p_kind AND succeeded
     AND (p_device IS NULL OR device_id IS NOT DISTINCT FROM p_device);

  SELECT count(*) INTO v_fails FROM identity.auth_attempt
   WHERE user_id = p_user AND kind = p_kind AND NOT succeeded
     AND at > now() - make_interval(mins => v_window)
     AND (v_last IS NULL OR at > v_last)
     AND (p_device IS NULL OR device_id IS NOT DISTINCT FROM p_device);

  RETURN v_fails >= v_max;
END $$;


--
-- Name: FUNCTION is_locked(p_user uuid, p_device uuid, p_kind text); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.is_locked(p_user uuid, p_device uuid, p_kind text) IS 'آیا کاربر روی این دستگاه قفل است. سقف و پنجره از platform.setting خوانده می‌شوند.';


--
-- Name: lock_session(text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.lock_session(p_token_hash text) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE v_n int;
BEGIN
  UPDATE identity.session SET locked_at = now()
   WHERE token_hash = p_token_hash AND revoked_at IS NULL AND locked_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END $$;


--
-- Name: needs_second_factor(uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.needs_second_factor(p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
 SELECT EXISTS (SELECT 1 FROM identity.app_user WHERE id=p_user AND totp_secret IS NOT NULL)
   OR EXISTS (SELECT 1 FROM identity.webauthn_credential WHERE user_id=p_user)
   OR EXISTS (SELECT 1 FROM identity.sms_factor WHERE user_id=p_user);
$$;


--
-- Name: FUNCTION needs_second_factor(p_user uuid); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.needs_second_factor(p_user uuid) IS 'کاربری که عامل دومی راه انداخته باشد، از آن به بعد بدون آن وارد نمی‌شود. کاربر بدون عامل دوم قفل نمی‌شود — تنظیم فقط هشدار می‌سازد.';


--
-- Name: open_session(uuid, text, text, uuid, inet, text, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.open_session(p_user uuid, p_token_hash text, p_auth_method text, p_device uuid DEFAULT NULL::uuid, p_ip inet DEFAULT NULL::inet, p_user_agent text DEFAULT NULL::text, p_subject text DEFAULT 'staff'::text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE v_hours int; v_id uuid; v_active boolean;
BEGIN
  SELECT is_active INTO v_active FROM identity.app_user WHERE id = p_user;
  IF NOT coalesce(v_active, false) THEN
    RAISE EXCEPTION 'کاربر غیرفعال است یا وجود ندارد';
  END IF;

  SELECT (value)::int INTO v_hours FROM platform.setting
   WHERE key = CASE WHEN p_subject = 'customer'
                    THEN 'auth.session_hours_customer'
                    ELSE 'auth.session_hours_staff' END;
  v_hours := coalesce(v_hours, 12);

  INSERT INTO identity.session
    (token_hash, user_id, device_id, subject, auth_method, ip, user_agent, expires_at)
  VALUES
    (p_token_hash, p_user, p_device, p_subject, p_auth_method, p_ip, p_user_agent,
     now() + make_interval(hours => v_hours))
  RETURNING id INTO v_id;

  IF p_device IS NOT NULL THEN
    UPDATE identity.device SET last_seen_at = now() WHERE id = p_device;
  END IF;

  PERFORM platform.audit('session.open', 'identity_session', v_id::text,
    jsonb_build_object('method', p_auth_method, 'subject', p_subject,
                       'device', p_device),
    p_user);

  RETURN v_id;
END $$;


--
-- Name: pin_allowed(uuid, uuid, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.pin_allowed(p_user uuid, p_device uuid, p_secret_hash text) RETURNS boolean
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE d identity.device%ROWTYPE;
BEGIN
  IF p_user IS NULL OR p_device IS NULL THEN RETURN false; END IF;

  SELECT * INTO d FROM identity.device WHERE id = p_device;
  IF NOT FOUND OR NOT d.is_approved THEN RETURN false; END IF;

  -- دستگاه باید ثبت‌نام شده باشد و راز درست را ارائه کند
  IF d.secret_hash IS NULL THEN RETURN false; END IF;
  IF p_secret_hash IS NULL OR p_secret_hash <> d.secret_hash THEN RETURN false; END IF;

  IF identity.is_locked(p_user, p_device, 'pin') THEN RETURN false; END IF;

  -- ورود کامل امروز روی همین دستگاه — و «امروز» به وقت کسب‌وکار.
  --
  -- پیش از این `at::date = current_date` بود، یعنی ساعت سرور. روی
  -- سرور UTC، صندوق‌داری که ۲۳:۰۰ تهران وارد شده بود، ۰۱:۰۰ بامدادِ
  -- فردا هم با PIN باز می‌کرد.
  PERFORM 1 FROM identity.auth_attempt
   WHERE user_id = p_user AND device_id = p_device
     AND kind IN ('password','totp','webauthn') AND succeeded
     AND platform.business_date(at) = platform.business_date()
   LIMIT 1;
  RETURN FOUND;
END $$;


--
-- Name: purge_auth_attempts(uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.purge_auth_attempts(p_actor uuid) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE v_days int; v_n int;
BEGIN
  SELECT (value)::int INTO v_days FROM platform.setting
   WHERE key = 'auth.attempt_retention_days';
  v_days := coalesce(v_days, 180);

  PERFORM set_config('labelmod.auth_purge', 'on', true);
  DELETE FROM identity.auth_attempt WHERE at < now() - make_interval(days => v_days);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('labelmod.auth_purge', '', true);

  PERFORM platform.audit('auth.purge_attempts', 'identity_auth_attempt', NULL,
    jsonb_build_object('deleted', v_n, 'retention_days', v_days), p_actor);
  RETURN v_n;
END $$;


--
-- Name: purge_sessions(uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.purge_sessions(p_actor uuid) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE v_days int; v_n int;
BEGIN
  SELECT (value)::int INTO v_days FROM platform.setting
   WHERE key = 'auth.session_retention_days';
  v_days := coalesce(v_days, 90);

  DELETE FROM identity.session
   WHERE (revoked_at IS NOT NULL OR expires_at < now())
     AND coalesce(revoked_at, expires_at) < now() - make_interval(days => v_days);
  GET DIAGNOSTICS v_n = ROW_COUNT;

  PERFORM platform.audit('auth.purge_sessions', 'identity_session', NULL,
    jsonb_build_object('deleted', v_n, 'retention_days', v_days), p_actor);
  RETURN v_n;
END $$;


--
-- Name: reauth_session(text, uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.reauth_session(p_token_hash text, p_user uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE s identity.session%ROWTYPE;
BEGIN
  SELECT * INTO s FROM identity.session WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF s.user_id <> p_user THEN
    RAISE EXCEPTION 'نشست متعلق به کاربر دیگری است';
  END IF;
  IF s.revoked_at IS NOT NULL OR s.expires_at <= now() THEN RETURN false; END IF;

  UPDATE identity.session
     SET pin_unlocked = false, locked_at = NULL, last_seen_at = now()
   WHERE id = s.id;

  PERFORM platform.audit('session.reauth', 'identity_session', s.id::text,
    jsonb_build_object('device', s.device_id), p_user);
  RETURN true;
END $$;


--
-- Name: record_withdrawal(platform.money, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.record_withdrawal(p_amount platform.money, p_reason text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := platform.current_actor(); v_id uuid;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'مبلغ برداشت باید بیشتر از صفر باشد';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'دلیل برداشت را بنویسید';
  END IF;
  INSERT INTO identity.staff_withdrawal (owner_id, branch_id)
  VALUES (v_actor, identity.withdrawal_home_branch(v_actor))
  RETURNING id INTO v_id;
  INSERT INTO identity.staff_withdrawal_revision (withdrawal_id, version, amount, reason, actor_id)
  VALUES (v_id, 1, p_amount, btrim(p_reason), v_actor);
  RETURN v_id;
END $$;


--
-- Name: FUNCTION record_withdrawal(p_amount platform.money, p_reason text); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.record_withdrawal(p_amount platform.money, p_reason text) IS 'ثبت برداشت به نام کاربر عامل (platform.set_actor). مالکی از ورودی نمی‌گیرد؛ اثر مالی ندارد.';


--
-- Name: recovery_code_guard(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.recovery_code_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.used_at IS NOT NULL AND NEW.used_at IS NULL THEN
    RAISE EXCEPTION 'کد بازیابی مصرف‌شده دوباره فعال نمی‌شود';
  END IF;
  IF NEW.code_hash <> OLD.code_hash OR NEW.user_id <> OLD.user_id THEN
    RAISE EXCEPTION 'کد بازیابی تغییر نمی‌کند؛ فهرست تازه بسازید';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: request_bonus(platform.money, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.request_bonus(p_amount platform.money, p_reason text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := identity.bonus_actor(); v_id uuid;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'مبلغ پاداش باید بیشتر از صفر باشد';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'دلیل پاداش را بنویسید';
  END IF;
  INSERT INTO identity.staff_bonus (owner_id, branch_id, origin, amount, reason, created_by)
  VALUES (v_actor, identity.withdrawal_home_branch(v_actor), 'request', p_amount, btrim(p_reason), v_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;


--
-- Name: FUNCTION request_bonus(p_amount platform.money, p_reason text); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.request_bonus(p_amount platform.money, p_reason text) IS 'درخواست پاداش به نام کاربر عامل؛ مالکی از ورودی نمی‌گیرد؛ اثر مالی ندارد.';


--
-- Name: revoke_all_sessions(uuid, text, uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.revoke_all_sessions(p_user uuid, p_reason text DEFAULT 'revoke_all'::text, p_actor uuid DEFAULT NULL::uuid) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE v_n int;
BEGIN
  UPDATE identity.session SET revoked_at = now(), revoke_reason = p_reason
   WHERE user_id = p_user AND revoked_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  PERFORM platform.audit('session.revoke_all', 'app_user', p_user::text,
    jsonb_build_object('reason', p_reason, 'count', v_n),
    coalesce(p_actor, p_user));
  RETURN v_n;
END $$;


--
-- Name: revoke_device(uuid, uuid, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.revoke_device(p_device uuid, p_actor uuid, p_reason text DEFAULT 'device_revoked'::text) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE v_n int;
BEGIN
  UPDATE identity.device
     SET is_approved = false, approved_by = NULL, approved_at = NULL,
         secret_hash = NULL, enrolled_at = NULL
   WHERE id = p_device;

  UPDATE identity.session SET revoked_at = now(), revoke_reason = p_reason
   WHERE device_id = p_device AND revoked_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  PERFORM platform.audit('device.revoke', 'identity_device', p_device::text,
    jsonb_build_object('reason', p_reason, 'sessions_revoked', v_n), p_actor);
  RETURN v_n;
END $$;


--
-- Name: revoke_session(text, text, uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.revoke_session(p_token_hash text, p_reason text DEFAULT 'logout'::text, p_actor uuid DEFAULT NULL::uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE v_id uuid; v_user uuid;
BEGIN
  UPDATE identity.session SET revoked_at = now(), revoke_reason = p_reason
   WHERE token_hash = p_token_hash AND revoked_at IS NULL
  RETURNING id, user_id INTO v_id, v_user;
  IF v_id IS NULL THEN RETURN false; END IF;

  PERFORM platform.audit('session.revoke', 'identity_session', v_id::text,
    jsonb_build_object('reason', p_reason), coalesce(p_actor, v_user));
  RETURN true;
END $$;


--
-- Name: revoke_user_access(uuid, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.revoke_user_access(p_user uuid, p_reason text DEFAULT 'admin_revoked'::text) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_actor uuid := platform.current_actor();
  v_n     int;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل ست نشده است (platform.set_actor).';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM identity.app_user WHERE id = p_user) THEN
    RAISE EXCEPTION 'کاربر یافت نشد: %', p_user;
  END IF;

  v_n := identity.revoke_all_sessions(p_user, p_reason, v_actor);
  RETURN v_n;
END $$;


--
-- Name: session_from_token(text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.session_from_token(p_token_hash text) RETURNS TABLE(session_id uuid, user_id uuid, device_id uuid, subject text, auth_method text, expires_at timestamp with time zone, pin_unlocked boolean)
    LANGUAGE plpgsql
    AS $$
BEGIN
  RETURN QUERY
  UPDATE identity.session s
     SET last_seen_at = now()
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL
     AND s.locked_at  IS NULL
     AND s.expires_at > now()
  RETURNING s.id, s.user_id, s.device_id, s.subject, s.auth_method,
            s.expires_at, s.pin_unlocked;
END $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: permission_rule; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.permission_rule (
    role_code text NOT NULL,
    operation text NOT NULL,
    allowed boolean DEFAULT true NOT NULL,
    max_amount platform.money,
    max_percent numeric(5,2),
    needs_approval_from text
);


--
-- Name: set_permission_rule(text, text, boolean, platform.money, numeric, text, text, uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.set_permission_rule(p_role text, p_operation text, p_allowed boolean, p_max_amount platform.money, p_max_percent numeric, p_needs_approval_from text, p_reason text, p_user uuid) RETURNS identity.permission_rule
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_before identity.permission_rule%ROWTYPE;
  v_after  identity.permission_rule%ROWTYPE;
  v_left   int;
BEGIN
  IF p_user IS NULL THEN
    RAISE EXCEPTION 'تغییر مجوز بدون کاربر عامل مجاز نیست.';
  END IF;
  PERFORM platform.set_actor(p_user);

  IF NOT EXISTS (SELECT 1 FROM identity.role WHERE code = p_role) THEN
    RAISE EXCEPTION 'نقش % وجود ندارد.', p_role;
  END IF;

  IF coalesce(btrim(p_operation), '') = '' THEN
    RAISE EXCEPTION 'نام عملیات نمی‌تواند خالی باشد.';
  END IF;

  IF p_max_percent IS NOT NULL AND (p_max_percent < 0 OR p_max_percent > 100) THEN
    RAISE EXCEPTION 'سقف درصدی باید بین ۰ و ۱۰۰ باشد (دریافت‌شده: %).', p_max_percent;
  END IF;

  IF p_max_amount IS NOT NULL AND p_max_amount < 0 THEN
    RAISE EXCEPTION 'سقف مبلغی نمی‌تواند منفی باشد.';
  END IF;

  IF p_needs_approval_from IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM identity.role WHERE code = p_needs_approval_from) THEN
    RAISE EXCEPTION 'نقشِ تأییدکننده % وجود ندارد.', p_needs_approval_from;
  END IF;

  -- تغییرهای هم‌زمان نباید هر دو آخرین مجوز مستقل را حذف کنند.
  PERFORM pg_advisory_xact_lock(hashtextextended('identity.set_permission_rule', 0));

  SELECT * INTO v_before FROM identity.permission_rule
   WHERE role_code = p_role AND operation = p_operation;

  INSERT INTO identity.permission_rule
    (role_code, operation, allowed, max_amount, max_percent, needs_approval_from)
  VALUES
    (p_role, btrim(p_operation), coalesce(p_allowed, false),
     p_max_amount, p_max_percent, p_needs_approval_from)
  ON CONFLICT (role_code, operation) DO UPDATE
    SET allowed             = EXCLUDED.allowed,
        max_amount          = EXCLUDED.max_amount,
        max_percent         = EXCLUDED.max_percent,
        needs_approval_from = EXCLUDED.needs_approval_from
  RETURNING * INTO v_after;

  -- ── نگهبان قفل‌شدن ─────────────────────────────────────────────
  -- اگر این تغییر آخرین نقشی را که می‌تواند مجوز عوض کند هم ببندد،
  -- دیگر راهی برای برگرداندنش از داخل سیستم نمی‌ماند.
  SELECT count(*) INTO v_left
    FROM identity.permission_rule
   WHERE operation = 'settings.security' AND allowed AND needs_approval_from IS NULL;

  IF v_left = 0 THEN
    RAISE EXCEPTION
      'این تغییر آخرین نقشی را که می‌تواند مجوزها را عوض کند می‌بندد. دست‌کم یک نقش باید «settings.security» داشته باشد.';
  END IF;

  PERFORM platform.audit('permission.set', 'permission_rule',
    p_role || ':' || p_operation,
    jsonb_build_object(
      'before', CASE WHEN v_before.role_code IS NULL THEN NULL ELSE to_jsonb(v_before) END,
      'after',  to_jsonb(v_after),
      'reason', p_reason),
    p_user);

  RETURN v_after;
END $$;


--
-- Name: FUNCTION set_permission_rule(p_role text, p_operation text, p_allowed boolean, p_max_amount platform.money, p_max_percent numeric, p_needs_approval_from text, p_reason text, p_user uuid); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.set_permission_rule(p_role text, p_operation text, p_allowed boolean, p_max_amount platform.money, p_max_percent numeric, p_needs_approval_from text, p_reason text, p_user uuid) IS 'تنها مسیر تغییر مجوز و سقف: اعتبارسنجی، ردّ حسابرسی، و نگهبان قفل‌شدن.';


--
-- Name: should_have_second_factor(uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.should_have_second_factor(p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM identity.user_role r
     WHERE r.user_id = p_user
       AND to_jsonb(r.role_code) <@ platform.setting_json('auth.require_2fa_roles')
  );
$$;


--
-- Name: staff_bonus_audit(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_bonus_audit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM platform.audit(
    CASE WHEN NEW.origin = 'request' THEN 'bonus.request' ELSE 'bonus.award' END,
    'staff_bonus', NEW.id::text,
    jsonb_build_object('ownerId', NEW.owner_id, 'origin', NEW.origin, 'amount', NEW.amount::text,
                       'reason', NEW.reason,
                       'status', CASE WHEN NEW.origin = 'request' THEN 'pending' ELSE 'approved' END),
    NEW.created_by, NULL, NULL);
  RETURN NULL;
END $$;


--
-- Name: staff_bonus_decision_audit(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_bonus_decision_audit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_head identity.staff_bonus%ROWTYPE;
BEGIN
  SELECT * INTO v_head FROM identity.staff_bonus WHERE id = NEW.bonus_id;
  PERFORM platform.audit(
    CASE WHEN NEW.decision = 'approved' THEN 'bonus.approve' ELSE 'bonus.reject' END,
    'staff_bonus', NEW.bonus_id::text,
    jsonb_build_object('ownerId', v_head.owner_id, 'amount', v_head.amount::text, 'status', NEW.decision),
    NEW.actor_id, NEW.note,
    jsonb_build_object('ownerId', v_head.owner_id, 'amount', v_head.amount::text, 'status', 'pending'));
  RETURN NULL;
END $$;


--
-- Name: staff_bonus_decision_guard(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_bonus_decision_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := identity.bonus_actor(); v_head identity.staff_bonus%ROWTYPE;
BEGIN
  IF NEW.actor_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'عامل تصمیم پاداش باید همان کاربر واردشده باشد';
  END IF;
  PERFORM identity.bonus_require_manage(v_actor);
  -- قفل سرآیند: تصمیم و تسویهٔ هم‌زمان پشت هم صف می‌کشند.
  SELECT * INTO v_head FROM identity.staff_bonus WHERE id = NEW.bonus_id FOR UPDATE;
  IF NOT FOUND OR NOT identity.withdrawal_in_scope(v_actor, v_head.branch_id) THEN
    RAISE EXCEPTION 'پاداش در دامنهٔ شما یافت نشد';
  END IF;
  IF v_head.origin = 'award' THEN
    RAISE EXCEPTION 'پاداش اعطایی مستقیم تأییدشده است و بررسی ندارد';
  END IF;
  IF v_head.owner_id = v_actor THEN
    RAISE EXCEPTION 'درخواست پاداش خود را نمی‌توانید بررسی کنید';
  END IF;
  PERFORM 1 FROM identity.staff_bonus_decision WHERE bonus_id = NEW.bonus_id;
  IF FOUND THEN
    RAISE EXCEPTION 'این درخواست پاداش پیش‌تر بررسی شده است؛ فهرست را تازه کنید';
  END IF;
  NEW.at := clock_timestamp();
  RETURN NEW;
END $$;


--
-- Name: staff_bonus_guard(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_bonus_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := identity.bonus_actor();
BEGIN
  IF NEW.created_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ثبت‌کنندهٔ پاداش باید همان کاربر واردشده باشد';
  END IF;
  IF NEW.origin = 'request' THEN
    IF NEW.owner_id IS DISTINCT FROM v_actor THEN
      RAISE EXCEPTION 'درخواست پاداش فقط به نام خودِ کاربر واردشده ثبت می‌شود';
    END IF;
  ELSE
    IF NEW.owner_id = v_actor THEN
      RAISE EXCEPTION 'هیچ مدیری به خودش پاداش اعطا نمی‌کند';
    END IF;
    PERFORM identity.bonus_require_manage(v_actor);
    PERFORM 1 FROM identity.app_user u WHERE u.id = NEW.owner_id AND u.is_active
       AND EXISTS (SELECT 1 FROM identity.user_role r WHERE r.user_id = u.id);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ذی‌نفع پاداش باید کارمند فعال با نقش باشد';
    END IF;
    IF NOT identity.withdrawal_in_scope(v_actor, identity.withdrawal_home_branch(NEW.owner_id)) THEN
      RAISE EXCEPTION 'این کارمند در دامنهٔ شعبهٔ شما نیست';
    END IF;
  END IF;
  IF NEW.branch_id IS DISTINCT FROM identity.withdrawal_home_branch(NEW.owner_id) THEN
    RAISE EXCEPTION 'شعبهٔ پاداش از نقش‌های ذی‌نفع گرفته می‌شود، نه از ورودی';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;


--
-- Name: staff_bonus_immutable(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_bonus_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'دفتر پاداش فقط قابل درج است؛ تغییر وضعیت فقط با تصمیم یا تسویهٔ تازه ثبت می‌شود';
END $$;


--
-- Name: staff_bonus_settlement_audit(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_bonus_settlement_audit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_head identity.staff_bonus%ROWTYPE;
BEGIN
  SELECT * INTO v_head FROM identity.staff_bonus WHERE id = NEW.bonus_id;
  PERFORM platform.audit('bonus.settle', 'staff_bonus', NEW.bonus_id::text,
    jsonb_build_object('ownerId', v_head.owner_id, 'amount', v_head.amount::text, 'status', 'settled',
                       'batchId', NEW.batch_id),
    NEW.actor_id, NEW.note,
    jsonb_build_object('ownerId', v_head.owner_id, 'amount', v_head.amount::text, 'status', 'approved'));
  RETURN NULL;
END $$;


--
-- Name: staff_bonus_settlement_guard(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_bonus_settlement_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := identity.bonus_actor(); v_head identity.staff_bonus%ROWTYPE; v_dec text;
BEGIN
  IF NEW.actor_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'عامل تسویهٔ پاداش باید همان کاربر واردشده باشد';
  END IF;
  PERFORM identity.bonus_require_manage(v_actor);
  SELECT * INTO v_head FROM identity.staff_bonus WHERE id = NEW.bonus_id FOR UPDATE;
  IF NOT FOUND OR NOT identity.withdrawal_in_scope(v_actor, v_head.branch_id) THEN
    RAISE EXCEPTION 'پاداش در دامنهٔ شما یافت نشد';
  END IF;
  IF v_head.owner_id = v_actor THEN
    RAISE EXCEPTION 'پاداش خود را نمی‌توانید تسویه کنید';
  END IF;
  SELECT decision INTO v_dec FROM identity.staff_bonus_decision WHERE bonus_id = NEW.bonus_id;
  IF v_head.origin = 'request' AND v_dec IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'فقط پاداش تأییدشده تسویه می‌شود؛ فهرست را تازه کنید';
  END IF;
  PERFORM 1 FROM identity.staff_bonus_settlement WHERE bonus_id = NEW.bonus_id;
  IF FOUND THEN
    RAISE EXCEPTION 'این پاداش پیش‌تر تسویه شده است؛ فهرست را تازه کنید';
  END IF;
  -- دسته از آنِ یک عملیات است: همان مدیر، همان تراکنش. وگرنه درج مستقیم می‌توانست
  -- به دستهٔ مدیر دیگری ردیف بیفزاید و جمع و تعداد بازپخش او را عوض کند.
  PERFORM 1 FROM identity.staff_bonus_settlement s
   WHERE s.batch_id = NEW.batch_id
     AND (s.actor_id <> v_actor OR s.xmin <> (pg_current_xact_id()::text::numeric % 4294967296)::text::xid);
  IF FOUND THEN
    RAISE EXCEPTION 'شناسهٔ دستهٔ تسویه به عملیات دیگری تعلق دارد';
  END IF;
  NEW.at := clock_timestamp();
  RETURN NEW;
END $$;


--
-- Name: staff_withdrawal_guard(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_withdrawal_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := platform.current_actor();
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'ثبت برداشت بدون کاربر عامل مجاز نیست';
  END IF;
  IF NEW.owner_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'برداشت فقط به نام خودِ کاربر واردشده ثبت می‌شود';
  END IF;
  PERFORM 1 FROM identity.app_user WHERE id = v_actor AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'کاربر غیرفعال برداشت ثبت نمی‌کند';
  END IF;
  IF NEW.branch_id IS DISTINCT FROM identity.withdrawal_home_branch(v_actor) THEN
    RAISE EXCEPTION 'شعبهٔ ثبت برداشت از نقش‌های کاربر گرفته می‌شود، نه از ورودی';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;


--
-- Name: staff_withdrawal_immutable(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_withdrawal_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'دفتر برداشت فقط قابل درج است؛ اصلاح فقط با نسخهٔ تازه از مسیر مدیر ثبت می‌شود';
END $$;


--
-- Name: staff_withdrawal_revision_audit(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_withdrawal_revision_audit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_owner uuid; v_prev identity.staff_withdrawal_revision%ROWTYPE;
BEGIN
  SELECT owner_id INTO v_owner FROM identity.staff_withdrawal WHERE id = NEW.withdrawal_id;
  IF NEW.version > 1 THEN
    SELECT * INTO v_prev FROM identity.staff_withdrawal_revision
     WHERE withdrawal_id = NEW.withdrawal_id AND version = NEW.version - 1;
  END IF;
  PERFORM platform.audit(
    CASE WHEN NEW.version = 1 THEN 'withdrawal.create' ELSE 'withdrawal.correct' END,
    'staff_withdrawal', NEW.withdrawal_id::text,
    jsonb_build_object('ownerId', v_owner, 'version', NEW.version,
                       'amount', NEW.amount::text, 'reason', NEW.reason),
    NEW.actor_id, NEW.note,
    CASE WHEN NEW.version = 1 THEN NULL ELSE
      jsonb_build_object('ownerId', v_owner, 'version', v_prev.version,
                         'amount', v_prev.amount::text, 'reason', v_prev.reason) END);
  RETURN NULL;
END $$;


--
-- Name: staff_withdrawal_revision_guard(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_withdrawal_revision_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_actor uuid := platform.current_actor();
  v_head  identity.staff_withdrawal%ROWTYPE;
  v_last  int;
  v_ok    identity.permission_verdict;
BEGIN
  IF v_actor IS NULL OR NEW.actor_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'عامل نسخهٔ برداشت باید همان کاربر واردشده باشد';
  END IF;
  SELECT * INTO v_head FROM identity.staff_withdrawal WHERE id = NEW.withdrawal_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ثبت برداشت یافت نشد';
  END IF;
  SELECT max(version) INTO v_last FROM identity.staff_withdrawal_revision
   WHERE withdrawal_id = NEW.withdrawal_id;

  IF NEW.version = 1 THEN
    IF v_last IS NOT NULL THEN
      RAISE EXCEPTION 'این ثبت برداشت پیش‌تر نسخهٔ نخست دارد';
    END IF;
    IF v_actor <> v_head.owner_id THEN
      RAISE EXCEPTION 'نسخهٔ نخست برداشت را فقط خودِ مالک ثبت می‌کند';
    END IF;
  ELSE
    IF v_last IS DISTINCT FROM NEW.version - 1 THEN
      RAISE EXCEPTION 'نسخهٔ برداشت قدیمی است؛ پیش از اصلاح دوباره بخوانید (آخرین نسخه: %)', coalesce(v_last, 0);
    END IF;
    SELECT verdict INTO v_ok FROM identity.can(v_actor, 'withdrawal.correct');
    IF v_ok IS DISTINCT FROM 'allow' THEN
      RAISE EXCEPTION 'اصلاح برداشت فقط با مجوز «withdrawal.correct» ممکن است';
    END IF;
    IF NOT identity.withdrawal_in_scope(v_actor, v_head.branch_id) THEN
      RAISE EXCEPTION 'این ثبت برداشت در دامنهٔ شعبهٔ شما نیست';
    END IF;
  END IF;
  NEW.at := clock_timestamp();
  RETURN NEW;
END $$;


--
-- Name: staff_withdrawal_revision_lock(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_withdrawal_revision_lock() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM 1 FROM identity.staff_withdrawal WHERE id=NEW.withdrawal_id FOR UPDATE;
  RETURN NEW;
END $$;


--
-- Name: staff_withdrawal_settlement_audit(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_withdrawal_settlement_audit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_amount text;
BEGIN
  SELECT amount::text INTO v_amount FROM identity.staff_withdrawal_revision
    WHERE withdrawal_id=NEW.withdrawal_id AND version=NEW.version;
  PERFORM platform.audit('withdrawal.settle','staff_withdrawal',NEW.withdrawal_id::text,
    jsonb_build_object('version',NEW.version,'amount',v_amount,'batchId',NEW.batch_id,'settled',true),
    NEW.actor_id,NEW.note,jsonb_build_object('version',NEW.version,'amount',v_amount,'settled',false));
  RETURN NULL;
END $$;


--
-- Name: staff_withdrawal_settlement_guard(); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.staff_withdrawal_settlement_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid := platform.current_actor(); v_head identity.staff_withdrawal%ROWTYPE;
  v_last int; v_ok identity.permission_verdict;
BEGIN
  IF v_actor IS NULL OR NEW.actor_id IS DISTINCT FROM v_actor OR NOT EXISTS
    (SELECT 1 FROM identity.app_user WHERE id=v_actor AND is_active) THEN
    RAISE EXCEPTION 'تسویهٔ برداشت به کاربر عامل فعال نیاز دارد';
  END IF;
  SELECT verdict INTO v_ok FROM identity.can(v_actor,'withdrawal.correct');
  IF v_ok IS DISTINCT FROM 'allow' THEN RAISE EXCEPTION 'تسویهٔ برداشت مجوز اصلاح مدیر می‌خواهد'; END IF;
  SELECT * INTO v_head FROM identity.staff_withdrawal WHERE id=NEW.withdrawal_id FOR UPDATE;
  IF NOT FOUND OR NOT identity.withdrawal_in_scope(v_actor,v_head.branch_id) THEN
    RAISE EXCEPTION 'ثبت برداشت در دامنهٔ شما یافت نشد';
  END IF;
  SELECT max(version) INTO v_last FROM identity.staff_withdrawal_revision WHERE withdrawal_id=NEW.withdrawal_id;
  IF NEW.version IS DISTINCT FROM v_last THEN RAISE EXCEPTION 'نسخهٔ برداشت قدیمی است؛ فهرست را تازه کنید'; END IF;
  NEW.at := clock_timestamp();
  RETURN NEW;
END $$;


--
-- Name: unlock_session(text, uuid, text); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.unlock_session(p_token_hash text, p_user uuid, p_secret_hash text) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE s identity.session%ROWTYPE;
BEGIN
  SELECT * INTO s FROM identity.session
   WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF s.user_id <> p_user THEN
    RAISE EXCEPTION 'نشست متعلق به کاربر دیگری است';
  END IF;
  IF s.revoked_at IS NOT NULL OR s.expires_at <= now() THEN RETURN false; END IF;

  IF NOT identity.pin_allowed(s.user_id, s.device_id, p_secret_hash) THEN
    RAISE EXCEPTION
      'PIN روی این دستگاه مجاز نیست: دستگاه تأیید یا ثبت‌نام نشده، راز دستگاه نادرست است، یا امروز ورود کاملی روی آن انجام نشده است.';
  END IF;

  -- نشست باز می‌شود، ولی **ارتقایافته نیست**: pin_unlocked روشن می‌ماند
  -- تا identity.can عملیات حساس را ببندد.
  UPDATE identity.session
     SET locked_at = NULL, last_seen_at = now(), pin_unlocked = true
   WHERE id = s.id;

  PERFORM platform.audit('session.unlock', 'identity_session', s.id::text,
    jsonb_build_object('device', s.device_id, 'pin_unlocked', true), p_user);
  RETURN true;
END $$;


--
-- Name: withdrawal_home_branch(uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.withdrawal_home_branch(p_user uuid) RETURNS uuid
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE
           WHEN count(*) = 0 OR bool_or(branch_id IS NULL) THEN NULL
           WHEN count(DISTINCT branch_id) = 1 THEN (array_agg(branch_id))[1]
           ELSE NULL
         END
    FROM identity.user_role WHERE user_id = p_user
$$;


--
-- Name: FUNCTION withdrawal_home_branch(p_user uuid); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.withdrawal_home_branch(p_user uuid) IS 'شعبهٔ ثبت برداشت: تنها شعبهٔ نقش‌های کاربر، وگرنه NULL (سراسری).';


--
-- Name: withdrawal_in_scope(uuid, uuid); Type: FUNCTION; Schema: identity; Owner: -
--

CREATE FUNCTION identity.withdrawal_in_scope(p_actor uuid, p_branch uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT EXISTS (SELECT 1 FROM identity.user_role
                  WHERE user_id = p_actor AND (branch_id IS NULL OR branch_id = p_branch))
$$;


--
-- Name: FUNCTION withdrawal_in_scope(p_actor uuid, p_branch uuid); Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON FUNCTION identity.withdrawal_in_scope(p_actor uuid, p_branch uuid) IS 'آیا این ثبت در دامنهٔ شعبهٔ عامل است؟ ثبت سراسری (NULL) فقط برای نقش همهٔ شعب.';


--
-- Name: apply_movement(uuid, uuid, platform.qty, text, text, uuid, uuid, platform.money, boolean, timestamp with time zone, text, platform.money); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.apply_movement(p_variation uuid, p_warehouse uuid, p_qty platform.qty, p_kind text, p_ref_type text DEFAULT NULL::text, p_ref_id uuid DEFAULT NULL::uuid, p_user uuid DEFAULT NULL::uuid, p_unit_cost platform.money DEFAULT NULL::numeric, p_allow_negative boolean DEFAULT false, p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_note text DEFAULT NULL::text, p_value_delta platform.money DEFAULT NULL::numeric) RETURNS inventory.movement_result
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory', 'platform', 'catalog', 'identity', 'ledger'
    AS $$
DECLARE
  v_on_hand  platform.qty;
  v_value    platform.money;
  v_cost     platform.money;
  v_delta    platform.money;
  v_residual platform.money := 0;
  v_new_qty  platform.qty;
  v_id       uuid;
  v_at       timestamptz;
  v_fifo     boolean;
  v_need     platform.qty;
  v_take     platform.qty;
  v_taken    platform.money := 0;
  v_avg      platform.money;
  v_layer    inventory.cost_layer%ROWTYPE;
BEGIN
  IF p_qty = 0 THEN
    RAISE EXCEPTION 'حرکت با تعداد صفر مجاز نیست';
  END IF;

  v_at := coalesce(p_occurred_at, now());

  -- روش **داده** است نه شرط در کد، و یک بار خوانده می‌شود تا در میانه
  -- یک عملیات عوض نشود.

  INSERT INTO inventory.stock_balance (variation_id, warehouse_id)
  VALUES (p_variation, p_warehouse)
  ON CONFLICT (variation_id, warehouse_id) DO NOTHING;

  SELECT on_hand, total_value INTO v_on_hand, v_value
    FROM inventory.stock_balance
   WHERE variation_id = p_variation AND warehouse_id = p_warehouse
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'سطر موجودی تنوع % در انبار % در دسترس نیست (تعارض همزمانی). عملیات را دوباره اجرا کنید.',
      p_variation, p_warehouse;
  END IF;

  -- پس از قفل موجودی خوانده می‌شود تا تغییر هم‌زمان روش، نرخ کهنه را اعمال نکند.
  v_fifo := platform.setting_text('costing.method', 'last_purchase') = 'fifo';

  v_new_qty := v_on_hand + p_qty;

  IF p_qty > 0 THEN
    IF p_unit_cost IS NULL THEN
      RAISE EXCEPTION 'بهای واحد برای ورود کالا اجباری است (تنوع %)', p_variation;
    END IF;
    v_cost  := p_unit_cost;
    v_delta := coalesce(p_value_delta, p_qty * v_cost);

  ELSE
    IF NOT p_allow_negative AND v_new_qty < 0 THEN
      RAISE EXCEPTION
        'موجودی کافی نیست: تنوع %، انبار %، موجود %، درخواست %',
        p_variation, p_warehouse, v_on_hand, abs(p_qty);
    END IF;

    IF v_fifo AND p_unit_cost IS NULL AND p_value_delta IS NULL THEN
      -- ── مصرف لایه‌ها، از قدیمی‌ترین ─────────────────────────────
      --
      -- **کاشت تنبل:** اگر روش وسط عمر کالا به FIFO عوض شده باشد،
      -- موجودی هست ولی لایه نیست. به‌جای یک مهاجرت داده که فقط یک بار
      -- کار می‌کند، همان‌جا یک لایه به نرخ میانگین جاری ساخته می‌شود.
      -- هم مسیر «تازه سوییچ کرد» را می‌گیرد، هم اگر روزی لایه‌ها از
      -- موجودی عقب بیفتند خودش را ترمیم می‌کند.
      IF v_on_hand > 0 AND NOT EXISTS (
           SELECT 1 FROM inventory.cost_layer
            WHERE variation_id = p_variation AND warehouse_id = p_warehouse
              AND qty_left > 0) THEN
        INSERT INTO inventory.cost_layer
          (variation_id, warehouse_id, unit_cost, qty_in, qty_left, occurred_at)
        VALUES
          (p_variation, p_warehouse,
           round(v_value / v_on_hand), v_on_hand, v_on_hand,
           v_at - interval '1 microsecond');
      END IF;

      v_need := -p_qty;

      FOR v_layer IN
        SELECT * FROM inventory.cost_layer
         WHERE variation_id = p_variation AND warehouse_id = p_warehouse
           AND qty_left > 0
         ORDER BY occurred_at, id
         FOR UPDATE
      LOOP
        EXIT WHEN v_need <= 0;
        v_take  := least(v_layer.qty_left, v_need);
        v_taken := v_taken + round(v_take * v_layer.unit_cost);
        UPDATE inventory.cost_layer
           SET qty_left = qty_left - v_take
         WHERE id = v_layer.id;
        v_need := v_need - v_take;
      END LOOP;

      -- کسری لایه فقط وقتی ممکن است که موجودی منفی مجاز باشد. آن‌وقت
      -- نرخ میانگین جاری برداشته می‌شود — همان کاری که پیش از FIFO
      -- می‌شد.
      IF v_need > 0 THEN
        v_avg   := CASE WHEN v_on_hand > 0 THEN round(v_value / v_on_hand) ELSE 0 END;
        v_taken := v_taken + round(v_need * v_avg);
      END IF;

      v_delta := -v_taken;
      v_cost  := round(v_taken / (-p_qty));

    ELSE
      IF p_unit_cost IS NOT NULL THEN
        v_cost := p_unit_cost;
      ELSIF v_on_hand > 0 THEN
        v_cost := round(v_value / v_on_hand);
      ELSE
        v_cost := 0;
      END IF;

      v_delta := coalesce(p_value_delta, p_qty * v_cost);
      -- لایه‌ها تاریخچه موجودی فیزیکی‌اند؛ در روش میانگین یا خروج با بهای صریح هم مصرف می‌شوند.
      v_need := -p_qty;
      FOR v_layer IN SELECT * FROM inventory.cost_layer
        WHERE variation_id=p_variation AND warehouse_id=p_warehouse AND qty_left>0
        ORDER BY occurred_at,id FOR UPDATE
      LOOP
        EXIT WHEN v_need<=0;
        v_take := least(v_layer.qty_left,v_need);
        UPDATE inventory.cost_layer SET qty_left=qty_left-v_take WHERE id=v_layer.id;
        v_need := v_need-v_take;
      END LOOP;
    END IF;

    -- خالی‌شدن انبار باید ارزش را دقیقاً صفر کند، وگرنه باقی‌ماندهٔ
    -- گرد کردن روی سطری می‌نشیند که تعدادش صفر است — و آن ارزشِ بی‌کالا
    -- در `balance_check` دیده می‌شود.
    IF v_new_qty = 0 AND p_value_delta IS NULL THEN
      v_residual := (-v_value) - v_delta;
      v_delta    := -v_value;
    END IF;
  END IF;

  UPDATE inventory.stock_balance
     SET on_hand     = v_new_qty,
         total_value = v_value + v_delta,
         row_version = row_version + 1,
         updated_at  = now()
   WHERE variation_id = p_variation AND warehouse_id = p_warehouse;

  INSERT INTO inventory.stock_movement
    (variation_id, warehouse_id, qty, unit_cost, value_delta,
     kind, ref_type, ref_id, user_id, occurred_at, note)
  VALUES
    (p_variation, p_warehouse, p_qty, v_cost, v_delta,
     p_kind, p_ref_type, p_ref_id, p_user, v_at, p_note)
  RETURNING id INTO v_id;

  -- هر ورود یک لایه می‌سازد — حتی وقتی روش FIFO نیست. دلیلش این است
  -- که اگر فردا مالک روش را عوض کند، تاریخچه‌اش از همان روز موجود
  -- باشد و لازم نباشد کل موجودی به یک نرخ میانگین تخت شود.
  IF p_qty > 0 THEN
    INSERT INTO inventory.cost_layer
      (variation_id, warehouse_id, unit_cost, qty_in, qty_left, occurred_at, movement_id)
    VALUES
      (p_variation, p_warehouse, v_cost, p_qty, p_qty, v_at, v_id);
  END IF;

  -- ── Push لحظه‌ای به سایت (ADR-007) ─────────────────────────────
  --
  -- ⚠️ **داخل همان تراکنش** — الگوی Transactional Outbox. اگر فروش
  --    Rollback شود، پیام هم نمی‌رود؛ و اگر Commit شود، پیام قطعاً در
  --    صف است. یک `fetch` داخل تراکنش هیچ‌کدام را نمی‌داد و بودجهٔ
  --    ۱۰۰ms صندوق را هم می‌شکست (بند «چرا نه HTTP همگام» ADR-007).
  --
  -- ⚠️ نسخه از دنبالهٔ `platform.web_push_version` می‌آید، نه از شناسهٔ
  --    حرکت (که `uuid` است، نه شمارنده — تصحیح ADR-007 بند ۴). افزونه
  --    پیام با نسخهٔ مساوی یا قدیمی‌تر را دور می‌اندازد، پس دو پیام
  --    خارج از ترتیب عدد کهنه را نمی‌نشانند.
  --
  -- ⚠️ `push_web_stock` خودش خاموش‌بودن و «انبارِ سایت نیست» را
  --    می‌سنجد و بی‌صدا برمی‌گردد. اینجا شرط نوشتن یعنی دو تعریف.
  PERFORM inventory.push_web_stock(p_variation, p_warehouse);

  RETURN (v_id, v_cost, v_delta, v_residual)::inventory.movement_result;
END $$;


--
-- Name: FUNCTION apply_movement(p_variation uuid, p_warehouse uuid, p_qty platform.qty, p_kind text, p_ref_type text, p_ref_id uuid, p_user uuid, p_unit_cost platform.money, p_allow_negative boolean, p_occurred_at timestamp with time zone, p_note text, p_value_delta platform.money); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.apply_movement(p_variation uuid, p_warehouse uuid, p_qty platform.qty, p_kind text, p_ref_type text, p_ref_id uuid, p_user uuid, p_unit_cost platform.money, p_allow_negative boolean, p_occurred_at timestamp with time zone, p_note text, p_value_delta platform.money) IS 'تنها دروازه تغییر موجودی. SECURITY DEFINER با search_path پین‌شده، تا حق نوشتن مستقیم روی stock_balance و stock_movement از نقش برنامه گرفتنی باشد (ops/db-roles.sh).';


--
-- Name: bump_rev_on_variation_status(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.bump_rev_on_variation_status() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory', 'platform', 'catalog'
    AS $$
DECLARE
  v_wh uuid;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    FOR v_wh IN
      UPDATE inventory.stock_balance
         SET row_version = row_version + 1, updated_at = now()
       WHERE variation_id = NEW.id
      RETURNING warehouse_id
    LOOP
      PERFORM inventory.push_web_stock(NEW.id, v_wh);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;


--
-- Name: bump_stock_row_version(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.bump_stock_row_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.on_hand IS DISTINCT FROM OLD.on_hand OR NEW.reserved IS DISTINCT FROM OLD.reserved THEN
    NEW.row_version := OLD.row_version + 1;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: FUNCTION bump_stock_row_version(); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.bump_stock_row_version() IS 'واترمارک سایت: هر تغییر on_hand/reserved دقیقاً یک واحد row_version را جلو می‌برد (مهاجرت ۰۹۷).';


--
-- Name: guard_fifo_transition(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.guard_fifo_transition() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory', 'platform'
    AS $$
BEGIN
  IF NEW.key='costing.method' AND NEW.value='"fifo"'::jsonb AND NEW.value IS DISTINCT FROM OLD.value THEN
    PERFORM 1 FROM inventory.stock_balance ORDER BY variation_id,warehouse_id FOR UPDATE;
    IF EXISTS(SELECT 1 FROM inventory.stock_balance s WHERE s.on_hand>0 AND (
      (SELECT coalesce(sum(c.qty_left),0) FROM inventory.cost_layer c
        WHERE c.variation_id=s.variation_id AND c.warehouse_id=s.warehouse_id)<>s.on_hand OR
      (SELECT coalesce(sum(round(c.qty_left*c.unit_cost)),0) FROM inventory.cost_layer c
        WHERE c.variation_id=s.variation_id AND c.warehouse_id=s.warehouse_id)<>s.total_value)) THEN
      RAISE EXCEPTION 'تغییر به FIFO نیازمند تطبیق ارزش لایه‌ها با موجودی است؛ ابتدا تجدید ارزیابی مستند انجام دهید';
    END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_reserved_stock(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.guard_reserved_stock() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.reserved > 0 AND NEW.on_hand < OLD.on_hand AND NEW.on_hand < NEW.reserved THEN
    RAISE EXCEPTION 'موجودی قابل‌فروش کافی نیست؛ بخشی از کالا برای سفارش سایت رزرو شده است';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: lock_stock(uuid, uuid); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.lock_stock(p_variation uuid, p_warehouse uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory'
    AS $$
BEGIN
  INSERT INTO inventory.stock_balance(variation_id,warehouse_id)
    VALUES(p_variation,p_warehouse) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM inventory.stock_balance WHERE variation_id=p_variation
    AND warehouse_id=p_warehouse FOR UPDATE;
END $$;


--
-- Name: low_stock(numeric); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.low_stock(p_threshold numeric) RETURNS TABLE(warehouse_id uuid, branch_id uuid, variation_id uuid, on_hand platform.qty, reserved platform.qty, available platform.qty)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'platform', 'inventory', 'catalog'
    AS $$
  SELECT w.id, w.branch_id, b.variation_id, b.on_hand, b.reserved,
         greatest(b.on_hand - b.reserved, 0)::platform.qty
    FROM inventory.stock_balance b
    JOIN inventory.warehouse w ON w.id = b.warehouse_id
    JOIN catalog.variation v ON v.id = b.variation_id
    JOIN catalog.product p ON p.id = v.product_id
   WHERE p_threshold IS NOT NULL
     AND w.is_active AND w.kind IN ('store', 'stock', 'outlet')
     AND v.status = 'active' AND p.status = 'active'
     AND greatest(b.on_hand - b.reserved, 0) <= p_threshold
$$;


--
-- Name: FUNCTION low_stock(p_threshold numeric); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.low_stock(p_threshold numeric) IS 'سطرهای (تنوع، انبار) کمبود موجودی: انبار فعال فروش، کالا و تنوع فعال، ردیابی‌شده، قابل‌فروش ≤ آستانه. آستانهٔ NULL هیچ سطری نمی‌دهد.';


--
-- Name: movement_immutable(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.movement_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'حرکت انبار قابل تغییر یا حذف نیست. اصلاح فقط با حرکت معکوس.';
END $$;


--
-- Name: movement_ref_guard(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.movement_ref_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.kind <> 'opening'
     AND (NEW.ref_type IS NULL OR NEW.ref_id IS NULL) THEN
    RAISE EXCEPTION
      'حرکت انبار از نوع «%» باید سند مرجع داشته باشد (نوع و شناسه). کالایی که بی برگه از انبار برود، بعداً قابل ردیابی نیست.',
      NEW.kind;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: post_stock_count(uuid, uuid); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.post_stock_count(p_count uuid, p_user uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory', 'platform', 'catalog', 'identity', 'ledger', 'purchasing'
    AS $$
DECLARE
  c            inventory.stock_count%ROWTYPE;
  v_line       record;
  v_fy         smallint;
  v_system     platform.qty;
  v_value      platform.money;
  v_diff       platform.qty;
  v_cost       platform.money;
  v_res        inventory.movement_result;
  v_total      platform.money := 0;   -- جمع تغییر ارزش (منفی = کسری)
  v_lines      int := 0;
  v_adjusted   int := 0;
  v_entry      uuid;
BEGIN
  SELECT * INTO c FROM inventory.stock_count WHERE id = p_count FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'برگه انبارگردانی یافت نشد'; END IF;
  IF c.status <> 'draft' THEN
    RAISE EXCEPTION 'برگه انبارگردانی % قبلاً ثبت شده است', coalesce(c.number, '(بی‌شماره)');
  END IF;

  SELECT count(*) INTO v_lines FROM inventory.stock_count_line WHERE count_id = p_count;
  IF v_lines = 0 THEN
    RAISE EXCEPTION 'برگه انبارگردانی بدون سطر قابل ثبت نیست';
  END IF;

  -- شماره در همین لحظه، روی سطر قفل‌شده.
  IF c.number IS NULL THEN
    SELECT id INTO v_fy FROM ledger.fiscal_year
     WHERE platform.business_date(c.started_at) BETWEEN starts_on AND ends_on;
    IF v_fy IS NULL THEN
      RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(c.started_at);
    END IF;
    c.number := platform.next_document_no(c.branch_id, 'stock_count', v_fy);
    UPDATE inventory.stock_count SET number = c.number WHERE id = p_count;
  END IF;

  FOR v_line IN
    SELECT id, variation_id, counted_qty
      FROM inventory.stock_count_line WHERE count_id = p_count ORDER BY id
  LOOP
    -- موجودی سیستم **همین حالا** خوانده می‌شود، نه هنگام ورود سطر.
    -- قفل تا پایان تراکنش نگه داشته می‌شود، پس فروشی که هم‌زمان
    -- تلاش کند نمی‌تواند میان خواندن و تعدیل جا بیفتد.
    SELECT on_hand, total_value INTO v_system, v_value
      FROM inventory.stock_balance
     WHERE variation_id = v_line.variation_id AND warehouse_id = c.warehouse_id
       FOR UPDATE;

    IF NOT FOUND THEN
      v_system := 0;
      v_value  := 0;
    END IF;

    v_diff := v_line.counted_qty - v_system;

    IF v_diff = 0 THEN
      UPDATE inventory.stock_count_line
         SET system_qty = v_system, diff_qty = 0, unit_cost = NULL, value_delta = 0
       WHERE id = v_line.id;
      CONTINUE;
    END IF;

    -- بهای واحد برای **اضافه** اجباری است (apply_movement بدون آن
    -- خطا می‌دهد) و باید نرخ همان کالا باشد، نه یک عدد دلخواه:
    -- کالایی که در شمارش پیدا می‌شود همان کالاست، نه خریدی تازه.
    --
    --   موجودی دارد  → میانگین جاری
    --   موجودی ندارد → نرخ آخرین ورودِ همان کالا در همان انبار
    --
    -- اگر هیچ‌کدام نبود، صفر می‌ماند و در سطر دیده می‌شود؛ حدس‌زدن یک
    -- نرخ، ارزش موجودی را با عددی می‌سازد که پشتش هیچ سندی نیست.
    IF v_diff > 0 THEN
      IF v_system > 0 THEN
        v_cost := round(v_value / v_system);
      ELSE
        SELECT unit_cost INTO v_cost
          FROM inventory.stock_movement
         WHERE variation_id = v_line.variation_id
           AND warehouse_id = c.warehouse_id
           AND qty > 0
         ORDER BY occurred_at DESC, id DESC
         LIMIT 1;
        v_cost := coalesce(v_cost, 0);
      END IF;
    ELSE
      -- کسری: نرخ را خودِ apply_movement تعیین می‌کند (میانگین یا
      -- FIFO، بسته به روش). دوباره‌نویسی‌اش اینجا یعنی دو تعریف.
      v_cost := NULL;
    END IF;

    v_res := inventory.apply_movement(
      v_line.variation_id, c.warehouse_id, v_diff,
      'count_adjust', 'stock_count', p_count, p_user,
      v_cost, false, now(),
      'انبارگردانی ' || c.number);

    v_total    := v_total + v_res.value_delta;
    v_adjusted := v_adjusted + 1;

    UPDATE inventory.stock_count_line
       SET system_qty  = v_system,
           diff_qty    = v_diff,
           unit_cost   = v_res.unit_cost,
           value_delta = v_res.value_delta
     WHERE id = v_line.id;
  END LOOP;

  UPDATE inventory.stock_count
     SET status = 'posted', posted_at = now()
   WHERE id = p_count;

  -- سند فقط وقتی ساخته می‌شود که ارزش کل عوض شده باشد. کسری و
  -- اضافه‌ای که هم را خنثی کنند، سند نمی‌خواهند — ولی حرکتشان در
  -- stock_movement هست و از آنجا پیگیری می‌شود.
  IF v_total <> 0 THEN
    v_entry := ledger.post_entry(
      'stock_shortage', c.branch_id, platform.business_date(),
      'انبارگردانی ' || c.number,
      jsonb_build_array(
        jsonb_build_object('leg', 'expense',   'amount', -v_total),
        jsonb_build_object('leg', 'inventory', 'amount', -v_total)),
      'stock_count', p_count, p_user);
  END IF;

  PERFORM platform.audit('stock.count', 'stock_count', p_count::text,
    jsonb_build_object('number', c.number, 'warehouse', c.warehouse_id,
                       'lines', v_lines, 'adjusted', v_adjusted,
                       'value_delta', v_total, 'entry', v_entry),
    p_user);

  RETURN v_entry;
END $$;


--
-- Name: FUNCTION post_stock_count(p_count uuid, p_user uuid); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.post_stock_count(p_count uuid, p_user uuid) IS 'ثبت برگه انبارگردانی: شماره‌گذاری، خواندن موجودی سیستم در لحظه ثبت، و تعدیل. SECURITY DEFINER با search_path پین‌شده — مهاجرت ۰۵۸.';


--
-- Name: post_transfer(uuid, uuid); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.post_transfer(p_transfer uuid, p_user uuid DEFAULT NULL::uuid) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  t        inventory.transfer%ROWTYPE;
  l        RECORD;
  v_out    inventory.movement_result;
  v_year   smallint;
  v_count  int := 0;
BEGIN
  SELECT * INTO t FROM inventory.transfer WHERE id = p_transfer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'برگه انتقال یافت نشد';
  END IF;
  IF t.status = 'posted' THEN
    RAISE EXCEPTION 'این برگه قبلاً ثبت شده است (شماره %)', t.number;
  END IF;
  IF t.status <> 'draft' THEN
    RAISE EXCEPTION 'برگه در وضعیت «%» ثبت نمی‌شود', t.status;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM inventory.transfer_line WHERE transfer_id = p_transfer) THEN
    RAISE EXCEPTION 'برگه انتقال بدون قلم ثبت نمی‌شود';
  END IF;

  PERFORM platform.set_actor(coalesce(p_user, platform.current_actor()));

  FOR l IN
    SELECT * FROM inventory.transfer_line WHERE transfer_id = p_transfer ORDER BY id
  LOOP
    -- خروج از مبدأ: بها را خودِ `apply_movement` تعیین می‌کند — لایه
    -- FIFO یا میانگین جاری همان انبار. موجودی منفی مجاز نیست، پس
    -- انتقال کالایی که نیست، همین‌جا رد می‌شود.
    v_out := inventory.apply_movement(
      l.variation_id, t.from_warehouse_id, -l.qty, 'transfer_out',
      'transfer', p_transfer, p_user);

    -- ورود به مقصد با **همان ارزشی** که از مبدأ خارج شد.
    --
    -- `value_delta` صریح داده می‌شود، نه `qty × unit_cost`: وقتی
    -- انبار مبدأ خالی می‌شود، `apply_movement` باقی‌ماندهٔ گرد کردن را
    -- هم صفر می‌کند و آن‌وقت این دو عدد یکی نیستند. اگر ضرب دوباره
    -- حساب می‌شد، همان چند ریال از جمع ارزش موجودی گم می‌شد.
    PERFORM inventory.apply_movement(
      l.variation_id, t.to_warehouse_id, l.qty, 'transfer_in',
      'transfer', p_transfer, p_user,
      p_unit_cost   => v_out.unit_cost,
      p_value_delta => -v_out.value_delta);

    UPDATE inventory.transfer_line
       SET unit_cost = v_out.unit_cost, value_delta = -v_out.value_delta
     WHERE id = l.id;

    v_count := v_count + 1;
  END LOOP;

  SELECT id INTO v_year FROM ledger.fiscal_year
   WHERE platform.business_date(t.occurred_at) BETWEEN starts_on AND ends_on;
  IF v_year IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(t.occurred_at);
  END IF;

  UPDATE inventory.transfer
     SET status    = 'posted',
         number    = platform.next_document_no(t.branch_id, 'transfer', v_year),
         posted_at = now(),
         posted_by = p_user
   WHERE id = p_transfer;

  PERFORM platform.audit('stock.transfer', 'transfer', p_transfer::text,
    jsonb_build_object(
      'from', t.from_warehouse_id, 'to', t.to_warehouse_id,
      'lines', v_count),
    p_user, t.note);

  RETURN v_count;
END $$;


--
-- Name: FUNCTION post_transfer(p_transfer uuid, p_user uuid); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.post_transfer(p_transfer uuid, p_user uuid) IS 'انتقال را در یک تراکنش ثبت می‌کند: خروج از مبدأ، ورود به مقصد با همان ارزش، شماره‌گذاری. هیچ سند حسابداری نمی‌زند.';


--
-- Name: push_web_stock(uuid, uuid); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.push_web_stock(p_variation uuid, p_warehouse uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory', 'platform', 'catalog'
    AS $$
DECLARE
  v_sku text;
  v_rev bigint;
  v_qty platform.qty;
  v_active boolean;
BEGIN
  IF NOT platform.setting_bool('web.push_enabled', false) THEN RETURN; END IF;
  IF p_warehouse IS DISTINCT FROM platform.web_warehouse_id() THEN RETURN; END IF;

  SELECT sku, status = 'active' INTO v_sku, v_active FROM catalog.variation WHERE id = p_variation;
  -- عدد و واترمارک از **یک** خواندن، تا عکسِ ناسازگار ساخته نشود. تنوع غیرفعال صفر است،
  -- همان قاعدهٔ خوراک؛ پس «یک واترمارک، یک محتوا» در Push و Pull یکی است.
  SELECT CASE WHEN v_active THEN greatest(0, coalesce(b.on_hand, 0) - coalesce(b.reserved, 0)) ELSE 0 END,
         b.row_version
    INTO v_qty, v_rev
    FROM inventory.stock_balance b
   WHERE b.variation_id = p_variation AND b.warehouse_id = p_warehouse;

  PERFORM platform.enqueue_web_push(
    'web.stock_push',
    jsonb_build_object(
      'variationId', p_variation::text,
      'sku',         v_sku,
      'onHand',      trim_scale(coalesce(v_qty, 0)),
      'warehouseId', p_warehouse::text,
      'active',      coalesce(v_active, false),
      'stockRev',    coalesce(v_rev, 0)::text,
      'at',          to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    ));
END $$;


--
-- Name: report_movements(uuid, date, date, uuid); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.report_movements(p_variation uuid, p_from date, p_to date, p_warehouse uuid DEFAULT NULL::uuid) RETURNS TABLE(occurred_at timestamp with time zone, warehouse_name text, kind text, qty platform.qty, unit_cost platform.money, value_delta platform.money, running_qty platform.qty, ref_type text, ref_id uuid, note text)
    LANGUAGE sql STABLE
    AS $$
  WITH opening AS (
    -- مانده **پیش از** شروع بازه. بدون آن، کاردکس از صفر شروع
    -- می‌شد و انباردار فکر می‌کرد کالا اول ماه نبوده.
    SELECT coalesce(sum(m.qty), 0) AS qty
      FROM inventory.stock_movement m
     WHERE m.variation_id = p_variation
       AND (p_warehouse IS NULL OR m.warehouse_id = p_warehouse)
       AND m.occurred_at < platform.business_day_start(p_from)
  )
  SELECT m.occurred_at, w.name, m.kind, m.qty, m.unit_cost, m.value_delta,
         (SELECT qty FROM opening)
           + sum(m.qty) OVER (ORDER BY m.occurred_at, m.id
                              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW),
         m.ref_type, m.ref_id, m.note
    FROM inventory.stock_movement m
    JOIN inventory.warehouse w ON w.id = m.warehouse_id
   WHERE m.variation_id = p_variation
     AND (p_warehouse IS NULL OR m.warehouse_id = p_warehouse)
     AND m.occurred_at >= platform.business_day_start(p_from)
     AND m.occurred_at <  platform.business_day_start(p_to + 1)
   ORDER BY m.occurred_at, m.id;
$$;


--
-- Name: FUNCTION report_movements(p_variation uuid, p_from date, p_to date, p_warehouse uuid); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.report_movements(p_variation uuid, p_from date, p_to date, p_warehouse uuid) IS 'کاردکس یک تنوع در یک بازه، با مانده اول دوره و مانده تجمعی — هر دو در SQL.';


--
-- Name: report_valuation(uuid); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.report_valuation(p_warehouse uuid DEFAULT NULL::uuid) RETURNS TABLE(warehouse_id uuid, warehouse_name text, variation_id uuid, sku text, product_name text, color text, size text, on_hand platform.qty, total_value platform.money, unit_cost platform.money)
    LANGUAGE sql STABLE
    AS $$
  SELECT w.id, w.name, v.id, v.sku, p.name_internal, v.color, v.size,
         b.on_hand, b.total_value,
         -- بهای واحد **مشتق** است، نه ذخیره‌شده. تقسیم بر صفر یعنی
         -- موجودی صفر با ارزش صفر — آن‌وقت بهای واحد بی‌معناست.
         CASE WHEN b.on_hand > 0 THEN round(b.total_value / b.on_hand) ELSE NULL END
    FROM inventory.stock_balance b
    JOIN inventory.warehouse w ON w.id = b.warehouse_id
    JOIN catalog.variation   v ON v.id = b.variation_id
    JOIN catalog.product     p ON p.id = v.product_id
   WHERE (p_warehouse IS NULL OR b.warehouse_id = p_warehouse)
     AND (b.on_hand <> 0 OR b.total_value <> 0)
   ORDER BY w.name, p.name_internal, v.color, v.size;
$$;


--
-- Name: FUNCTION report_valuation(p_warehouse uuid); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.report_valuation(p_warehouse uuid) IS 'موجودی و ارزش دفتری هر تنوع در هر انبار، از stock_balance. بهای واحد مشتق است و برای موجودی صفر NULL می‌ماند.';


--
-- Name: revalue_to_cost(uuid, uuid, platform.money, uuid, text, uuid, timestamp with time zone, text); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.revalue_to_cost(p_variation uuid, p_warehouse uuid, p_unit_cost platform.money, p_user uuid DEFAULT NULL::uuid, p_ref_type text DEFAULT NULL::text, p_ref_id uuid DEFAULT NULL::uuid, p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_note text DEFAULT NULL::text) RETURNS platform.money
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory', 'platform', 'catalog', 'identity', 'ledger', 'purchasing'
    AS $$
DECLARE
  v_on_hand platform.qty;
  v_value   platform.money;
  v_target  platform.money;
  v_delta   platform.money;
BEGIN
  IF p_unit_cost IS NULL OR p_unit_cost < 0 THEN
    RAISE EXCEPTION 'نرخ تجدید ارزیابی نمی‌تواند منفی یا تهی باشد (تنوع %)', p_variation;
  END IF;

  SELECT on_hand, total_value INTO v_on_hand, v_value
    FROM inventory.stock_balance
   WHERE variation_id = p_variation AND warehouse_id = p_warehouse
     FOR UPDATE;

  -- موجودی منفی ارزیابی نمی‌شود: ارزشش یک بدهی است، نه یک دارایی، و
  -- ضرب‌کردنش در نرخ تازه فقط عدد بی‌معنا می‌سازد.
  IF NOT FOUND OR v_on_hand <= 0 THEN
    RETURN 0;
  END IF;

  v_target := round(v_on_hand * p_unit_cost);
  v_delta  := v_target - v_value;
  IF v_delta = 0 THEN
    RETURN 0;
  END IF;

  UPDATE inventory.stock_balance
     SET total_value = v_target,
         row_version = row_version + 1,
         updated_at  = now()
   WHERE variation_id = p_variation AND warehouse_id = p_warehouse;

  INSERT INTO inventory.stock_movement
    (variation_id, warehouse_id, qty, unit_cost, value_delta,
     kind, ref_type, ref_id, user_id, occurred_at, note)
  VALUES
    (p_variation, p_warehouse, 0, p_unit_cost, v_delta,
     'revaluation', p_ref_type, p_ref_id, p_user, coalesce(p_occurred_at, now()),
     coalesce(p_note, 'تجدید ارزیابی به نرخ آخرین خرید'));

  RETURN v_delta;
END $$;


--
-- Name: FUNCTION revalue_to_cost(p_variation uuid, p_warehouse uuid, p_unit_cost platform.money, p_user uuid, p_ref_type text, p_ref_id uuid, p_occurred_at timestamp with time zone, p_note text); Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON FUNCTION inventory.revalue_to_cost(p_variation uuid, p_warehouse uuid, p_unit_cost platform.money, p_user uuid, p_ref_type text, p_ref_id uuid, p_occurred_at timestamp with time zone, p_note text) IS 'تجدید ارزیابی موجودی به نرخ داده‌شده (تنها حرکت با تعداد صفر). SECURITY DEFINER با search_path پین‌شده — مهاجرت ۰۵۸، تا با REVOKE نقش برنامه نشکند.';


--
-- Name: transfer_header_guard(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.transfer_header_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'posted' THEN
      RAISE EXCEPTION 'برگه انتقال ثبت‌شده حذف نمی‌شود.';
    END IF;
    RETURN OLD;
  END IF;

  -- از `posted` هیچ راهی بیرون نیست — نه به `draft`، نه به
  -- `cancelled`. کالا جابه‌جا شده و حرکتش تغییرناپذیر است.
  IF OLD.status = 'posted' AND NEW.status <> 'posted' THEN
    RAISE EXCEPTION
      'برگه ثبت‌شده باطل نمی‌شود. برای برگرداندن کالا، یک انتقال معکوس ثبت کنید.';
  END IF;

  -- انبار مبدأ و مقصد پس از ثبت عوض نمی‌شوند: حرکت‌ها روی همان دو
  -- انبار نشسته‌اند و عوض‌کردن سرصفحه، برگه را از حرکتش جدا می‌کند.
  IF OLD.status = 'posted'
     AND (NEW.from_warehouse_id <> OLD.from_warehouse_id
          OR NEW.to_warehouse_id <> OLD.to_warehouse_id
          OR NEW.number IS DISTINCT FROM OLD.number) THEN
    RAISE EXCEPTION 'انبار و شماره برگه ثبت‌شده تغییر نمی‌کنند.';
  END IF;

  RETURN NEW;
END $$;


--
-- Name: transfer_immutable(); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.transfer_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_status text;
BEGIN
  SELECT status INTO v_status FROM inventory.transfer
   WHERE id = coalesce(NEW.transfer_id, OLD.transfer_id);
  -- برگه در همین دستور حذف شده (CASCADE) — سطر هم می‌رود.
  IF v_status IS NULL THEN RETURN coalesce(NEW, OLD); END IF;
  IF v_status = 'posted' THEN
    RAISE EXCEPTION
      'برگه انتقال ثبت‌شده تغییر نمی‌کند. برای اصلاح، یک انتقال معکوس ثبت کنید.';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;


--
-- Name: web_order_reserve(uuid, text, uuid, uuid, jsonb, text, boolean); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.web_order_reserve(p_actor uuid, p_external text, p_branch uuid, p_warehouse uuid, p_lines jsonb, p_action text, p_delivered boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'inventory', 'platform', 'identity', 'catalog'
    AS $_$
DECLARE
  v_order inventory.web_order_reservation%ROWTYPE;
  v_lines jsonb;
  v_line record;
  v_available numeric;
  v_status text;
  v_existing boolean;
BEGIN
  IF p_action NOT IN ('reserve','release','consume','lock') OR p_action IS NULL
      OR p_external IS NULL OR length(btrim(p_external)) NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'درخواست رزرو سفارش معتبر نیست';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM inventory.warehouse WHERE id=p_warehouse AND branch_id=p_branch)
    OR NOT EXISTS (SELECT 1 FROM identity.user_role WHERE user_id=p_actor AND (branch_id IS NULL OR branch_id=p_branch)) THEN
    RAISE EXCEPTION 'شعبه یا انبار رزرو مجاز نیست';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM identity.can(p_actor,'sale.create',NULL,NULL,false) WHERE verdict='allow') THEN
    RAISE EXCEPTION 'مجوز ثبت سفارش برای رزرو لازم است';
  END IF;
  PERFORM platform.set_actor(p_actor);
  PERFORM pg_advisory_xact_lock(hashtextextended('web-order:' || p_actor::text || ':' || p_external, 0));
  SELECT * INTO v_order FROM inventory.web_order_reservation
    WHERE actor_id=p_actor AND external_id=p_external FOR UPDATE;
  v_existing := FOUND;
  IF v_existing AND (v_order.branch_id<>p_branch OR v_order.warehouse_id<>p_warehouse) THEN
    RAISE EXCEPTION 'شعبه و انبار سفارش رزروشده قابل تغییر نیست';
  END IF;

  -- رسیدِ وضعیت نهایی به فعال ماندن کالا وابسته نیست؛ لغوِ دیررس هم اثر مالی ندارد.
  IF v_existing AND v_order.status IN ('released','consumed') THEN
    IF p_action IN ('consume','lock') THEN
      RAISE EXCEPTION 'این سفارش پیش‌تر لغو یا نهایی شده است';
    END IF;
    RETURN jsonb_build_object('reservationId',v_order.id,'status',v_order.status,'replayed',true);
  END IF;

  IF p_action <> 'release' THEN
    IF p_action='reserve' AND NOT EXISTS (SELECT 1 FROM inventory.warehouse
        WHERE id=p_warehouse AND is_active AND kind IN ('store','stock','outlet')) THEN
      RAISE EXCEPTION 'رزرو فقط از انبار فعال و قابل‌فروش مجاز است';
    END IF;
    IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'سفارش باید بین یک تا دویست قلم داشته باشد';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l
      WHERE coalesce(l->>'qty','') !~ '^[0-9]+(\.[0-9]{1,3})?$'
        OR coalesce(l->>'sku','')='') THEN
      RAISE EXCEPTION 'شناسه کالا یا تعداد رزرو معتبر نیست';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l
      LEFT JOIN catalog.variation v ON v.sku=l->>'sku'
      LEFT JOIN catalog.product p ON p.id=v.product_id
      WHERE v.id IS NULL OR v.status<>'active' OR p.status<>'active' OR (l->>'qty')::numeric<=0) THEN
      RAISE EXCEPTION 'کالای رزرو یافت نشد، غیرفعال است یا تعداد مثبت نیست';
    END IF;
    -- اقلام تکراری و ترتیب متفاوت همان سبد به یک نمایش قطعی تبدیل می‌شوند.
    SELECT jsonb_agg(jsonb_build_object('variationId',id,'qty',qty) ORDER BY id) INTO v_lines
    FROM (SELECT v.id,sum((l->>'qty')::numeric)::platform.qty qty
      FROM jsonb_array_elements(p_lines) l JOIN catalog.variation v ON v.sku=l->>'sku' GROUP BY v.id) x;
    IF v_existing AND v_order.status<>'released' AND v_order.lines<>v_lines THEN
      RAISE EXCEPTION 'اقلام سفارش با رزرو قبلی متفاوت است؛ ابتدا سفارش قبلی را لغو کنید';
    END IF;
  ELSE
    v_lines := '[]'::jsonb;
  END IF;

  -- پیش از ساخت اقلام و اولین حسابرسی قیمت، فقط قفل می‌گیریم؛ نه رزرو و نه حسابرسی.
  -- ترتیب همه مسیرهای سفارش: هویت سفارش، تمام سطرهای موجودی مرتب، سپس حسابرسی.
  -- قفل زودهنگام حسابرسی، Snapshot قیمت هم‌زمان را مسدود می‌کند؛ قفل دیرهنگام
  -- موجودی هم با لغو/رزرو سفارش دیگر وارونگی قفل می‌سازد.
  IF p_action='lock' THEN
    PERFORM 1 FROM inventory.stock_balance b
      JOIN jsonb_to_recordset(v_lines) AS l("variationId" uuid,qty numeric) ON l."variationId"=b.variation_id
      WHERE b.warehouse_id=p_warehouse ORDER BY b.variation_id FOR UPDATE OF b;
    RETURN jsonb_build_object('status','locked');
  END IF;

  -- سفارش‌های قطعی پیش از نصب این مهاجرت نیز دوباره رزرو نمی‌شوند.
  IF NOT v_existing AND p_action<>'consume' AND EXISTS (
    SELECT 1 FROM platform.inbox_message WHERE source='api.web.order'
      AND event_id='woo-order:' || p_external AND result_ref IS NOT NULL
      AND payload->>'actorId'=p_actor::text
  ) THEN
    INSERT INTO inventory.web_order_reservation(actor_id,external_id,branch_id,warehouse_id,lines,status)
      VALUES(p_actor,p_external,p_branch,p_warehouse,v_lines,'consumed') RETURNING * INTO v_order;
    RETURN jsonb_build_object('reservationId',v_order.id,'status','consumed','replayed',true);
  END IF;

  IF v_existing AND p_action='reserve' THEN
    RETURN jsonb_build_object('reservationId',v_order.id,'status',v_order.status,'replayed',true);
  END IF;
  IF v_existing AND p_action='consume' AND NOT coalesce(p_delivered,false) THEN
    RAISE EXCEPTION 'خروج سفارش پرداخت در محل فقط پس از تأیید تحویل مجاز است';
  END IF;
  v_status := CASE p_action WHEN 'reserve' THEN 'reserved' WHEN 'release' THEN 'released' ELSE 'consumed' END;
  IF NOT v_existing THEN
    INSERT INTO inventory.web_order_reservation(actor_id,external_id,branch_id,warehouse_id,lines,status)
      VALUES(p_actor,p_external,p_branch,p_warehouse,v_lines,v_status) RETURNING * INTO v_order;
  END IF;

  IF p_action='reserve' THEN
    FOR v_line IN SELECT * FROM jsonb_to_recordset(v_lines) AS l("variationId" uuid,qty numeric) ORDER BY "variationId" LOOP
      SELECT on_hand-reserved INTO v_available FROM inventory.stock_balance
        WHERE variation_id=v_line."variationId" AND warehouse_id=p_warehouse FOR UPDATE;
      IF NOT FOUND OR v_available<v_line.qty THEN
        RAISE EXCEPTION 'موجودی قابل‌فروش برای رزرو کالا کافی نیست: %',v_line."variationId";
      END IF;
      UPDATE inventory.stock_balance SET reserved=reserved+v_line.qty,row_version=row_version+1,updated_at=now()
        WHERE variation_id=v_line."variationId" AND warehouse_id=p_warehouse;
      INSERT INTO inventory.stock_reservation(variation_id,warehouse_id,qty,source,source_ref,expires_at)
        VALUES(v_line."variationId",p_warehouse,v_line.qty,'woocommerce',v_order.id::text,'infinity');
      PERFORM inventory.push_web_stock(v_line."variationId",p_warehouse);
    END LOOP;
  ELSIF v_existing THEN
    FOR v_line IN SELECT * FROM inventory.stock_reservation
      WHERE source='woocommerce' AND source_ref=v_order.id::text AND released_at IS NULL ORDER BY variation_id LOOP
      PERFORM 1 FROM inventory.stock_balance WHERE variation_id=v_line.variation_id AND warehouse_id=p_warehouse FOR UPDATE;
      UPDATE inventory.stock_balance SET reserved=reserved-v_line.qty,row_version=row_version+1,updated_at=now()
        WHERE variation_id=v_line.variation_id AND warehouse_id=p_warehouse;
      UPDATE inventory.stock_reservation SET released_at=now() WHERE id=v_line.id;
      PERFORM inventory.push_web_stock(v_line.variation_id,p_warehouse);
    END LOOP;
    UPDATE inventory.web_order_reservation SET status=v_status,updated_at=now() WHERE id=v_order.id;
  END IF;
  PERFORM platform.audit('web_order.' || p_action,'web_order_reservation',v_order.id::text,
    jsonb_build_object('status',v_status,'externalId',p_external,'branchId',p_branch),p_actor);
  INSERT INTO platform.inbox_message(source,event_id,payload,result_ref)
    VALUES('api.web.reservation.' || p_action,p_actor::text || ':' || p_external,
      jsonb_build_object('branchId',p_branch,'warehouseId',p_warehouse,'lines',v_lines),v_order.id::text)
    ON CONFLICT (source,event_id) DO NOTHING;
  RETURN jsonb_build_object('reservationId',v_order.id,'status',v_status,'replayed',false);
END $_$;


--
-- Name: web_stock_qty(uuid, uuid); Type: FUNCTION; Schema: inventory; Owner: -
--

CREATE FUNCTION inventory.web_stock_qty(p_variation uuid, p_warehouse uuid) RETURNS platform.qty
    LANGUAGE sql STABLE
    AS $$
  SELECT greatest(0, coalesce(b.on_hand, 0) - coalesce(b.reserved, 0))
    FROM inventory.stock_balance b
   WHERE b.variation_id = p_variation
     AND b.warehouse_id = p_warehouse;
$$;


--
-- Name: assert_account_tree(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.assert_account_tree() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_parent  ledger.account%ROWTYPE;
  v_expect  text;
BEGIN
  IF NEW.level = 'group' THEN
    IF NEW.parent_code IS NOT NULL THEN
      RAISE EXCEPTION 'حساب گروه والد ندارد (کد %).', NEW.code;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.parent_code IS NULL THEN
    RAISE EXCEPTION 'حساب % از سطح «%» باید والد داشته باشد.', NEW.code, NEW.level;
  END IF;

  SELECT * INTO v_parent FROM ledger.account WHERE code = NEW.parent_code;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'حساب والد % یافت نشد.', NEW.parent_code;
  END IF;

  v_expect := CASE NEW.level
                WHEN 'kol'     THEN 'group'
                WHEN 'moin'    THEN 'kol'
                WHEN 'tafsili' THEN 'moin'
              END;

  IF v_parent.level <> v_expect THEN
    RAISE EXCEPTION
      'والد حساب «%» باید از سطح «%» باشد، ولی «%» از سطح «%» است.',
      NEW.level, v_expect, v_parent.code, v_parent.level;
  END IF;

  IF left(NEW.code, length(v_parent.code)) <> v_parent.code THEN
    RAISE EXCEPTION
      'کد حساب % باید با کد والدش (%) شروع شود.', NEW.code, v_parent.code;
  END IF;

  IF length(NEW.code) <= length(v_parent.code) THEN
    RAISE EXCEPTION
      'کد حساب % باید بلندتر از کد والدش (%) باشد.', NEW.code, v_parent.code;
  END IF;

  -- حسابی که فرزند دارد سند نمی‌پذیرد، وگرنه جمعِ سلسله‌مراتب دوباره
  -- شمرده می‌شود: یک بار روی خودش، یک بار روی فرزندانش.
  IF NEW.is_postable AND EXISTS (
       SELECT 1 FROM ledger.account WHERE parent_code = NEW.code) THEN
    RAISE EXCEPTION
      'حساب % فرزند دارد، پس نمی‌تواند سند بپذیرد.', NEW.code;
  END IF;

  RETURN NEW;
END $$;


--
-- Name: assert_entry_balanced(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.assert_entry_balanced() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_entry uuid; v_debit platform.money; v_credit platform.money; v_n int;
BEGIN
  v_entry := COALESCE(NEW.entry_id, OLD.entry_id);
  SELECT count(*), coalesce(sum(debit),0), coalesce(sum(credit),0)
    INTO v_n, v_debit, v_credit
    FROM ledger.journal_line WHERE entry_id = v_entry;

  IF v_n = 0 THEN RETURN NULL; END IF;   -- سند حذف شده

  IF v_debit <> v_credit THEN
    RAISE EXCEPTION
      'سند % متوازن نیست: بدهکار % ، بستانکار % ، اختلاف %',
      v_entry, v_debit, v_credit, v_debit - v_credit;
  END IF;
  RETURN NULL;
END $$;


--
-- Name: assert_parent_not_postable(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.assert_parent_not_postable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_postable boolean;
BEGIN
  IF NEW.parent_code IS NULL THEN RETURN NEW; END IF;
  SELECT is_postable INTO v_postable FROM ledger.account WHERE code = NEW.parent_code;
  IF coalesce(v_postable, false) THEN
    RAISE EXCEPTION
      'حساب والد % سند می‌پذیرد؛ اول آن را غیرقابل‌ثبت کنید تا بتواند فرزند بگیرد.',
      NEW.parent_code;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_party_exists(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.assert_party_exists() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.party_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.party_type = 'customer' THEN
    IF NOT EXISTS (SELECT 1 FROM sales.customer WHERE id = NEW.party_id) THEN
      RAISE EXCEPTION
        'سطر سند به مشتری ناموجود اشاره می‌کند (شناسه %). گردش حساب اشخاص از چنین سطری ساختنی نیست.',
        NEW.party_id;
    END IF;
  ELSIF NEW.party_type = 'supplier' THEN
    IF NOT EXISTS (SELECT 1 FROM purchasing.supplier WHERE id = NEW.party_id) THEN
      RAISE EXCEPTION
        'سطر سند به تأمین‌کننده ناموجود اشاره می‌کند (شناسه %).',
        NEW.party_id;
    END IF;
  ELSIF NEW.party_type IS NULL THEN
    -- شناسه بی نوع، بی‌معناست: نمی‌شود فهمید در کدام جدول بگردیم، و
    -- گزارش تفصیلی هم رهایش می‌کند.
    RAISE EXCEPTION
      'سطر سند شناسه شخص دارد ولی نوع شخص ندارد (شناسه %).', NEW.party_id;
  END IF;
  -- 'other' و هر نوع تازه‌ای که جدول ندارد: عبور.
  RETURN NEW;
END $$;


--
-- Name: assert_period_open(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.assert_period_open() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_status text;
BEGIN
  SELECT status INTO v_status FROM ledger.fiscal_year
   WHERE id = NEW.fiscal_year FOR SHARE;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'سال مالی % بسته است و سند جدید نمی‌پذیرد.', NEW.fiscal_year;
  END IF;
  IF v_status = 'closing' AND NEW.kind NOT IN ('manual','closing','opening') THEN
    RAISE EXCEPTION
      'سال مالی % در حال بستن است و فقط سند دستی، افتتاحیه یا اختتامیه می‌پذیرد (نوع درخواستی: %).',
      NEW.fiscal_year, NEW.kind;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_postable_account(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.assert_postable_account() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_postable boolean;
BEGIN
  SELECT is_postable INTO v_postable FROM ledger.account WHERE code = NEW.account_code;
  IF NOT coalesce(v_postable, false) THEN
    RAISE EXCEPTION
      'حساب % سند نمی‌پذیرد. فقط حسابی که «قابل ثبت» علامت خورده و فرزند ندارد مجاز است.',
      NEW.account_code;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_single_open_opening(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.assert_single_open_opening() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_n int;
BEGIN
  SELECT count(*) INTO v_n FROM ledger.journal_entry e
   WHERE e.kind = 'opening'
     AND e.branch_id = NEW.branch_id
     AND e.fiscal_year = NEW.fiscal_year
     AND e.reverses_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM ledger.journal_entry r WHERE r.reverses_id = e.id);

  IF v_n > 1 THEN
    RAISE EXCEPTION
      'سال % شعبه % بیش از یک سند افتتاحیه باز دارد (%). سند افتتاحیه جانشین باید سند قبلی را معکوس کند.',
      NEW.fiscal_year, NEW.branch_id, v_n;
  END IF;
  RETURN NULL;
END $$;


--
-- Name: check_shared_cost_settings(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.check_shared_cost_settings() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
DECLARE cleaned text; weights int[];
BEGIN
  cleaned := regexp_replace(translate(NEW.value#>>'{}','۰۱۲۳۴۵۶۷۸۹،','0123456789,'),'[[:space:]]','','g');
  IF cleaned='' THEN RETURN NEW; END IF;
  IF NEW.key='report.shared_weights' THEN
    IF cleaned !~ '^[0-9]{1,3},[0-9]{1,3},[0-9]{1,3}$' THEN RAISE EXCEPTION 'سه درصد را با ویرگول وارد کنید'; END IF;
    weights:=string_to_array(cleaned,',')::int[];
    IF weights[1]+weights[2]+weights[3]<>100 THEN RAISE EXCEPTION 'جمع سه درصد باید صد باشد'; END IF;
  ELSIF EXISTS(SELECT FROM unnest(string_to_array(cleaned,',')) c
    WHERE NOT EXISTS (SELECT FROM ledger.account a WHERE a.code=c AND a.type='expense' AND a.is_postable))
    THEN RAISE EXCEPTION 'هر کد باید یک حساب هزینهٔ قابل ثبت باشد'; END IF;
  NEW.value:=to_jsonb(cleaned); RETURN NEW;
END $_$;


--
-- Name: financial_statements(date, date, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.financial_statements(p_from date, p_to date, p_branch uuid) RETURNS TABLE(section text, label text, amount numeric)
    LANGUAGE sql STABLE
    AS $$
 WITH trial AS (SELECT * FROM ledger.report_trial_balance(p_from,p_to,p_branch)),
 balance AS (SELECT coalesce(sum(closing_balance) FILTER(WHERE account_type='asset'),0) assets,
  -coalesce(sum(closing_balance) FILTER(WHERE account_type='liability'),0) liabilities,
  -coalesce(sum(closing_balance) FILTER(WHERE account_type='equity'),0) equity,
  -coalesce(sum(closing_balance) FILTER(WHERE account_type IN ('revenue','contra_revenue','expense')),0) retained FROM trial),
 flow AS (SELECT a.type,a.code,sum(l.credit-l.debit) AS net FROM ledger.journal_line l
  JOIN ledger.journal_entry e ON e.id=l.entry_id JOIN ledger.account a ON a.code=l.account_code
  WHERE e.entry_date BETWEEN p_from AND p_to AND e.status IN ('confirmed','final') AND e.kind NOT IN ('opening','closing')
  AND (p_branch IS NULL OR e.branch_id=p_branch) AND a.type IN ('revenue','contra_revenue','expense') GROUP BY a.type,a.code),
 totals AS (SELECT coalesce(sum(net) FILTER(WHERE type IN ('revenue','contra_revenue')),0) revenue,
  -coalesce(sum(net) FILTER(WHERE type='expense'),0) expenses,
  -coalesce(sum(net) FILTER(WHERE type='expense' AND code=ANY(string_to_array(platform.setting_text('report.shared_accounts',''),','))),0) shared FROM flow),
 config AS (SELECT string_to_array(nullif(platform.setting_text('report.shared_weights',''),''),',')::int[] AS w),
 shares AS (SELECT shared,trunc(shared*w[1]/100) pos,trunc(shared*w[2]/100) web FROM totals,config WHERE w IS NOT NULL AND platform.setting_text('report.shared_accounts','')<>'')
 SELECT v.* FROM balance,totals CROSS JOIN LATERAL (VALUES
  ('سود و زیان','درآمد خالص',revenue),('سود و زیان','هزینه‌ها و بهای تمام‌شده',expenses),('سود و زیان','سود یا زیان دوره',revenue-expenses)) v
 UNION ALL SELECT v.* FROM balance CROSS JOIN LATERAL (VALUES ('ترازنامه','دارایی‌ها',assets),('ترازنامه','بدهی‌ها',liabilities),
  ('ترازنامه','حقوق مالکانهٔ ثبت‌شده',equity),('ترازنامه','نتیجهٔ انتقال‌نیافته به حقوق مالکانه',retained),('ترازنامه','اختلاف تراز',assets-liabilities-equity-retained)) v
 UNION ALL SELECT v.* FROM shares CROSS JOIN LATERAL (VALUES('سهم هزینهٔ مشترک','حضوری',pos),('سهم هزینهٔ مشترک','سایت',web),
  ('سهم هزینهٔ مشترک','اینستاگرام',shared-pos-web)) v
$$;


--
-- Name: fiscal_year_runway(date, integer); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.fiscal_year_runway(p_today date, p_lead_days integer DEFAULT 60) RETURNS TABLE(n bigint, severity text, detail text)
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE WHEN y.last_end IS NULL OR y.last_end - p_today < p_lead_days THEN 1 ELSE 0 END::bigint,
         CASE WHEN y.today_covered THEN 'warn' ELSE 'critical' END,
         coalesce('آخرین روز تعریف‌شده: ' || y.last_end::text, 'هیچ سال مالی‌ای تعریف نشده')
    FROM (SELECT max(ends_on) AS last_end,
                 coalesce(bool_or(p_today BETWEEN starts_on AND ends_on), false) AS today_covered
            FROM ledger.fiscal_year) y
$$;


--
-- Name: open_fiscal_year(smallint, date, date); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.open_fiscal_year(p_year smallint, p_starts_on date, p_ends_on date) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_last     ledger.fiscal_year%ROWTYPE;
  v_days     int;
  v_counters int;
BEGIN
  IF platform.current_actor() IS NULL THEN
    RAISE EXCEPTION 'بازکردن سال مالی بدون کاربر عامل مجاز نیست. platform.set_actor() فراخوانی نشده است.';
  END IF;
  IF p_year IS NULL OR p_starts_on IS NULL OR p_ends_on IS NULL THEN
    RAISE EXCEPTION 'شماره سال، تاریخ شروع و تاریخ پایان هر سه لازم‌اند.';
  END IF;

  -- قفل پیش از هر خواندن: دو فراخوان هم‌زمان نباید هر دو «سال آخر» را
  -- یکسان ببینند.
  PERFORM pg_advisory_xact_lock(hashtextextended('ledger.open_fiscal_year', 0));

  SELECT * INTO v_last FROM ledger.fiscal_year ORDER BY ends_on DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'هیچ سال مالی‌ای تعریف نشده است؛ سال اول را داده مرجع نصب می‌سازد.';
  END IF;

  IF p_year <> v_last.id + 1 THEN
    RAISE EXCEPTION 'سال مالی بعدی باید % باشد، نه %.', v_last.id + 1, p_year;
  END IF;
  IF p_starts_on <> v_last.ends_on + 1 THEN
    RAISE EXCEPTION 'سال % باید از % شروع شود (فردای پایان سال %)، نه از %.',
      p_year, v_last.ends_on + 1, v_last.id, p_starts_on;
  END IF;
  v_days := p_ends_on - p_starts_on + 1;
  IF v_days NOT IN (365, 366) THEN
    RAISE EXCEPTION 'طول سال مالی باید ۳۶۵ یا ۳۶۶ روز باشد؛ از % تا % می‌شود % روز.',
      p_starts_on, p_ends_on, v_days;
  END IF;
  IF platform.business_date() < v_last.starts_on THEN
    RAISE EXCEPTION 'سال % هنوز شروع نشده است؛ پیش از آن سال % باز نمی‌شود.', v_last.id, p_year;
  END IF;

  INSERT INTO ledger.fiscal_year (id, starts_on, ends_on, status)
  VALUES (p_year, p_starts_on, p_ends_on, 'open');

  INSERT INTO platform.document_counter (branch_id, doc_type, fiscal_year, prefix)
  SELECT c.branch_id, c.doc_type, p_year,
         CASE WHEN position(v_last.id::text IN c.prefix) > 0
              THEN replace(c.prefix, v_last.id::text, p_year::text)
              ELSE c.prefix || p_year::text || '-' END
    FROM platform.document_counter c
   WHERE c.fiscal_year = v_last.id
  ON CONFLICT (branch_id, doc_type, fiscal_year) DO NOTHING;
  GET DIAGNOSTICS v_counters = ROW_COUNT;

  PERFORM platform.audit('ledger.fiscal_year.open', 'fiscal_year', p_year::text,
    jsonb_build_object('starts_on', p_starts_on, 'ends_on', p_ends_on,
                       'previous_year', v_last.id, 'counters', v_counters));
END $$;


--
-- Name: FUNCTION open_fiscal_year(p_year smallint, p_starts_on date, p_ends_on date); Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON FUNCTION ledger.open_fiscal_year(p_year smallint, p_starts_on date, p_ends_on date) IS 'سال مالی بعد و شمارنده‌های سندش را می‌سازد. اختتام سال قبل را انجام نمی‌دهد.';


--
-- Name: post_entry(text, uuid, date, text, jsonb, text, uuid, uuid, text); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.post_entry(p_event_type text, p_branch uuid, p_entry_date date, p_description text, p_legs jsonb, p_ref_type text DEFAULT NULL::text, p_ref_id uuid DEFAULT NULL::uuid, p_user uuid DEFAULT NULL::uuid, p_status text DEFAULT 'confirmed'::text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_entry   uuid;
  v_fy      smallint;
  v_no      text;
  v_line_no smallint := 0;
  v_leg     jsonb;
  v_rule    ledger.posting_rule%ROWTYPE;
  v_amount  platform.money;
  v_account text;
  v_dr      platform.money := 0;
  v_cr      platform.money := 0;
BEGIN
  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE p_entry_date BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', p_entry_date;
  END IF;

  v_no := platform.next_document_no(p_branch, 'journal', v_fy);

  INSERT INTO ledger.journal_entry
    (number, fiscal_year, branch_id, entry_date, kind, status,
     description, ref_type, ref_id, created_by)
  VALUES
    (v_no, v_fy, p_branch, p_entry_date, p_event_type, p_status,
     p_description, p_ref_type, p_ref_id, p_user)
  RETURNING id INTO v_entry;

  -- چند مؤلفه هم‌نام مجازند و هر کدام یک سطر می‌شوند. این همان چیزی
  -- است که سطر دریافتنی به تفکیک مشتری و پرداخت از چند حساب را ممکن
  -- می‌کند. یکتایی روی (event_type, leg) قاعده است، نه سطر سند.
  FOR v_leg IN SELECT * FROM jsonb_array_elements(p_legs) LOOP
    v_amount := (v_leg->>'amount')::platform.money;
    CONTINUE WHEN v_amount IS NULL OR v_amount = 0;

    SELECT * INTO v_rule FROM ledger.posting_rule
     WHERE event_type = p_event_type
       AND leg        = v_leg->>'leg'
       AND is_active;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'قاعده ثبت برای رویداد «%» و مؤلفه «%» تعریف نشده است',
        p_event_type, v_leg->>'leg';
    END IF;

    v_account := v_leg->>'account_code';
    IF v_account IS NOT NULL AND v_account <> v_rule.account_code
       AND NOT v_rule.allow_account_override THEN
      RAISE EXCEPTION
        'مؤلفه «%» در رویداد «%» اجازه تغییر حساب ندارد (قاعده: %، درخواستی: %)',
        v_leg->>'leg', p_event_type, v_rule.account_code, v_account;
    END IF;
    v_account := coalesce(v_account, v_rule.account_code);

    -- مبلغ منفی یعنی سمت سند برعکس می‌شود (مثلاً مغایرت منفی صندوق)
    v_line_no := v_line_no + 1;
    INSERT INTO ledger.journal_line
      (entry_id, line_no, account_code, cost_center,
       party_type, party_id, debit, credit, description)
    VALUES
      (v_entry, v_line_no, v_account, v_leg->>'cost_center',
       coalesce(v_leg->>'party_type', v_rule.party_type),
       (v_leg->>'party_id')::uuid,
       CASE WHEN (v_rule.side = 'debit') = (v_amount > 0) THEN abs(v_amount) ELSE 0 END,
       CASE WHEN (v_rule.side = 'debit') = (v_amount > 0) THEN 0 ELSE abs(v_amount) END,
       coalesce(v_leg->>'description', v_rule.description));
  END LOOP;

  IF v_line_no = 0 THEN
    RAISE EXCEPTION 'سند بدون سطر: رویداد % هیچ مبلغ غیرصفری نداشت', p_event_type;
  END IF;

  SELECT coalesce(sum(debit),0), coalesce(sum(credit),0) INTO v_dr, v_cr
    FROM ledger.journal_line WHERE entry_id = v_entry;
  IF v_dr <> v_cr THEN
    RAISE EXCEPTION
      'سند % متوازن نیست: بدهکار %، بستانکار %، اختلاف %',
      v_no, v_dr, v_cr, v_dr - v_cr;
  END IF;

  RETURN v_entry;
END $$;


--
-- Name: post_opening_balance(uuid, smallint, jsonb, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.post_opening_balance(p_branch uuid, p_year smallint, p_legs jsonb, p_user uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_year   ledger.fiscal_year%ROWTYPE;
  v_old    uuid;
  v_rev    uuid;
  v_others int;
  v_open   int;
  v_entry  uuid;
  v_debit  platform.money := 0;
  v_credit platform.money := 0;
  v_leg    jsonb;
  v_side   text;
BEGIN
  IF p_user IS NULL THEN
    RAISE EXCEPTION 'ثبت سند افتتاحیه بدون کاربر عامل مجاز نیست.';
  END IF;
  PERFORM platform.set_actor(p_user);

  -- ── قفل، پیش از هر خواندن ───────────────────────────────────────
  -- هویت این عملیات (شعبه، سال) است. قفل باید **قبل از** خواندن
  -- `v_old` گرفته شود، وگرنه همان مسابقه سر جایش می‌ماند.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('ledger.opening:' || p_branch::text || ':' || p_year::text, 0));

  SELECT * INTO v_year FROM ledger.fiscal_year WHERE id = p_year;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'سال مالی % تعریف نشده است.', p_year;
  END IF;
  IF v_year.status <> 'open' THEN
    RAISE EXCEPTION 'سال مالی % باز نیست (وضعیت: %).', p_year, v_year.status;
  END IF;

  IF jsonb_array_length(coalesce(p_legs, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'سند افتتاحیه بدون سطر معنا ندارد.';
  END IF;

  FOR v_leg IN SELECT * FROM jsonb_array_elements(p_legs)
  LOOP
    SELECT side INTO v_side FROM ledger.posting_rule
     WHERE event_type = 'opening' AND leg = (v_leg->>'leg') AND is_active
     LIMIT 1;
    IF v_side IS NULL THEN
      RAISE EXCEPTION 'مؤلفه «%» در قواعد سند افتتاحیه تعریف نشده است.', v_leg->>'leg';
    END IF;
    IF v_side = 'debit'
      THEN v_debit  := v_debit  + (v_leg->>'amount')::platform.money;
      ELSE v_credit := v_credit + (v_leg->>'amount')::platform.money;
    END IF;
  END LOOP;

  IF v_debit <> v_credit THEN
    RAISE EXCEPTION
      'سند افتتاحیه متوازن نیست: بدهکار % و بستانکار %. تفاوت % را در «سود و زیان انباشته» بگذارید.',
      v_debit, v_credit, abs(v_debit - v_credit);
  END IF;

  -- ── افتتاحیه دوباره ─────────────────────────────────────────────
  SELECT count(*) INTO v_open FROM ledger.journal_entry e
   WHERE e.kind = 'opening' AND e.branch_id = p_branch
     AND e.fiscal_year = p_year
     AND e.reverses_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM ledger.journal_entry r WHERE r.reverses_id = e.id);

  IF v_open > 0 THEN
    SELECT count(*) INTO v_others FROM ledger.journal_entry
     WHERE fiscal_year = p_year AND branch_id = p_branch
       AND kind <> 'opening';

    IF v_others > 0 THEN
      RAISE EXCEPTION
        'سند افتتاحیه سال % از قبل هست و % سند دیگر رویش ثبت شده. اصلاحش زمینی را جابه‌جا می‌کند که بقیه رویش ایستاده‌اند.',
        p_year, v_others;
    END IF;

    -- **همهٔ** سندهای باز معکوس می‌شوند، نه فقط اولی. اگر دادهٔ قدیمی
    -- از پیش دو سند باز داشته باشد، همین‌جا جمع می‌شود.
    FOR v_old IN
      SELECT e.id FROM ledger.journal_entry e
       WHERE e.kind = 'opening' AND e.branch_id = p_branch
         AND e.fiscal_year = p_year
         AND e.reverses_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM ledger.journal_entry r WHERE r.reverses_id = e.id)
       ORDER BY e.created_at
    LOOP
      INSERT INTO ledger.journal_entry
        (number, fiscal_year, branch_id, entry_date, kind, status,
         description, ref_type, ref_id, reverses_id, created_by)
      SELECT platform.next_document_no(p_branch, 'journal', p_year),
             e.fiscal_year, e.branch_id, e.entry_date, e.kind, e.status,
             'معکوس ' || e.description, e.ref_type, e.ref_id, e.id, p_user
        FROM ledger.journal_entry e WHERE e.id = v_old
      RETURNING id INTO v_rev;

      INSERT INTO ledger.journal_line
        (entry_id, line_no, account_code, debit, credit,
         party_type, party_id, description)
      SELECT v_rev, l.line_no, l.account_code, l.credit, l.debit,
             l.party_type, l.party_id, 'معکوس ' || l.description
        FROM ledger.journal_line l WHERE l.entry_id = v_old;
    END LOOP;
  END IF;

  v_entry := ledger.post_entry(
    'opening', p_branch, v_year.starts_on,
    'سند افتتاحیه سال ' || p_year, p_legs,
    'fiscal_year', NULL, p_user);

  PERFORM platform.audit('ledger.opening', 'fiscal_year', p_year::text,
    jsonb_build_object('branch', p_branch, 'entry', v_entry,
                       'replaced_count', v_open, 'debit', v_debit),
    p_user);

  RETURN v_entry;
END $$;


--
-- Name: FUNCTION post_opening_balance(p_branch uuid, p_year smallint, p_legs jsonb, p_user uuid); Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON FUNCTION ledger.post_opening_balance(p_branch uuid, p_year smallint, p_legs jsonb, p_user uuid) IS 'سند افتتاحیه: سال باز، توازن، و یک سند باز در هر (شعبه، سال) — با قفل تراکنشی و معکوس‌کردن همه سندهای باز.';


--
-- Name: protect_final_entry(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.protect_final_entry() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.creation_xact := pg_current_xact_id();
    NEW.creation_xact_started_at := transaction_timestamp();
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('confirmed','final') THEN
      RAISE EXCEPTION 'سند نهایی حذف نمی‌شود. از سند معکوس استفاده کنید.';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.creation_xact IS DISTINCT FROM OLD.creation_xact
     OR NEW.creation_xact_started_at IS DISTINCT FROM OLD.creation_xact_started_at THEN
    RAISE EXCEPTION 'شناسه تراکنش ساخت سند تغییر نمی‌کند.';
  END IF;
  IF OLD.status IN ('confirmed','final') AND NEW IS DISTINCT FROM OLD THEN
    IF NOT (OLD.status = 'confirmed' AND NEW.status = 'final'
            AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status')) THEN
      RAISE EXCEPTION 'سند تأییدشده بازنویسی نمی‌شود. از سند معکوس استفاده کنید.';
    END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: protect_posted_line(); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.protect_posted_line() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_entry record; v_old uuid; v_new uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old := OLD.entry_id; END IF;
  IF TG_OP <> 'DELETE' THEN v_new := NEW.entry_id; END IF;
  -- هر دو والد هنگام جابه‌جایی سطر کنترل می‌شوند؛ ترتیب قفل ثابت است.
  FOR v_entry IN
    SELECT id, status, creation_xact, creation_xact_started_at FROM ledger.journal_entry
     WHERE id IN (v_old, v_new) ORDER BY id FOR UPDATE
  LOOP
    IF v_entry.status IN ('confirmed','final') AND
       (TG_OP <> 'INSERT' OR v_entry.creation_xact IS DISTINCT FROM pg_current_xact_id()
        OR v_entry.creation_xact_started_at IS DISTINCT FROM transaction_timestamp()) THEN
      RAISE EXCEPTION 'سطر سند تأییدشده تغییر نمی‌کند یا حذف نمی‌شود و سطر تازه نمی‌پذیرد. اصلاح فقط با سند معکوس.';
    END IF;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END $$;


--
-- Name: record_manual(uuid, text, jsonb, uuid, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.record_manual(p_branch uuid, p_reason text, p_legs jsonb, p_actor uuid, p_reverse uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $_$
DECLARE
  day date := platform.business_date();
  fy smallint;
  entry uuid;
  leg jsonb;
  i smallint := 0;
  dr numeric := 0;
  cr numeric := 0;
  amt numeric;
BEGIN
  IF p_actor IS NULL OR length(trim(coalesce(p_reason,''))) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'دلیل اصلاح را وارد کنید.';
  END IF;
  SELECT id INTO STRICT fy FROM ledger.fiscal_year WHERE day BETWEEN starts_on AND ends_on FOR SHARE;
  IF p_reverse IS NOT NULL THEN
    PERFORM 1 FROM ledger.journal_entry WHERE id=p_reverse AND branch_id=p_branch
      AND kind='manual' AND ref_type='manual_correction' AND reverses_id IS NULL FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT FROM ledger.journal_entry WHERE reverses_id=p_reverse) THEN
      RAISE EXCEPTION 'سند دستی قابل برگشت پیدا نشد یا قبلاً برگشت خورده است.';
    END IF;
    SELECT jsonb_agg(jsonb_build_object('code',account_code,'side',CASE WHEN debit>0 THEN 'credit' ELSE 'debit' END,
      'amount',greatest(debit,credit)::text) ORDER BY line_no) INTO p_legs FROM ledger.journal_line WHERE entry_id=p_reverse;
  END IF;
  IF jsonb_typeof(p_legs) IS DISTINCT FROM 'array' OR jsonb_array_length(p_legs) NOT BETWEEN 2 AND 50 THEN
    RAISE EXCEPTION 'سند باید بین دو تا پنجاه سطر داشته باشد.';
  END IF;
  IF (SELECT count(DISTINCT value->>'code') FROM jsonb_array_elements(p_legs))<2 THEN
    RAISE EXCEPTION 'حداقل دو حساب متفاوت انتخاب کنید.';
  END IF;
  INSERT INTO ledger.journal_entry(number,fiscal_year,branch_id,entry_date,kind,status,description,
    ref_type,reverses_id,created_by) VALUES (platform.next_document_no(p_branch,'journal',fy),fy,p_branch,day,
    'manual','confirmed',trim(p_reason),'manual_correction',p_reverse,p_actor) RETURNING id INTO entry;
  FOR leg IN SELECT value FROM jsonb_array_elements(p_legs) LOOP
    IF coalesce(leg->>'amount','') !~ '^[1-9][0-9]{0,17}$' OR coalesce(leg->>'side','') NOT IN ('debit','credit') THEN
      RAISE EXCEPTION 'مبلغ هر سطر باید مثبت و طرف آن مشخص باشد.';
    END IF;
    IF p_reverse IS NULL THEN
      PERFORM 1 FROM ledger.manual_account_choice c JOIN ledger.manual_account m USING(code)
        WHERE c.code=leg->>'code' AND c.enabled FOR SHARE OF m;
      IF NOT FOUND THEN RAISE EXCEPTION 'حساب برای ثبت دستی مجاز نیست.'; END IF;
    END IF;
    i:=i+1;
    amt:=(leg->>'amount')::numeric;
    INSERT INTO ledger.journal_line(entry_id,line_no,account_code,debit,credit)
    VALUES(entry,i,leg->>'code',CASE WHEN leg->>'side'='debit' THEN amt ELSE 0 END,
      CASE WHEN leg->>'side'='credit' THEN amt ELSE 0 END);
    IF leg->>'side'='debit' THEN dr:=dr+amt; ELSE cr:=cr+amt; END IF;
  END LOOP;
  IF dr<>cr THEN RAISE EXCEPTION 'جمع بدهکار و بستانکار برابر نیست.'; END IF;
  PERFORM platform.audit('journal.manual','ledger.journal_entry',entry::text,
    jsonb_build_object('branch',p_branch,'reverses',p_reverse,'amount',dr),p_actor,trim(p_reason));
  RETURN entry;
END $_$;


--
-- Name: report_account_ledger(text, date, date, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.report_account_ledger(p_code text, p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(entry_date date, entry_number text, description text, party_name text, debit platform.money, credit platform.money, running platform.money)
    LANGUAGE sql STABLE
    AS $$
  WITH opening AS (
    SELECT coalesce(sum(l.debit - l.credit), 0) AS bal
      FROM ledger.journal_line l
      JOIN ledger.journal_entry e ON e.id = l.entry_id
     WHERE l.account_code = p_code
       AND e.status IN ('confirmed','final')
       AND e.entry_date < p_from
       AND (p_branch IS NULL OR e.branch_id = p_branch)
  )
  SELECT e.entry_date, e.number,
         coalesce(l.description, e.description),
         coalesce(c.full_name, s.name),
         l.debit, l.credit,
         -- مانده تجمعی **با ماهیت حساب** معنا پیدا نمی‌کند اینجا:
         -- عمداً «بدهکار منهای بستانکار» می‌ماند تا با ستون مانده در
         -- `trial_balance` یکی باشد. تبدیلش به ماهیت، کار نمایش است.
         (SELECT bal FROM opening)
           + sum(l.debit - l.credit) OVER (ORDER BY e.entry_date, e.number, l.line_no
                                           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
    FROM ledger.journal_line l
    JOIN ledger.journal_entry e ON e.id = l.entry_id
    LEFT JOIN sales.customer      c ON l.party_type = 'customer' AND c.id = l.party_id
    LEFT JOIN purchasing.supplier s ON l.party_type = 'supplier' AND s.id = l.party_id
   WHERE l.account_code = p_code
     AND e.status IN ('confirmed','final')
     AND e.entry_date >= p_from AND e.entry_date <= p_to
     AND (p_branch IS NULL OR e.branch_id = p_branch)
   ORDER BY e.entry_date, e.number, l.line_no;
$$;


--
-- Name: FUNCTION report_account_ledger(p_code text, p_from date, p_to date, p_branch uuid); Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON FUNCTION ledger.report_account_ledger(p_code text, p_from date, p_to date, p_branch uuid) IS 'گردش یک حساب در یک بازه، با مانده اول دوره و مانده تجمعی. فقط سند confirmed و final.';


--
-- Name: report_party_balances(text); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.report_party_balances(p_party_type text DEFAULT NULL::text) RETURNS TABLE(party_type text, party_id uuid, party_name text, code text, parent_name text, debit platform.money, credit platform.money, balance platform.money)
    LANGUAGE sql STABLE
    AS $$
  SELECT t.party_type, t.party_id, t.party_name, t.code, t.parent_name,
         t.debit, t.credit, t.balance
    FROM ledger.party_tafsili t
   WHERE (p_party_type IS NULL OR t.party_type = p_party_type)
     AND t.balance <> 0
   ORDER BY t.balance DESC;
$$;


--
-- Name: FUNCTION report_party_balances(p_party_type text); Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON FUNCTION ledger.report_party_balances(p_party_type text) IS 'مانده دریافتنی و پرداختنی هر شخص، از تفصیلی سند. مانده صفر نمی‌آید.';


--
-- Name: report_trial_balance(date, date, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.report_trial_balance(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(code text, name text, account_type text, opening_balance platform.money, debit platform.money, credit platform.money, closing_balance platform.money)
    LANGUAGE sql STABLE
    AS $$
  WITH opening AS (
    SELECT l.account_code, sum(l.debit - l.credit) AS bal
      FROM ledger.journal_line l
      JOIN ledger.journal_entry e ON e.id = l.entry_id
     WHERE e.status IN ('confirmed','final')
       AND e.entry_date < p_from
       AND (p_branch IS NULL OR e.branch_id = p_branch)
     GROUP BY l.account_code
  ),
  period AS (
    SELECT l.account_code, sum(l.debit) AS dr, sum(l.credit) AS cr
      FROM ledger.journal_line l
      JOIN ledger.journal_entry e ON e.id = l.entry_id
     WHERE e.status IN ('confirmed','final')
       AND e.entry_date >= p_from AND e.entry_date <= p_to
       AND (p_branch IS NULL OR e.branch_id = p_branch)
     GROUP BY l.account_code
  )
  SELECT a.code, a.name, a.type,
         coalesce(o.bal, 0), coalesce(p.dr, 0), coalesce(p.cr, 0),
         coalesce(o.bal, 0) + coalesce(p.dr, 0) - coalesce(p.cr, 0)
    FROM ledger.account a
    LEFT JOIN opening o ON o.account_code = a.code
    LEFT JOIN period  p ON p.account_code = a.code
   WHERE coalesce(o.bal, 0) <> 0 OR coalesce(p.dr, 0) <> 0 OR coalesce(p.cr, 0) <> 0
   ORDER BY a.code;
$$;


--
-- Name: FUNCTION report_trial_balance(p_from date, p_to date, p_branch uuid); Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON FUNCTION ledger.report_trial_balance(p_from date, p_to date, p_branch uuid) IS 'تراز آزمایشی یک بازه با مانده اول دوره. حسابی که نه مانده دارد نه گردش، نمی‌آید.';


--
-- Name: account; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.account (
    code text NOT NULL,
    parent_code text,
    name text NOT NULL,
    level text NOT NULL,
    nature text NOT NULL,
    type text NOT NULL,
    is_postable boolean DEFAULT false NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    CONSTRAINT account_level_check CHECK ((level = ANY (ARRAY['group'::text, 'kol'::text, 'moin'::text, 'tafsili'::text]))),
    CONSTRAINT account_nature_check CHECK ((nature = ANY (ARRAY['debit'::text, 'credit'::text]))),
    CONSTRAINT account_type_check CHECK ((type = ANY (ARRAY['asset'::text, 'liability'::text, 'equity'::text, 'revenue'::text, 'expense'::text, 'contra_revenue'::text])))
);


--
-- Name: set_account_active(text, boolean, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.set_account_active(p_code text, p_active boolean, p_user uuid) RETURNS ledger.account
    LANGUAGE plpgsql
    AS $$
DECLARE v_row ledger.account%ROWTYPE;
BEGIN
  IF p_user IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل اجباری است.';
  END IF;
  PERFORM platform.set_actor(p_user);

  SELECT * INTO v_row FROM ledger.account WHERE code = p_code;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'حساب % یافت نشد.', p_code;
  END IF;

  -- غیرفعال‌کردن والدِ حسابِ فعال، شاخه را بی‌صدا از گزارش می‌اندازد.
  IF NOT p_active AND EXISTS (
       SELECT 1 FROM ledger.account WHERE parent_code = p_code AND is_active) THEN
    RAISE EXCEPTION
      'حساب % فرزند فعال دارد؛ اول آن‌ها را غیرفعال کنید.', p_code;
  END IF;

  UPDATE ledger.account SET is_active = p_active WHERE code = p_code
  RETURNING * INTO v_row;

  PERFORM platform.audit('account.set_active', 'ledger_account', p_code,
    jsonb_build_object('is_active', p_active), p_user);

  RETURN v_row;
END $$;


--
-- Name: posting_rule; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.posting_rule (
    id integer NOT NULL,
    event_type text NOT NULL,
    leg text NOT NULL,
    side text NOT NULL,
    account_code text NOT NULL,
    party_type text,
    description text NOT NULL,
    sort_order smallint DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    allow_account_override boolean DEFAULT false NOT NULL,
    CONSTRAINT posting_rule_side_check CHECK ((side = ANY (ARRAY['debit'::text, 'credit'::text])))
);


--
-- Name: COLUMN posting_rule.allow_account_override; Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON COLUMN ledger.posting_rule.allow_account_override IS 'اگر true، تراکنش می‌تواند account_code را در leg تعیین کند (مثلاً کدام حساب بانکی). پیش‌فرض false.';


--
-- Name: set_posting_rule(text, text, text, text, text, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.set_posting_rule(p_event_type text, p_leg text, p_side text, p_account_code text, p_reason text, p_user uuid) RETURNS ledger.posting_rule
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_rule    ledger.posting_rule;
  v_old     ledger.account;
  v_new     ledger.account;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'تغییر نگاشت حساب بدون ثبت دلیل ممکن نیست';
  END IF;

  -- قفل سطر: دو تغییر هم‌زمان روی یک قاعده یعنی یکی از دو دلیل در
  -- حسابرسی بی‌اثر می‌ماند.
  SELECT * INTO v_rule FROM ledger.posting_rule
   WHERE event_type = p_event_type AND leg = p_leg AND side = p_side
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'قاعده ثبتی با این مشخصات وجود ندارد: % / % / %',
      p_event_type, p_leg, p_side;
  END IF;

  SELECT * INTO v_old FROM ledger.account WHERE code = v_rule.account_code;
  SELECT * INTO v_new FROM ledger.account WHERE code = p_account_code;

  IF NOT FOUND OR v_new.code IS NULL THEN
    RAISE EXCEPTION 'حساب % در کدینگ وجود ندارد', p_account_code;
  END IF;

  IF v_new.code = v_old.code THEN
    RAISE EXCEPTION 'حساب % همان حساب فعلی این قاعده است', p_account_code;
  END IF;

  -- حسابِ غیرقابل ثبت، سطح میانی درخت است. نگاشت رویش یعنی اولین
  -- فروشِ بعدی رد شود — ساعت‌ها بعد و پای صندوق، نه اینجا.
  IF NOT v_new.is_postable THEN
    RAISE EXCEPTION 'حساب % قابل ثبت سند نیست (سطح میانی کدینگ است)',
      p_account_code;
  END IF;

  IF NOT v_new.is_active THEN
    RAISE EXCEPTION 'حساب % غیرفعال است', p_account_code;
  END IF;

  -- سخت‌گیرانه‌ترین نگهبان، و دلیلش در سرصفحهٔ همین مهاجرت.
  IF v_new.type IS DISTINCT FROM v_old.type THEN
    RAISE EXCEPTION
      'نوع حساب باید یکی بماند: قاعده «%» روی حساب % از نوع % است و % از نوع % — تغییر نگاشت جای حساب را عوض می‌کند نه ماهیتش',
      v_rule.description, v_old.code, v_old.type, v_new.code, v_new.type;
  END IF;

  UPDATE ledger.posting_rule
     SET account_code = p_account_code
   WHERE id = v_rule.id
   RETURNING * INTO v_rule;

  PERFORM platform.audit(
    'ledger.set_posting_rule',
    'posting_rule',
    v_rule.id::text,
    jsonb_build_object('account_code', v_new.code, 'account_name', v_new.name),
    p_user,
    p_reason,
    jsonb_build_object('account_code', v_old.code, 'account_name', v_old.name));

  RETURN v_rule;
END $$;


--
-- Name: FUNCTION set_posting_rule(p_event_type text, p_leg text, p_side text, p_account_code text, p_reason text, p_user uuid); Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON FUNCTION ledger.set_posting_rule(p_event_type text, p_leg text, p_side text, p_account_code text, p_reason text, p_user uuid) IS 'تنها مسیر تغییر نگاشت حساب. کلید قاعده (رویداد، مؤلفه، سمت) فقط پیدا می‌شود؛ تنها account_code نوشته می‌شود و نوع حساب باید یکی بماند. دلیل اجباری است و در audit_log با مقدار پیش و پس می‌نشیند.';


--
-- Name: upsert_account(text, text, text, text, text, text, boolean, uuid); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.upsert_account(p_code text, p_name text, p_level text, p_parent text, p_nature text, p_type text, p_is_postable boolean, p_user uuid) RETURNS ledger.account
    LANGUAGE plpgsql
    AS $_$
DECLARE
  v_old ledger.account%ROWTYPE;
  v_new ledger.account%ROWTYPE;
BEGIN
  IF p_user IS NULL THEN
    RAISE EXCEPTION 'کاربر عامل برای تغییر کدینگ حساب اجباری است.';
  END IF;
  PERFORM platform.set_actor(p_user);

  IF coalesce(btrim(p_code), '') = '' THEN
    RAISE EXCEPTION 'کد حساب نمی‌تواند خالی باشد.';
  END IF;
  IF p_code !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'کد حساب فقط رقم می‌پذیرد (دریافت‌شده: %).', p_code;
  END IF;
  IF coalesce(btrim(p_name), '') = '' THEN
    RAISE EXCEPTION 'نام حساب نمی‌تواند خالی باشد.';
  END IF;

  SELECT * INTO v_old FROM ledger.account WHERE code = p_code;

  -- تغییر ماهیت یا نوع حسابی که سند خورده، گزارش‌های گذشته را عوض
  -- می‌کند بدون اینکه سندی اصلاح شده باشد. جلویش گرفته می‌شود.
  IF FOUND AND (v_old.nature <> p_nature OR v_old.type <> p_type)
     AND EXISTS (SELECT 1 FROM ledger.journal_line WHERE account_code = p_code) THEN
    RAISE EXCEPTION
      'حساب % سند خورده است؛ ماهیت و نوعش دیگر عوض نمی‌شود. حساب تازه بسازید.',
      p_code;
  END IF;

  INSERT INTO ledger.account
    (code, parent_code, name, level, nature, type, is_postable)
  VALUES
    (p_code, p_parent, btrim(p_name), p_level, p_nature, p_type, coalesce(p_is_postable, false))
  ON CONFLICT (code) DO UPDATE
    SET parent_code = EXCLUDED.parent_code,
        name        = EXCLUDED.name,
        level       = EXCLUDED.level,
        nature      = EXCLUDED.nature,
        type        = EXCLUDED.type,
        is_postable = EXCLUDED.is_postable
  RETURNING * INTO v_new;

  PERFORM platform.audit(
    CASE WHEN v_old.code IS NULL THEN 'account.create' ELSE 'account.update' END,
    'ledger_account', p_code,
    jsonb_build_object(
      'before', CASE WHEN v_old.code IS NULL THEN NULL ELSE to_jsonb(v_old) END,
      'after',  to_jsonb(v_new)),
    p_user);

  RETURN v_new;
END $_$;


--
-- Name: audit(text, text, text, jsonb, uuid, text, jsonb); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.audit(p_action text, p_entity text, p_entity_id text, p_after jsonb DEFAULT NULL::jsonb, p_actor uuid DEFAULT NULL::uuid, p_reason text DEFAULT NULL::text, p_before jsonb DEFAULT NULL::jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE v_actor uuid; v_ip text; v_dev text; v_corr text;
BEGIN
  v_actor := coalesce(p_actor, platform.current_actor());
  IF v_actor IS NULL THEN
    RAISE EXCEPTION
      'ثبت حسابرسی بدون کاربر عامل مجاز نیست (عملیات %). platform.set_actor() فراخوانی نشده است.',
      p_action;
  END IF;
  v_ip   := nullif(current_setting('labelmod.ip', true), '');
  v_dev  := nullif(current_setting('labelmod.device', true), '');
  v_corr := nullif(current_setting('labelmod.correlation', true), '');

  INSERT INTO platform.audit_log
    (actor_id, action, entity, entity_id, before, after, ip, device, reason,
     correlation_id)
  VALUES
    (v_actor, p_action, p_entity, p_entity_id, p_before, p_after,
     v_ip::inet, v_dev, p_reason, v_corr);
END $$;


--
-- Name: FUNCTION audit(p_action text, p_entity text, p_entity_id text, p_after jsonb, p_actor uuid, p_reason text, p_before jsonb); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.audit(p_action text, p_entity text, p_entity_id text, p_after jsonb, p_actor uuid, p_reason text, p_before jsonb) IS 'ثبت حسابرسی. ip و device و correlation_id از زمینهٔ درخواست می‌آیند نه از امضا — پس مسیر تازه نمی‌تواند فراموششان کند.';


--
-- Name: audit_chain(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.audit_chain() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_prev text;
BEGIN
  -- زنجیره باید سریال باشد. بدون قفل، دو درج هم‌زمان همان prev_hash را
  -- می‌خوانند و زنجیره بی‌صدا دوشاخه می‌شود (مهاجرت ۰۰۳).
  PERFORM pg_advisory_xact_lock(hashtext('platform.audit_log')::bigint);

  SELECT hash INTO v_prev FROM platform.audit_log ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := v_prev;
  NEW.hash_version := 4;
  NEW.hash := platform.audit_hash(
    4::smallint, v_prev, NEW.at, NEW.actor_id, NEW.action,
    NEW.entity, NEW.entity_id, NEW.after, NEW.before, NEW.reason,
    NEW.correlation_id);
  RETURN NEW;
END $$;


--
-- Name: audit_content_matches(text, smallint, text, timestamp with time zone, uuid, text, text, text, jsonb, jsonb, text, text); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.audit_content_matches(p_hash text, p_version smallint, p_prev text, p_at timestamp with time zone, p_actor uuid, p_action text, p_entity text, p_id text, p_after jsonb, p_before jsonb, p_reason text, p_correlation text) RETURNS boolean
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public'
    SET "TimeZone" TO 'UTC'
    AS $$
DECLARE zone text;
BEGIN
 IF p_version NOT IN (1,2,3,4) OR p_hash IS NULL THEN RETURN false; END IF;
 IF p_hash=platform.audit_hash(p_version,p_prev,p_at,p_actor,p_action,p_entity,p_id,p_after,p_before,p_reason,p_correlation) THEN RETURN true; END IF;
 IF p_version=4 THEN RETURN false; END IF;
 -- Most legacy writers used the application zone. Check it before enumerating
 -- historical offsets, so a large existing audit trail remains cheap to verify.
 PERFORM set_config('TimeZone','Asia/Tehran',true);
 IF p_hash=platform.audit_hash(p_version,p_prev,p_at,p_actor,p_action,p_entity,p_id,p_after,p_before,p_reason,p_correlation) THEN RETURN true; END IF;
 -- Legacy formats serialized timestamptz using the writer's session zone.
 -- Try each distinct historical offset, not the reader's current zone. The
 -- instant and every originally hashed field still have to match exactly.
 FOR zone IN SELECT min(name) FROM pg_timezone_names
   GROUP BY (p_at AT TIME ZONE name)-(p_at AT TIME ZONE 'UTC')
 LOOP
   PERFORM set_config('TimeZone',zone,true);
   IF p_hash=platform.audit_hash(p_version,p_prev,p_at,p_actor,p_action,p_entity,p_id,p_after,p_before,p_reason,p_correlation) THEN RETURN true; END IF;
 END LOOP;
 RETURN false;
END $$;


--
-- Name: audit_hash(smallint, text, timestamp with time zone, uuid, text, text, text, jsonb, jsonb, text, text); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.audit_hash(p_version smallint, p_prev_hash text, p_at timestamp with time zone, p_actor_id uuid, p_action text, p_entity text, p_entity_id text, p_after jsonb, p_before jsonb, p_reason text, p_correlation text DEFAULT NULL::text) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'public'
    AS $$
  SELECT encode(digest(
    CASE
      -- نسخه ۱: همان فرمول تاریخی. دست‌نخورده می‌ماند، وگرنه هر سطر
      -- قبلی «دست‌کاری‌شده» گزارش می‌شد.
      WHEN p_version = 1 THEN
        coalesce(p_prev_hash, '') || p_at::text || coalesce(p_actor_id::text, '')
        || p_action || p_entity || coalesce(p_entity_id, '')
        || coalesce(p_after::text, '')
      -- نسخه ۲: به‌علاوهٔ «مقدار قبلی» و «دلیل» — همان دو میدانی که
      -- بی‌آن‌ها، جعلِ «قبلاً چه بود و چرا عوض شد» دیده نمی‌شد.
      WHEN p_version = 2 THEN
        coalesce(p_prev_hash, '') || p_at::text || coalesce(p_actor_id::text, '')
        || p_action || p_entity || coalesce(p_entity_id, '')
        || coalesce(p_after::text, '') || E'\x1f'
        || coalesce(p_before::text, '') || E'\x1f'
        || coalesce(p_reason, '')
      -- نسخه ۳: به‌علاوهٔ شناسهٔ پیگیری. بی آن، جعلِ «این تغییر از کدام
      -- درخواست آمد» دیده نمی‌شد — همان اشکال FND-017، یک میدان دیرتر.
      WHEN p_version IN (3,4) THEN
        coalesce(p_prev_hash, '') || CASE WHEN p_version=4 THEN to_char(p_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE p_at::text END || coalesce(p_actor_id::text, '')
        || p_action || p_entity || coalesce(p_entity_id, '')
        || coalesce(p_after::text, '') || E'\x1f'
        || coalesce(p_before::text, '') || E'\x1f'
        || coalesce(p_reason, '') || E'\x1f'
        || coalesce(p_correlation, '')
    END, 'sha256'), 'hex');
$$;


--
-- Name: FUNCTION audit_hash(p_version smallint, p_prev_hash text, p_at timestamp with time zone, p_actor_id uuid, p_action text, p_entity text, p_entity_id text, p_after jsonb, p_before jsonb, p_reason text, p_correlation text); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.audit_hash(p_version smallint, p_prev_hash text, p_at timestamp with time zone, p_actor_id uuid, p_action text, p_entity text, p_entity_id text, p_after jsonb, p_before jsonb, p_reason text, p_correlation text) IS 'تنها تعریف فرمول هش حسابرسی. سه نسخه: ۱ تاریخی، ۲ با before/reason، ۳ با شناسهٔ پیگیری. نسخه‌های قدیمی هرگز عوض نمی‌شوند.';


--
-- Name: audit_no_change(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.audit_no_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'audit_log فقط قابل درج است و تغییر یا حذف نمی‌پذیرد';
END $$;


--
-- Name: backup_event_immutable(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.backup_event_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'سابقهٔ بکاپ تغییرناپذیر است';
END $$;


--
-- Name: business_date(timestamp with time zone); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.business_date(p_at timestamp with time zone DEFAULT now()) RETURNS date
    LANGUAGE sql STABLE
    AS $$
  SELECT (p_at AT TIME ZONE platform.setting_text('platform.timezone', 'Asia/Tehran'))::date;
$$;


--
-- Name: FUNCTION business_date(p_at timestamp with time zone); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.business_date(p_at timestamp with time zone) IS 'تاریخ کاری در منطقه زمانی کسب‌وکار (platform.timezone). تنها تعریف «امروز» در سیستم.';


--
-- Name: business_day_start(date); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.business_day_start(p_day date) RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    AS $$
  SELECT p_day::timestamp AT TIME ZONE
         platform.setting_text('platform.timezone', 'Asia/Tehran');
$$;


--
-- Name: FUNCTION business_day_start(p_day date); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.business_day_start(p_day date) IS 'لحظه آغاز یک روز کاری در منطقه زمانی کسب‌وکار. مرز بازه هر گزارشی که روی timestamptz فیلتر می‌کند باید از اینجا بیاید.';


--
-- Name: business_hour(timestamp with time zone); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.business_hour(p_at timestamp with time zone DEFAULT now()) RETURNS smallint
    LANGUAGE sql STABLE
    AS $$
  SELECT extract(hour FROM
           (p_at AT TIME ZONE platform.setting_text('platform.timezone', 'Asia/Tehran'))
         )::smallint;
$$;


--
-- Name: FUNCTION business_hour(p_at timestamp with time zone); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.business_hour(p_at timestamp with time zone) IS 'ساعت (۰ تا ۲۳) در منطقه زمانی کسب‌وکار. همان قاعده platform.business_date، یک پله ریزتر.';


--
-- Name: capture_invoice_sms(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.capture_invoice_sms() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF pg_input_is_valid(NEW.payload->>'invoice_id','uuid') THEN
    WITH decision AS MATERIALIZED (
      SELECT i.id, platform.receipt_sms_block(i) AS blocked,
        CASE WHEN platform.setting_bool('notify.webhook_enabled',false)
          AND btrim(platform.setting_text('notify.webhook_url',''))<>''
        THEN platform.receipt_sms_block(i,true) IS NULL ELSE false END AS hook
      FROM sales.invoice i
      WHERE i.id=(NEW.payload->>'invoice_id')::uuid
    ), captured AS (
      INSERT INTO platform.invoice_sms_dispatch(invoice_id,state,reason,provider,webhook_pending)
      SELECT id,CASE WHEN blocked IS NULL THEN 'pending' ELSE 'skipped' END,
        blocked,platform.setting_text('notify.sms_provider','log'),hook FROM decision
      ON CONFLICT (invoice_id) DO NOTHING RETURNING invoice_id,webhook_pending
    )
    INSERT INTO platform.outbox_message(topic,payload)
    SELECT 'invoice.webhook',jsonb_build_object('invoice_id',invoice_id)
      FROM captured WHERE webhook_pending;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: claim_outbox(integer, text, integer, text[], text[]); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.claim_outbox(p_limit integer DEFAULT 20, p_worker text DEFAULT NULL::text, p_lease_seconds integer DEFAULT 120, p_topics text[] DEFAULT NULL::text[], p_exclude text[] DEFAULT NULL::text[]) RETURNS TABLE(id bigint, topic text, payload jsonb, attempts integer, claim_token uuid)
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION 'اندازهٔ دستهٔ Outbox باید بین ۱ و ۲۰۰ باشد: %', p_limit;
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'مهلت اجارهٔ Outbox باید بین ۳۰ و ۳۶۰۰ ثانیه باشد: %', p_lease_seconds;
  END IF;
  IF p_topics IS NOT NULL AND p_exclude IS NOT NULL THEN
    RAISE EXCEPTION 'فهرست موضوع و فهرست استثنا با هم مبهم است؛ فقط یکی را بدهید';
  END IF;
  IF p_topics IS NOT NULL AND cardinality(p_topics) = 0 THEN
    RAISE EXCEPTION 'فهرست موضوع خالی است؛ این Worker هیچ پیامی برنمی‌دارد';
  END IF;

  RETURN QUERY
  UPDATE platform.outbox_message m
     SET status          = 'sending',
         attempts        = m.attempts + 1,
         claimed_by      = p_worker,
         claim_token     = gen_random_uuid(),
         next_attempt_at = now() + make_interval(secs => p_lease_seconds)
   WHERE m.id IN (
     SELECT c.id
       FROM platform.outbox_message c
      WHERE c.status IN ('pending','sending')
        AND c.next_attempt_at <= now()
        AND (p_topics  IS NULL OR c.topic = ANY(p_topics))
        AND (p_exclude IS NULL OR NOT (c.topic = ANY(p_exclude)))
      ORDER BY c.next_attempt_at, c.id
      LIMIT p_limit
        FOR UPDATE SKIP LOCKED
   )
  RETURNING m.id, m.topic, m.payload, m.attempts, m.claim_token;
END $$;


--
-- Name: FUNCTION claim_outbox(p_limit integer, p_worker text, p_lease_seconds integer, p_topics text[], p_exclude text[]); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.claim_outbox(p_limit integer, p_worker text, p_lease_seconds integer, p_topics text[], p_exclude text[]) IS 'برداشتن پیام‌های سررسیدشده با اجاره و توکن تازه. topics و exclude دو نیمهٔ یک تقسیم کامل‌اند. تحویل «حداقل یک بار» — Handler باید Idempotent باشد.';


--
-- Name: complete_outbox(bigint, uuid); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.complete_outbox(p_id bigint, p_token uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_n int;
BEGIN
  UPDATE platform.outbox_message
     SET status = 'sent', sent_at = now(), last_error = NULL, claim_token = NULL
   WHERE id = p_id
     AND status = 'sending'
     AND claim_token = p_token;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n = 1;
END $$;


--
-- Name: FUNCTION complete_outbox(p_id bigint, p_token uuid); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.complete_outbox(p_id bigint, p_token uuid) IS 'پایان موفق فقط برای دارندهٔ توکن جاری. false یعنی اجاره از دست رفته و هیچ سطری تغییر نکرد.';


--
-- Name: current_actor(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.current_actor() RETURNS uuid
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE v text;
BEGIN
  v := current_setting('labelmod.actor_id', true);
  IF v IS NULL OR v = '' THEN RETURN NULL; END IF;
  RETURN v::uuid;
END $$;


--
-- Name: enqueue_health_alerts(date); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.enqueue_health_alerts(p_today date DEFAULT platform.business_date()) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_count int;
  v_codes jsonb;
BEGIN
  -- کلید اصلی خاموش → هیچ پیامی ساخته نمی‌شود. ساختن و بعد بستنشان با
  -- «خاموش است» هم کار می‌کرد، ولی صف را بی‌دلیل پر می‌کرد.
  IF NOT coalesce((SELECT value FROM platform.setting
                    WHERE key = 'notify.health_alerts')::text::boolean, false) THEN
    RETURN 0;
  END IF;

  SELECT coalesce(value, '[]'::jsonb) INTO v_codes
    FROM platform.setting WHERE key = 'notify.health_alert_codes';

  WITH live AS (
    SELECT a.* FROM platform.health_alerts() a
     WHERE a.n > 0
       AND v_codes ? a.code
  ), fresh AS (
    SELECT live.* FROM live
     WHERE NOT EXISTS (
       SELECT 1 FROM platform.outbox_message m
        WHERE m.topic = 'health.alert'
          AND m.payload->>'code' = live.code
          AND m.payload->>'business_date' = p_today::text
     )
  ), ins AS (
    INSERT INTO platform.outbox_message (topic, payload)
    SELECT 'health.alert',
           jsonb_build_object(
             'code',          f.code,
             'business_date', p_today,
             'severity',      f.severity,
             'title',         f.title,
             'count',         f.n,
             'detail',        f.detail)
      FROM fresh f
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM ins;

  RETURN v_count;
END $$;


--
-- Name: FUNCTION enqueue_health_alerts(p_today date); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.enqueue_health_alerts(p_today date) IS 'یک پیام هشدار به‌ازای هر زنگِ روشن، حداکثر یک بار در هر روز کاری. کلید یکتایی (کد زنگ، روز کاری) در payload است. کلید خاموش یعنی هیچ پیامی.';


--
-- Name: enqueue_web_push(text, jsonb); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.enqueue_web_push(p_topic text, p_payload jsonb) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'platform', 'catalog'
    AS $_$
DECLARE
  v_id      bigint;
  v_var     text := p_payload->>'variationId';
  v_uuid    uuid;
  v_payload jsonb;
BEGIN
  -- ── موضوع: فهرست بسته ──────────────────────────────────────────
  IF p_topic IS NULL OR p_topic NOT IN ('web.stock_push', 'web.price_push') THEN
    RAISE EXCEPTION 'موضوع «%» از صف Push سایت ساخته نمی‌شود.', coalesce(p_topic, '‹تهی›');
  END IF;

  -- ── شناسهٔ تنوع: موجود، uuid، و واقعاً در کاتالوگ ───────────────
  IF v_var IS NULL THEN
    RAISE EXCEPTION 'پیام Push بدون variationId ساخته نمی‌شود.';
  END IF;

  BEGIN
    v_uuid := v_var::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'variationId «%» یک شناسهٔ معتبر نیست.', v_var;
  END;

  IF NOT EXISTS (SELECT 1 FROM catalog.variation WHERE id = v_uuid) THEN
    RAISE EXCEPTION 'تنوع با شناسهٔ % وجود ندارد؛ پیام Push ساخته نمی‌شود.', v_uuid;
  END IF;

  -- ── شکل Payload، به‌ازای هر موضوع ───────────────────────────────
  IF p_topic = 'web.stock_push' THEN
    -- ⚠️ `IS DISTINCT FROM` اجباری است: کلیدِ **نبوده** را
    --    `jsonb_typeof` با NULL جواب می‌دهد و `NULL <> 'number'` خودش
    --    NULL است، پس `IF` شلیک نمی‌کرد. نسخهٔ اول همین را داشت و
    --    Payload بی `onHand` بی‌صدا از نگهبان رد می‌شد.
    IF jsonb_typeof(p_payload->'onHand') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Push موجودی باید onHand عددی داشته باشد.';
    END IF;
    IF (p_payload->>'onHand')::numeric < 0 THEN
      RAISE EXCEPTION 'onHand منفی به سایت فرستاده نمی‌شود.';
    END IF;
  ELSE
    -- قیمت: `null` یعنی «قیمت ندارد» و مجاز است؛ عدد **نه** — پول در
    -- JSON رشته است و نوشتنش به‌شکل number دقت را از دست می‌دهد.
    IF NOT p_payload ? 'priceRial' THEN
      RAISE EXCEPTION 'Push قیمت باید کلید priceRial داشته باشد.';
    END IF;
    IF coalesce(jsonb_typeof(p_payload->'priceRial'), '‹نبود›')
         NOT IN ('null', 'string') THEN
      RAISE EXCEPTION 'priceRial باید رشته یا null باشد، نه %.',
                      coalesce(jsonb_typeof(p_payload->'priceRial'), '‹نبود›');
    END IF;
    IF p_payload->>'priceRial' IS NOT NULL
       AND p_payload->>'priceRial' !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'priceRial «%» یک مبلغ ریالی صحیح نیست.', p_payload->>'priceRial';
    END IF;
  END IF;

  -- ── نسخه: فقط از دنباله ────────────────────────────────────────
  v_payload := p_payload || jsonb_build_object(
                 'version', nextval('platform.web_push_version'));

  INSERT INTO platform.outbox_message (topic, payload)
  VALUES (p_topic, v_payload)
  ON CONFLICT (topic, (payload->>'variationId'))
    WHERE status = 'pending' AND payload ? 'variationId'
  DO UPDATE SET
        payload         = EXCLUDED.payload,
        attempts        = 0,
        next_attempt_at = now(),
        last_error      = NULL
  RETURNING id INTO v_id;

  RETURN v_id;
END $_$;


--
-- Name: FUNCTION enqueue_web_push(p_topic text, p_payload jsonb); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.enqueue_web_push(p_topic text, p_payload jsonb) IS 'صف Push سایت — موضوع بسته، Payload سنجیده، نسخه از دنبالهٔ platform.web_push_version.';


--
-- Name: fail_outbox(bigint, uuid, text, integer, boolean, integer, double precision); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.fail_outbox(p_id bigint, p_token uuid, p_error text, p_max_attempts integer DEFAULT 8, p_permanent boolean DEFAULT false, p_retry_after_seconds integer DEFAULT NULL::integer, p_jitter double precision DEFAULT NULL::double precision) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_row    platform.outbox_message;
  v_delay  interval;
  v_status text;
  v_jitter double precision := coalesce(p_jitter, random());
BEGIN
  IF p_retry_after_seconds IS NOT NULL
     AND (p_retry_after_seconds < 0 OR p_retry_after_seconds > 86400) THEN
    RAISE EXCEPTION 'Retry-After باید بین ۰ و ۸۶۴۰۰ ثانیه باشد: %', p_retry_after_seconds;
  END IF;
  IF v_jitter < 0 OR v_jitter > 1 THEN
    RAISE EXCEPTION 'لرزش Backoff باید بین ۰ و ۱ باشد: %', v_jitter;
  END IF;

  SELECT * INTO v_row FROM platform.outbox_message WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'پیام Outbox یافت نشد: %', p_id;
  END IF;
  -- مالکِ کهنه هیچ‌چیز را عوض نمی‌کند: نه وضعیت، نه خطا، نه زمان.
  -- ⚠️ توکن تهی هرگز مالک نیست: سطرِ `sending` برداشته‌شده پیش از ۱۰۰ هم
  --    توکن تهی دارد و `IS DISTINCT FROM` آن دو را «برابر» می‌دید.
  IF p_token IS NULL OR v_row.status <> 'sending'
     OR v_row.claim_token IS DISTINCT FROM p_token THEN
    RETURN 'lost';
  END IF;

  IF p_permanent OR v_row.attempts >= p_max_attempts THEN
    v_status := 'dead';
    v_delay  := interval '0';
  ELSE
    v_status := 'pending';
    -- همان Backoff ۰۳۱: ۱، ۲، ۴ … دقیقه با سقف یک ساعت، سپس لرزش رو به بالا.
    -- Retry-After **بیرون** از سقف می‌نشیند: کفِ واقعی است، نه پیشنهادی که
    -- سقف ما بتواند کوتاهش کند.
    v_delay := greatest(
      least(make_interval(mins => (2 ^ least(v_row.attempts - 1, 10))::int), interval '1 hour')
        * (1 + 0.2 * v_jitter),
      make_interval(secs => coalesce(p_retry_after_seconds, 0))
    );
  END IF;

  UPDATE platform.outbox_message
     SET status          = v_status,
         last_error      = left(p_error, 1000),
         next_attempt_at = now() + v_delay,
         claim_token     = NULL
   WHERE id = p_id;

  RETURN v_status;
END $$;


--
-- Name: FUNCTION fail_outbox(p_id bigint, p_token uuid, p_error text, p_max_attempts integer, p_permanent boolean, p_retry_after_seconds integer, p_jitter double precision); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.fail_outbox(p_id bigint, p_token uuid, p_error text, p_max_attempts integer, p_permanent boolean, p_retry_after_seconds integer, p_jitter double precision) IS 'شکست ارسال فقط برای دارندهٔ توکن: Backoff نمایی با سقف یک ساعت و لرزش ۰ تا ۲۰٪ رو به بالا؛ Retry-After سنجیده کفِ واقعی است و کوتاه نمی‌شود. تا سقف تلاش، سپس نامه مرده. «lost» یعنی اجاره از دست رفته و هیچ سطری تغییر نکرد.';


--
-- Name: has_control_chars(text); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.has_control_chars(p_text text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT coalesce(p_text, '') ~ (
    '[' || chr(1)    || '-' || chr(31)                       -- C0
        || chr(127)  || '-' || chr(159)                      -- DEL + C1
        || chr(8206) || chr(8207)                            -- LRM, RLM
        || chr(8234) || '-' || chr(8238)                     -- LRE..RLO
        || chr(8294) || '-' || chr(8297)                     -- ایزوله‌های جهت
        || ']');
$$;


--
-- Name: FUNCTION has_control_chars(p_text text); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.has_control_chars(p_text text) IS 'نویسه کنترلی یا جهت‌دهی دوطرفه دارد؟ همان تعریف apps/api/src/lib/text.ts.';


--
-- Name: health_alerts(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.health_alerts() RETURNS TABLE(code text, severity text, title text, n bigint, detail text)
    LANGUAGE sql STABLE
    AS $$
  -- درآمدی که به دفتر نرفته — فقط روزهای گذشته.
  SELECT 'unposted_revenue', 'critical', 'درآمد ثبت‌نشده در دفتر',
         count(*)::bigint,
         'قدیمی‌ترین: ' || coalesce(min(business_date)::text, '—')
    FROM sales.unposted_revenue
   WHERE business_date < platform.business_date()

  UNION ALL
  -- پیامی که هرگز نرفت.
  SELECT 'outbox_dead', 'warn', 'پیام‌های نرفته',
         count(*)::bigint,
         coalesce(string_agg(DISTINCT topic, '، '), '—')
    FROM platform.outbox_dead

  UNION ALL
  -- مانده انبار با جمع حرکت‌ها نمی‌خواند.
  SELECT 'stock_mismatch', 'critical', 'مغایرت مانده انبار با حرکت‌ها',
         count(*)::bigint, '—'
    FROM inventory.balance_check
   WHERE qty_diff <> 0 OR value_diff <> 0

  UNION ALL
  -- حساب موجودی کالا در دفتر با ارزش واقعی انبار نمی‌خواند.
  SELECT 'ledger_divergence', 'critical', 'واگرایی دفتر با ارزش انبار',
         count(*)::bigint,
         coalesce(max(to_char(diff, 'FM999999999999999')), '—')
    FROM inventory.ledger_check
   WHERE diff <> 0

  UNION ALL
  -- سطر سندی که به شخص ناموجود اشاره می‌کند.
  SELECT 'party_orphan', 'critical', 'سطر سند با شخص ناموجود',
         count(*)::bigint,
         coalesce(string_agg(DISTINCT problem, '، '), '—')
    FROM ledger.party_check

  UNION ALL
  -- دست‌کاری یا گسست در زنجیره حسابرسی.
  SELECT 'audit_tamper', 'critical', 'دست‌کاری در دفتر حسابرسی',
         count(*)::bigint,
         coalesce(string_agg(DISTINCT problem, '، '), '—')
    FROM platform.recent_audit_problems()

  UNION ALL
  -- تمرین بازیابی عقب افتاده. اینجا «تعداد» معنا ندارد، پس ۰ یا ۱.
  SELECT 'restore_drill', 'warn', 'تمرین بازیابی بکاپ',
         (SELECT count(*)::bigint FROM platform.restore_drill_status
           WHERE status IN ('never','overdue')),
         (SELECT coalesce(status, '—') FROM platform.restore_drill_status)

  UNION ALL
  -- چک سررسیدشده یا نزدیک.
  SELECT 'cheque_due', 'warn', 'چک سررسیدشده یا نزدیک',
         count(*)::bigint,
         coalesce(min(due_on)::text, '—')
    FROM treasury.cheque_due
   WHERE urgency <> 'future'

  UNION ALL
  -- سال مالی بعد تعریف نشده: روز بعد از آخرین روز، هیچ سندی ثبت نمی‌شود.
  SELECT 'fiscal_year_ending', r.severity, 'سال مالی بعد تعریف نشده است', r.n, r.detail
    FROM ledger.fiscal_year_runway(platform.business_date()) r

  UNION ALL
  -- پرداخت کارت‌خوان/درگاه که دو روز پس از موعد تسویه هنوز تسویه نشده: پایانهٔ
  -- تعریف‌نشده یا مبهم، تسویهٔ خودکار خاموش یا ناموفق (مهاجرت ۱۲۱).
  SELECT 'unsettled_terminal', 'warn', 'پرداخت کارتی یا درگاهی تسویه‌نشده',
         count(*)::bigint,
         coalesce('قدیمی‌ترین: ' || min(x.day)::text, '—')
    FROM (SELECT platform.business_date(p.occurred_at) AS day, a.settlement_days AS sd
            FROM treasury.payment p
            JOIN treasury.payment_method m ON m.code = p.method_code
            LEFT JOIN treasury.account a ON a.id = p.account_id
           WHERE m.kind IN ('card_reader','gateway') AND p.status = 'succeeded'
             AND (p.settlement_id IS NULL OR EXISTS (SELECT FROM treasury.settlement st
               WHERE st.id=p.settlement_id AND st.requires_deposit AND st.status='draft'))) x
   WHERE x.day < platform.business_date() - coalesce(x.sd, 0) - 2

  UNION ALL
  -- بکاپ موفقی در مهلت ساخته نشده (مهاجرت ۱۲۲). «هرگز» هم همین است.
  SELECT 'backup_stale', 'critical', 'بکاپ تازه‌ای ساخته نشده است',
         (s.backup_state <> 'ok')::int::bigint,
         CASE s.backup_state WHEN 'never' THEN 'هیچ بکاپی ثبت نشده'
              ELSE 'آخرین: ' || platform.business_date(s.last_created_at)::text END
    FROM platform.backup_status s

  UNION ALL
  -- نسخهٔ بیرون از سرور: کسی در مهلت بکاپ را از پنل دانلود نکرده (مهاجرت ۱۲۲).
  SELECT 'backup_offsite_stale', 'warn', 'نسخهٔ بیرون از سرور قدیمی است',
         (s.offsite_state <> 'ok')::int::bigint,
         CASE s.offsite_state WHEN 'never' THEN 'هیچ بکاپی دانلود نشده'
              ELSE 'آخرین دانلود: ' || platform.business_date(s.last_downloaded_at)::text END
    FROM platform.backup_status s

  UNION ALL
  -- پرداخت «در انتظار/نامعلوم» که بیش از یک ساعت مانده، به‌علاوهٔ قصد درگاهی
  -- که آخرین رویدادش «نامعلوم» است. هیچ‌کدام خودکار حل نمی‌شوند (مهاجرت ۱۲۲).
  SELECT 'payment_unresolved', 'warn', 'پرداخت بلاتکلیف منتظر بررسی',
         count(*)::bigint,
         coalesce('قدیمی‌ترین: ' || platform.business_date(min(x.at))::text, '—')
    FROM (SELECT p.occurred_at AS at
            FROM treasury.payment p
           WHERE p.status IN ('pending','unknown')
             AND p.occurred_at < clock_timestamp() - interval '1 hour'
          UNION ALL
          SELECT e.created_at
            FROM (SELECT DISTINCT ON (intent_id) intent_id, state, created_at
                    FROM sales.provider_intent_event
                   ORDER BY intent_id, version DESC) e
           WHERE e.state = 'unknown'
             AND e.created_at < clock_timestamp() - interval '1 hour') x
$$;


--
-- Name: FUNCTION health_alerts(); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.health_alerts() IS 'هشت زنگ خطر سیستم در یک جا. سه مصرف‌کننده: صفحه سلامت، تولیدکننده هشدار، و deploy.sh status. «درآمد ثبت‌نشده» فقط روزهای گذشته را می‌شمارد — امروز باز بودنش درست است.';


--
-- Name: mark_test_sms(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.mark_test_sms() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF platform.setting_text('notify.sms_provider','log')='log' THEN
    NEW.payload := NEW.payload || '{"sms_test_mode":true}'::jsonb;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: next_document_no(uuid, text, smallint); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.next_document_no(p_branch uuid, p_doc_type text, p_fiscal_year smallint) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE v_no bigint; v_prefix text;
BEGIN
  UPDATE platform.document_counter
     SET last_no = last_no + 1
   WHERE branch_id = p_branch AND doc_type = p_doc_type AND fiscal_year = p_fiscal_year
  RETURNING last_no, prefix INTO v_no, v_prefix;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'شمارنده سند برای (%/%/%) تعریف نشده است',
      p_branch, p_doc_type, p_fiscal_year;
  END IF;

  RETURN v_prefix || lpad(v_no::text, 6, '0');
END $$;


--
-- Name: outbox_correlation(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.outbox_correlation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- مقدار صریح برنده است: اگر روزی کسی پیامی را عمداً به شناسهٔ دیگری
  -- نسبت داد، Trigger رویش نمی‌نویسد.
  IF NEW.correlation_id IS NULL THEN
    NEW.correlation_id := nullif(current_setting('labelmod.correlation', true), '');
  END IF;
  RETURN NEW;
END $$;


--
-- Name: FUNCTION outbox_correlation(); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.outbox_correlation() IS 'شناسهٔ پیگیری را از زمینهٔ درخواست روی پیام تازه می‌نشاند. بیرون از HTTP NULL می‌ماند.';


--
-- Name: uuid_v7(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.uuid_v7() RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  ts_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  b bytea := gen_random_bytes(10);
BEGIN
  RETURN encode(
    set_byte(
      set_byte(
        substring(int8send(ts_ms) from 3 for 6) || b,
        6, (get_byte(b, 0) & 15) | 112),        -- version 7
      8, (get_byte(b, 2) & 63) | 128)           -- variant
  , 'hex')::uuid;
END $$;


--
-- Name: invoice; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.invoice (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    shift_id uuid,
    customer_id uuid,
    channel text DEFAULT 'pos'::text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    gross_amount platform.money DEFAULT 0 NOT NULL,
    discount_amount platform.money DEFAULT 0 NOT NULL,
    net_amount platform.money DEFAULT 0 NOT NULL,
    tax_amount platform.money DEFAULT 0 NOT NULL,
    shipping_amount platform.money DEFAULT 0 NOT NULL,
    payable_amount platform.money DEFAULT 0 NOT NULL,
    paid_amount platform.money DEFAULT 0 NOT NULL,
    cogs_amount platform.money DEFAULT 0 NOT NULL,
    tax_invoice_uid text,
    tax_memory_id text,
    tax_pattern text,
    tax_status text DEFAULT 'not_applicable'::text NOT NULL,
    client_event_id text,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    finalized_at timestamp with time zone,
    created_by uuid,
    note text,
    posting_batch_id uuid,
    public_token text,
    recipient_id uuid,
    finalized_by uuid,
    last_activity_at timestamp with time zone,
    receipt_customer_name text,
    seller_id uuid,
    public_token_issued_at timestamp with time zone,
    CONSTRAINT invoice_channel_check CHECK ((channel = ANY (ARRAY['pos'::text, 'web'::text, 'phone'::text, 'instagram'::text]))),
    CONSTRAINT invoice_recipient_not_self CHECK (((recipient_id IS NULL) OR (recipient_id IS DISTINCT FROM customer_id))),
    CONSTRAINT invoice_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'confirmed'::text, 'partially_paid'::text, 'paid'::text, 'finalized'::text, 'partially_returned'::text, 'returned'::text, 'cancelled'::text]))),
    CONSTRAINT invoice_tax_status_check CHECK ((tax_status = ANY (ARRAY['not_applicable'::text, 'pending'::text, 'sent'::text, 'confirmed'::text, 'rejected'::text])))
);


--
-- Name: COLUMN invoice.recipient_id; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.invoice.recipient_id IS 'گیرنده، وقتی خرید برای دیگری است. NULL یعنی خریدار خودش گیرنده است.';


--
-- Name: receipt_sms_block(sales.invoice, boolean); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.receipt_sms_block(i sales.invoice, for_hook boolean DEFAULT false) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE
    WHEN i.customer_id IS NULL THEN 'فاکتور بدون مشتری است'
    WHEN i.status NOT IN ('paid','finalized') THEN 'وضعیت فاکتور تغییر کرده است'
    WHEN NOT for_hook AND NOT platform.setting_bool('notify.sms_enabled',false) THEN 'ارسال پیامک فروشگاه خاموش است'
    WHEN NOT for_hook AND NOT platform.setting_bool('notify.invoice_sms',false) THEN 'ارسال پیامک فاکتور خاموش است'
    WHEN NOT platform.setting_bool('notify.customer_receipts',true) THEN 'دریافت رسید برای همه خاموش است'
    WHEN NOT EXISTS (SELECT FROM sales.customer c WHERE c.id=i.customer_id
                      AND c.mobile_normalized IS NOT NULL AND coalesce(c.receipt_preference,true))
      THEN 'دریافت رسید مشتری خاموش است یا موبایل ندارد'
    WHEN i.channel='web' AND NOT platform.setting_bool('notify.accounting_web_receipt',false)
      THEN 'ارسال رسید خرید سایت از حسابداری خاموش است'
    WHEN i.payable_amount > sales.exchange_in(i.id) + sales.receipt_allocated(i.id) + coalesce((
      SELECT sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END)
        FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
       WHERE p.invoice_id=i.id AND m.kind<>'credit'
         AND p.status IN ('succeeded','settled','reconciled')),0)
      THEN 'فاکتور کامل تسویه نشده است'
  END
$$;


--
-- Name: recent_audit_problems(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.recent_audit_problems() RETURNS TABLE(problem text)
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE checkpoint platform.audit_checkpoint%ROWTYPE;
BEGIN
  SELECT cp.* INTO checkpoint
  FROM platform.audit_checkpoint cp
  JOIN platform.audit_log a ON a.id=cp.last_id AND a.hash=cp.last_hash
  WHERE cp.verified_at >= statement_timestamp()-interval '25 hours';
  IF NOT FOUND THEN
    RETURN QUERY SELECT ac.problem FROM platform.audit_check ac;
    RETURN;
  END IF;
  RETURN QUERY
  WITH recent AS (
    SELECT a.*, lag(a.hash,1,checkpoint.last_hash) OVER (ORDER BY a.id) AS expected_prev
    FROM platform.audit_log a WHERE a.id>checkpoint.last_id
  )
  SELECT CASE WHEN r.prev_hash IS DISTINCT FROM r.expected_prev THEN 'broken_link' ELSE 'content_changed' END
  FROM recent r WHERE r.prev_hash IS DISTINCT FROM r.expected_prev OR NOT
    platform.audit_content_matches(r.hash,r.hash_version,r.prev_hash,r.at,r.actor_id,
      r.action,r.entity,r.entity_id,r.after,r.before,r.reason,r.correlation_id);
END $$;


--
-- Name: record_backup_event(text, text, text, bigint, text, uuid); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.record_backup_event(p_kind text, p_source text, p_ref text, p_bytes bigint DEFAULT NULL::bigint, p_sha256 text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO platform.backup_event (kind, source, backup_ref, backup_bytes, sha256, actor_id)
  VALUES (p_kind, p_source, btrim(p_ref), p_bytes, lower(p_sha256), p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;


--
-- Name: FUNCTION record_backup_event(p_kind text, p_source text, p_ref text, p_bytes bigint, p_sha256 text, p_actor uuid); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.record_backup_event(p_kind text, p_source text, p_ref text, p_bytes bigint, p_sha256 text, p_actor uuid) IS 'ثبت ساخت یا دانلود بکاپ. فقط زمان‌بند و سرویس مستقل بکاپ (نقش مالک) صدایش می‌زنند.';


--
-- Name: record_restore_drill(text, boolean, integer, bigint, text, uuid); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.record_restore_drill(p_backup_file text, p_ok boolean, p_checks integer DEFAULT 0, p_bytes bigint DEFAULT NULL::bigint, p_note text DEFAULT NULL::text, p_user uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE v_id uuid;
BEGIN
  IF coalesce(btrim(p_backup_file), '') = '' THEN
    RAISE EXCEPTION 'نام فایل بکاپ لازم است';
  END IF;

  INSERT INTO platform.restore_drill
    (backup_file, ok, checks_passed, backup_bytes, note, performed_by)
  VALUES (p_backup_file, p_ok, p_checks, p_bytes, p_note, p_user)
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;


--
-- Name: FUNCTION record_restore_drill(p_backup_file text, p_ok boolean, p_checks integer, p_bytes bigint, p_note text, p_user uuid); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.record_restore_drill(p_backup_file text, p_ok boolean, p_checks integer, p_bytes bigint, p_note text, p_user uuid) IS 'ثبت یک تمرین بازیابی. تنها راه نوشتن در platform.restore_drill.';


--
-- Name: refresh_audit_checkpoint(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.refresh_audit_checkpoint() RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  LOCK TABLE platform.audit_checkpoint IN SHARE ROW EXCLUSIVE MODE;
  DELETE FROM platform.audit_checkpoint;
  INSERT INTO platform.audit_checkpoint(last_id,last_hash,verified_at)
  SELECT id,hash,statement_timestamp() FROM platform.audit_log
  WHERE NOT EXISTS (SELECT FROM platform.audit_check)
  ORDER BY id DESC LIMIT 1;
END $$;


--
-- Name: renew_outbox(bigint, uuid, integer); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.renew_outbox(p_id bigint, p_token uuid, p_lease_seconds integer DEFAULT 120) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_n int;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'مهلت اجارهٔ Outbox باید بین ۳۰ و ۳۶۰۰ ثانیه باشد: %', p_lease_seconds;
  END IF;
  UPDATE platform.outbox_message
     SET next_attempt_at = now() + make_interval(secs => p_lease_seconds)
   WHERE id = p_id
     AND status = 'sending'
     AND claim_token = p_token;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n = 1;
END $$;


--
-- Name: FUNCTION renew_outbox(p_id bigint, p_token uuid, p_lease_seconds integer); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.renew_outbox(p_id bigint, p_token uuid, p_lease_seconds integer) IS 'تمدید اجاره پیش از ارسال هر پیام، فقط برای دارندهٔ توکن جاری. false یعنی پیام مال Worker دیگری است و نباید فرستاده شود.';


--
-- Name: outbox_message; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.outbox_message (
    id bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    topic text NOT NULL,
    payload jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error text,
    sent_at timestamp with time zone,
    claimed_by text,
    correlation_id text,
    claim_token uuid,
    CONSTRAINT outbox_message_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'dead'::text])))
);


--
-- Name: COLUMN outbox_message.correlation_id; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON COLUMN platform.outbox_message.correlation_id IS 'شناسهٔ درخواستی که این پیام را ساخت — پیوند Worker به درخواست سازنده.';


--
-- Name: COLUMN outbox_message.claim_token; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON COLUMN platform.outbox_message.claim_token IS 'توکن اجارهٔ جاری؛ در هر برداشت تازه ساخته و در بستن پاک می‌شود. فقط دارندهٔ همین توکن می‌تواند پیام را ببندد یا تمدید کند.';


--
-- Name: requeue_dead_letter(bigint, text, uuid); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.requeue_dead_letter(p_id bigint, p_reason text, p_user uuid) RETURNS platform.outbox_message
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_msg platform.outbox_message;
  -- ⚠️ جدا نگه داشته می‌شود چون `RETURNING * INTO v_msg` سطر تازه را
  --    رویش می‌نویسد و «چرا مرده بود» از دست می‌رفت.
  v_died  text;
  v_tries int;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'اجرای مجدد پیام بدون ثبت دلیل ممکن نیست';
  END IF;

  -- قفل سطر: Worker ممکن است همین لحظه در حال برداشتن صف باشد.
  SELECT * INTO v_msg FROM platform.outbox_message
   WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'پیام Outbox با شناسه % وجود ندارد', p_id;
  END IF;

  -- فقط نامهٔ مرده. روی `sent` یعنی ارسال دوباره به مشتری، و روی
  -- `pending`/`sending` یعنی دست‌کاری در صفی که دارد کار می‌کند.
  IF v_msg.status <> 'dead' THEN
    RAISE EXCEPTION
      'فقط پیامِ مرده اجرای مجدد می‌شود؛ وضعیت این پیام % است', v_msg.status;
  END IF;

  v_died  := v_msg.last_error;
  v_tries := v_msg.attempts;

  UPDATE platform.outbox_message
     SET status          = 'pending',
         -- بی این صفرکردن، اولین شکستِ بعدی همان لحظه پیام را دوباره
         -- می‌کشت: `fail_outbox` روی `attempts >= max_attempts`.
         attempts        = 0,
         last_error      = NULL,
         claimed_by      = NULL,
         next_attempt_at = now()
   WHERE id = p_id
   RETURNING * INTO v_msg;

  PERFORM platform.audit(
    'outbox.requeue',
    'outbox_message',
    p_id::text,
    jsonb_build_object('status', 'pending', 'attempts', 0, 'topic', v_msg.topic),
    p_user,
    p_reason,
    -- «چرا مرده بود» تنها اطلاعی است که با این کار از سطر پاک می‌شود،
    -- پس همین‌جا نگه داشته می‌شود.
    jsonb_build_object('status', 'dead',
                       'attempts', v_tries,
                       'last_error', v_died));

  RETURN v_msg;
END $$;


--
-- Name: FUNCTION requeue_dead_letter(p_id bigint, p_reason text, p_user uuid); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.requeue_dead_letter(p_id bigint, p_reason text, p_user uuid) IS 'زنده‌کردن یک نامهٔ مرده: فقط از وضعیت dead، با دلیل اجباری، و با صفرکردن attempts — وگرنه اولین شکست بعدی همان لحظه دوباره می‌کشتش.';


--
-- Name: restore_drill_immutable(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.restore_drill_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'سابقه تمرین بازیابی تغییرناپذیر است';
END $$;


--
-- Name: set_actor(uuid, inet, text, text); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.set_actor(p_actor uuid, p_ip inet DEFAULT NULL::inet, p_device text DEFAULT NULL::text, p_correlation text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- `is_local = true` در هر چهار: در Pool اشتراکی به درخواست بعدی نشت
  -- نمی‌کند، و به همین دلیل فقط داخل تراکنش معنا دارد.
  PERFORM set_config('labelmod.actor_id',    coalesce(p_actor::text, ''),   true);
  PERFORM set_config('labelmod.ip',          coalesce(p_ip::text, ''),      true);
  PERFORM set_config('labelmod.device',      coalesce(p_device, ''),        true);
  PERFORM set_config('labelmod.correlation', coalesce(p_correlation, ''),   true);
END $$;


--
-- Name: FUNCTION set_actor(p_actor uuid, p_ip inet, p_device text, p_correlation text); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.set_actor(p_actor uuid, p_ip inet, p_device text, p_correlation text) IS 'کاربر عامل و زمینهٔ درخواست، همه با is_local. فراخوان سه‌آرگومانی شناسهٔ پیگیری را **پاک** می‌کند — پس نشتی از درخواست قبلی ممکن نیست.';


--
-- Name: set_device_driver_active(text, boolean, text, uuid); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.set_device_driver_active(p_code text, p_active boolean, p_reason text DEFAULT NULL::text, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE v_code text := lower(btrim(coalesce(p_code, ''))); v_was boolean; v_used int;
BEGIN
  SELECT is_active INTO v_was FROM platform.device_driver WHERE code = v_code FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'درایور «%» تعریف نشده است.', p_code; END IF;
  IF v_was IS NOT DISTINCT FROM p_active THEN RETURN; END IF;

  -- ⚠️ نگهبان اصلی این تابع.
  --
  -- `treasury.set_device_driver()` فقط **در لحظه اتصال** می‌سنجد که
  -- درایور فعال است. اگر بشود درایوری را که یک پایانه به آن وصل است
  -- بی‌صدا غیرفعال کرد، آن پایانه به درایوری اشاره می‌کند که دیگر در
  -- هیچ فهرستی نیست و هیچ‌کس دوباره نمی‌بیندش. اول پایانه را جدا
  -- کنید، بعد درایور را بازنشسته.
  IF NOT p_active THEN
    SELECT count(*) INTO v_used FROM treasury.account WHERE driver_code = v_code;
    IF v_used > 0 THEN
      RAISE EXCEPTION 'این درایور روی % پایانه فعال است. اول پایانه‌ها را از آن جدا کنید.', v_used;
    END IF;
  END IF;

  UPDATE platform.device_driver SET is_active = p_active WHERE code = v_code;

  PERFORM platform.audit('platform.driver_active', 'device_driver', v_code,
    jsonb_build_object('is_active', p_active),
    p_user, p_reason, jsonb_build_object('is_active', v_was));
END $$;


--
-- Name: FUNCTION set_device_driver_active(p_code text, p_active boolean, p_reason text, p_user uuid); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.set_device_driver_active(p_code text, p_active boolean, p_reason text, p_user uuid) IS 'بازنشستگی یا بازگرداندن یک درایور. درایورِ در استفاده بازنشسته نمی‌شود.';


--
-- Name: setting; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.setting (
    key text NOT NULL,
    value jsonb NOT NULL,
    description text NOT NULL,
    requires_approval boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by uuid,
    kind text DEFAULT 'json'::text NOT NULL,
    label text,
    group_key text DEFAULT 'other'::text NOT NULL,
    options jsonb,
    min_value numeric,
    max_value numeric,
    unit text,
    help text,
    sort_order integer DEFAULT 900 NOT NULL,
    permission text DEFAULT 'settings.security'::text NOT NULL,
    is_editable boolean DEFAULT false NOT NULL,
    CONSTRAINT setting_kind_ck CHECK ((kind = ANY (ARRAY['bool'::text, 'int'::text, 'money'::text, 'percent'::text, 'choice'::text, 'multichoice'::text, 'text'::text, 'timezone'::text, 'json'::text]))),
    CONSTRAINT setting_options_ck CHECK ((((kind <> ALL (ARRAY['choice'::text, 'multichoice'::text])) OR (jsonb_typeof(options) = 'array'::text)) AND ((options IS NULL) OR (jsonb_typeof(options) = 'array'::text)))),
    CONSTRAINT setting_range_ck CHECK (((min_value IS NULL) OR (max_value IS NULL) OR (min_value <= max_value)))
);


--
-- Name: COLUMN setting.kind; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON COLUMN platform.setting.kind IS 'نوع مقدار — تعیین‌کننده اعتبارسنجی در set_setting و ویجت در رابط کاربری.';


--
-- Name: COLUMN setting.permission; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON COLUMN platform.setting.permission IS 'عملیاتی که identity.can() برای تغییر این تنظیم می‌سنجد. مجوز داده است، نه شرطی در کد.';


--
-- Name: COLUMN setting.is_editable; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON COLUMN platform.setting.is_editable IS 'کلید بدون فراداده از مسیر API تغییر نمی‌کند. پیش‌فرض false عمدی است.';


--
-- Name: set_setting(text, jsonb, text, uuid); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.set_setting(p_key text, p_value jsonb, p_reason text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid) RETURNS platform.setting
    LANGUAGE plpgsql
    AS $_$
DECLARE
  s         platform.setting;
  v_actor   uuid;
  v_num     numeric;
  v_text    text;
  v_allowed text[];
  v_el      jsonb;
BEGIN
  v_actor := coalesce(p_actor, platform.current_actor());
  IF v_actor IS NULL THEN
    RAISE EXCEPTION
      'تغییر تنظیمات بدون کاربر عامل مجاز نیست. platform.set_actor() فراخوانی نشده است.';
  END IF;

  SELECT * INTO s FROM platform.setting WHERE key = p_key FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'تنظیم «%» وجود ندارد. کلید تازه فقط از مسیر مهاجرت و seed ساخته می‌شود.', p_key;
  END IF;

  IF NOT s.is_editable THEN
    RAISE EXCEPTION 'تنظیم «%» از این مسیر قابل تغییر نیست.', p_key;
  END IF;

  IF p_value IS NULL OR jsonb_typeof(p_value) = 'null' THEN
    RAISE EXCEPTION 'مقدار تنظیم «%» نمی‌تواند خالی باشد.', p_key;
  END IF;

  -- تنظیمی که تصویب حسابدار یا مشاور می‌خواهد، بی‌دلیل عوض نمی‌شود.
  -- «دلیل» تنها چیزی است که شش ماه بعد توضیح می‌دهد چرا نرخ عوض شد.
  IF s.requires_approval AND coalesce(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION
      'تغییر تنظیم «%» نیازمند ثبت دلیل است؛ این تنظیم تصویب مسئول مالی را لازم دارد.', p_key;
  END IF;

  CASE s.kind
    WHEN 'bool' THEN
      IF jsonb_typeof(p_value) <> 'boolean' THEN
        RAISE EXCEPTION 'تنظیم «%» فقط بله یا خیر می‌پذیرد.', p_key;
      END IF;

    WHEN 'int' THEN
      IF jsonb_typeof(p_value) <> 'number' THEN
        RAISE EXCEPTION 'تنظیم «%» فقط عدد صحیح می‌پذیرد.', p_key;
      END IF;
      v_num := (p_value #>> '{}')::numeric;
      IF v_num <> trunc(v_num) THEN
        RAISE EXCEPTION 'تنظیم «%» فقط عدد صحیح می‌پذیرد، نه اعشاری.', p_key;
      END IF;

    WHEN 'percent' THEN
      IF jsonb_typeof(p_value) <> 'number' THEN
        RAISE EXCEPTION 'تنظیم «%» فقط عدد می‌پذیرد (درصد).', p_key;
      END IF;
      v_num := (p_value #>> '{}')::numeric;

    -- پول در JSON **رشته** است، نه عدد. قاعده غیرقابل مذاکره پروژه؛
    -- number جاوااسکریپت مبالغ ریالی بزرگ را بی‌صدا گرد می‌کند.
    WHEN 'money' THEN
      IF jsonb_typeof(p_value) <> 'string' OR (p_value #>> '{}') !~ '^[0-9]+$' THEN
        RAISE EXCEPTION
          'تنظیم «%» مبلغ ریالی است و باید رشته‌ای از ارقام باشد، بدون اعشار.', p_key;
      END IF;
      v_num := (p_value #>> '{}')::numeric;

    WHEN 'text' THEN
      IF jsonb_typeof(p_value) <> 'string' THEN
        RAISE EXCEPTION 'تنظیم «%» فقط متن می‌پذیرد.', p_key;
      END IF;

    -- منطقه زمانی در برابر فهرست خودِ پستگرس سنجیده می‌شود، نه یک
    -- Regex. مقدار نامعتبر اینجا یعنی `AT TIME ZONE` بعداً در **هر
    -- فروش** خطا بدهد — پس باید در لحظه نوشتن گرفته شود، نه در لحظه
    -- استفاده.
    WHEN 'timezone' THEN
      IF jsonb_typeof(p_value) <> 'string' THEN
        RAISE EXCEPTION 'تنظیم «%» باید نام یک منطقه زمانی باشد.', p_key;
      END IF;
      v_text := p_value #>> '{}';
      IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_text) THEN
        RAISE EXCEPTION
          'منطقه زمانی «%» شناخته‌شده نیست. نمونه معتبر: Asia/Tehran', v_text;
      END IF;

    WHEN 'choice' THEN
      IF jsonb_typeof(p_value) <> 'string' THEN
        RAISE EXCEPTION 'تنظیم «%» باید یکی از گزینه‌های تعریف‌شده باشد.', p_key;
      END IF;
      SELECT array_agg(o->>'value') INTO v_allowed
        FROM jsonb_array_elements(s.options) o;
      v_text := p_value #>> '{}';
      IF NOT (v_text = ANY (v_allowed)) THEN
        RAISE EXCEPTION 'مقدار «%» برای تنظیم «%» مجاز نیست. گزینه‌های مجاز: %',
          v_text, p_key, array_to_string(v_allowed, '، ');
      END IF;

    WHEN 'multichoice' THEN
      IF jsonb_typeof(p_value) <> 'array' THEN
        RAISE EXCEPTION 'تنظیم «%» فهرستی از گزینه‌هاست.', p_key;
      END IF;
      SELECT array_agg(o->>'value') INTO v_allowed
        FROM jsonb_array_elements(s.options) o;
      FOR v_el IN SELECT jsonb_array_elements(p_value) LOOP
        IF jsonb_typeof(v_el) <> 'string' THEN
          RAISE EXCEPTION 'هر عضو تنظیم «%» باید متن باشد.', p_key;
        END IF;
        v_text := v_el #>> '{}';
        IF NOT (v_text = ANY (v_allowed)) THEN
          RAISE EXCEPTION 'مقدار «%» برای تنظیم «%» مجاز نیست. گزینه‌های مجاز: %',
            v_text, p_key, array_to_string(v_allowed, '، ');
        END IF;
      END LOOP;

    ELSE
      NULL;                                    -- json: شکل آزاد
  END CASE;

  IF v_num IS NOT NULL THEN
    IF s.min_value IS NOT NULL AND v_num < s.min_value THEN
      RAISE EXCEPTION 'تنظیم «%» نمی‌تواند کمتر از % باشد.', p_key, s.min_value;
    END IF;
    IF s.max_value IS NOT NULL AND v_num > s.max_value THEN
      RAISE EXCEPTION 'تنظیم «%» نمی‌تواند بیشتر از % باشد.', p_key, s.max_value;
    END IF;
  END IF;

  -- تغییری که چیزی را عوض نمی‌کند، رویدادی نیست. نه لاگ می‌خواهد نه
  -- مهر زمان تازه — وگرنه «آخرین تغییر» با هر بار باز و بسته‌کردن فرم
  -- جابه‌جا می‌شود و معنایش را از دست می‌دهد.
  IF s.value IS NOT DISTINCT FROM p_value THEN
    RETURN s;
  END IF;

  PERFORM platform.audit(
    'setting.change', 'platform_setting', p_key,
    jsonb_build_object('key', p_key, 'value', p_value),
    v_actor, p_reason,
    jsonb_build_object('key', p_key, 'value', s.value));

  -- پرچم فقط برای همین یک UPDATE روشن می‌شود و بلافاصله خاموش:
  -- `is_local = true` یعنی در پایان تراکنش هم خودبه‌خود پاک می‌شود، پس
  -- در Pool اشتراکی به درخواست بعدی نشت نمی‌کند.
  PERFORM set_config('labelmod.setting_write', 'on', true);

  UPDATE platform.setting
     SET value = p_value, updated_at = now(), updated_by = v_actor
   WHERE key = p_key
   RETURNING * INTO s;

  PERFORM set_config('labelmod.setting_write', '', true);

  RETURN s;
END $_$;


--
-- Name: FUNCTION set_setting(p_key text, p_value jsonb, p_reason text, p_actor uuid); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.set_setting(p_key text, p_value jsonb, p_reason text, p_actor uuid) IS 'تنها مسیر تغییر تنظیمات: قفل سطر، اعتبارسنجی نوع و بازه، ثبت حسابرسی، مهر کاربر عامل.';


--
-- Name: setting_bool(text, boolean); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.setting_bool(p_key text, p_default boolean DEFAULT false) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce((SELECT (value #>> '{}')::boolean FROM platform.setting WHERE key = p_key),
                  p_default);
$$;


--
-- Name: setting_int(text, integer); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.setting_int(p_key text, p_default integer DEFAULT NULL::integer) RETURNS integer
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce((SELECT (value #>> '{}')::int FROM platform.setting WHERE key = p_key),
                  p_default);
$$;


--
-- Name: setting_json(text, jsonb); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.setting_json(p_key text, p_default jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce((SELECT value FROM platform.setting WHERE key = p_key), p_default);
$$;


--
-- Name: setting_num(text, numeric); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.setting_num(p_key text, p_default numeric DEFAULT NULL::numeric) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce((SELECT (value #>> '{}')::numeric FROM platform.setting WHERE key = p_key),
                  p_default);
$$;


--
-- Name: setting_text(text, text); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.setting_text(p_key text, p_default text DEFAULT NULL::text) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce((SELECT value #>> '{}' FROM platform.setting WHERE key = p_key), p_default);
$$;


--
-- Name: setting_value_guard(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.setting_value_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.value IS DISTINCT FROM OLD.value
     AND coalesce(current_setting('labelmod.setting_write', true), '') <> 'on' THEN
    RAISE EXCEPTION
      'مقدار تنظیم «%» فقط از platform.set_setting() عوض می‌شود؛ UPDATE مستقیم پذیرفته نیست.',
      OLD.key;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: stop_pending_digest(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.stop_pending_digest() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE platform.manager_digest SET state='skipped',updated_at=now() WHERE state='queued';
  RETURN NEW;
END $$;


--
-- Name: stop_pending_receipts(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.stop_pending_receipts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_TABLE_SCHEMA='sales' THEN
    UPDATE platform.invoice_sms_dispatch d SET webhook_pending=false FROM sales.invoice i
    WHERE d.webhook_pending AND d.invoice_id=i.id AND i.customer_id=NEW.id;
    UPDATE platform.invoice_sms_dispatch d
    SET state='skipped',reason='دریافت رسید برای مشتری متوقف شد',updated_at=now()
    FROM sales.invoice i
    WHERE d.state='pending' AND d.invoice_id=i.id AND i.customer_id=NEW.id;
  ELSE
    IF NEW.key IN ('notify.webhook_enabled','notify.webhook_url','notify.customer_receipts','notify.accounting_web_receipt') THEN
      UPDATE platform.invoice_sms_dispatch d SET webhook_pending=false WHERE d.webhook_pending
        AND (NEW.key<>'notify.accounting_web_receipt' OR EXISTS (
          SELECT FROM sales.invoice i WHERE i.id=d.invoice_id AND i.channel='web'));
    END IF;
    IF NEW.key IN ('notify.sms_enabled','notify.sms_provider') THEN
      UPDATE platform.manager_digest SET state='skipped',updated_at=now() WHERE state='queued';
    END IF;
    IF NEW.key IN ('notify.webhook_enabled','notify.webhook_url','notify.sms_provider') THEN RETURN NEW; END IF;
    UPDATE platform.invoice_sms_dispatch d
    SET state='skipped',reason=CASE WHEN NEW.key='notify.accounting_web_receipt'
        THEN 'ارسال رسید خرید سایت متوقف شد' ELSE 'ارسال رسید در تنظیمات فروشگاه متوقف شد' END,
        updated_at=now()
    WHERE d.state='pending' AND (NEW.key<>'notify.accounting_web_receipt'
        OR EXISTS (SELECT FROM sales.invoice i WHERE i.id=d.invoice_id AND i.channel='web'));
  END IF;
  RETURN NEW;
END $$;


--
-- Name: upsert_device_driver(text, text, text, text, text, text, smallint, text, uuid); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.upsert_device_driver(p_code text, p_label text, p_kind text, p_vendor text DEFAULT NULL::text, p_sdk_doc_url text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_sort_order smallint DEFAULT 100, p_reason text DEFAULT NULL::text, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $_$
DECLARE
  v_code   text := lower(btrim(coalesce(p_code, '')));
  v_label  text := btrim(coalesce(p_label, ''));
  v_vendor text := nullif(btrim(coalesce(p_vendor, '')), '');
  v_url    text := nullif(btrim(coalesce(p_sdk_doc_url, '')), '');
  v_notes  text := nullif(btrim(coalesce(p_notes, '')), '');
  v_before jsonb;
BEGIN
  IF v_code = '' THEN RAISE EXCEPTION 'کد درایور خالی است.'; END IF;
  IF v_code !~ '^[a-z0-9_-]{2,40}$' THEN
    RAISE EXCEPTION 'کد درایور فقط حرف کوچک انگلیسی، رقم، خط تیره و زیرخط دارد (۲ تا ۴۰ نویسه).';
  END IF;
  IF v_label = '' THEN RAISE EXCEPTION 'نام درایور خالی است.'; END IF;
  IF length(v_label) > 100 THEN RAISE EXCEPTION 'نام درایور بلندتر از ۱۰۰ نویسه است.'; END IF;

  -- نوع دستگاه صریح سنجیده می‌شود، نه با تکیه به CHECK جدول: نقض
  -- CHECK کد ۲۳۵۱۴ می‌دهد و `errors.ts` آن را ۵۰۰ گزارش می‌کند —
  -- دفاعی که شبیه خرابی سرور دیده شود، در عمل خاموش است.
  IF p_kind NOT IN ('card_terminal','printer','scale','scanner') THEN
    RAISE EXCEPTION 'نوع دستگاه «%» شناخته نیست. یکی از: کارت‌خوان، چاپگر، ترازو، اسکنر.', p_kind;
  END IF;

  IF platform.has_control_chars(v_label) OR platform.has_control_chars(v_vendor)
  OR platform.has_control_chars(v_notes) OR platform.has_control_chars(v_url) THEN
    RAISE EXCEPTION 'متن شامل نویسه کنترلی است.';
  END IF;

  -- نشانی مستندات را مالک کلیک می‌کند. `https` اجباری است، به همان
  -- دلیل `notify.webhook_url`.
  IF v_url IS NOT NULL AND v_url !~ '^https://' THEN
    RAISE EXCEPTION 'نشانی مستندات باید با https:// شروع شود.';
  END IF;
  IF v_url IS NOT NULL AND length(v_url) > 500 THEN
    RAISE EXCEPTION 'نشانی مستندات بلندتر از ۵۰۰ نویسه است.';
  END IF;
  IF v_notes IS NOT NULL AND length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'یادداشت فنی بلندتر از ۲۰۰۰ نویسه است.';
  END IF;

  -- ⚠️ `notes` و `sdk_doc_url` هر دو در `audit_log` می‌نشینند و صفحه
  --    تنظیمات نشانشان می‌دهد. راز — کلید API، رمز پایانه، توکن —
  --    اینجا نمی‌نشیند؛ از متغیر محیطی می‌آید مثل `SMS_API_KEY`.
  --    این سنجش هر رازی را نمی‌گیرد، ولی همان شکلی را می‌گیرد که آدم
  --    از روی مستندات PSP کپی می‌کند.
  IF coalesce(v_notes,'') || ' ' || coalesce(v_url,'')
     ~* '(api[_ -]?key|secret|password|passwd|access[_ -]?token|bearer)[[:space:]]*[:=]' THEN
    RAISE EXCEPTION 'راز در رجیستری درایور ذخیره نمی‌شود. کلید و رمز از متغیر محیطی می‌آیند.';
  END IF;

  SELECT to_jsonb(d) INTO v_before FROM platform.device_driver d WHERE d.code = v_code;

  IF v_before IS NULL THEN
    -- ⚠️ `is_implemented` ست نمی‌شود — پیش‌فرض `false` می‌ماند.
    INSERT INTO platform.device_driver
      (code, label, device_kind, vendor, sdk_doc_url, notes, sort_order)
    VALUES
      (v_code, v_label, p_kind, v_vendor, v_url, v_notes,
       coalesce(p_sort_order, 100::smallint));
  ELSE
    -- ⚠️ `is_implemented` و `is_active` دست‌نخورده می‌مانند: اولی از
    --    این مسیر عوض نمی‌شود، دومی تابع خودش را دارد.
    UPDATE platform.device_driver
       SET label       = v_label,
           device_kind = p_kind,
           vendor      = v_vendor,
           sdk_doc_url = v_url,
           notes       = v_notes,
           sort_order  = coalesce(p_sort_order, sort_order)
     WHERE code = v_code;
  END IF;

  PERFORM platform.audit(
    CASE WHEN v_before IS NULL THEN 'platform.add_driver' ELSE 'platform.edit_driver' END,
    'device_driver', v_code,
    (SELECT to_jsonb(d) FROM platform.device_driver d WHERE d.code = v_code),
    p_user, p_reason, v_before);
END $_$;


--
-- Name: FUNCTION upsert_device_driver(p_code text, p_label text, p_kind text, p_vendor text, p_sdk_doc_url text, p_notes text, p_sort_order smallint, p_reason text, p_user uuid); Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON FUNCTION platform.upsert_device_driver(p_code text, p_label text, p_kind text, p_vendor text, p_sdk_doc_url text, p_notes text, p_sort_order smallint, p_reason text, p_user uuid) IS 'افزودن یا ویرایش یک درایور و مستندات SDK آن. is_implemented از این مسیر عوض نمی‌شود.';


--
-- Name: web_warehouse_id(); Type: FUNCTION; Schema: platform; Owner: -
--

CREATE FUNCTION platform.web_warehouse_id() RETURNS uuid
    LANGUAGE sql STABLE
    AS $$
  SELECT w.id
    FROM inventory.warehouse w
   WHERE w.code = nullif(platform.setting_text('web.stock_warehouse', ''), '')
   LIMIT 1;
$$;


--
-- Name: assert_charge_not_from_cash_box(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.assert_charge_not_from_cash_box() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_kind text;
  v_code text;
  v_active boolean;
  v_account_branch uuid;
  v_receipt_branch uuid;
BEGIN
  IF NEW.paid_account_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT kind, code, is_active, branch_id
    INTO v_kind, v_code, v_active, v_account_branch
    FROM treasury.account
   WHERE id = NEW.paid_account_id
   FOR SHARE;

  IF v_kind = 'cash_box' THEN
    RAISE EXCEPTION
      'هزینه جانبی از صندوق (%) مستقیماً پرداخت نمی‌شود. آن را بدهی بگذارید و با تراکنش خزانه‌ی متصل به شیفت پرداخت کنید، وگرنه شمارش صندوق مغایرت کاذب می‌دهد.',
      v_code;
  END IF;
  IF NEW.paid_from <> 'treasury' THEN
    RETURN NEW;
  END IF;

  SELECT branch_id INTO v_receipt_branch
    FROM purchasing.receipt
   WHERE id = NEW.receipt_id
   FOR SHARE;

  IF v_kind IS NULL OR NOT coalesce(v_active, false) THEN
    RAISE EXCEPTION 'حساب خزانه پرداخت فعال نیست';
  END IF;
  IF v_account_branch IS NOT NULL
     AND v_account_branch IS DISTINCT FROM v_receipt_branch THEN
    RAISE EXCEPTION 'حساب خزانه باید متعلق به شعبه رسید باشد';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_order_line_matches(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.assert_order_line_matches() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_receipt_order uuid; v_line_order uuid; v_line_variation uuid;
BEGIN
  IF NEW.order_line_id IS NULL THEN RETURN NEW; END IF;

  -- هر دو والد FOR SHARE قفل می‌شوند (همان دلیل بند ۱): تعویض هم‌زمان
  -- سفارشِ رسید یا کالای سطر سفارش باید پشت این درج صف بکشد، یا این درج
  -- نسخهٔ تازهٔ آن‌ها را ببیند.
  SELECT order_id INTO v_receipt_order
    FROM purchasing.receipt WHERE id = NEW.receipt_id FOR SHARE;
  SELECT order_id, variation_id INTO v_line_order, v_line_variation
    FROM purchasing.purchase_order_line WHERE id = NEW.order_line_id FOR SHARE;

  IF v_receipt_order IS NULL THEN
    RAISE EXCEPTION 'این رسید به هیچ سفارشی وصل نیست، پس سطرش هم نمی‌تواند.';
  END IF;
  IF v_receipt_order <> v_line_order THEN
    RAISE EXCEPTION 'سطر رسید به سفارش دیگری اشاره می‌کند.';
  END IF;
  -- کالای دیگر، تعهد دیگری است: پیشرفت سطرِ کالای Y با رسیدِ کالای X
  -- جلو نمی‌رود.
  IF v_line_variation <> NEW.variation_id THEN
    RAISE EXCEPTION 'کالای سطر رسید با کالای سطر سفارش یکی نیست.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_order_link_fields_fixed(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.assert_order_link_fields_fixed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_TABLE_NAME = 'purchase_order' THEN
    IF EXISTS (SELECT 1 FROM purchasing.receipt WHERE order_id = OLD.id) THEN
      RAISE EXCEPTION 'شعبه یا تأمین‌کنندهٔ سفارشی که رسید به آن وصل است عوض نمی‌شود.';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM purchasing.receipt_line WHERE order_line_id = OLD.id) THEN
    RAISE EXCEPTION 'سفارش یا کالای سطری که رسید به آن وصل است عوض نمی‌شود.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_receipt_charge_expense_account(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.assert_receipt_charge_expense_account() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.expense_account_code IS NULL THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ledger.account a
     WHERE a.code = NEW.expense_account_code
       AND a.type = 'expense'
       AND a.is_active
       AND a.is_postable
  ) THEN
    RAISE EXCEPTION 'سرفصل هزینه % باید حساب هزینه فعال و قابل ثبت باشد',
      NEW.expense_account_code;
  END IF;

  RETURN NEW;
END
$$;


--
-- Name: assert_receipt_links_on_post(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.assert_receipt_links_on_post() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_branch uuid; v_supplier uuid;
BEGIN
  IF NEW.order_id IS NOT NULL THEN
    SELECT branch_id, supplier_id INTO v_branch, v_supplier
      FROM purchasing.purchase_order WHERE id = NEW.order_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'سفارش خرید یافت نشد.';
    END IF;
    IF v_branch <> NEW.branch_id THEN
      RAISE EXCEPTION 'رسید فقط به سفارش خریدِ همان شعبه وصل می‌شود.';
    END IF;
    IF v_supplier <> NEW.supplier_id THEN
      RAISE EXCEPTION 'تأمین‌کنندهٔ رسید با تأمین‌کنندهٔ سفارش خرید یکی نیست.';
    END IF;
  END IF;

  IF EXISTS (SELECT 1
               FROM purchasing.receipt_line rl
               JOIN purchasing.purchase_order_line ol ON ol.id = rl.order_line_id
              WHERE rl.receipt_id = NEW.id
                AND (ol.order_id IS DISTINCT FROM NEW.order_id
                     OR ol.variation_id <> rl.variation_id)) THEN
    RAISE EXCEPTION 'سطری از این رسید به سفارش یا کالای دیگری وصل است؛ پیش از ثبت اتصالش را اصلاح کنید.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_receipt_order_scope(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.assert_receipt_order_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_branch uuid; v_supplier uuid;
BEGIN
  -- سطرهای سفارش‌دار به سفارشِ فعلی رسید گره خورده‌اند. عوض‌کردن سفارش
  -- زیر پایشان، همان پیوند ناسازگاری را می‌ساخت که ۰۲۹ برای سطر می‌بست.
  IF TG_OP = 'UPDATE' AND NEW.order_id IS DISTINCT FROM OLD.order_id
     AND EXISTS (SELECT 1 FROM purchasing.receipt_line
                  WHERE receipt_id = NEW.id AND order_line_id IS NOT NULL) THEN
    RAISE EXCEPTION 'سفارشِ رسیدی که سطر سفارش‌دار دارد عوض نمی‌شود؛ ابتدا اتصال سطرها را بردارید.';
  END IF;

  IF NEW.order_id IS NULL THEN RETURN NEW; END IF;

  -- FOR SHARE نه خواندن ساده: FK فقط FOR KEY SHARE می‌گیرد که با UPDATE
  -- غیرکلیدیِ سفارش تعارض ندارد. بی این قفل، تغییر هم‌زمان شعبه یا
  -- تأمین‌کنندهٔ سفارش (بند ۴) و درج این رسید هر دو از نگهبانشان رد
  -- می‌شدند. با آن، یکی منتظر دیگری می‌ماند و نسخهٔ Commitشده را می‌بیند.
  SELECT branch_id, supplier_id INTO v_branch, v_supplier
    FROM purchasing.purchase_order WHERE id = NEW.order_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'سفارش خرید یافت نشد.';
  END IF;
  IF v_branch <> NEW.branch_id THEN
    RAISE EXCEPTION 'رسید فقط به سفارش خریدِ همان شعبه وصل می‌شود.';
  END IF;
  IF v_supplier <> NEW.supplier_id THEN
    RAISE EXCEPTION 'تأمین‌کنندهٔ رسید با تأمین‌کنندهٔ سفارش خرید یکی نیست.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: FUNCTION assert_receipt_order_scope(); Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON FUNCTION purchasing.assert_receipt_order_scope() IS 'FND29: رسید فقط به سفارش همان شعبه و همان تأمین‌کننده وصل می‌شود؛ انبار دیگر همان شعبه مجاز است.';


--
-- Name: assert_warehouse_in_branch(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.assert_warehouse_in_branch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM inventory.warehouse
                  WHERE id = NEW.warehouse_id AND branch_id = NEW.branch_id) THEN
    RAISE EXCEPTION 'انبار این سند از شعبهٔ دیگری است؛ رسید و سفارش خرید فقط به انبار همان شعبه می‌روند.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: close_purchase_order(uuid, text, uuid); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.close_purchase_order(p_order uuid, p_reason text DEFAULT NULL::text, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  o          purchasing.purchase_order%ROWTYPE;
  v_pending  platform.qty;
BEGIN
  SELECT * INTO o FROM purchasing.purchase_order WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'سفارش خرید یافت نشد'; END IF;
  IF o.status NOT IN ('draft', 'sent') THEN
    RAISE EXCEPTION 'سفارش % قبلاً بسته یا باطل شده است', coalesce(o.number, '(بی‌شماره)');
  END IF;

  SELECT coalesce(sum(remaining_qty), 0) INTO v_pending
    FROM purchasing.order_progress WHERE order_id = p_order;

  -- بستن سفارشی که هنوز کالا دارد، دلیل می‌خواهد. بدون آن، فهرست
  -- سفارش‌های بسته سؤالی می‌شود که کسی نمی‌تواند جوابش را بدهد.
  IF v_pending > 0 AND coalesce(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION
      'این سفارش هنوز % قلم نرسیده دارد. بستنش دلیل می‌خواهد.', v_pending;
  END IF;

  UPDATE purchasing.purchase_order
     SET status       = CASE WHEN o.status = 'draft' THEN 'cancelled' ELSE 'closed' END,
         closed_at    = now(),
         close_reason = p_reason
   WHERE id = p_order;

  PERFORM platform.audit('purchase.order_closed', 'purchase_order', p_order::text,
    jsonb_build_object('number', o.number, 'pending', v_pending, 'reason', p_reason),
    p_user);
END $$;


--
-- Name: guard_used_charge_branch(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.guard_used_charge_branch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.branch_id IS DISTINCT FROM OLD.branch_id THEN
    IF TG_TABLE_SCHEMA = 'treasury' THEN
      IF EXISTS (SELECT 1 FROM purchasing.receipt_charge WHERE paid_account_id = OLD.id) THEN
        RAISE EXCEPTION 'شعبه حساب دارای هزینه خرید قابل تغییر نیست'
          USING ERRCODE = '23514', CONSTRAINT = 'used_charge_account_branch';
      END IF;
    ELSE
      IF EXISTS (SELECT 1 FROM purchasing.receipt_charge WHERE receipt_id = OLD.id) THEN
        RAISE EXCEPTION 'شعبه رسید دارای هزینه قابل تغییر نیست'
          USING ERRCODE = '23514', CONSTRAINT = 'used_charge_receipt_branch';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: post_purchase_return(uuid, uuid); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.post_purchase_return(p_return uuid, p_user uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  r           purchasing.purchase_return%ROWTYPE;
  rc          purchasing.receipt%ROWTYPE;
  v_line      record;
  v_fy        smallint;
  v_goods     platform.money := 0;
  v_cost      platform.money := 0;
  v_tax       platform.money := 0;
  v_line_goods platform.money;
  v_line_cost  platform.money;
  v_receipt_goods platform.money;
  v_entry     uuid;
  v_n         int;
BEGIN
  SELECT * INTO r FROM purchasing.purchase_return WHERE id = p_return FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'برگ برگشت از خرید یافت نشد'; END IF;
  IF r.status <> 'draft' THEN
    RAISE EXCEPTION 'برگ برگشت % قبلاً ثبت شده است', coalesce(r.number, '(بی‌شماره)');
  END IF;

  SELECT * INTO rc FROM purchasing.receipt WHERE id = r.receipt_id FOR UPDATE;
  IF rc.status <> 'posted' THEN
    RAISE EXCEPTION 'رسید خرید هنوز ثبت نشده — چیزی نیامده که برگردد';
  END IF;

  SELECT count(*) INTO v_n FROM purchasing.purchase_return_line WHERE return_id = p_return;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'برگ برگشت بدون قلم قابل ثبت نیست';
  END IF;

  IF r.number IS NULL THEN
    SELECT id INTO v_fy FROM ledger.fiscal_year
     WHERE platform.business_date(r.occurred_at) BETWEEN starts_on AND ends_on;
    IF v_fy IS NULL THEN
      RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(r.occurred_at);
    END IF;
    r.number := platform.next_document_no(r.branch_id, 'purchase_return', v_fy);
    UPDATE purchasing.purchase_return SET number = r.number WHERE id = p_return;
  END IF;

  -- جمع کالای خودِ رسید — پایه تسهیم مالیات.
  SELECT coalesce(sum(round(qty * unit_price)), 0) INTO v_receipt_goods
    FROM purchasing.receipt_line WHERE receipt_id = r.receipt_id;

  FOR v_line IN
    SELECT prl.id, prl.qty, rl.id AS receipt_line_id, rl.variation_id,
           rl.unit_price, rl.landed_unit_cost, rl.line_amount, rl.charge_alloc, rl.qty AS received_qty, rl.returned_qty
      FROM purchasing.purchase_return_line prl
      JOIN purchasing.receipt_line rl ON rl.id = prl.receipt_line_id
     WHERE prl.return_id = p_return
     ORDER BY prl.id
     FOR UPDATE OF rl
  LOOP
    IF v_line.receipt_line_id IS NULL THEN
      RAISE EXCEPTION 'سطر برگشت به هیچ سطری از رسید نمی‌چسبد';
    END IF;

    IF v_line.returned_qty + v_line.qty > v_line.received_qty THEN
      RAISE EXCEPTION
        'بیشتر از آنچه رسید شده برگشت داده می‌شود: رسیدشده %، قبلاً برگشته %، درخواست %',
        v_line.received_qty, v_line.returned_qty, v_line.qty;
    END IF;

    v_line_goods := round(v_line.qty * v_line.unit_price);
    IF v_line.returned_qty+v_line.qty=v_line.received_qty THEN
      SELECT v_line.line_amount+v_line.charge_alloc-coalesce(sum(x.cost_amount),0)
        INTO v_line_cost FROM purchasing.purchase_return_line x JOIN purchasing.purchase_return y ON y.id=x.return_id
       WHERE x.receipt_line_id=v_line.receipt_line_id AND y.status='posted';
    ELSE
      v_line_cost := round((v_line.line_amount+v_line.charge_alloc)*v_line.qty/v_line.received_qty);
    END IF;

    -- ارزش خروجی **صریح** داده می‌شود، نه از میانگین جاری: کالا با
    -- بهای همان رسید برمی‌گردد.
    PERFORM inventory.apply_movement(
      p_variation   => v_line.variation_id,
      p_warehouse   => r.warehouse_id,
      p_qty         => -v_line.qty,
      p_kind        => 'purchase_return',
      p_ref_type    => 'purchase_return',
      p_ref_id      => p_return,
      p_user        => p_user,
      p_unit_cost   => v_line.landed_unit_cost,
      p_occurred_at => r.occurred_at,
      p_note        => 'برگشت از خرید ' || r.number,
      p_value_delta => -v_line_cost);

    UPDATE purchasing.receipt_line
       SET returned_qty = returned_qty + v_line.qty
     WHERE id = v_line.receipt_line_id;

    UPDATE purchasing.purchase_return_line
       SET unit_price   = v_line.unit_price,
           unit_cost    = v_line.landed_unit_cost,
           goods_amount = v_line_goods,
           cost_amount  = v_line_cost
     WHERE id = v_line.id;

    v_goods := v_goods + v_line_goods;
    v_cost  := v_cost  + v_line_cost;
  END LOOP;

  -- مالیات به نسبت بهای کالا برمی‌گردد. با نرخ صفر (پیش‌فرض سیستم)
  -- این عدد صفر است و سطری هم ساخته نمی‌شود.
  v_tax := CASE WHEN v_receipt_goods > 0
                THEN round(rc.tax_amount * (v_goods+coalesce((SELECT sum(goods_amount) FROM purchasing.purchase_return
                       WHERE receipt_id=rc.id AND status='posted'),0)) / v_receipt_goods)
                     - coalesce((SELECT sum(tax_amount) FROM purchasing.purchase_return WHERE receipt_id=rc.id AND status='posted'),0)
                ELSE 0 END;

  UPDATE purchasing.purchase_return
     SET goods_amount = v_goods,
         cost_amount  = v_cost,
         tax_amount   = v_tax,
         charge_loss  = v_cost - v_goods,
         status       = 'posted',
         posted_at    = now()
   WHERE id = p_return;

  v_entry := ledger.post_entry(
    'purchase_return', r.branch_id, platform.business_date(r.occurred_at),
    'برگشت از خرید ' || r.number,
    jsonb_build_array(
      jsonb_build_object('leg','payable',   'amount', v_goods + v_tax,
                         'party_type','supplier', 'party_id', rc.supplier_id),
      jsonb_build_object('leg','input_tax', 'amount', v_tax),
      jsonb_build_object('leg','inventory', 'amount', v_cost),
      -- هزینه حملِ کالای پس‌فرستاده: پرداختیم و برنمی‌گردد.
      -- علامت‌دار است، پس اگر روزی بهای دفتری کمتر از بهای فاکتور
      -- باشد، همین سطر برعکس می‌شود.
      jsonb_build_object('leg','charge_loss','amount', v_cost - v_goods)),
    'purchase_return', p_return, p_user);

  PERFORM platform.audit('purchase.return', 'purchase_return', p_return::text,
    jsonb_build_object('number', r.number, 'receipt', r.receipt_id,
                       'goods', v_goods, 'cost', v_cost, 'tax', v_tax,
                       'charge_loss', v_cost - v_goods, 'entry', v_entry),
    p_user);

  RETURN v_entry;
END $$;


--
-- Name: FUNCTION post_purchase_return(p_return uuid, p_user uuid); Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON FUNCTION purchasing.post_purchase_return(p_return uuid, p_user uuid) IS 'برگشت کالا به تأمین‌کننده. کالا با بهای همان رسید خارج می‌شود، نه میانگین جاری.';


--
-- Name: post_receipt(uuid, uuid); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.post_receipt(p_receipt uuid, p_user uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  r              purchasing.receipt%ROWTYPE;
  v_goods        platform.money := 0;
  v_charges      platform.money := 0;
  v_charge_alloc platform.money;
  v_qty_total    platform.qty := 0;
  v_line         record;
  v_alloc_sum    platform.money := 0;
  v_last_line    uuid;
  v_by_value     platform.money := 0;
  v_by_qty       platform.money := 0;
  v_sup_payable  platform.money := 0;   -- هزینه جانبیِ بدهی به تأمین‌کننده
  v_other_payable platform.money := 0;  -- هزینه جانبیِ بدهی به شخص ثالث
  v_treasury_legs jsonb := '[]'::jsonb;
  v_entry        uuid;
  v_legs         jsonb;
  v_reval        platform.money := 0;  -- تفاوت تجدید ارزیابی این رسید
  v_last_cost    boolean;              -- روش «آخرین قیمت خرید» روشن است؟
  v_fy           smallint;             -- سال مالی، فقط برای تخصیص شماره
  v_into_cost    platform.money := 0;  -- هزینه‌ای که به بهای کالا می‌رود
  v_expensed     platform.money := 0;  -- هزینه‌ای که مستقیم هزینه دوره است
  v_expense_legs jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO r FROM purchasing.receipt WHERE id = p_receipt FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'رسید خرید یافت نشد'; END IF;
  IF r.status <> 'draft' THEN
    RAISE EXCEPTION 'رسید خرید % قبلاً ثبت شده است', r.number;
  END IF;

  -- شماره در همین لحظه تخصیص می‌یابد، نه هنگام ساخت پیش‌نویس.
  -- پیش‌نویسی که رها می‌شود نباید یک شماره را بسوزاند: در دفتر خرید،
  -- شماره غایب سؤالی است که کسی نمی‌تواند جوابش را بدهد.
  -- سطر با FOR UPDATE قفل است، پس دو ثبت هم‌زمان یک شماره نمی‌گیرند.
  IF r.number IS NULL THEN
    SELECT id INTO v_fy FROM ledger.fiscal_year
     WHERE platform.business_date(r.occurred_at) BETWEEN starts_on AND ends_on;
    IF v_fy IS NULL THEN
      RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(r.occurred_at);
    END IF;

    r.number := platform.next_document_no(r.branch_id, 'purchase', v_fy);
    UPDATE purchasing.receipt SET number = r.number WHERE id = p_receipt;
  END IF;

  SELECT coalesce(sum(qty * unit_price),0), coalesce(sum(qty),0)
    INTO v_goods, v_qty_total
    FROM purchasing.receipt_line WHERE receipt_id = p_receipt;

  IF v_qty_total = 0 THEN
    RAISE EXCEPTION 'رسید خرید بدون قلم قابل ثبت نیست';
  END IF;

  SELECT coalesce(sum(amount) FILTER (WHERE allocation = 'by_value'), 0),
         coalesce(sum(amount) FILTER (WHERE allocation = 'by_qty'), 0),
         coalesce(sum(amount), 0),
         coalesce(sum(amount) FILTER (WHERE paid_from = 'payable' AND payee_type = 'supplier'), 0),
         coalesce(sum(amount) FILTER (WHERE paid_from = 'payable' AND payee_type = 'other'), 0)
    INTO v_by_value, v_by_qty, v_charges, v_sup_payable, v_other_payable
    FROM purchasing.receipt_charge WHERE receipt_id = p_receipt;

  -- هزینه‌ای که وارد بهای کالا می‌شود، و هزینه‌ای که نمی‌شود.
  --
  -- تا مهاجرت ۰۲۶ این دو یکی گرفته می‌شدند: باقی‌مانده گرد کردن با
  -- **کل** هزینه سنجیده می‌شد، پس هزینه‌ای با تخصیص «none» تمامش روی
  -- آخرین سطر می‌نشست. یعنی گزینه‌ای که می‌گفت «به بهای کالا نرو»، در
  -- عمل همه‌اش را روی یک قلم می‌گذاشت — و بهای تمام‌شده آن قلم را
  -- بی‌دلیل بالا می‌برد.
  v_into_cost := v_by_value + v_by_qty;

  SELECT coalesce(sum(amount) FILTER (WHERE allocation = 'none'), 0)
    INTO v_expensed
    FROM purchasing.receipt_charge WHERE receipt_id = p_receipt;

  -- هزینه دوره، به تفکیک حساب. حساب نداده = حساب پیش‌فرض قاعده ثبت.
  SELECT coalesce(jsonb_agg(jsonb_build_object('leg','expensed_charge','amount', amt)
                            || CASE WHEN acc IS NULL THEN '{}'::jsonb
                                    ELSE jsonb_build_object('account_code', acc) END),
                  '[]'::jsonb)
    INTO v_expense_legs
    FROM (SELECT expense_account_code AS acc, sum(amount) AS amt
            FROM purchasing.receipt_charge
           WHERE receipt_id = p_receipt AND allocation = 'none'
           GROUP BY expense_account_code) e;

  -- هزینه‌های پرداخت‌شده از خزانه، به تفکیک حسابِ پرداخت‌کننده
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'leg','from_account', 'amount', amt, 'account_code', acc)), '[]'::jsonb)
    INTO v_treasury_legs
    FROM (SELECT a.ledger_account_code AS acc, sum(c.amount) AS amt
            FROM purchasing.receipt_charge c
            JOIN treasury.account a ON a.id = c.paid_account_id
           WHERE c.receipt_id = p_receipt AND c.paid_from = 'treasury'
           GROUP BY a.ledger_account_code) x;

  -- تخصیص هزینه جانبی. باقی‌مانده گرد کردن به آخرین سطر می‌رود تا جمع
  -- تخصیص دقیقاً برابر کل هزینه باشد.
  FOR v_line IN
    SELECT id, variation_id, qty, unit_price, qty * unit_price AS line_amount
      FROM purchasing.receipt_line WHERE receipt_id = p_receipt ORDER BY id
  LOOP
    v_charge_alloc :=
        round(CASE WHEN v_goods > 0 THEN v_by_value * v_line.line_amount / v_goods ELSE 0 END)
      + round(v_by_qty * v_line.qty / v_qty_total);
    v_alloc_sum := v_alloc_sum + v_charge_alloc;
    v_last_line := v_line.id;

    UPDATE purchasing.receipt_line
       SET line_amount      = v_line.line_amount,
           charge_alloc     = v_charge_alloc,
           landed_unit_cost = round((v_line.line_amount + v_charge_alloc) / v_line.qty)
     WHERE id = v_line.id;
  END LOOP;

  IF v_alloc_sum <> v_into_cost AND v_last_line IS NOT NULL THEN
    UPDATE purchasing.receipt_line
       SET charge_alloc     = charge_alloc + (v_into_cost - v_alloc_sum),
           landed_unit_cost = round((line_amount + charge_alloc + (v_into_cost - v_alloc_sum)) / qty)
     WHERE id = v_last_line;
  END IF;

  -- نرخ خرید و بهای پس از تخصیص هر دو باید مستقل از ترتیب سطرها باشند.
  IF EXISTS (
    SELECT 1 FROM purchasing.receipt_line WHERE receipt_id=p_receipt
    GROUP BY variation_id
    HAVING count(DISTINCT unit_price)>1 OR count(DISTINCT landed_unit_cost)>1
  ) THEN
    RAISE EXCEPTION 'یک کالا با نرخ‌های خرید یا بهای تمام‌شده متفاوت در چند سطر است؛ تا تعیین قاعده ارزش‌گذاری، رسید قطعی نمی‌شود.';
  END IF;

  -- روش قیمت‌گذاری **داده** است، نه شرطی در کد. یک بار خوانده می‌شود تا
  -- در میانه یک رسید عوض نشود.
  v_last_cost := platform.setting_text('costing.method', 'moving_weighted_average')
                 = 'last_purchase';

  FOR v_line IN
    SELECT variation_id, qty, landed_unit_cost, line_amount, charge_alloc
      FROM purchasing.receipt_line WHERE receipt_id = p_receipt
  LOOP
    -- Revalue existing stock only. Revaluing the incoming line would replace
    -- its exact extended cost with rounded unit cost * quantity, losing rials.
    PERFORM inventory.lock_stock(v_line.variation_id,r.warehouse_id);
    IF v_last_cost THEN
      v_reval := v_reval + inventory.revalue_to_cost(
        v_line.variation_id, r.warehouse_id, v_line.landed_unit_cost,
        p_user, 'purchase_receipt', p_receipt, r.occurred_at,
        'تجدید ارزیابی به نرخ رسید ' || r.number);
    END IF;
    PERFORM inventory.apply_movement(
      v_line.variation_id, r.warehouse_id, v_line.qty,
      'purchase_receipt', 'purchase_receipt', p_receipt, p_user,
      v_line.landed_unit_cost, false, r.occurred_at, NULL, v_line.line_amount+v_line.charge_alloc);
  END LOOP;

  UPDATE purchasing.receipt
     SET goods_amount        = v_goods,
         charges_amount      = v_charges,
         total_payable       = v_goods + r.tax_amount + v_sup_payable,
         third_party_payable = v_other_payable,
         status              = 'posted',
         posted_at           = now()
   WHERE id = p_receipt;

  v_legs := jsonb_build_array(
              jsonb_build_object('leg','inventory','amount', v_goods + v_into_cost),
              jsonb_build_object('leg','input_tax','amount', r.tax_amount),
              jsonb_build_object('leg','payable',
                                 'amount', v_goods + r.tax_amount + v_sup_payable,
                                 'party_type','supplier','party_id', r.supplier_id),
              jsonb_build_object('leg','other_payable','amount', v_other_payable),
              -- دو سطر با **همان مبلغ علامت‌دار**: اگر نرخ تازه پایین‌تر از
              -- میانگین قبلی باشد مبلغ منفی می‌شود و post_entry خودش هر دو
              -- را برعکس می‌کند — یعنی زیانِ تعدیل، بدهکارِ ۵۱۰۲ می‌شود.
              -- مبلغ صفر اصلاً سطر نمی‌سازد، پس در روش میانگین موزون سند
              -- خرید دقیقاً همان قبلی می‌ماند.
              jsonb_build_object('leg','revaluation',        'amount', v_reval),
              jsonb_build_object('leg','revaluation_offset', 'amount', v_reval))
            || v_expense_legs
            || v_treasury_legs;

  v_entry := ledger.post_entry(
    'purchase_receipt', r.branch_id, platform.business_date(r.occurred_at),
    'رسید خرید ' || r.number, v_legs,
    'purchase_receipt', p_receipt, p_user);

  PERFORM platform.audit('purchase.post', 'purchase_receipt', p_receipt::text,
    jsonb_build_object('number', r.number, 'goods', v_goods, 'charges', v_charges,
                       'charges_into_cost', v_into_cost, 'charges_expensed', v_expensed,
                       'tax', r.tax_amount, 'supplier_payable', v_goods + r.tax_amount + v_sup_payable,
                       'third_party_payable', v_other_payable,
                       'costing_method', CASE WHEN v_last_cost THEN 'last_purchase'
                                              ELSE 'moving_weighted_average' END,
                       'revaluation', v_reval, 'entry', v_entry),
    p_user);

  RETURN v_entry;
END $$;


--
-- Name: posted_receipt_child_immutable(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.posted_receipt_child_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_posted boolean;
BEGIN
  SELECT bool_or(status = 'posted') INTO v_posted
    FROM purchasing.receipt
   WHERE id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.receipt_id END,
                CASE WHEN TG_OP <> 'DELETE' THEN NEW.receipt_id END);
  IF NOT coalesce(v_posted, false) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  -- تنها نوشتن مجاز روی سطر رسید ثبت‌شده: جلو رفتن «برگشتی» از برگشت از خرید.
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'receipt_line'
     AND (to_jsonb(NEW) - 'returned_qty') = (to_jsonb(OLD) - 'returned_qty') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'سطر و هزینهٔ رسید ثبت‌شده تغییر نمی‌کند؛ اصلاح آن با برگشت از خرید است.';
END $$;


--
-- Name: posted_receipt_immutable(); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.posted_receipt_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'رسید ثبت‌شده تغییر نمی‌کند و حذف نمی‌شود؛ اصلاح آن با برگشت از خرید است.';
END $$;


--
-- Name: purchase_return_preview(uuid, jsonb); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.purchase_return_preview(p_receipt uuid, p_lines jsonb) RETURNS TABLE(goods_amount numeric, cost_amount numeric, tax_amount numeric, charge_loss numeric, payable_reduction numeric)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public'
    AS $$
#variable_conflict use_column
DECLARE
  rc              purchasing.receipt%ROWTYPE;
  v_line          record;
  v_goods         numeric := 0;
  v_cost          numeric := 0;
  v_tax           numeric := 0;
  v_line_cost     numeric;
  v_receipt_goods numeric;
  v_n             int;
BEGIN
  SELECT * INTO rc FROM purchasing.receipt WHERE id = p_receipt;
  IF NOT FOUND THEN RAISE EXCEPTION 'رسید خرید یافت نشد'; END IF;
  IF rc.status <> 'posted' THEN
    RAISE EXCEPTION 'رسید خرید هنوز ثبت نشده — چیزی نیامده که برگردد';
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'برگ برگشت بدون قلم قابل ثبت نیست';
  END IF;

  -- همان قید یکتای (برگه، سطر رسید) جدول برگشت: هر سطر رسید یک بار.
  SELECT count(*) - count(DISTINCT x->>'receiptLineId') INTO v_n FROM jsonb_array_elements(p_lines) x;
  IF v_n > 0 THEN RAISE EXCEPTION 'یک سطر رسید دو بار در برگه آمده است'; END IF;

  -- سطر باید به همین رسید بچسبد (همان سنجش `createDraft`).
  SELECT count(*) INTO v_n FROM jsonb_array_elements(p_lines) x
   WHERE NOT EXISTS (SELECT 1 FROM purchasing.receipt_line rl
                      WHERE rl.receipt_id = p_receipt AND rl.id::text = x->>'receiptLineId');
  IF v_n > 0 THEN RAISE EXCEPTION 'سطر برگشت به هیچ سطری از رسید نمی‌چسبد'; END IF;

  -- جمع کالای خودِ رسید — پایهٔ تسهیم مالیات (همان عبارت ثبت).
  SELECT coalesce(sum(round(qty * unit_price)), 0) INTO v_receipt_goods
    FROM purchasing.receipt_line WHERE receipt_id = p_receipt;

  FOR v_line IN
    SELECT (x->>'qty')::numeric(14,3) AS qty, rl.id AS receipt_line_id,
           rl.unit_price, rl.line_amount, rl.charge_alloc, rl.qty AS received_qty, rl.returned_qty
      FROM jsonb_array_elements(p_lines) x
      JOIN purchasing.receipt_line rl ON rl.id::text = x->>'receiptLineId' AND rl.receipt_id = p_receipt
  LOOP
    IF v_line.qty IS NULL OR v_line.qty <= 0 THEN
      RAISE EXCEPTION 'تعداد باید بزرگ‌تر از صفر باشد';
    END IF;
    IF v_line.returned_qty + v_line.qty > v_line.received_qty THEN
      RAISE EXCEPTION
        'بیشتر از آنچه رسید شده برگشت داده می‌شود: رسیدشده %، قبلاً برگشته %، درخواست %',
        v_line.received_qty, v_line.returned_qty, v_line.qty;
    END IF;

    IF v_line.returned_qty + v_line.qty = v_line.received_qty THEN
      SELECT v_line.line_amount + v_line.charge_alloc - coalesce(sum(x.cost_amount), 0)
        INTO v_line_cost FROM purchasing.purchase_return_line x JOIN purchasing.purchase_return y ON y.id = x.return_id
       WHERE x.receipt_line_id = v_line.receipt_line_id AND y.status = 'posted';
    ELSE
      v_line_cost := round((v_line.line_amount + v_line.charge_alloc) * v_line.qty / v_line.received_qty);
    END IF;

    v_goods := v_goods + round(v_line.qty * v_line.unit_price);
    v_cost  := v_cost + v_line_cost;
  END LOOP;

  v_tax := CASE WHEN v_receipt_goods > 0
                THEN round(rc.tax_amount * (v_goods + coalesce((SELECT sum(goods_amount) FROM purchasing.purchase_return
                       WHERE receipt_id = rc.id AND status = 'posted'), 0)) / v_receipt_goods)
                     - coalesce((SELECT sum(tax_amount) FROM purchasing.purchase_return WHERE receipt_id = rc.id AND status = 'posted'), 0)
                ELSE 0 END;

  RETURN QUERY SELECT v_goods, v_cost, v_tax, v_cost - v_goods, v_goods + v_tax;
END $$;


--
-- Name: FUNCTION purchase_return_preview(p_receipt uuid, p_lines jsonb); Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON FUNCTION purchasing.purchase_return_preview(p_receipt uuid, p_lines jsonb) IS 'پیش‌نمایش فقط‌خواندنی برگشت از خرید با همان عبارت‌های post_purchase_return (۰۶۲): بهای کالا، ارزش دفتری، مالیات، حمل برنگشتنی و کاهش بدهی (کالا + مالیات). برابری در db/test/purchase-return-preview.sql.';


--
-- Name: send_purchase_order(uuid, uuid); Type: FUNCTION; Schema: purchasing; Owner: -
--

CREATE FUNCTION purchasing.send_purchase_order(p_order uuid, p_user uuid DEFAULT NULL::uuid) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
  o    purchasing.purchase_order%ROWTYPE;
  v_fy smallint;
  v_n  int;
BEGIN
  SELECT * INTO o FROM purchasing.purchase_order WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'سفارش خرید یافت نشد'; END IF;
  IF o.status <> 'draft' THEN
    RAISE EXCEPTION 'سفارش % قبلاً فرستاده شده است', coalesce(o.number, '(بی‌شماره)');
  END IF;

  SELECT count(*) INTO v_n FROM purchasing.purchase_order_line WHERE order_id = p_order;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'سفارش بدون قلم فرستادنی نیست';
  END IF;

  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE platform.business_date(o.created_at) BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(o.created_at);
  END IF;

  o.number := platform.next_document_no(o.branch_id, 'purchase_order', v_fy);

  UPDATE purchasing.purchase_order
     SET number = o.number, status = 'sent', sent_at = now()
   WHERE id = p_order;

  -- ⚠️ هیچ `ledger.post_entry()` و هیچ `apply_movement()` اینجا نیست،
  --    و نباید باشد. سفارش یک تعهد است، نه یک رویداد مالی.
  PERFORM platform.audit('purchase.order_sent', 'purchase_order', p_order::text,
    jsonb_build_object('number', o.number, 'supplier', o.supplier_id, 'lines', v_n),
    p_user);

  RETURN o.number;
END $$;


--
-- Name: assert_gift_not_priced(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.assert_gift_not_priced() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_label text;
BEGIN
  SELECT o.label INTO v_label
    FROM sales.gift_option o
   WHERE o.code IN (NEW.wrap_code, NEW.color_code, NEW.flower_code) AND o.price > 0
   ORDER BY o.sort_order, o.code
   LIMIT 1;
  IF v_label IS NOT NULL THEN
    RAISE EXCEPTION 'گزینهٔ هدیهٔ «%» قیمت دارد و هنوز به فاکتور اضافه نمی‌شود: مبلغ بسته‌بندی در جمع فاکتور نمی‌آید و سرفصل و مالیاتش تصویب نشده است.', v_label;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_no_priced_gift_on_finalize(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.assert_no_priced_gift_on_finalize() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_label text := sales.priced_gift_option(NEW.id);
BEGIN
  IF v_label IS NOT NULL THEN
    RAISE EXCEPTION 'گزینهٔ هدیهٔ «%» قیمت دارد و مبلغش در این فاکتور نیامده است؛ پیش از نهایی‌کردن، بسته‌بندی را عوض یا حذف کنید.', v_label;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_pos_customer(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.assert_pos_customer(p_invoice uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE inv sales.invoice%ROWTYPE;
BEGIN
  SELECT * INTO inv FROM sales.invoice WHERE id=p_invoice FOR UPDATE;
  IF inv.channel='pos' AND inv.status IN ('draft','confirmed','partially_paid')
     AND NOT EXISTS (SELECT 1 FROM sales.customer WHERE id=inv.customer_id AND nullif(btrim(mobile_normalized),'') IS NOT NULL)
     AND platform.setting_bool('pos.require_customer', false) THEN
    RAISE EXCEPTION 'برای فروش صندوق، شماره مشتری را ثبت کنید.';
  END IF;
END $$;


--
-- Name: assert_sale_quantity(numeric); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.assert_sale_quantity(p_qty numeric) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE v_allowed boolean;
BEGIN
  IF p_qty = trunc(p_qty) THEN RETURN; END IF;
  SELECT value = 'true'::jsonb INTO v_allowed FROM platform.setting
    WHERE key = 'sales.allow_fractional_qty' FOR SHARE;
  IF v_allowed IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'تعداد تازهٔ فروش باید عدد صحیح باشد؛ فروش اعشاری در تنظیمات غیرفعال است';
  END IF;
END $$;


--
-- Name: assign_invoice_number(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.assign_invoice_number() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE v_number text;
BEGIN
  IF TG_OP='UPDATE' AND OLD.number IS NOT NULL THEN
    IF NEW.number IS DISTINCT FROM OLD.number THEN
      RAISE EXCEPTION 'شمارهٔ قطعی فاکتور تغییرپذیر نیست';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.number IS NULL THEN RETURN NEW; END IF;
  IF TG_OP<>'UPDATE' OR NEW.status<>'finalized' OR OLD.status NOT IN ('draft','confirmed','partially_paid') THEN
    RAISE EXCEPTION 'شمارهٔ فروش فقط هنگام نهایی‌سازی تخصیص می‌یابد';
  END IF;
  -- Internal posting identity stays unique without consuming a retail sale number.
  IF EXISTS (SELECT FROM sales.exchange e WHERE e.replacement_invoice_id=NEW.id AND e.receipt_root_id IS NOT NULL) THEN
    NEW.number := 'X-' || NEW.id::text;
    RETURN NEW;
  END IF;
  UPDATE sales.invoice_number_counter SET last_value=last_value+1 RETURNING last_value::text INTO v_number;
  IF v_number IS NULL OR length(v_number)>64 THEN RAISE EXCEPTION 'ظرفیت شمارهٔ فاکتور پایان یافته است'; END IF;
  INSERT INTO sales.invoice_number(invoice_id,number) VALUES(NEW.id,v_number);
  NEW.number := v_number;
  RETURN NEW;
END $$;


--
-- Name: auto_close_due_shifts(uuid, uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.auto_close_due_shifts(p_actor uuid, p_user uuid DEFAULT NULL::uuid, p_branch uuid DEFAULT NULL::uuid) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE s sales.cash_shift%ROWTYPE; issue text; batch uuid; post_sales boolean; ended integer := 0;
BEGIN
  FOR s IN SELECT * FROM sales.cash_shift WHERE status='open' AND sale_ended_at IS NULL
    AND (p_user IS NULL OR user_id=p_user) AND (p_branch IS NULL OR branch_id=p_branch)
    AND sale_cutoff_at<=clock_timestamp() ORDER BY sale_cutoff_at,id FOR UPDATE SKIP LOCKED
  LOOP
    issue := NULL;
    post_sales := false;
    IF EXISTS (SELECT 1 FROM treasury.payment p LEFT JOIN sales.invoice i ON i.id=p.invoice_id
      WHERE (p.shift_id=s.id OR i.shift_id=s.id) AND p.status IN ('initiated','pending','unknown')) THEN
      issue := 'نتیجهٔ دریافت وجه مشخص نیست؛ با مرجع پرداخت تطبیق دهید.';
    ELSIF EXISTS (SELECT FROM sales.invoice i WHERE i.shift_id=s.id AND i.status IN ('confirmed','partially_paid')) THEN
      issue := 'فاکتور نهایی‌نشده در شیفت وجود دارد. وضعیت پرداخت را بررسی کنید.';
    ELSIF EXISTS (SELECT FROM sales.invoice i WHERE i.shift_id=s.id
          AND i.status IN ('finalized','paid','partially_returned','returned')
          AND platform.business_date(i.occurred_at)<>platform.business_date(s.opened_at)) THEN
      issue := 'تاریخ فروش با شروع شیفت فرق دارد. ثبت تفکیکی روزها لازم است.';
    ELSIF s.opening_cash<>0 OR EXISTS (SELECT 1 FROM sales.shift_cash_flows(s.id) f
      WHERE f.cash_in<>0 OR f.cash_out<>0 OR f.tx_in<>0 OR f.tx_out<>0) THEN
      issue := 'گردش نقد یا تنخواه ثبت شده؛ شمارش واقعی کشو لازم است.';
      post_sales := true;
    ELSE
      BEGIN
        PERFORM sales.close_shift(s.id,0,p_actor,'بستن خودکار شیفت بدون نقد در پایان روز تهران');
      EXCEPTION WHEN OTHERS THEN
        issue := 'بستن مالی انجام نشد؛ پرداخت، خزانه و دورهٔ دفتر را بررسی کنید.';
      END;
    END IF;
    -- فقط فروش قطعی بدون دریافت نامشخص ثبت می‌شود. شمارش واقعی کشو به بعد موکول می‌شود.
    IF post_sales THEN
      SELECT id INTO batch FROM ledger.posting_batch WHERE shift_id=s.id AND kind='shift' AND status='open';
      IF batch IS NOT NULL THEN
        BEGIN
          PERFORM sales.post_batch(batch,p_actor);
        EXCEPTION WHEN OTHERS THEN
          issue := 'ثبت فروش انجام نشد. دورهٔ مالی، فاکتور و قواعد دفتر را بررسی کنید.';
          PERFORM platform.audit('shift.post_failed','cash_shift',s.id::text,
              jsonb_build_object('sqlstate',SQLSTATE),p_actor);
        END;
      END IF;
    END IF;
    UPDATE sales.cash_shift SET sale_ended_at=s.sale_cutoff_at,close_review=issue WHERE id=s.id;
    PERFORM platform.audit('shift.midnight','cash_shift',s.id::text,jsonb_build_object('review',issue),p_actor);
    ended := ended+1;
  END LOOP;
  RETURN ended;
END $$;


--
-- Name: basket_events(date, date, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.basket_events(p_from date, p_to date, p_branch uuid) RETURNS TABLE(day date, channel text, kind text, customer_id uuid, purchase_day date, net numeric, sold_qty numeric, net_qty numeric, sale_lines bigint)
    LANGUAGE sql STABLE
    AS $$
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


--
-- Name: cash_shift_open_draft_cash_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.cash_shift_open_draft_cash_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.status = 'open' AND NEW.status <> 'open' AND EXISTS (
       SELECT 1 FROM treasury.payment p
         JOIN treasury.payment_method m ON m.code = p.method_code
         JOIN sales.invoice i ON i.id = p.invoice_id
        WHERE p.shift_id = OLD.id AND m.kind = 'cash' AND p.direction = 'in'
          AND p.status IN ('succeeded','settled','reconciled')
          AND i.status IN ('draft','confirmed','partially_paid')) THEN
    RAISE EXCEPTION 'کشو با نقدِ فاکتور نهایی‌نشده (فروش اینستاگرام) بسته نمی‌شود؛ ابتدا آن فاکتور را نهایی یا برگشت کنید';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: check_draft_hold(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.check_draft_hold() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE target uuid;
BEGIN
  IF TG_TABLE_NAME = 'invoice' THEN target := OLD.id;
  ELSIF TG_OP = 'DELETE' THEN target := OLD.invoice_id;
  ELSE target := NEW.invoice_id;
  END IF;
  IF target IS NOT NULL AND EXISTS (
    SELECT 1 FROM sales.invoice i JOIN sales.invoice_review r ON r.invoice_id=i.id
    WHERE i.id=target AND i.status='draft'
  ) THEN RAISE EXCEPTION 'برای تغییر پیش‌نویس معلق ابتدا ادامهٔ پیش‌نویس را بزنید'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;


--
-- Name: check_gift_kinds(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.check_gift_kinds() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE k text;
BEGIN
  IF NEW.wrap_code IS NOT NULL THEN
    SELECT kind INTO k FROM sales.gift_option WHERE code = NEW.wrap_code;
    IF k <> 'wrap' THEN RAISE EXCEPTION '«%» یک شیوه بسته‌بندی نیست.', NEW.wrap_code; END IF;
  END IF;
  IF NEW.color_code IS NOT NULL THEN
    SELECT kind INTO k FROM sales.gift_option WHERE code = NEW.color_code;
    IF k <> 'color' THEN RAISE EXCEPTION '«%» یک رنگ نیست.', NEW.color_code; END IF;
  END IF;
  IF NEW.flower_code IS NOT NULL THEN
    SELECT kind INTO k FROM sales.gift_option WHERE code = NEW.flower_code;
    IF k <> 'flower' THEN RAISE EXCEPTION '«%» یک گل نیست.', NEW.flower_code; END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: check_shift_posting_dates(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.check_shift_posting_dates() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM sales.cash_shift s JOIN sales.invoice i ON i.shift_id=s.id
    WHERE s.id=NEW.shift_id AND i.posting_batch_id=NEW.id
      AND i.status IN ('finalized','paid','partially_returned','returned')
      AND platform.business_date(i.occurred_at)<>NEW.business_date
      AND (NOT EXISTS (SELECT FROM ledger.journal_entry e WHERE e.ref_type='posting_batch'
        AND e.ref_id=NEW.id AND e.kind='sale_shift' AND e.status IN ('confirmed','final')
        AND e.entry_date=platform.business_date(i.occurred_at))
        OR (i.cogs_amount>0 AND NOT EXISTS (SELECT FROM ledger.journal_entry e WHERE e.ref_type='posting_batch'
          AND e.ref_id=NEW.id AND e.kind='shift_cogs' AND e.status IN ('confirmed','final')
          AND e.entry_date=platform.business_date(i.occurred_at))))
  ) THEN
    RAISE EXCEPTION 'شیفت قدیمی نیاز به ثبت تفکیکی فروش به تاریخ هر فاکتور دارد';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: claim_provider_intent(uuid, integer, text, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.claim_provider_intent(p_intent uuid, p_version integer, p_operation text, p_actor uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE i sales.provider_intent%ROWTYPE; e sales.provider_intent_event%ROWTYPE; state text; claim uuid:=platform.uuid_v7();
BEGIN
 SELECT * INTO i FROM sales.provider_intent WHERE id=p_intent FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'قصد یافت نشد'; END IF;
 PERFORM sales.provider_store_guard(p_actor,i.branch_id,'settings.security');
 SELECT * INTO e FROM sales.provider_intent_event WHERE intent_id=p_intent ORDER BY version DESC LIMIT 1;
 IF coalesce(e.version,0)<>p_version THEN RAISE EXCEPTION 'نسخه قصد تغییر کرده است'; END IF;
 state:=coalesce(e.state,'created');
 IF NOT ((p_operation='token' AND state='created') OR (p_operation='verify' AND state='token_ready')
 OR (p_operation='settle' AND state='verified') OR (p_operation='status' AND state='unknown'
   AND EXISTS(SELECT 1 FROM sales.provider_intent_event WHERE intent_id=p_intent AND evidence ? 'paymentToken')))
 THEN RAISE EXCEPTION 'گذار قصد مجاز نیست؛ نتیجه نامعلوم مجوز تلاش تازه نیست'; END IF;
 INSERT INTO sales.provider_intent_event(intent_id,version,state,operation,claim_id,expires_at,actor_id)
 VALUES(p_intent,p_version+1,p_operation||'_claimed',p_operation,claim,clock_timestamp()+interval '30 seconds',p_actor);
 RETURN claim;
END $$;


--
-- Name: clear_invoice_gift(uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.clear_invoice_gift(p_invoice uuid, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE v_status text;
BEGIN
  SELECT status INTO v_status FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد.'; END IF;
  IF v_status NOT IN ('draft','confirmed','partially_paid') THEN
    RAISE EXCEPTION 'فاکتور نهایی شده است و بسته‌بندی‌اش عوض نمی‌شود.';
  END IF;
  DELETE FROM sales.invoice_gift WHERE invoice_id = p_invoice;
  PERFORM platform.audit('invoice.clear_gift', 'invoice', p_invoice::text, NULL, p_user);
END $$;


--
-- Name: close_channel_day(uuid, text, date, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.close_channel_day(p_branch uuid, p_channel text, p_date date, p_user uuid DEFAULT NULL::uuid) RETURNS TABLE(sale_entry uuid, cogs_entry uuid)
    LANGUAGE plpgsql
    AS $$
DECLARE v_batch uuid;
BEGIN
  SELECT id INTO v_batch FROM ledger.posting_batch
   WHERE kind = 'channel_day' AND branch_id = p_branch
     AND channel = p_channel AND business_date = p_date;

  IF v_batch IS NULL THEN
    RAISE EXCEPTION
      'دوره ثبتی برای کانال «%» در تاریخ % وجود ندارد (هیچ فاکتوری نهایی نشده است).',
      p_channel, p_date;
  END IF;

  RETURN QUERY SELECT r.sale_entry, r.cogs_entry FROM sales.post_batch(v_batch, p_user) r;
END $$;


--
-- Name: close_due_channel_days(uuid, timestamp with time zone); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.close_due_channel_days(p_actor uuid, p_now timestamp with time zone DEFAULT now()) RETURNS TABLE(batch_id uuid, branch_id uuid, channel text, business_date date, sale_entry uuid, cogs_entry uuid, skipped text)
    LANGUAGE sql
    AS $$
  SELECT * FROM sales.close_due_channel_days(p_actor, p_now, NULL::uuid[]);
$$;


--
-- Name: FUNCTION close_due_channel_days(p_actor uuid, p_now timestamp with time zone); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.close_due_channel_days(p_actor uuid, p_now timestamp with time zone) IS 'دوره‌های کانال آنلاینِ روزهای گذشته را می‌بندد. موجودی را دست نمی‌زند — فقط سند حسابداری. دوره امروز هرگز بسته نمی‌شود.';


--
-- Name: close_due_channel_days(uuid, timestamp with time zone, uuid[]); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.close_due_channel_days(p_actor uuid, p_now timestamp with time zone, p_branches uuid[]) RETURNS TABLE(batch_id uuid, branch_id uuid, channel text, business_date date, sale_entry uuid, cogs_entry uuid, skipped text)
    LANGUAGE plpgsql
    AS $$
DECLARE
  b record;
  grace interval := make_interval(hours => platform.setting_int('sales.auto_close_after_hours',2));
  today date := platform.business_date(p_now);
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'بستن دوره ثبت بدون کاربر عامل مجاز نیست.'; END IF;
  IF NOT platform.setting_bool('sales.auto_close_channel_day',true) THEN RETURN; END IF;
  FOR b IN
    SELECT pb.id,pb.branch_id,pb.channel,pb.business_date
    FROM ledger.posting_batch pb
    WHERE pb.kind='channel_day' AND pb.status='open'
      AND (p_branches IS NULL OR pb.branch_id=ANY(p_branches))
      AND pb.business_date<today AND p_now>=platform.business_day_start(pb.business_date+1)+grace
    ORDER BY pb.business_date,pb.branch_id,pb.channel
    FOR UPDATE OF pb SKIP LOCKED
  LOOP
    batch_id:=b.id; branch_id:=b.branch_id; channel:=b.channel; business_date:=b.business_date;
    sale_entry:=NULL; cogs_entry:=NULL; skipped:=NULL;
    BEGIN
      IF EXISTS (SELECT FROM sales.invoice WHERE posting_batch_id=b.id AND status IN ('draft','confirmed','partially_paid')) THEN
        skipped:='فاکتور نهایی‌نشده دارد';
      ELSIF NOT EXISTS (SELECT FROM sales.invoice WHERE posting_batch_id=b.id
                         AND status IN ('finalized','paid','partially_returned','returned')) THEN
        skipped:='فاکتور نهایی‌شده‌ای ندارد';
      ELSE
        SELECT s.sale_entry,s.cogs_entry INTO sale_entry,cogs_entry FROM sales.post_batch(b.id,p_actor) s;
      END IF;
    EXCEPTION
      WHEN transaction_rollback THEN RAISE;
      WHEN OTHERS THEN
        -- A subtransaction rolls back both entries, numbering and the audit together.
        sale_entry:=NULL; cogs_entry:=NULL;
        skipped:=format('ثبت این دوره انجام نشد (%s)',SQLSTATE);
        UPDATE ledger.posting_batch SET close_error_code=SQLSTATE,close_attempted_at=clock_timestamp()
          WHERE id=b.id AND status='open';
    END;
    RETURN NEXT;
  END LOOP;
END $$;


--
-- Name: close_shift(uuid, platform.money, uuid, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.close_shift(p_shift uuid, p_counted_cash platform.money, p_user uuid DEFAULT NULL::uuid, p_note text DEFAULT NULL::text) RETURNS TABLE(sale_entry uuid, cogs_entry uuid, variance platform.money)
    LANGUAGE plpgsql
    AS $$
DECLARE
  s          sales.cash_shift%ROWTYPE;
  v_batch    uuid;
  v_sale     uuid;
  v_cogs_e   uuid;
  v_cash_in  platform.money := 0;
  v_cash_out platform.money := 0;
  v_tx_in    platform.money := 0;
  v_tx_out   platform.money := 0;
  v_expected platform.money;
  v_variance platform.money;
  v_date     date;
BEGIN
  SELECT * INTO s FROM sales.cash_shift WHERE id = p_shift FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'شیفت یافت نشد'; END IF;
  IF s.status <> 'open' THEN RAISE EXCEPTION 'شیفت قبلاً بسته شده است'; END IF;

  IF EXISTS (SELECT 1 FROM sales.invoice
              WHERE shift_id = p_shift
                AND status IN ('confirmed','partially_paid')) THEN
    RAISE EXCEPTION 'شیفت با فاکتور نهایی‌نشده بسته نمی‌شود';
  END IF;

  IF EXISTS (SELECT 1 FROM treasury.transaction
              WHERE shift_id = p_shift AND status = 'draft') THEN
    RAISE EXCEPTION 'شیفت با تراکنش خزانه‌ی ثبت‌نشده بسته نمی‌شود';
  END IF;

  IF s.sale_ended_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM treasury.payment p LEFT JOIN sales.invoice i ON i.id=p.invoice_id
    WHERE (p.shift_id=s.id OR i.shift_id=s.id) AND p.status IN ('initiated','pending','unknown')
  ) THEN RAISE EXCEPTION 'نتیجهٔ پرداخت شیفت هنوز مشخص نیست؛ ابتدا آن را تطبیق دهید'; END IF;
  v_date := platform.business_date(s.opened_at);

  SELECT id INTO v_batch FROM ledger.posting_batch
   WHERE kind = 'shift' AND shift_id = p_shift;
  IF v_batch IS NULL THEN
    INSERT INTO ledger.posting_batch (branch_id, kind, shift_id, business_date)
    VALUES (s.branch_id, 'shift', p_shift, v_date)
    ON CONFLICT DO NOTHING RETURNING id INTO v_batch;
    IF v_batch IS NULL THEN
      SELECT id INTO v_batch FROM ledger.posting_batch
       WHERE kind = 'shift' AND shift_id = p_shift;
    END IF;
  END IF;

  SELECT r.sale_entry, r.cogs_entry INTO v_sale, v_cogs_e
    FROM sales.post_batch(v_batch, p_user) r;

  -- ۱) نقد فروش و بازپرداخت مرجوعی
  SELECT coalesce(sum(p.amount) FILTER (WHERE p.direction = 'in'),  0),
         coalesce(sum(p.amount) FILTER (WHERE p.direction = 'out'), 0)
    INTO v_cash_in, v_cash_out
    FROM treasury.payment p
    JOIN treasury.payment_method m ON m.code = p.method_code
   WHERE p.shift_id = p_shift AND m.kind = 'cash'
     AND p.status IN ('succeeded','settled','reconciled');

  -- ۲) هر حرکت نقد غیرفروشی که به همین شیفت نسبت داده شده
  SELECT coalesce(sum(t.amount) FILTER (WHERE ta.kind = 'cash_box'), 0),
         coalesce(sum(t.amount) FILTER (WHERE fa.kind = 'cash_box'), 0)
    INTO v_tx_in, v_tx_out
    FROM treasury.transaction t
    LEFT JOIN treasury.account ta ON ta.id = t.to_account_id
    LEFT JOIN treasury.account fa ON fa.id = t.from_account_id
   WHERE t.shift_id = p_shift AND t.status = 'posted';

  v_expected := s.opening_cash + v_cash_in + v_tx_in - v_cash_out - v_tx_out;
  v_variance := p_counted_cash - v_expected;

  IF v_variance <> 0 THEN
    PERFORM ledger.post_entry(
      'shift_variance', s.branch_id, v_date,
      'مغایرت صندوق — شیفت ' || to_char(s.opened_at, 'YYYY-MM-DD HH24:MI'),
      jsonb_build_array(
        jsonb_build_object('leg','cash',    'amount', v_variance),
        jsonb_build_object('leg','variance','amount', v_variance)),
      'cash_shift', p_shift, p_user);
  END IF;

  UPDATE sales.cash_shift
     SET closed_at = now(), counted_cash = p_counted_cash,
         expected_cash = v_expected, variance = v_variance,
         variance_note = p_note, close_review = NULL, status = 'closed'
   WHERE id = p_shift;

  PERFORM platform.audit('shift.close', 'cash_shift', p_shift::text,
    jsonb_build_object('opening', s.opening_cash,
                       'sale_cash_in', v_cash_in, 'refund_cash_out', v_cash_out,
                       'treasury_in', v_tx_in,    'treasury_out', v_tx_out,
                       'expected', v_expected, 'counted', p_counted_cash,
                       'variance', v_variance),
    p_user, p_note);

  RETURN QUERY SELECT v_sale, v_cogs_e, v_variance;
END $$;


--
-- Name: create_provider_intent(uuid, text, uuid, text, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.create_provider_intent(p_invoice uuid, p_provider text, p_key uuid, p_revision text, p_actor uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE inv sales.invoice%ROWTYPE; existing sales.provider_intent%ROWTYPE; snap jsonb; amount numeric; result uuid;
BEGIN
 SELECT * INTO inv FROM sales.invoice WHERE id=p_invoice FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد'; END IF;
 PERFORM sales.provider_store_guard(p_actor,inv.branch_id,'sale.create');
 SELECT * INTO existing FROM sales.provider_intent WHERE actor_id=p_actor AND idempotency_key=p_key;
 IF FOUND THEN
   IF existing.invoice_id<>p_invoice OR existing.provider<>p_provider OR existing.config_revision<>p_revision
   THEN RAISE EXCEPTION 'کلید قصد با درخواست متفاوت استفاده شده است'; END IF;
   RETURN existing.id;
 END IF;
 IF inv.channel<>'web' OR inv.status NOT IN ('draft','confirmed','partially_paid') OR NOT EXISTS(SELECT 1 FROM sales.invoice_line WHERE invoice_id=p_invoice)
 THEN RAISE EXCEPTION 'قصد آفلاین فقط برای فاکتور باز سایت است'; END IF;
 SELECT coalesce(sum(net_amount+tax_amount),0)+inv.shipping_amount INTO amount FROM sales.invoice_line WHERE invoice_id=p_invoice;
 SELECT jsonb_build_object('invoiceId',inv.id,'branchId',inv.branch_id,'currency','IRR','amount',amount::text,
   'shippingAmount',inv.shipping_amount::text,'lines',jsonb_agg(jsonb_build_object('lineId',id,'variationId',variation_id,
   'qty',qty::text,'unitPrice',unit_price::text,'netAmount',net_amount::text,'taxAmount',tax_amount::text) ORDER BY line_no))
 INTO snap FROM sales.invoice_line WHERE invoice_id=p_invoice;
 INSERT INTO sales.provider_intent(invoice_id,branch_id,actor_id,provider,channel,idempotency_key,config_revision,amount,snapshot,snapshot_hash)
 VALUES(p_invoice,inv.branch_id,p_actor,p_provider,'online',p_key,p_revision,amount,snap,encode(public.digest(snap::text,'sha256'),'hex'))
 ON CONFLICT(actor_id,idempotency_key) DO NOTHING RETURNING id INTO result;
 IF result IS NULL THEN
   SELECT * INTO existing FROM sales.provider_intent WHERE actor_id=p_actor AND idempotency_key=p_key;
   IF existing.invoice_id<>p_invoice OR existing.provider<>p_provider OR existing.config_revision<>p_revision
   THEN RAISE EXCEPTION 'کلید قصد با درخواست متفاوت استفاده شده است'; END IF;
   RETURN existing.id;
 END IF;
 PERFORM platform.audit('provider.intent.create','provider_intent',result::text,jsonb_build_object('invoiceId',p_invoice,'provider',p_provider),p_actor);
 RETURN result;
END $$;


--
-- Name: customer_print_name(text, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.customer_print_name(p_name text, p_title text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $_$
 SELECT CASE WHEN nullif(trim(p_name),'') IS NULL THEN NULL
   WHEN p_title IS NULL OR trim(p_name) ~ '^(آقا|آقای|خانم)([[:space:]‌]|$)' THEN trim(p_name)
   WHEN p_title='mr' THEN 'آقا ' || trim(p_name)
   ELSE 'خانم ' || trim(p_name) END
$_$;


--
-- Name: daily_received_split(uuid, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.daily_received_split(p_branch uuid, p_date date DEFAULT platform.business_date()) RETURNS TABLE(business_date date, received_amount platform.money, same_day_amount platform.money, earlier_amount platform.money)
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


--
-- Name: FUNCTION daily_received_split(p_branch uuid, p_date date); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.daily_received_split(p_branch uuid, p_date date) IS 'وجه دریافتی یک روز (همان cash در sales.daily_summary) به تفکیک تاریخ فاکتور مبدأ: همان روز و روزهای قبل. same_day + earlier = received_amount.';


--
-- Name: daily_summary(uuid, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.daily_summary(p_branch uuid, p_date date DEFAULT platform.business_date()) RETURNS TABLE(business_date date, sales_amount platform.money, received_amount platform.money, profit_amount platform.money, invoice_count bigint, return_count bigint)
    LANGUAGE sql STABLE
    AS $$
  SELECT p_date,coalesce(sum(a.net),0),coalesce(sum(a.received),0),coalesce(sum(a.profit),0),
         count(*) FILTER (WHERE a.kind='sale'),count(*) FILTER (WHERE a.kind='return')
    FROM sales.dashboard_events(p_branch,p_date,p_date) a;
$$;


--
-- Name: FUNCTION daily_summary(p_branch uuid, p_date date); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.daily_summary(p_branch uuid, p_date date) IS 'فروش، وجه دریافتی و سود یک شعبه در یک روز کاری. مرجوعی از هر سه کم می‌شود. این سه هرگز زیر «دخل» جمع نمی‌شوند.';


--
-- Name: daily_summary_by_channel(uuid, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.daily_summary_by_channel(p_branch uuid, p_date date DEFAULT platform.business_date()) RETURNS TABLE(business_date date, channel text, sales_amount platform.money, received_amount platform.money, profit_amount platform.money, invoice_count bigint, return_count bigint)
    LANGUAGE sql STABLE
    AS $$
  SELECT a.business_date,a.channel,a.sales_amount,a.received_amount,a.profit_amount,a.invoice_count,a.return_count
    FROM sales.dashboard_channel_activity(p_branch,p_date) a ORDER BY a.sales_amount DESC,a.channel;
$$;


--
-- Name: FUNCTION daily_summary_by_channel(p_branch uuid, p_date date); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.daily_summary_by_channel(p_branch uuid, p_date date) IS 'خلاصه روز به تفکیک کانال فاکتور. جمع سطرها دقیقاً برابر sales.daily_summary است؛ مرجوعی و بازپرداخت به کانال فاکتور اصلی می‌خورند.';


--
-- Name: daily_summary_hourly(uuid, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.daily_summary_hourly(p_branch uuid, p_date date DEFAULT platform.business_date()) RETURNS TABLE(business_date date, hour_of_day smallint, sales_amount platform.money, received_amount platform.money, profit_amount platform.money, invoice_count bigint, return_count bigint, payment_count bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT * FROM sales.daily_summary_hourly_until(p_branch, p_date, platform.business_day_start(p_date + 1));
$$;


--
-- Name: FUNCTION daily_summary_hourly(p_branch uuid, p_date date); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.daily_summary_hourly(p_branch uuid, p_date date) IS 'خلاصه روز به تفکیک ساعت کاری (۲۴ سطر). جمع سطرها دقیقاً برابر sales.daily_summary است؛ مرجوعی در ساعت خودش کم می‌شود.';


--
-- Name: daily_summary_hourly_until(uuid, date, timestamp with time zone); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.daily_summary_hourly_until(p_branch uuid, p_date date, p_cutoff timestamp with time zone) RETURNS TABLE(business_date date, hour_of_day smallint, sales_amount platform.money, received_amount platform.money, profit_amount platform.money, invoice_count bigint, return_count bigint, payment_count bigint)
    LANGUAGE sql STABLE
    AS $$
  WITH events AS (
    SELECT platform.business_hour(a.occurred_at) AS hour,a.*
      FROM sales.dashboard_events(p_branch,p_date,p_date) a WHERE a.occurred_at < p_cutoff
  )
  SELECT p_date,h::smallint,coalesce(sum(a.net),0),coalesce(sum(a.received),0),coalesce(sum(a.profit),0),
         count(*) FILTER (WHERE a.kind='sale'),count(*) FILTER (WHERE a.kind='return'),count(*) FILTER (WHERE a.kind='payment')
    FROM generate_series(0,23) h LEFT JOIN events a ON a.hour=h GROUP BY h ORDER BY h;
$$;


--
-- Name: FUNCTION daily_summary_hourly_until(p_branch uuid, p_date date, p_cutoff timestamp with time zone); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.daily_summary_hourly_until(p_branch uuid, p_date date, p_cutoff timestamp with time zone) IS 'خلاصه ساعتی یک روز کاری فقط با رویدادهای پیش از p_cutoff (نیم‌باز). با مرز پایان روز، دقیقاً sales.daily_summary_hourly است.';


--
-- Name: daily_summary_range(uuid, date, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.daily_summary_range(p_branch uuid, p_from date, p_to date) RETURNS TABLE(business_date date, sales_amount platform.money, received_amount platform.money, profit_amount platform.money, invoice_count bigint, return_count bigint, payment_count bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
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


--
-- Name: FUNCTION daily_summary_range(p_branch uuid, p_from date, p_to date); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.daily_summary_range(p_branch uuid, p_from date, p_to date) IS 'خلاصه روز برای هر روزِ یک بازه (حداکثر ۴۰۰ روز، یک سطر برای هر روز). هر سطر دقیقاً برابر sales.daily_summary همان روز است.';


--
-- Name: dashboard_channel_activity(uuid, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.dashboard_channel_activity(p_branch uuid, p_date date DEFAULT platform.business_date()) RETURNS TABLE(business_date date, channel text, sales_amount platform.money, received_amount platform.money, profit_amount platform.money, invoice_count bigint, return_count bigint, exchange_count bigint)
    LANGUAGE sql STABLE
    AS $$
  SELECT p_date,a.channel,sum(a.net),sum(a.received),sum(a.profit),count(*) FILTER (WHERE a.kind='sale'),
         count(*) FILTER (WHERE a.kind='return'),count(*) FILTER (WHERE a.kind='exchange')
    FROM sales.dashboard_events(p_branch,p_date,p_date) a GROUP BY a.channel ORDER BY 3 DESC,2;
$$;


--
-- Name: dashboard_events(uuid, date, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.dashboard_events(p_branch uuid, p_from date, p_to date) RETURNS TABLE(occurred_at timestamp with time zone, channel text, kind text, net numeric, profit numeric, received numeric)
    LANGUAGE sql STABLE
    AS $$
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


--
-- Name: dashboard_payment_mix(uuid, date, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.dashboard_payment_mix(p_branch uuid, p_from date, p_to date) RETURNS TABLE(method_code text, method_name text, received_amount platform.money, refunded_amount platform.money, net_amount platform.money, payment_count bigint, refund_count bigint)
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


--
-- Name: FUNCTION dashboard_payment_mix(p_branch uuid, p_from date, p_to date); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.dashboard_payment_mix(p_branch uuid, p_from date, p_to date) IS 'ترکیب روش پرداخت در بازه: ورودی، بازپرداخت و خالص هر روش (شعبهٔ NULL = همه). جمع خالص دقیقاً جمع received_amount خلاصهٔ روز است.';


--
-- Name: dashboard_period(uuid, date, date); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.dashboard_period(p_branch uuid, p_from date, p_to date) RETURNS TABLE(channel text, invoice_count bigint, gross_amount platform.money, return_count bigint, return_amount platform.money, sales_amount platform.money, profit_amount platform.money, average_invoice platform.money)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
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


--
-- Name: FUNCTION dashboard_period(p_branch uuid, p_from date, p_to date); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.dashboard_period(p_branch uuid, p_from date, p_to date) IS 'خلاصهٔ دوره به تفکیک کانال (حداکثر ۴۰۰ روز؛ شعبهٔ NULL = همه). جمع کانال‌ها دقیقاً جمع daily_summary_range همان بازه است.';


--
-- Name: ensure_public_token(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.ensure_public_token(p_invoice uuid) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE v_token text;
BEGIN
  SELECT public_token INTO v_token FROM sales.invoice WHERE id = p_invoice;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'فاکتور یافت نشد';
  END IF;
  IF v_token IS NOT NULL THEN
    RETURN v_token;                    -- Idempotent: لینک عوض نمی‌شود
  END IF;

  v_token := encode(gen_random_bytes(24), 'base64');
  -- base64 در URL معنا عوض می‌کند؛ base64url دستی.
  v_token := replace(replace(rtrim(v_token, '='), '+', '-'), '/', '_');

  UPDATE sales.invoice SET public_token = v_token WHERE id = p_invoice;
  RETURN v_token;
END $$;


--
-- Name: FUNCTION ensure_public_token(p_invoice uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.ensure_public_token(p_invoice uuid) IS 'توکن نشانی عمومی فاکتور. Idempotent — لینکی که یک بار پیامک شده، عوض نمی‌شود.';


--
-- Name: exchange_allocation(numeric, numeric, numeric, numeric, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_allocation(p_returned numeric, p_replacement numeric, p_debt numeric, p_funds numeric, p_policy text) RETURNS TABLE(debt_applied numeric, transfer_amount numeric, funded_transfer numeric, collect_amount numeric, refund_amount numeric)
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE v_available numeric;
BEGIN
 IF p_returned<=0 OR p_replacement<=0 OR p_debt<0 OR p_funds<0 THEN
   RAISE EXCEPTION 'مقادیر تسویه تعویض نامعتبر است';
 END IF;
 IF p_debt>0 AND p_policy NOT IN ('debt_first','carry_debt') THEN
   RAISE EXCEPTION 'مدیر باید سیاست بدهی تعویض را در تنظیمات تعیین کند';
 END IF;
 debt_applied:=CASE WHEN p_policy='debt_first' THEN least(p_returned,p_debt) ELSE 0 END;
 v_available:=p_returned-debt_applied;
 transfer_amount:=least(v_available,p_replacement);
 collect_amount:=greatest(p_replacement-v_available,0);
 refund_amount:=greatest(v_available-p_replacement,0);
 IF refund_amount>p_funds THEN
   RAISE EXCEPTION 'اختلاف قابل بازپرداخت (%) از وجه واقعی باقی‌مانده (%) بیشتر است؛ سیاست حفظ بدهی با این بازپرداخت سازگار نیست. تصمیم مدیر لازم است.',refund_amount,p_funds;
 END IF;
 funded_transfer:=least(transfer_amount,p_funds-refund_amount);
 RETURN NEXT;
END $$;


--
-- Name: exchange_ancestors(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_ancestors(p_invoice uuid) RETURNS TABLE(invoice_id uuid)
    LANGUAGE sql STABLE
    AS $$
 WITH RECURSIVE chain(id) AS (
   SELECT p_invoice UNION
   SELECT e.original_invoice_id FROM sales.exchange e JOIN chain c ON e.replacement_invoice_id=c.id
   WHERE e.funded_transfer>0
 ) SELECT id FROM chain
$$;


--
-- Name: exchange_complete(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_complete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE r sales.sale_return%ROWTYPE; i sales.invoice%ROWTYPE; o sales.invoice%ROWTYPE;
BEGIN
 SELECT * INTO r FROM sales.sale_return WHERE id=NEW.return_id;
 SELECT * INTO i FROM sales.invoice WHERE id=NEW.replacement_invoice_id;
 SELECT * INTO o FROM sales.invoice WHERE id=NEW.original_invoice_id;
 IF r.status<>'posted' OR r.invoice_id<>NEW.original_invoice_id
 OR i.status NOT IN ('finalized','paid','partially_returned','returned')
 OR i.payable_amount<>NEW.replacement_value OR r.net_amount+r.tax_amount<>NEW.returned_value
 OR r.receivable_applied<>NEW.debt_applied
 OR i.paid_amount<>NEW.collect_amount
 OR i.branch_id<>o.branch_id OR i.customer_id IS DISTINCT FROM o.customer_id
 OR EXISTS(SELECT 1 FROM inventory.warehouse WHERE id=i.warehouse_id AND kind IN ('defective','in_transit'))
 THEN RAISE EXCEPTION 'تعویض ناقص یا تسویه ناسازگار است'; END IF;
 IF EXISTS (SELECT FROM sales.open_exchange c WHERE c.return_id=r.id) THEN
   IF NOT EXISTS (SELECT FROM sales.open_exchange c
     JOIN ledger.journal_entry j ON j.id=c.adjustment_id AND j.ref_id=c.id AND j.ref_type='exchange_close'
     LEFT JOIN treasury.payment p ON p.id=c.refund_id AND p.return_id=r.id AND p.direction='out' AND p.status='succeeded'
     WHERE c.return_id=r.id AND c.root_id=NEW.receipt_root_id AND c.closed_at IS NOT NULL
       AND r.refund_amount=0 AND r.credit_applied=NEW.returned_value AND NEW.debt_applied=0
       AND coalesce(p.amount,0)=NEW.refund_amount)
   THEN RAISE EXCEPTION 'تسویهٔ تعویض باز ناقص است'; END IF;
 ELSIF r.kind<>'exchange' OR r.credit_applied<>0 OR r.refund_amount<>NEW.refund_amount THEN
   RAISE EXCEPTION 'تعویض ناقص یا تسویه ناسازگار است';
 END IF;
 PERFORM platform.audit('exchange.post','exchange',NEW.id::text,to_jsonb(NEW),NEW.actor_id);
 RETURN NULL;
END $$;


--
-- Name: exchange_funding(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_funding(p_invoice uuid) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
 SELECT coalesce(sum(CASE WHEN replacement_invoice_id=p_invoice THEN funded_transfer ELSE -funded_transfer END),0)
 FROM sales.exchange WHERE replacement_invoice_id=p_invoice OR original_invoice_id=p_invoice
$$;


--
-- Name: exchange_immutable(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN RAISE EXCEPTION 'سند تعویض تغییرناپذیر است'; END $$;


--
-- Name: exchange_in(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_in(p_invoice uuid) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
 SELECT coalesce(sum(transfer_amount),0) FROM sales.exchange WHERE replacement_invoice_id=p_invoice
$$;


--
-- Name: exchange_out(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_out(p_invoice uuid) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
 SELECT coalesce(sum(transfer_amount),0) FROM sales.exchange WHERE original_invoice_id=p_invoice
$$;


--
-- Name: exchange_payment_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_payment_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM sales.exchange WHERE original_invoice_id=OLD.invoice_id)
 AND (NEW.amount,NEW.status,NEW.direction,NEW.invoice_id) IS DISTINCT FROM (OLD.amount,OLD.status,OLD.direction,OLD.invoice_id)
 AND NOT (NEW.amount=OLD.amount AND NEW.direction=OLD.direction AND NEW.invoice_id=OLD.invoice_id
   AND OLD.status IN ('succeeded','settled','reconciled') AND NEW.status IN ('succeeded','settled','reconciled')) THEN
   RAISE EXCEPTION 'پشتوانه این پرداخت به تعویض منتقل شده؛ اصلاح به بررسی حسابدار نیاز دارد';
 END IF;
 RETURN NEW;
END $$;


--
-- Name: exchange_receipt_root(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchange_receipt_root(p_invoice uuid) RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT coalesce((SELECT receipt_root_id FROM sales.exchange WHERE replacement_invoice_id=p_invoice),p_invoice)
$$;


--
-- Name: exchanged_receipt_totals(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.exchanged_receipt_totals(p_root uuid) RETURNS TABLE(payable numeric, received numeric, due numeric, shipping numeric)
    LANGUAGE sql STABLE STRICT
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT sum(i.payable_amount-r.value),sum(p.amount+sales.receipt_allocated(i.id)-r.refunds),
    sum(greatest(i.payable_amount-i.paid_amount-sales.exchange_in(i.id)-sales.receipt_allocated(i.id)-r.debt,0)),
    sum(i.shipping_amount-r.shipping)
  FROM sales.receipt_members(p_root) member JOIN sales.invoice i ON i.id=member.id
  CROSS JOIN LATERAL (SELECT coalesce(sum(net_amount+tax_amount+shipping_amount),0) AS value,
    coalesce(sum(receivable_applied),0) AS debt,coalesce(sum(refund_amount+coalesce((SELECT p.amount FROM sales.open_exchange c JOIN treasury.payment p ON p.id=c.refund_id WHERE c.return_id=sales.sale_return.id),0)),0) AS refunds,
    coalesce(sum(shipping_amount),0) AS shipping FROM sales.sale_return WHERE invoice_id=i.id AND status='posted') r
  CROSS JOIN LATERAL (SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) amount
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
    WHERE p.invoice_id=i.id AND m.kind<>'credit' AND p.status IN ('succeeded','settled','reconciled')) p
  HAVING count(*)>0
$$;


--
-- Name: expire_checkout_holds(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.expire_checkout_holds() RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE n integer;
BEGIN
  WITH due AS (
    SELECT i.id FROM sales.checkout_hold h JOIN sales.invoice i ON i.id=h.invoice_id
     WHERE h.state='active' AND h.expires_at<=now() AND i.status='draft'
       AND NOT EXISTS (SELECT FROM treasury.payment p WHERE p.invoice_id=i.id AND p.status NOT IN ('failed','reversed'))
     ORDER BY h.expires_at LIMIT 100 FOR UPDATE OF i SKIP LOCKED
  )
  UPDATE sales.checkout_hold h SET state='released' FROM due
   WHERE h.invoice_id=due.id AND h.state='active' AND h.expires_at<=now();
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n;
END $$;


--
-- Name: expire_provider_intent(uuid, integer, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.expire_provider_intent(p_intent uuid, p_version integer, p_actor uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE i sales.provider_intent%ROWTYPE; e sales.provider_intent_event%ROWTYPE;
BEGIN
 SELECT * INTO i FROM sales.provider_intent WHERE id=p_intent FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'قصد یافت نشد'; END IF;
 PERFORM sales.provider_store_guard(p_actor,i.branch_id,'settings.security');
 SELECT * INTO e FROM sales.provider_intent_event WHERE intent_id=p_intent ORDER BY version DESC LIMIT 1;
 IF e.version IS DISTINCT FROM p_version OR e.state NOT LIKE '%_claimed' OR e.expires_at>clock_timestamp()
 THEN RAISE EXCEPTION 'claim هنوز قابل انقضا نیست'; END IF;
 RETURN sales.finish_provider_intent(p_intent,p_version,e.claim_id,'unknown','{}',p_actor);
END $$;


--
-- Name: finalize_invoice(uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.finalize_invoice(p_invoice uuid, p_user uuid DEFAULT NULL::uuid) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
  inv        sales.invoice%ROWTYPE;
  v_line     record;
  v_mv       inventory.movement_result;
  v_cogs     platform.money := 0;
  retained_qty platform.qty;
  retained_cost platform.money;
  physical_cost platform.money;
  v_gross    platform.money := 0;
  v_disc     platform.money := 0;
  v_net      platform.money := 0;
  v_tax      platform.money := 0;
  v_paid     platform.money := 0;
  v_batch    uuid;
  v_fy       smallint;
  v_no       text;
  v_customer sales.customer%ROWTYPE;
  v_due platform.money;
  v_existing_due platform.money;
  v_change platform.money;
  v_cash platform.money;
  v_cash_method text;
  v_transfer numeric;
BEGIN
  SELECT * INTO inv FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد'; END IF;

  -- Idempotency: فراخوانی دوباره همان شماره قبلی را برمی‌گرداند
  IF inv.status IN ('finalized','paid','partially_returned','returned') THEN
    RETURN sales.invoice_display_number(inv.id);
  END IF;
  IF inv.status = 'cancelled' THEN
    RAISE EXCEPTION 'فاکتور باطل‌شده نهایی نمی‌شود';
  END IF;

  -- دوره ثبت پیش از هر اثری تعیین می‌شود: اگر شیفت بسته یا دوره بسته
  -- باشد، باید همین‌جا شکست بخورد، نه بعد از خروج کالا از انبار.
  PERFORM sales.assert_pos_customer(p_invoice);
  v_batch := sales.resolve_posting_batch(p_invoice);

  SELECT coalesce(sum(qty * unit_price),0),
         coalesce(sum(discount_amount),0),
         coalesce(sum(net_amount),0),
         coalesce(sum(tax_amount),0)
    INTO v_gross, v_disc, v_net, v_tax
    FROM sales.invoice_line WHERE invoice_id = p_invoice;

  IF v_gross = 0 THEN
    RAISE EXCEPTION 'فاکتور بدون قلم نهایی نمی‌شود';
  END IF;

  -- قفل مشتری همه فروش‌های هم‌زمان او را، حتی در شیفت باز، مرتب می‌کند.
  IF inv.customer_id IS NOT NULL THEN
    SELECT * INTO v_customer FROM sales.customer WHERE id = inv.customer_id FOR NO KEY UPDATE;
  END IF;
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0)
    INTO v_paid FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=p_invoice AND m.kind<>'credit' AND p.status IN ('succeeded','settled','reconciled');
  v_transfer := sales.exchange_in(p_invoice);
  v_due := greatest(v_net + v_tax + inv.shipping_amount - v_paid - v_transfer, 0);
  IF v_due > 0 THEN
    -- کلید «فروش نسیه» (۰۹۶): نهایی‌سازی با مانده یعنی بدهی تازه. همهٔ مسیرها
    -- (صندوق، سفارش سایت، تعویض) از همین تابع می‌گذرند، پس هیچ‌کدام دورش نمی‌زنند.
    -- فاکتور تسویه‌شده (مانده صفر)، وصول بدهی قبلی، مرجوعی و فاکتور قطعی دست نمی‌خورند.
    IF NOT platform.setting_bool('sales.credit_enabled', true) THEN
      RAISE EXCEPTION 'فروش نسیه در تنظیمات خاموش است؛ پیش از نهایی‌سازی کل مبلغ را دریافت کنید.';
    END IF;
    IF inv.customer_id IS NULL THEN RAISE EXCEPTION 'فروش نسیه بدون مشتری مجاز نیست'; END IF;
    IF v_customer.status='blocked' THEN RAISE EXCEPTION 'فروش نسیه به مشتری مسدود مجاز نیست'; END IF;
    -- Ledger and unposted exposure must share a statement snapshot: posting
    -- a batch between two separate reads would temporarily omit that debt.
    SELECT (SELECT coalesce(sum(l.debit-l.credit),0) FROM ledger.journal_line l
       WHERE l.account_code IN (SELECT account_code FROM ledger.posting_rule
         WHERE event_type='sale_shift' AND leg='receivable' AND is_active)
         AND l.party_type='customer' AND l.party_id=inv.customer_id)
      -- مرجوعی قبلاً در دفتر بستانکار شده؛ کسر دوباره‌اش از فروش ثبت‌نشده، اعتبار کاذب می‌سازد.
      + coalesce(sum(greatest(i.payable_amount-i.paid_amount-sales.exchange_in(i.id),0)),0)
      INTO v_existing_due
      FROM sales.invoice i JOIN ledger.posting_batch b ON b.id=i.posting_batch_id
      WHERE i.customer_id=inv.customer_id AND i.id<>inv.id AND b.status<>'posted'
        AND i.status IN ('finalized','paid','partially_returned','returned');
    IF greatest(v_existing_due,0)+v_due > v_customer.credit_limit THEN
      RAISE EXCEPTION 'سقف اعتبار مشتری کافی نیست: مانده %، فروش %، سقف %', v_existing_due,v_due,v_customer.credit_limit;
    END IF;
  END IF;
  v_change := greatest(v_paid+v_transfer-(v_net+v_tax+inv.shipping_amount),0);
  IF v_change > 0 THEN
    SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0), min(p.method_code)
      INTO v_cash,v_cash_method FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
     WHERE p.invoice_id=p_invoice AND m.kind='cash' AND p.status IN ('succeeded','settled','reconciled');
    IF v_change>v_cash THEN RAISE EXCEPTION 'اضافه‌پرداخت غیرنقدی باید پیش از نهایی‌سازی بررسی شود'; END IF;
    INSERT INTO treasury.payment(invoice_id,shift_id,method_code,direction,amount,status,note,occurred_at)
    VALUES(p_invoice,inv.shift_id,v_cash_method,'out',v_change,'succeeded','باقی پول فروش',inv.occurred_at);
  END IF;

  PERFORM sales.prepare_checkout(p_invoice,'finish');
  UPDATE sales.checkout_hold SET state='consumed' WHERE invoice_id=p_invoice AND state='active';

  FOR v_line IN
    SELECT l.id, l.variation_id, l.qty, k.qty held_qty, k.cost held_cost, k.variation_id held_variation
      FROM sales.invoice_line l
      LEFT JOIN sales.exchange e ON e.replacement_invoice_id=l.invoice_id
      LEFT JOIN sales.exchange_retained_line k ON k.exchange_id=e.id AND k.line_no=l.line_no
     WHERE l.invoice_id=p_invoice ORDER BY l.variation_id,l.id
  LOOP
    retained_qty := coalesce(v_line.held_qty,0);
    retained_cost := coalesce(v_line.held_cost,0);
    IF retained_qty > 0 AND (v_line.held_cost IS NULL OR v_line.held_variation<>v_line.variation_id OR retained_qty>v_line.qty) THEN
      RAISE EXCEPTION 'مقدار یا بهای کالای نگه‌داشته‌شده با اصلاحیه تطابق ندارد';
    END IF;
    physical_cost := 0;
    IF v_line.qty>retained_qty THEN
      v_mv := inventory.apply_movement(v_line.variation_id, inv.warehouse_id, retained_qty-v_line.qty,
        'sale', 'invoice', p_invoice, p_user, NULL, false, inv.occurred_at);
      physical_cost := abs(v_mv.value_delta);
    END IF;
    UPDATE sales.invoice_line
       SET unit_cost=CASE WHEN retained_qty=0 THEN v_mv.unit_cost ELSE round((retained_cost+physical_cost)/v_line.qty) END,
           cogs_amount=retained_cost+physical_cost
     WHERE id=v_line.id;
    v_cogs := v_cogs + retained_cost + physical_cost;
  END LOOP;

  -- پول واقعاً دریافت‌شده. «نامشخص» و «در انتظار» پول نیستند و فاکتور
  -- را پرداخت‌شده نشان نمی‌دهند؛ در سند دوره حساب واسط مستقل می‌گیرند.
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) INTO v_paid
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=p_invoice AND m.kind<>'credit'
     AND p.status IN ('succeeded','settled','reconciled');

  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE platform.business_date(inv.occurred_at) BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(inv.occurred_at);
  END IF;

  -- شماره در Trigger و همان تراکنش تخصیص می‌یابد.

  UPDATE sales.invoice
     SET number           = '',
         gross_amount     = v_gross,
         discount_amount  = v_disc,
         net_amount       = v_net,
         tax_amount       = v_tax,
         payable_amount   = v_net + v_tax + inv.shipping_amount,
         paid_amount      = v_paid,
         cogs_amount      = v_cogs,
         posting_batch_id = v_batch,
         status           = 'finalized',
         finalized_at     = now()
   WHERE id = p_invoice RETURNING number INTO v_no;

  PERFORM platform.audit('invoice.finalize', 'invoice', p_invoice::text,
    jsonb_build_object('number', v_no, 'payable', v_net + v_tax + inv.shipping_amount,
                       'paid', v_paid, 'cogs', v_cogs, 'batch', v_batch),
    p_user);

  INSERT INTO platform.outbox_message (topic, payload)
  VALUES ('invoice.finalized',
          jsonb_build_object('invoice_id', p_invoice, 'number', v_no));

  RETURN v_no;
END $$;


--
-- Name: finish_provider_intent(uuid, integer, uuid, text, jsonb, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.finish_provider_intent(p_intent uuid, p_version integer, p_claim uuid, p_outcome text, p_evidence jsonb, p_actor uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE i sales.provider_intent%ROWTYPE; e sales.provider_intent_event%ROWTYPE; target text;
BEGIN
 SELECT * INTO i FROM sales.provider_intent WHERE id=p_intent FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'قصد یافت نشد'; END IF;
 PERFORM sales.provider_store_guard(p_actor,i.branch_id,'settings.security');
 SELECT * INTO e FROM sales.provider_intent_event WHERE intent_id=p_intent ORDER BY version DESC LIMIT 1;
 -- پاسخ تکراریِ همان claim، شاهد تازه نمی‌سازد.
 IF e.version=p_version+1 AND e.claim_id=p_claim AND e.evidence=p_evidence AND e.state=p_outcome THEN RETURN e.version; END IF;
 IF e.version IS DISTINCT FROM p_version OR e.claim_id IS DISTINCT FROM p_claim OR coalesce(e.state,'') NOT LIKE '%_claimed'
 THEN RAISE EXCEPTION 'claim یا نسخه قصد معتبر نیست'; END IF;
 IF p_outcome='unknown' THEN
   IF p_evidence<>'{}'::jsonb THEN RAISE EXCEPTION 'نتیجه نامعلوم شاهد تأییدشده ندارد'; END IF;
   target:='unknown';
 ELSE
   IF e.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'claim منقضی شده؛ ابتدا وضعیت نامعلوم ثبت شود'; END IF;
   IF p_evidence->>'source' IS DISTINCT FROM 'server_adapter' OR p_evidence->>'transactionId' IS DISTINCT FROM i.merchant_reference
     OR p_evidence->>'amount' IS DISTINCT FROM i.amount::text
     OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_evidence) k WHERE k NOT IN ('source','transactionId','amount','paymentToken'))
   THEN RAISE EXCEPTION 'شاهد سرور با قصد تطبیق ندارد'; END IF;
   IF e.operation='token' AND p_outcome='token_ready' AND length(p_evidence->>'paymentToken') BETWEEN 1 AND 1024 THEN target:=p_outcome;
   ELSIF e.operation='verify' AND p_outcome='verified' THEN target:=p_outcome;
   ELSIF e.operation='settle' AND p_outcome='settled_evidence' THEN target:=p_outcome;
   ELSIF e.operation='status' AND p_outcome IN ('token_ready','verified','settled_evidence','cancelled_evidence') THEN target:=p_outcome;
   ELSE RAISE EXCEPTION 'شاهد برای مرحله قصد معتبر نیست'; END IF;
 END IF;
 INSERT INTO sales.provider_intent_event(intent_id,version,state,operation,claim_id,evidence,actor_id)
 VALUES(p_intent,p_version+1,target,e.operation,p_claim,p_evidence,p_actor);
 RETURN p_version+1;
END $$;


--
-- Name: instagram_assert_actor(uuid, uuid, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_assert_actor(p_actor uuid, p_branch uuid, p_operation text) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM identity.user_role
                  WHERE user_id = p_actor AND (branch_id IS NULL OR branch_id = p_branch)) THEN
    RAISE EXCEPTION 'این سفارش در دامنهٔ شعبهٔ شما نیست';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM identity.can(p_actor, p_operation, NULL, NULL, false) WHERE verdict = 'allow') THEN
    RAISE EXCEPTION 'مجوز «%» لازم است', p_operation;
  END IF;
END $$;


--
-- Name: instagram_begin_confirm(uuid, uuid, integer, uuid, platform.money, text, timestamp with time zone); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_begin_confirm(p_order uuid, p_actor uuid, p_version integer, p_account uuid, p_amount platform.money, p_ref text, p_paid_at timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'inventory', 'treasury', 'platform', 'identity'
    AS $$
DECLARE
  o sales.instagram_order%ROWTYPE;
  inv sales.invoice%ROWTYPE;
  v_ref_key text := lower(btrim(coalesce(p_ref, '')));
  v_paid_date date;
  v_prev sales.instagram_payment%ROWTYPE;
BEGIN
  SELECT * INTO o FROM sales.instagram_order WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'سفارش اینستاگرام یافت نشد'; END IF;
  PERFORM sales.instagram_assert_actor(p_actor, o.branch_id, 'instagram.payment.verify');
  PERFORM platform.set_actor(p_actor);

  -- تأیید تکراری همان واریز: همان فاکتور، نه دریافت دوم.
  IF o.status = 'finalized' THEN
    SELECT * INTO v_prev FROM sales.instagram_payment WHERE order_id = o.id;
    IF v_prev.account_id = p_account AND v_prev.ref_key = v_ref_key AND v_prev.amount = p_amount THEN
      RETURN jsonb_build_object('invoiceId', o.invoice_id, 'replayed', true);
    END IF;
    RAISE EXCEPTION 'سفارش % پیش‌تر با واریز دیگری تأیید شده است', o.order_no;
  END IF;
  IF o.status NOT IN ('reserved','expired') THEN
    RAISE EXCEPTION 'سفارش % در وضعیت «%» قابل تأیید واریز نیست', o.order_no, o.status;
  END IF;
  IF p_version IS DISTINCT FROM o.version THEN
    RAISE EXCEPTION 'سفارش % پس از دیدن شما تغییر کرده است (نسخهٔ % به جای %)؛ دوباره بررسی کنید',
      o.order_no, o.version, p_version;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM treasury.account a
                  WHERE a.id = p_account AND a.kind = 'bank' AND a.is_active
                    AND (a.branch_id IS NULL OR a.branch_id = o.branch_id)) THEN
    RAISE EXCEPTION 'حساب مقصد واریز برای این شعبه مجاز نیست';
  END IF;
  IF v_ref_key = '' OR length(v_ref_key) > 64 THEN RAISE EXCEPTION 'شمارهٔ پیگیری واریز لازم است'; END IF;
  IF p_paid_at IS NULL OR p_paid_at > clock_timestamp() + interval '5 minutes'
     OR p_paid_at < o.created_at - interval '1 day' THEN
    RAISE EXCEPTION 'زمان واریز معتبر نیست';
  END IF;
  SELECT * INTO STRICT inv FROM sales.invoice WHERE id = o.invoice_id FOR UPDATE;
  IF p_amount IS DISTINCT FROM inv.payable_amount THEN
    RAISE EXCEPTION 'مبلغ واریز (%) با مبلغ کامل سفارش و کرایه (%) برابر نیست؛ سفارش برای رسیدگی علامت بخورد',
      p_amount, inv.payable_amount;
  END IF;

  -- مرجع بانکی در یک حساب، در بازهٔ ۷ روز کاری پیش و پس از روز واریز، یکتاست — میان همهٔ دریافت‌ها،
  -- نه فقط اینستاگرام. بازه، نه همان روز: زمان واریز را اپراتور وارد می‌کند و با جابه‌جاکردن روز،
  -- یک انتقال بانکی دو سفارش را تسویه می‌کرد. دریافت‌های دیگر با روز ثبتشان سنجیده می‌شوند.
  v_paid_date := platform.business_date(p_paid_at);
  PERFORM pg_advisory_xact_lock(hashtextextended('instagram-ref:' || p_account::text || ':' || v_ref_key, 0));
  IF EXISTS (SELECT 1 FROM sales.instagram_payment
              WHERE account_id = p_account AND ref_key = v_ref_key
                AND paid_date BETWEEN v_paid_date - 7 AND v_paid_date + 7)
     OR EXISTS (SELECT 1 FROM treasury.payment p
                 WHERE p.account_id = p_account AND p.direction = 'in'
                   AND lower(btrim(p.ref_no)) = v_ref_key
                   AND p.status IN ('succeeded','settled','reconciled','pending','unknown')
                   AND platform.business_date(p.occurred_at) BETWEEN v_paid_date - 7 AND v_paid_date + 7) THEN
    RAISE EXCEPTION 'این شمارهٔ پیگیری در همین حساب در یک هفتهٔ پیش یا پس از این واریز ثبت شده است؛ واریز تکراری؟';
  END IF;

  -- پرداخت دیررس پس از انقضا: موجودی دوباره و اتمیک سنجیده می‌شود، نه فروش کور.
  IF o.status = 'expired' THEN
    PERFORM sales.instagram_take_hold(o.id, clock_timestamp());
  END IF;
  PERFORM sales.instagram_release_hold(o.id);

  UPDATE sales.instagram_order SET status = 'confirming', reserved_until = NULL, updated_at = now()
    WHERE id = o.id;
  INSERT INTO sales.instagram_payment(order_id, account_id, amount, ref_no, ref_key, paid_at, paid_date,
                                      order_version, verified_by)
    VALUES (o.id, p_account, p_amount, btrim(p_ref), v_ref_key, p_paid_at, v_paid_date, o.version, p_actor);
  PERFORM set_config('lmc.instagram_order', o.id::text, true);
  -- فروش در لحظهٔ تأیید واریز رخ می‌دهد، نه لحظهٔ ساخت پیش‌نویس. دورهٔ ثبت روزانه، سال مالی و تاریخ
  -- حرکت انبار از occurred_at فاکتور می‌آیند؛ پیش‌نویس دیروز با دورهٔ بسته‌شدهٔ دیروز تأییدپذیر نبود.
  UPDATE sales.invoice SET occurred_at = now() WHERE id = o.invoice_id;
  RETURN jsonb_build_object('invoiceId', o.invoice_id, 'replayed', false);
END $$;


--
-- Name: instagram_expire_due(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_expire_due(p_actor uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'inventory', 'platform'
    AS $$
DECLARE o record; n integer := 0;
BEGIN
  PERFORM platform.set_actor(p_actor);
  FOR o IN SELECT * FROM sales.instagram_order
            WHERE status = 'reserved' AND reserved_until <= clock_timestamp() AND payment_state = 'none'
            ORDER BY reserved_until FOR UPDATE SKIP LOCKED LOOP
    BEGIN
      PERFORM sales.instagram_release_hold(o.id);
      UPDATE sales.instagram_order SET status = 'expired', reserved_until = NULL, updated_at = now()
        WHERE id = o.id;
      PERFORM platform.audit('instagram_order.expire', 'instagram_order', o.id::text,
        jsonb_build_object('orderNo', o.order_no, 'deadline', o.reserved_until), p_actor);
      n := n + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'انقضای رزرو سفارش % انجام نشد: %', o.order_no, SQLERRM;
    END;
  END LOOP;
  RETURN n;
END $$;


--
-- Name: instagram_finish_confirm(uuid, uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_finish_confirm(p_order uuid, p_actor uuid, p_payment uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'treasury', 'platform'
    AS $$
DECLARE o sales.instagram_order%ROWTYPE; v_status text;
BEGIN
  SELECT * INTO o FROM sales.instagram_order WHERE id = p_order FOR UPDATE;
  IF o.status <> 'confirming' THEN RAISE EXCEPTION 'تأیید واریز آغاز نشده است'; END IF;
  SELECT status INTO v_status FROM sales.invoice WHERE id = o.invoice_id;
  IF v_status NOT IN ('finalized','paid') THEN
    RAISE EXCEPTION 'فاکتور سفارش % نهایی نشد', o.order_no;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM treasury.payment WHERE id = p_payment AND invoice_id = o.invoice_id) THEN
    RAISE EXCEPTION 'دریافت ثبت‌شده به این سفارش تعلق ندارد';
  END IF;
  UPDATE sales.instagram_payment SET payment_id = p_payment WHERE order_id = o.id;
  UPDATE sales.instagram_order
     SET status = 'finalized', payment_state = 'confirmed', updated_at = now() WHERE id = o.id;
  PERFORM platform.audit('instagram_order.confirm_payment', 'instagram_order', o.id::text,
    (SELECT jsonb_build_object('orderNo', o.order_no, 'invoiceId', o.invoice_id, 'paymentId', p_payment,
                               'accountId', ip.account_id, 'amount', ip.amount, 'ref', ip.ref_no,
                               'paidAt', ip.paid_at, 'version', ip.order_version)
       FROM sales.instagram_payment ip WHERE ip.order_id = o.id), p_actor);
END $$;


--
-- Name: instagram_invoice_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_invoice_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  o sales.instagram_order%ROWTYPE;
  v_ctx text := coalesce(current_setting('lmc.instagram_order', true), '');
  v_due numeric;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.channel = 'instagram' THEN
      IF v_ctx = 'new' THEN RETURN NEW; END IF;                      -- سفارش v1 (۱۰۲)
      IF v_ctx <> 'pos' THEN
        RAISE EXCEPTION 'فاکتور اینستاگرام فقط از مسیر سفارش اینستاگرام یا صندوق در حالت اینستاگرام ساخته می‌شود';
      END IF;
      IF NEW.created_by IS NULL OR NOT EXISTS (
           SELECT 1 FROM identity.can(NEW.created_by, 'instagram.pos.sell') c WHERE c.verdict = 'allow') THEN
        RAISE EXCEPTION 'این کاربر مجوز فروش اینستاگرام ندارد';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM identity.user_role ur
                      WHERE ur.user_id = NEW.created_by AND (ur.branch_id IS NULL OR ur.branch_id = NEW.branch_id)) THEN
        RAISE EXCEPTION 'فروش اینستاگرام بیرون از شعبهٔ کاربر مجاز نیست';
      END IF;
      IF NEW.shift_id IS NOT NULL THEN
        RAISE EXCEPTION 'فروش اینستاگرام به شیفت کشو نمی‌چسبد';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.channel = 'instagram') <> (NEW.channel = 'instagram') THEN
    RAISE EXCEPTION 'کانال اینستاگرام فاکتور قابل تغییر نیست';
  END IF;
  IF NEW.channel <> 'instagram' OR OLD.status <> 'draft' THEN RETURN NEW; END IF;

  SELECT * INTO o FROM sales.instagram_order WHERE invoice_id = NEW.id;
  IF NOT FOUND THEN
    -- حالت صندوق (یا لحظهٔ ساخت سفارش v1 پیش از درج سطر سفارش، که فقط پیش‌نویس است).
    IF NEW.shift_id IS NOT NULL THEN
      RAISE EXCEPTION 'فروش اینستاگرام به شیفت کشو نمی‌چسبد';
    END IF;
    IF NEW.status IN ('finalized', 'paid') THEN
      -- فروش در لحظهٔ نهایی‌سازی رخ می‌دهد، نه لحظهٔ ساخت پیش‌نویس (همان قاعدهٔ تأیید v1 در ۱۰۲).
      -- دورهٔ ثبت روزانه، سال مالی و تاریخ خروج کالا از occurred_at می‌آیند؛ پیش‌نویسِ پیش از نیمه‌شب
      -- یا Replay دیررسِ صف یا به روز دیروز می‌خورد یا به دورهٔ بسته‌شدهٔ دیروز گیر می‌کرد. مسیر صندوق
      -- پیش از `finalize_invoice` زمان را تازه می‌کند؛ اینجا فقط اجبار می‌شود که تازه شده باشد.
      IF platform.business_date(NEW.occurred_at) <> platform.business_date(now()) THEN
        RAISE EXCEPTION 'زمان فروش اینستاگرام باید لحظهٔ نهایی‌سازی باشد (روز کاری %، نه %)',
          platform.business_date(now()), platform.business_date(NEW.occurred_at);
      END IF;
      v_due := NEW.payable_amount - NEW.paid_amount - sales.exchange_in(NEW.id);
      IF v_due > 0 THEN
        RAISE EXCEPTION 'فروش اینستاگرام فقط با پرداخت کامل نهایی می‌شود؛ مانده % ریال است', v_due;
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF v_ctx <> o.id::text THEN
    RAISE EXCEPTION 'پیش‌نویس سفارش اینستاگرام فقط از صفحهٔ همان سفارش تغییر می‌کند (%)', o.order_no;
  END IF;
  IF NEW.status = 'draft' THEN
    IF o.status NOT IN ('draft','confirming') THEN
      RAISE EXCEPTION 'سفارش % رزرو یا بسته است؛ برای تغییر ابتدا رزرو را برگردانید', o.order_no;
    END IF;
  ELSIF NEW.status = 'cancelled' THEN
    IF o.status <> 'cancelled' THEN RAISE EXCEPTION 'لغو فاکتور فقط با لغو سفارش %', o.order_no; END IF;
  ELSIF o.status <> 'confirming' THEN
    RAISE EXCEPTION 'فاکتور سفارش % فقط در تراکنش تأیید واریز نهایی می‌شود', o.order_no;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: instagram_line_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_line_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_invoice uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
  inv record;
  o sales.instagram_order%ROWTYPE;
BEGIN
  SELECT channel, status INTO inv FROM sales.invoice WHERE id = v_invoice;
  IF inv.channel IS DISTINCT FROM 'instagram' OR inv.status <> 'draft' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  SELECT * INTO o FROM sales.instagram_order WHERE invoice_id = v_invoice FOR UPDATE;
  IF NOT FOUND THEN
    -- حالت صندوق: سیاست مشترک تعداد در sale_quantity_guard سنجیده می‌شود.
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF coalesce(current_setting('lmc.instagram_order', true), '') <> o.id::text THEN
    RAISE EXCEPTION 'اقلام سفارش اینستاگرام فقط از صفحهٔ همان سفارش تغییر می‌کند';
  END IF;
  IF o.status = 'confirming' THEN                 -- Snapshot بها در نهایی‌سازی
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF o.status <> 'draft' THEN
    RAISE EXCEPTION 'سفارش % رزرو یا بسته است؛ برای تغییر اقلام ابتدا رزرو را برگردانید', o.order_no;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.qty <> trunc(NEW.qty) THEN
    RAISE EXCEPTION 'تعداد کالای سفارش اینستاگرام باید عدد صحیح باشد';
  END IF;
  UPDATE sales.instagram_order SET version = version + 1, updated_at = now() WHERE id = o.id;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;


--
-- Name: instagram_mark_payment(uuid, uuid, text, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_mark_payment(p_order uuid, p_actor uuid, p_state text, p_note text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'platform', 'identity'
    AS $$
DECLARE o sales.instagram_order%ROWTYPE;
BEGIN
  IF p_state NOT IN ('none','claimed','review') THEN RAISE EXCEPTION 'وضعیت واریز معتبر نیست'; END IF;
  SELECT * INTO o FROM sales.instagram_order WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'سفارش اینستاگرام یافت نشد'; END IF;
  PERFORM sales.instagram_assert_actor(p_actor, o.branch_id, 'instagram.order.manage');
  PERFORM platform.set_actor(p_actor);
  IF o.status NOT IN ('draft','reserved','expired') THEN
    RAISE EXCEPTION 'وضعیت واریز سفارش % دیگر قابل تغییر نیست', o.order_no;
  END IF;
  IF p_state <> 'none' AND length(btrim(coalesce(p_note, ''))) = 0 THEN
    RAISE EXCEPTION 'برای علامت واریز، توضیح لازم است (مثلاً مبلغ و زمانی که مشتری گفته)';
  END IF;
  IF o.payment_state = p_state AND o.payment_note IS NOT DISTINCT FROM nullif(btrim(coalesce(p_note, '')), '') THEN
    RETURN jsonb_build_object('paymentState', p_state, 'replayed', true);
  END IF;
  UPDATE sales.instagram_order
     SET payment_state = p_state, payment_note = nullif(btrim(coalesce(p_note, '')), ''), updated_at = now()
   WHERE id = o.id;
  PERFORM platform.audit('instagram_order.payment_state', 'instagram_order', o.id::text,
    jsonb_build_object('orderNo', o.order_no, 'paymentState', p_state), p_actor,
    nullif(btrim(coalesce(p_note, '')), ''), jsonb_build_object('paymentState', o.payment_state));
  RETURN jsonb_build_object('paymentState', p_state, 'replayed', false);
END $$;


--
-- Name: instagram_no_confirming_commit(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_no_confirming_commit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM sales.instagram_order WHERE id = NEW.id AND status = 'confirming') THEN
    RAISE EXCEPTION 'تأیید واریز سفارش % نیمه‌کاره ماند؛ پرداخت و نهایی‌سازی باید در همان تراکنش باشند', NEW.order_no;
  END IF;
  RETURN NULL;
END $$;


--
-- Name: instagram_order_state_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_order_state_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_owner text;
BEGIN
  SELECT pg_get_userbyid(relowner) INTO v_owner FROM pg_class WHERE oid = TG_RELID;
  IF current_user = v_owner THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.payment_state <> 'none' OR NEW.shipping_state <> 'not_started'
       OR NEW.version <> 1 OR NEW.reserved_until IS NOT NULL THEN
      RAISE EXCEPTION 'سفارش اینستاگرام فقط به‌صورت پیش‌نویس ساخته می‌شود';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.status, NEW.payment_state, NEW.payment_note, NEW.shipping_state, NEW.tracking_code,
      NEW.reserved_until, NEW.cancel_reason, NEW.invoice_id, NEW.branch_id, NEW.warehouse_id,
      NEW.customer_id, NEW.created_by, NEW.order_no, NEW.id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.status, OLD.payment_state, OLD.payment_note, OLD.shipping_state, OLD.tracking_code,
      OLD.reserved_until, OLD.cancel_reason, OLD.invoice_id, OLD.branch_id, OLD.warehouse_id,
      OLD.customer_id, OLD.created_by, OLD.order_no, OLD.id, OLD.created_at) THEN
    RAISE EXCEPTION 'وضعیت سفارش اینستاگرام فقط از مسیر رسمی همان عملیات عوض می‌شود';
  END IF;
  IF NEW.version NOT IN (OLD.version, OLD.version + 1) THEN
    RAISE EXCEPTION 'نسخهٔ سفارش فقط یک واحد جلو می‌رود';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: instagram_payment_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_payment_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  o sales.instagram_order%ROWTYPE;
  inv sales.invoice%ROWTYPE;
  v_kind text;
  v_shift sales.cash_shift%ROWTYPE;
  v_paid platform.money;
  v_due platform.money;
BEGIN
  IF NEW.invoice_id IS NULL THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM sales.instagram_order WHERE invoice_id = NEW.invoice_id) THEN
    -- سفارش v1: همان قاعدهٔ ۱۰۲.
    SELECT io.* INTO o FROM sales.instagram_order io
      JOIN sales.invoice i ON i.id = io.invoice_id
     WHERE io.invoice_id = NEW.invoice_id AND i.status = 'draft';
    IF NOT FOUND THEN RETURN NEW; END IF;
    IF o.status <> 'confirming' OR coalesce(current_setting('lmc.instagram_order', true), '') <> o.id::text THEN
      RAISE EXCEPTION 'دریافت سفارش اینستاگرام فقط با تأیید واریز همان سفارش ثبت می‌شود (%)', o.order_no;
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO inv FROM sales.invoice WHERE id = NEW.invoice_id;
  IF inv.channel IS DISTINCT FROM 'instagram' OR NEW.direction <> 'in' THEN RETURN NEW; END IF;
  SELECT kind INTO v_kind FROM treasury.payment_method WHERE code = NEW.method_code;
  IF v_kind IN ('card_reader', 'credit') THEN
    RAISE EXCEPTION 'روش «%» برای فروش اینستاگرام مجاز نیست؛ کارت‌به‌کارت یا روش دیگری را انتخاب کنید',
      NEW.method_code;
  END IF;
  IF v_kind = 'cash' THEN
    IF NEW.shift_id IS NULL THEN
      RAISE EXCEPTION 'نقد فروش اینستاگرام باید به کشوی باز همین شعبه ثبت شود';
    END IF;
    -- FOR SHARE: با قفل `close_shift` (FOR UPDATE) ترتیب می‌گیرد؛ یا پرداخت پیش از بستن در
    -- کشو می‌نشیند (و آن‌وقت بستن به نگهبان پایین می‌خورد) یا پس از بستن رد می‌شود.
    SELECT * INTO v_shift FROM sales.cash_shift WHERE id = NEW.shift_id FOR SHARE;
    IF NOT FOUND OR v_shift.status <> 'open' OR v_shift.branch_id <> inv.branch_id THEN
      RAISE EXCEPTION 'کشوی نقد این پرداخت در شعبهٔ فاکتور باز نیست';
    END IF;
    -- همان «دریافتی» صندوق (`paidSoFar`): پرداخت‌های موفق غیرنسیه، ورودی منهای خروجی.
    SELECT coalesce(sum(CASE WHEN p.direction = 'in' THEN p.amount ELSE -p.amount END), 0) INTO v_paid
      FROM treasury.payment p JOIN treasury.payment_method m ON m.code = p.method_code
     WHERE p.invoice_id = inv.id AND m.kind <> 'credit' AND p.status IN ('succeeded','settled','reconciled');
    v_due := inv.net_amount + inv.tax_amount + inv.shipping_amount - v_paid - sales.exchange_in(inv.id);
    IF NEW.amount > greatest(v_due, 0) THEN
      RAISE EXCEPTION 'نقد فروش اینستاگرام از مانده بیشتر نمی‌شود (باقی پول ندارد)؛ حداکثر %', greatest(v_due, 0);
    END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: instagram_release(uuid, uuid, text, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_release(p_order uuid, p_actor uuid, p_to text, p_reason text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'inventory', 'platform', 'identity'
    AS $$
DECLARE o sales.instagram_order%ROWTYPE; n integer;
BEGIN
  IF p_to NOT IN ('draft','cancelled') THEN RAISE EXCEPTION 'مقصد آزادسازی معتبر نیست'; END IF;
  SELECT * INTO o FROM sales.instagram_order WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'سفارش اینستاگرام یافت نشد'; END IF;
  PERFORM sales.instagram_assert_actor(p_actor, o.branch_id, 'instagram.order.manage');
  PERFORM platform.set_actor(p_actor);
  IF o.status = p_to THEN
    RETURN jsonb_build_object('status', o.status, 'replayed', true);
  END IF;
  IF o.status NOT IN ('draft','reserved','expired') THEN
    RAISE EXCEPTION 'سفارش % در وضعیت «%» است؛ پس از تأیید واریز فقط مرجوعی رسمی ممکن است',
      o.order_no, o.status;
  END IF;
  IF p_to = 'cancelled' AND length(btrim(coalesce(p_reason, ''))) = 0 THEN
    RAISE EXCEPTION 'لغو سفارش دلیل می‌خواهد';
  END IF;
  -- واریزی که در حال بررسی است با لغو یا ویرایش گم نمی‌شود: اول وضعیت پرداخت روشن شود.
  IF o.payment_state IN ('claimed','review') THEN
    RAISE EXCEPTION 'واریز سفارش % در حال بررسی است؛ ابتدا وضعیت پرداخت را روشن کنید', o.order_no;
  END IF;
  n := sales.instagram_release_hold(o.id);
  UPDATE sales.instagram_order
     SET status = p_to, reserved_until = NULL, updated_at = now(),
         cancel_reason = CASE WHEN p_to = 'cancelled' THEN btrim(p_reason) ELSE cancel_reason END
   WHERE id = o.id;
  IF p_to = 'cancelled' THEN
    PERFORM set_config('lmc.instagram_order', o.id::text, true);
    UPDATE sales.invoice SET status = 'cancelled', note = btrim(p_reason) WHERE id = o.invoice_id AND status = 'draft';
  END IF;
  PERFORM platform.audit('instagram_order.' || CASE p_to WHEN 'draft' THEN 'unreserve' ELSE 'cancel' END,
    'instagram_order', o.id::text,
    jsonb_build_object('orderNo', o.order_no, 'from', o.status, 'releasedLines', n), p_actor,
    nullif(btrim(coalesce(p_reason, '')), ''));
  RETURN jsonb_build_object('status', p_to, 'replayed', false);
END $$;


--
-- Name: instagram_release_hold(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_release_hold(p_order uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'inventory', 'platform'
    AS $$
DECLARE r record; n integer := 0;
BEGIN
  FOR r IN SELECT * FROM inventory.stock_reservation
            WHERE source = 'instagram' AND source_ref = p_order::text AND released_at IS NULL
            ORDER BY variation_id, warehouse_id LOOP
    PERFORM 1 FROM inventory.stock_balance
      WHERE variation_id = r.variation_id AND warehouse_id = r.warehouse_id FOR UPDATE;
    UPDATE inventory.stock_balance SET reserved = reserved - r.qty, updated_at = now()
      WHERE variation_id = r.variation_id AND warehouse_id = r.warehouse_id;
    UPDATE inventory.stock_reservation SET released_at = now() WHERE id = r.id;
    PERFORM inventory.push_web_stock(r.variation_id, r.warehouse_id);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;


--
-- Name: instagram_reserve(uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_reserve(p_order uuid, p_actor uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'inventory', 'platform', 'identity'
    AS $$
DECLARE o sales.instagram_order%ROWTYPE; v_until timestamptz;
BEGIN
  SELECT * INTO o FROM sales.instagram_order WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'سفارش اینستاگرام یافت نشد'; END IF;
  PERFORM sales.instagram_assert_actor(p_actor, o.branch_id, 'instagram.order.manage');
  PERFORM platform.set_actor(p_actor);
  IF o.status = 'reserved' THEN
    RETURN jsonb_build_object('status', o.status, 'reservedUntil', o.reserved_until, 'replayed', true);
  END IF;
  IF o.status NOT IN ('draft','expired') THEN
    RAISE EXCEPTION 'سفارش % در وضعیت «%» رزرو نمی‌شود', o.order_no, o.status;
  END IF;
  v_until := clock_timestamp() + make_interval(hours => platform.setting_int('instagram.reservation_hours', 24));
  PERFORM sales.instagram_take_hold(o.id, v_until);
  UPDATE sales.instagram_order SET status = 'reserved', reserved_until = v_until, updated_at = now()
    WHERE id = o.id;
  PERFORM platform.audit('instagram_order.reserve', 'instagram_order', o.id::text,
    jsonb_build_object('orderNo', o.order_no, 'version', o.version, 'reservedUntil', v_until,
                       'from', o.status), p_actor);
  RETURN jsonb_build_object('status', 'reserved', 'reservedUntil', v_until, 'replayed', false);
END $$;


--
-- Name: instagram_set_shipping(uuid, uuid, text, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_set_shipping(p_order uuid, p_actor uuid, p_state text, p_tracking text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'platform', 'identity'
    AS $$
DECLARE
  o sales.instagram_order%ROWTYPE;
  v_rank constant text[] := ARRAY['not_started','packing','ready','shipped','delivered'];
BEGIN
  IF NOT (p_state = ANY (v_rank)) THEN RAISE EXCEPTION 'وضعیت ارسال معتبر نیست'; END IF;
  SELECT * INTO o FROM sales.instagram_order WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'سفارش اینستاگرام یافت نشد'; END IF;
  PERFORM sales.instagram_assert_actor(p_actor, o.branch_id, 'instagram.order.manage');
  PERFORM platform.set_actor(p_actor);
  IF o.status <> 'finalized' THEN
    RAISE EXCEPTION 'ارسال فقط پس از تأیید واریز و نهایی‌شدن فاکتور ممکن است';
  END IF;
  -- مرجوعی کامل از مسیر رسمی وضعیت فاکتور را «returned» می‌کند؛ کالایی که برگشته ارسال نمی‌شود.
  -- «تحویل شد» برای بسته‌ای که پیش‌تر رفته می‌ماند.
  IF p_state IN ('packing','ready','shipped')
     AND EXISTS (SELECT 1 FROM sales.invoice WHERE id = o.invoice_id AND status = 'returned') THEN
    RAISE EXCEPTION 'فاکتور سفارش % کامل مرجوع شده است؛ ارسال ممکن نیست', o.order_no;
  END IF;
  IF array_position(v_rank, p_state) < array_position(v_rank, o.shipping_state) THEN
    RAISE EXCEPTION 'وضعیت ارسال به عقب برنمی‌گردد (% → %)', o.shipping_state, p_state;
  END IF;
  IF p_state = 'shipped' AND length(btrim(coalesce(p_tracking, o.tracking_code, ''))) = 0 THEN
    RAISE EXCEPTION 'برای «ارسال‌شده» کد رهگیری لازم است';
  END IF;
  IF o.shipping_state = p_state AND (p_tracking IS NULL OR btrim(p_tracking) = coalesce(o.tracking_code, '')) THEN
    RETURN jsonb_build_object('shippingState', p_state, 'replayed', true);
  END IF;
  UPDATE sales.instagram_order
     SET shipping_state = p_state,
         tracking_code = coalesce(nullif(btrim(coalesce(p_tracking, '')), ''), tracking_code),
         updated_at = now()
   WHERE id = o.id;
  PERFORM platform.audit('instagram_order.shipping', 'instagram_order', o.id::text,
    jsonb_build_object('orderNo', o.order_no, 'shippingState', p_state,
                       'tracking', coalesce(nullif(btrim(coalesce(p_tracking, '')), ''), o.tracking_code)),
    p_actor, NULL, jsonb_build_object('shippingState', o.shipping_state));
  RETURN jsonb_build_object('shippingState', p_state, 'replayed', false);
END $$;


--
-- Name: instagram_take_hold(uuid, timestamp with time zone); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.instagram_take_hold(p_order uuid, p_until timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'sales', 'inventory', 'catalog', 'platform'
    AS $$
DECLARE o sales.instagram_order%ROWTYPE; r record; v_available numeric;
BEGIN
  SELECT * INTO STRICT o FROM sales.instagram_order WHERE id = p_order;
  IF NOT EXISTS (SELECT 1 FROM sales.invoice_line WHERE invoice_id = o.invoice_id) THEN
    RAISE EXCEPTION 'سفارش بدون قلم رزرو نمی‌شود';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM inventory.warehouse
                  WHERE id = o.warehouse_id AND branch_id = o.branch_id AND is_active
                    AND kind IN ('store','stock','outlet')) THEN
    RAISE EXCEPTION 'رزرو فقط از انبار فعال و قابل‌فروش همان شعبه مجاز است';
  END IF;
  FOR r IN SELECT l.variation_id, sum(l.qty) AS qty
             FROM sales.invoice_line l WHERE l.invoice_id = o.invoice_id
            GROUP BY l.variation_id ORDER BY l.variation_id LOOP
    SELECT on_hand - reserved INTO v_available FROM inventory.stock_balance
      WHERE variation_id = r.variation_id AND warehouse_id = o.warehouse_id FOR UPDATE;
    IF NOT FOUND OR v_available < r.qty THEN
      RAISE EXCEPTION 'موجودی قابل‌فروش کافی نیست: % (درخواست %، قابل‌فروش %)',
        (SELECT sku FROM catalog.variation WHERE id = r.variation_id), r.qty, coalesce(v_available, 0);
    END IF;
    UPDATE inventory.stock_balance SET reserved = reserved + r.qty, updated_at = now()
      WHERE variation_id = r.variation_id AND warehouse_id = o.warehouse_id;
    INSERT INTO inventory.stock_reservation(variation_id, warehouse_id, qty, source, source_ref, expires_at)
      VALUES (r.variation_id, o.warehouse_id, r.qty, 'instagram', o.id::text, p_until);
    PERFORM inventory.push_web_stock(r.variation_id, o.warehouse_id);
  END LOOP;
END $$;


--
-- Name: invoice_display_number(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.invoice_display_number(p_invoice uuid) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT number FROM sales.invoice_number WHERE invoice_id=sales.exchange_receipt_root(p_invoice)
$$;


--
-- Name: invoice_line_draft_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.invoice_line_draft_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_invoice uuid;
  v_status  text;
BEGIN
  v_invoice := coalesce(NEW.invoice_id, OLD.invoice_id);

  SELECT status INTO v_status FROM sales.invoice WHERE id = v_invoice;
  IF NOT FOUND THEN
    -- خودِ فاکتور در حال حذف است (CASCADE). چیزی برای محافظت نمانده.
    RETURN coalesce(NEW, OLD);
  END IF;

  IF v_status = 'draft' THEN
    RETURN coalesce(NEW, OLD);
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- تنها تغییر مجاز پس از نهایی‌سازی: ثبت مقدار مرجوعی.
    IF (to_jsonb(NEW) - 'returned_qty') IS DISTINCT FROM (to_jsonb(OLD) - 'returned_qty') THEN
      RAISE EXCEPTION
        'سطر فاکتور نهایی‌شده تغییر نمی‌کند (وضعیت «%»)؛ اصلاح فقط با مرجوعی یا سند معکوس.',
        v_status;
    END IF;

    -- تغییر مجاز باید تغییر **واقعی** باشد. به‌روزرسانی‌ای که هیچ
    -- ستونی را عوض نمی‌کند روی پول اثری ندارد، ولی نشانه یک مسیر
    -- اشتباه است که خیال می‌کند دارد سطر نهایی‌شده را اصلاح می‌کند.
    -- عبور دادنش یعنی آن مسیر هرگز پیدا نمی‌شود.
    IF NEW.returned_qty IS NOT DISTINCT FROM OLD.returned_qty THEN
      RAISE EXCEPTION
        'به‌روزرسانی بی‌اثر روی سطر فاکتور نهایی‌شده (وضعیت «%») پذیرفته نمی‌شود.',
        v_status;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION
    'سبد فاکتور در وضعیت «%» عوض نمی‌شود؛ افزودن و حذف قلم فقط پیش از نهایی‌سازی ممکن است.',
    v_status;
END $$;


--
-- Name: FUNCTION invoice_line_draft_guard(); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.invoice_line_draft_guard() IS 'افزودن و حذف قلم فقط روی فاکتور draft. پس از نهایی‌سازی تنها returned_qty تغییر می‌کند.';


--
-- Name: invoice_line_no_truncate(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.invoice_line_no_truncate() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  RAISE EXCEPTION 'سطرهای فاکتور با TRUNCATE پاک نمی‌شوند؛ این جدول سند فروش است.';
END $$;


--
-- Name: FUNCTION invoice_line_no_truncate(); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.invoice_line_no_truncate() IS 'TRUNCATE روی سطر فاکتور را رد می‌کند — نگهبان سطری این دستور را نمی‌بیند.';


--
-- Name: invoice_line_reason_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.invoice_line_reason_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_list      platform.money;
  v_markdown  platform.money;
  v_threshold numeric;
  v_percent   numeric;
BEGIN
  v_markdown := sales.line_markdown(NEW);
  IF v_markdown <= 0 THEN
    RETURN NEW;                       -- گران‌تر یا برابر فهرست: دلیلی لازم نیست
  END IF;

  v_list := round(NEW.qty * coalesce(NEW.list_price, NEW.unit_price));
  IF v_list <= 0 THEN
    RETURN NEW;
  END IF;

  v_threshold := platform.setting_num('discount.require_reason_above_percent', 100);
  v_percent   := v_markdown * 100 / v_list;

  IF v_percent > v_threshold
     AND coalesce(btrim(NEW.discount_reason), '') = ''
     AND coalesce(btrim(NEW.price_override_reason), '') = '' THEN
    RAISE EXCEPTION
      'کاهش قیمت %٪ بیشتر از سقف بدون دلیل (%٪) است؛ دلیل تخفیف یا تغییر قیمت را ثبت کنید.',
      round(v_percent, 1), v_threshold;
  END IF;

  RETURN NEW;
END $$;


--
-- Name: invoice_number_immutable(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.invoice_number_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  RAISE EXCEPTION 'شمارهٔ قطعی فاکتور تغییرپذیر نیست';
END $$;


--
-- Name: invoice_workspace_metadata(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.invoice_workspace_metadata() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.last_activity_at := clock_timestamp();
    NEW.finalized_by := NULL;
  ELSE
    IF NEW.finalized_by IS DISTINCT FROM OLD.finalized_by THEN
      RAISE EXCEPTION 'هویت نهایی‌کننده تغییرناپذیر است';
    END IF;
    IF OLD.finalized_at IS NULL AND NEW.finalized_at IS NOT NULL THEN
      NEW.finalized_by := platform.current_actor();
    END IF;
    IF OLD.status='draft' THEN NEW.last_activity_at := clock_timestamp(); END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: invoice_line; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.invoice_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    invoice_id uuid NOT NULL,
    line_no smallint NOT NULL,
    variation_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    unit_price platform.money NOT NULL,
    discount_amount platform.money DEFAULT 0 NOT NULL,
    tax_amount platform.money DEFAULT 0 NOT NULL,
    net_amount platform.money NOT NULL,
    unit_cost platform.money DEFAULT 0 NOT NULL,
    cogs_amount platform.money DEFAULT 0 NOT NULL,
    returned_qty platform.qty DEFAULT 0 NOT NULL,
    discount_reason text,
    list_price platform.money,
    price_override_reason text,
    CONSTRAINT invoice_line_discount_amount_check CHECK (((discount_amount)::numeric >= (0)::numeric)),
    CONSTRAINT invoice_line_list_price_ck CHECK (((list_price IS NULL) OR ((list_price)::numeric > (0)::numeric))),
    CONSTRAINT invoice_line_qty_check CHECK (((qty)::numeric > (0)::numeric)),
    CONSTRAINT invoice_line_returned_qty_check CHECK (((returned_qty)::numeric >= (0)::numeric)),
    CONSTRAINT invoice_line_unit_cost_check CHECK (((unit_cost)::numeric >= (0)::numeric)),
    CONSTRAINT invoice_line_unit_price_check CHECK (((unit_price)::numeric >= (0)::numeric)),
    CONSTRAINT returned_not_more_than_sold CHECK (((returned_qty)::numeric <= (qty)::numeric))
);


--
-- Name: COLUMN invoice_line.list_price; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.invoice_line.list_price IS 'قیمت فهرست در لحظه فروش — فقط وقتی قیمت دستی خورده باشد. NULL یعنی قیمت دست‌نخورده. برای حسابرسی است، نه برای چاپ فاکتور.';


--
-- Name: COLUMN invoice_line.price_override_reason; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.invoice_line.price_override_reason IS 'دلیل تغییر دستی قیمت. بالاتر از discount.require_reason_above_percent اجباری است.';


--
-- Name: line_markdown(sales.invoice_line); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.line_markdown(p_line sales.invoice_line) RETURNS platform.money
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT round(p_line.qty * coalesce(p_line.list_price, p_line.unit_price))
       - (round(p_line.qty * p_line.unit_price) - p_line.discount_amount);
$$;


--
-- Name: FUNCTION line_markdown(p_line sales.invoice_line); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.line_markdown(p_line sales.invoice_line) IS 'کاهش کل سطر نسبت به قیمت فهرست — تخفیف به‌علاوه تفاوت قیمت دستی. منفی یعنی گران‌تر از فهرست فروخته شده.';


--
-- Name: line_tax(uuid, numeric); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.line_tax(p_variation uuid, p_net numeric) RETURNS numeric
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE v_code text; v_rate numeric;
BEGIN
  IF NOT coalesce((SELECT value::boolean FROM platform.setting WHERE key='tax.enabled'),false) THEN RETURN 0; END IF;
  SELECT p.tax_rate_code INTO v_code FROM catalog.variation v JOIN catalog.product p ON p.id=v.product_id WHERE v.id=p_variation;
  IF v_code IN ('zero','exempt') THEN RETURN 0; END IF;
  IF v_code<>'standard' THEN RAISE EXCEPTION 'نرخ مالیات کالا تعریف نشده است: %',v_code; END IF;
  SELECT value::numeric INTO v_rate FROM platform.setting WHERE key='tax.default_rate';
  IF v_rate IS NULL OR v_rate<0 OR v_rate>100 THEN RAISE EXCEPTION 'نرخ مالیات معتبر نیست'; END IF;
  RETURN round(p_net*v_rate/100);
END $$;


--
-- Name: move_exchange_loan(uuid, uuid, boolean); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.move_exchange_loan(p_id uuid, p_actor uuid, p_back boolean) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  item sales.exchange_loan%ROWTYPE;
  c sales.open_exchange%ROWTYPE;
  src uuid; dst uuid; moved inventory.movement_result;
BEGIN
  SELECT * INTO STRICT item FROM sales.exchange_loan WHERE id=p_id FOR UPDATE;
  SELECT * INTO STRICT c FROM sales.open_exchange WHERE id=item.case_id FOR UPDATE;
  IF c.closed_at IS NOT NULL OR item.returned_at IS NOT NULL OR
    (NOT p_back AND EXISTS (SELECT FROM inventory.stock_movement WHERE ref_type='exchange_loan' AND ref_id=p_id))
    THEN RAISE EXCEPTION 'این تحویل قبلاً تعیین تکلیف شده است'; END IF;
  src:=CASE WHEN p_back THEN c.custody_id ELSE c.warehouse_id END;
  dst:=CASE WHEN p_back THEN c.warehouse_id ELSE c.custody_id END;
  PERFORM inventory.lock_stock(item.variation_id,src);
  IF NOT EXISTS(SELECT FROM inventory.stock_balance WHERE variation_id=item.variation_id AND warehouse_id=src
    AND on_hand-reserved>=1) THEN RAISE EXCEPTION 'موجودی آزاد کافی نیست'; END IF;
  moved:=inventory.apply_movement(item.variation_id,src,-1,'transfer_out','exchange_loan',p_id,p_actor);
  PERFORM inventory.apply_movement(item.variation_id,dst,1,'transfer_in','exchange_loan',p_id,p_actor,
    p_unit_cost=>moved.unit_cost,p_value_delta=>-moved.value_delta);
  IF p_back THEN UPDATE sales.exchange_loan SET returned_at=now() WHERE id=p_id; END IF;
END $$;


--
-- Name: normalize_mobile(text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.normalize_mobile(p text) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE
    WHEN p IS NULL THEN NULL
    ELSE regexp_replace(
      regexp_replace(translate(p, '۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩', '01234567890123456789'),
                     '[^0-9]', '', 'g'),
      '^(0098|98|0)?9', '09')
  END
$$;


--
-- Name: normalize_postal_code(text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.normalize_postal_code(p_raw text) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $_$
  SELECT CASE
    WHEN d ~ '^[0-9]{10}$' THEN d
    ELSE NULL
  END
  FROM (
    SELECT regexp_replace(
             translate(coalesce(p_raw, ''),
                       '۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩',
                       '01234567890123456789'),
             '[^0-9]', '', 'g') AS d
  ) t;
$_$;


--
-- Name: FUNCTION normalize_postal_code(p_raw text); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.normalize_postal_code(p_raw text) IS 'کد پستی ده‌رقمی. رقم فارسی و عربی و جداکننده را می‌فهمد؛ هر چیز دیگری NULL.';


--
-- Name: notify_instore_purchase(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.notify_instore_purchase() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'platform', 'sales'
    AS $$
BEGIN
  IF NEW.finalized_at IS NOT NULL AND OLD.finalized_at IS NULL
     AND NEW.status IN ('finalized', 'paid') AND NEW.channel NOT IN ('web', 'instagram')
     AND sales.exchange_receipt_root(NEW.id)=NEW.id
     AND platform.setting_bool('web.push_enabled', false)
     AND EXISTS (SELECT 1 FROM sales.customer c
                  WHERE c.id=NEW.customer_id AND c.mobile_normalized IS NOT NULL) THEN
    INSERT INTO platform.outbox_message(topic, payload)
    VALUES ('web.instore_push', jsonb_build_object('invoiceId', NEW.id, 'branchId', NEW.branch_id));
  END IF;
  RETURN NEW;
END $$;


--
-- Name: FUNCTION notify_instore_purchase(); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.notify_instore_purchase() IS 'اعلان بدون اطلاعات مشتری؛ برگشت تراکنش اعلان را نیز برمی‌گرداند. دریافت دوره‌ای پشتیبان باقی می‌ماند.';


--
-- Name: open_shift(uuid, uuid, platform.money, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.open_shift(p_branch uuid, p_user uuid, p_opening platform.money, p_note text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_expected platform.money;
  v_variance platform.money;
  v_note     text := nullif(btrim(p_note), '');
  v_id       uuid;
BEGIN
  IF p_opening IS NULL OR p_opening < 0 THEN
    RAISE EXCEPTION 'موجودی اول شیفت منفی نمی‌شود';
  END IF;
  -- ⚠️ `set_actor` اینجا صدا زده **نمی‌شود**: فراخوان HTTP آن را با IP، دستگاه و
  --    Correlation ID ست کرده و صدا زدنِ دوباره با یک آرگومان، هر سه را در لاگ
  --    حسابرسی تهی می‌کرد. نبود کاربر عامل را خودِ `platform.audit` رد می‌کند.
  IF platform.current_actor() IS NULL THEN
    RAISE EXCEPTION 'باز کردن شیفت بدون کاربر عامل مجاز نیست. platform.set_actor() فراخوانی نشده است.';
  END IF;

  -- قفل پیش از خواندن انتظار: دو باز کردن هم‌زمان در یک شعبه نباید هر دو
  -- «کشوی باز دیگری نیست» ببینند.
  PERFORM pg_advisory_xact_lock(hashtextextended('sales.open_shift:' || p_branch::text, 0));

  -- «یک شیفت باز برای هر کاربر» را ایندکس یکتای `one_open_shift_per_user`
  -- اجبار می‌کند و `errors.ts` آن را به ۴۰۹ `shift_already_open` ترجمه می‌کند؛
  -- سنجش دوم اینجا همان قاعده را با کد خطای دیگری گزارش می‌کرد.

  v_expected := sales.shift_opening_expected(p_branch);
  v_variance := CASE WHEN v_expected IS NULL THEN NULL ELSE p_opening - v_expected END;

  IF v_variance IS NOT NULL AND v_variance <> 0 AND v_note IS NULL THEN
    RAISE EXCEPTION 'موجودی اول شیفت با شمارش پایان شیفت قبل نمی‌خواند؛ دوباره بشمارید، یا اگر درست است دلیل اختلاف را بنویسید';
  END IF;

  INSERT INTO sales.cash_shift
    (branch_id, user_id, opening_cash, status, opening_expected, opening_variance, opening_note)
  VALUES
    (p_branch, p_user, p_opening, 'open', v_expected, v_variance,
     CASE WHEN v_variance IS NOT NULL AND v_variance <> 0 THEN v_note END)
  RETURNING id INTO v_id;

  -- اختلاف همان سند مغایرت صندوقِ بستن شیفت را می‌گیرد؛ مبلغ منفی سمت‌ها
  -- را برمی‌گرداند (کسری: بدهکار مغایرت، بستانکار صندوق).
  IF v_variance IS NOT NULL AND v_variance <> 0 THEN
    PERFORM ledger.post_entry(
      'shift_variance', p_branch, platform.business_date(),
      'مغایرت موجودی اول شیفت با شمارش شیفت قبل',
      jsonb_build_array(
        jsonb_build_object('leg', 'cash',     'amount', v_variance),
        jsonb_build_object('leg', 'variance', 'amount', v_variance)),
      'cash_shift', v_id, p_user);
  END IF;

  PERFORM platform.audit('shift.open', 'cash_shift', v_id::text,
    jsonb_build_object('opening_cash', p_opening,
                       'expected', v_expected,
                       'variance', v_variance),
    p_user,
    CASE WHEN v_variance IS NOT NULL AND v_variance <> 0 THEN v_note END);

  RETURN v_id;
END $$;


--
-- Name: FUNCTION open_shift(p_branch uuid, p_user uuid, p_opening platform.money, p_note text); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.open_shift(p_branch uuid, p_user uuid, p_opening platform.money, p_note text) IS 'باز کردن شیفت با سنجش پیوستگی نقد؛ اختلاف بی دلیل رد و با دلیل سند مغایرت می‌گیرد';


--
-- Name: post_batch(uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.post_batch(p_batch uuid, p_user uuid DEFAULT NULL::uuid) RETURNS TABLE(sale_entry uuid, cogs_entry uuid)
    LANGUAGE plpgsql
    AS $$
DECLARE
  b          ledger.posting_batch%ROWTYPE;
  v_gross    platform.money := 0;
  v_disc     platform.money := 0;
  v_tax      platform.money := 0;
  v_cogs     platform.money := 0;
  v_shipping platform.money := 0;
  v_payable  platform.money := 0;
  v_pay_legs  jsonb := '[]'::jsonb;
  v_recv_legs jsonb := '[]'::jsonb;
  v_legs     jsonb;
  v_sale     uuid;
  v_cogs_e   uuid;
  v_label    text;
  v_orphan   int;
  v_transfer numeric;
BEGIN
  SELECT * INTO b FROM ledger.posting_batch WHERE id = p_batch FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'دوره ثبت یافت نشد'; END IF;

  IF b.status = 'posted' THEN
    RETURN QUERY SELECT b.sale_entry_id, b.cogs_entry_id;
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM sales.invoice
              WHERE posting_batch_id = p_batch
                AND status IN ('draft','confirmed','partially_paid')) THEN
    RAISE EXCEPTION 'دوره ثبت با فاکتور نهایی‌نشده بسته نمی‌شود';
  END IF;

  SELECT coalesce(sum(gross_amount),0),    coalesce(sum(discount_amount),0),
         coalesce(sum(tax_amount),0),      coalesce(sum(cogs_amount),0),
         coalesce(sum(shipping_amount),0), coalesce(sum(payable_amount),0)
    INTO v_gross, v_disc, v_tax, v_cogs, v_shipping, v_payable
    FROM sales.invoice
   WHERE posting_batch_id = p_batch
     AND status IN ('finalized','paid','partially_returned','returned');

  -- امتیاز و کارت هدیه بدهی ما به مشتری‌اند؛ بدون شناسه مشتری قابل
  -- کاهش نیستند.
  SELECT count(*) INTO v_orphan
    FROM treasury.payment p
    JOIN treasury.payment_method m ON m.code = p.method_code
    JOIN sales.invoice i ON i.id = p.invoice_id
   WHERE i.posting_batch_id = p_batch AND p.direction = 'in'
     AND m.kind IN ('points','gift_card') AND i.customer_id IS NULL;
  IF v_orphan > 0 THEN
    RAISE EXCEPTION 'پرداخت با امتیاز یا کارت هدیه روی فاکتور بدون مشتری مجاز نیست (% فاکتور)', v_orphan;
  END IF;

  -- مؤلفه‌های پرداخت: مقصد از kind روش پرداخت می‌آید، نه از یک leg کلی.
  -- وضعیت بر نوع اولویت دارد: تراکنش نامشخص هرچه باشد، پول نیست.
  WITH counted AS (
    SELECT i.customer_id,
           CASE
             WHEN p.status IN ('pending','unknown') THEN 'unknown_clearing'
             WHEN m.kind = 'cash'        THEN 'cash'
             WHEN m.kind = 'card_reader' THEN 'card_clearing'
             WHEN m.kind = 'gateway'     THEN 'gateway_clearing'
             WHEN m.kind = 'transfer'    THEN 'p2p_clearing'
             WHEN m.kind = 'points'      THEN 'points_redeem'
             WHEN m.kind = 'gift_card'   THEN 'giftcard_redeem'
           END AS leg,
           CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END AS amount
      FROM treasury.payment p
      JOIN treasury.payment_method m ON m.code = p.method_code
      JOIN sales.invoice i ON i.id = p.invoice_id
     WHERE i.posting_batch_id = p_batch
       AND m.kind <> 'credit'
       AND p.status IN ('succeeded','settled','reconciled','pending','unknown')
  ), grouped AS (
    SELECT leg,
           CASE WHEN leg IN ('points_redeem','giftcard_redeem') THEN customer_id END AS party,
           sum(amount) AS amt
      FROM counted GROUP BY 1, 2
  )
  SELECT coalesce(jsonb_agg(
           CASE WHEN party IS NOT NULL
                THEN jsonb_build_object('leg', leg, 'amount', amt,
                                        'party_type','customer','party_id', party)
                ELSE jsonb_build_object('leg', leg, 'amount', amt) END), '[]'::jsonb)
    INTO v_pay_legs FROM grouped;

  -- دریافتنی به تفکیک مشتری. سطر تجمیعی بدون شخص، گردش حساب اشخاص را
  -- غیرقابل ساخت می‌کرد.
  WITH per_invoice AS (
    SELECT i.customer_id,
           i.payable_amount - coalesce((
             SELECT sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END) FROM treasury.payment p
               JOIN treasury.payment_method m ON m.code = p.method_code
              WHERE p.invoice_id = i.id
                AND m.kind <> 'credit'
                AND p.status IN ('succeeded','settled','reconciled','pending','unknown')
           ), 0) - sales.exchange_in(i.id) AS due
      FROM sales.invoice i
     WHERE i.posting_batch_id = p_batch
       AND i.status IN ('finalized','paid','partially_returned','returned')
  ), per_customer AS (
    SELECT customer_id, sum(due) AS amt FROM per_invoice
     GROUP BY customer_id HAVING sum(due) <> 0
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'leg','receivable', 'amount', amt,
           'party_type','customer', 'party_id', customer_id)), '[]'::jsonb),
         count(*) FILTER (WHERE customer_id IS NULL)
    INTO v_recv_legs, v_orphan
    FROM per_customer;

  IF v_orphan > 0 THEN
    RAISE EXCEPTION
      'فروش ناشناس نمی‌تواند نسیه بماند: % فاکتور بدون مشتری، مبلغ پرداخت‌نشده دارد.', v_orphan;
  END IF;

  v_label := CASE b.kind
               WHEN 'shift' THEN 'شیفت صندوق ' || to_char(b.business_date, 'YYYY-MM-DD')
               ELSE 'کانال ' || b.channel || ' — ' || to_char(b.business_date, 'YYYY-MM-DD')
             END;

  SELECT coalesce(sum(e.transfer_amount),0) INTO v_transfer FROM sales.exchange e
    JOIN sales.invoice i ON i.id=e.replacement_invoice_id WHERE i.posting_batch_id=p_batch;
  IF v_gross > 0 THEN
    v_legs := jsonb_build_array(
                jsonb_build_object('leg','exchange_clearing','amount',v_transfer),
                jsonb_build_object('leg','discount','amount', v_disc),
                jsonb_build_object('leg','sales',   'amount', v_gross),
                jsonb_build_object('leg','shipping','amount', v_shipping),
                jsonb_build_object('leg','tax',     'amount', v_tax))
              || v_pay_legs || v_recv_legs;

    v_sale := ledger.post_entry(
      'sale_shift', b.branch_id, b.business_date,
      'فروش — ' || v_label, v_legs, 'posting_batch', p_batch, p_user);
  END IF;

  IF v_cogs > 0 THEN
    v_cogs_e := ledger.post_entry(
      'shift_cogs', b.branch_id, b.business_date,
      'بهای تمام‌شده کالای فروش‌رفته — ' || v_label,
      jsonb_build_array(
        jsonb_build_object('leg','cogs',     'amount', v_cogs),
        jsonb_build_object('leg','inventory','amount', v_cogs)),
      'posting_batch', p_batch, p_user);
  END IF;

  UPDATE ledger.posting_batch
     SET status = 'posted', sale_entry_id = v_sale, cogs_entry_id = v_cogs_e,
         posted_at = now(), posted_by = p_user
   WHERE id = p_batch;

  PERFORM platform.audit('batch.post', 'posting_batch', p_batch::text,
    jsonb_build_object('kind', b.kind, 'date', b.business_date,
                       'gross', v_gross, 'cogs', v_cogs,
                       'payment_legs', v_pay_legs, 'receivable_legs', v_recv_legs),
    p_user);

  RETURN QUERY SELECT v_sale, v_cogs_e;
END $$;


--
-- Name: post_draft_payout(uuid, uuid, text, text, text, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.post_draft_payout(p_invoice uuid, p_payment uuid, p_method text, p_ref text, p_reason text, p_actor uuid) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  inv sales.invoice%ROWTYPE;
  paid treasury.payment%ROWTYPE;
  src_kind text;
  dst_kind text;
  src_code text;
  dst_code text;
  payout uuid;
BEGIN
  SELECT * INTO STRICT inv FROM sales.invoice WHERE id=p_invoice FOR UPDATE;
  SELECT * INTO STRICT paid FROM treasury.payment WHERE id=p_payment AND invoice_id=inv.id FOR UPDATE;
  IF inv.channel<>'pos' OR inv.status<>'draft' OR inv.posting_batch_id IS NOT NULL OR
     paid.direction<>'in' OR paid.status NOT IN ('succeeded','settled','reconciled') OR
     nullif(trim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'وضعیت پیش‌نویس برای برگشت وجه معتبر نیست'; END IF;
  PERFORM 1 FROM sales.cash_shift WHERE id=inv.shift_id AND branch_id=inv.branch_id AND status='open' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'شیفت باز همان شعبه لازم است'; END IF;
  SELECT kind INTO STRICT src_kind FROM treasury.payment_method WHERE code=paid.method_code;
  SELECT kind INTO STRICT dst_kind FROM treasury.payment_method WHERE code=p_method AND is_active;
  IF paid.method_code IN ('snappay','digipay') OR src_kind NOT IN ('cash','card_reader','gateway','transfer') OR
     (p_method <> paid.method_code AND dst_kind NOT IN ('cash','transfer')) THEN
    RAISE EXCEPTION 'روش انتخابی برای این بازپرداخت پشتیبانی نمی‌شود';
  END IF;
  IF dst_kind<>'cash' AND nullif(trim(p_ref),'') IS NULL THEN RAISE EXCEPTION 'شماره پیگیری پرداخت بانکی لازم است'; END IF;
  SELECT account_code INTO STRICT src_code FROM ledger.posting_rule WHERE event_type='sale_shift' AND is_active AND side='debit' AND
    leg=CASE src_kind WHEN 'cash' THEN 'cash' WHEN 'transfer' THEN 'p2p_clearing' WHEN 'card_reader' THEN 'card_clearing' ELSE 'gateway_clearing' END;
  IF paid.account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM treasury.account WHERE id=paid.account_id AND ledger_account_code=src_code) THEN
    RAISE EXCEPTION 'نگاشت حساب دریافت تغییر کرده است؛ بررسی حسابدار لازم است';
  END IF;
  SELECT account_code INTO STRICT dst_code FROM ledger.posting_rule WHERE event_type='sale_shift' AND is_active AND side='debit' AND
    leg=CASE dst_kind WHEN 'cash' THEN 'cash' WHEN 'transfer' THEN 'p2p_clearing' WHEN 'card_reader' THEN 'card_clearing' ELSE 'gateway_clearing' END;
  INSERT INTO treasury.payment(invoice_id,shift_id,method_code,direction,amount,status,ref_no,note,draft_refund_of,account_id)
    VALUES(inv.id,inv.shift_id,p_method,'out',paid.amount,'succeeded',nullif(trim(p_ref),''),p_reason,paid.id,
           CASE WHEN p_method=paid.method_code THEN paid.account_id END) RETURNING id INTO payout;
  -- پیش‌نویس فروش در سند دوره وارد نمی‌شود. اختلاف روش دریافت و پرداخت همین‌جا به دفتر می‌رود.
  IF src_code<>dst_code THEN
    PERFORM ledger.post_entry('treasury_transfer',inv.branch_id,platform.business_date(),'بازپرداخت پیش‌نویس',
      jsonb_build_array(jsonb_build_object('leg','to_account','amount',paid.amount,'account_code',src_code),
                        jsonb_build_object('leg','from_account','amount',paid.amount,'account_code',dst_code)),
      'draft_payout',payout,p_actor);
  END IF;
  PERFORM platform.audit('invoice.draft_payout','payment',payout::text,
    jsonb_build_object('invoice',inv.id,'source',paid.id,'from_method',paid.method_code,'to_method',p_method,
                       'amount',paid.amount,'ref',p_ref,'shift',inv.shift_id),p_actor,p_reason);
  RETURN payout;
END $$;


--
-- Name: post_return(uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.post_return(p_return uuid, p_user uuid DEFAULT NULL::uuid) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
  r            sales.sale_return%ROWTYPE;
  inv          sales.invoice%ROWTYPE;
  v_line       record;
  v_net        platform.money := 0;
  v_tax        platform.money := 0;
  v_cogs       platform.money := 0;
  v_fy         smallint;
  v_no         text;
  v_remaining  platform.qty;
  v_line_cogs  platform.money;
  kept sales.exchange_retained_line%ROWTYPE;
  moved_qty platform.qty;
  moved_cost platform.money;
  v_credit_total   platform.money;
  v_received       platform.money;
  v_refunded_before platform.money;
  v_returned_before platform.money;
  v_refund_paid    platform.money;
  v_outstanding    platform.money;
  v_recv           platform.money;
  v_cust_credit    platform.money;
  payout_legs jsonb;
  v_exchange sales.exchange%ROWTYPE;
  v_transfer numeric := 0;
  v_funds numeric;
BEGIN
  SELECT * INTO r FROM sales.sale_return WHERE id = p_return FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'برگ مرجوعی یافت نشد'; END IF;
  IF r.status = 'posted' THEN RETURN r.number; END IF;
  IF r.status = 'cancelled' THEN RAISE EXCEPTION 'برگ مرجوعی باطل‌شده ثبت نمی‌شود'; END IF;

  SELECT * INTO inv FROM sales.invoice WHERE id = r.invoice_id FOR UPDATE;
  IF inv.status NOT IN ('finalized','paid','partially_returned') THEN
    RAISE EXCEPTION 'فاکتور % در وضعیت قابل مرجوعی نیست (%)', sales.invoice_display_number(inv.id), inv.status;
  END IF;

  SELECT * INTO v_exchange FROM sales.exchange WHERE return_id=p_return;
  IF r.kind='exchange' AND v_exchange.id IS NULL THEN RAISE EXCEPTION 'تعویض بدون پیوند تسویه ثبت نمی‌شود'; END IF;

  FOR v_line IN
    SELECT rl.id, rl.invoice_line_id, rl.qty, rl.restock, rl.condition,
           il.variation_id, il.unit_cost, il.unit_price, il.qty AS sold_qty,
           il.returned_qty, il.discount_amount, il.tax_amount, il.net_amount,
           il.cogs_amount AS sold_cogs
      FROM sales.sale_return_line rl
      JOIN sales.invoice_line il ON il.id = rl.invoice_line_id
     WHERE rl.return_id = p_return
     ORDER BY il.variation_id,il.id
       FOR UPDATE OF il
  LOOP
    v_remaining := v_line.sold_qty - v_line.returned_qty;
    IF v_line.qty > v_remaining THEN
      RAISE EXCEPTION
        'تعداد مرجوعی بیش از باقی‌مانده سطر است: درخواست %، باقی‌مانده %',
        v_line.qty, v_remaining;
    END IF;

    -- بهای بازگشت نسبتی از بهای همان فروش است، نه میانگین جاری انبار.
    -- برگشت کامل، دقیقاً همان مبلغی را برمی‌گرداند که خارج شده بود.
    -- Cumulative rounding allocates each part once, even when an earlier
    -- return was not restocked (its cost remains an expense).
    v_line_cogs := round(v_line.sold_cogs*(v_line.returned_qty+v_line.qty)/v_line.sold_qty)
                   - round(v_line.sold_cogs*v_line.returned_qty/v_line.sold_qty);

    moved_qty := v_line.qty;
    moved_cost := v_line_cogs;
    IF v_exchange.id IS NOT NULL THEN
      SELECT * INTO kept FROM sales.exchange_retained_line WHERE return_line_id=v_line.id;
      IF FOUND THEN
        IF kept.exchange_id<>v_exchange.id OR kept.variation_id<>v_line.variation_id OR
           kept.qty>v_line.qty OR NOT v_line.restock OR v_line.condition<>'sellable' OR
           r.warehouse_id<>(SELECT warehouse_id FROM sales.invoice WHERE id=v_exchange.replacement_invoice_id) THEN
          RAISE EXCEPTION 'قلم نگه‌داشته‌شده با کالا و انبار اصلاحیه تطابق ندارد';
        END IF;
        kept.cost := round(v_line_cogs * kept.qty / v_line.qty);
        UPDATE sales.exchange_retained_line SET cost=kept.cost WHERE return_line_id=v_line.id;
        moved_qty := moved_qty - kept.qty;
        moved_cost := moved_cost - kept.cost;
      END IF;
    END IF;
    IF moved_qty > 0 AND v_line.restock THEN
      PERFORM inventory.apply_movement(
        p_variation   => v_line.variation_id,
        p_warehouse   => CASE WHEN v_line.condition = 'defective'
                              THEN (SELECT id FROM inventory.warehouse
                                     WHERE branch_id = r.branch_id AND kind = 'defective' LIMIT 1)
                              ELSE r.warehouse_id END,
        p_qty         => moved_qty,
        p_kind        => 'sale_return',
        p_ref_type    => 'sale_return',
        p_ref_id      => p_return,
        p_user        => p_user,
        p_unit_cost   => round(moved_cost / moved_qty),
        p_occurred_at => r.occurred_at,
        p_value_delta => moved_cost);
    ELSIF NOT v_line.restock THEN
      v_line_cogs := 0;
    END IF;

    UPDATE sales.sale_return_line
       SET unit_price  = v_line.unit_price,
           net_amount  = round(v_line.net_amount*(v_line.returned_qty+v_line.qty)/v_line.sold_qty)-coalesce((
             SELECT sum(x.net_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id=x.return_id
              WHERE x.invoice_line_id=v_line.invoice_line_id AND y.status='posted'),0),
           tax_amount  = round(v_line.tax_amount*(v_line.returned_qty+v_line.qty)/v_line.sold_qty)-coalesce((
             SELECT sum(x.tax_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id=x.return_id
              WHERE x.invoice_line_id=v_line.invoice_line_id AND y.status='posted'),0),
           unit_cost   = v_line.unit_cost,
           cogs_amount = v_line_cogs
     WHERE id = v_line.id;

    UPDATE sales.invoice_line
       SET returned_qty = returned_qty + v_line.qty
     WHERE id = v_line.invoice_line_id;
  END LOOP;

  SELECT coalesce(sum(net_amount),0), coalesce(sum(tax_amount),0),
         coalesce(sum(cogs_amount),0)
    INTO v_net, v_tax, v_cogs
    FROM sales.sale_return_line WHERE return_id = p_return;

  IF r.shipping_amount+coalesce((SELECT sum(shipping_amount) FROM sales.sale_return
       WHERE invoice_id=inv.id AND status='posted'),0)>inv.shipping_amount THEN
    RAISE EXCEPTION 'کرایه برگشتی بیش از کرایه همان فاکتور است';
  END IF;
  v_credit_total := v_net + v_tax + r.shipping_amount;

  -- پول واقعاً دریافت‌شده بابت این فاکتور. «نامشخص» پول نیست.
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) INTO v_received
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=inv.id AND m.kind<>'credit'
     AND p.status IN ('succeeded','settled','reconciled');
  v_received := v_received + sales.receipt_allocated(inv.id);

  SELECT coalesce(sum(refund_amount),0),
         coalesce(sum(net_amount + tax_amount + shipping_amount),0)
    INTO v_refunded_before, v_returned_before
    FROM sales.sale_return
   WHERE invoice_id = inv.id AND status = 'posted' AND id <> p_return;

  IF r.refund_amount > v_credit_total THEN
    RAISE EXCEPTION
      'بازپرداخت (%) بیش از ارزش کالای مرجوعی (%) است', r.refund_amount, v_credit_total;
  END IF;
  -- انتقال جاری هنوز در سقف قبلی اثر ندارد؛ انتقال‌های قدیمی از پشتوانه کم شده‌اند.
  v_funds := v_received + sales.exchange_funding(inv.id)
    + coalesce(v_exchange.funded_transfer,0) - v_refunded_before;
  IF r.refund_amount > v_funds THEN
    RAISE EXCEPTION
      'بازپرداخت (%) بیش از مبلغ دریافت‌شده بابت این فاکتور (%) است. پولی که گرفته نشده، پس داده نمی‌شود.',
      r.refund_amount, v_funds;
  END IF;

  -- بدهی باقی‌مانده مشتری بابت این فاکتور، پیش از این مرجوعی:
  --   تعهد (مبلغ فاکتور منهای کالای قبلاً برگشتی) منهای تسویه (دریافتی
  --   منهای بازپرداخت‌های قبلی)
  v_outstanding := inv.payable_amount - v_returned_before - v_received + v_refunded_before
    + sales.exchange_out(inv.id) - coalesce(v_exchange.transfer_amount,0) - sales.exchange_in(inv.id);
  IF v_outstanding < 0 THEN v_outstanding := 0; END IF;

  v_recv        := least(greatest(v_credit_total - r.refund_amount, 0), v_outstanding);
  v_cust_credit := (v_credit_total - r.refund_amount) - v_recv;

  IF v_exchange.id IS NOT NULL THEN
    IF v_exchange.returned_value<>v_credit_total OR v_exchange.refund_amount<>r.refund_amount THEN
      RAISE EXCEPTION 'ارزش مرجوعی با پیش‌نمایش تعویض عوض شده است';
    END IF;
    PERFORM 1 FROM sales.exchange_allocation(v_credit_total,v_exchange.replacement_value,
      v_outstanding,greatest(v_funds,0),v_exchange.policy) a
      WHERE a.debt_applied=v_exchange.debt_applied AND a.transfer_amount=v_exchange.transfer_amount
        AND a.funded_transfer=v_exchange.funded_transfer AND a.refund_amount=v_exchange.refund_amount;
    IF NOT FOUND THEN RAISE EXCEPTION 'تخصیص تعویض با پشتوانه مالی سازگار نیست'; END IF;
    v_recv:=v_exchange.debt_applied; v_cust_credit:=0; v_transfer:=v_exchange.transfer_amount;
  END IF;

  IF v_cust_credit > 0 AND inv.customer_id IS NULL THEN
    RAISE EXCEPTION
      'فروش ناشناس اعتبار مشتری نمی‌پذیرد. برای مرجوعی این فاکتور، بازپرداخت باید کامل باشد.';
  END IF;

  -- بازپرداخت باید در خزانه هم رد داشته باشد، وگرنه شمارش صندوق و دفتر
  -- از هم جدا می‌افتند.
  SELECT coalesce(sum(amount),0) INTO v_refund_paid
    FROM treasury.payment
   WHERE return_id = p_return AND direction = 'out'
     AND status IN ('succeeded','settled','reconciled');

  IF v_refund_paid = 0 AND r.refund_amount > 0 THEN
    INSERT INTO treasury.payment
      (return_id, shift_id, method_code, direction, amount, status, occurred_at)
    VALUES
      (p_return, r.shift_id, coalesce(r.refund_method, 'cash'), 'out',
       r.refund_amount, 'succeeded', r.occurred_at);
  ELSIF v_refund_paid <> r.refund_amount THEN
    RAISE EXCEPTION
      'مبلغ بازپرداخت (%) با پرداخت‌های ثبت‌شده خزانه (%) نمی‌خواند',
      r.refund_amount, v_refund_paid;
  END IF;

  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE platform.business_date(r.occurred_at) BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(r.occurred_at);
  END IF;

  v_no := platform.next_document_no(r.branch_id, 'sale_return', v_fy);

  UPDATE sales.sale_return
     SET number = v_no, net_amount = v_net, tax_amount = v_tax,
         cogs_amount = v_cogs, receivable_applied = v_recv,
         credit_applied = v_cust_credit, status = 'posted'
   WHERE id = p_return;

  UPDATE sales.invoice
     SET status = CASE
           WHEN NOT EXISTS (SELECT 1 FROM sales.invoice_line
                             WHERE invoice_id = inv.id AND returned_qty < qty)
           THEN 'returned' ELSE 'partially_returned' END
   WHERE id = inv.id;

  -- Each outgoing tender credits its own clearing account in this same journal.
  SELECT jsonb_agg(jsonb_build_object('leg','refund_cash','amount',amount,'account_code',account_code)
                   ORDER BY account_code) INTO payout_legs
    FROM (
      SELECT pr.account_code,sum(p.amount) amount FROM treasury.payment p
      JOIN treasury.payment_method m ON m.code=p.method_code
      LEFT JOIN ledger.posting_rule pr ON pr.is_active AND pr.side='debit' AND pr.event_type='sale_shift'
        AND pr.leg=CASE m.kind WHEN 'cash' THEN 'cash' WHEN 'card_reader' THEN 'card_clearing'
                          WHEN 'gateway' THEN 'gateway_clearing' WHEN 'transfer' THEN 'p2p_clearing' END
      WHERE p.return_id=p_return AND p.direction='out' AND p.status IN ('succeeded','settled','reconciled')
      GROUP BY pr.account_code
    ) tenders;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(payout_legs) x WHERE x->>'account_code' IS NULL) THEN
    RAISE EXCEPTION 'حساب دفتر برای روش بازپرداخت تنظیم نشده است';
  END IF;
  PERFORM ledger.post_entry(
    'sale_return', r.branch_id, platform.business_date(r.occurred_at),
    'برگشت از فروش ' || v_no || ' — فاکتور ' || sales.invoice_display_number(inv.id),
    jsonb_build_array(
      jsonb_build_object('leg','sales_return',   'amount', v_net),
      jsonb_build_object('leg','shipping_return','amount',r.shipping_amount),
      jsonb_build_object('leg','tax',            'amount', v_tax),
      jsonb_build_object('leg','receivable',     'amount', v_recv,
                         'party_type','customer','party_id', inv.customer_id),
      jsonb_build_object('leg','customer_credit','amount', v_cust_credit,
                         'party_type','customer','party_id', inv.customer_id),
      jsonb_build_object('leg','exchange_clearing','amount',v_transfer),
      jsonb_build_object('leg','inventory',      'amount', v_cogs),
      jsonb_build_object('leg','cogs',           'amount', v_cogs)) || coalesce(payout_legs,'[]'::jsonb),
    'sale_return', p_return, p_user);

  PERFORM platform.audit('return.post', 'sale_return', p_return::text,
    jsonb_build_object('number', v_no, 'invoice', sales.invoice_display_number(inv.id),
                       'net', v_net, 'tax', v_tax, 'cogs', v_cogs,
                       'refund', r.refund_amount, 'receivable_applied', v_recv,
                       'credit_applied', v_cust_credit),
    p_user, coalesce(r.reason_note, r.reason_code));

  RETURN v_no;
END $$;


--
-- Name: prepare_checkout(uuid, text, integer); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.prepare_checkout(p_invoice uuid, action text, minutes integer DEFAULT NULL::integer) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  inv sales.invoice%ROWTYPE;
  paid boolean;
  expiry timestamptz;
BEGIN
  IF action IS NULL OR action NOT IN ('prepare','pay','review','finish') THEN
    RAISE EXCEPTION 'عملیات رزرو نامعتبر است.';
  END IF;
  SELECT * INTO STRICT inv FROM sales.invoice WHERE id=p_invoice FOR UPDATE;
  IF inv.channel NOT IN ('pos','instagram')
     OR EXISTS (SELECT FROM sales.exchange WHERE replacement_invoice_id=p_invoice)
     OR EXISTS (SELECT FROM sales.instagram_order WHERE invoice_id=p_invoice) THEN
    IF action IN ('pay','finish') THEN RETURN; END IF;
    RAISE EXCEPTION 'این سفارش مسیر رزرو جداگانه دارد.';
  END IF;
  IF inv.status <> 'draft' THEN RAISE EXCEPTION 'سبد دیگر پیش‌نویس نیست.'; END IF;
  SELECT EXISTS (SELECT FROM treasury.payment WHERE invoice_id=p_invoice AND status NOT IN ('failed','reversed')) INTO paid;
  IF action IN ('prepare','review','pay') AND (
      EXISTS (SELECT FROM sales.invoice_review WHERE invoice_id=p_invoice)
      OR (inv.shift_id IS NOT NULL AND NOT EXISTS (SELECT FROM sales.cash_shift WHERE id=inv.shift_id AND status='open'))
  ) THEN RAISE EXCEPTION 'سبد برای دریافت وجه آماده نیست.'; END IF;
  IF action='review' AND (NOT paid OR (minutes IS NOT NULL AND minutes NOT BETWEEN 1 AND 43200)) THEN
    RAISE EXCEPTION 'یادآوری فقط برای سبد دارای پرداخت است.';
  END IF;
  IF NOT paid THEN
    PERFORM v.id FROM sales.invoice_line l JOIN catalog.variation v ON v.id=l.variation_id
      JOIN catalog.product p ON p.id=v.product_id WHERE l.invoice_id=p_invoice
      ORDER BY v.id FOR SHARE OF v,p;
    IF NOT FOUND THEN RAISE EXCEPTION 'سبد خالی است.'; END IF;
    IF EXISTS (SELECT FROM sales.invoice_line l JOIN catalog.variation v ON v.id=l.variation_id
      JOIN catalog.product p ON p.id=v.product_id WHERE l.invoice_id=p_invoice AND (v.status<>'active' OR p.status<>'active'))
      THEN RAISE EXCEPTION 'فروش یکی از کالاهای سبد متوقف شده است. وجه دریافت نکنید.'; END IF;
  END IF;
  IF action='finish' THEN RETURN; END IF;
  IF NOT paid AND action='prepare' THEN expiry := clock_timestamp()+interval '10 minutes'; END IF;
  INSERT INTO sales.checkout_hold(invoice_id,state,expires_at,review_at)
    VALUES(p_invoice,'active',expiry,CASE WHEN action='review' THEN clock_timestamp()+make_interval(mins=>minutes) END)
  ON CONFLICT(invoice_id) DO UPDATE SET state='active',expires_at=excluded.expires_at,
    review_at=CASE WHEN action='review' OR NOT paid THEN excluded.review_at ELSE sales.checkout_hold.review_at END;
END $$;


--
-- Name: previous_day_cutoff(date, timestamp with time zone); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.previous_day_cutoff(p_date date, p_now timestamp with time zone DEFAULT now()) RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT least(
           platform.business_day_start(p_date - 1)
             + make_interval(secs => greatest(0::numeric, least(
                 extract(epoch FROM p_now - platform.business_day_start(p_date)),
                 extract(epoch FROM platform.business_day_start(p_date + 1) - platform.business_day_start(p_date))
               ))::double precision),
           platform.business_day_start(p_date));
$$;


--
-- Name: FUNCTION previous_day_cutoff(p_date date, p_now timestamp with time zone); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.previous_day_cutoff(p_date date, p_now timestamp with time zone) IS 'مرز «همین لحظهٔ روز قبل»: آغاز روز قبل + مدت سپری‌شده از آغاز p_date تا p_now (بین صفر و کل روز)، و هرگز پس از پایان روز قبل.';


--
-- Name: priced_gift_option(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.priced_gift_option(p_invoice uuid) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  SELECT o.label
    FROM sales.invoice_gift g
    JOIN sales.gift_option o ON o.code IN (g.wrap_code, g.color_code, g.flower_code)
   WHERE g.invoice_id = p_invoice AND o.price > 0
   ORDER BY o.sort_order, o.code
   LIMIT 1
$$;


--
-- Name: FUNCTION priced_gift_option(p_invoice uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.priced_gift_option(p_invoice uuid) IS 'برچسب اولین گزینهٔ هدیهٔ قیمت‌دار این فاکتور؛ NULL یعنی همه رایگان‌اند.';


--
-- Name: provider_store_guard(uuid, uuid, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.provider_store_guard(p_actor uuid, p_branch uuid, p_operation text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM identity.app_user WHERE id=p_actor AND is_active)
 OR NOT EXISTS(SELECT 1 FROM identity.can(p_actor,p_operation) WHERE verdict='allow')
 OR NOT EXISTS(SELECT 1 FROM identity.user_role WHERE user_id=p_actor AND (branch_id IS NULL OR branch_id=p_branch))
 THEN RAISE EXCEPTION 'مجوز یا دامنه شعبه برای قصد درگاه کافی نیست'; END IF;
 PERFORM platform.set_actor(p_actor);
END $$;


--
-- Name: provider_store_immutable(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.provider_store_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN RAISE EXCEPTION 'قصد و شواهد درگاه تغییرناپذیرند'; END $$;


--
-- Name: provider_store_insert_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.provider_store_insert_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
 IF current_user<>(SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid=TG_RELID)
 THEN RAISE EXCEPTION 'نوشتن قصد فقط از توابع کانونی مجاز است'; END IF;
 RETURN NEW;
END $$;


--
-- Name: receipt_allocated(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.receipt_allocated(p_invoice uuid) RETURNS numeric
    LANGUAGE sql STABLE STRICT
    AS $$
  SELECT coalesce(sum(a.amount),0) FROM treasury.receipt_allocation a WHERE a.invoice_id=p_invoice
$$;


--
-- Name: receipt_members(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.receipt_members(p_root uuid) RETURNS TABLE(id uuid)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT p_root WHERE EXISTS (SELECT FROM sales.exchange WHERE receipt_root_id=p_root)
    OR EXISTS (SELECT FROM sales.open_exchange WHERE root_id=p_root AND closed_at IS NOT NULL)
  UNION ALL SELECT replacement_invoice_id FROM sales.exchange WHERE receipt_root_id=p_root
$$;


--
-- Name: record_provider_callback(uuid, uuid, text, text, text, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.record_provider_callback(p_intent uuid, p_key uuid, p_reference text, p_amount text, p_signal text, p_actor uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE i sales.provider_intent%ROWTYPE; result uuid; expected text; prior text;
BEGIN
 SELECT * INTO i FROM sales.provider_intent WHERE id=p_intent FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'قصد یافت نشد'; END IF;
 PERFORM sales.provider_store_guard(p_actor,i.branch_id,'settings.security');
 IF p_reference IS DISTINCT FROM i.merchant_reference OR p_amount IS DISTINCT FROM i.amount::text OR p_signal NOT IN ('OK','FAILED')
 THEN RAISE EXCEPTION 'callback با قصد ذخیره‌شده تطبیق ندارد'; END IF;
 expected:=encode(public.digest(jsonb_build_array(p_reference,p_amount,p_signal)::text,'sha256'),'hex');
 INSERT INTO sales.provider_callback_event(intent_id,event_key,payload_hash,signal) VALUES(p_intent,p_key,expected,p_signal)
 ON CONFLICT(intent_id,event_key) DO NOTHING RETURNING id INTO result;
 IF result IS NULL THEN
 SELECT id,payload_hash INTO result,prior FROM sales.provider_callback_event WHERE intent_id=p_intent AND event_key=p_key;
 IF prior<>expected THEN RAISE EXCEPTION 'کلید callback با بدنه متفاوت استفاده شده است'; END IF;
 END IF;
 RETURN result;
END $$;


--
-- Name: refresh_checkout(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.refresh_checkout() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_TABLE_NAME='invoice' THEN
    UPDATE sales.checkout_hold SET state='released' WHERE invoice_id=NEW.id AND state='active';
  ELSE
    UPDATE sales.checkout_hold SET state='active'
      WHERE invoice_id=coalesce(NEW.invoice_id,OLD.invoice_id) AND state='active';
  END IF;
  RETURN NULL;
END $$;


--
-- Name: refresh_invoice_totals(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.refresh_invoice_totals(p_invoice uuid) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    AS $$
  UPDATE sales.invoice i SET
    gross_amount    = t.gross,
    discount_amount = t.disc,
    net_amount      = t.net,
    tax_amount      = t.tax,
    payable_amount  = t.net + t.tax + i.shipping_amount
  FROM (
    SELECT coalesce(sum(qty * unit_price), 0) AS gross,
           coalesce(sum(discount_amount), 0)  AS disc,
           coalesce(sum(net_amount), 0)       AS net,
           coalesce(sum(tax_amount), 0)       AS tax
      FROM sales.invoice_line WHERE invoice_id = p_invoice
  ) t
  WHERE i.id = p_invoice;
$$;


--
-- Name: FUNCTION refresh_invoice_totals(p_invoice uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.refresh_invoice_totals(p_invoice uuid) IS 'جمع‌های فاکتور را از روی سطرها بازمی‌سازد. تنها مرجع جمع فاکتور.';


--
-- Name: report_basket(date, date, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_basket(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(business_date date, channel text, invoice_count bigint, known_customers bigint, anonymous_count bigint, item_qty platform.qty, line_count bigint, net_amount platform.money, qty_per_invoice numeric)
    LANGUAGE sql STABLE
    AS $$
  SELECT a.day,a.channel,count(*) FILTER (WHERE a.kind='sale'),
         count(DISTINCT a.customer_id) FILTER (WHERE a.kind='sale'),
         count(*) FILTER (WHERE a.kind='sale' AND a.customer_id IS NULL),sum(a.net_qty),
         coalesce(sum(a.sale_lines) FILTER (WHERE a.kind='sale'),0)::bigint,sum(a.net),
         coalesce(round(avg(a.sold_qty) FILTER (WHERE a.kind='sale'),2),0)
    FROM sales.basket_events(p_from,p_to,p_branch) a GROUP BY 1,2 ORDER BY 1 DESC,2;
$$;


--
-- Name: FUNCTION report_basket(p_from date, p_to date, p_branch uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.report_basket(p_from date, p_to date, p_branch uuid) IS 'تعداد فاکتور، مشتری یکتا، فاکتور بی‌شماره و اقلام هر روز و کانال. فاکتور بی‌مشتری جدا شمرده می‌شود، نه یک نفر فرض.';


--
-- Name: report_compare(date, date, date, date, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_compare(p_from date, p_to date, p_prev_from date, p_prev_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(channel text, invoice_count bigint, net_amount platform.money, profit_amount platform.money, prev_invoice_count bigint, prev_net_amount platform.money, prev_profit_amount platform.money, delta_amount platform.money, delta_percent numeric, direction text)
    LANGUAGE sql STABLE
    AS $$
  WITH cur AS (
    SELECT s.channel,
           sum(s.invoice_count) AS n,
           sum(s.net_amount - s.return_amount) AS net,
           sum(s.profit_amount) AS profit
      FROM sales.report_summary(p_from, p_to, p_branch) s
     GROUP BY 1
  ),
  prv AS (
    SELECT s.channel,
           sum(s.invoice_count) AS n,
           sum(s.net_amount - s.return_amount) AS net,
           sum(s.profit_amount) AS profit
      FROM sales.report_summary(p_prev_from, p_prev_to, p_branch) s
     GROUP BY 1
  )
  SELECT coalesce(cur.channel, prv.channel),
         coalesce(cur.n, 0),
         coalesce(cur.net, 0),
         coalesce(cur.profit, 0),
         coalesce(prv.n, 0),
         coalesce(prv.net, 0),
         coalesce(prv.profit, 0),
         coalesce(cur.net, 0) - coalesce(prv.net, 0),
         -- درصد فقط وقتی معنا دارد که مبنا صفر نباشد. «از صفر به صد»
         -- رشدِ بی‌نهایت‌درصدی نیست؛ NULL است و صفحه باید «—» نشان دهد.
         CASE WHEN coalesce(prv.net, 0) = 0 THEN NULL
              ELSE round(
                     (coalesce(cur.net, 0) - prv.net)::numeric * 100 / prv.net,
                     1)
         END,
         CASE WHEN coalesce(cur.net, 0) > coalesce(prv.net, 0) THEN 'up'
              WHEN coalesce(cur.net, 0) < coalesce(prv.net, 0) THEN 'down'
              ELSE 'flat'
         END
    FROM cur
    FULL JOIN prv ON prv.channel = cur.channel
   ORDER BY 1;
$$;


--
-- Name: FUNCTION report_compare(p_from date, p_to date, p_prev_from date, p_prev_to date, p_branch uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.report_compare(p_from date, p_to date, p_prev_from date, p_prev_to date, p_branch uuid) IS 'مقایسه دو دوره به تفکیک کانال. دوره مبنا پارامتر است، نه محاسبه — تقویم جلالی با حساب ماه میلادی نمی‌خواند.';


--
-- Name: report_customer_basket(date, date, uuid, integer); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_customer_basket(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 100) RETURNS TABLE(customer_id uuid, full_name text, mobile text, invoice_count bigint, item_qty platform.qty, net_amount platform.money, last_purchase date)
    LANGUAGE sql STABLE
    AS $$
  SELECT c.id,c.full_name,c.mobile_normalized,count(*) FILTER (WHERE a.kind='sale'),
         sum(a.net_qty),sum(a.net),max(a.purchase_day)
    FROM sales.basket_events(p_from,p_to,p_branch) a JOIN sales.customer c ON c.id=a.customer_id
   GROUP BY c.id ORDER BY 6 DESC,c.id LIMIT p_limit;
$$;


--
-- Name: FUNCTION report_customer_basket(p_from date, p_to date, p_branch uuid, p_limit integer); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.report_customer_basket(p_from date, p_to date, p_branch uuid, p_limit integer) IS 'خرید هر مشتری در یک بازه — تعداد فاکتور، اقلام و مبلغ. فاکتور بی‌شماره نمی‌آید؛ چیزی برای نشان دادن ندارد.';


--
-- Name: report_events(date, date, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_events(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(occurred_at timestamp with time zone, channel text, kind text, invoice_id uuid, return_id uuid, gross numeric, discount numeric, net numeric, cost numeric, invoice_status text)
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


--
-- Name: report_hourly(date, date, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_hourly(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(business_date date, hour_of_day smallint, channel text, invoice_count bigint, item_qty platform.qty, net_amount platform.money)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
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


--
-- Name: FUNCTION report_hourly(p_from date, p_to date, p_branch uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.report_hourly(p_from date, p_to date, p_branch uuid) IS 'Net sales and net units by business hour, including exchanges and posted returns.';


--
-- Name: report_profit_by_product(date, date, uuid, integer); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_profit_by_product(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 100) RETURNS TABLE(variation_id uuid, sku text, product_name text, color text, size text, qty_sold platform.qty, qty_returned platform.qty, net_amount platform.money, cogs_amount platform.money, profit_amount platform.money, margin_percent numeric)
    LANGUAGE sql STABLE
    AS $$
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


--
-- Name: FUNCTION report_profit_by_product(p_from date, p_to date, p_branch uuid, p_limit integer); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.report_profit_by_product(p_from date, p_to date, p_branch uuid, p_limit integer) IS 'سود هر تنوع در یک بازه، از Snapshot سطر فاکتور. برگشتی کم می‌شود و حاشیه روی فروش خالص حساب می‌شود.';


--
-- Name: report_root(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_root(p_parent uuid) RETURNS uuid
    LANGUAGE sql STABLE STRICT
    AS $$
  WITH RECURSIVE ancestors(id) AS (
    SELECT p_parent
    UNION
    SELECT coalesce(e.receipt_root_id, e.original_invoice_id)
      FROM ancestors a JOIN sales.exchange e ON e.replacement_invoice_id = a.id
  )
  SELECT a.id FROM ancestors a
   WHERE NOT EXISTS (SELECT FROM sales.exchange e WHERE e.replacement_invoice_id = a.id);
$$;


--
-- Name: report_summary(date, date, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.report_summary(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(business_date date, channel text, invoice_count bigint, gross_amount platform.money, discount_amount platform.money, net_amount platform.money, return_count bigint, return_amount platform.money, cogs_amount platform.money, profit_amount platform.money)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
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


--
-- Name: FUNCTION report_summary(p_from date, p_to date, p_branch uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.report_summary(p_from date, p_to date, p_branch uuid) IS 'فروش، تخفیف، مرجوعی، بهای تمام‌شده و سود ناخالص یک بازه، به تفکیک روز و کانال. مرجوعی در روز ثبتش شمرده می‌شود، نه روز فروش.';


--
-- Name: require_trading_shift(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.require_trading_shift() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE cutoff timestamptz; ended timestamptz;
BEGIN
  IF NEW.shift_id IS NOT NULL THEN
    SELECT sale_cutoff_at,sale_ended_at INTO cutoff,ended FROM sales.cash_shift WHERE id=NEW.shift_id FOR SHARE;
    IF ended IS NOT NULL OR cutoff<=clock_timestamp() THEN
      RAISE EXCEPTION 'زمان فروش این شیفت به پایان رسیده است؛ شیفت امروز را باز کنید';
    END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: resolve_posting_batch(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.resolve_posting_batch(p_invoice uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  inv sales.invoice%ROWTYPE;
  v_batch uuid; v_status text; v_shift_status text; v_date date;
BEGIN
  SELECT * INTO inv FROM sales.invoice WHERE id = p_invoice;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد'; END IF;

  IF inv.shift_id IS NOT NULL THEN
    SELECT status, platform.business_date(opened_at) INTO v_shift_status, v_date
      FROM sales.cash_shift WHERE id = inv.shift_id;
    IF v_shift_status IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION
        'شیفت صندوق باز نیست (%). فاکتور روی شیفت بسته نهایی نمی‌شود.', v_shift_status;
    END IF;

    SELECT id, status INTO v_batch, v_status FROM ledger.posting_batch
     WHERE kind = 'shift' AND shift_id = inv.shift_id;

    IF v_batch IS NULL THEN
      INSERT INTO ledger.posting_batch (branch_id, kind, shift_id, business_date)
      VALUES (inv.branch_id, 'shift', inv.shift_id, v_date)
      ON CONFLICT DO NOTHING
      RETURNING id, status INTO v_batch, v_status;

      IF v_batch IS NULL THEN            -- نشست دیگری همین لحظه ساختش
        SELECT id, status INTO v_batch, v_status FROM ledger.posting_batch
         WHERE kind = 'shift' AND shift_id = inv.shift_id;
      END IF;
    END IF;

  ELSE
    v_date := platform.business_date(inv.occurred_at);

    SELECT id, status INTO v_batch, v_status FROM ledger.posting_batch
     WHERE kind = 'channel_day' AND branch_id = inv.branch_id
       AND channel = inv.channel AND business_date = v_date;

    IF v_batch IS NULL THEN
      INSERT INTO ledger.posting_batch (branch_id, kind, channel, business_date)
      VALUES (inv.branch_id, 'channel_day', inv.channel, v_date)
      ON CONFLICT DO NOTHING
      RETURNING id, status INTO v_batch, v_status;

      IF v_batch IS NULL THEN
        SELECT id, status INTO v_batch, v_status FROM ledger.posting_batch
         WHERE kind = 'channel_day' AND branch_id = inv.branch_id
           AND channel = inv.channel AND business_date = v_date;
      END IF;
    END IF;
  END IF;

  -- Hold a shared lock until the invoice transaction commits. A closer's
  -- FOR UPDATE must wait, while concurrent finalizers remain compatible.
  SELECT status INTO v_status FROM ledger.posting_batch WHERE id = v_batch FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Posting batch disappeared'; END IF;

  IF v_status = 'posted' THEN
    RAISE EXCEPTION
      'دوره ثبت این فاکتور قبلاً بسته شده است. فاکتور با تاریخ دوره بسته نهایی نمی‌شود.';
  END IF;

  RETURN v_batch;
END $$;


--
-- Name: return_account_preview(uuid, jsonb, numeric); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.return_account_preview(p_invoice uuid, p_lines jsonb, p_refund numeric DEFAULT NULL::numeric) RETURNS TABLE(returned_value numeric, outstanding numeric, funds numeric, max_refund numeric, suggested_refund numeric, refund numeric, debt_applied numeric, customer_credit numeric, problem text)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public'
    AS $$
#variable_conflict use_column
DECLARE
  inv               sales.invoice%ROWTYPE;
  v_n               int;
  v_over            record;
  v_value           numeric;
  v_received        numeric;
  v_refunded_before numeric;
  v_returned_before numeric;
  v_funds           numeric;
  v_outstanding     numeric;
  v_max             numeric;
  v_suggest         numeric;
  v_refund          numeric;
  v_recv            numeric;
  v_credit          numeric;
  v_problem         text;
BEGIN
  SELECT * INTO inv FROM sales.invoice WHERE id = p_invoice;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد'; END IF;
  IF inv.status NOT IN ('finalized','paid','partially_returned') THEN
    RAISE EXCEPTION 'فاکتور % در وضعیت قابل مرجوعی نیست (%)', sales.invoice_display_number(inv.id), inv.status;
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'برگ مرجوعی بدون قلم ساخته نمی‌شود';
  END IF;
  SELECT count(*) - count(DISTINCT x->>'invoiceLineId') INTO v_n FROM jsonb_array_elements(p_lines) x;
  IF v_n > 0 THEN RAISE EXCEPTION 'یک سطر فاکتور دو بار در برگ مرجوعی آمده است'; END IF;
  SELECT count(*) INTO v_n FROM jsonb_array_elements(p_lines) x
   WHERE NOT EXISTS (SELECT 1 FROM sales.invoice_line il WHERE il.invoice_id = p_invoice AND il.id::text = x->>'invoiceLineId');
  IF v_n > 0 THEN RAISE EXCEPTION 'سطر مرجوعی به این فاکتور تعلق ندارد'; END IF;

  -- همان پیام و همان سنجش ثبت: تعداد مثبت و حداکثر باقی‌ماندهٔ سطر.
  SELECT count(*) INTO v_n FROM jsonb_array_elements(p_lines) x
    JOIN sales.invoice_line il ON il.id::text = x->>'invoiceLineId'
   WHERE (x->>'qty')::numeric(14,3) IS NULL OR (x->>'qty')::numeric(14,3) <= 0;
  IF v_n > 0 THEN RAISE EXCEPTION 'تعداد مرجوعی باید بزرگ‌تر از صفر باشد'; END IF;
  SELECT (x->>'qty')::numeric(14,3) AS wanted, il.qty - il.returned_qty AS remaining INTO v_over
    FROM jsonb_array_elements(p_lines) x JOIN sales.invoice_line il ON il.id::text = x->>'invoiceLineId'
   WHERE (x->>'qty')::numeric(14,3) > il.qty - il.returned_qty LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'تعداد مرجوعی بیش از باقی‌مانده سطر است: درخواست %، باقی‌مانده %', v_over.wanted, v_over.remaining;
  END IF;

  -- ارزش هر سطر: همان دو عبارت `UPDATE sales.sale_return_line` در ثبت (خالص و مالیات جدا گرد می‌شوند).
  SELECT coalesce(sum(
           round(il.net_amount * (il.returned_qty + q.qty) / il.qty) - coalesce((
             SELECT sum(x.net_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id = x.return_id
              WHERE x.invoice_line_id = il.id AND y.status = 'posted'), 0)
         + round(il.tax_amount * (il.returned_qty + q.qty) / il.qty) - coalesce((
             SELECT sum(x.tax_amount) FROM sales.sale_return_line x JOIN sales.sale_return y ON y.id = x.return_id
              WHERE x.invoice_line_id = il.id AND y.status = 'posted'), 0)), 0)
    INTO v_value
    FROM (SELECT (x->>'invoiceLineId')::uuid AS id, (x->>'qty')::numeric(14,3) AS qty FROM jsonb_array_elements(p_lines) x) q
    JOIN sales.invoice_line il ON il.id = q.id;

  -- پول واقعاً دریافت‌شده بابت این فاکتور. «نامشخص» پول نیست.
  SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END),0) INTO v_received
    FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
   WHERE p.invoice_id=inv.id AND m.kind<>'credit'
     AND p.status IN ('succeeded','settled','reconciled');
  v_received := v_received + sales.receipt_allocated(inv.id);

  SELECT coalesce(sum(refund_amount),0), coalesce(sum(net_amount + tax_amount + shipping_amount),0)
    INTO v_refunded_before, v_returned_before
    FROM sales.sale_return WHERE invoice_id = inv.id AND status = 'posted';

  v_funds := v_received + sales.exchange_funding(inv.id) - v_refunded_before;
  v_outstanding := inv.payable_amount - v_returned_before - v_received + v_refunded_before
    + sales.exchange_out(inv.id) - sales.exchange_in(inv.id);
  IF v_outstanding < 0 THEN v_outstanding := 0; END IF;

  v_max     := least(v_value, greatest(v_funds, 0));
  v_suggest := least(greatest(v_funds, 0), greatest(v_value - v_outstanding, 0));
  v_refund  := coalesce(p_refund, v_suggest);
  v_recv    := least(greatest(v_value - v_refund, 0), v_outstanding);
  v_credit  := (v_value - v_refund) - v_recv;

  v_problem := CASE
    WHEN v_refund < 0 THEN 'مبلغ بازپرداخت منفی نمی‌شود.'
    WHEN v_refund > v_value THEN 'بازپرداخت بیش از ارزش کالای مرجوعی است.'
    WHEN v_refund > v_funds THEN 'بازپرداخت بیش از مبلغ دریافت‌شده بابت این فاکتور است. پولی که گرفته نشده، پس داده نمی‌شود.'
    WHEN v_credit > 0 AND inv.customer_id IS NULL THEN 'فروش ناشناس اعتبار مشتری نمی‌پذیرد. برای مرجوعی این فاکتور، بازپرداخت باید کامل باشد.'
    ELSE NULL END;

  RETURN QUERY SELECT v_value, v_outstanding, v_funds, v_max, v_suggest, v_refund, v_recv, v_credit, v_problem;
END $$;


--
-- Name: FUNCTION return_account_preview(p_invoice uuid, p_lines jsonb, p_refund numeric); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.return_account_preview(p_invoice uuid, p_lines jsonb, p_refund numeric) IS 'پیش‌نمایش فقط‌خواندنی حساب مرجوعی ساده با همان عبارت‌های sales.post_return (۰۹۵): ارزش، بدهی، پشتوانه، سقف و پیشنهاد بازپرداخت، صرف بدهی و اعتبار مشتری. برابری در db/test/return-account-preview.sql.';


--
-- Name: return_account_preview(uuid, jsonb, numeric, boolean); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.return_account_preview(p_invoice uuid, p_lines jsonb, p_refund numeric, p_full boolean) RETURNS TABLE(returned_value numeric, outstanding numeric, funds numeric, max_refund numeric, suggested_refund numeric, refund numeric, debt_applied numeric, customer_credit numeric, problem text)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE base record; due numeric; paid numeric;
BEGIN
  SELECT * INTO STRICT base FROM sales.return_account_preview(p_invoice,p_lines,p_refund);
  IF NOT p_full THEN
    RETURN QUERY SELECT base.returned_value,base.outstanding,base.funds,base.max_refund,base.suggested_refund,
      base.refund,base.debt_applied,base.customer_credit,base.problem;
    RETURN;
  END IF;
  returned_value:=base.returned_value+sales.return_shipping_remaining(p_invoice);
  due:=base.outstanding;
  paid:=base.funds;
  outstanding:=due;
  funds:=paid;
  max_refund:=least(returned_value,greatest(paid,0));
  suggested_refund:=least(greatest(paid,0),greatest(returned_value-due,0));
  refund:=suggested_refund;
  debt_applied:=least(greatest(returned_value-refund,0),due);
  customer_credit:=returned_value-refund-debt_applied;
  problem:=NULL;
  RETURN NEXT;
END $$;


--
-- Name: return_payout_reference(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.return_payout_reference() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF NEW.ref_no IS NULL THEN
    SELECT r.refund_reference INTO NEW.ref_no FROM sales.sale_return r WHERE r.id=NEW.return_id;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: return_shipping_remaining(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.return_shipping_remaining(p_invoice uuid) RETURNS numeric
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT i.shipping_amount-coalesce((SELECT sum(r.shipping_amount) FROM sales.sale_return r
    WHERE r.invoice_id=i.id AND r.status='posted'),0) FROM sales.invoice i WHERE i.id=p_invoice
$$;


--
-- Name: sale_quantity_guard(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.sale_quantity_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.qty IS NOT DISTINCT FROM OLD.qty
     AND NEW.invoice_id IS NOT DISTINCT FROM OLD.invoice_id THEN RETURN NEW; END IF;
  PERFORM sales.assert_sale_quantity(NEW.qty);
  RETURN NEW;
END $$;


--
-- Name: set_customer_measures(uuid, jsonb, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.set_customer_measures(p_customer uuid, p_values jsonb, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  k text; v numeric; lo numeric; hi numeric; lbl text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sales.customer WHERE id = p_customer) THEN
    RAISE EXCEPTION 'مشتری یافت نشد.';
  END IF;

  FOR k, v IN SELECT key, (value #>> '{}')::numeric FROM jsonb_each(p_values)
  LOOP
    SELECT min_value, max_value, label INTO lo, hi, lbl
      FROM sales.measure_key WHERE key = k AND is_active;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'اندازه «%» تعریف نشده است.', k;
    END IF;
    IF v < lo OR v > hi THEN
      RAISE EXCEPTION 'مقدار % برای «%» خارج از بازه مجاز (% تا %) است.',
        v, lbl, lo, hi;
    END IF;
  END LOOP;

  DELETE FROM sales.customer_measure WHERE customer_id = p_customer;
  INSERT INTO sales.customer_measure (customer_id, key, value_cm)
  SELECT p_customer, key, (value #>> '{}')::numeric FROM jsonb_each(p_values);

  PERFORM platform.audit('customer.set_measures', 'customer',
                         p_customer::text, p_values, p_user);
END $$;


--
-- Name: FUNCTION set_customer_measures(p_customer uuid, p_values jsonb, p_user uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.set_customer_measures(p_customer uuid, p_values jsonb, p_user uuid) IS 'جایگزینی کامل اندازه‌های یک مشتری. بازه از sales.measure_key می‌آید، نه از CHECK.';


--
-- Name: set_invoice_gift(uuid, text, text, text, text, boolean, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.set_invoice_gift(p_invoice uuid, p_wrap text DEFAULT NULL::text, p_color text DEFAULT NULL::text, p_flower text DEFAULT NULL::text, p_note text DEFAULT NULL::text, p_hide boolean DEFAULT true, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE v_status text;
BEGIN
  SELECT status INTO v_status FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد.'; END IF;
  IF v_status NOT IN ('draft','confirmed','partially_paid') THEN
    RAISE EXCEPTION 'فاکتور نهایی شده است و بسته‌بندی‌اش عوض نمی‌شود.';
  END IF;

  INSERT INTO sales.invoice_gift
    (invoice_id, wrap_code, color_code, flower_code, note, hide_prices)
  VALUES (p_invoice, p_wrap, p_color, p_flower, p_note, coalesce(p_hide, true))
  ON CONFLICT (invoice_id) DO UPDATE
     SET wrap_code   = EXCLUDED.wrap_code,
         color_code  = EXCLUDED.color_code,
         flower_code = EXCLUDED.flower_code,
         note        = EXCLUDED.note,
         hide_prices = EXCLUDED.hide_prices;

  PERFORM platform.audit('invoice.set_gift', 'invoice', p_invoice::text,
    jsonb_build_object('wrap', p_wrap, 'color', p_color, 'flower', p_flower,
                       'hide_prices', coalesce(p_hide, true)),
    p_user);
END $$;


--
-- Name: set_invoice_recipient(uuid, uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.set_invoice_recipient(p_invoice uuid, p_recipient uuid, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE v_status text; v_customer uuid;
BEGIN
  SELECT status, customer_id INTO v_status, v_customer
    FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'فاکتور یافت نشد.'; END IF;
  IF v_status NOT IN ('draft','confirmed','partially_paid') THEN
    RAISE EXCEPTION 'فاکتور نهایی شده است و گیرنده‌اش عوض نمی‌شود.';
  END IF;

  IF p_recipient IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM sales.customer WHERE id = p_recipient) THEN
      RAISE EXCEPTION 'گیرنده یافت نشد.';
    END IF;
    IF p_recipient = v_customer THEN
      RAISE EXCEPTION 'گیرنده نمی‌تواند خودِ خریدار باشد.';
    END IF;
  END IF;

  UPDATE sales.invoice SET recipient_id = p_recipient WHERE id = p_invoice;
  PERFORM platform.audit('invoice.set_recipient', 'invoice', p_invoice::text,
    jsonb_build_object('recipient_id', p_recipient), p_user);
END $$;


--
-- Name: set_line_discount(uuid, uuid, platform.money, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.set_line_discount(p_invoice uuid, p_line uuid, p_discount platform.money, p_reason text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_status text;
  l        sales.invoice_line%ROWTYPE;
  v_gross  platform.money;
BEGIN
  IF p_discount IS NULL OR p_discount < 0 THEN
    RAISE EXCEPTION 'تخفیف نمی‌تواند منفی باشد';
  END IF;

  -- قفل فاکتور پیش از خواندن سطر — همان ترتیب `set_line_qty`.
  SELECT status INTO v_status FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'فاکتور یافت نشد';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'فاکتور در وضعیت «%» است و سبد آن دیگر تغییر نمی‌کند', v_status;
  END IF;

  SELECT * INTO l FROM sales.invoice_line
    WHERE id = p_line AND invoice_id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'این قلم در فاکتور نیست';
  END IF;

  -- تخفیف از مبلغ خودِ قلم بیشتر نمی‌شود. ناخالص با همان `round()`
  -- ساخته می‌شود که `set_line_qty` و `refresh_invoice_totals` دارند —
  -- وگرنه سقف با عددی سنجیده می‌شد که روی فاکتور ننشسته.
  v_gross := round(l.qty * l.unit_price);
  IF p_discount > v_gross THEN
    RAISE EXCEPTION 'تخفیف (%) از مبلغ خودِ قلم (%) بیشتر است', p_discount, v_gross;
  END IF;

  -- `unit_price` و `list_price` **دست نمی‌خورند**. کل دلیل وجود این
  -- تابع همین است.
  UPDATE sales.invoice_line
     SET discount_amount = p_discount,
         net_amount      = v_gross - p_discount,
         -- مهاجرت ۱۱۸: مالیات از خالصِ **تازه**، با همان تعریف مسیر درج.
         tax_amount      = sales.line_tax(l.variation_id, v_gross - p_discount),
         discount_reason = coalesce(nullif(btrim(p_reason), ''), discount_reason)
   WHERE id = p_line;

  PERFORM sales.refresh_invoice_totals(p_invoice);
END $$;


--
-- Name: FUNCTION set_line_discount(p_invoice uuid, p_line uuid, p_discount platform.money, p_reason text); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.set_line_discount(p_invoice uuid, p_line uuid, p_discount platform.money, p_reason text) IS 'تخفیف یک سطر سبد را زیر قفل فاکتور می‌گذارد. Snapshot قیمت دست‌نخورده می‌ماند؛ سقف و مجوز کار لایه API است.';


--
-- Name: set_line_price(uuid, uuid, platform.money, text); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.set_line_price(p_invoice uuid, p_line uuid, p_price platform.money, p_reason text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_status  text;
  l         sales.invoice_line%ROWTYPE;
  v_list    platform.money;
  v_gross   platform.money;
  v_reason  text;
BEGIN
  IF p_price IS NULL OR p_price <= 0 THEN
    RAISE EXCEPTION 'قیمت باید بزرگ‌تر از صفر باشد';
  END IF;

  -- قفل فاکتور پیش از خواندن سطر — همان ترتیب `set_line_qty` و
  -- `set_line_discount`. ترتیب متفاوت میان این سه یعنی Deadlock.
  SELECT status INTO v_status FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'فاکتور یافت نشد';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'فاکتور در وضعیت «%» است و سبد آن دیگر تغییر نمی‌کند', v_status;
  END IF;

  SELECT * INTO l FROM sales.invoice_line
    WHERE id = p_line AND invoice_id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'این قلم در فاکتور نیست';
  END IF;

  -- قیمت فهرست واقعی: اگر سطر قبلاً دستکاری شده، همان Snapshot اول.
  v_list := coalesce(l.list_price, l.unit_price);

  -- ناخالص با همان `round()` که `set_line_qty` و
  -- `refresh_invoice_totals` دارند. تقسیم و ضرب در لایه دیگر، جمع
  -- فاکتور را از جمع سطرها جدا می‌کند.
  v_gross := round(l.qty * p_price);
  IF l.discount_amount > v_gross THEN
    RAISE EXCEPTION
      'تخفیف ثبت‌شده (%) از مبلغ قلم با قیمت تازه (%) بیشتر می‌شود؛ اول تخفیف را کم کنید',
      l.discount_amount, v_gross;
  END IF;

  IF p_price = v_list THEN
    -- برگشت به فهرست: سطر دوباره دست‌نخورده است.
    UPDATE sales.invoice_line
       SET unit_price            = p_price,
           list_price            = NULL,
           price_override_reason = NULL,
           net_amount            = v_gross - l.discount_amount,
           -- مهاجرت ۱۱۸: مالیات از خالصِ **تازه**، با همان تعریف مسیر درج.
           tax_amount            = sales.line_tax(l.variation_id, v_gross - l.discount_amount)
     WHERE id = p_line;
    v_reason := NULL;
  ELSE
    -- دلیل تازه جای دلیل قبلی را می‌گیرد؛ دلیل خالی آن را پاک نمی‌کند.
    v_reason := coalesce(nullif(btrim(p_reason), ''), l.price_override_reason);
    UPDATE sales.invoice_line
       SET unit_price            = p_price,
           list_price            = v_list,
           price_override_reason = v_reason,
           net_amount            = v_gross - l.discount_amount,
           -- مهاجرت ۱۱۸: مالیات از خالصِ **تازه**، با همان تعریف مسیر درج.
           tax_amount            = sales.line_tax(l.variation_id, v_gross - l.discount_amount)
     WHERE id = p_line;
  END IF;

  -- ردّ حسابرسی داخل خودِ تابع، نه در لایه فراخوان: مسیر تازه‌ای که
  -- روزی این تابع را صدا بزند نباید بتواند فراموشش کند. کاربر عامل
  -- از `platform.set_actor()` می‌آید و نبودش عمداً خطا می‌دهد.
  -- ⚠️ مبالغ **رشته** ذخیره می‌شوند، نه عدد JSON. قاعده «پول در JSON
  --    رشته است» به مرز API محدود نیست: عدد JSON بالای ۹ کوادریلیون
  --    دقت را از دست می‌دهد و هر خواننده‌ای که این ردّ را با
  --    JSON.parse بخواند همان‌جا خرابش می‌کند. مسیر `addLine` هم از
  --    روز اول رشته می‌نوشت؛ دو شکل در یک ستون یعنی گزارش حسابرسی
  --    باید هر دو را بفهمد.
  PERFORM platform.audit(
    'sale.price_override', 'invoice_line', p_line::text,
    jsonb_build_object(
      'unitPrice', p_price::text, 'listPrice', v_list::text, 'qty', l.qty::text,
      'variationId', l.variation_id, 'invoiceId', p_invoice),
    NULL, v_reason,
    jsonb_build_object(
      'unitPrice', l.unit_price::text,
      'listPrice', CASE WHEN l.list_price IS NULL THEN NULL ELSE l.list_price::text END));

  PERFORM sales.refresh_invoice_totals(p_invoice);
END $$;


--
-- Name: FUNCTION set_line_price(p_invoice uuid, p_line uuid, p_price platform.money, p_reason text); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.set_line_price(p_invoice uuid, p_line uuid, p_price platform.money, p_reason text) IS 'قیمت یک سطر سبد را زیر قفل فاکتور عوض می‌کند. قیمت فهرست یک بار Snapshot می‌شود؛ برگشت به فهرست اثر را پاک می‌کند. مجوز و سقف کاهش کار لایه API است.';


--
-- Name: set_line_qty(uuid, uuid, platform.qty); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.set_line_qty(p_invoice uuid, p_line uuid, p_qty platform.qty) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_status text;
  l        sales.invoice_line%ROWTYPE;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'تعداد باید بزرگ‌تر از صفر باشد';
  END IF;

  -- قفل فاکتور **پیش از** خواندن سطر: بدون این، دو درخواست هم‌زمان
  -- هر دو تعداد قدیمی را می‌خوانند.
  SELECT status INTO v_status FROM sales.invoice WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'فاکتور یافت نشد';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'فاکتور در وضعیت «%» است و سبد آن دیگر تغییر نمی‌کند', v_status;
  END IF;

  -- تعلق سطر به همین فاکتور، در همان کوئری. جدا سنجیدنش یعنی یک
  -- مسیر دیگر می‌تواند فراموشش کند.
  SELECT * INTO l FROM sales.invoice_line
    WHERE id = p_line AND invoice_id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'این قلم در فاکتور نیست';
  END IF;

  IF l.discount_amount > 0 OR l.list_price IS NOT NULL THEN
    RAISE EXCEPTION 'تعداد سطری که تخفیف خورده یا قیمتش دستی تغییر کرده از این مسیر عوض نمی‌شود؛ سطر را حذف و دوباره ثبت کنید.';
  END IF;

  -- مالیات سطر یک **مبلغ ثبت‌شده** برای تعدادِ آن لحظه است، نه یک نرخ
  -- که بشود دوباره از آن حساب کرد. امروز هر مسیر درج `tax_amount` را
  -- صفر می‌نویسد (مالیات هنوز روشن نشده) و این شرط هرگز اجرا نمی‌شود؛
  -- روزی که روشن شود، تغییر تعداد بدون بازمحاسبه مالیات یک عدد غلط
  -- روی فاکتور می‌گذاشت. رد کردن، امن‌تر از حدس‌زدن نرخ است — همان
  -- تصمیمی که بالا برای تخفیف گرفته شد.
  IF l.tax_amount <> 0 THEN
    RAISE EXCEPTION 'تعداد سطری که مالیات ثبت‌شده دارد از این مسیر عوض نمی‌شود؛ سطر را حذف و دوباره ثبت کنید.';
  END IF;

  UPDATE sales.invoice_line
     SET qty        = p_qty,
         net_amount = round(p_qty * unit_price) - discount_amount
   WHERE id = p_line;

  PERFORM sales.refresh_invoice_totals(p_invoice);
END $$;


--
-- Name: FUNCTION set_line_qty(p_invoice uuid, p_line uuid, p_qty platform.qty); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.set_line_qty(p_invoice uuid, p_line uuid, p_qty platform.qty) IS 'تعداد یک سطر سبد را زیر قفل فاکتور عوض می‌کند. Snapshot قیمت دست‌نخورده می‌ماند و مبلغ در SQL حساب می‌شود.';


--
-- Name: set_return_warehouse(uuid, uuid, uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.set_return_warehouse(p_return uuid, p_warehouse uuid, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE v_branch uuid; v_status text; v_wh_branch uuid; v_kind text;
BEGIN
  SELECT branch_id, status INTO v_branch, v_status
    FROM sales.sale_return WHERE id = p_return FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'برگ مرجوعی یافت نشد.';
  END IF;

  -- برگه ثبت‌شده تغییرناپذیر است. جابه‌جایی پس از ثبت یعنی موجودی در
  -- انباری بنشیند که حرکتش جای دیگری ثبت شده — و حرکت انبار
  -- تغییرناپذیر است، پس اصلاحش فقط با حرکت معکوس ممکن بود.
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'برگ مرجوعی ثبت‌شده است و مقصدش عوض نمی‌شود. برای جابه‌جایی از انتقال بین انبارها استفاده کنید.';
  END IF;

  SELECT branch_id, kind INTO v_wh_branch, v_kind
    FROM inventory.warehouse WHERE id = p_warehouse AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'انبار مقصد یافت نشد یا غیرفعال است.';
  END IF;

  -- دامنه شعبه: بدون این، برگه‌ی شعبه A می‌توانست کالا را به انبار
  -- شعبه B ببرد — همان کلاسی که `transfer-routes.ts` سه سنجش برایش
  -- دارد.
  IF v_wh_branch <> v_branch THEN
    RAISE EXCEPTION 'انبار مقصد متعلق به شعبه دیگری است.';
  END IF;

  -- انبار «در راه» مقصد یک مرجوعی نیست: کالایی که مشتری پس داده،
  -- در راه جایی نیست.
  IF v_kind = 'transit' THEN
    RAISE EXCEPTION 'انبار در راه نمی‌تواند مقصد مرجوعی باشد.';
  END IF;

  UPDATE sales.sale_return SET warehouse_id = p_warehouse WHERE id = p_return;

  PERFORM platform.audit('return.set_warehouse', 'sale_return', p_return::text,
                         jsonb_build_object('warehouse_id', p_warehouse), p_user);
END $$;


--
-- Name: FUNCTION set_return_warehouse(p_return uuid, p_warehouse uuid, p_user uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.set_return_warehouse(p_return uuid, p_warehouse uuid, p_user uuid) IS 'مقصد کالای سالمِ برگشتی — قفسه یا آوتلت. فقط روی پیش‌نویس، و فقط در همان شعبه. معیوب همچنان خودکار به انبار معیوب می‌رود.';


--
-- Name: shift_cash_flows(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.shift_cash_flows(p_shift uuid) RETURNS TABLE(cash_in platform.money, cash_out platform.money, tx_in platform.money, tx_out platform.money)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT coalesce(p.cash_in, 0)::platform.money, coalesce(p.cash_out, 0)::platform.money,
         coalesce(t.tx_in, 0)::platform.money,   coalesce(t.tx_out, 0)::platform.money
    FROM (SELECT sum(x.amount) FILTER (WHERE x.direction = 'in')  AS cash_in,
                 sum(x.amount) FILTER (WHERE x.direction = 'out') AS cash_out
            FROM treasury.payment x
            JOIN treasury.payment_method m ON m.code = x.method_code
           WHERE x.shift_id = p_shift AND m.kind = 'cash'
             AND x.status IN ('succeeded', 'settled', 'reconciled')) p,
         (SELECT sum(x.amount) FILTER (WHERE ta.kind = 'cash_box') AS tx_in,
                 sum(x.amount) FILTER (WHERE fa.kind = 'cash_box') AS tx_out
            FROM treasury.transaction x
            LEFT JOIN treasury.account ta ON ta.id = x.to_account_id
            LEFT JOIN treasury.account fa ON fa.id = x.from_account_id
           WHERE x.shift_id = p_shift AND x.status = 'posted') t;
$$;


--
-- Name: FUNCTION shift_cash_flows(p_shift uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.shift_cash_flows(p_shift uuid) IS 'چهار جمع پول کشوی یک شیفت با همان تعریف sales.close_shift: نقد ورودی/خروجی پرداخت (kind=cash، succeeded/settled/reconciled) و ورود/خروج غیرفروشی (posted، cash_box).';


--
-- Name: shift_expected_cash(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.shift_expected_cash(p_shift uuid) RETURNS platform.money
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT s.opening_cash + f.cash_in + f.tx_in - f.cash_out - f.tx_out
    FROM sales.cash_shift s
    CROSS JOIN LATERAL sales.shift_cash_flows(s.id) f
   WHERE s.id = p_shift;
$$;


--
-- Name: FUNCTION shift_expected_cash(p_shift uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.shift_expected_cash(p_shift uuid) IS 'انتظار نقد کشو با همان فرمول sales.close_shift (۰۳۹). برای شیفت بسته باید برابر expected_cash ثبت‌شده باشد (db/test/shift-expected-cash.sql).';


--
-- Name: shift_opening_expected(uuid); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.shift_opening_expected(p_branch uuid) RETURNS platform.money
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE
           WHEN EXISTS (SELECT 1 FROM sales.cash_shift
                         WHERE branch_id = p_branch AND status = 'open') THEN NULL
           ELSE (SELECT CASE WHEN EXISTS (
                                SELECT 1 FROM sales.cash_shift o
                                 WHERE o.branch_id = p_branch AND o.id <> l.id
                                   AND o.opened_at < l.closed_at
                                   AND coalesce(o.closed_at, 'infinity') > l.opened_at)
                             THEN NULL ELSE l.counted_cash END
                   FROM (SELECT id, opened_at, closed_at, counted_cash FROM sales.cash_shift
                          WHERE branch_id = p_branch AND status = 'closed'
                          ORDER BY closed_at DESC, id DESC
                          LIMIT 1) l)
         END
$$;


--
-- Name: FUNCTION shift_opening_expected(p_branch uuid); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.shift_opening_expected(p_branch uuid) IS 'نقدی که شیفت تازهٔ شعبه باید با آن شروع شود؛ NULL یعنی سنجش ندارد (اولین شیفت، کشوی باز دیگر، یا آخرین شیفت بسته هم‌زمان با کشوی دیگر)';


--
-- Name: snapshot_receipt_customer(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.snapshot_receipt_customer() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  SELECT sales.customer_print_name(c.full_name,c.salutation) INTO NEW.receipt_customer_name
    FROM sales.customer c WHERE c.id=NEW.customer_id;
  NEW.receipt_customer_name := coalesce(NEW.receipt_customer_name,'');
  RETURN NEW;
END $$;


--
-- Name: spendable_credit(uuid, uuid, uuid[]); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.spendable_credit(p_customer uuid, p_exclude uuid DEFAULT NULL::uuid, p_branches uuid[] DEFAULT NULL::uuid[]) RETURNS numeric
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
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


--
-- Name: stamp_receipt_token(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.stamp_receipt_token() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.public_token IS NOT NULL AND NEW.public_token IS DISTINCT FROM OLD.public_token THEN
    NEW.public_token_issued_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;


--
-- Name: sync_checkout_hold(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.sync_checkout_hold() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  item record;
  wh uuid;
  delta numeric;
BEGIN
  IF TG_RELID <> 'sales.checkout_hold'::regclass THEN RAISE EXCEPTION 'invalid trigger'; END IF;
  SELECT warehouse_id INTO STRICT wh FROM sales.invoice WHERE id=NEW.invoice_id FOR UPDATE;
  FOR item IN
    WITH desired AS (
      SELECT variation_id, sum(qty) qty FROM sales.invoice_line
       WHERE invoice_id=NEW.invoice_id AND NEW.state='active' GROUP BY variation_id
    ), held AS (
      SELECT id, variation_id, qty, warehouse_id FROM inventory.stock_reservation
       WHERE source='pos_checkout' AND source_ref=NEW.invoice_id::text AND released_at IS NULL
    )
    SELECT variation_id, held.id, held.warehouse_id, coalesce(desired.qty,0) wanted, coalesce(held.qty,0) owned
      FROM desired FULL JOIN held USING(variation_id) ORDER BY variation_id
  LOOP
    IF item.id IS NOT NULL AND item.warehouse_id <> wh THEN RAISE EXCEPTION 'انبار رزرو تغییر کرده است'; END IF;
    delta := item.wanted - item.owned;
    IF delta <> 0 THEN
      IF delta < 0 AND NEW.state <> 'consumed' AND EXISTS (
        SELECT FROM treasury.payment p WHERE p.invoice_id=NEW.invoice_id AND p.status NOT IN ('failed','reversed')
          AND (NEW.state <> 'released' OR NOT EXISTS (
            SELECT FROM sales.invoice i JOIN treasury.payment other ON other.invoice_id=i.id
             WHERE i.id=p.invoice_id AND i.status='cancelled' AND other.amount=p.amount
               AND p.status IN ('succeeded','settled','reconciled') AND other.status IN ('succeeded','settled','reconciled')
               AND ((p.direction='in' AND other.direction='out' AND other.draft_refund_of=p.id)
                 OR (p.direction='out' AND other.direction='in' AND p.draft_refund_of=other.id))
          ))
      ) THEN RAISE EXCEPTION 'ابتدا پرداخت فاکتور را تعیین تکلیف کنید.'; END IF;
      -- Rechecked against the current row after waiting for any concurrent buyer.
      UPDATE inventory.stock_balance SET reserved=reserved+delta, updated_at=now()
       WHERE variation_id=item.variation_id AND warehouse_id=wh
         AND reserved+delta>=0 AND (delta<0 OR on_hand-reserved>=delta);
      IF NOT FOUND THEN RAISE EXCEPTION 'موجودی قابل فروش کافی نیست. پیش از دریافت وجه سبد را بررسی کنید.'; END IF;
      IF item.id IS NOT NULL THEN
        UPDATE inventory.stock_reservation SET released_at=now() WHERE id=item.id;
      END IF;
      IF item.wanted>0 THEN
        INSERT INTO inventory.stock_reservation(id,variation_id,warehouse_id,qty,source,source_ref,expires_at)
          VALUES(gen_random_uuid(),item.variation_id,wh,item.wanted,'pos_checkout',NEW.invoice_id::text,coalesce(NEW.expires_at,'infinity'));
      END IF;
      -- Consumption and the final movement commit together. Never publish a temporary release.
      IF NEW.state <> 'consumed' THEN
        PERFORM inventory.push_web_stock(item.variation_id,wh);
      END IF;
      PERFORM pg_notify('lmc_pos_stock','');
    ELSIF item.id IS NOT NULL THEN
      UPDATE inventory.stock_reservation SET expires_at=coalesce(NEW.expires_at,'infinity')
        WHERE id=item.id AND expires_at IS DISTINCT FROM coalesce(NEW.expires_at,'infinity');
    END IF;
  END LOOP;
  RETURN NEW;
END $$;


--
-- Name: touch_draft_activity(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.touch_draft_activity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_invoice uuid;
BEGIN
  IF TG_OP='DELETE' THEN v_invoice:=OLD.invoice_id; ELSE v_invoice:=NEW.invoice_id; END IF;
  UPDATE sales.invoice SET last_activity_at=clock_timestamp() WHERE id=v_invoice AND status='draft';
  RETURN NULL;
END $$;


--
-- Name: unposted_receivable(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.unposted_receivable() RETURNS TABLE(branch_id uuid, customer_id uuid, amount platform.money, invoice_count bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  WITH per_invoice AS (
    SELECT i.branch_id, i.customer_id,
           i.payable_amount - coalesce((
             SELECT sum(CASE WHEN p.direction = 'in' THEN p.amount ELSE -p.amount END)
               FROM treasury.payment p
               JOIN treasury.payment_method m ON m.code = p.method_code
              WHERE p.invoice_id = i.id
                AND m.kind <> 'credit'
                AND p.status IN ('succeeded', 'settled', 'reconciled', 'pending', 'unknown')
           ), 0) - sales.exchange_in(i.id) AS due
      FROM sales.invoice i
      LEFT JOIN ledger.posting_batch b ON b.id = i.posting_batch_id
     WHERE i.status IN ('finalized', 'paid', 'partially_returned', 'returned')
       AND i.customer_id IS NOT NULL
       AND (b.id IS NULL OR b.status <> 'posted')
  )
  SELECT branch_id, customer_id, sum(due)::platform.money, count(*)
    FROM per_invoice
   GROUP BY branch_id, customer_id
  HAVING sum(due) <> 0;
$$;


--
-- Name: FUNCTION unposted_receivable(); Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON FUNCTION sales.unposted_receivable() IS 'پیش‌نمایش سطر طلب (receivable) سند فروش دوره‌های ثبت‌نشده به‌ازای (شعبه، مشتری) — همان per_invoice.due تابع sales.post_batch. موقت؛ با طلب ثبت‌شده جمع نمی‌شود.';


--
-- Name: verify_channel_posting(); Type: FUNCTION; Schema: sales; Owner: -
--

CREATE FUNCTION sales.verify_channel_posting() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.sale_entry_id IS NOT NULL OR OLD.cogs_entry_id IS NOT NULL OR EXISTS (
    SELECT FROM ledger.journal_entry e
    WHERE e.ref_type='posting_batch' AND e.ref_id=NEW.id AND e.kind IN ('sale_shift','shift_cogs')
      AND (e.id IS DISTINCT FROM CASE e.kind WHEN 'sale_shift' THEN NEW.sale_entry_id ELSE NEW.cogs_entry_id END
        OR e.entry_date<>NEW.business_date OR e.branch_id<>NEW.branch_id OR e.status NOT IN ('confirmed','final'))
  ) OR EXISTS (
    SELECT FROM sales.invoice i WHERE i.posting_batch_id=NEW.id
      AND i.status IN ('finalized','paid','partially_returned','returned') AND (
        i.branch_id<>NEW.branch_id OR i.channel<>NEW.channel OR platform.business_date(i.occurred_at)<>NEW.business_date
        OR (i.gross_amount>0 AND NEW.sale_entry_id IS NULL) OR (i.cogs_amount>0 AND NEW.cogs_entry_id IS NULL)
        OR EXISTS (SELECT FROM ledger.journal_entry e WHERE e.ref_id=i.id AND e.kind IN ('sale_shift','shift_cogs'))
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE='LM401', MESSAGE='تاریخ یا سند قبلی فروش نیاز به تطبیق دارد.';
  END IF;
  NEW.close_error_code := NULL;
  NEW.close_attempted_at := NULL;
  RETURN NEW;
END $$;


--
-- Name: allocate_receipt(uuid, uuid, uuid, numeric, jsonb, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.allocate_receipt(p_receipt uuid, p_branch uuid, p_customer uuid, p_expected numeric, p_items jsonb, p_actor uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  item record;
  part record;
  left_to_apply numeric;
  matched numeric;
BEGIN
  PERFORM FROM treasury.transaction WHERE id=p_receipt AND branch_id=p_branch AND party_id=p_customer FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM treasury.customer_receipt_source WHERE id=p_receipt AND available=p_expected)
    THEN RAISE EXCEPTION 'ماندهٔ رسید تغییر کرده یا رسید در دسترس نیست. اطلاعات را تازه کنید.'; END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100
    THEN RAISE EXCEPTION 'فاکتور را انتخاب کنید.'; END IF;
  IF (SELECT count(DISTINCT x."invoiceId") FROM jsonb_to_recordset(p_items) x("invoiceId" uuid))<>jsonb_array_length(p_items)
    THEN RAISE EXCEPTION 'فاکتور تکراری یا نامعتبر است.'; END IF;

  -- Lock roots in a stable order before inspecting the current exchange membership.
  PERFORM i.id FROM sales.invoice i JOIN jsonb_to_recordset(p_items) x("invoiceId" uuid) ON i.id=x."invoiceId"
    WHERE i.branch_id=p_branch AND i.customer_id=p_customer ORDER BY i.id FOR UPDATE OF i;
  FOR item IN SELECT * FROM jsonb_to_recordset(p_items) x("invoiceId" uuid,amount numeric,"expectedDue" numeric) ORDER BY x."invoiceId" LOOP
    left_to_apply:=item.amount;
    IF item.amount IS NULL OR item.amount<=0 OR item.amount<>trunc(item.amount)
       OR NOT EXISTS (SELECT FROM sales.credit_balance WHERE id=item."invoiceId" AND root_id=id
           AND branch_id=p_branch AND customer_id=p_customer)
      THEN RAISE EXCEPTION 'مبلغ یا فاکتور معتبر نیست.'; END IF;
    PERFORM i.id FROM sales.invoice i JOIN sales.credit_balance b ON i.id=b.id
     WHERE b.root_id=item."invoiceId" ORDER BY i.id FOR UPDATE OF i;
    IF item."expectedDue" IS DISTINCT FROM (SELECT sum(due) FROM sales.credit_balance
        WHERE root_id=item."invoiceId" AND branch_id=p_branch AND customer_id=p_customer) THEN
      RAISE EXCEPTION 'ماندهٔ فاکتور تغییر کرده است. پیش از دریافت دوباره مانده را بررسی کنید.';
    END IF;
    FOR part IN SELECT id,due FROM sales.credit_balance WHERE root_id=item."invoiceId" AND due>0
         AND branch_id=p_branch AND customer_id=p_customer ORDER BY (id=root_id) DESC,id LOOP
      matched:=least(left_to_apply,part.due);
      INSERT INTO treasury.receipt_allocation(receipt_id,invoice_id,amount,actor_id)
        VALUES(p_receipt,part.id,matched,p_actor);
      left_to_apply:=left_to_apply-matched;
      EXIT WHEN left_to_apply=0;
    END LOOP;
    IF left_to_apply<>0 THEN RAISE EXCEPTION 'مبلغ از ماندهٔ فاکتور بیشتر است. مانده را دوباره بررسی کنید.'; END IF;
  END LOOP;
END $$;


--
-- Name: assert_cheque_status_from_events(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.assert_cheque_status_from_events() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_last text; v_status text; v_no text;
BEGIN
  SELECT status, cheque_no INTO v_status, v_no FROM treasury.cheque WHERE id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;      -- حذف شده، چیزی برای بررسی نیست

  SELECT to_status INTO v_last FROM treasury.cheque_event
   WHERE cheque_id = NEW.id ORDER BY seq DESC LIMIT 1;

  IF v_last IS NULL THEN
    IF v_status <> 'draft' THEN
      RAISE EXCEPTION
        'چک % وضعیت «%» دارد ولی هیچ رویدادی ندارد. وضعیت فقط با treasury.post_cheque_event حرکت می‌کند.',
        v_no, v_status;
    END IF;
  ELSIF v_status <> v_last THEN
    RAISE EXCEPTION
      'وضعیت چک % («%») با آخرین رویدادش («%») نمی‌خواند. UPDATE مستقیم روی status مجاز نیست.',
      v_no, v_status, v_last;
  END IF;
  RETURN NULL;
END $$;


--
-- Name: assert_postable_ledger_account(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.assert_postable_ledger_account() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_postable boolean;
BEGIN
  SELECT is_postable INTO v_postable FROM ledger.account WHERE code = NEW.ledger_account_code;
  IF NOT coalesce(v_postable, false) THEN
    RAISE EXCEPTION
      'حساب دفتر «%» برای حساب خزانه % قابل ثبت نیست', NEW.ledger_account_code, NEW.code;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: assert_transaction_account_branch(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.assert_transaction_account_branch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_account_id uuid;
  v_account_branch uuid;
BEGIN
  FOREACH v_account_id IN ARRAY ARRAY[NEW.from_account_id, NEW.to_account_id]
  LOOP
    CONTINUE WHEN v_account_id IS NULL;

    SELECT branch_id INTO v_account_branch
      FROM treasury.account
     WHERE id = v_account_id
     FOR SHARE;

    IF v_account_branch IS NOT NULL AND v_account_branch <> NEW.branch_id THEN
      RAISE EXCEPTION
        'حساب خزانه % متعلق به شعبه تراکنش % نیست',
        v_account_id, NEW.branch_id
        USING ERRCODE = '23514', CONSTRAINT = 'transaction_account_branch';
    END IF;
  END LOOP;

  RETURN NEW;
END $$;


--
-- Name: auto_settle_due(uuid, date); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.auto_settle_due(p_user uuid, p_today date DEFAULT platform.business_date()) RETURNS TABLE(account_code text, period_from date, period_to date, settlement_id uuid, gross platform.money, fee platform.money, net platform.money, skipped text)
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF coalesce((SELECT value::boolean FROM platform.setting WHERE key='treasury.auto_settlement'),false) THEN
    RETURN QUERY SELECT * FROM treasury.prepare_deposits(p_user,p_today,NULL);
  END IF;
END $$;


--
-- Name: FUNCTION auto_settle_due(p_user uuid, p_today date); Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON FUNCTION treasury.auto_settle_due(p_user uuid, p_today date) IS 'محاسبهٔ سررسیدها بدون افزایش بانک تا تأیید واریز';


--
-- Name: check_deposit_reference(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.check_deposit_reference() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM FROM treasury.account WHERE id=NEW.bank_id FOR UPDATE;
  NEW.bank_ref := treasury.deposit_reference(NEW.bank_ref);
  IF EXISTS (SELECT FROM treasury.transaction t WHERE t.to_account_id=NEW.bank_id
      AND t.status='posted' AND t.purpose IN ('transfer','customer_receipt')
      AND treasury.deposit_reference(t.ref_no)=NEW.bank_ref) THEN
    RAISE EXCEPTION 'این شماره پیگیری در خزانه ثبت شده است. گردش بانک را بررسی کنید.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: check_marketplace_statement(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.check_marketplace_statement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE source_branch uuid;
BEGIN
  SELECT branch_id INTO source_branch FROM treasury.account WHERE id=NEW.source_account_id AND marketplace_method='shopino';
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF source_branch<>NEW.branch_id OR NEW.bank_reported_amount IS NULL OR NEW.bank_reported_amount<0
     OR EXISTS (SELECT FROM treasury.account WHERE id=NEW.bank_account_id AND branch_id<>NEW.branch_id) THEN
    RAISE EXCEPTION 'برای تسویهٔ شاپینو مبلغ واریز واقعی و شعبهٔ همان حساب لازم است';
  END IF;
  -- post_settlement calculates a fee from the difference for bank terminals.
  -- For a marketplace, an unpaid balance must never silently become a fee.
  IF TG_OP='UPDATE' AND OLD.status='draft' AND OLD.fee_amount<>NEW.fee_amount THEN
    RAISE EXCEPTION 'واریز شاپینو و کارمزد صورت‌حساب با جمع سفارش‌های این بازه برابر نیست';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: check_receipt_allocation(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.check_receipt_allocation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  src treasury.customer_receipt_source%ROWTYPE;
  sale sales.credit_balance%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'ارتباط ثبت‌شده قابل تغییر نیست.'; END IF;
  PERFORM FROM treasury.transaction WHERE id=NEW.receipt_id FOR UPDATE;
  PERFORM FROM sales.invoice WHERE id=NEW.invoice_id FOR UPDATE;
  SELECT * INTO src FROM treasury.customer_receipt_source WHERE id=NEW.receipt_id;
  SELECT * INTO sale FROM sales.credit_balance WHERE id=NEW.invoice_id;
  IF sale.id IS NULL OR src.id IS NULL OR src.branch_id<>sale.branch_id OR src.party_id<>sale.customer_id
     OR NEW.amount>sale.due OR NEW.amount>src.available THEN
    RAISE EXCEPTION 'مشتری، شعبه یا ماندهٔ رسید و فاکتور سازگار نیست.';
  END IF;
  IF NEW.actor_id IS DISTINCT FROM platform.current_actor() THEN RAISE EXCEPTION 'ثبت‌کننده معتبر نیست.'; END IF;
  PERFORM platform.audit('treasury.receipt_allocate','treasury_transaction',src.id::text,
    jsonb_build_object('invoice',sale.id,'amount',NEW.amount,'allocation',NEW.id),NEW.actor_id,NULL);
  RETURN NEW;
END $$;


--
-- Name: check_transfer_reference(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.check_transfer_reference() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  ref text := treasury.deposit_reference(NEW.ref_no);
  bank boolean;
BEGIN
  SELECT kind='bank' INTO bank FROM treasury.account WHERE id=NEW.to_account_id FOR UPDATE;
  IF NOT FOUND OR (NOT bank AND NEW.purpose='transfer') THEN RETURN NEW; END IF;
  IF ref='' THEN RAISE EXCEPTION 'شماره پیگیری معتبر نیست.'; END IF;
  IF EXISTS (SELECT FROM treasury.transaction t
      WHERE t.to_account_id=NEW.to_account_id AND t.status='posted'
        AND t.purpose IN ('transfer','customer_receipt') AND (bank OR t.purpose='customer_receipt')
        AND t.id IS DISTINCT FROM NEW.id AND treasury.deposit_reference(t.ref_no)=ref) THEN
    RAISE EXCEPTION 'این شماره پیگیری قبلاً برای همین حساب ثبت شده است.';
  END IF;
  IF bank AND EXISTS (SELECT FROM treasury.bank_deposit d WHERE d.bank_id=NEW.to_account_id AND d.bank_ref=ref) THEN
    RAISE EXCEPTION 'این واریز قبلاً در تطبیق بانک ثبت شده است.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: cheque_event_immutable(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.cheque_event_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'رویداد چک قابل تغییر یا حذف نیست. اصلاح فقط با رویداد بعدی.';
END $$;


--
-- Name: confirm_deposit(uuid, uuid, numeric, numeric, text, date, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.confirm_deposit(p_id uuid, p_branch uuid, p_remaining numeric, p_amount numeric, p_ref text, p_on date, p_actor uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $_$
DECLARE
  s treasury.settlement%ROWTYPE;
  src treasury.account%ROWTYPE;
  bank treasury.account%ROWTYPE;
  paid numeric;
  charge numeric;
  total numeric;
  entry uuid;
  deposit uuid:=platform.uuid_v7();
  reference text;
  doc text;
  fy smallint;
BEGIN
  IF p_actor IS NULL OR p_actor IS DISTINCT FROM platform.current_actor() THEN
    RAISE EXCEPTION 'ثبت‌کنندهٔ واریز معتبر نیست.';
  END IF;
  SELECT * INTO s FROM treasury.settlement WHERE id=p_id AND branch_id=p_branch AND requires_deposit FOR UPDATE;
  IF NOT FOUND OR s.status<>'draft' OR s.entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'این دوره باز نیست. فهرست را تازه کنید.';
  END IF;
  SELECT * INTO src FROM treasury.account WHERE id=s.source_account_id FOR SHARE;
  SELECT * INTO bank FROM treasury.account WHERE id=s.bank_account_id FOR UPDATE;
  IF src.branch_id IS DISTINCT FROM s.branch_id OR src.kind NOT IN ('card_terminal','gateway')
     OR bank.kind<>'bank' OR (bank.branch_id IS NOT NULL AND bank.branch_id<>p_branch)
     OR NOT bank.is_active OR src.ledger_account_code=bank.ledger_account_code THEN
    RAISE EXCEPTION 'پایانه یا حساب مقصد معتبر نیست.';
  END IF;
  SELECT coalesce(sum(d.amount),0) INTO paid FROM treasury.bank_deposit d WHERE d.settlement_id=s.id;
  IF paid IS DISTINCT FROM s.bank_reported_amount OR p_remaining IS DISTINCT FROM s.net_amount-paid THEN
    RAISE EXCEPTION 'مانده تغییر کرده است. پیش از ثبت، واریزهای قبلی را بررسی کنید.';
  END IF;
  IF p_amount IS NULL OR p_amount<>trunc(p_amount) OR p_amount<=0 OR p_amount>p_remaining THEN
    RAISE EXCEPTION 'مبلغ واریز باید مثبت و حداکثر برابر مانده باشد.';
  END IF;
  IF p_on IS NULL OR p_on<s.period_from OR p_on>platform.business_date() THEN
    RAISE EXCEPTION 'تاریخ واریز نمی‌تواند قبل از شروع دوره یا در آینده باشد.';
  END IF;
  reference:=treasury.deposit_reference(p_ref);
  IF reference IS NULL OR reference !~ '^[A-Z0-9]{1,60}$' THEN RAISE EXCEPTION 'شماره پیگیری بانکی معتبر نیست.'; END IF;
  IF EXISTS (SELECT FROM treasury.transaction t WHERE t.purpose='transfer' AND t.status='posted'
      AND t.to_account_id=bank.id AND treasury.deposit_reference(t.ref_no)=reference) THEN
    RAISE EXCEPTION 'این شماره پیگیری قبلاً در انتقال خزانه ثبت شده است. گردش بانک را بررسی کنید.';
  END IF;
  IF EXISTS (SELECT FROM treasury.bank_deposit WHERE bank_id=bank.id AND bank_ref=reference) THEN
    RAISE EXCEPTION 'این شماره پیگیری برای همین بانک قبلاً ثبت شده است.';
  END IF;
  PERFORM p.id FROM treasury.payment p WHERE p.settlement_id=s.id ORDER BY p.id FOR UPDATE;
  IF EXISTS (SELECT FROM treasury.payment WHERE settlement_id=s.id AND platform.business_date(occurred_at)>p_on)
     OR EXISTS (SELECT FROM treasury.bank_deposit WHERE settlement_id=s.id AND deposit_date>p_on) THEN
    RAISE EXCEPTION 'تاریخ واریز پیش از آخرین پرداخت یا واریز این دوره است.';
  END IF;
  SELECT sum(CASE WHEN direction='in' THEN amount ELSE -amount END) INTO total
    FROM treasury.payment WHERE settlement_id=s.id AND account_id=src.id AND status='succeeded';
  IF total IS DISTINCT FROM s.gross_amount OR s.gross_amount<>s.net_amount+s.fee_amount OR EXISTS (
      SELECT FROM treasury.payment p WHERE p.settlement_id=s.id AND treasury.deposit_eligible(p,src) IS NOT TRUE) THEN
    RAISE EXCEPTION 'پرداخت‌های این دوره تغییر کرده‌اند. بررسی حسابداری لازم است.';
  END IF;
  charge:=CASE WHEN paid=0 THEN s.fee_amount ELSE 0 END;
  doc:=s.number;
  IF doc IS NULL THEN
    SELECT id INTO fy FROM ledger.fiscal_year WHERE p_on BETWEEN starts_on AND ends_on;
    IF fy IS NULL THEN RAISE EXCEPTION 'تاریخ واریز سال مالی ندارد.'; END IF;
    doc:=platform.next_document_no(s.branch_id,'settlement',fy);
  END IF;
  entry:=ledger.post_entry('settlement',s.branch_id,p_on,'تطبیق واریز '||doc||' · '||reference,
    jsonb_build_array(
      jsonb_build_object('leg','bank','amount',p_amount,'account_code',bank.ledger_account_code),
      jsonb_build_object('leg','fee','amount',charge),
      jsonb_build_object('leg','clearing','amount',p_amount+charge,'account_code',src.ledger_account_code)),
    'bank_deposit',deposit,p_actor);
  INSERT INTO treasury.bank_deposit(id,settlement_id,bank_id,bank_ref,deposit_date,amount,fee,entry_id,actor_id)
    VALUES(deposit,s.id,bank.id,reference,p_on,p_amount,charge,entry,p_actor);
  UPDATE treasury.settlement SET number=doc, bank_reported_amount=paid+p_amount WHERE id=s.id;
  IF p_amount=p_remaining THEN
    UPDATE treasury.payment SET status='settled',settled_at=platform.business_day_start(p_on)
      WHERE settlement_id=s.id;
    UPDATE treasury.settlement SET status='posted',entry_id=entry,occurred_at=platform.business_day_start(p_on)
      WHERE id=s.id;
  END IF;
  PERFORM platform.audit('settlement.confirm','treasury_settlement',s.id::text,
    jsonb_build_object('deposit',deposit,'amount',p_amount,'entry',entry,'remaining',p_remaining-p_amount),p_actor,NULL);
  RETURN deposit;
END $_$;


--
-- Name: account; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.account (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    branch_id uuid,
    ledger_account_code text NOT NULL,
    bank_name text,
    account_no text,
    iban text,
    settlement_account_id uuid,
    settlement_days smallint DEFAULT 0 NOT NULL,
    fee_percent numeric(5,3) DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    driver_code text,
    driver_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    marketplace_method text,
    CONSTRAINT account_fee_percent_check CHECK ((fee_percent >= (0)::numeric)),
    CONSTRAINT account_kind_check CHECK ((kind = ANY (ARRAY['cash_box'::text, 'bank'::text, 'card_terminal'::text, 'gateway'::text]))),
    CONSTRAINT marketplace_clearing_shape CHECK (((marketplace_method IS NULL) OR ((kind = 'gateway'::text) AND (branch_id IS NOT NULL) AND (settlement_account_id IS NULL)))),
    CONSTRAINT only_terminals_have_driver CHECK (((kind = ANY (ARRAY['card_terminal'::text, 'gateway'::text])) OR (driver_code IS NULL))),
    CONSTRAINT only_terminals_settle CHECK (((kind = ANY (ARRAY['card_terminal'::text, 'gateway'::text])) OR (settlement_account_id IS NULL)))
);


--
-- Name: COLUMN account.driver_config; Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON COLUMN treasury.account.driver_config IS 'پارامتر غیرمحرمانه دستگاه (IP، پورت، شماره ترمینال). راز اینجا نمی‌نشیند — از متغیر محیطی می‌آید.';


--
-- Name: payment; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.payment (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    invoice_id uuid,
    return_id uuid,
    shift_id uuid,
    method_code text CONSTRAINT payment_method_code_not_null1 NOT NULL,
    direction text DEFAULT 'in'::text NOT NULL,
    amount platform.money NOT NULL,
    ref_no text,
    status text DEFAULT 'succeeded'::text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    settled_at timestamp with time zone,
    fee_amount platform.money DEFAULT 0 NOT NULL,
    note text,
    client_event_id text,
    account_id uuid,
    settlement_id uuid,
    draft_refund_of uuid,
    refund_origin_id uuid,
    CONSTRAINT payment_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT payment_check CHECK (((refund_origin_id IS NULL) OR ((direction = 'out'::text) AND (return_id IS NOT NULL)))),
    CONSTRAINT payment_direction_check CHECK ((direction = ANY (ARRAY['in'::text, 'out'::text]))),
    CONSTRAINT payment_has_one_parent CHECK ((num_nonnulls(invoice_id, return_id) = 1)),
    CONSTRAINT payment_status_check CHECK ((status = ANY (ARRAY['initiated'::text, 'pending'::text, 'unknown'::text, 'succeeded'::text, 'settled'::text, 'failed'::text, 'reversed'::text, 'reconciled'::text])))
);


--
-- Name: deposit_eligible(treasury.payment, treasury.account); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.deposit_eligible(t treasury.payment, source_account treasury.account) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT t.account_id=source_account.id AND source_account.kind IN ('card_terminal','gateway')
    AND t.status='succeeded' AND t.settled_at IS NULL
    AND treasury.payment_account_matches(t.method_code,t.account_id,source_account.branch_id,false)
    AND (EXISTS (
      SELECT FROM sales.invoice i WHERE i.id=t.invoice_id AND i.branch_id=source_account.branch_id
        AND (i.status IN ('finalized','paid','partially_returned','returned')
          -- پیش‌نویس لغوشده فقط با برگشت مرتبط و قطعی تعیین تکلیف می‌شود.
          -- تاریخ و جهت هر دریافت و پرداخت مستقل باقی می‌ماند.
          OR (i.status='cancelled' AND i.channel='pos' AND EXISTS (
            SELECT FROM treasury.payment peer WHERE peer.invoice_id=i.id AND peer.amount=t.amount
              AND peer.status IN ('succeeded','settled','reconciled')
              AND ((t.direction='in' AND peer.direction='out' AND peer.draft_refund_of=t.id)
                OR (t.direction='out' AND peer.direction='in' AND t.draft_refund_of=peer.id))
          )))
    ) OR EXISTS (
      SELECT FROM sales.sale_return r WHERE r.id=t.return_id AND r.branch_id=source_account.branch_id AND r.status='posted'
    ))
$$;


--
-- Name: deposit_reference(text); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.deposit_reference(raw text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $$
  SELECT upper(translate(trim(raw),'۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩ -','01234567890123456789'))
$$;


--
-- Name: digipay_account(uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.digipay_account(p_branch uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE sql STABLE
    AS $$
  SELECT a.id FROM treasury.account a
  JOIN ledger.account l ON l.code=a.ledger_account_code AND l.is_active AND l.is_postable
  JOIN treasury.account bank ON bank.id=a.settlement_account_id AND bank.kind='bank' AND bank.is_active
  WHERE a.id::text=platform.setting_text('payment.digipay_account_id','')
    AND a.kind='gateway' AND a.is_active
    AND (p_branch IS NULL OR a.branch_id IS NULL OR a.branch_id=p_branch)
    AND (bank.branch_id IS NULL OR a.branch_id=bank.branch_id)
    AND EXISTS (SELECT 1 FROM ledger.posting_rule r WHERE r.event_type='sale_shift'
      AND r.leg='gateway_clearing' AND r.side='debit' AND r.is_active AND r.account_code=l.code)
$$;


--
-- Name: enqueue_due_cheque_alerts(date); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.enqueue_due_cheque_alerts(p_today date DEFAULT platform.business_date()) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE v_count int;
BEGIN
  WITH due AS (
    SELECT d.id, d.number, d.cheque_no, d.direction, d.amount,
           d.due_on, d.days_left, d.urgency, d.party_name
      FROM treasury.cheque_due d
     WHERE d.urgency IN ('due_soon','overdue')
  ), fresh AS (
    SELECT due.* FROM due
     WHERE NOT EXISTS (
       -- همان چک، همان روز کاری → پیام تازه‌ای لازم نیست.
       SELECT 1 FROM platform.outbox_message m
        WHERE m.topic = 'cheque.due'
          AND m.payload->>'cheque_id' = due.id::text
          AND m.payload->>'business_date' = p_today::text
     )
  ), ins AS (
    INSERT INTO platform.outbox_message (topic, payload)
    SELECT 'cheque.due',
           jsonb_build_object(
             'cheque_id',     f.id,
             'business_date', p_today,
             'number',        f.number,
             'cheque_no',     f.cheque_no,
             'direction',     f.direction,
             'amount',        f.amount::text,
             'due_on',        f.due_on,
             'days_left',     f.days_left,
             'urgency',       f.urgency,
             'party_name',    f.party_name)
      FROM fresh f
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM ins;

  RETURN v_count;
END $$;


--
-- Name: FUNCTION enqueue_due_cheque_alerts(p_today date); Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON FUNCTION treasury.enqueue_due_cheque_alerts(p_today date) IS 'هشدار چک سررسیدشده و نزدیک. کلید یکتایی (چک، روز کاری) در payload است، پس اجرای دوباره پیام دوم نمی‌سازد.';


--
-- Name: expense_account_guard(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.expense_account_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.purpose='expense' AND NOT EXISTS (
    SELECT 1 FROM ledger.account WHERE code=NEW.expense_account_code
      AND is_postable AND is_active AND (type='expense' OR (type='liability' AND code IN (
        SELECT account_code FROM ledger.posting_rule WHERE event_type='purchase_receipt'
          AND leg='other_payable' AND is_active)))) THEN
    RAISE EXCEPTION 'برای هزینه باید حساب هزینه فعال و قابل ثبت انتخاب شود';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_allocated_receipt(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.guard_allocated_receipt() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  receipt uuid;
BEGIN
  IF TG_TABLE_SCHEMA='ledger' THEN
    SELECT id INTO receipt FROM treasury.transaction WHERE entry_id=NEW.reverses_id FOR UPDATE;
  ELSE
    receipt:=OLD.id;
  END IF;
  IF EXISTS (SELECT FROM treasury.receipt_allocation WHERE receipt_id=receipt) THEN
    RAISE EXCEPTION 'این دریافت به فاکتور وصل شده است و تغییر مستقیم آن مجاز نیست.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_deposit(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.guard_deposit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'واریز ثبت‌شده قابل تغییر یا حذف نیست.';
END $$;


--
-- Name: guard_digipay_manual(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.guard_digipay_manual() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_branch uuid; v_account uuid; v_return sales.sale_return%ROWTYPE; v_origin treasury.payment%ROWTYPE; v_refunded numeric;
BEGIN
  IF TG_OP='UPDATE' AND OLD.method_code='digipay' AND
     (NEW.method_code IS DISTINCT FROM OLD.method_code OR NEW.direction IS DISTINCT FROM OLD.direction
      OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
      OR NEW.return_id IS DISTINCT FROM OLD.return_id) THEN
    RAISE EXCEPTION 'مشخصات پرداخت دیجی‌پی تغییرناپذیر است';
  END IF;
  IF NEW.method_code <> 'digipay' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.method_code<>'digipay' THEN RAISE EXCEPTION 'تبدیل روش پرداخت به دیجی‌پی مجاز نیست'; END IF;
  -- Later reconciliation or reversal retains its original account, even after configuration changes.
  IF TG_OP='UPDATE' THEN
    IF NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.ref_no IS DISTINCT FROM OLD.ref_no THEN
      RAISE EXCEPTION 'حساب و پیگیری پرداخت دیجی‌پی تغییرناپذیر است';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.direction='out' THEN
    SELECT * INTO STRICT v_return FROM sales.sale_return WHERE id=NEW.return_id;
    SELECT * INTO v_origin FROM treasury.payment WHERE id=coalesce(NEW.refund_origin_id,v_return.refund_payment_id) FOR UPDATE;
    IF v_origin.id IS NULL OR NOT EXISTS(SELECT 1 FROM sales.exchange_ancestors(v_return.invoice_id) a WHERE a.invoice_id=v_origin.invoice_id) OR
       v_origin.method_code<>'digipay' OR v_origin.direction<>'in' OR
       v_origin.status NOT IN ('succeeded','settled','reconciled') OR
       nullif(btrim(coalesce(NEW.ref_no,v_return.refund_reference)),'') IS NULL THEN
      RAISE EXCEPTION 'بازپرداخت دیجی‌پی باید پرداخت اصلی همان فاکتور و پیگیری برگشت تأییدشده داشته باشد';
    END IF;
    SELECT coalesce(sum(p.amount),0) INTO v_refunded FROM treasury.payment p
      JOIN sales.sale_return r ON r.id=p.return_id WHERE coalesce(p.refund_origin_id,r.refund_payment_id)=v_origin.id AND p.method_code=v_origin.method_code
      AND p.direction='out' AND p.status IN ('succeeded','settled','reconciled');
    IF NEW.amount+v_refunded>v_origin.amount THEN RAISE EXCEPTION 'بازپرداخت از مبلغ باقی‌ماندهٔ دیجی‌پی بیشتر است'; END IF;
    IF NOT EXISTS (SELECT 1 FROM treasury.account a JOIN ledger.posting_rule pr ON pr.account_code=a.ledger_account_code
       WHERE a.id=v_origin.account_id AND pr.event_type='sale_shift' AND pr.leg='gateway_clearing' AND pr.is_active) THEN
      RAISE EXCEPTION 'نگاشت دفتر حساب اصلی دیجی‌پی تغییر کرده است؛ بررسی حسابدار لازم است';
    END IF;
    NEW.account_id:=v_origin.account_id;
    NEW.ref_no:=coalesce(NEW.ref_no,v_return.refund_reference);
    RETURN NEW;
  END IF;
  IF nullif(btrim(NEW.ref_no),'') IS NULL THEN RAISE EXCEPTION 'دیجی‌پی شماره پیگیری تأییدشده لازم دارد'; END IF;
  IF NOT EXISTS(SELECT 1 FROM treasury.payment_method WHERE code='digipay' AND is_active) THEN
    RAISE EXCEPTION 'ثبت پرداخت جدید دیجی‌پی غیرفعال است';
  END IF;
  SELECT branch_id INTO v_branch FROM sales.invoice WHERE id=NEW.invoice_id;
  IF v_branch IS NULL THEN SELECT branch_id INTO v_branch FROM sales.sale_return WHERE id=NEW.return_id; END IF;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'دیجی‌پی باید به سند و شعبه متصل باشد'; END IF;
  v_account := treasury.digipay_account(v_branch);
  IF v_account IS NULL THEN RAISE EXCEPTION 'حساب معتبر دیجی‌پی برای این شعبه تنظیم نشده است'; END IF;
  IF NEW.account_id IS NOT NULL AND NEW.account_id<>v_account THEN RAISE EXCEPTION 'حساب دیجی‌پی نامعتبر است'; END IF;
  NEW.account_id:=v_account;
  RETURN NEW;
END $$;


--
-- Name: guard_pending_mapping(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.guard_pending_mapping() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF (NEW.branch_id,NEW.ledger_account_code,NEW.kind) IS DISTINCT FROM
     (OLD.branch_id,OLD.ledger_account_code,OLD.kind) AND EXISTS (
      SELECT FROM treasury.settlement s WHERE s.requires_deposit AND s.status='draft'
        AND OLD.id IN (s.source_account_id,s.bank_account_id)) THEN
    RAISE EXCEPTION 'ابتدا واریزهای باز این حساب را بررسی کنید.';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_snappay_manual(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.guard_snappay_manual() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_branch uuid; v_account uuid; v_return sales.sale_return%ROWTYPE; v_origin treasury.payment%ROWTYPE; v_refunded numeric;
BEGIN
  IF TG_OP='UPDATE' AND OLD.method_code='snappay' AND
     (NEW.method_code IS DISTINCT FROM OLD.method_code OR NEW.direction IS DISTINCT FROM OLD.direction
      OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
      OR NEW.return_id IS DISTINCT FROM OLD.return_id) THEN
    RAISE EXCEPTION 'مشخصات پرداخت اسنپ‌پی تغییرناپذیر است';
  END IF;
  IF NEW.method_code <> 'snappay' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.method_code<>'snappay' THEN RAISE EXCEPTION 'تبدیل روش پرداخت به اسنپ‌پی مجاز نیست'; END IF;
  -- Later reconciliation or reversal retains its original account, even after configuration changes.
  IF TG_OP='UPDATE' THEN
    IF NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.ref_no IS DISTINCT FROM OLD.ref_no THEN
      RAISE EXCEPTION 'حساب و پیگیری پرداخت اسنپ‌پی تغییرناپذیر است';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.direction='out' THEN
    SELECT * INTO STRICT v_return FROM sales.sale_return WHERE id=NEW.return_id;
    SELECT * INTO v_origin FROM treasury.payment WHERE id=coalesce(NEW.refund_origin_id,v_return.refund_payment_id) FOR UPDATE;
    IF v_origin.id IS NULL OR NOT EXISTS(SELECT 1 FROM sales.exchange_ancestors(v_return.invoice_id) a WHERE a.invoice_id=v_origin.invoice_id) OR
       v_origin.method_code<>'snappay' OR v_origin.direction<>'in' OR
       v_origin.status NOT IN ('succeeded','settled','reconciled') OR
       nullif(btrim(coalesce(NEW.ref_no,v_return.refund_reference)),'') IS NULL THEN
      RAISE EXCEPTION 'بازپرداخت اسنپ‌پی باید پرداخت اصلی همان فاکتور و پیگیری برگشت تأییدشده داشته باشد';
    END IF;
    SELECT coalesce(sum(p.amount),0) INTO v_refunded FROM treasury.payment p
      JOIN sales.sale_return r ON r.id=p.return_id WHERE coalesce(p.refund_origin_id,r.refund_payment_id)=v_origin.id AND p.method_code=v_origin.method_code
      AND p.direction='out' AND p.status IN ('succeeded','settled','reconciled');
    IF NEW.amount+v_refunded>v_origin.amount THEN RAISE EXCEPTION 'بازپرداخت از مبلغ باقی‌ماندهٔ اسنپ‌پی بیشتر است'; END IF;
    IF NOT EXISTS (SELECT 1 FROM treasury.account a JOIN ledger.posting_rule pr ON pr.account_code=a.ledger_account_code
       WHERE a.id=v_origin.account_id AND pr.event_type='sale_shift' AND pr.leg='gateway_clearing' AND pr.is_active) THEN
      RAISE EXCEPTION 'نگاشت دفتر حساب اصلی اسنپ‌پی تغییر کرده است؛ بررسی حسابدار لازم است';
    END IF;
    NEW.account_id:=v_origin.account_id;
    NEW.ref_no:=coalesce(NEW.ref_no,v_return.refund_reference);
    RETURN NEW;
  END IF;
  IF nullif(btrim(NEW.ref_no),'') IS NULL THEN RAISE EXCEPTION 'اسنپ‌پی شماره پیگیری تأییدشده لازم دارد'; END IF;
  IF NOT EXISTS(SELECT 1 FROM treasury.payment_method WHERE code='snappay' AND is_active) THEN
    RAISE EXCEPTION 'ثبت پرداخت جدید اسنپ‌پی غیرفعال است';
  END IF;
  SELECT branch_id INTO v_branch FROM sales.invoice WHERE id=NEW.invoice_id;
  IF v_branch IS NULL THEN SELECT branch_id INTO v_branch FROM sales.sale_return WHERE id=NEW.return_id; END IF;
  IF v_branch IS NULL THEN RAISE EXCEPTION 'اسنپ‌پی باید به سند و شعبه متصل باشد'; END IF;
  v_account := treasury.snappay_account(v_branch);
  IF v_account IS NULL THEN RAISE EXCEPTION 'حساب معتبر اسنپ‌پی برای این شعبه تنظیم نشده است'; END IF;
  IF NEW.account_id IS NOT NULL AND NEW.account_id<>v_account THEN RAISE EXCEPTION 'حساب اسنپ‌پی نامعتبر است'; END IF;
  NEW.account_id:=v_account;
  RETURN NEW;
END $$;


--
-- Name: guard_used_transaction_account_branch(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.guard_used_transaction_account_branch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.branch_id IS DISTINCT FROM OLD.branch_id AND EXISTS (
    SELECT 1 FROM treasury.transaction
     WHERE from_account_id = OLD.id OR to_account_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'شعبه حساب دارای تراکنش قابل تغییر نیست'
      USING ERRCODE = '23514', CONSTRAINT = 'used_transaction_account_branch';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: payment_account_matches(text, uuid, uuid, boolean); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.payment_account_matches(p_method text, p_account uuid, p_branch uuid, p_new boolean DEFAULT true) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT EXISTS (
    SELECT FROM treasury.payment_method m
    JOIN ledger.posting_rule r ON r.event_type='sale_shift' AND r.side='debit' AND r.is_active
      AND r.leg=CASE m.kind WHEN 'cash' THEN 'cash' WHEN 'transfer' THEN 'p2p_clearing'
        WHEN 'card_reader' THEN 'card_clearing' WHEN 'gateway' THEN 'gateway_clearing' END
    JOIN treasury.account a ON a.id=p_account AND (a.is_active OR NOT p_new)
      -- در کارت‌به‌کارت، حساب مقصد می‌تواند خود بانک باشد و با حساب واسط دفتر متفاوت است.
      AND (m.kind='transfer' OR a.ledger_account_code=r.account_code)
      AND a.kind=CASE m.kind WHEN 'cash' THEN 'cash_box' WHEN 'transfer' THEN 'bank'
        WHEN 'card_reader' THEN 'card_terminal' WHEN 'gateway' THEN 'gateway' END
    WHERE m.code=p_method AND (a.branch_id=p_branch OR a.branch_id IS NULL)
      -- تغییر مسیر دریافت‌های جدید، تعلق دریافت قبلی به حساب اصلی را عوض نمی‌کند.
      AND (NOT p_new OR CASE m.code
        WHEN 'shopino' THEN a.marketplace_method='shopino'
        WHEN 'snappay' THEN a.id=treasury.snappay_account(p_branch)
        WHEN 'digipay' THEN a.id=treasury.digipay_account(p_branch)
        ELSE a.marketplace_method IS NULL AND a.id::text NOT IN
          (coalesce(platform.setting_text('payment.snappay_account_id',''),''),
           coalesce(platform.setting_text('payment.digipay_account_id',''),''))
      END)
  )
$$;


--
-- Name: payment_fill_terminal(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.payment_fill_terminal() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE v_branch uuid;
BEGIN
  IF NEW.account_id IS NOT NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM treasury.payment_method m
                  WHERE m.code = NEW.method_code AND m.kind IN ('card_reader','gateway')) THEN
    RETURN NEW;
  END IF;
  SELECT coalesce((SELECT branch_id FROM sales.invoice WHERE id = NEW.invoice_id),
                  (SELECT branch_id FROM sales.sale_return WHERE id = NEW.return_id))
    INTO v_branch;
  NEW.account_id := treasury.payment_terminal(v_branch, NEW.method_code);
  RETURN NEW;
END $$;


--
-- Name: payment_funding_guard(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.payment_funding_guard() RETURNS trigger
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


--
-- Name: payment_terminal(uuid, text); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.payment_terminal(p_branch uuid, p_method text) RETURNS uuid
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE WHEN count(*) = 1 THEN min(a.id::text)::uuid END
    FROM treasury.payment_method m
    JOIN ledger.posting_rule pr
      ON pr.event_type='sale_shift' AND pr.side='debit' AND pr.is_active
     AND pr.leg=CASE m.kind WHEN 'card_reader' THEN 'card_clearing' WHEN 'gateway' THEN 'gateway_clearing' END
    JOIN treasury.account a
      ON a.is_active AND a.marketplace_method IS NULL
     AND a.kind=CASE m.kind WHEN 'card_reader' THEN 'card_terminal' WHEN 'gateway' THEN 'gateway' END
     AND a.ledger_account_code=pr.account_code AND (a.branch_id=p_branch OR a.branch_id IS NULL)
     AND a.id::text NOT IN (coalesce(platform.setting_text('payment.snappay_account_id',''),''),
                            coalesce(platform.setting_text('payment.digipay_account_id',''),''))
   WHERE m.code=p_method AND m.code<>'shopino'
$$;


--
-- Name: FUNCTION payment_terminal(p_branch uuid, p_method text); Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON FUNCTION treasury.payment_terminal(p_branch uuid, p_method text) IS 'تنها پایانهٔ فعال شعبه برای روش کارت‌خوان/درگاه؛ صفر یا چند پایانه = NULL';


--
-- Name: pos_customer_payment_guard(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.pos_customer_payment_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.invoice_id IS NULL OR NEW.direction<>'in'
     OR NEW.status NOT IN ('pending','succeeded','settled','reconciled') THEN
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.status IN ('succeeded','settled','reconciled')
       AND NEW.status IN ('succeeded','settled','reconciled')
       AND (NEW.invoice_id,NEW.method_code,NEW.amount,NEW.direction)
         IS NOT DISTINCT FROM (OLD.invoice_id,OLD.method_code,OLD.amount,OLD.direction) THEN
      RETURN NEW;
    END IF;
  END IF;
  PERFORM sales.assert_pos_customer(NEW.invoice_id);
  RETURN NEW;
END $$;


--
-- Name: post_cheque_event(uuid, text, uuid, uuid, uuid, date, text); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.post_cheque_event(p_cheque uuid, p_action text, p_user uuid DEFAULT NULL::uuid, p_account uuid DEFAULT NULL::uuid, p_party_id uuid DEFAULT NULL::uuid, p_on date DEFAULT NULL::date, p_note text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  c        treasury.cheque%ROWTYPE;
  acct     treasury.account%ROWTYPE;
  v_to     text;
  v_event  text;
  v_legs   jsonb;
  v_entry  uuid;
  v_fy     smallint;
  v_seq    smallint;
  v_on     date;
  v_endorsee uuid;
  v_allow  boolean;
  v_max_days int;
  v_number text;
BEGIN
  SELECT * INTO c FROM treasury.cheque WHERE id = p_cheque FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'چک یافت نشد'; END IF;

  v_on := coalesce(p_on, platform.business_date());

  -- ---------------- ماشین وضعیت ----------------
  IF c.direction = 'received' THEN
    v_to := CASE
      WHEN p_action = 'receive' AND c.status = 'draft'                      THEN 'in_hand'
      WHEN p_action = 'deposit' AND c.status = 'in_hand'                    THEN 'deposited'
      WHEN p_action = 'clear'   AND c.status = 'deposited'                  THEN 'cleared'
      WHEN p_action = 'bounce'  AND c.status IN ('deposited','endorsed')    THEN 'bounced'
      WHEN p_action = 'endorse' AND c.status = 'in_hand'                    THEN 'endorsed'
      WHEN p_action = 'settle'  AND c.status = 'bounced'                    THEN 'settled'
      WHEN p_action = 'cancel'  AND c.status = 'draft'                      THEN 'cancelled'
    END;
  ELSE  -- issued
    v_to := CASE
      WHEN p_action = 'issue'  AND c.status = 'draft'                       THEN 'issued'
      WHEN p_action = 'pay'    AND c.status IN ('issued','bounced')                      THEN 'cleared'
      WHEN p_action = 'bounce' AND c.status = 'issued'                      THEN 'bounced'
      WHEN p_action = 'cancel' AND c.status IN ('draft','issued','bounced')           THEN 'cancelled'
    END;
  END IF;

  -- Idempotency: تکرار همان عمل روی وضعیتی که قبلاً به آن رسیده،
  -- سند دوم نمی‌سازد. Retry لایه API نباید دفتر را دو بار بزند.
  IF v_to IS NULL THEN
    SELECT entry_id INTO v_entry FROM treasury.cheque_event
     WHERE cheque_id = p_cheque AND action = p_action AND to_status = c.status
     ORDER BY seq DESC LIMIT 1;
    IF FOUND THEN RETURN v_entry; END IF;

    RAISE EXCEPTION
      'عمل «%» روی چک % با وضعیت «%» مجاز نیست', p_action, c.cheque_no, c.status;
  END IF;

  -- ---------------- اعتبارسنجی ورودی ----------------
  IF p_action IN ('deposit','clear','pay') THEN
    -- وصول و پاس‌شدنِ چک پرداختی از حساب بانکی خودِ چک انجام می‌شود
    IF p_action = 'pay' AND p_account IS NULL THEN
      SELECT * INTO acct FROM treasury.account WHERE id = c.bank_account_id;
    ELSIF p_action = 'clear' AND p_account IS NULL THEN
      SELECT * INTO acct FROM treasury.account WHERE id = c.deposit_account_id;
    ELSE
      SELECT * INTO acct FROM treasury.account WHERE id = p_account;
    END IF;

    IF acct.id IS NULL THEN
      RAISE EXCEPTION 'حساب بانکی برای عمل «%» روی چک % تعیین نشده است', p_action, c.cheque_no;
    END IF;
    IF acct.kind <> 'bank' THEN
      RAISE EXCEPTION
        'چک فقط به حساب بانکی می‌نشیند، نه به % (حساب %)', acct.kind, acct.code;
    END IF;
  END IF;

  -- وعده بلند یک ریسک اعتباری است، نه یک جزئیات. سقفش داده است نه کد.
  IF p_action IN ('receive','issue') THEN
    SELECT (value)::int INTO v_max_days FROM platform.setting WHERE key = 'cheque.max_due_days';
    IF v_max_days IS NOT NULL AND (c.due_on - c.issued_on) > v_max_days THEN
      RAISE EXCEPTION
        'وعده چک % برابر % روز است و از سقف % روز می‌گذرد (تنظیم cheque.max_due_days). نیازمند تصمیم صریح مدیر.',
        c.cheque_no, c.due_on - c.issued_on, v_max_days;
    END IF;
  END IF;

  IF p_action = 'endorse' THEN
    SELECT (value)::boolean INTO v_allow FROM platform.setting WHERE key = 'cheque.allow_endorse';
    IF NOT coalesce(v_allow, false) THEN
      RAISE EXCEPTION
        'خرج‌کردن چک دریافتی خاموش است (تنظیم cheque.allow_endorse). این تصمیم حسابدار است، نه کد.';
    END IF;
    IF p_party_id IS NULL THEN
      RAISE EXCEPTION 'خرج‌کردن چک بدون تأمین‌کننده گیرنده ممکن نیست';
    END IF;
    PERFORM 1 FROM purchasing.supplier WHERE id = p_party_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'تأمین‌کننده گیرنده چک یافت نشد'; END IF;
  END IF;

  -- ---------------- ساخت سند ----------------
  v_event := NULL; v_legs := NULL;

  IF c.direction = 'received' THEN
    IF p_action = 'receive' THEN
      v_event := 'cheque_receive';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','cheque_in_hand','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id),
        jsonb_build_object('leg','receivable','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id));

    ELSIF p_action = 'deposit' THEN
      v_event := 'cheque_deposit';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','in_collection','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id),
        jsonb_build_object('leg','cheque_in_hand','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id));

    ELSIF p_action = 'clear' THEN
      v_event := 'cheque_clear';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','bank','amount', c.amount,
                           'account_code', acct.ledger_account_code),
        jsonb_build_object('leg','in_collection','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id));

    ELSIF p_action = 'endorse' THEN
      v_event := 'cheque_endorse';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','payable','amount', c.amount,
                           'party_type','supplier','party_id', p_party_id),
        jsonb_build_object('leg','cheque_in_hand','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id));

    ELSIF p_action = 'bounce' THEN
      v_event := 'cheque_bounce';
      IF c.status = 'deposited' THEN
        -- از جریان وصول برمی‌گردد
        v_legs := jsonb_build_array(
          jsonb_build_object('leg','returned','amount', c.amount,
                             'party_type', c.party_type, 'party_id', c.party_id),
          jsonb_build_object('leg','in_collection','amount', c.amount,
                             'party_type', c.party_type, 'party_id', c.party_id));
      ELSE
        -- خرج‌شده بود و تأمین‌کننده پسش داده: بدهی به او زنده می‌شود
        SELECT party_id INTO v_endorsee FROM treasury.cheque_event
         WHERE cheque_id = p_cheque AND action = 'endorse' ORDER BY seq DESC LIMIT 1;
        IF v_endorsee IS NULL THEN
          RAISE EXCEPTION 'چک خرج‌شده بدون رویداد خرج‌کردن — زنجیره رویداد ناقص است';
        END IF;
        v_legs := jsonb_build_array(
          jsonb_build_object('leg','returned','amount', c.amount,
                             'party_type', c.party_type, 'party_id', c.party_id),
          jsonb_build_object('leg','payable_back','amount', c.amount,
                             'party_type','supplier','party_id', v_endorsee));
      END IF;

    ELSIF p_action = 'settle' THEN
      v_event := 'cheque_bounce_settle';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','receivable','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id),
        jsonb_build_object('leg','returned','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id));
    END IF;
    -- cancel روی draft: سندی زده نشده که معکوس شود

  ELSE  -- issued
    IF p_action = 'issue' THEN
      v_event := 'cheque_issue';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','payable','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id),
        jsonb_build_object('leg','cheque_payable','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id));

    ELSIF p_action = 'pay' THEN
      v_event := 'cheque_pay';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','cheque_payable','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id),
        jsonb_build_object('leg','bank','amount', c.amount,
                           'account_code', acct.ledger_account_code));

    ELSIF p_action = 'cancel' AND c.status IN ('issued','bounced') THEN
      -- ابطال چک صادرشده: بدهی از «اسناد پرداختنی» به «پرداختنی تجاری» برمی‌گردد
      v_event := 'cheque_cancel_issued';
      v_legs := jsonb_build_array(
        jsonb_build_object('leg','cheque_payable','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id),
        jsonb_build_object('leg','payable','amount', c.amount,
                           'party_type', c.party_type, 'party_id', c.party_id));
    END IF;
    -- bounce روی چک پرداختی: بدهی جابه‌جا نمی‌شود، پس سند ندارد
  END IF;

  IF v_event IS NOT NULL THEN
    SELECT id INTO v_fy FROM ledger.fiscal_year WHERE v_on BETWEEN starts_on AND ends_on;
    IF v_fy IS NULL THEN
      RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', v_on;
    END IF;

    v_entry := ledger.post_entry(
      v_event, c.branch_id, v_on,
      'چک ' || c.cheque_no || ' — ' || v_event || coalesce(' — ' || p_note, ''),
      v_legs, 'treasury_cheque', p_cheque, p_user);
  END IF;

  -- ---------------- ثبت رویداد و وضعیت ----------------
  SELECT coalesce(max(seq), 0) + 1 INTO v_seq FROM treasury.cheque_event WHERE cheque_id = p_cheque;

  INSERT INTO treasury.cheque_event
    (cheque_id, seq, action, from_status, to_status, occurred_on, amount,
     entry_id, account_id, party_type, party_id, note, created_by)
  VALUES
    (p_cheque, v_seq, p_action, c.status, v_to, v_on, c.amount,
     v_entry, acct.id,
     CASE WHEN p_action IN ('endorse') THEN 'supplier' ELSE c.party_type END,
     coalesce(p_party_id, c.party_id), p_note, p_user);

  -- شماره سند داخلی در اولین رویدادِ دارای سند تخصیص می‌یابد.
  -- تخصیص صریح است و نه داخل COALESCE: next_document_no یک تابع Volatile
  -- با اثر جانبی است و تکیه بر ترتیب ارزیابی COALESCE می‌تواند شمارنده
  -- را بی‌صدا جلو ببرد — یعنی همان پرش شماره‌ای که قاعده منع کرده.
  v_number := c.number;
  IF v_number IS NULL AND v_entry IS NOT NULL THEN
    v_number := platform.next_document_no(c.branch_id, 'cheque', v_fy);
  END IF;

  UPDATE treasury.cheque
     SET status = v_to,
         number = v_number,
         deposit_account_id = CASE WHEN p_action = 'deposit'
                                   THEN acct.id ELSE deposit_account_id END
   WHERE id = p_cheque;

  PERFORM platform.audit('cheque.' || p_action, 'treasury_cheque', p_cheque::text,
    jsonb_build_object('cheque_no', c.cheque_no, 'direction', c.direction,
                       'amount', c.amount, 'from', c.status, 'to', v_to,
                       'entry', v_entry),
    p_user, p_note);

  RETURN v_entry;
END $$;


--
-- Name: FUNCTION post_cheque_event(p_cheque uuid, p_action text, p_user uuid, p_account uuid, p_party_id uuid, p_on date, p_note text); Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON FUNCTION treasury.post_cheque_event(p_cheque uuid, p_action text, p_user uuid, p_account uuid, p_party_id uuid, p_on date, p_note text) IS 'تنها دروازه تغییر وضعیت چک. هیچ‌جا UPDATE مستقیم روی treasury.cheque.status.';


--
-- Name: post_settlement(uuid, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.post_settlement(p_settlement uuid, p_user uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  s        treasury.settlement%ROWTYPE;
  src      treasury.account%ROWTYPE;
  bank     treasury.account%ROWTYPE;
  v_gross  platform.money := 0;
  v_in     platform.money := 0;
  v_out    platform.money := 0;
  v_fee    platform.money := 0;
  v_net    platform.money := 0;
  v_count  int := 0;
  v_entry  uuid;
  v_fy     smallint;
  v_no     text;
  v_payments uuid[];
BEGIN
  SELECT * INTO s FROM treasury.settlement WHERE id = p_settlement FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'برگ تسویه یافت نشد'; END IF;
  IF s.status = 'posted'    THEN RETURN s.entry_id; END IF;      -- Idempotent
  IF s.requires_deposit THEN RAISE EXCEPTION 'این دوره فقط با تأیید واریز بانک ثبت می‌شود.'; END IF;
  IF s.status = 'cancelled' THEN RAISE EXCEPTION 'برگ تسویه باطل‌شده ثبت نمی‌شود'; END IF;

  SELECT * INTO src  FROM treasury.account WHERE id = s.source_account_id FOR UPDATE;
  SELECT * INTO bank FROM treasury.account WHERE id = s.bank_account_id;

  IF src.kind NOT IN ('card_terminal','gateway') THEN
    RAISE EXCEPTION 'تسویه فقط از کارت‌خوان یا درگاه انجام می‌شود (حساب %: %)', src.code, src.kind;
  END IF;
  IF bank.kind <> 'bank' THEN
    RAISE EXCEPTION 'مقصد تسویه باید حساب بانکی باشد (حساب %: %)', bank.code, bank.kind;
  END IF;

  SELECT array_agg(id) INTO v_payments FROM (SELECT id FROM treasury.payment
    WHERE account_id=s.source_account_id AND direction IN ('in','out') AND status='succeeded'
      AND settlement_id IS NULL AND platform.business_date(occurred_at) BETWEEN s.period_from AND s.period_to
    ORDER BY id FOR UPDATE) locked;
  -- در مسیر قدیمی هم هرگونه مغایرت را پیش از ساخت سند متوقف کن.
  IF EXISTS (SELECT FROM treasury.payment p WHERE p.id=ANY(v_payments)
    AND (p.settled_at IS NOT NULL OR NOT treasury.payment_account_matches(p.method_code,p.account_id,s.branch_id,false)))
  THEN RAISE EXCEPTION 'روش پرداخت با حساب پایانه سازگار نیست.'; END IF;
  -- فقط همان پرداخت‌های قفل‌شده؛ ورود پرداخت تازه میان جمع و UPDATE وارد این سند نمی‌شود.
  -- فقط پرداخت‌های موفقِ تسویه‌نشده‌ی همان دستگاه در همان بازه
  -- مهاجرت ۱۲۱: بازپرداخت کارتی/درگاهی همان پایانه (direction = 'out') از
  -- جمع کم می‌شود. پذیرنده برگشت را از واریز همان دوره کم می‌کند و سند مرجوعی
  -- همان حساب واسط را بستانکار کرده است؛ بی این، بازپرداخت هرگز تسویه نمی‌شد
  -- و حساب واسط کارت‌خوان برای همیشه منفی می‌ماند.
  SELECT coalesce(sum(amount) FILTER (WHERE direction = 'in'), 0),
         coalesce(sum(amount) FILTER (WHERE direction = 'out'), 0),
         count(*)
    INTO v_in, v_out, v_count
    FROM treasury.payment
   WHERE id = ANY(v_payments) AND account_id = s.source_account_id
     AND direction IN ('in','out')
     AND status = 'succeeded'
     AND settlement_id IS NULL
     AND platform.business_date(occurred_at) BETWEEN s.period_from AND s.period_to;
  v_gross := v_in - v_out;

  IF v_count = 0 THEN
    RAISE EXCEPTION 'هیچ پرداخت تسویه‌نشده‌ای برای % در بازه % تا % یافت نشد',
      src.code, s.period_from, s.period_to;
  END IF;
  IF v_gross <= 0 THEN
    RAISE EXCEPTION 'جمع خالص % در بازه % تا % صفر یا منفی است (دریافت %، برگشت %)؛ تسویه به دورهٔ بعد می‌ماند',
      src.code, s.period_from, s.period_to, v_in, v_out;
  END IF;

  IF s.bank_reported_amount IS NOT NULL THEN
    v_net := s.bank_reported_amount;
    v_fee := v_gross - v_net;
    IF v_fee < 0 THEN
      RAISE EXCEPTION
        'مبلغ واریزشده بانک (%) از جمع تراکنش‌ها (%) بیشتر است. مغایرت باید بررسی شود.',
        s.bank_reported_amount, v_gross;
    END IF;
  ELSE
    v_fee := round(v_gross * src.fee_percent / 100);
    v_net := v_gross - v_fee;
  END IF;

  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE platform.business_date(s.occurred_at) BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(s.occurred_at);
  END IF;
  v_no := platform.next_document_no(s.branch_id, 'settlement', v_fy);

  v_entry := ledger.post_entry(
    'settlement', s.branch_id, platform.business_date(s.occurred_at),
    'تسویه ' || src.name || ' — ' || v_no,
    jsonb_build_array(
      jsonb_build_object('leg','bank','amount', v_net,   'account_code', bank.ledger_account_code),
      jsonb_build_object('leg','fee', 'amount', v_fee),
      jsonb_build_object('leg','clearing','amount', v_gross, 'account_code', src.ledger_account_code)),
    'treasury_settlement', p_settlement, p_user);

  UPDATE treasury.payment
     SET status = 'settled', settled_at = s.occurred_at, settlement_id = p_settlement
   WHERE id = ANY(v_payments) AND account_id = s.source_account_id
     AND direction IN ('in','out')
     AND status = 'succeeded'
     AND settlement_id IS NULL
     AND platform.business_date(occurred_at) BETWEEN s.period_from AND s.period_to;

  UPDATE treasury.settlement
     SET number = v_no, gross_amount = v_gross, fee_amount = v_fee,
         net_amount = v_net, status = 'posted', entry_id = v_entry
   WHERE id = p_settlement;

  PERFORM platform.audit('settlement.post', 'treasury_settlement', p_settlement::text,
    jsonb_build_object('number', v_no, 'source', src.code, 'bank', bank.code,
                       'gross', v_gross, 'fee', v_fee, 'net', v_net, 'payments', v_count,
                       'received', v_in, 'refunded', v_out),
    p_user, s.note);

  RETURN v_entry;
END $$;


--
-- Name: post_transaction(uuid, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.post_transaction(p_tx uuid, p_user uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  t        treasury.transaction%ROWTYPE;
  v_from   text;
  v_to     text;
  v_legs   jsonb;
  v_event  text;
  v_entry  uuid;
  v_fy     smallint;
  v_no     text;
BEGIN
  SELECT * INTO t FROM treasury.transaction WHERE id = p_tx FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'تراکنش خزانه یافت نشد'; END IF;
  IF t.status = 'posted'    THEN RETURN t.entry_id; END IF;      -- Idempotent
  IF t.status = 'cancelled' THEN RAISE EXCEPTION 'تراکنش خزانه باطل‌شده ثبت نمی‌شود'; END IF;

  SELECT ledger_account_code INTO v_from FROM treasury.account WHERE id = t.from_account_id;
  SELECT ledger_account_code INTO v_to   FROM treasury.account WHERE id = t.to_account_id;

  IF t.purpose = 'transfer' THEN
    v_event := 'treasury_transfer';
    v_legs  := jsonb_build_array(
      jsonb_build_object('leg','to_account',  'amount', t.amount, 'account_code', v_to),
      jsonb_build_object('leg','from_account','amount', t.amount, 'account_code', v_from));

  ELSIF t.purpose = 'supplier_payment' THEN
    v_event := 'supplier_payment';
    v_legs  := jsonb_build_array(
      jsonb_build_object('leg','payable','amount', t.amount,
                         'party_type','supplier','party_id', t.party_id),
      jsonb_build_object('leg','from_account','amount', t.amount, 'account_code', v_from));

  ELSIF t.purpose = 'customer_receipt' THEN
    v_event := 'customer_receipt';
    v_legs  := jsonb_build_array(
      jsonb_build_object('leg','to_account','amount', t.amount, 'account_code', v_to),
      jsonb_build_object('leg','receivable','amount', t.amount,
                         'party_type','customer','party_id', t.party_id));

  ELSIF t.purpose = 'expense' THEN
    v_event := 'expense_payment';
    v_legs  := jsonb_build_array(
      jsonb_build_object('leg','expense','amount', t.amount,
                         'account_code', t.expense_account_code,
                         'party_type', t.party_type, 'party_id', t.party_id),
      jsonb_build_object('leg','from_account','amount', t.amount, 'account_code', v_from));

  ELSE  -- capital
    v_event := 'capital_injection';
    v_legs  := jsonb_build_array(
      jsonb_build_object('leg','to_account','amount', t.amount, 'account_code', v_to),
      jsonb_build_object('leg','equity','amount', t.amount));
  END IF;

  SELECT id INTO v_fy FROM ledger.fiscal_year
   WHERE platform.business_date(t.occurred_at) BETWEEN starts_on AND ends_on;
  IF v_fy IS NULL THEN
    RAISE EXCEPTION 'سال مالی برای تاریخ % تعریف نشده است', platform.business_date(t.occurred_at);
  END IF;
  v_no := platform.next_document_no(t.branch_id, 'treasury', v_fy);

  v_entry := ledger.post_entry(
    v_event, t.branch_id, platform.business_date(t.occurred_at),
    'تراکنش خزانه ' || v_no || coalesce(' — ' || t.note, ''),
    v_legs, 'treasury_transaction', p_tx, p_user);

  UPDATE treasury.transaction
     SET number = v_no, status = 'posted', entry_id = v_entry
   WHERE id = p_tx;

  PERFORM platform.audit('treasury.post', 'treasury_transaction', p_tx::text,
    jsonb_build_object('number', v_no, 'purpose', t.purpose,
                       'amount', t.amount, 'entry', v_entry),
    p_user, t.note);

  RETURN v_entry;
END $$;


--
-- Name: prepare_deposits(uuid, date, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.prepare_deposits(p_user uuid, p_today date, p_branch uuid) RETURNS TABLE(account_code text, period_from date, period_to date, settlement_id uuid, gross platform.money, fee platform.money, net platform.money, skipped text)
    LANGUAGE plpgsql
    AS $$
DECLARE
  a treasury.account%ROWTYPE;
  ids uuid[];
  batch uuid;
BEGIN
  IF p_user IS NULL OR p_today IS NULL OR p_today>platform.business_date() THEN
    RAISE EXCEPTION 'کاربر یا تاریخ محاسبه معتبر نیست.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('treasury.auto_settle_due', 0));
  FOR a IN SELECT t.* FROM treasury.account t
      WHERE t.is_active AND t.kind IN ('card_terminal','gateway') AND t.settlement_account_id IS NOT NULL
        AND (p_branch IS NULL OR t.branch_id=p_branch) ORDER BY t.id FOR UPDATE LOOP
    account_code:=a.code; period_from:=NULL; period_to:=NULL; settlement_id:=NULL;
    gross:=NULL; fee:=NULL; net:=NULL; skipped:=NULL;
    IF a.branch_id IS NULL THEN
      skipped:='پایانهٔ مشترک میان شعبه‌ها خودکار تسویه نمی‌شود'; RETURN NEXT; CONTINUE;
    END IF;
    period_to:=least(p_today-a.settlement_days,p_today-1);
    SELECT array_agg(x.id),min(x.day),sum(x.signed_amount) INTO ids,period_from,gross FROM (
      SELECT p.id,platform.business_date(p.occurred_at) AS day,
        CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END AS signed_amount
      FROM treasury.payment p
      WHERE p.account_id=a.id AND p.status='succeeded' AND p.settlement_id IS NULL AND p.settled_at IS NULL
        AND platform.business_date(p.occurred_at)<=period_to
        AND treasury.deposit_eligible(p,a)
      ORDER BY p.id FOR UPDATE OF p
    ) x;
    IF ids IS NULL THEN CONTINUE; END IF;
    fee:=round(gross*a.fee_percent/100); net:=gross-fee;
    IF net<=0 THEN skipped:='خالص صفر یا منفی است و به دورهٔ بعد می‌ماند.'; RETURN NEXT; CONTINUE; END IF;
    IF NOT EXISTS (SELECT FROM treasury.account b WHERE b.id=a.settlement_account_id AND b.kind='bank'
      AND b.is_active AND (b.branch_id IS NULL OR b.branch_id=a.branch_id)
      AND b.ledger_account_code<>a.ledger_account_code) THEN
      skipped:='حساب مقصد پایانه معتبر نیست.'; RETURN NEXT; CONTINUE;
    END IF;
    INSERT INTO treasury.settlement(branch_id,source_account_id,bank_account_id,period_from,period_to,
        gross_amount,fee_amount,net_amount,bank_reported_amount,requires_deposit,created_by)
      VALUES (a.branch_id,a.id,a.settlement_account_id,period_from,period_to,gross,fee,net,0,true,p_user)
      RETURNING id INTO batch;
    UPDATE treasury.payment SET settlement_id=batch WHERE id=ANY(ids);
    settlement_id:=batch;
    PERFORM platform.audit('settlement.prepare','treasury_settlement',batch::text,
      jsonb_build_object('expected',net,'fee',fee,'payments',cardinality(ids)),p_user,NULL);
    RETURN NEXT;
  END LOOP;
END $$;


--
-- Name: protect_posted_cheque(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.protect_posted_cheque() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.status = 'draft' THEN RETURN NEW; END IF;
  IF NEW.amount    IS DISTINCT FROM OLD.amount
  OR NEW.due_on    IS DISTINCT FROM OLD.due_on
  OR NEW.issued_on IS DISTINCT FROM OLD.issued_on
  OR NEW.cheque_no IS DISTINCT FROM OLD.cheque_no
  OR NEW.direction IS DISTINCT FROM OLD.direction THEN
    RAISE EXCEPTION
      'چک % سند خورده است؛ مبلغ، تاریخ و شماره آن تغییر نمی‌کند. اصلاح فقط با ابطال و ثبت برگه جدید.',
      OLD.cheque_no;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: report_cash_reconciliation(date, date, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.report_cash_reconciliation(p_from date, p_to date, p_branch uuid DEFAULT NULL::uuid) RETURNS TABLE(shift_id uuid, branch_name text, user_name text, opened_at timestamp with time zone, closed_at timestamp with time zone, opening_cash platform.money, cash_sales platform.money, cash_refunds platform.money, cash_in platform.money, cash_out platform.money, expected_cash platform.money, counted_cash platform.money, variance platform.money, status text)
    LANGUAGE sql STABLE
    AS $$
  SELECT s.id, b.name, u.full_name, s.opened_at, s.closed_at, s.opening_cash,
         -- همان چهار جمعی که close_shift «انتظار» را از آن‌ها می‌سازد (۱۱۱).
         f.cash_in, f.cash_out, f.tx_in, f.tx_out,
         s.expected_cash, s.counted_cash, s.variance, s.status
    FROM sales.cash_shift s
    JOIN platform.branch     b ON b.id = s.branch_id
    JOIN identity.app_user   u ON u.id = s.user_id
    CROSS JOIN LATERAL sales.shift_cash_flows(s.id) f
   WHERE s.opened_at >= platform.business_day_start(p_from)
     AND s.opened_at <  platform.business_day_start(p_to + 1)
     AND (p_branch IS NULL OR s.branch_id = p_branch)
   ORDER BY s.opened_at DESC;
$$;


--
-- Name: FUNCTION report_cash_reconciliation(p_from date, p_to date, p_branch uuid); Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON FUNCTION treasury.report_cash_reconciliation(p_from date, p_to date, p_branch uuid) IS 'شمارش کشو در برابر آنچه باید باشد، شیفت به شیفت. عدد انتظار دوباره حساب نمی‌شود — همان است که close_shift نوشته.';


--
-- Name: route_shopino_payment(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.route_shopino_payment() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_branch uuid;
  v_gl text;
  v_account uuid;
  v_origin treasury.payment%ROWTYPE;
  v_return sales.sale_return%ROWTYPE;
  v_refunded numeric;
BEGIN
  IF TG_OP='UPDATE' AND (OLD.method_code='shopino' OR NEW.method_code='shopino') THEN
    IF (OLD.method_code,OLD.amount,OLD.direction,OLD.invoice_id,OLD.return_id,OLD.account_id,OLD.client_event_id,OLD.refund_origin_id)
       IS DISTINCT FROM
       (NEW.method_code,NEW.amount,NEW.direction,NEW.invoice_id,NEW.return_id,NEW.account_id,NEW.client_event_id,NEW.refund_origin_id) THEN
      RAISE EXCEPTION 'هویت پرداخت شاپینو قابل تغییر نیست';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.method_code<>'shopino' THEN
    IF NEW.account_id IS NOT NULL AND EXISTS (SELECT FROM treasury.account WHERE id=NEW.account_id AND marketplace_method='shopino') THEN
      RAISE EXCEPTION 'حساب شاپینو فقط برای پرداخت همین بازارگاه است';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.direction='in' THEN
    -- Only the website import opens this inbox row before recording the payment.
    SELECT i.branch_id INTO STRICT v_branch FROM sales.invoice i JOIN platform.inbox_message m
      ON m.source='api.web.order' AND m.event_id='woo-order:' || substr(NEW.client_event_id,5)
     AND m.payload->>'paymentMethod'='shopino' AND m.payload->>'branchId'=i.branch_id::text
     AND NEW.client_event_id='woo:' || (m.payload->>'externalId') AND m.result_ref IS NULL
     AND m.payload->>'actorId'=i.created_by::text
     WHERE i.id=NEW.invoice_id AND i.channel='web';
    SELECT account_code INTO STRICT v_gl FROM ledger.posting_rule
      WHERE event_type='sale_shift' AND side='debit' AND leg='gateway_clearing' AND is_active;
    SELECT id INTO v_account FROM treasury.account WHERE branch_id=v_branch AND marketplace_method='shopino';
    IF v_account IS NULL THEN
      INSERT INTO treasury.account(code,name,kind,branch_id,ledger_account_code,marketplace_method)
        VALUES ('SHOPINO-'||v_branch,'مطالبات از شاپینو','gateway',v_branch,v_gl,'shopino')
        ON CONFLICT (branch_id,marketplace_method) WHERE marketplace_method IS NOT NULL DO NOTHING;
    END IF;
    SELECT id INTO STRICT v_account FROM treasury.account WHERE branch_id=v_branch
      AND marketplace_method='shopino' AND is_active AND ledger_account_code=v_gl;
  ELSE
    SELECT * INTO STRICT v_return FROM sales.sale_return WHERE id=NEW.return_id;
    -- A Woo invoice has one incoming payment. Follow an explicit origin for
    -- exchange/split refunds. Serialize partial refunds on that payment.
    SELECT p.* INTO STRICT v_origin FROM treasury.payment p
      JOIN sales.exchange_ancestors(v_return.invoice_id) a ON a.invoice_id=p.invoice_id
      WHERE p.method_code='shopino' AND p.direction='in' AND p.status IN ('succeeded','settled','reconciled')
        AND (coalesce(NEW.refund_origin_id,v_return.refund_payment_id) IS NULL
             OR p.id=coalesce(NEW.refund_origin_id,v_return.refund_payment_id))
      FOR UPDATE OF p;
    SELECT coalesce(sum(amount),0) INTO v_refunded FROM treasury.payment
      WHERE refund_origin_id=v_origin.id AND direction='out' AND status IN ('succeeded','settled','reconciled');
    IF NEW.amount+v_refunded>v_origin.amount THEN RAISE EXCEPTION 'بازپرداخت از ماندهٔ دریافت شاپینو بیشتر است'; END IF;
    v_account:=v_origin.account_id;
    NEW.refund_origin_id:=v_origin.id;
  END IF;
  IF v_account IS NULL OR (NEW.account_id IS NOT NULL AND NEW.account_id<>v_account) THEN
    RAISE EXCEPTION 'حساب مطالبات شاپینو با پرداخت تطبیق ندارد';
  END IF;
  NEW.account_id:=v_account;
  RETURN NEW;
END $$;


--
-- Name: set_device_driver(uuid, text, jsonb, text, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.set_device_driver(p_account uuid, p_driver text, p_config jsonb DEFAULT '{}'::jsonb, p_reason text DEFAULT NULL::text, p_user uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE v_kind text; v_impl boolean; v_before jsonb;
BEGIN
  SELECT kind, jsonb_build_object('driver_code', driver_code, 'driver_config', driver_config)
    INTO v_kind, v_before
    FROM treasury.account WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'حساب خزانه یافت نشد.'; END IF;
  IF v_kind NOT IN ('card_terminal','gateway') THEN
    RAISE EXCEPTION 'فقط کارت‌خوان و درگاه پرداخت درایور دارند.';
  END IF;

  IF p_driver IS NOT NULL THEN
    SELECT is_implemented INTO v_impl
      FROM platform.device_driver WHERE code = p_driver AND is_active;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'درایور «%» تعریف نشده یا غیرفعال است.', p_driver;
    END IF;
    -- ⚠️ نگهبان اصلی. بدون این، مالک یک درایور تازه ثبت می‌کرد،
    --    پایانه را به آن وصل می‌کرد، و اولین پرداخت واقعی در سکوت
    --    شکست می‌خورد — یا بدتر، معلق می‌ماند و پول مشتری بلاتکلیف.
    IF NOT v_impl THEN
      RAISE EXCEPTION 'درایور «%» هنوز در نرم‌افزار پیاده نشده است. مستنداتش ثبت شده ولی کدش نوشته نشده.', p_driver;
    END IF;
  END IF;

  -- ⚠️ راز در `driver_config` نمی‌نشیند. این مقدار در `audit_log`
  --    می‌رود و صفحه تنظیمات نشانش می‌دهد.
  IF p_config ?| array['password','secret','api_key','apiKey','token','pin','key'] THEN
    RAISE EXCEPTION 'راز در تنظیمات دستگاه ذخیره نمی‌شود. کلید و رمز از متغیر محیطی می‌آیند.';
  END IF;

  UPDATE treasury.account
     SET driver_code = p_driver, driver_config = coalesce(p_config, '{}'::jsonb)
   WHERE id = p_account;

  PERFORM platform.audit('treasury.set_driver', 'treasury_account', p_account::text,
    jsonb_build_object('driver_code', p_driver, 'driver_config', p_config),
    p_user, p_reason, v_before);
END $$;


--
-- Name: FUNCTION set_device_driver(p_account uuid, p_driver text, p_config jsonb, p_reason text, p_user uuid); Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON FUNCTION treasury.set_device_driver(p_account uuid, p_driver text, p_config jsonb, p_reason text, p_user uuid) IS 'اتصال یک پایانه به یک درایور. درایورِ پیاده‌نشده رد می‌شود، و راز در config نمی‌نشیند.';


--
-- Name: set_settlement_terms(uuid, smallint, numeric, text, uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.set_settlement_terms(p_account uuid, p_settlement_days smallint, p_fee_percent numeric, p_reason text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid) RETURNS treasury.account
    LANGUAGE plpgsql
    AS $$
DECLARE
  a       treasury.account;
  v_actor uuid;
BEGIN
  v_actor := coalesce(p_actor, platform.current_actor());
  IF v_actor IS NULL THEN
    RAISE EXCEPTION
      'تغییر شرایط تسویه بدون کاربر عامل مجاز نیست. platform.set_actor() فراخوانی نشده است.';
  END IF;

  SELECT * INTO a FROM treasury.account WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'حساب خزانه % یافت نشد', p_account;
  END IF;

  -- فقط پایانه و درگاه تسویه می‌شوند. صندوق و حساب بانکی دوره تسویه
  -- ندارند و کارمزدشان معنا ندارد؛ قید `only_terminals_settle` هم
  -- همین را می‌گوید.
  IF a.kind NOT IN ('card_terminal','gateway') THEN
    RAISE EXCEPTION
      'حساب «%» از نوع «%» است و شرایط تسویه ندارد. فقط کارت‌خوان و درگاه.',
      a.name, a.kind;
  END IF;

  IF p_settlement_days IS NULL OR p_settlement_days < 0 OR p_settlement_days > 90 THEN
    RAISE EXCEPTION 'دوره تسویه باید بین ۰ و ۹۰ روز باشد (دریافت‌شده: %).', p_settlement_days;
  END IF;

  -- سقف ۱۰٪ سخاوتمندانه است: کارمزد واقعی کارت‌خوان در ایران کسری از
  -- درصد است. عددی مثل ۱۵ تقریباً همیشه یعنی کسی درصد و مبلغ را
  -- اشتباه گرفته — و آن اشتباه مستقیم در سند تسویه ضرب می‌شود.
  IF p_fee_percent IS NULL OR p_fee_percent < 0 OR p_fee_percent > 10 THEN
    RAISE EXCEPTION 'نرخ کارمزد باید بین ۰ و ۱۰ درصد باشد (دریافت‌شده: %).', p_fee_percent;
  END IF;

  IF a.settlement_days = p_settlement_days AND a.fee_percent = p_fee_percent THEN
    RETURN a;                          -- بدون تغییر، بدون لاگ
  END IF;

  PERFORM platform.audit(
    'treasury.settlement_terms', 'treasury_account', a.code,
    jsonb_build_object('settlement_days', p_settlement_days, 'fee_percent', p_fee_percent),
    v_actor, p_reason,
    jsonb_build_object('settlement_days', a.settlement_days, 'fee_percent', a.fee_percent));

  PERFORM set_config('labelmod.settlement_write', 'on', true);
  UPDATE treasury.account
     SET settlement_days = p_settlement_days,
         fee_percent     = p_fee_percent
   WHERE id = p_account
   RETURNING * INTO a;
  PERFORM set_config('labelmod.settlement_write', '', true);

  RETURN a;
END $$;


--
-- Name: FUNCTION set_settlement_terms(p_account uuid, p_settlement_days smallint, p_fee_percent numeric, p_reason text, p_actor uuid); Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON FUNCTION treasury.set_settlement_terms(p_account uuid, p_settlement_days smallint, p_fee_percent numeric, p_reason text, p_actor uuid) IS 'تنها مسیر تغییر دوره تسویه و نرخ کارمزد: اعتبارسنجی بازه، ردّ حسابرسی، مهر کاربر عامل.';


--
-- Name: settlement_terms_guard(); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.settlement_terms_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF (NEW.fee_percent IS DISTINCT FROM OLD.fee_percent
      OR NEW.settlement_days IS DISTINCT FROM OLD.settlement_days)
     AND coalesce(current_setting('labelmod.settlement_write', true), '') <> 'on' THEN
    RAISE EXCEPTION
      'کارمزد و دوره تسویه حساب «%» فقط از treasury.set_settlement_terms() عوض می‌شوند.',
      OLD.code;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: snappay_account(uuid); Type: FUNCTION; Schema: treasury; Owner: -
--

CREATE FUNCTION treasury.snappay_account(p_branch uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE sql STABLE
    AS $$
  SELECT a.id FROM treasury.account a
  JOIN ledger.account l ON l.code=a.ledger_account_code AND l.is_active AND l.is_postable
  JOIN treasury.account bank ON bank.id=a.settlement_account_id AND bank.kind='bank' AND bank.is_active
  WHERE a.id::text=platform.setting_text('payment.snappay_account_id','')
    AND a.kind='gateway' AND a.is_active
    AND (p_branch IS NULL OR a.branch_id IS NULL OR a.branch_id=p_branch)
    AND (bank.branch_id IS NULL OR a.branch_id=bank.branch_id)
    AND EXISTS (SELECT 1 FROM ledger.posting_rule r WHERE r.event_type='sale_shift'
      AND r.leg='gateway_clearing' AND r.side='debit' AND r.is_active AND r.account_code=l.code)
$$;


--
-- Name: attribute_term; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.attribute_term (
    kind text NOT NULL,
    label text NOT NULL,
    normalized text GENERATED ALWAYS AS (lower(translate(label, 'يك'::text, 'یک'::text))) STORED NOT NULL,
    CONSTRAINT attribute_term_kind_check CHECK ((kind = ANY (ARRAY['color'::text, 'size'::text]))),
    CONSTRAINT attribute_term_label_check CHECK (((label = btrim(label)) AND ((length(label) >= 1) AND (length(label) <= 64))))
);


--
-- Name: brand; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.brand (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    name text NOT NULL
);


--
-- Name: category; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.category (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    parent_id uuid,
    name text NOT NULL,
    path text NOT NULL
);


--
-- Name: price; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.price (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    variation_id uuid NOT NULL,
    price_list text DEFAULT 'default'::text NOT NULL,
    amount platform.money NOT NULL,
    kind text DEFAULT 'regular'::text NOT NULL,
    reason text,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    valid_to timestamp with time zone,
    created_by uuid,
    CONSTRAINT price_amount_check CHECK (((amount)::numeric >= (0)::numeric)),
    CONSTRAINT price_check CHECK (((valid_to IS NULL) OR (valid_to > valid_from))),
    CONSTRAINT price_kind_check CHECK ((kind = ANY (ARRAY['regular'::text, 'markdown'::text, 'promo'::text])))
);


--
-- Name: current_price; Type: VIEW; Schema: catalog; Owner: -
--

CREATE VIEW catalog.current_price AS
 SELECT variation_id,
    price_list,
    amount,
    kind,
    valid_from,
    id AS price_id
   FROM catalog.price p
  WHERE (valid_to IS NULL);


--
-- Name: VIEW current_price; Type: COMMENT; Schema: catalog; Owner: -
--

COMMENT ON VIEW catalog.current_price IS 'قیمت باز هر تنوع. برای «قیمت در تاریخ X» از خودِ catalog.price با بازه استفاده کنید.';


--
-- Name: product; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.product (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    code text NOT NULL,
    name_internal text NOT NULL,
    name_web text,
    brand_id uuid,
    category_id uuid,
    season text,
    collection text,
    fabric text,
    fit text,
    origin_country text,
    tax_rate_code text DEFAULT 'standard'::text NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    CONSTRAINT product_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);


--
-- Name: COLUMN product.status; Type: COMMENT; Schema: catalog; Owner: -
--

COMMENT ON COLUMN catalog.product.status IS 'archived یعنی دیگر خریده و فروخته نمی‌شود؛ حذف نیست — تاریخچه سر جایش می‌ماند.';


--
-- Name: product_code_seq; Type: SEQUENCE; Schema: catalog; Owner: -
--

CREATE SEQUENCE catalog.product_code_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: season; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.season (
    code text NOT NULL,
    label text NOT NULL,
    climate text NOT NULL,
    sort_order smallint DEFAULT 100 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    CONSTRAINT season_climate_check CHECK ((climate = ANY (ARRAY['warm'::text, 'cold'::text, 'all'::text])))
);


--
-- Name: TABLE season; Type: COMMENT; Schema: catalog; Owner: -
--

COMMENT ON TABLE catalog.season IS 'فصل‌های مجاز کالا با تفکیک گرم/سرد. افزودن فصل یک INSERT است، نه مهاجرت.';


--
-- Name: variation; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.variation (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    product_id uuid NOT NULL,
    color text,
    size text,
    sku text NOT NULL,
    barcode text,
    qr_token text,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT variation_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'preorder'::text, 'archived'::text])))
);


--
-- Name: variation_measure; Type: TABLE; Schema: catalog; Owner: -
--

CREATE TABLE catalog.variation_measure (
    variation_id uuid NOT NULL,
    key text NOT NULL,
    value_cm numeric(6,1) NOT NULL
);


--
-- Name: api_client; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.api_client (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    name text NOT NULL,
    user_id uuid NOT NULL,
    key_hash text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by uuid,
    last_used_at timestamp with time zone,
    note text,
    CONSTRAINT api_client_key_hash_check CHECK ((key_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: TABLE api_client; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.api_client IS 'کلاینت ماشینی (افزونه ووکامرس و مانند آن). مجوزش از کاربر پشتی می‌آید، نه از خودش.';


--
-- Name: app_user; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.app_user (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    username text NOT NULL,
    full_name text NOT NULL,
    mobile text,
    password_hash text,
    pin_hash text,
    is_active boolean DEFAULT true NOT NULL,
    totp_secret text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: approval_request; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.approval_request (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    operation text NOT NULL,
    requested_by uuid NOT NULL,
    approved_by uuid,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_at timestamp with time zone,
    status text DEFAULT 'pending'::text NOT NULL,
    reason text NOT NULL,
    context jsonb,
    CONSTRAINT approval_request_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text]))),
    CONSTRAINT self_approval_forbidden CHECK (((approved_by IS NULL) OR (approved_by <> requested_by)))
);


--
-- Name: auth_attempt; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.auth_attempt (
    id bigint NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    kind text NOT NULL,
    username text,
    user_id uuid,
    device_id uuid,
    ip inet,
    succeeded boolean NOT NULL,
    failure_code text,
    CONSTRAINT auth_attempt_kind_check CHECK ((kind = ANY (ARRAY['password'::text, 'pin'::text, 'totp'::text, 'otp'::text, 'webauthn'::text])))
);


--
-- Name: auth_attempt_id_seq; Type: SEQUENCE; Schema: identity; Owner: -
--

CREATE SEQUENCE identity.auth_attempt_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: auth_attempt_id_seq; Type: SEQUENCE OWNED BY; Schema: identity; Owner: -
--

ALTER SEQUENCE identity.auth_attempt_id_seq OWNED BY identity.auth_attempt.id;


--
-- Name: device; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.device (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    fingerprint text NOT NULL,
    label text NOT NULL,
    kind text DEFAULT 'other'::text NOT NULL,
    branch_id uuid,
    is_approved boolean DEFAULT false NOT NULL,
    approved_by uuid,
    approved_at timestamp with time zone,
    last_seen_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    secret_hash text,
    enrolled_at timestamp with time zone,
    CONSTRAINT device_approval_shape CHECK ((is_approved = ((approved_by IS NOT NULL) AND (approved_at IS NOT NULL)))),
    CONSTRAINT device_enrollment_needs_approval CHECK (((secret_hash IS NULL) OR is_approved)),
    CONSTRAINT device_enrollment_shape CHECK (((secret_hash IS NULL) = (enrolled_at IS NULL))),
    CONSTRAINT device_kind_check CHECK ((kind = ANY (ARRAY['pos'::text, 'desktop'::text, 'mobile'::text, 'other'::text]))),
    CONSTRAINT device_secret_hash_check CHECK ((secret_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: COLUMN device.secret_hash; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON COLUMN identity.device.secret_hash IS 'SHA-256 راز ثبت‌نام دستگاه. خودِ راز فقط یک بار به دستگاه داده می‌شود و ذخیره نمی‌شود.';


--
-- Name: session; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.session (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    token_hash text NOT NULL,
    user_id uuid NOT NULL,
    device_id uuid,
    subject text DEFAULT 'staff'::text NOT NULL,
    auth_method text NOT NULL,
    ip inet,
    user_agent text,
    issued_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    locked_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoke_reason text,
    pin_unlocked boolean DEFAULT false NOT NULL,
    CONSTRAINT session_auth_method_check CHECK ((auth_method = ANY (ARRAY['password'::text, 'totp'::text, 'webauthn'::text, 'otp'::text]))),
    CONSTRAINT session_expiry_after_issue CHECK ((expires_at > issued_at)),
    CONSTRAINT session_subject_check CHECK ((subject = ANY (ARRAY['staff'::text, 'customer'::text]))),
    CONSTRAINT session_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: COLUMN session.token_hash; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON COLUMN identity.session.token_hash IS 'SHA-256 توکن ۳۲ بایتی. خودِ توکن هرگز ذخیره نمی‌شود و فقط یک بار به کلاینت داده می‌شود.';


--
-- Name: COLUMN session.pin_unlocked; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON COLUMN identity.session.pin_unlocked IS 'نشست با PIN باز شده و «ارتقایافته» نیست. identity.can عملیات فهرست auth.pin_forbidden_operations را رویش می‌بندد.';


--
-- Name: branch; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.branch (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    is_active boolean DEFAULT true NOT NULL
);


--
-- Name: device_overview; Type: VIEW; Schema: identity; Owner: -
--

CREATE VIEW identity.device_overview AS
 SELECT d.id,
    d.fingerprint,
    d.label,
    d.kind,
    d.branch_id,
    b.name AS branch_name,
    d.is_approved,
    d.approved_at,
    d.approved_by,
    u.full_name AS approved_by_name,
    (d.secret_hash IS NOT NULL) AS enrolled,
    d.enrolled_at,
    d.last_seen_at,
    d.created_at,
    (( SELECT count(*) AS count
           FROM identity.session s
          WHERE ((s.device_id = d.id) AND (s.revoked_at IS NULL) AND (s.expires_at > now()))))::integer AS active_sessions
   FROM ((identity.device d
     LEFT JOIN platform.branch b ON ((b.id = d.branch_id)))
     LEFT JOIN identity.app_user u ON ((u.id = d.approved_by)));


--
-- Name: VIEW device_overview; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON VIEW identity.device_overview IS 'دستگاه‌ها برای صفحه مدیریت. secret_hash عمداً اینجا نیست — یک راز است.';


--
-- Name: device_trust; Type: VIEW; Schema: identity; Owner: -
--

CREATE VIEW identity.device_trust AS
 SELECT d.id,
    d.fingerprint,
    d.label,
    d.kind,
    d.branch_id,
    d.is_approved,
    (d.secret_hash IS NOT NULL) AS is_enrolled,
    d.approved_at,
    d.enrolled_at,
    d.last_seen_at,
    u.full_name AS approved_by_name,
    ( SELECT count(*) AS count
           FROM identity.session s
          WHERE ((s.device_id = d.id) AND (s.revoked_at IS NULL) AND (s.expires_at > now()))) AS active_sessions,
        CASE
            WHEN (NOT d.is_approved) THEN 'ثبت‌نشده — فقط ورود کامل'::text
            WHEN (d.secret_hash IS NULL) THEN 'تأییدشده — منتظر اولین ورود کامل'::text
            ELSE 'ثبت‌نام‌شده — PIN فعال'::text
        END AS trust_state
   FROM (identity.device d
     LEFT JOIN identity.app_user u ON ((u.id = d.approved_by)));


--
-- Name: pending_login; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.pending_login (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    token_hash text NOT NULL,
    user_id uuid NOT NULL,
    device_id uuid,
    ip inet,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE pending_login; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.pending_login IS 'رمز درست بود، عامل دوم نه. هیچ مسیری را باز نمی‌کند — فقط پل مرحله دوم است.';


--
-- Name: role; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.role (
    code text NOT NULL,
    name text NOT NULL
);


--
-- Name: permission_matrix; Type: VIEW; Schema: identity; Owner: -
--

CREATE VIEW identity.permission_matrix AS
 SELECT r.code AS role_code,
    r.name AS role_name,
    o.operation,
    COALESCE(p.allowed, false) AS allowed,
    p.max_amount,
    p.max_percent,
    p.needs_approval_from,
    (p.role_code IS NOT NULL) AS has_rule
   FROM ((identity.role r
     CROSS JOIN ( SELECT DISTINCT permission_rule.operation
           FROM identity.permission_rule) o)
     LEFT JOIN identity.permission_rule p ON (((p.role_code = r.code) AND (p.operation = o.operation))));


--
-- Name: recovery_code; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.recovery_code (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    user_id uuid NOT NULL,
    code_hash text NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE recovery_code; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.recovery_code IS 'کد بازیابی یک‌بارمصرف، SHA-256 شده. متن خام فقط یک بار در لحظه ساخت دیده می‌شود.';


--
-- Name: sms_challenge; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.sms_challenge (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    user_id uuid NOT NULL,
    purpose text NOT NULL,
    binding_hash text NOT NULL,
    mobile text NOT NULL,
    ip inet NOT NULL,
    code_hash text NOT NULL,
    encrypted_code jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '00:02:00'::interval) NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    sent_at timestamp with time zone,
    used_at timestamp with time zone,
    CONSTRAINT sms_challenge_attempts_check CHECK (((attempts >= 0) AND (attempts <= 3))),
    CONSTRAINT sms_challenge_binding_hash_check CHECK ((binding_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT sms_challenge_code_hash_check CHECK ((code_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT sms_challenge_mobile_check CHECK ((mobile ~ '^09[0-9]{9}$'::text)),
    CONSTRAINT sms_challenge_purpose_check CHECK ((purpose = ANY (ARRAY['enroll'::text, 'login'::text])))
);


--
-- Name: sms_factor; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.sms_factor (
    user_id uuid NOT NULL,
    mobile text NOT NULL,
    verified_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sms_factor_mobile_check CHECK ((mobile ~ '^09[0-9]{9}$'::text))
);


--
-- Name: staff_bonus; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.staff_bonus (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    owner_id uuid NOT NULL,
    branch_id uuid,
    origin text NOT NULL,
    amount platform.money NOT NULL,
    reason text NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT staff_bonus_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT staff_bonus_origin_check CHECK ((origin = ANY (ARRAY['request'::text, 'award'::text]))),
    CONSTRAINT staff_bonus_origin_shape CHECK ((((origin = 'request'::text) AND (created_by = owner_id)) OR ((origin = 'award'::text) AND (created_by <> owner_id)))),
    CONSTRAINT staff_bonus_reason_check CHECK (((btrim(reason) <> ''::text) AND (length(reason) <= 500)))
);


--
-- Name: TABLE staff_bonus; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.staff_bonus IS 'دفتر پاداش پرسنل — فقط ثبت، بی اثر مالی. request = درخواست کارمند، award = اعطای مستقیم مدیر. فقط درج‌شدنی.';


--
-- Name: staff_bonus_decision; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.staff_bonus_decision (
    bonus_id uuid NOT NULL,
    decision text NOT NULL,
    note text,
    actor_id uuid NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT staff_bonus_decision_decision_check CHECK ((decision = ANY (ARRAY['approved'::text, 'rejected'::text]))),
    CONSTRAINT staff_bonus_decision_note_check CHECK (((note IS NULL) OR ((btrim(note) <> ''::text) AND (length(note) <= 500)))),
    CONSTRAINT staff_bonus_reject_needs_note CHECK (((decision = 'approved'::text) OR (note IS NOT NULL)))
);


--
-- Name: TABLE staff_bonus_decision; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.staff_bonus_decision IS 'تصمیم یکتای مدیر روی درخواست پاداش؛ رد دلیل اجباری دارد. فقط درج‌شدنی.';


--
-- Name: staff_bonus_settlement; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.staff_bonus_settlement (
    bonus_id uuid NOT NULL,
    batch_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    note text NOT NULL,
    CONSTRAINT staff_bonus_settlement_note_check CHECK (((btrim(note) <> ''::text) AND (length(note) <= 500)))
);


--
-- Name: TABLE staff_bonus_settlement; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.staff_bonus_settlement IS 'تسویهٔ دفتر پاداش — فقط وضعیت، نه پرداخت. فقط درج‌شدنی.';


--
-- Name: staff_bonus_current; Type: VIEW; Schema: identity; Owner: -
--

CREATE VIEW identity.staff_bonus_current AS
 SELECT b.id,
    b.owner_id,
    b.branch_id,
    b.origin,
    b.amount,
    b.reason,
    b.created_by,
    b.created_at,
        CASE
            WHEN (s.bonus_id IS NOT NULL) THEN 'settled'::text
            WHEN ((b.origin = 'award'::text) OR (d.decision = 'approved'::text)) THEN 'approved'::text
            WHEN (d.decision = 'rejected'::text) THEN 'rejected'::text
            ELSE 'pending'::text
        END AS status,
        CASE
            WHEN (b.origin = 'award'::text) THEN b.created_by
            ELSE d.actor_id
        END AS decided_by,
        CASE
            WHEN (b.origin = 'award'::text) THEN b.created_at
            ELSE d.at
        END AS decided_at,
    d.note AS decision_note,
    s.at AS settled_at,
    s.actor_id AS settled_by,
    s.batch_id AS settlement_batch_id,
    s.note AS settlement_note
   FROM ((identity.staff_bonus b
     LEFT JOIN identity.staff_bonus_decision d ON ((d.bonus_id = b.id)))
     LEFT JOIN identity.staff_bonus_settlement s ON ((s.bonus_id = b.id)));


--
-- Name: staff_withdrawal; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.staff_withdrawal (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    owner_id uuid NOT NULL,
    branch_id uuid,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);


--
-- Name: TABLE staff_withdrawal; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.staff_withdrawal IS 'دفتر برداشت پرسنل — فقط ثبت، بی اثر مالی. مالک و زمان از سرور؛ فقط درج‌شدنی.';


--
-- Name: COLUMN staff_withdrawal.branch_id; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON COLUMN identity.staff_withdrawal.branch_id IS 'شعبهٔ مالک در لحظهٔ ثبت؛ NULL یعنی سراسری (فقط مدیر همهٔ شعب می‌بیند).';


--
-- Name: staff_withdrawal_revision; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.staff_withdrawal_revision (
    withdrawal_id uuid NOT NULL,
    version integer NOT NULL,
    amount platform.money NOT NULL,
    reason text NOT NULL,
    note text,
    actor_id uuid NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT staff_withdrawal_revision_amount_check CHECK (((amount)::numeric >= (0)::numeric)),
    CONSTRAINT staff_withdrawal_revision_note_check CHECK (((note IS NULL) OR ((btrim(note) <> ''::text) AND (length(note) <= 500)))),
    CONSTRAINT staff_withdrawal_revision_reason_check CHECK (((btrim(reason) <> ''::text) AND (length(reason) <= 500))),
    CONSTRAINT staff_withdrawal_revision_shape CHECK ((((version = 1) AND (note IS NULL) AND ((amount)::numeric > (0)::numeric)) OR ((version > 1) AND (note IS NOT NULL)))),
    CONSTRAINT staff_withdrawal_revision_version_check CHECK ((version >= 1))
);


--
-- Name: TABLE staff_withdrawal_revision; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.staff_withdrawal_revision IS 'نسخه‌های هر ثبت برداشت. ۱ = ثبت مالک (مبلغ مثبت)، ۲.. = اصلاح مدیر (صفر مجاز، دلیل اجباری). فقط درج‌شدنی.';


--
-- Name: staff_withdrawal_settlement; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.staff_withdrawal_settlement (
    withdrawal_id uuid NOT NULL,
    version integer NOT NULL,
    batch_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    note text NOT NULL,
    CONSTRAINT staff_withdrawal_settlement_note_check CHECK (((btrim(note) <> ''::text) AND (length(note) <= 500)))
);


--
-- Name: staff_withdrawal_current; Type: VIEW; Schema: identity; Owner: -
--

CREATE VIEW identity.staff_withdrawal_current AS
 SELECT w.id,
    w.owner_id,
    w.branch_id,
    w.created_at,
    r.version,
    r.amount,
    r.reason,
    r.note AS last_note,
        CASE
            WHEN (r.version > 1) THEN r.at
            ELSE NULL::timestamp with time zone
        END AS corrected_at,
        CASE
            WHEN (r.version > 1) THEN r.actor_id
            ELSE NULL::uuid
        END AS corrected_by,
    s.at AS settled_at,
    s.actor_id AS settled_by,
    s.batch_id AS settlement_batch_id
   FROM ((identity.staff_withdrawal w
     JOIN LATERAL ( SELECT x.withdrawal_id,
            x.version,
            x.amount,
            x.reason,
            x.note,
            x.actor_id,
            x.at
           FROM identity.staff_withdrawal_revision x
          WHERE (x.withdrawal_id = w.id)
          ORDER BY x.version DESC
         LIMIT 1) r ON (true))
     LEFT JOIN identity.staff_withdrawal_settlement s ON (((s.withdrawal_id = w.id) AND (s.version = r.version))));


--
-- Name: totp_enrollment; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.totp_enrollment (
    user_id uuid NOT NULL,
    secret text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE totp_enrollment; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.totp_enrollment IS 'راز TOTP در جریان ثبت‌نام — تا تأیید نشود به app_user.totp_secret منتقل نمی‌شود.';


--
-- Name: user_role; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.user_role (
    user_id uuid NOT NULL,
    role_code text NOT NULL,
    branch_id uuid
);


--
-- Name: webauthn_challenge; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.webauthn_challenge (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    user_id uuid NOT NULL,
    challenge text NOT NULL,
    kind text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webauthn_challenge_kind_check CHECK ((kind = ANY (ARRAY['register'::text, 'login'::text])))
);


--
-- Name: webauthn_credential; Type: TABLE; Schema: identity; Owner: -
--

CREATE TABLE identity.webauthn_credential (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    user_id uuid NOT NULL,
    credential_id text NOT NULL,
    public_key text NOT NULL,
    counter bigint DEFAULT 0 NOT NULL,
    transports text[],
    device_type text,
    backed_up boolean DEFAULT false NOT NULL,
    name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone
);


--
-- Name: TABLE webauthn_credential; Type: COMMENT; Schema: identity; Owner: -
--

COMMENT ON TABLE identity.webauthn_credential IS 'کلید عمومی WebAuthn. شمارنده باید صعودی بماند؛ نزولش نشانه Clone شدن کلید است.';


--
-- Name: stock_balance; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.stock_balance (
    variation_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    on_hand platform.qty DEFAULT 0 NOT NULL,
    reserved platform.qty DEFAULT 0 NOT NULL,
    total_value platform.money DEFAULT 0 NOT NULL,
    row_version bigint DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT stock_balance_reserved_check CHECK (((reserved)::numeric >= (0)::numeric)),
    CONSTRAINT value_sign_matches_qty CHECK (((((on_hand)::numeric = (0)::numeric) AND ((total_value)::numeric = (0)::numeric)) OR (((on_hand)::numeric > (0)::numeric) AND ((total_value)::numeric >= (0)::numeric)) OR ((on_hand)::numeric < (0)::numeric)))
);


--
-- Name: stock_movement; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.stock_movement (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    variation_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    unit_cost platform.money DEFAULT 0 NOT NULL,
    value_delta platform.money NOT NULL,
    kind text NOT NULL,
    ref_type text,
    ref_id uuid,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid,
    note text,
    CONSTRAINT stock_movement_kind_check CHECK ((kind = ANY (ARRAY['opening'::text, 'purchase_receipt'::text, 'purchase_return'::text, 'sale'::text, 'sale_return'::text, 'transfer_in'::text, 'transfer_out'::text, 'count_adjust'::text, 'defective'::text, 'lost'::text, 'correction'::text, 'revaluation'::text]))),
    CONSTRAINT stock_movement_qty_check CHECK (((((qty)::numeric <> (0)::numeric) AND (kind <> 'revaluation'::text)) OR (((qty)::numeric = (0)::numeric) AND (kind = 'revaluation'::text)))),
    CONSTRAINT stock_movement_ref_required CHECK (((kind = 'opening'::text) OR ((ref_type IS NOT NULL) AND (ref_id IS NOT NULL)))),
    CONSTRAINT stock_movement_unit_cost_check CHECK (((unit_cost)::numeric >= (0)::numeric))
);


--
-- Name: CONSTRAINT stock_movement_qty_check ON stock_movement; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON CONSTRAINT stock_movement_qty_check ON inventory.stock_movement IS 'تعداد صفر فقط برای تجدید ارزیابی — تنها حرکتی که ارزش را عوض می‌کند و تعداد را نه.';


--
-- Name: CONSTRAINT stock_movement_ref_required ON stock_movement; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON CONSTRAINT stock_movement_ref_required ON inventory.stock_movement IS 'معیار پذیرش ۲: هر حرکت انبار سند مرجع دارد. تنها استثنا «opening» است — واردات اولیه خودش مبدأ است و سند افتتاحیه پس از حرکت‌ها ساخته می‌شود.';


--
-- Name: balance_check; Type: VIEW; Schema: inventory; Owner: -
--

CREATE VIEW inventory.balance_check AS
 SELECT b.variation_id,
    b.warehouse_id,
    b.on_hand AS projected_qty,
    COALESCE(m.qty, (0)::numeric) AS movement_qty,
    b.total_value AS projected_value,
    COALESCE(m.val, (0)::numeric) AS movement_value,
    ((b.on_hand)::numeric - COALESCE(m.qty, (0)::numeric)) AS qty_diff,
    ((b.total_value)::numeric - COALESCE(m.val, (0)::numeric)) AS value_diff
   FROM (inventory.stock_balance b
     LEFT JOIN ( SELECT stock_movement.variation_id,
            stock_movement.warehouse_id,
            sum((stock_movement.qty)::numeric) AS qty,
            sum((stock_movement.value_delta)::numeric) AS val
           FROM inventory.stock_movement
          GROUP BY stock_movement.variation_id, stock_movement.warehouse_id) m ON (((m.variation_id = b.variation_id) AND (m.warehouse_id = b.warehouse_id))));


--
-- Name: cost_layer; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.cost_layer (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    variation_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    unit_cost platform.money NOT NULL,
    qty_in platform.qty NOT NULL,
    qty_left platform.qty NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    movement_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cost_layer_check CHECK (((qty_left)::numeric <= (qty_in)::numeric)),
    CONSTRAINT cost_layer_qty_in_check CHECK (((qty_in)::numeric > (0)::numeric)),
    CONSTRAINT cost_layer_qty_left_check CHECK (((qty_left)::numeric >= (0)::numeric)),
    CONSTRAINT cost_layer_unit_cost_check CHECK (((unit_cost)::numeric >= (0)::numeric))
);


--
-- Name: TABLE cost_layer; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON TABLE inventory.cost_layer IS 'لایه بهای تمام‌شده برای روش FIFO. هر ورود یک لایه؛ خروج از قدیمی‌ترین.';


--
-- Name: fifo_check; Type: VIEW; Schema: inventory; Owner: -
--

CREATE VIEW inventory.fifo_check AS
 SELECT b.variation_id,
    b.warehouse_id,
    b.on_hand,
    b.total_value,
    COALESCE(l.layer_qty, (0)::numeric) AS layer_qty,
    COALESCE(l.layer_value, (0)::numeric) AS layer_value,
    ((b.on_hand)::numeric - COALESCE(l.layer_qty, (0)::numeric)) AS qty_diff,
    ((b.total_value)::numeric - COALESCE(l.layer_value, (0)::numeric)) AS value_diff
   FROM (inventory.stock_balance b
     LEFT JOIN ( SELECT cost_layer.variation_id,
            cost_layer.warehouse_id,
            sum((cost_layer.qty_left)::numeric) AS layer_qty,
            sum(round(((cost_layer.qty_left)::numeric * (cost_layer.unit_cost)::numeric))) AS layer_value
           FROM inventory.cost_layer
          WHERE ((cost_layer.qty_left)::numeric > (0)::numeric)
          GROUP BY cost_layer.variation_id, cost_layer.warehouse_id) l ON (((l.variation_id = b.variation_id) AND (l.warehouse_id = b.warehouse_id))));


--
-- Name: journal_line; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.journal_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    entry_id uuid NOT NULL,
    line_no smallint NOT NULL,
    account_code text NOT NULL,
    cost_center text,
    party_type text,
    party_id uuid,
    debit platform.money DEFAULT 0 NOT NULL,
    credit platform.money DEFAULT 0 NOT NULL,
    description text,
    CONSTRAINT journal_line_credit_check CHECK (((credit)::numeric >= (0)::numeric)),
    CONSTRAINT journal_line_debit_check CHECK (((debit)::numeric >= (0)::numeric)),
    CONSTRAINT one_side_only CHECK ((((debit)::numeric = (0)::numeric) <> ((credit)::numeric = (0)::numeric)))
);


--
-- Name: posting_batch; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.posting_batch (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    branch_id uuid NOT NULL,
    kind text NOT NULL,
    shift_id uuid,
    channel text,
    business_date date NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    sale_entry_id uuid,
    cogs_entry_id uuid,
    posted_at timestamp with time zone,
    posted_by uuid,
    close_error_code text,
    close_attempted_at timestamp with time zone,
    CONSTRAINT batch_scope_shape CHECK ((((kind = 'shift'::text) AND (shift_id IS NOT NULL) AND (channel IS NULL)) OR ((kind = 'channel_day'::text) AND (shift_id IS NULL) AND (channel IS NOT NULL)))),
    CONSTRAINT posting_batch_kind_check CHECK ((kind = ANY (ARRAY['shift'::text, 'channel_day'::text]))),
    CONSTRAINT posting_batch_status_check CHECK ((status = ANY (ARRAY['open'::text, 'posted'::text])))
);


--
-- Name: ledger_check; Type: VIEW; Schema: inventory; Owner: -
--

CREATE VIEW inventory.ledger_check AS
 WITH acct AS (
         SELECT DISTINCT posting_rule.account_code
           FROM ledger.posting_rule
          WHERE ((posting_rule.leg = 'inventory'::text) AND posting_rule.is_active)
        ), book AS (
         SELECT COALESCE(sum(((l.debit)::numeric - (l.credit)::numeric)), (0)::numeric) AS value
           FROM ledger.journal_line l
          WHERE (l.account_code IN ( SELECT acct.account_code
                   FROM acct))
        ), pending AS (
         SELECT COALESCE(sum((i.cogs_amount)::numeric), (0)::numeric) AS value
           FROM (sales.invoice i
             JOIN ledger.posting_batch pb ON ((pb.id = i.posting_batch_id)))
          WHERE ((pb.status <> 'posted'::text) AND (i.status = ANY (ARRAY['finalized'::text, 'paid'::text, 'partially_returned'::text, 'returned'::text])))
        ), "real" AS (
         SELECT COALESCE(sum((stock_balance.total_value)::numeric), (0)::numeric) AS value
           FROM inventory.stock_balance
        )
 SELECT ( SELECT acct.account_code
           FROM acct
          ORDER BY acct.account_code
         LIMIT 1) AS account_code,
    b.value AS ledger_value,
    r.value AS stock_value,
    ((b.value - r.value) - p.value) AS diff,
    p.value AS unposted_cogs
   FROM ((book b
     CROSS JOIN "real" r)
     CROSS JOIN pending p);


--
-- Name: VIEW ledger_check; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON VIEW inventory.ledger_check IS 'Actual ledger and stock values; diff excludes explicitly identified unposted sales COGS, exposed separately for reconciliation.';


--
-- Name: warehouse; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.warehouse (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    branch_id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    kind text DEFAULT 'store'::text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    CONSTRAINT warehouse_kind_check CHECK ((kind = ANY (ARRAY['store'::text, 'stock'::text, 'defective'::text, 'transit'::text, 'outlet'::text])))
);


--
-- Name: COLUMN warehouse.kind; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON COLUMN inventory.warehouse.kind IS 'store قفسه · stock پشتیبان · defective معیوب · transit در راه · outlet حراجی تک‌سایز';


--
-- Name: outlet_stock; Type: VIEW; Schema: inventory; Owner: -
--

CREATE VIEW inventory.outlet_stock AS
 SELECT w.id AS warehouse_id,
    w.code AS warehouse_code,
    w.branch_id,
    v.id AS variation_id,
    v.sku,
    p.name_internal AS product_name,
    v.color,
    v.size,
    p.season,
    s.climate,
    b.on_hand AS qty,
    b.total_value,
        CASE
            WHEN ((b.on_hand)::numeric > (0)::numeric) THEN round(((b.total_value)::numeric / (b.on_hand)::numeric))
            ELSE (0)::numeric
        END AS unit_cost
   FROM ((((inventory.stock_balance b
     JOIN inventory.warehouse w ON ((w.id = b.warehouse_id)))
     JOIN catalog.variation v ON ((v.id = b.variation_id)))
     JOIN catalog.product p ON ((p.id = v.product_id)))
     LEFT JOIN catalog.season s ON ((s.code = p.season)))
  WHERE ((w.kind = 'outlet'::text) AND ((b.on_hand)::numeric <> (0)::numeric));


--
-- Name: VIEW outlet_stock; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON VIEW inventory.outlet_stock IS 'موجودی آوتلت با فصل و بهای واحد. از stock_balance می‌آید، نه از ستون موازی.';


--
-- Name: stock_count; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.stock_count (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    posted_at timestamp with time zone,
    created_by uuid,
    note text,
    CONSTRAINT stock_count_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'posted'::text, 'cancelled'::text])))
);


--
-- Name: COLUMN stock_count.number; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON COLUMN inventory.stock_count.number IS 'شماره سند. تا لحظه ثبت NULL است — برگه رهاشده شماره نمی‌سوزاند.';


--
-- Name: stock_count_line; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.stock_count_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    count_id uuid NOT NULL,
    variation_id uuid NOT NULL,
    counted_qty platform.qty NOT NULL,
    system_qty platform.qty,
    diff_qty platform.qty,
    unit_cost platform.money,
    value_delta platform.money,
    CONSTRAINT stock_count_line_counted_qty_check CHECK (((counted_qty)::numeric >= (0)::numeric))
);


--
-- Name: stock_reservation; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.stock_reservation (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    variation_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    source text NOT NULL,
    source_ref text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    released_at timestamp with time zone,
    CONSTRAINT stock_reservation_qty_check CHECK (((qty)::numeric > (0)::numeric))
);


--
-- Name: transfer; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.transfer (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    from_warehouse_id uuid NOT NULL,
    to_warehouse_id uuid NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    posted_at timestamp with time zone,
    note text,
    created_by uuid,
    posted_by uuid,
    client_event_id text,
    CONSTRAINT transfer_distinct_warehouses CHECK ((from_warehouse_id <> to_warehouse_id)),
    CONSTRAINT transfer_posted_shape CHECK ((((status = 'posted'::text) AND (number IS NOT NULL) AND (posted_at IS NOT NULL)) OR ((status <> 'posted'::text) AND (posted_at IS NULL)))),
    CONSTRAINT transfer_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'posted'::text, 'cancelled'::text])))
);


--
-- Name: TABLE transfer; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON TABLE inventory.transfer IS 'انتقال کالا بین دو انبار. هیچ سند حسابداری نمی‌زند — هر دو انبار به یک حساب موجودی می‌خورند.';


--
-- Name: COLUMN transfer.number; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON COLUMN inventory.transfer.number IS 'در لحظه ثبت تخصیص می‌یابد، نه هنگام ساخت پیش‌نویس. پیش‌نویس رهاشده شماره نمی‌سوزاند.';


--
-- Name: transfer_line; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.transfer_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    transfer_id uuid NOT NULL,
    variation_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    unit_cost platform.money,
    value_delta platform.money,
    CONSTRAINT transfer_line_qty_check CHECK (((qty)::numeric > (0)::numeric))
);


--
-- Name: COLUMN transfer_line.unit_cost; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON COLUMN inventory.transfer_line.unit_cost IS 'در لحظه ثبت از خروجی apply_movement نوشته می‌شود. تا آن لحظه NULL است.';


--
-- Name: transfer_summary; Type: VIEW; Schema: inventory; Owner: -
--

CREATE VIEW inventory.transfer_summary AS
SELECT
    NULL::uuid AS id,
    NULL::text AS number,
    NULL::uuid AS branch_id,
    NULL::text AS status,
    NULL::timestamp with time zone AS occurred_at,
    NULL::timestamp with time zone AS posted_at,
    NULL::text AS note,
    NULL::uuid AS from_warehouse_id,
    NULL::text AS from_warehouse_name,
    NULL::uuid AS to_warehouse_id,
    NULL::text AS to_warehouse_name,
    NULL::text AS created_by_name,
    NULL::bigint AS line_count,
    NULL::numeric AS total_qty,
    NULL::numeric AS total_value;


--
-- Name: VIEW transfer_summary; Type: COMMENT; Schema: inventory; Owner: -
--

COMMENT ON VIEW inventory.transfer_summary IS 'برگه انتقال با نام انبارها و جمع اقلام. ارزش فقط پس از ثبت مقدار دارد.';


--
-- Name: web_order_reservation; Type: TABLE; Schema: inventory; Owner: -
--

CREATE TABLE inventory.web_order_reservation (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    actor_id uuid NOT NULL,
    external_id text NOT NULL,
    branch_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    lines jsonb NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT web_order_reservation_external_id_check CHECK (((length(external_id) >= 1) AND (length(external_id) <= 64))),
    CONSTRAINT web_order_reservation_status_check CHECK ((status = ANY (ARRAY['reserved'::text, 'released'::text, 'consumed'::text])))
);


--
-- Name: account_tree; Type: VIEW; Schema: ledger; Owner: -
--

CREATE VIEW ledger.account_tree AS
 SELECT code,
    parent_code,
    name,
    level,
    nature,
    type,
    is_postable,
    is_active,
    length(code) AS depth,
    (EXISTS ( SELECT 1
           FROM ledger.account c
          WHERE (c.parent_code = a.code))) AS has_children,
    (EXISTS ( SELECT 1
           FROM ledger.journal_line l
          WHERE (l.account_code = a.code))) AS has_entries
   FROM ledger.account a;


--
-- Name: cost_center; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.cost_center (
    code text NOT NULL,
    name text NOT NULL
);


--
-- Name: fiscal_year; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.fiscal_year (
    id smallint NOT NULL,
    starts_on date NOT NULL,
    ends_on date NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    CONSTRAINT fiscal_year_check CHECK ((ends_on > starts_on)),
    CONSTRAINT fiscal_year_status_check CHECK ((status = ANY (ARRAY['open'::text, 'closing'::text, 'closed'::text])))
);


--
-- Name: journal_entry; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.journal_entry (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    fiscal_year smallint NOT NULL,
    branch_id uuid NOT NULL,
    entry_date date NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    description text NOT NULL,
    ref_type text,
    ref_id uuid,
    reverses_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by uuid,
    creation_xact xid8,
    creation_xact_started_at timestamp with time zone,
    CONSTRAINT journal_entry_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'temporary'::text, 'confirmed'::text, 'final'::text])))
);


--
-- Name: COLUMN journal_entry.creation_xact; Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON COLUMN ledger.journal_entry.creation_xact IS 'تراکنش ساخت هدر برای تکمیل اتمی سطرها؛ داخلی و تغییرناپذیر، اسناد پیشین NULL دارند.';


--
-- Name: manual_account; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.manual_account (
    code text NOT NULL
);


--
-- Name: manual_account_choice; Type: VIEW; Schema: ledger; Owner: -
--

CREATE VIEW ledger.manual_account_choice AS
 SELECT a.code,
    a.name,
    (m.code IS NOT NULL) AS enabled
   FROM (ledger.account a
     LEFT JOIN ledger.manual_account m ON ((m.code = a.code)))
  WHERE (a.is_active AND a.is_postable AND (a.type = ANY (ARRAY['expense'::text, 'revenue'::text, 'equity'::text])) AND (NOT (EXISTS ( SELECT
           FROM ledger.posting_rule r
          WHERE (r.account_code = a.code)))));


--
-- Name: tafsili_no_seq; Type: SEQUENCE; Schema: ledger; Owner: -
--

CREATE SEQUENCE ledger.tafsili_no_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: supplier; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.supplier (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    mobile text,
    phone text,
    address text,
    national_id text,
    is_active boolean DEFAULT true NOT NULL,
    tafsili_no integer DEFAULT nextval('ledger.tafsili_no_seq'::regclass) NOT NULL
);


--
-- Name: customer; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.customer (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    mobile_normalized text,
    full_name text,
    email text,
    birth_date date,
    status text DEFAULT 'active'::text NOT NULL,
    merged_into uuid,
    credit_limit platform.money DEFAULT 0 NOT NULL,
    due_days smallint DEFAULT 0 NOT NULL,
    consent_sms boolean DEFAULT false NOT NULL,
    consent_marketing boolean DEFAULT false NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    internal_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    tafsili_no integer DEFAULT nextval('ledger.tafsili_no_seq'::regclass) NOT NULL,
    address text,
    postal_code text,
    city text,
    province text,
    salutation text,
    receipt_preference boolean,
    marketing_preference boolean,
    CONSTRAINT customer_salutation_check CHECK ((salutation = ANY (ARRAY['mr'::text, 'ms'::text]))),
    CONSTRAINT customer_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'merged'::text, 'blocked'::text])))
);


--
-- Name: COLUMN customer.postal_code; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.customer.postal_code IS 'ده رقم، نرمال‌شده با sales.normalize_postal_code. NULL یعنی نداریم.';


--
-- Name: party_check; Type: VIEW; Schema: ledger; Owner: -
--

CREATE VIEW ledger.party_check AS
 SELECT entry_id,
    line_no,
    account_code,
    party_type,
    party_id,
    debit,
    credit,
        CASE
            WHEN (party_type IS NULL) THEN 'no_party_type'::text
            WHEN (party_type = 'customer'::text) THEN 'missing_customer'::text
            WHEN (party_type = 'supplier'::text) THEN 'missing_supplier'::text
            ELSE 'unknown_party_type'::text
        END AS problem
   FROM ledger.journal_line l
  WHERE ((party_id IS NOT NULL) AND ((party_type IS NULL) OR ((party_type = 'customer'::text) AND (NOT (EXISTS ( SELECT 1
           FROM sales.customer c
          WHERE (c.id = l.party_id))))) OR ((party_type = 'supplier'::text) AND (NOT (EXISTS ( SELECT 1
           FROM purchasing.supplier s
          WHERE (s.id = l.party_id)))))));


--
-- Name: VIEW party_check; Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON VIEW ledger.party_check IS 'سطر سند با شناسه شخصی که وجود ندارد — مانده‌ای در گردش اشخاص که مالک ندارد. باید خالی باشد.';


--
-- Name: party_tafsili; Type: VIEW; Schema: ledger; Owner: -
--

CREATE VIEW ledger.party_tafsili AS
 SELECT l.account_code AS parent_code,
    a.name AS parent_name,
    l.party_type,
    l.party_id,
    COALESCE(c.tafsili_no, s.tafsili_no) AS tafsili_no,
    ((l.account_code || '-'::text) || lpad((COALESCE(c.tafsili_no, s.tafsili_no))::text, 4, '0'::text)) AS code,
    COALESCE(c.full_name, s.name) AS party_name,
    sum((l.debit)::numeric) AS debit,
    sum((l.credit)::numeric) AS credit,
        CASE
            WHEN (a.nature = 'debit'::text) THEN (sum((l.debit)::numeric) - sum((l.credit)::numeric))
            ELSE (sum((l.credit)::numeric) - sum((l.debit)::numeric))
        END AS balance,
    e.branch_id
   FROM ((((ledger.journal_line l
     JOIN ledger.journal_entry e ON ((e.id = l.entry_id)))
     JOIN ledger.account a ON ((a.code = l.account_code)))
     LEFT JOIN sales.customer c ON (((l.party_type = 'customer'::text) AND (c.id = l.party_id))))
     LEFT JOIN purchasing.supplier s ON (((l.party_type = 'supplier'::text) AND (s.id = l.party_id))))
  WHERE (l.party_id IS NOT NULL)
  GROUP BY l.account_code, a.name, a.nature, e.branch_id, l.party_type, l.party_id, c.tafsili_no, s.tafsili_no, c.full_name, s.name;


--
-- Name: VIEW party_tafsili; Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON VIEW ledger.party_tafsili IS 'تفصیلی اشخاص به تفکیک شعبه — API دامنه شعب مجاز را پیش از جمع نهایی اعمال می‌کند.';


--
-- Name: posting_rule_id_seq; Type: SEQUENCE; Schema: ledger; Owner: -
--

CREATE SEQUENCE ledger.posting_rule_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: posting_rule_id_seq; Type: SEQUENCE OWNED BY; Schema: ledger; Owner: -
--

ALTER SEQUENCE ledger.posting_rule_id_seq OWNED BY ledger.posting_rule.id;


--
-- Name: posting_rule_overview; Type: VIEW; Schema: ledger; Owner: -
--

CREATE VIEW ledger.posting_rule_overview AS
 SELECT r.id,
    r.event_type,
    r.leg,
    r.side,
    r.account_code,
    a.name AS account_name,
    a.type AS account_type,
    a.nature AS account_nature,
    a.is_active AS account_is_active,
    a.is_postable AS account_is_postable,
    r.party_type,
    r.description,
    r.sort_order,
    r.is_active,
    r.allow_account_override,
    ( SELECT count(*) AS count
           FROM ledger.journal_line l
          WHERE (l.account_code = r.account_code)) AS entry_count
   FROM (ledger.posting_rule r
     JOIN ledger.account a ON ((a.code = r.account_code)));


--
-- Name: VIEW posting_rule_overview; Type: COMMENT; Schema: ledger; Owner: -
--

COMMENT ON VIEW ledger.posting_rule_overview IS 'نگاشت حساب با نام و نوع حساب مقصد. entry_count شمار سطرهای سند روی همان حساب است، نه روی همان قاعده — سند به قاعده ارجاع نمی‌دهد.';


--
-- Name: trial_balance; Type: VIEW; Schema: ledger; Owner: -
--

CREATE VIEW ledger.trial_balance AS
 SELECT a.code,
    a.name,
    a.level,
    a.type,
    sum((l.debit)::numeric) AS debit,
    sum((l.credit)::numeric) AS credit,
    (sum((l.debit)::numeric) - sum((l.credit)::numeric)) AS balance
   FROM ((ledger.journal_line l
     JOIN ledger.account a ON ((a.code = l.account_code)))
     JOIN ledger.journal_entry e ON ((e.id = l.entry_id)))
  WHERE (e.status = ANY (ARRAY['confirmed'::text, 'final'::text]))
  GROUP BY a.code, a.name, a.level, a.type;


--
-- Name: audit_log; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.audit_log (
    id bigint NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    actor_id uuid,
    action text NOT NULL,
    entity text NOT NULL,
    entity_id text,
    before jsonb,
    after jsonb,
    ip inet,
    device text,
    reason text,
    prev_hash text,
    hash text,
    hash_version smallint DEFAULT 1 NOT NULL,
    correlation_id text
);


--
-- Name: COLUMN audit_log.hash_version; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON COLUMN platform.audit_log.hash_version IS 'نسخه فرمول هش: ۱ = بدون before و reason (تاریخی)، ۲ = با آن‌ها.';


--
-- Name: COLUMN audit_log.correlation_id; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON COLUMN platform.audit_log.correlation_id IS 'شناسهٔ درخواست HTTP سازندهٔ این رکورد. بیرون از HTTP (Worker، CLI) NULL است و همین درست است.';


--
-- Name: audit_check; Type: VIEW; Schema: platform; Owner: -
--

CREATE VIEW platform.audit_check AS
 WITH chained AS (
         SELECT a.id,
            a.at,
            a.actor_id,
            a.action,
            a.entity,
            a.entity_id,
            a.after,
            a.before,
            a.reason,
            a.correlation_id,
            a.prev_hash,
            a.hash,
            a.hash_version,
            lag(a.hash) OVER (ORDER BY a.id) AS expected_prev
           FROM platform.audit_log a
        )
 SELECT id,
    at,
    action,
    entity,
    entity_id,
    actor_id,
        CASE
            WHEN (prev_hash IS DISTINCT FROM expected_prev) THEN 'broken_link'::text
            ELSE 'content_changed'::text
        END AS problem,
    hash_version
   FROM chained c
  WHERE ((prev_hash IS DISTINCT FROM expected_prev) OR (NOT platform.audit_content_matches(hash, hash_version, prev_hash, at, actor_id, action, entity, entity_id, after, before, reason, correlation_id)));


--
-- Name: VIEW audit_check; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON VIEW platform.audit_check IS 'دست‌کاری در دفتر حسابرسی — هم گسست پیوند، هم تغییر محتوا. باید خالی باشد.';


--
-- Name: audit_checkpoint; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.audit_checkpoint (
    singleton boolean DEFAULT true NOT NULL,
    last_id bigint NOT NULL,
    last_hash text NOT NULL,
    verified_at timestamp with time zone NOT NULL,
    CONSTRAINT audit_checkpoint_singleton_check CHECK (singleton)
);


--
-- Name: audit_log_id_seq; Type: SEQUENCE; Schema: platform; Owner: -
--

CREATE SEQUENCE platform.audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: audit_log_id_seq; Type: SEQUENCE OWNED BY; Schema: platform; Owner: -
--

ALTER SEQUENCE platform.audit_log_id_seq OWNED BY platform.audit_log.id;


--
-- Name: backup_event; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.backup_event (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    kind text NOT NULL,
    source text NOT NULL,
    backup_ref text NOT NULL,
    backup_bytes bigint,
    sha256 text,
    actor_id uuid,
    occurred_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT backup_event_backup_bytes_check CHECK ((backup_bytes > 0)),
    CONSTRAINT backup_event_backup_ref_check CHECK (((btrim(backup_ref) <> ''::text) AND (length(backup_ref) <= 200))),
    CONSTRAINT backup_event_check CHECK (((kind <> 'downloaded'::text) OR ((source = 'manager'::text) AND (actor_id IS NOT NULL)))),
    CONSTRAINT backup_event_kind_check CHECK ((kind = ANY (ARRAY['created'::text, 'downloaded'::text]))),
    CONSTRAINT backup_event_sha256_check CHECK ((sha256 ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT backup_event_source_check CHECK ((source = ANY (ARRAY['scheduler'::text, 'manager'::text])))
);


--
-- Name: TABLE backup_event; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON TABLE platform.backup_event IS 'هر ساخت یا دانلود بکاپ یک سطر. فقط درج‌شدنی؛ شکست ثبت نمی‌شود و زنگ را خاموش نمی‌کند.';


--
-- Name: bale_backup; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.bale_backup (
    due_day date NOT NULL,
    state text NOT NULL,
    encrypted_at timestamp with time zone,
    delivered_at timestamp with time zone,
    digest text,
    bytes bigint,
    message_id text,
    detail text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT bale_backup_state_check CHECK ((state = ANY (ARRAY['preparing'::text, 'ready'::text, 'sending'::text, 'sent'::text, 'unknown'::text, 'failed'::text])))
);


--
-- Name: backup_status; Type: VIEW; Schema: platform; Owner: -
--

CREATE VIEW platform.backup_status AS
 WITH latest AS (
         SELECT ( SELECT max(backup_event.occurred_at) AS max
                   FROM platform.backup_event
                  WHERE (backup_event.kind = 'created'::text)) AS local_at,
            ( SELECT max(backup_event.occurred_at) AS max
                   FROM platform.backup_event
                  WHERE (backup_event.kind = 'downloaded'::text)) AS downloaded_at,
            ( SELECT max(bale_backup.encrypted_at) AS max
                   FROM platform.bale_backup) AS encrypted_at,
            ( SELECT max(bale_backup.delivered_at) AS max
                   FROM platform.bale_backup
                  WHERE (bale_backup.state = 'sent'::text)) AS delivered_at
        ), observed AS (
         SELECT GREATEST(latest.local_at, latest.encrypted_at) AS created_at,
            latest.downloaded_at,
            GREATEST(latest.downloaded_at, latest.delivered_at) AS offsite_at,
            platform.setting_int('backup.max_age_hours'::text, 26) AS max_hours,
            platform.setting_int('backup.offsite_days'::text, 7) AS max_days
           FROM latest
        )
 SELECT created_at AS last_created_at,
    downloaded_at AS last_downloaded_at,
    max_hours AS max_age_hours,
    max_days AS offsite_days,
        CASE
            WHEN (created_at IS NULL) THEN 'never'::text
            WHEN (created_at < (clock_timestamp() - make_interval(hours => max_hours))) THEN 'stale'::text
            ELSE 'ok'::text
        END AS backup_state,
        CASE
            WHEN (offsite_at IS NULL) THEN 'never'::text
            WHEN (offsite_at < (clock_timestamp() - make_interval(days => max_days))) THEN 'stale'::text
            ELSE 'ok'::text
        END AS offsite_state
   FROM observed;


--
-- Name: VIEW backup_status; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON VIEW platform.backup_status IS 'آخرین بکاپ و آخرین دانلود بیرونی، با مهلت از تنظیم‌ها. never بدتر از stale است.';


--
-- Name: calendar_day; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.calendar_day (
    date_g date NOT NULL,
    jy smallint NOT NULL,
    jm smallint NOT NULL,
    jd smallint NOT NULL,
    j_label text NOT NULL,
    dow smallint NOT NULL,
    j_week smallint NOT NULL,
    is_holiday boolean DEFAULT false NOT NULL,
    holiday_name text
);


--
-- Name: device_driver; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.device_driver (
    code text NOT NULL,
    label text NOT NULL,
    device_kind text NOT NULL,
    vendor text,
    sdk_doc_url text,
    notes text,
    is_implemented boolean DEFAULT false NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    sort_order smallint DEFAULT 100 NOT NULL,
    CONSTRAINT device_driver_device_kind_check CHECK ((device_kind = ANY (ARRAY['card_terminal'::text, 'printer'::text, 'scale'::text, 'scanner'::text])))
);


--
-- Name: TABLE device_driver; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON TABLE platform.device_driver IS 'درایورهای شناخته‌شده دستگاه. ثبت یعنی «مستنداتش را داریم»؛ is_implemented یعنی «کد دارد».';


--
-- Name: document_counter; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.document_counter (
    branch_id uuid NOT NULL,
    doc_type text NOT NULL,
    fiscal_year smallint NOT NULL,
    prefix text DEFAULT ''::text NOT NULL,
    last_no bigint DEFAULT 0 NOT NULL
);


--
-- Name: external_id_map; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.external_id_map (
    source text NOT NULL,
    entity_type text NOT NULL,
    external_id text NOT NULL,
    entity_id uuid NOT NULL,
    synced_at timestamp with time zone
);


--
-- Name: inbox_message; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.inbox_message (
    source text NOT NULL,
    event_id text NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    payload jsonb NOT NULL,
    result_ref text
);


--
-- Name: invoice_sms_dispatch; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.invoice_sms_dispatch (
    invoice_id uuid NOT NULL,
    state text NOT NULL,
    provider_ref text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    rendered text,
    pattern_id integer,
    provider text,
    reason text,
    webhook_pending boolean DEFAULT false NOT NULL,
    recipient_tail character varying(4),
    CONSTRAINT invoice_sms_dispatch_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'submitted'::text, 'unknown'::text, 'skipped'::text, 'failed'::text])))
);


--
-- Name: manager_digest; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.manager_digest (
    report_date date NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    rendered text,
    provider_ref text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT manager_digest_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'sending'::text, 'accepted'::text, 'unknown'::text, 'skipped'::text, 'failed'::text])))
);


--
-- Name: melipayamak_credential; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.melipayamak_credential (
    singleton boolean DEFAULT true NOT NULL,
    account_name text DEFAULT ''::text NOT NULL,
    encrypted_key jsonb,
    revision integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by uuid,
    transport text DEFAULT 'console'::text NOT NULL,
    otp_pattern integer,
    invoice_pattern integer,
    otp_copy text DEFAULT ''::text NOT NULL,
    invoice_copy text DEFAULT ''::text NOT NULL,
    digest_enabled boolean DEFAULT false NOT NULL,
    digest_pattern integer,
    digest_copy text DEFAULT 'گزارش فروش لیبل مد
حضوری {حضوری}
سایت {سایت}
اینستاگرام {اینستاگرام}
جمع {جمع} تومان'::text NOT NULL,
    cheque_pattern integer,
    health_pattern integer,
    CONSTRAINT melipayamak_credential_account_name_check CHECK ((length(account_name) <= 100)),
    CONSTRAINT melipayamak_credential_cheque_pattern_check CHECK ((cheque_pattern > 0)),
    CONSTRAINT melipayamak_credential_digest_pattern_check CHECK ((digest_pattern > 0)),
    CONSTRAINT melipayamak_credential_health_pattern_check CHECK ((health_pattern > 0)),
    CONSTRAINT melipayamak_credential_invoice_pattern_check CHECK ((invoice_pattern > 0)),
    CONSTRAINT melipayamak_credential_otp_pattern_check CHECK ((otp_pattern > 0)),
    CONSTRAINT melipayamak_credential_revision_check CHECK ((revision >= 0)),
    CONSTRAINT melipayamak_credential_singleton_check CHECK (singleton),
    CONSTRAINT melipayamak_credential_transport_check CHECK ((transport = ANY (ARRAY['console'::text, 'panel'::text])))
);


--
-- Name: TABLE melipayamak_credential; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON TABLE platform.melipayamak_credential IS 'کلید ملی‌پیامک با AES-256-GCM؛ راز خام و کلید اصلی هرگز در این جدول نیستند.';


--
-- Name: outbox_dead; Type: VIEW; Schema: platform; Owner: -
--

CREATE VIEW platform.outbox_dead AS
 SELECT id,
    topic,
    payload,
    attempts,
    last_error,
    created_at,
    (now() - created_at) AS age
   FROM platform.outbox_message
  WHERE (status = 'dead'::text)
  ORDER BY created_at DESC;


--
-- Name: VIEW outbox_dead; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON VIEW platform.outbox_dead IS 'پیام‌هایی که پس از سقف تلاش نرفتند. خالی‌نبودنش یعنی کسی باید نگاه کند.';


--
-- Name: outbox_message_id_seq; Type: SEQUENCE; Schema: platform; Owner: -
--

CREATE SEQUENCE platform.outbox_message_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: outbox_message_id_seq; Type: SEQUENCE OWNED BY; Schema: platform; Owner: -
--

ALTER SEQUENCE platform.outbox_message_id_seq OWNED BY platform.outbox_message.id;


--
-- Name: receipt_access; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.receipt_access (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    mobile text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    attempts smallint DEFAULT 0 NOT NULL,
    sent_at timestamp with time zone,
    session_hash text,
    session_until timestamp with time zone,
    sending_at timestamp with time zone
);


--
-- Name: receipt_link_policy; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.receipt_link_policy (
    singleton boolean DEFAULT true NOT NULL,
    introduced_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT receipt_link_policy_singleton_check CHECK (singleton)
);


--
-- Name: receipt_print_job; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.receipt_print_job (
    id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    requester uuid NOT NULL,
    station_session uuid,
    state text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    touched_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT receipt_print_job_state_check CHECK ((state = ANY (ARRAY['offered'::text, 'claimed'::text, 'ready'::text, 'released'::text, 'printing'::text, 'done'::text, 'unavailable'::text, 'unknown'::text])))
);


--
-- Name: receipt_print_station; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.receipt_print_station (
    branch_id uuid NOT NULL,
    seen_at timestamp with time zone NOT NULL
);


--
-- Name: restore_drill; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.restore_drill (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    drilled_on date DEFAULT platform.business_date() NOT NULL,
    backup_file text NOT NULL,
    backup_bytes bigint,
    checks_passed integer DEFAULT 0 NOT NULL,
    ok boolean NOT NULL,
    note text,
    performed_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE restore_drill; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON TABLE platform.restore_drill IS 'هر تمرین بازیابی یک سطر. فقط درج‌شدنی — تاریخچه‌ای که بشود عقب بردش، تاریخچه نیست.';


--
-- Name: restore_drill_status; Type: VIEW; Schema: platform; Owner: -
--

CREATE VIEW platform.restore_drill_status AS
 SELECT ( SELECT max(restore_drill.drilled_on) AS max
           FROM platform.restore_drill
          WHERE restore_drill.ok) AS last_ok_drill,
    ( SELECT max(restore_drill.drilled_on) AS max
           FROM platform.restore_drill) AS last_attempt,
    platform.setting_int('backup.restore_drill_days'::text, 30) AS allowed_days,
    (platform.business_date() - ( SELECT max(restore_drill.drilled_on) AS max
           FROM platform.restore_drill
          WHERE restore_drill.ok)) AS days_since,
        CASE
            WHEN (( SELECT max(restore_drill.drilled_on) AS max
               FROM platform.restore_drill
              WHERE restore_drill.ok) IS NULL) THEN 'never'::text
            WHEN ((platform.business_date() - ( SELECT max(restore_drill.drilled_on) AS max
               FROM platform.restore_drill
              WHERE restore_drill.ok)) > platform.setting_int('backup.restore_drill_days'::text, 30)) THEN 'overdue'::text
            ELSE 'ok'::text
        END AS status;


--
-- Name: VIEW restore_drill_status; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON VIEW platform.restore_drill_status IS 'آیا تمرین بازیابی از مهلت گذشته؟ فقط تمرین موفق شمرده می‌شود. never بدتر از overdue است.';


--
-- Name: setting_group; Type: TABLE; Schema: platform; Owner: -
--

CREATE TABLE platform.setting_group (
    key text CONSTRAINT setting_group_key_not_null1 NOT NULL,
    title text NOT NULL,
    subtitle text,
    sort_order integer DEFAULT 900 NOT NULL
);


--
-- Name: web_push_health; Type: VIEW; Schema: platform; Owner: -
--

CREATE VIEW platform.web_push_health AS
 WITH cfg AS (
         SELECT platform.setting_bool('web.push_enabled'::text, false) AS enabled,
            platform.setting_int('web.reconcile_minutes'::text, 15) AS minutes,
            platform.web_warehouse_id() AS wh
        )
 SELECT enabled,
    minutes,
    wh AS warehouse_id,
    ( SELECT count(*) AS count
           FROM platform.outbox_message m
          WHERE ((m.topic ~~ 'web.%'::text) AND (m.status = ANY (ARRAY['pending'::text, 'sending'::text])) AND (m.created_at < (now() - make_interval(mins => cfg.minutes))))) AS stale_pending,
    ( SELECT count(*) AS count
           FROM platform.outbox_message m
          WHERE ((m.topic ~~ 'web.%'::text) AND (m.status = 'dead'::text))) AS dead,
    (enabled AND (wh IS NULL)) AS misconfigured
   FROM cfg;


--
-- Name: VIEW web_push_health; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON VIEW platform.web_push_health IS 'سلامت ارسال لحظه‌ای سایت — معوق‌های کهنه، نامهٔ مرده، و پیکربندی ناسازگار.';


--
-- Name: web_push_version; Type: SEQUENCE; Schema: platform; Owner: -
--

CREATE SEQUENCE platform.web_push_version
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: SEQUENCE web_push_version; Type: COMMENT; Schema: platform; Owner: -
--

COMMENT ON SEQUENCE platform.web_push_version IS 'نسخهٔ صعودی پیام‌های Push سایت — نگهبان ترتیب سمت افزونه.';


--
-- Name: purchase_order_line; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.purchase_order_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    order_id uuid NOT NULL,
    variation_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    unit_price platform.money NOT NULL,
    CONSTRAINT purchase_order_line_qty_check CHECK (((qty)::numeric > (0)::numeric)),
    CONSTRAINT purchase_order_line_unit_price_check CHECK (((unit_price)::numeric >= (0)::numeric))
);


--
-- Name: receipt; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.receipt (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    supplier_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    supplier_invoice_no text,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    goods_amount platform.money DEFAULT 0 NOT NULL,
    charges_amount platform.money DEFAULT 0 NOT NULL,
    tax_amount platform.money DEFAULT 0 NOT NULL,
    total_payable platform.money DEFAULT 0 NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    posted_at timestamp with time zone,
    created_by uuid,
    note text,
    third_party_payable platform.money DEFAULT 0 NOT NULL,
    order_id uuid,
    CONSTRAINT receipt_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'posted'::text, 'cancelled'::text])))
);


--
-- Name: COLUMN receipt.number; Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON COLUMN purchasing.receipt.number IS 'شماره سند. تا لحظه ثبت NULL است — پیش‌نویس رهاشده شماره نمی‌سوزاند.';


--
-- Name: COLUMN receipt.total_payable; Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON COLUMN purchasing.receipt.total_payable IS 'بدهی به همین تأمین‌کننده: کالا + مالیات + هزینه جانبیِ خودِ تأمین‌کننده. بدهی به شخص ثالث در third_party_payable.';


--
-- Name: COLUMN receipt.order_id; Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON COLUMN purchasing.receipt.order_id IS 'سفارشی که این رسید بابتش آمده. تهی یعنی خرید بدون سفارش — کار عادی است.';


--
-- Name: receipt_line; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.receipt_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    receipt_id uuid NOT NULL,
    variation_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    unit_price platform.money NOT NULL,
    line_amount platform.money NOT NULL,
    charge_alloc platform.money DEFAULT 0 NOT NULL,
    landed_unit_cost platform.money DEFAULT 0 NOT NULL,
    returned_qty platform.qty DEFAULT 0 NOT NULL,
    order_line_id uuid,
    CONSTRAINT receipt_line_qty_check CHECK (((qty)::numeric > (0)::numeric)),
    CONSTRAINT receipt_line_returned_not_more_than_received CHECK (((returned_qty)::numeric <= (qty)::numeric)),
    CONSTRAINT receipt_line_returned_qty_check CHECK (((returned_qty)::numeric >= (0)::numeric)),
    CONSTRAINT receipt_line_unit_price_check CHECK (((unit_price)::numeric >= (0)::numeric))
);


--
-- Name: COLUMN receipt_line.returned_qty; Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON COLUMN purchasing.receipt_line.returned_qty IS 'جمع برگشتی‌های ثبت‌شده از این سطر. فقط post_purchase_return() آن را بالا می‌برد.';


--
-- Name: order_progress; Type: VIEW; Schema: purchasing; Owner: -
--

CREATE VIEW purchasing.order_progress AS
 SELECT pol.id AS order_line_id,
    pol.order_id,
    pol.variation_id,
    pol.qty AS ordered_qty,
    pol.unit_price AS ordered_unit_price,
    (COALESCE(recv.qty, (0)::numeric))::platform.qty AS received_qty,
    (GREATEST(((pol.qty)::numeric - COALESCE(recv.qty, (0)::numeric)), (0)::numeric))::platform.qty AS remaining_qty,
    (GREATEST((COALESCE(recv.qty, (0)::numeric) - (pol.qty)::numeric), (0)::numeric))::platform.qty AS over_qty
   FROM (purchasing.purchase_order_line pol
     LEFT JOIN LATERAL ( SELECT COALESCE(sum(((rl.qty)::numeric - (rl.returned_qty)::numeric)), (0)::numeric) AS qty
           FROM (purchasing.receipt_line rl
             JOIN purchasing.receipt r ON ((r.id = rl.receipt_id)))
          WHERE ((rl.order_line_id = pol.id) AND (r.status = 'posted'::text))) recv ON (true));


--
-- Name: VIEW order_progress; Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON VIEW purchasing.order_progress IS 'پیشرفت هر سطر سفارش، از خودِ رسیدهای ثبت‌شده. برگشتی کم می‌شود.';


--
-- Name: purchase_order; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.purchase_order (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    supplier_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    expected_at date,
    note text,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    closed_at timestamp with time zone,
    close_reason text,
    CONSTRAINT purchase_order_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'sent'::text, 'closed'::text, 'cancelled'::text])))
);


--
-- Name: purchase_return; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.purchase_return (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    receipt_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    goods_amount platform.money DEFAULT 0 NOT NULL,
    cost_amount platform.money DEFAULT 0 NOT NULL,
    tax_amount platform.money DEFAULT 0 NOT NULL,
    charge_loss platform.money DEFAULT 0 NOT NULL,
    reason_code text NOT NULL,
    reason_note text,
    status text DEFAULT 'draft'::text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    posted_at timestamp with time zone,
    created_by uuid,
    CONSTRAINT purchase_return_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'posted'::text, 'cancelled'::text])))
);


--
-- Name: purchase_return_line; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.purchase_return_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    return_id uuid NOT NULL,
    receipt_line_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    unit_price platform.money,
    unit_cost platform.money,
    goods_amount platform.money,
    cost_amount platform.money,
    CONSTRAINT purchase_return_line_qty_check CHECK (((qty)::numeric > (0)::numeric))
);


--
-- Name: receipt_charge; Type: TABLE; Schema: purchasing; Owner: -
--

CREATE TABLE purchasing.receipt_charge (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    receipt_id uuid NOT NULL,
    charge_type text NOT NULL,
    amount platform.money NOT NULL,
    allocation text DEFAULT 'by_value'::text NOT NULL,
    paid_from text DEFAULT 'payable'::text,
    payee_type text DEFAULT 'supplier'::text NOT NULL,
    payee_name text,
    paid_account_id uuid,
    expense_account_code text,
    CONSTRAINT charge_expense_account_only_when_none CHECK (((expense_account_code IS NULL) OR (allocation = 'none'::text))),
    CONSTRAINT charge_paid_from_valid CHECK ((paid_from = ANY (ARRAY['treasury'::text, 'payable'::text]))),
    CONSTRAINT charge_treasury_needs_account CHECK (((paid_from <> 'treasury'::text) OR (paid_account_id IS NOT NULL))),
    CONSTRAINT receipt_charge_allocation_check CHECK ((allocation = ANY (ARRAY['by_value'::text, 'by_qty'::text, 'none'::text]))),
    CONSTRAINT receipt_charge_amount_check CHECK (((amount)::numeric >= (0)::numeric)),
    CONSTRAINT receipt_charge_payee_type_check CHECK ((payee_type = ANY (ARRAY['supplier'::text, 'other'::text])))
);


--
-- Name: COLUMN receipt_charge.expense_account_code; Type: COMMENT; Schema: purchasing; Owner: -
--

COMMENT ON COLUMN purchasing.receipt_charge.expense_account_code IS 'حساب هزینه دوره — فقط برای allocation = none. تهی یعنی حساب پیش‌فرض قاعده ثبت.';


--
-- Name: cash_shift; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.cash_shift (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    branch_id uuid NOT NULL,
    user_id uuid NOT NULL,
    opened_at timestamp with time zone DEFAULT now() NOT NULL,
    opening_cash platform.money DEFAULT 0 NOT NULL,
    closed_at timestamp with time zone,
    counted_cash platform.money,
    expected_cash platform.money,
    variance platform.money,
    variance_note text,
    approved_by uuid,
    status text DEFAULT 'open'::text NOT NULL,
    opening_expected platform.money,
    opening_variance platform.money,
    opening_note text,
    sale_cutoff_at timestamp with time zone DEFAULT (((((now() AT TIME ZONE 'Asia/Tehran'::text))::date + 1))::timestamp without time zone AT TIME ZONE 'Asia/Tehran'::text),
    sale_ended_at timestamp with time zone,
    close_review text,
    CONSTRAINT cash_shift_status_check CHECK ((status = ANY (ARRAY['open'::text, 'closed'::text, 'approved'::text])))
);


--
-- Name: COLUMN cash_shift.opening_expected; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.cash_shift.opening_expected IS 'شمارش پایان آخرین شیفت بستهٔ شعبه هنگام باز شدن این شیفت؛ NULL یعنی سنجش انجام نشد';


--
-- Name: COLUMN cash_shift.opening_variance; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.cash_shift.opening_variance IS 'موجودی اول این شیفت منهای انتظار؛ منفی یعنی کسری میان دو شیفت';


--
-- Name: COLUMN cash_shift.opening_note; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.cash_shift.opening_note IS 'دلیل اختلاف موجودی اول با شمارش شیفت قبل — اجباری وقتی اختلاف هست';


--
-- Name: checkout_hold; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.checkout_hold (
    invoice_id uuid NOT NULL,
    state text NOT NULL,
    expires_at timestamp with time zone,
    review_at timestamp with time zone,
    CONSTRAINT checkout_hold_check CHECK (((expires_at IS NULL) OR (review_at IS NULL))),
    CONSTRAINT checkout_hold_state_check CHECK ((state = ANY (ARRAY['active'::text, 'released'::text, 'consumed'::text])))
);


--
-- Name: exchange; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.exchange (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    original_invoice_id uuid NOT NULL,
    replacement_invoice_id uuid NOT NULL,
    return_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    policy text NOT NULL,
    returned_value platform.money NOT NULL,
    replacement_value platform.money NOT NULL,
    debt_applied platform.money NOT NULL,
    transfer_amount platform.money NOT NULL,
    funded_transfer platform.money NOT NULL,
    collect_amount platform.money NOT NULL,
    refund_amount platform.money NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    receipt_root_id uuid,
    CONSTRAINT exchange_check CHECK ((((funded_transfer)::numeric >= (0)::numeric) AND ((funded_transfer)::numeric <= (transfer_amount)::numeric))),
    CONSTRAINT exchange_check1 CHECK ((original_invoice_id <> replacement_invoice_id)),
    CONSTRAINT exchange_check2 CHECK (((returned_value)::numeric = (((debt_applied)::numeric + (transfer_amount)::numeric) + (refund_amount)::numeric))),
    CONSTRAINT exchange_check3 CHECK (((replacement_value)::numeric = ((transfer_amount)::numeric + (collect_amount)::numeric))),
    CONSTRAINT exchange_collect_amount_check CHECK (((collect_amount)::numeric >= (0)::numeric)),
    CONSTRAINT exchange_debt_applied_check CHECK (((debt_applied)::numeric >= (0)::numeric)),
    CONSTRAINT exchange_policy_check CHECK ((policy = ANY (ARRAY['debt_first'::text, 'carry_debt'::text]))),
    CONSTRAINT exchange_refund_amount_check CHECK (((refund_amount)::numeric >= (0)::numeric)),
    CONSTRAINT exchange_replacement_value_check CHECK (((replacement_value)::numeric > (0)::numeric)),
    CONSTRAINT exchange_returned_value_check CHECK (((returned_value)::numeric > (0)::numeric)),
    CONSTRAINT exchange_transfer_amount_check CHECK (((transfer_amount)::numeric >= (0)::numeric))
);


--
-- Name: invoice_archive; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.invoice_archive (
    invoice_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    reason text NOT NULL,
    archived_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invoice_archive_reason_check CHECK (((length(TRIM(BOTH FROM reason)) >= 1) AND (length(TRIM(BOTH FROM reason)) <= 200)))
);


--
-- Name: sale_return; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.sale_return (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    shift_id uuid,
    kind text DEFAULT 'return'::text NOT NULL,
    net_amount platform.money DEFAULT 0 NOT NULL,
    tax_amount platform.money DEFAULT 0 NOT NULL,
    refund_amount platform.money DEFAULT 0 NOT NULL,
    cogs_amount platform.money DEFAULT 0 NOT NULL,
    reason_code text NOT NULL,
    reason_note text,
    status text DEFAULT 'draft'::text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by uuid,
    approved_by uuid,
    refund_method text,
    receivable_applied platform.money DEFAULT 0 NOT NULL,
    credit_applied platform.money DEFAULT 0 NOT NULL,
    shipping_amount platform.money DEFAULT 0 NOT NULL,
    refund_reference text,
    refund_payment_id uuid,
    CONSTRAINT sale_return_kind_check CHECK ((kind = ANY (ARRAY['return'::text, 'exchange'::text]))),
    CONSTRAINT sale_return_shipping_amount_check CHECK (((shipping_amount)::numeric >= (0)::numeric)),
    CONSTRAINT sale_return_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'posted'::text, 'cancelled'::text])))
);


--
-- Name: credit_balance; Type: VIEW; Schema: sales; Owner: -
--

CREATE VIEW sales.credit_balance AS
 SELECT i.id,
    COALESCE(e.receipt_root_id, i.id) AS root_id,
    i.customer_id,
    i.branch_id,
    GREATEST((0)::numeric, (((((i.payable_amount)::numeric - (i.paid_amount)::numeric) - COALESCE((e.transfer_amount)::numeric, (0)::numeric)) - COALESCE(( SELECT sum((r.receivable_applied)::numeric) AS sum
           FROM sales.sale_return r
          WHERE ((r.invoice_id = i.id) AND (r.status = 'posted'::text))), (0)::numeric)) - sales.receipt_allocated(i.id))) AS due
   FROM (sales.invoice i
     LEFT JOIN sales.exchange e ON ((e.replacement_invoice_id = i.id)))
  WHERE ((i.status = ANY (ARRAY['finalized'::text, 'paid'::text, 'partially_returned'::text, 'returned'::text])) AND (i.customer_id IS NOT NULL) AND (NOT (EXISTS ( SELECT
           FROM sales.invoice_archive ar
          WHERE (ar.invoice_id = COALESCE(e.receipt_root_id, i.id))))));


--
-- Name: crm_call; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.crm_call (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    invoice_id uuid NOT NULL,
    attempt integer NOT NULL,
    agent_id uuid NOT NULL,
    seller_id uuid NOT NULL,
    called_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    outcome text NOT NULL,
    note text NOT NULL,
    score integer,
    next_day date,
    CONSTRAINT crm_call_attempt_check CHECK ((attempt > 0)),
    CONSTRAINT crm_call_check CHECK (((score IS NULL) OR (((score >= 1) AND (score <= 5)) AND (outcome = 'done'::text)))),
    CONSTRAINT crm_call_check1 CHECK (((outcome = ANY (ARRAY['retry'::text, 'issue'::text])) = (next_day IS NOT NULL))),
    CONSTRAINT crm_call_note_check CHECK ((length(note) <= 1500)),
    CONSTRAINT crm_call_outcome_check CHECK ((outcome = ANY (ARRAY['done'::text, 'retry'::text, 'issue'::text, 'declined'::text, 'wrong'::text])))
);


--
-- Name: crm_policy; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.crm_policy (
    branch_id uuid NOT NULL,
    delay_days integer NOT NULL,
    agent_id uuid,
    updated_by uuid NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_policy_delay_days_check CHECK (((delay_days >= 0) AND (delay_days <= 365)))
);


--
-- Name: customer_branch; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.customer_branch (
    customer_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: customer_measure; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.customer_measure (
    customer_id uuid NOT NULL,
    key text NOT NULL,
    value_cm numeric(6,1) NOT NULL,
    measured_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE customer_measure; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON TABLE sales.customer_measure IS 'اندازه بدن مشتری. اختیاری و قابل حذف — بند ۳ SECURITY.md.';


--
-- Name: exchange_loan; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.exchange_loan (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    case_id uuid NOT NULL,
    variation_id uuid NOT NULL,
    price platform.money NOT NULL,
    actor_id uuid NOT NULL,
    delivered_at timestamp with time zone DEFAULT now() NOT NULL,
    returned_at timestamp with time zone,
    CONSTRAINT exchange_loan_price_check CHECK (((price)::numeric > (0)::numeric))
);


--
-- Name: exchange_retained_line; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.exchange_retained_line (
    return_line_id uuid NOT NULL,
    exchange_id uuid NOT NULL,
    line_no integer NOT NULL,
    variation_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    cost platform.money,
    CONSTRAINT exchange_retained_line_cost_check CHECK (((cost)::numeric >= (0)::numeric)),
    CONSTRAINT exchange_retained_line_line_no_check CHECK ((line_no > 0)),
    CONSTRAINT exchange_retained_line_qty_check CHECK (((qty)::numeric > (0)::numeric))
);


--
-- Name: gift_option; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.gift_option (
    code text NOT NULL,
    kind text NOT NULL,
    label text NOT NULL,
    price platform.money DEFAULT 0 NOT NULL,
    sort_order smallint DEFAULT 100 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    CONSTRAINT gift_option_kind_check CHECK ((kind = ANY (ARRAY['wrap'::text, 'color'::text, 'flower'::text]))),
    CONSTRAINT gift_option_price_check CHECK (((price)::numeric >= (0)::numeric))
);


--
-- Name: TABLE gift_option; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON TABLE sales.gift_option IS 'کاغذ، رنگ و گلِ بسته هدیه. افزودن گزینه یک INSERT است، نه مهاجرت.';


--
-- Name: instagram_order_no_seq; Type: SEQUENCE; Schema: sales; Owner: -
--

CREATE SEQUENCE sales.instagram_order_no_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: instagram_order; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.instagram_order (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    order_no text DEFAULT ('IG-'::text || lpad((nextval('sales.instagram_order_no_seq'::regclass))::text, 6, '0'::text)) NOT NULL,
    invoice_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    instagram_username text,
    ship_address text DEFAULT ''::text NOT NULL,
    ship_method text DEFAULT ''::text NOT NULL,
    receiving_account_id uuid,
    status text DEFAULT 'draft'::text NOT NULL,
    payment_state text DEFAULT 'none'::text NOT NULL,
    payment_note text,
    shipping_state text DEFAULT 'not_started'::text NOT NULL,
    tracking_code text,
    version integer DEFAULT 1 NOT NULL,
    reserved_until timestamp with time zone,
    cancel_reason text,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT instagram_confirmed_is_final CHECK (((payment_state = 'confirmed'::text) = (status = 'finalized'::text))),
    CONSTRAINT instagram_order_cancel_reason_check CHECK ((length(cancel_reason) <= 300)),
    CONSTRAINT instagram_order_instagram_username_check CHECK ((instagram_username ~ '^[a-z0-9._]{1,30}$'::text)),
    CONSTRAINT instagram_order_payment_note_check CHECK ((length(payment_note) <= 300)),
    CONSTRAINT instagram_order_payment_state_check CHECK ((payment_state = ANY (ARRAY['none'::text, 'claimed'::text, 'review'::text, 'confirmed'::text]))),
    CONSTRAINT instagram_order_ship_address_check CHECK ((length(ship_address) <= 500)),
    CONSTRAINT instagram_order_ship_method_check CHECK ((length(ship_method) <= 80)),
    CONSTRAINT instagram_order_shipping_state_check CHECK ((shipping_state = ANY (ARRAY['not_started'::text, 'packing'::text, 'ready'::text, 'shipped'::text, 'delivered'::text]))),
    CONSTRAINT instagram_order_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'reserved'::text, 'expired'::text, 'confirming'::text, 'finalized'::text, 'cancelled'::text]))),
    CONSTRAINT instagram_order_tracking_code_check CHECK ((length(tracking_code) <= 80)),
    CONSTRAINT instagram_order_version_check CHECK ((version > 0)),
    CONSTRAINT instagram_reserved_has_deadline CHECK (((status <> 'reserved'::text) OR (reserved_until IS NOT NULL))),
    CONSTRAINT instagram_ship_after_final CHECK (((shipping_state = 'not_started'::text) OR (status = 'finalized'::text)))
);


--
-- Name: instagram_payment; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.instagram_payment (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    order_id uuid NOT NULL,
    account_id uuid NOT NULL,
    amount platform.money NOT NULL,
    ref_no text NOT NULL,
    ref_key text NOT NULL,
    paid_at timestamp with time zone NOT NULL,
    paid_date date NOT NULL,
    order_version integer NOT NULL,
    payment_id uuid,
    verified_by uuid NOT NULL,
    verified_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT instagram_payment_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT instagram_payment_ref_no_check CHECK (((length(btrim(ref_no)) >= 1) AND (length(btrim(ref_no)) <= 64)))
);


--
-- Name: invoice_gift; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.invoice_gift (
    invoice_id uuid NOT NULL,
    wrap_code text,
    color_code text,
    flower_code text,
    note text,
    hide_prices boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE invoice_gift; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON TABLE sales.invoice_gift IS 'بسته‌بندی هدیه یک فاکتور. نبودِ سطر یعنی هدیه نیست.';


--
-- Name: invoice_number; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.invoice_number (
    invoice_id uuid NOT NULL,
    number text NOT NULL,
    CONSTRAINT invoice_number_number_check CHECK (((number ~ '^[1-9][0-9]*$'::text) AND (length(number) <= 64)))
);


--
-- Name: invoice_number_counter; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.invoice_number_counter (
    singleton boolean DEFAULT true NOT NULL,
    last_value numeric NOT NULL,
    CONSTRAINT invoice_number_counter_last_value_check CHECK (((last_value >= (0)::numeric) AND (last_value = trunc(last_value)))),
    CONSTRAINT invoice_number_counter_singleton_check CHECK (singleton)
);


--
-- Name: invoice_review; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.invoice_review (
    invoice_id uuid NOT NULL,
    reason text NOT NULL,
    actor_id uuid NOT NULL,
    marked_at timestamp with time zone DEFAULT now() NOT NULL,
    manager_request_id uuid,
    CONSTRAINT invoice_review_reason_check CHECK (((length(TRIM(BOTH FROM reason)) >= 1) AND (length(TRIM(BOTH FROM reason)) <= 200)))
);


--
-- Name: lost_sale; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.lost_sale (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    branch_id uuid NOT NULL,
    product_id uuid,
    variation_id uuid,
    requested_size text,
    requested_color text,
    reason text DEFAULT 'out_of_stock'::text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid
);


--
-- Name: measure_key; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.measure_key (
    key text NOT NULL,
    label text NOT NULL,
    unit text DEFAULT 'cm'::text NOT NULL,
    min_value numeric(6,1) NOT NULL,
    max_value numeric(6,1) NOT NULL,
    group_key text DEFAULT 'general'::text NOT NULL,
    sort_order smallint DEFAULT 100 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    tolerance_cm numeric(6,1) DEFAULT 3.0 NOT NULL,
    CONSTRAINT measure_key_tolerance_cm_check CHECK ((tolerance_cm > (0)::numeric)),
    CONSTRAINT measure_range CHECK ((max_value > min_value))
);


--
-- Name: TABLE measure_key; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON TABLE sales.measure_key IS 'کلیدهای مجاز اندازه بدن — با برچسب، واحد و بازه. فرم از همین ساخته می‌شود.';


--
-- Name: COLUMN measure_key.tolerance_cm; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON COLUMN sales.measure_key.tolerance_cm IS 'چند واحد اختلاف هنوز «می‌خورد». دو سانت روی سینه هیچ است، روی کفش یک سایز.';


--
-- Name: open_exchange; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.open_exchange (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    root_id uuid NOT NULL,
    return_id uuid NOT NULL,
    warehouse_id uuid NOT NULL,
    custody_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    opened_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    closed_at timestamp with time zone,
    adjustment_id uuid,
    refund_id uuid,
    CONSTRAINT open_exchange_check CHECK (((closed_at IS NULL) = (adjustment_id IS NULL)))
);


--
-- Name: provider_callback_event; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.provider_callback_event (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    intent_id uuid NOT NULL,
    event_key uuid NOT NULL,
    payload_hash text NOT NULL,
    signal text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT provider_callback_event_signal_check CHECK ((signal = ANY (ARRAY['OK'::text, 'FAILED'::text])))
);


--
-- Name: provider_merchant_reference; Type: SEQUENCE; Schema: sales; Owner: -
--

CREATE SEQUENCE sales.provider_merchant_reference
    START WITH 10000
    INCREMENT BY 1
    MINVALUE 10000
    MAXVALUE 9999999999
    CACHE 1;


--
-- Name: provider_intent; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.provider_intent (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    invoice_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    provider text NOT NULL,
    channel text NOT NULL,
    idempotency_key uuid NOT NULL,
    config_revision text NOT NULL,
    merchant_reference text DEFAULT (nextval('sales.provider_merchant_reference'::regclass))::text NOT NULL,
    amount platform.money NOT NULL,
    snapshot jsonb NOT NULL,
    snapshot_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT provider_intent_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT provider_intent_channel_check CHECK ((channel = 'online'::text)),
    CONSTRAINT provider_intent_config_revision_check CHECK ((config_revision ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT provider_intent_provider_check CHECK ((provider = ANY (ARRAY['snappay'::text, 'digipay'::text])))
);


--
-- Name: provider_intent_event; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.provider_intent_event (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    intent_id uuid NOT NULL,
    version integer NOT NULL,
    state text NOT NULL,
    operation text NOT NULL,
    claim_id uuid,
    expires_at timestamp with time zone,
    evidence jsonb DEFAULT '{}'::jsonb NOT NULL,
    actor_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT provider_intent_event_operation_check CHECK ((operation = ANY (ARRAY['token'::text, 'verify'::text, 'settle'::text, 'status'::text, 'expire'::text]))),
    CONSTRAINT provider_intent_event_state_check CHECK ((state = ANY (ARRAY['token_claimed'::text, 'token_ready'::text, 'verify_claimed'::text, 'verified'::text, 'settle_claimed'::text, 'settled_evidence'::text, 'status_claimed'::text, 'unknown'::text, 'cancelled_evidence'::text]))),
    CONSTRAINT provider_intent_event_version_check CHECK ((version > 0))
);


--
-- Name: return_approval; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.return_approval (
    id uuid NOT NULL,
    actor_id uuid NOT NULL,
    intent text NOT NULL,
    invoice_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    consumed_by uuid
);


--
-- Name: sale_return_line; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.sale_return_line (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    return_id uuid NOT NULL,
    invoice_line_id uuid NOT NULL,
    qty platform.qty NOT NULL,
    unit_price platform.money NOT NULL,
    net_amount platform.money NOT NULL,
    tax_amount platform.money DEFAULT 0 NOT NULL,
    unit_cost platform.money NOT NULL,
    cogs_amount platform.money NOT NULL,
    restock boolean DEFAULT true NOT NULL,
    condition text DEFAULT 'sellable'::text NOT NULL,
    CONSTRAINT sale_return_line_condition_check CHECK ((condition = ANY (ARRAY['sellable'::text, 'defective'::text]))),
    CONSTRAINT sale_return_line_qty_check CHECK (((qty)::numeric > (0)::numeric))
);


--
-- Name: unposted_revenue; Type: VIEW; Schema: sales; Owner: -
--

CREATE VIEW sales.unposted_revenue AS
 SELECT i.id AS invoice_id,
    sales.invoice_display_number(i.id) AS number,
    i.branch_id,
    i.channel,
    i.occurred_at,
    i.payable_amount,
    i.cogs_amount,
    b.id AS batch_id,
    b.kind AS batch_kind,
    b.business_date
   FROM (sales.invoice i
     LEFT JOIN ledger.posting_batch b ON ((b.id = i.posting_batch_id)))
  WHERE ((i.status = ANY (ARRAY['finalized'::text, 'paid'::text, 'partially_returned'::text, 'returned'::text])) AND ((b.id IS NULL) OR (b.status <> 'posted'::text)));


--
-- Name: web_credit_use; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.web_credit_use (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    customer_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    external_id text NOT NULL,
    amount platform.money NOT NULL,
    total platform.money NOT NULL,
    transfer_ref text,
    actor_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    cancelled_at timestamp with time zone,
    invoice_id uuid,
    checkout boolean DEFAULT false NOT NULL,
    CONSTRAINT web_credit_remainder CHECK (((checkout AND (transfer_ref IS NULL)) OR ((NOT checkout) AND (((amount)::numeric = (total)::numeric) OR (length(TRIM(BOTH FROM COALESCE(transfer_ref, ''::text))) > 0))))),
    CONSTRAINT web_credit_use_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT web_credit_use_check CHECK (((total)::numeric >= (amount)::numeric)),
    CONSTRAINT web_credit_use_check1 CHECK (((cancelled_at IS NULL) OR (invoice_id IS NULL))),
    CONSTRAINT web_credit_use_external_id_check CHECK ((external_id ~ '^[1-9][0-9]{0,18}$'::text))
);


--
-- Name: web_customer_profile; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.web_customer_profile (
    invoice_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    recommendations jsonb DEFAULT '[]'::jsonb NOT NULL,
    height_cm numeric(5,1),
    weight_kg numeric(5,1),
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT web_customer_profile_check CHECK (((height_cm IS NOT NULL) OR (weight_kg IS NOT NULL))),
    CONSTRAINT web_customer_profile_height_cm_check CHECK (((height_cm >= (40)::numeric) AND (height_cm <= (260)::numeric))),
    CONSTRAINT web_customer_profile_weight_kg_check CHECK (((weight_kg >= (2)::numeric) AND (weight_kg <= (400)::numeric)))
);


--
-- Name: web_refund_request; Type: TABLE; Schema: sales; Owner: -
--

CREATE TABLE sales.web_refund_request (
    id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    branch_id uuid NOT NULL,
    payment_method text NOT NULL,
    return_id uuid,
    reviewer_session_id uuid,
    decision_note text
);


--
-- Name: account_balance; Type: VIEW; Schema: treasury; Owner: -
--

CREATE VIEW treasury.account_balance AS
 SELECT a.id,
    a.code,
    a.name,
    a.kind,
    a.branch_id,
    a.ledger_account_code,
    COALESCE(sum(((l.debit)::numeric - (l.credit)::numeric)), (0)::numeric) AS balance
   FROM ((treasury.account a
     LEFT JOIN ledger.journal_line l ON ((l.account_code = a.ledger_account_code)))
     LEFT JOIN ledger.journal_entry e ON (((e.id = l.entry_id) AND (e.status = ANY (ARRAY['confirmed'::text, 'final'::text])))))
  GROUP BY a.id, a.code, a.name, a.kind, a.branch_id, a.ledger_account_code;


--
-- Name: bank_deposit; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.bank_deposit (
    id uuid NOT NULL,
    settlement_id uuid NOT NULL,
    bank_id uuid NOT NULL,
    bank_ref text NOT NULL,
    deposit_date date NOT NULL,
    amount platform.money NOT NULL,
    fee platform.money NOT NULL,
    entry_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT bank_deposit_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT bank_deposit_bank_ref_check CHECK ((bank_ref ~ '^[A-Z0-9]{1,60}$'::text)),
    CONSTRAINT bank_deposit_fee_check CHECK (((fee)::numeric >= (0)::numeric))
);


--
-- Name: cheque; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.cheque (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    direction text NOT NULL,
    branch_id uuid NOT NULL,
    cheque_no text NOT NULL,
    sayad_id text,
    bank_name text NOT NULL,
    bank_branch text,
    account_no text,
    drawer_name text,
    amount platform.money NOT NULL,
    issued_on date NOT NULL,
    due_on date NOT NULL,
    party_type text NOT NULL,
    party_id uuid NOT NULL,
    bank_account_id uuid,
    deposit_account_id uuid,
    status text DEFAULT 'draft'::text NOT NULL,
    client_event_id text,
    note text,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cheque_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT cheque_direction_check CHECK ((direction = ANY (ARRAY['received'::text, 'issued'::text]))),
    CONSTRAINT cheque_due_after_issue CHECK ((due_on >= issued_on)),
    CONSTRAINT cheque_party_matches_direction CHECK ((((direction = 'received'::text) AND (party_type = 'customer'::text)) OR ((direction = 'issued'::text) AND (party_type = 'supplier'::text)))),
    CONSTRAINT cheque_party_type_check CHECK ((party_type = ANY (ARRAY['customer'::text, 'supplier'::text]))),
    CONSTRAINT cheque_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'in_hand'::text, 'deposited'::text, 'endorsed'::text, 'issued'::text, 'cleared'::text, 'bounced'::text, 'settled'::text, 'cancelled'::text]))),
    CONSTRAINT issued_needs_bank_account CHECK (((direction <> 'issued'::text) OR (bank_account_id IS NOT NULL)))
);


--
-- Name: TABLE cheque; Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON TABLE treasury.cheque IS 'برگه چک دریافتی و پرداختی. مبلغ و سررسید تغییرناپذیرند؛ وضعیت فقط با treasury.post_cheque_event حرکت می‌کند.';


--
-- Name: cheque_check; Type: VIEW; Schema: treasury; Owner: -
--

CREATE VIEW treasury.cheque_check AS
 WITH led AS (
         SELECT l_1.account_code,
            sum(((l_1.debit)::numeric - (l_1.credit)::numeric)) AS dr_net,
            sum(((l_1.credit)::numeric - (l_1.debit)::numeric)) AS cr_net
           FROM (ledger.journal_line l_1
             JOIN ledger.journal_entry e ON ((e.id = l_1.entry_id)))
          WHERE ((e.status = ANY (ARRAY['confirmed'::text, 'final'::text])) AND (l_1.account_code = ANY (ARRAY['1501'::text, '1502'::text, '1503'::text, '2401'::text])))
          GROUP BY l_1.account_code
        ), sub AS (
         SELECT '1501'::text AS account_code,
            COALESCE(sum((cheque.amount)::numeric), (0)::numeric) AS total
           FROM treasury.cheque
          WHERE ((cheque.direction = 'received'::text) AND (cheque.status = 'in_hand'::text))
        UNION ALL
         SELECT '1502'::text,
            COALESCE(sum((cheque.amount)::numeric), (0)::numeric) AS "coalesce"
           FROM treasury.cheque
          WHERE ((cheque.direction = 'received'::text) AND (cheque.status = 'deposited'::text))
        UNION ALL
         SELECT '1503'::text,
            COALESCE(sum((cheque.amount)::numeric), (0)::numeric) AS "coalesce"
           FROM treasury.cheque
          WHERE ((cheque.direction = 'received'::text) AND (cheque.status = 'bounced'::text))
        UNION ALL
         SELECT '2401'::text,
            COALESCE(sum((cheque.amount)::numeric), (0)::numeric) AS "coalesce"
           FROM treasury.cheque
          WHERE ((cheque.direction = 'issued'::text) AND (cheque.status = ANY (ARRAY['issued'::text, 'bounced'::text])))
        )
 SELECT s.account_code,
    a.name AS account_name,
        CASE
            WHEN (s.account_code = '2401'::text) THEN COALESCE(l.cr_net, (0)::numeric)
            ELSE COALESCE(l.dr_net, (0)::numeric)
        END AS ledger_balance,
    s.total AS cheque_total,
    (
        CASE
            WHEN (s.account_code = '2401'::text) THEN COALESCE(l.cr_net, (0)::numeric)
            ELSE COALESCE(l.dr_net, (0)::numeric)
        END - s.total) AS diff
   FROM ((sub s
     LEFT JOIN led l ON ((l.account_code = s.account_code)))
     LEFT JOIN ledger.account a ON ((a.code = s.account_code)));


--
-- Name: VIEW cheque_check; Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON VIEW treasury.cheque_check IS 'تطبیق مانده حساب‌های چک در دفتر با جمع برگه‌های باز. diff باید همیشه صفر باشد.';


--
-- Name: cheque_due; Type: VIEW; Schema: treasury; Owner: -
--

CREATE VIEW treasury.cheque_due AS
 SELECT c.id,
    c.number,
    c.direction,
    c.cheque_no,
    c.sayad_id,
    c.bank_name,
    c.amount,
    c.due_on,
    c.status,
    c.party_type,
    c.party_id,
    COALESCE(cu.full_name, sp.name, c.drawer_name) AS party_name,
    (c.due_on - platform.business_date()) AS days_left,
        CASE
            WHEN (c.due_on < platform.business_date()) THEN 'overdue'::text
            WHEN (c.due_on <= (platform.business_date() + (( SELECT setting.value
               FROM platform.setting
              WHERE (setting.key = 'cheque.due_warning_days'::text)))::integer)) THEN 'due_soon'::text
            ELSE 'future'::text
        END AS urgency
   FROM ((treasury.cheque c
     LEFT JOIN sales.customer cu ON (((c.party_type = 'customer'::text) AND (cu.id = c.party_id))))
     LEFT JOIN purchasing.supplier sp ON (((c.party_type = 'supplier'::text) AND (sp.id = c.party_id))))
  WHERE (c.status = ANY (ARRAY['in_hand'::text, 'deposited'::text, 'issued'::text, 'endorsed'::text, 'bounced'::text]));


--
-- Name: cheque_event; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.cheque_event (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    cheque_id uuid NOT NULL,
    seq smallint NOT NULL,
    action text NOT NULL,
    from_status text NOT NULL,
    to_status text NOT NULL,
    occurred_on date NOT NULL,
    amount platform.money NOT NULL,
    entry_id uuid,
    account_id uuid,
    party_type text,
    party_id uuid,
    note text,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cheque_event_action_check CHECK ((action = ANY (ARRAY['receive'::text, 'deposit'::text, 'clear'::text, 'bounce'::text, 'endorse'::text, 'settle'::text, 'issue'::text, 'pay'::text, 'cancel'::text])))
);


--
-- Name: cheque_ledger; Type: VIEW; Schema: treasury; Owner: -
--

CREATE VIEW treasury.cheque_ledger AS
 SELECT c.id AS cheque_id,
    c.number,
    c.direction,
    c.cheque_no,
    c.amount,
    c.due_on,
    e.seq,
    e.action,
    e.from_status,
    e.to_status,
    e.occurred_on,
    e.entry_id,
    j.number AS entry_no,
    e.note
   FROM ((treasury.cheque c
     JOIN treasury.cheque_event e ON ((e.cheque_id = c.id)))
     LEFT JOIN ledger.journal_entry j ON ((j.id = e.entry_id)))
  ORDER BY c.id, e.seq;


--
-- Name: receipt_allocation; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.receipt_allocation (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    receipt_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    amount platform.money NOT NULL,
    actor_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT receipt_allocation_amount_check CHECK (((amount)::numeric > (0)::numeric))
);


--
-- Name: transaction; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.transaction (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    purpose text NOT NULL,
    from_account_id uuid,
    to_account_id uuid,
    party_type text,
    party_id uuid,
    expense_account_code text,
    amount platform.money NOT NULL,
    shift_id uuid,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    entry_id uuid,
    client_event_id text,
    ref_no text,
    note text,
    created_by uuid,
    CONSTRAINT expense_needs_account CHECK (((purpose <> 'expense'::text) OR (expense_account_code IS NOT NULL))),
    CONSTRAINT party_required CHECK (((purpose <> ALL (ARRAY['supplier_payment'::text, 'customer_receipt'::text])) OR (party_id IS NOT NULL))),
    CONSTRAINT transaction_amount_check CHECK (((amount)::numeric > (0)::numeric)),
    CONSTRAINT transaction_direction_shape CHECK ((((purpose = 'transfer'::text) AND (from_account_id IS NOT NULL) AND (to_account_id IS NOT NULL) AND (from_account_id <> to_account_id)) OR ((purpose = ANY (ARRAY['supplier_payment'::text, 'expense'::text])) AND (from_account_id IS NOT NULL) AND (to_account_id IS NULL)) OR ((purpose = ANY (ARRAY['customer_receipt'::text, 'capital'::text])) AND (to_account_id IS NOT NULL) AND (from_account_id IS NULL)))),
    CONSTRAINT transaction_party_type_check CHECK ((party_type = ANY (ARRAY['supplier'::text, 'customer'::text, 'user'::text, 'other'::text]))),
    CONSTRAINT transaction_purpose_check CHECK ((purpose = ANY (ARRAY['supplier_payment'::text, 'customer_receipt'::text, 'expense'::text, 'capital'::text, 'transfer'::text]))),
    CONSTRAINT transaction_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'posted'::text, 'cancelled'::text])))
);


--
-- Name: customer_receipt_source; Type: VIEW; Schema: treasury; Owner: -
--

CREATE VIEW treasury.customer_receipt_source AS
 SELECT t.id,
    t.number,
    t.branch_id,
    t.party_id,
    t.amount,
    t.occurred_at,
    t.ref_no,
    t.to_account_id,
    ((t.amount)::numeric - COALESCE(( SELECT sum((a.amount)::numeric) AS sum
           FROM treasury.receipt_allocation a
          WHERE (a.receipt_id = t.id)), (0)::numeric)) AS available
   FROM (treasury.transaction t
     JOIN ledger.journal_entry e ON ((e.id = t.entry_id)))
  WHERE ((t.purpose = 'customer_receipt'::text) AND (t.status = 'posted'::text) AND (t.party_type = 'customer'::text) AND (e.ref_type = 'treasury_transaction'::text) AND (e.ref_id = t.id) AND (e.branch_id = t.branch_id) AND (e.reverses_id IS NULL) AND (e.status <> 'draft'::text) AND (NOT (EXISTS ( SELECT
           FROM ledger.journal_entry r
          WHERE (r.reverses_id = e.id)))));


--
-- Name: payment_method; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.payment_method (
    code text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    settlement_days smallint DEFAULT 0 NOT NULL,
    fee_percent numeric(5,3) DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    requires_ref boolean DEFAULT false NOT NULL,
    CONSTRAINT payment_method_kind_check CHECK ((kind = ANY (ARRAY['cash'::text, 'card_reader'::text, 'transfer'::text, 'gateway'::text, 'credit'::text, 'points'::text, 'gift_card'::text])))
);


--
-- Name: settlement; Type: TABLE; Schema: treasury; Owner: -
--

CREATE TABLE treasury.settlement (
    id uuid DEFAULT platform.uuid_v7() NOT NULL,
    number text,
    branch_id uuid NOT NULL,
    source_account_id uuid NOT NULL,
    bank_account_id uuid NOT NULL,
    period_from date NOT NULL,
    period_to date NOT NULL,
    gross_amount platform.money DEFAULT 0 NOT NULL,
    fee_amount platform.money DEFAULT 0 NOT NULL,
    net_amount platform.money DEFAULT 0 NOT NULL,
    bank_reported_amount platform.money,
    status text DEFAULT 'draft'::text NOT NULL,
    entry_id uuid,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    note text,
    created_by uuid,
    requires_deposit boolean DEFAULT false NOT NULL,
    CONSTRAINT settlement_check CHECK ((period_to >= period_from)),
    CONSTRAINT settlement_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'posted'::text, 'cancelled'::text]))),
    CONSTRAINT source_is_not_bank CHECK ((source_account_id <> bank_account_id))
);


--
-- Name: settlement_terms; Type: VIEW; Schema: treasury; Owner: -
--

CREATE VIEW treasury.settlement_terms AS
 SELECT a.id,
    a.code,
    a.name,
    a.kind,
    a.settlement_days,
    a.fee_percent,
    a.is_active,
    b.name AS settles_to
   FROM (treasury.account a
     LEFT JOIN treasury.account b ON ((b.id = a.settlement_account_id)))
  WHERE (a.kind = ANY (ARRAY['card_terminal'::text, 'gateway'::text]));


--
-- Name: terminal_driver; Type: VIEW; Schema: treasury; Owner: -
--

CREATE VIEW treasury.terminal_driver AS
 SELECT a.id AS account_id,
    a.code AS account_code,
    a.name AS account_name,
    a.kind,
    a.branch_id,
    a.driver_code,
    d.label AS driver_label,
    d.vendor,
    d.sdk_doc_url,
    d.is_implemented,
    a.driver_config
   FROM (treasury.account a
     LEFT JOIN platform.device_driver d ON ((d.code = a.driver_code)))
  WHERE ((a.kind = ANY (ARRAY['card_terminal'::text, 'gateway'::text])) AND a.is_active);


--
-- Name: VIEW terminal_driver; Type: COMMENT; Schema: treasury; Owner: -
--

COMMENT ON VIEW treasury.terminal_driver IS 'هر پایانه و درایورش. driver_code تهی یعنی هنوز دستگاهی وصل نشده.';


--
-- Name: auth_attempt id; Type: DEFAULT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.auth_attempt ALTER COLUMN id SET DEFAULT nextval('identity.auth_attempt_id_seq'::regclass);


--
-- Name: posting_rule id; Type: DEFAULT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_rule ALTER COLUMN id SET DEFAULT nextval('ledger.posting_rule_id_seq'::regclass);


--
-- Name: audit_log id; Type: DEFAULT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.audit_log ALTER COLUMN id SET DEFAULT nextval('platform.audit_log_id_seq'::regclass);


--
-- Name: outbox_message id; Type: DEFAULT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.outbox_message ALTER COLUMN id SET DEFAULT nextval('platform.outbox_message_id_seq'::regclass);


--
-- Name: attribute_term attribute_term_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.attribute_term
    ADD CONSTRAINT attribute_term_pkey PRIMARY KEY (kind, normalized);


--
-- Name: brand brand_name_key; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.brand
    ADD CONSTRAINT brand_name_key UNIQUE (name);


--
-- Name: brand brand_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.brand
    ADD CONSTRAINT brand_pkey PRIMARY KEY (id);


--
-- Name: category category_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.category
    ADD CONSTRAINT category_pkey PRIMARY KEY (id);


--
-- Name: price price_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.price
    ADD CONSTRAINT price_pkey PRIMARY KEY (id);


--
-- Name: product product_code_key; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.product
    ADD CONSTRAINT product_code_key UNIQUE (code);


--
-- Name: product product_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.product
    ADD CONSTRAINT product_pkey PRIMARY KEY (id);


--
-- Name: season season_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.season
    ADD CONSTRAINT season_pkey PRIMARY KEY (code);


--
-- Name: variation variation_barcode_key; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation
    ADD CONSTRAINT variation_barcode_key UNIQUE (barcode);


--
-- Name: variation_measure variation_measure_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation_measure
    ADD CONSTRAINT variation_measure_pkey PRIMARY KEY (variation_id, key);


--
-- Name: variation variation_pkey; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation
    ADD CONSTRAINT variation_pkey PRIMARY KEY (id);


--
-- Name: variation variation_product_id_color_size_key; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation
    ADD CONSTRAINT variation_product_id_color_size_key UNIQUE (product_id, color, size);


--
-- Name: variation variation_qr_token_key; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation
    ADD CONSTRAINT variation_qr_token_key UNIQUE (qr_token);


--
-- Name: variation variation_sku_key; Type: CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation
    ADD CONSTRAINT variation_sku_key UNIQUE (sku);


--
-- Name: api_client api_client_key_hash_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.api_client
    ADD CONSTRAINT api_client_key_hash_key UNIQUE (key_hash);


--
-- Name: api_client api_client_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.api_client
    ADD CONSTRAINT api_client_pkey PRIMARY KEY (id);


--
-- Name: app_user app_user_mobile_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.app_user
    ADD CONSTRAINT app_user_mobile_key UNIQUE (mobile);


--
-- Name: app_user app_user_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.app_user
    ADD CONSTRAINT app_user_pkey PRIMARY KEY (id);


--
-- Name: app_user app_user_username_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.app_user
    ADD CONSTRAINT app_user_username_key UNIQUE (username);


--
-- Name: approval_request approval_request_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.approval_request
    ADD CONSTRAINT approval_request_pkey PRIMARY KEY (id);


--
-- Name: auth_attempt auth_attempt_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.auth_attempt
    ADD CONSTRAINT auth_attempt_pkey PRIMARY KEY (id);


--
-- Name: device device_fingerprint_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.device
    ADD CONSTRAINT device_fingerprint_key UNIQUE (fingerprint);


--
-- Name: device device_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.device
    ADD CONSTRAINT device_pkey PRIMARY KEY (id);


--
-- Name: pending_login pending_login_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.pending_login
    ADD CONSTRAINT pending_login_pkey PRIMARY KEY (id);


--
-- Name: pending_login pending_login_token_hash_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.pending_login
    ADD CONSTRAINT pending_login_token_hash_key UNIQUE (token_hash);


--
-- Name: permission_rule permission_rule_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.permission_rule
    ADD CONSTRAINT permission_rule_pkey PRIMARY KEY (role_code, operation);


--
-- Name: recovery_code recovery_code_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.recovery_code
    ADD CONSTRAINT recovery_code_pkey PRIMARY KEY (id);


--
-- Name: recovery_code recovery_code_user_id_code_hash_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.recovery_code
    ADD CONSTRAINT recovery_code_user_id_code_hash_key UNIQUE (user_id, code_hash);


--
-- Name: role role_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.role
    ADD CONSTRAINT role_pkey PRIMARY KEY (code);


--
-- Name: session session_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);


--
-- Name: session session_token_hash_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_token_hash_key UNIQUE (token_hash);


--
-- Name: sms_challenge sms_challenge_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.sms_challenge
    ADD CONSTRAINT sms_challenge_pkey PRIMARY KEY (id);


--
-- Name: sms_factor sms_factor_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.sms_factor
    ADD CONSTRAINT sms_factor_pkey PRIMARY KEY (user_id);


--
-- Name: staff_bonus_decision staff_bonus_decision_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus_decision
    ADD CONSTRAINT staff_bonus_decision_pkey PRIMARY KEY (bonus_id);


--
-- Name: staff_bonus staff_bonus_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus
    ADD CONSTRAINT staff_bonus_pkey PRIMARY KEY (id);


--
-- Name: staff_bonus_settlement staff_bonus_settlement_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus_settlement
    ADD CONSTRAINT staff_bonus_settlement_pkey PRIMARY KEY (bonus_id);


--
-- Name: staff_withdrawal staff_withdrawal_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal
    ADD CONSTRAINT staff_withdrawal_pkey PRIMARY KEY (id);


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal_revision
    ADD CONSTRAINT staff_withdrawal_revision_pkey PRIMARY KEY (withdrawal_id, version);


--
-- Name: staff_withdrawal_settlement staff_withdrawal_settlement_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal_settlement
    ADD CONSTRAINT staff_withdrawal_settlement_pkey PRIMARY KEY (withdrawal_id, version);


--
-- Name: totp_enrollment totp_enrollment_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.totp_enrollment
    ADD CONSTRAINT totp_enrollment_pkey PRIMARY KEY (user_id);


--
-- Name: user_role user_role_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.user_role
    ADD CONSTRAINT user_role_pkey PRIMARY KEY (user_id, role_code);


--
-- Name: webauthn_challenge webauthn_challenge_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.webauthn_challenge
    ADD CONSTRAINT webauthn_challenge_pkey PRIMARY KEY (id);


--
-- Name: webauthn_credential webauthn_credential_credential_id_key; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.webauthn_credential
    ADD CONSTRAINT webauthn_credential_credential_id_key UNIQUE (credential_id);


--
-- Name: webauthn_credential webauthn_credential_pkey; Type: CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.webauthn_credential
    ADD CONSTRAINT webauthn_credential_pkey PRIMARY KEY (id);


--
-- Name: cost_layer cost_layer_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.cost_layer
    ADD CONSTRAINT cost_layer_pkey PRIMARY KEY (id);


--
-- Name: stock_balance stock_balance_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_balance
    ADD CONSTRAINT stock_balance_pkey PRIMARY KEY (variation_id, warehouse_id);


--
-- Name: stock_count stock_count_branch_id_number_key; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count
    ADD CONSTRAINT stock_count_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: stock_count_line stock_count_line_count_id_variation_id_key; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count_line
    ADD CONSTRAINT stock_count_line_count_id_variation_id_key UNIQUE (count_id, variation_id);


--
-- Name: stock_count_line stock_count_line_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count_line
    ADD CONSTRAINT stock_count_line_pkey PRIMARY KEY (id);


--
-- Name: stock_count stock_count_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count
    ADD CONSTRAINT stock_count_pkey PRIMARY KEY (id);


--
-- Name: stock_movement stock_movement_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_movement
    ADD CONSTRAINT stock_movement_pkey PRIMARY KEY (id);


--
-- Name: stock_reservation stock_reservation_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_reservation
    ADD CONSTRAINT stock_reservation_pkey PRIMARY KEY (id);


--
-- Name: transfer_line transfer_line_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer_line
    ADD CONSTRAINT transfer_line_pkey PRIMARY KEY (id);


--
-- Name: transfer_line transfer_line_transfer_id_variation_id_key; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer_line
    ADD CONSTRAINT transfer_line_transfer_id_variation_id_key UNIQUE (transfer_id, variation_id);


--
-- Name: transfer transfer_number_key; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer
    ADD CONSTRAINT transfer_number_key UNIQUE (number);


--
-- Name: transfer transfer_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer
    ADD CONSTRAINT transfer_pkey PRIMARY KEY (id);


--
-- Name: warehouse warehouse_code_key; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.warehouse
    ADD CONSTRAINT warehouse_code_key UNIQUE (code);


--
-- Name: warehouse warehouse_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.warehouse
    ADD CONSTRAINT warehouse_pkey PRIMARY KEY (id);


--
-- Name: web_order_reservation web_order_reservation_actor_id_external_id_key; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.web_order_reservation
    ADD CONSTRAINT web_order_reservation_actor_id_external_id_key UNIQUE (actor_id, external_id);


--
-- Name: web_order_reservation web_order_reservation_pkey; Type: CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.web_order_reservation
    ADD CONSTRAINT web_order_reservation_pkey PRIMARY KEY (id);


--
-- Name: account account_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (code);


--
-- Name: cost_center cost_center_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.cost_center
    ADD CONSTRAINT cost_center_pkey PRIMARY KEY (code);


--
-- Name: fiscal_year fiscal_year_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.fiscal_year
    ADD CONSTRAINT fiscal_year_pkey PRIMARY KEY (id);


--
-- Name: journal_entry journal_entry_branch_id_fiscal_year_number_key; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_entry
    ADD CONSTRAINT journal_entry_branch_id_fiscal_year_number_key UNIQUE (branch_id, fiscal_year, number);


--
-- Name: journal_entry journal_entry_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_entry
    ADD CONSTRAINT journal_entry_pkey PRIMARY KEY (id);


--
-- Name: journal_line journal_line_entry_id_line_no_key; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_line
    ADD CONSTRAINT journal_line_entry_id_line_no_key UNIQUE (entry_id, line_no);


--
-- Name: journal_line journal_line_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_line
    ADD CONSTRAINT journal_line_pkey PRIMARY KEY (id);


--
-- Name: manual_account manual_account_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.manual_account
    ADD CONSTRAINT manual_account_pkey PRIMARY KEY (code);


--
-- Name: posting_batch posting_batch_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_batch
    ADD CONSTRAINT posting_batch_pkey PRIMARY KEY (id);


--
-- Name: posting_rule posting_rule_event_type_leg_side_key; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_rule
    ADD CONSTRAINT posting_rule_event_type_leg_side_key UNIQUE (event_type, leg, side);


--
-- Name: posting_rule posting_rule_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_rule
    ADD CONSTRAINT posting_rule_pkey PRIMARY KEY (id);


--
-- Name: audit_checkpoint audit_checkpoint_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.audit_checkpoint
    ADD CONSTRAINT audit_checkpoint_pkey PRIMARY KEY (singleton);


--
-- Name: audit_log audit_log_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);


--
-- Name: backup_event backup_event_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.backup_event
    ADD CONSTRAINT backup_event_pkey PRIMARY KEY (id);


--
-- Name: bale_backup bale_backup_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.bale_backup
    ADD CONSTRAINT bale_backup_pkey PRIMARY KEY (due_day);


--
-- Name: branch branch_code_key; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.branch
    ADD CONSTRAINT branch_code_key UNIQUE (code);


--
-- Name: branch branch_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.branch
    ADD CONSTRAINT branch_pkey PRIMARY KEY (id);


--
-- Name: calendar_day calendar_day_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.calendar_day
    ADD CONSTRAINT calendar_day_pkey PRIMARY KEY (date_g);


--
-- Name: device_driver device_driver_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.device_driver
    ADD CONSTRAINT device_driver_pkey PRIMARY KEY (code);


--
-- Name: document_counter document_counter_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.document_counter
    ADD CONSTRAINT document_counter_pkey PRIMARY KEY (branch_id, doc_type, fiscal_year);


--
-- Name: external_id_map external_id_map_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.external_id_map
    ADD CONSTRAINT external_id_map_pkey PRIMARY KEY (source, entity_type, external_id);


--
-- Name: inbox_message inbox_message_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.inbox_message
    ADD CONSTRAINT inbox_message_pkey PRIMARY KEY (source, event_id);


--
-- Name: invoice_sms_dispatch invoice_sms_dispatch_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.invoice_sms_dispatch
    ADD CONSTRAINT invoice_sms_dispatch_pkey PRIMARY KEY (invoice_id);


--
-- Name: manager_digest manager_digest_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.manager_digest
    ADD CONSTRAINT manager_digest_pkey PRIMARY KEY (report_date);


--
-- Name: melipayamak_credential melipayamak_credential_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.melipayamak_credential
    ADD CONSTRAINT melipayamak_credential_pkey PRIMARY KEY (singleton);


--
-- Name: outbox_message outbox_message_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.outbox_message
    ADD CONSTRAINT outbox_message_pkey PRIMARY KEY (id);


--
-- Name: receipt_access receipt_access_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_access
    ADD CONSTRAINT receipt_access_pkey PRIMARY KEY (id);


--
-- Name: receipt_access receipt_access_session_hash_key; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_access
    ADD CONSTRAINT receipt_access_session_hash_key UNIQUE (session_hash);


--
-- Name: receipt_link_policy receipt_link_policy_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_link_policy
    ADD CONSTRAINT receipt_link_policy_pkey PRIMARY KEY (singleton);


--
-- Name: receipt_print_job receipt_print_job_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_print_job
    ADD CONSTRAINT receipt_print_job_pkey PRIMARY KEY (id);


--
-- Name: receipt_print_station receipt_print_station_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_print_station
    ADD CONSTRAINT receipt_print_station_pkey PRIMARY KEY (branch_id);


--
-- Name: restore_drill restore_drill_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.restore_drill
    ADD CONSTRAINT restore_drill_pkey PRIMARY KEY (id);


--
-- Name: setting_group setting_group_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.setting_group
    ADD CONSTRAINT setting_group_pkey PRIMARY KEY (key);


--
-- Name: setting setting_pkey; Type: CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.setting
    ADD CONSTRAINT setting_pkey PRIMARY KEY (key);


--
-- Name: purchase_order purchase_order_branch_id_number_key; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order
    ADD CONSTRAINT purchase_order_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: purchase_order_line purchase_order_line_order_id_variation_id_key; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order_line
    ADD CONSTRAINT purchase_order_line_order_id_variation_id_key UNIQUE (order_id, variation_id);


--
-- Name: purchase_order_line purchase_order_line_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order_line
    ADD CONSTRAINT purchase_order_line_pkey PRIMARY KEY (id);


--
-- Name: purchase_order purchase_order_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order
    ADD CONSTRAINT purchase_order_pkey PRIMARY KEY (id);


--
-- Name: purchase_return purchase_return_branch_id_number_key; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return
    ADD CONSTRAINT purchase_return_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: purchase_return_line purchase_return_line_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return_line
    ADD CONSTRAINT purchase_return_line_pkey PRIMARY KEY (id);


--
-- Name: purchase_return_line purchase_return_line_return_id_receipt_line_id_key; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return_line
    ADD CONSTRAINT purchase_return_line_return_id_receipt_line_id_key UNIQUE (return_id, receipt_line_id);


--
-- Name: purchase_return purchase_return_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return
    ADD CONSTRAINT purchase_return_pkey PRIMARY KEY (id);


--
-- Name: receipt receipt_branch_id_number_key; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt
    ADD CONSTRAINT receipt_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: receipt_charge receipt_charge_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_charge
    ADD CONSTRAINT receipt_charge_pkey PRIMARY KEY (id);


--
-- Name: receipt_line receipt_line_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_line
    ADD CONSTRAINT receipt_line_pkey PRIMARY KEY (id);


--
-- Name: receipt receipt_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt
    ADD CONSTRAINT receipt_pkey PRIMARY KEY (id);


--
-- Name: supplier supplier_code_key; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.supplier
    ADD CONSTRAINT supplier_code_key UNIQUE (code);


--
-- Name: supplier supplier_pkey; Type: CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.supplier
    ADD CONSTRAINT supplier_pkey PRIMARY KEY (id);


--
-- Name: cash_shift cash_shift_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.cash_shift
    ADD CONSTRAINT cash_shift_pkey PRIMARY KEY (id);


--
-- Name: checkout_hold checkout_hold_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.checkout_hold
    ADD CONSTRAINT checkout_hold_pkey PRIMARY KEY (invoice_id);


--
-- Name: crm_call crm_call_invoice_id_attempt_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_call
    ADD CONSTRAINT crm_call_invoice_id_attempt_key UNIQUE (invoice_id, attempt);


--
-- Name: crm_call crm_call_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_call
    ADD CONSTRAINT crm_call_pkey PRIMARY KEY (id);


--
-- Name: crm_policy crm_policy_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_policy
    ADD CONSTRAINT crm_policy_pkey PRIMARY KEY (branch_id);


--
-- Name: customer_branch customer_branch_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer_branch
    ADD CONSTRAINT customer_branch_pkey PRIMARY KEY (customer_id, branch_id);


--
-- Name: customer_measure customer_measure_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer_measure
    ADD CONSTRAINT customer_measure_pkey PRIMARY KEY (customer_id, key);


--
-- Name: customer customer_mobile_normalized_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer
    ADD CONSTRAINT customer_mobile_normalized_key UNIQUE (mobile_normalized);


--
-- Name: customer customer_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer
    ADD CONSTRAINT customer_pkey PRIMARY KEY (id);


--
-- Name: exchange_loan exchange_loan_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_loan
    ADD CONSTRAINT exchange_loan_pkey PRIMARY KEY (id);


--
-- Name: exchange exchange_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_pkey PRIMARY KEY (id);


--
-- Name: exchange exchange_replacement_invoice_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_replacement_invoice_id_key UNIQUE (replacement_invoice_id);


--
-- Name: exchange_retained_line exchange_retained_line_exchange_id_line_no_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_retained_line
    ADD CONSTRAINT exchange_retained_line_exchange_id_line_no_key UNIQUE (exchange_id, line_no);


--
-- Name: exchange_retained_line exchange_retained_line_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_retained_line
    ADD CONSTRAINT exchange_retained_line_pkey PRIMARY KEY (return_line_id);


--
-- Name: exchange exchange_return_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_return_id_key UNIQUE (return_id);


--
-- Name: gift_option gift_option_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.gift_option
    ADD CONSTRAINT gift_option_pkey PRIMARY KEY (code);


--
-- Name: instagram_order instagram_order_invoice_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_invoice_id_key UNIQUE (invoice_id);


--
-- Name: instagram_order instagram_order_order_no_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_order_no_key UNIQUE (order_no);


--
-- Name: instagram_order instagram_order_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_pkey PRIMARY KEY (id);


--
-- Name: instagram_payment instagram_payment_account_id_ref_key_paid_date_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_account_id_ref_key_paid_date_key UNIQUE (account_id, ref_key, paid_date);


--
-- Name: instagram_payment instagram_payment_order_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_order_id_key UNIQUE (order_id);


--
-- Name: instagram_payment instagram_payment_payment_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_payment_id_key UNIQUE (payment_id);


--
-- Name: instagram_payment instagram_payment_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_pkey PRIMARY KEY (id);


--
-- Name: invoice_archive invoice_archive_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_archive
    ADD CONSTRAINT invoice_archive_pkey PRIMARY KEY (invoice_id);


--
-- Name: invoice invoice_branch_id_number_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: invoice invoice_client_event_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_client_event_id_key UNIQUE (client_event_id);


--
-- Name: invoice_gift invoice_gift_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_gift
    ADD CONSTRAINT invoice_gift_pkey PRIMARY KEY (invoice_id);


--
-- Name: invoice_line invoice_line_invoice_id_line_no_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_line
    ADD CONSTRAINT invoice_line_invoice_id_line_no_key UNIQUE (invoice_id, line_no);


--
-- Name: invoice_line invoice_line_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_line
    ADD CONSTRAINT invoice_line_pkey PRIMARY KEY (id);


--
-- Name: invoice_number_counter invoice_number_counter_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_number_counter
    ADD CONSTRAINT invoice_number_counter_pkey PRIMARY KEY (singleton);


--
-- Name: invoice_number invoice_number_number_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_number
    ADD CONSTRAINT invoice_number_number_key UNIQUE (number);


--
-- Name: invoice_number invoice_number_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_number
    ADD CONSTRAINT invoice_number_pkey PRIMARY KEY (invoice_id);


--
-- Name: invoice invoice_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_pkey PRIMARY KEY (id);


--
-- Name: invoice invoice_public_token_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_public_token_key UNIQUE (public_token);


--
-- Name: invoice_review invoice_review_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_review
    ADD CONSTRAINT invoice_review_pkey PRIMARY KEY (invoice_id);


--
-- Name: lost_sale lost_sale_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.lost_sale
    ADD CONSTRAINT lost_sale_pkey PRIMARY KEY (id);


--
-- Name: measure_key measure_key_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.measure_key
    ADD CONSTRAINT measure_key_pkey PRIMARY KEY (key);


--
-- Name: open_exchange open_exchange_adjustment_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_adjustment_id_key UNIQUE (adjustment_id);


--
-- Name: open_exchange open_exchange_custody_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_custody_id_key UNIQUE (custody_id);


--
-- Name: open_exchange open_exchange_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_pkey PRIMARY KEY (id);


--
-- Name: open_exchange open_exchange_refund_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_refund_id_key UNIQUE (refund_id);


--
-- Name: open_exchange open_exchange_return_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_return_id_key UNIQUE (return_id);


--
-- Name: provider_callback_event provider_callback_event_intent_id_event_key_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_callback_event
    ADD CONSTRAINT provider_callback_event_intent_id_event_key_key UNIQUE (intent_id, event_key);


--
-- Name: provider_callback_event provider_callback_event_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_callback_event
    ADD CONSTRAINT provider_callback_event_pkey PRIMARY KEY (id);


--
-- Name: provider_intent provider_intent_actor_id_idempotency_key_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent
    ADD CONSTRAINT provider_intent_actor_id_idempotency_key_key UNIQUE (actor_id, idempotency_key);


--
-- Name: provider_intent_event provider_intent_event_intent_id_version_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent_event
    ADD CONSTRAINT provider_intent_event_intent_id_version_key UNIQUE (intent_id, version);


--
-- Name: provider_intent_event provider_intent_event_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent_event
    ADD CONSTRAINT provider_intent_event_pkey PRIMARY KEY (id);


--
-- Name: provider_intent provider_intent_invoice_id_provider_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent
    ADD CONSTRAINT provider_intent_invoice_id_provider_key UNIQUE (invoice_id, provider);


--
-- Name: provider_intent provider_intent_merchant_reference_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent
    ADD CONSTRAINT provider_intent_merchant_reference_key UNIQUE (merchant_reference);


--
-- Name: provider_intent provider_intent_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent
    ADD CONSTRAINT provider_intent_pkey PRIMARY KEY (id);


--
-- Name: return_approval return_approval_actor_id_intent_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.return_approval
    ADD CONSTRAINT return_approval_actor_id_intent_key UNIQUE (actor_id, intent);


--
-- Name: return_approval return_approval_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.return_approval
    ADD CONSTRAINT return_approval_pkey PRIMARY KEY (id);


--
-- Name: sale_return sale_return_branch_id_number_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: sale_return_line sale_return_line_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return_line
    ADD CONSTRAINT sale_return_line_pkey PRIMARY KEY (id);


--
-- Name: sale_return sale_return_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_pkey PRIMARY KEY (id);


--
-- Name: web_credit_use web_credit_use_invoice_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_credit_use
    ADD CONSTRAINT web_credit_use_invoice_id_key UNIQUE (invoice_id);


--
-- Name: web_credit_use web_credit_use_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_credit_use
    ADD CONSTRAINT web_credit_use_pkey PRIMARY KEY (id);


--
-- Name: web_customer_profile web_customer_profile_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_customer_profile
    ADD CONSTRAINT web_customer_profile_pkey PRIMARY KEY (invoice_id);


--
-- Name: web_refund_request web_refund_request_pkey; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_refund_request
    ADD CONSTRAINT web_refund_request_pkey PRIMARY KEY (id);


--
-- Name: web_refund_request web_refund_request_return_id_key; Type: CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_refund_request
    ADD CONSTRAINT web_refund_request_return_id_key UNIQUE (return_id);


--
-- Name: account account_code_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.account
    ADD CONSTRAINT account_code_key UNIQUE (code);


--
-- Name: account account_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);


--
-- Name: bank_deposit bank_deposit_bank_id_bank_ref_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.bank_deposit
    ADD CONSTRAINT bank_deposit_bank_id_bank_ref_key UNIQUE (bank_id, bank_ref);


--
-- Name: bank_deposit bank_deposit_entry_id_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.bank_deposit
    ADD CONSTRAINT bank_deposit_entry_id_key UNIQUE (entry_id);


--
-- Name: bank_deposit bank_deposit_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.bank_deposit
    ADD CONSTRAINT bank_deposit_pkey PRIMARY KEY (id);


--
-- Name: cheque cheque_branch_id_number_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: cheque cheque_client_event_id_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_client_event_id_key UNIQUE (client_event_id);


--
-- Name: cheque cheque_direction_bank_name_cheque_no_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_direction_bank_name_cheque_no_key UNIQUE (direction, bank_name, cheque_no);


--
-- Name: cheque_event cheque_event_cheque_id_seq_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque_event
    ADD CONSTRAINT cheque_event_cheque_id_seq_key UNIQUE (cheque_id, seq);


--
-- Name: cheque_event cheque_event_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque_event
    ADD CONSTRAINT cheque_event_pkey PRIMARY KEY (id);


--
-- Name: cheque cheque_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_pkey PRIMARY KEY (id);


--
-- Name: payment_method payment_method_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment_method
    ADD CONSTRAINT payment_method_pkey PRIMARY KEY (code);


--
-- Name: payment payment_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_pkey PRIMARY KEY (id);


--
-- Name: receipt_allocation receipt_allocation_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.receipt_allocation
    ADD CONSTRAINT receipt_allocation_pkey PRIMARY KEY (id);


--
-- Name: settlement settlement_branch_id_number_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.settlement
    ADD CONSTRAINT settlement_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: settlement settlement_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.settlement
    ADD CONSTRAINT settlement_pkey PRIMARY KEY (id);


--
-- Name: transaction transaction_branch_id_number_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_branch_id_number_key UNIQUE (branch_id, number);


--
-- Name: transaction transaction_client_event_id_key; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_client_event_id_key UNIQUE (client_event_id);


--
-- Name: transaction transaction_pkey; Type: CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_pkey PRIMARY KEY (id);


--
-- Name: price_one_open_per_list; Type: INDEX; Schema: catalog; Owner: -
--

CREATE UNIQUE INDEX price_one_open_per_list ON catalog.price USING btree (variation_id, price_list) WHERE (valid_to IS NULL);


--
-- Name: price_variation_id_price_list_valid_from_idx; Type: INDEX; Schema: catalog; Owner: -
--

CREATE INDEX price_variation_id_price_list_valid_from_idx ON catalog.price USING btree (variation_id, price_list, valid_from DESC);


--
-- Name: api_client_user_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX api_client_user_idx ON identity.api_client USING btree (user_id);


--
-- Name: auth_attempt_ip_at_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX auth_attempt_ip_at_idx ON identity.auth_attempt USING btree (ip, at DESC) WHERE (NOT succeeded);


--
-- Name: auth_attempt_user_id_kind_at_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX auth_attempt_user_id_kind_at_idx ON identity.auth_attempt USING btree (user_id, kind, at DESC) WHERE (NOT succeeded);


--
-- Name: auth_attempt_username_at_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX auth_attempt_username_at_idx ON identity.auth_attempt USING btree (username, at DESC);


--
-- Name: device_branch_id_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX device_branch_id_idx ON identity.device USING btree (branch_id) WHERE is_approved;


--
-- Name: pending_login_user_id_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX pending_login_user_id_idx ON identity.pending_login USING btree (user_id);


--
-- Name: recovery_code_user_id_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX recovery_code_user_id_idx ON identity.recovery_code USING btree (user_id) WHERE (used_at IS NULL);


--
-- Name: session_device_id_user_id_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX session_device_id_user_id_idx ON identity.session USING btree (device_id, user_id);


--
-- Name: session_expires_at_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX session_expires_at_idx ON identity.session USING btree (expires_at) WHERE (revoked_at IS NULL);


--
-- Name: session_user_id_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX session_user_id_idx ON identity.session USING btree (user_id) WHERE (revoked_at IS NULL);


--
-- Name: session_user_id_idx1; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX session_user_id_idx1 ON identity.session USING btree (user_id) WHERE pin_unlocked;


--
-- Name: sms_challenge_rate_ip; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX sms_challenge_rate_ip ON identity.sms_challenge USING btree (ip, created_at);


--
-- Name: sms_challenge_rate_mobile; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX sms_challenge_rate_mobile ON identity.sms_challenge USING btree (mobile, created_at);


--
-- Name: sms_challenge_user; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX sms_challenge_user ON identity.sms_challenge USING btree (user_id, purpose, created_at DESC);


--
-- Name: staff_bonus_owner_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX staff_bonus_owner_idx ON identity.staff_bonus USING btree (owner_id, created_at DESC, id DESC);


--
-- Name: staff_bonus_recent_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX staff_bonus_recent_idx ON identity.staff_bonus USING btree (created_at DESC, id DESC);


--
-- Name: staff_bonus_settlement_batch_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX staff_bonus_settlement_batch_idx ON identity.staff_bonus_settlement USING btree (batch_id);


--
-- Name: staff_withdrawal_owner_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX staff_withdrawal_owner_idx ON identity.staff_withdrawal USING btree (owner_id, created_at DESC, id DESC);


--
-- Name: staff_withdrawal_recent_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX staff_withdrawal_recent_idx ON identity.staff_withdrawal USING btree (created_at DESC, id DESC);


--
-- Name: staff_withdrawal_settlement_batch_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX staff_withdrawal_settlement_batch_idx ON identity.staff_withdrawal_settlement USING btree (batch_id);


--
-- Name: webauthn_challenge_user_id_kind_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX webauthn_challenge_user_id_kind_idx ON identity.webauthn_challenge USING btree (user_id, kind);


--
-- Name: webauthn_credential_user_id_idx; Type: INDEX; Schema: identity; Owner: -
--

CREATE INDEX webauthn_credential_user_id_idx ON identity.webauthn_credential USING btree (user_id);


--
-- Name: cost_layer_fifo_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX cost_layer_fifo_idx ON inventory.cost_layer USING btree (variation_id, warehouse_id, occurred_at, id) WHERE ((qty_left)::numeric > (0)::numeric);


--
-- Name: pos_claim; Type: INDEX; Schema: inventory; Owner: -
--

CREATE UNIQUE INDEX pos_claim ON inventory.stock_reservation USING btree (source_ref, variation_id) WHERE ((source = 'pos_checkout'::text) AND (released_at IS NULL));


--
-- Name: stock_count_warehouse_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX stock_count_warehouse_idx ON inventory.stock_count USING btree (warehouse_id, started_at DESC);


--
-- Name: stock_movement_ref_type_ref_id_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX stock_movement_ref_type_ref_id_idx ON inventory.stock_movement USING btree (ref_type, ref_id);


--
-- Name: stock_movement_variation_id_warehouse_id_occurred_at_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX stock_movement_variation_id_warehouse_id_occurred_at_idx ON inventory.stock_movement USING btree (variation_id, warehouse_id, occurred_at);


--
-- Name: stock_reservation_variation_id_warehouse_id_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX stock_reservation_variation_id_warehouse_id_idx ON inventory.stock_reservation USING btree (variation_id, warehouse_id) WHERE (released_at IS NULL);


--
-- Name: transfer_branch_id_occurred_at_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX transfer_branch_id_occurred_at_idx ON inventory.transfer USING btree (branch_id, occurred_at DESC);


--
-- Name: transfer_from_warehouse_id_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX transfer_from_warehouse_id_idx ON inventory.transfer USING btree (from_warehouse_id);


--
-- Name: transfer_to_warehouse_id_idx; Type: INDEX; Schema: inventory; Owner: -
--

CREATE INDEX transfer_to_warehouse_id_idx ON inventory.transfer USING btree (to_warehouse_id);


--
-- Name: batch_one_per_channel_day; Type: INDEX; Schema: ledger; Owner: -
--

CREATE UNIQUE INDEX batch_one_per_channel_day ON ledger.posting_batch USING btree (branch_id, channel, business_date) WHERE (kind = 'channel_day'::text);


--
-- Name: batch_one_per_shift; Type: INDEX; Schema: ledger; Owner: -
--

CREATE UNIQUE INDEX batch_one_per_shift ON ledger.posting_batch USING btree (shift_id) WHERE (kind = 'shift'::text);


--
-- Name: journal_entry_entry_date_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX journal_entry_entry_date_idx ON ledger.journal_entry USING btree (entry_date);


--
-- Name: journal_entry_ref_type_ref_id_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX journal_entry_ref_type_ref_id_idx ON ledger.journal_entry USING btree (ref_type, ref_id);


--
-- Name: journal_line_account_code_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX journal_line_account_code_idx ON ledger.journal_line USING btree (account_code);


--
-- Name: journal_line_party_type_party_id_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX journal_line_party_type_party_id_idx ON ledger.journal_line USING btree (party_type, party_id);


--
-- Name: manual_entry_reversed_once; Type: INDEX; Schema: ledger; Owner: -
--

CREATE UNIQUE INDEX manual_entry_reversed_once ON ledger.journal_entry USING btree (reverses_id) WHERE ((kind = 'manual'::text) AND (ref_type = 'manual_correction'::text) AND (reverses_id IS NOT NULL));


--
-- Name: posting_rule_one_active_side; Type: INDEX; Schema: ledger; Owner: -
--

CREATE UNIQUE INDEX posting_rule_one_active_side ON ledger.posting_rule USING btree (event_type, leg) WHERE is_active;


--
-- Name: audit_log_correlation_idx; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX audit_log_correlation_idx ON platform.audit_log USING btree (correlation_id) WHERE (correlation_id IS NOT NULL);


--
-- Name: backup_event_kind_time_idx; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX backup_event_kind_time_idx ON platform.backup_event USING btree (kind, occurred_at DESC);


--
-- Name: calendar_day_jy_jm_idx; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX calendar_day_jy_jm_idx ON platform.calendar_day USING btree (jy, jm);


--
-- Name: external_id_map_entity_type_entity_id_idx; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX external_id_map_entity_type_entity_id_idx ON platform.external_id_map USING btree (entity_type, entity_id);


--
-- Name: invoice_hook_pending; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX invoice_hook_pending ON platform.invoice_sms_dispatch USING btree (invoice_id) WHERE webhook_pending;


--
-- Name: invoice_review_history; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX invoice_review_history ON platform.audit_log USING btree (entity_id, id DESC) WHERE ((entity = 'invoice'::text) AND (action = ANY (ARRAY['invoice.hold'::text, 'invoice.resume'::text, 'invoice.manager_hold'::text, 'invoice.manager_resume'::text, 'invoice.manager_cancel'::text, 'invoice.manager_refund'::text])));


--
-- Name: invoice_sms_dispatch_recent; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX invoice_sms_dispatch_recent ON platform.invoice_sms_dispatch USING btree (updated_at DESC);


--
-- Name: invoice_sms_pending; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX invoice_sms_pending ON platform.invoice_sms_dispatch USING btree (invoice_id) WHERE (state = 'pending'::text);


--
-- Name: outbox_due_idx; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX outbox_due_idx ON platform.outbox_message USING btree (next_attempt_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'sending'::text]));


--
-- Name: outbox_pending_entity_idx; Type: INDEX; Schema: platform; Owner: -
--

CREATE UNIQUE INDEX outbox_pending_entity_idx ON platform.outbox_message USING btree (topic, ((payload ->> 'variationId'::text))) WHERE ((status = 'pending'::text) AND (payload ? 'variationId'::text));


--
-- Name: receipt_access_cleanup; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX receipt_access_cleanup ON platform.receipt_access USING btree (created_at);


--
-- Name: receipt_access_mobile_time; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX receipt_access_mobile_time ON platform.receipt_access USING btree (mobile, created_at);


--
-- Name: receipt_print_expiry; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX receipt_print_expiry ON platform.receipt_print_job USING btree (created_at);


--
-- Name: receipt_print_waiting; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX receipt_print_waiting ON platform.receipt_print_job USING btree (branch_id, created_at) WHERE (state = 'offered'::text);


--
-- Name: restore_drill_drilled_on_idx; Type: INDEX; Schema: platform; Owner: -
--

CREATE INDEX restore_drill_drilled_on_idx ON platform.restore_drill USING btree (drilled_on DESC);


--
-- Name: purchase_order_supplier_idx; Type: INDEX; Schema: purchasing; Owner: -
--

CREATE INDEX purchase_order_supplier_idx ON purchasing.purchase_order USING btree (supplier_id, created_at DESC);


--
-- Name: purchase_return_receipt_idx; Type: INDEX; Schema: purchasing; Owner: -
--

CREATE INDEX purchase_return_receipt_idx ON purchasing.purchase_return USING btree (receipt_id);


--
-- Name: receipt_line_order_line_idx; Type: INDEX; Schema: purchasing; Owner: -
--

CREATE INDEX receipt_line_order_line_idx ON purchasing.receipt_line USING btree (order_line_id) WHERE (order_line_id IS NOT NULL);


--
-- Name: supplier_tafsili_no_idx; Type: INDEX; Schema: purchasing; Owner: -
--

CREATE UNIQUE INDEX supplier_tafsili_no_idx ON purchasing.supplier USING btree (tafsili_no);


--
-- Name: checkout_due; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX checkout_due ON sales.checkout_hold USING btree (expires_at) WHERE ((state = 'active'::text) AND (expires_at IS NOT NULL));


--
-- Name: crm_seller_month; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX crm_seller_month ON sales.crm_call USING btree (called_at, seller_id) WHERE (score IS NOT NULL);


--
-- Name: customer_branch_branch_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX customer_branch_branch_idx ON sales.customer_branch USING btree (branch_id, customer_id);


--
-- Name: customer_tafsili_no_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE UNIQUE INDEX customer_tafsili_no_idx ON sales.customer USING btree (tafsili_no);


--
-- Name: exchange_loan_case; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX exchange_loan_case ON sales.exchange_loan USING btree (case_id);


--
-- Name: exchange_original_invoice_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX exchange_original_invoice_id_idx ON sales.exchange USING btree (original_invoice_id);


--
-- Name: exchange_receipt_root_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX exchange_receipt_root_idx ON sales.exchange USING btree (receipt_root_id) WHERE (receipt_root_id IS NOT NULL);


--
-- Name: instagram_order_customer_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX instagram_order_customer_id_idx ON sales.instagram_order USING btree (customer_id) WHERE (status = ANY (ARRAY['draft'::text, 'reserved'::text, 'expired'::text]));


--
-- Name: instagram_order_instagram_username_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX instagram_order_instagram_username_idx ON sales.instagram_order USING btree (instagram_username) WHERE (status = ANY (ARRAY['draft'::text, 'reserved'::text, 'expired'::text]));


--
-- Name: instagram_order_status_reserved_until_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX instagram_order_status_reserved_until_idx ON sales.instagram_order USING btree (status, reserved_until);


--
-- Name: invoice_branch_id_occurred_at_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_branch_id_occurred_at_idx ON sales.invoice USING btree (branch_id, occurred_at DESC);


--
-- Name: invoice_branch_number_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_branch_number_idx ON sales.invoice USING btree (branch_id, number) WHERE (number IS NOT NULL);


--
-- Name: INDEX invoice_branch_number_idx; Type: COMMENT; Schema: sales; Owner: -
--

COMMENT ON INDEX sales.invoice_branch_number_idx IS 'یافتن فاکتور از روی شماره رسید، در دامنه شعبه. شماره در سطح شعبه یکتاست، نه سراسری.';


--
-- Name: invoice_customer_id_occurred_at_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_customer_id_occurred_at_idx ON sales.invoice USING btree (customer_id, occurred_at DESC);


--
-- Name: invoice_line_variation_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_line_variation_id_idx ON sales.invoice_line USING btree (variation_id);


--
-- Name: invoice_manager_queue; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_manager_queue ON sales.invoice_review USING btree (marked_at, invoice_id) WHERE (manager_request_id IS NOT NULL);


--
-- Name: invoice_posting_batch_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_posting_batch_id_idx ON sales.invoice USING btree (posting_batch_id);


--
-- Name: invoice_shift_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_shift_id_idx ON sales.invoice USING btree (shift_id);


--
-- Name: invoice_status_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_status_idx ON sales.invoice USING btree (status) WHERE (status = ANY (ARRAY['draft'::text, 'confirmed'::text, 'partially_paid'::text]));


--
-- Name: invoice_workspace_recent; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX invoice_workspace_recent ON sales.invoice USING btree (branch_id, occurred_at DESC, id DESC);


--
-- Name: one_open_exchange; Type: INDEX; Schema: sales; Owner: -
--

CREATE UNIQUE INDEX one_open_exchange ON sales.open_exchange USING btree (root_id) WHERE (closed_at IS NULL);


--
-- Name: one_open_shift_per_user; Type: INDEX; Schema: sales; Owner: -
--

CREATE UNIQUE INDEX one_open_shift_per_user ON sales.cash_shift USING btree (branch_id, user_id) WHERE ((status = 'open'::text) AND (sale_ended_at IS NULL));


--
-- Name: open_exchange_history; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX open_exchange_history ON sales.open_exchange USING btree (root_id);


--
-- Name: sale_return_invoice_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX sale_return_invoice_id_idx ON sales.sale_return USING btree (invoice_id);


--
-- Name: sale_return_shift_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX sale_return_shift_id_idx ON sales.sale_return USING btree (shift_id);


--
-- Name: shift_cutoff_due; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX shift_cutoff_due ON sales.cash_shift USING btree (sale_cutoff_at) WHERE ((status = 'open'::text) AND (sale_ended_at IS NULL));


--
-- Name: web_credit_customer; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX web_credit_customer ON sales.web_credit_use USING btree (customer_id) WHERE ((invoice_id IS NULL) AND (cancelled_at IS NULL));


--
-- Name: web_credit_order; Type: INDEX; Schema: sales; Owner: -
--

CREATE UNIQUE INDEX web_credit_order ON sales.web_credit_use USING btree (external_id) WHERE (cancelled_at IS NULL);


--
-- Name: web_credit_transfer; Type: INDEX; Schema: sales; Owner: -
--

CREATE UNIQUE INDEX web_credit_transfer ON sales.web_credit_use USING btree (branch_id, translate(TRIM(BOTH FROM transfer_ref), '۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩'::text, '01234567890123456789'::text)) WHERE ((cancelled_at IS NULL) AND (transfer_ref IS NOT NULL));


--
-- Name: web_profile_history; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX web_profile_history ON sales.web_customer_profile USING btree (customer_id, recorded_at DESC);


--
-- Name: web_refund_request_branch_id_id_idx; Type: INDEX; Schema: sales; Owner: -
--

CREATE INDEX web_refund_request_branch_id_id_idx ON sales.web_refund_request USING btree (branch_id, id);


--
-- Name: account_branch_id_kind_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX account_branch_id_kind_idx ON treasury.account USING btree (branch_id, kind) WHERE is_active;


--
-- Name: account_marketplace_branch; Type: INDEX; Schema: treasury; Owner: -
--

CREATE UNIQUE INDEX account_marketplace_branch ON treasury.account USING btree (branch_id, marketplace_method) WHERE (marketplace_method IS NOT NULL);


--
-- Name: cheque_branch_id_due_on_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX cheque_branch_id_due_on_idx ON treasury.cheque USING btree (branch_id, due_on) WHERE (status = ANY (ARRAY['in_hand'::text, 'deposited'::text, 'issued'::text]));


--
-- Name: cheque_event_cheque_id_seq_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX cheque_event_cheque_id_seq_idx ON treasury.cheque_event USING btree (cheque_id, seq);


--
-- Name: cheque_party_type_party_id_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX cheque_party_type_party_id_idx ON treasury.cheque USING btree (party_type, party_id);


--
-- Name: cheque_status_direction_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX cheque_status_direction_idx ON treasury.cheque USING btree (status, direction);


--
-- Name: deposit_match; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX deposit_match ON treasury.bank_deposit USING btree (settlement_id);


--
-- Name: payment_account_id_occurred_at_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX payment_account_id_occurred_at_idx ON treasury.payment USING btree (account_id, occurred_at) WHERE ((direction = 'in'::text) AND (settlement_id IS NULL));


--
-- Name: payment_client_event_unique; Type: INDEX; Schema: treasury; Owner: -
--

CREATE UNIQUE INDEX payment_client_event_unique ON treasury.payment USING btree (client_event_id) WHERE (client_event_id IS NOT NULL);


--
-- Name: payment_draft_refund_once; Type: INDEX; Schema: treasury; Owner: -
--

CREATE UNIQUE INDEX payment_draft_refund_once ON treasury.payment USING btree (draft_refund_of) WHERE (draft_refund_of IS NOT NULL);


--
-- Name: payment_invoice_id_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX payment_invoice_id_idx ON treasury.payment USING btree (invoice_id) WHERE (invoice_id IS NOT NULL);


--
-- Name: payment_refund_origin; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX payment_refund_origin ON treasury.payment USING btree (refund_origin_id) WHERE (refund_origin_id IS NOT NULL);


--
-- Name: payment_return_id_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX payment_return_id_idx ON treasury.payment USING btree (return_id) WHERE (return_id IS NOT NULL);


--
-- Name: payment_shift_id_method_code_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX payment_shift_id_method_code_idx ON treasury.payment USING btree (shift_id, method_code);


--
-- Name: payment_status_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX payment_status_idx ON treasury.payment USING btree (status) WHERE (status = ANY (ARRAY['unknown'::text, 'pending'::text]));


--
-- Name: pending_deposits; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX pending_deposits ON treasury.settlement USING btree (branch_id, period_to) WHERE (requires_deposit AND (status = 'draft'::text));


--
-- Name: posted_inbound_reference; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX posted_inbound_reference ON treasury.transaction USING btree (to_account_id, treasury.deposit_reference(ref_no)) WHERE ((status = 'posted'::text) AND (purpose = ANY (ARRAY['transfer'::text, 'customer_receipt'::text])) AND (ref_no IS NOT NULL));


--
-- Name: receipt_allocation_sale; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX receipt_allocation_sale ON treasury.receipt_allocation USING btree (invoice_id);


--
-- Name: receipt_allocation_source; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX receipt_allocation_source ON treasury.receipt_allocation USING btree (receipt_id);


--
-- Name: transaction_branch_id_occurred_at_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX transaction_branch_id_occurred_at_idx ON treasury.transaction USING btree (branch_id, occurred_at DESC);


--
-- Name: transaction_party_type_party_id_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX transaction_party_type_party_id_idx ON treasury.transaction USING btree (party_type, party_id);


--
-- Name: transaction_shift_id_idx; Type: INDEX; Schema: treasury; Owner: -
--

CREATE INDEX transaction_shift_id_idx ON treasury.transaction USING btree (shift_id) WHERE (shift_id IS NOT NULL);


--
-- Name: transfer_summary _RETURN; Type: RULE; Schema: inventory; Owner: -
--

CREATE OR REPLACE VIEW inventory.transfer_summary AS
 SELECT t.id,
    t.number,
    t.branch_id,
    t.status,
    t.occurred_at,
    t.posted_at,
    t.note,
    t.from_warehouse_id,
    wf.name AS from_warehouse_name,
    t.to_warehouse_id,
    wt.name AS to_warehouse_name,
    u.full_name AS created_by_name,
    count(l.id) AS line_count,
    COALESCE(sum((l.qty)::numeric), (0)::numeric) AS total_qty,
    COALESCE(sum((l.value_delta)::numeric), (0)::numeric) AS total_value
   FROM ((((inventory.transfer t
     JOIN inventory.warehouse wf ON ((wf.id = t.from_warehouse_id)))
     JOIN inventory.warehouse wt ON ((wt.id = t.to_warehouse_id)))
     LEFT JOIN identity.app_user u ON ((u.id = t.created_by)))
     LEFT JOIN inventory.transfer_line l ON ((l.transfer_id = t.id)))
  GROUP BY t.id, wf.name, wt.name, u.full_name;


--
-- Name: price price_history_immutable; Type: TRIGGER; Schema: catalog; Owner: -
--

CREATE TRIGGER price_history_immutable BEFORE DELETE OR UPDATE ON catalog.price FOR EACH ROW EXECUTE FUNCTION catalog.price_history_immutable();


--
-- Name: product product_season_check; Type: TRIGGER; Schema: catalog; Owner: -
--

CREATE TRIGGER product_season_check BEFORE INSERT OR UPDATE OF season ON catalog.product FOR EACH ROW EXECUTE FUNCTION catalog.check_season();


--
-- Name: variation_measure variation_measure_key_check; Type: TRIGGER; Schema: catalog; Owner: -
--

CREATE TRIGGER variation_measure_key_check BEFORE INSERT OR UPDATE OF key ON catalog.variation_measure FOR EACH ROW EXECUTE FUNCTION catalog.check_measure_key();


--
-- Name: variation variation_status_bumps_stock_rev; Type: TRIGGER; Schema: catalog; Owner: -
--

CREATE TRIGGER variation_status_bumps_stock_rev AFTER UPDATE OF status ON catalog.variation FOR EACH ROW EXECUTE FUNCTION inventory.bump_rev_on_variation_status();


--
-- Name: auth_attempt auth_attempt_immutable_t; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER auth_attempt_immutable_t BEFORE DELETE OR UPDATE ON identity.auth_attempt FOR EACH ROW EXECUTE FUNCTION identity.auth_attempt_immutable();


--
-- Name: recovery_code recovery_code_guard; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER recovery_code_guard BEFORE UPDATE ON identity.recovery_code FOR EACH ROW EXECUTE FUNCTION identity.recovery_code_guard();


--
-- Name: staff_bonus staff_bonus_audit; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_audit AFTER INSERT ON identity.staff_bonus FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_audit();


--
-- Name: staff_bonus_decision staff_bonus_decision_audit; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_decision_audit AFTER INSERT ON identity.staff_bonus_decision FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_decision_audit();


--
-- Name: staff_bonus_decision staff_bonus_decision_guard; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_decision_guard BEFORE INSERT ON identity.staff_bonus_decision FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_decision_guard();


--
-- Name: staff_bonus_decision staff_bonus_decision_no_change; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_decision_no_change BEFORE DELETE OR UPDATE ON identity.staff_bonus_decision FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_immutable();


--
-- Name: staff_bonus_decision staff_bonus_decision_no_truncate; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_decision_no_truncate BEFORE TRUNCATE ON identity.staff_bonus_decision FOR EACH STATEMENT EXECUTE FUNCTION identity.staff_bonus_immutable();


--
-- Name: staff_bonus staff_bonus_guard; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_guard BEFORE INSERT ON identity.staff_bonus FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_guard();


--
-- Name: staff_bonus staff_bonus_no_change; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_no_change BEFORE DELETE OR UPDATE ON identity.staff_bonus FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_immutable();


--
-- Name: staff_bonus staff_bonus_no_truncate; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_no_truncate BEFORE TRUNCATE ON identity.staff_bonus FOR EACH STATEMENT EXECUTE FUNCTION identity.staff_bonus_immutable();


--
-- Name: staff_bonus_settlement staff_bonus_settlement_audit; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_settlement_audit AFTER INSERT ON identity.staff_bonus_settlement FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_settlement_audit();


--
-- Name: staff_bonus_settlement staff_bonus_settlement_guard; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_settlement_guard BEFORE INSERT ON identity.staff_bonus_settlement FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_settlement_guard();


--
-- Name: staff_bonus_settlement staff_bonus_settlement_no_change; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_settlement_no_change BEFORE DELETE OR UPDATE ON identity.staff_bonus_settlement FOR EACH ROW EXECUTE FUNCTION identity.staff_bonus_immutable();


--
-- Name: staff_bonus_settlement staff_bonus_settlement_no_truncate; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_bonus_settlement_no_truncate BEFORE TRUNCATE ON identity.staff_bonus_settlement FOR EACH STATEMENT EXECUTE FUNCTION identity.staff_bonus_immutable();


--
-- Name: staff_withdrawal staff_withdrawal_guard; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_guard BEFORE INSERT ON identity.staff_withdrawal FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_guard();


--
-- Name: staff_withdrawal staff_withdrawal_no_change; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_no_change BEFORE DELETE OR UPDATE ON identity.staff_withdrawal FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_immutable();


--
-- Name: staff_withdrawal staff_withdrawal_no_truncate; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_no_truncate BEFORE TRUNCATE ON identity.staff_withdrawal FOR EACH STATEMENT EXECUTE FUNCTION identity.staff_withdrawal_immutable();


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_00_lock; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_revision_00_lock BEFORE INSERT ON identity.staff_withdrawal_revision FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_revision_lock();


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_audit; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_revision_audit AFTER INSERT ON identity.staff_withdrawal_revision FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_revision_audit();


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_guard; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_revision_guard BEFORE INSERT ON identity.staff_withdrawal_revision FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_revision_guard();


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_no_change; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_revision_no_change BEFORE DELETE OR UPDATE ON identity.staff_withdrawal_revision FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_immutable();


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_no_truncate; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_revision_no_truncate BEFORE TRUNCATE ON identity.staff_withdrawal_revision FOR EACH STATEMENT EXECUTE FUNCTION identity.staff_withdrawal_immutable();


--
-- Name: staff_withdrawal_settlement staff_withdrawal_settlement_audit; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_settlement_audit AFTER INSERT ON identity.staff_withdrawal_settlement FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_settlement_audit();


--
-- Name: staff_withdrawal_settlement staff_withdrawal_settlement_guard; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_settlement_guard BEFORE INSERT ON identity.staff_withdrawal_settlement FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_settlement_guard();


--
-- Name: staff_withdrawal_settlement staff_withdrawal_settlement_no_change; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_settlement_no_change BEFORE DELETE OR UPDATE ON identity.staff_withdrawal_settlement FOR EACH ROW EXECUTE FUNCTION identity.staff_withdrawal_immutable();


--
-- Name: staff_withdrawal_settlement staff_withdrawal_settlement_no_truncate; Type: TRIGGER; Schema: identity; Owner: -
--

CREATE TRIGGER staff_withdrawal_settlement_no_truncate BEFORE TRUNCATE ON identity.staff_withdrawal_settlement FOR EACH STATEMENT EXECUTE FUNCTION identity.staff_withdrawal_immutable();


--
-- Name: stock_movement movement_immutable_t; Type: TRIGGER; Schema: inventory; Owner: -
--

CREATE TRIGGER movement_immutable_t BEFORE DELETE OR UPDATE ON inventory.stock_movement FOR EACH ROW EXECUTE FUNCTION inventory.movement_immutable();


--
-- Name: stock_movement movement_ref_guard_t; Type: TRIGGER; Schema: inventory; Owner: -
--

CREATE TRIGGER movement_ref_guard_t BEFORE INSERT ON inventory.stock_movement FOR EACH ROW EXECUTE FUNCTION inventory.movement_ref_guard();


--
-- Name: stock_balance stock_balance_bump_row_version; Type: TRIGGER; Schema: inventory; Owner: -
--

CREATE TRIGGER stock_balance_bump_row_version BEFORE UPDATE ON inventory.stock_balance FOR EACH ROW EXECUTE FUNCTION inventory.bump_stock_row_version();


--
-- Name: stock_balance stock_balance_reserved_guard; Type: TRIGGER; Schema: inventory; Owner: -
--

CREATE TRIGGER stock_balance_reserved_guard BEFORE UPDATE OF on_hand ON inventory.stock_balance FOR EACH ROW EXECUTE FUNCTION inventory.guard_reserved_stock();


--
-- Name: transfer transfer_header_guard; Type: TRIGGER; Schema: inventory; Owner: -
--

CREATE TRIGGER transfer_header_guard BEFORE DELETE OR UPDATE ON inventory.transfer FOR EACH ROW EXECUTE FUNCTION inventory.transfer_header_guard();


--
-- Name: transfer_line transfer_line_immutable; Type: TRIGGER; Schema: inventory; Owner: -
--

CREATE TRIGGER transfer_line_immutable BEFORE INSERT OR DELETE OR UPDATE ON inventory.transfer_line FOR EACH ROW EXECUTE FUNCTION inventory.transfer_immutable();


--
-- Name: account assert_account_tree_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER assert_account_tree_t BEFORE INSERT OR UPDATE ON ledger.account FOR EACH ROW EXECUTE FUNCTION ledger.assert_account_tree();


--
-- Name: account assert_parent_not_postable_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER assert_parent_not_postable_t BEFORE INSERT OR UPDATE ON ledger.account FOR EACH ROW EXECUTE FUNCTION ledger.assert_parent_not_postable();


--
-- Name: journal_entry assert_period_open_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER assert_period_open_t BEFORE INSERT OR UPDATE ON ledger.journal_entry FOR EACH ROW EXECUTE FUNCTION ledger.assert_period_open();


--
-- Name: journal_line assert_postable_account_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER assert_postable_account_t BEFORE INSERT ON ledger.journal_line FOR EACH ROW EXECUTE FUNCTION ledger.assert_postable_account();


--
-- Name: journal_line entry_balanced; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT OR DELETE OR UPDATE ON ledger.journal_line DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger.assert_entry_balanced();


--
-- Name: journal_entry linked_reversal_guard; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER linked_reversal_guard BEFORE INSERT OR UPDATE OF reverses_id ON ledger.journal_entry FOR EACH ROW WHEN ((new.reverses_id IS NOT NULL)) EXECUTE FUNCTION treasury.guard_allocated_receipt();


--
-- Name: journal_line party_exists_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER party_exists_t BEFORE INSERT ON ledger.journal_line FOR EACH ROW EXECUTE FUNCTION ledger.assert_party_exists();


--
-- Name: journal_entry protect_final_entry_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER protect_final_entry_t BEFORE INSERT OR DELETE OR UPDATE ON ledger.journal_entry FOR EACH ROW EXECUTE FUNCTION ledger.protect_final_entry();


--
-- Name: journal_line protect_posted_line_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER protect_posted_line_t BEFORE INSERT OR DELETE OR UPDATE ON ledger.journal_line FOR EACH ROW EXECUTE FUNCTION ledger.protect_posted_line();


--
-- Name: posting_batch shift_posting_dates; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER shift_posting_dates BEFORE UPDATE OF status ON ledger.posting_batch FOR EACH ROW WHEN (((new.kind = 'shift'::text) AND (old.status = 'open'::text) AND (new.status = 'posted'::text))) EXECUTE FUNCTION sales.check_shift_posting_dates();


--
-- Name: journal_entry single_open_opening_t; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE CONSTRAINT TRIGGER single_open_opening_t AFTER INSERT ON ledger.journal_entry DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.kind = 'opening'::text)) EXECUTE FUNCTION ledger.assert_single_open_opening();


--
-- Name: posting_batch verify_channel_posting; Type: TRIGGER; Schema: ledger; Owner: -
--

CREATE TRIGGER verify_channel_posting BEFORE UPDATE OF status ON ledger.posting_batch FOR EACH ROW WHEN (((old.status = 'open'::text) AND (new.status = 'posted'::text) AND (new.kind = 'channel_day'::text))) EXECUTE FUNCTION sales.verify_channel_posting();


--
-- Name: audit_log audit_chain_t; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER audit_chain_t BEFORE INSERT ON platform.audit_log FOR EACH ROW EXECUTE FUNCTION platform.audit_chain();


--
-- Name: audit_log audit_immutable; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER audit_immutable BEFORE DELETE OR UPDATE ON platform.audit_log FOR EACH ROW EXECUTE FUNCTION platform.audit_no_change();


--
-- Name: backup_event backup_event_no_update; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER backup_event_no_update BEFORE DELETE OR UPDATE ON platform.backup_event FOR EACH ROW EXECUTE FUNCTION platform.backup_event_immutable();


--
-- Name: outbox_message capture_invoice_sms; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER capture_invoice_sms AFTER INSERT ON platform.outbox_message FOR EACH ROW WHEN ((new.topic = 'invoice.finalized'::text)) EXECUTE FUNCTION platform.capture_invoice_sms();


--
-- Name: setting fifo_transition_guard; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER fifo_transition_guard BEFORE UPDATE OF value ON platform.setting FOR EACH ROW EXECUTE FUNCTION inventory.guard_fifo_transition();


--
-- Name: outbox_message mark_test_sms; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER mark_test_sms BEFORE INSERT ON platform.outbox_message FOR EACH ROW WHEN ((new.topic = ANY (ARRAY['health.alert'::text, 'cheque.due'::text, 'customer.receipt_otp'::text, 'auth.sms_otp'::text]))) EXECUTE FUNCTION platform.mark_test_sms();


--
-- Name: outbox_message outbox_correlation_t; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER outbox_correlation_t BEFORE INSERT ON platform.outbox_message FOR EACH ROW EXECUTE FUNCTION platform.outbox_correlation();


--
-- Name: restore_drill restore_drill_no_update; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER restore_drill_no_update BEFORE DELETE OR UPDATE ON platform.restore_drill FOR EACH ROW EXECUTE FUNCTION platform.restore_drill_immutable();


--
-- Name: setting setting_value_guard; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER setting_value_guard BEFORE UPDATE ON platform.setting FOR EACH ROW EXECUTE FUNCTION platform.setting_value_guard();


--
-- Name: setting stop_changed_channel; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER stop_changed_channel AFTER UPDATE OF value ON platform.setting FOR EACH ROW WHEN (((old.value IS DISTINCT FROM new.value) AND ((new.key = ANY (ARRAY['notify.webhook_url'::text, 'notify.sms_provider'::text])) OR ((new.key = 'notify.webhook_enabled'::text) AND (new.value = 'false'::jsonb))))) EXECUTE FUNCTION platform.stop_pending_receipts();


--
-- Name: melipayamak_credential stop_pending_digest; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER stop_pending_digest AFTER UPDATE OF digest_enabled ON platform.melipayamak_credential FOR EACH ROW WHEN ((old.digest_enabled AND (NOT new.digest_enabled))) EXECUTE FUNCTION platform.stop_pending_digest();


--
-- Name: setting stop_store_receipts; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER stop_store_receipts AFTER UPDATE OF value ON platform.setting FOR EACH ROW WHEN (((new.key = ANY (ARRAY['notify.sms_enabled'::text, 'notify.invoice_sms'::text, 'notify.customer_receipts'::text, 'notify.accounting_web_receipt'::text])) AND (new.value = 'false'::jsonb) AND (old.value IS DISTINCT FROM new.value))) EXECUTE FUNCTION platform.stop_pending_receipts();


--
-- Name: setting validate_shared_cost; Type: TRIGGER; Schema: platform; Owner: -
--

CREATE TRIGGER validate_shared_cost BEFORE UPDATE OF value ON platform.setting FOR EACH ROW WHEN ((new.key = ANY (ARRAY['report.shared_weights'::text, 'report.shared_accounts'::text]))) EXECUTE FUNCTION ledger.check_shared_cost_settings();


--
-- Name: receipt_charge assert_charge_not_from_cash_box_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER assert_charge_not_from_cash_box_t BEFORE INSERT OR UPDATE ON purchasing.receipt_charge FOR EACH ROW EXECUTE FUNCTION purchasing.assert_charge_not_from_cash_box();


--
-- Name: receipt_line assert_order_line_matches_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER assert_order_line_matches_t BEFORE INSERT OR UPDATE OF order_line_id, variation_id, receipt_id ON purchasing.receipt_line FOR EACH ROW EXECUTE FUNCTION purchasing.assert_order_line_matches();


--
-- Name: purchase_order assert_order_link_fields_fixed_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER assert_order_link_fields_fixed_t BEFORE UPDATE OF branch_id, supplier_id ON purchasing.purchase_order FOR EACH ROW WHEN (((old.branch_id IS DISTINCT FROM new.branch_id) OR (old.supplier_id IS DISTINCT FROM new.supplier_id))) EXECUTE FUNCTION purchasing.assert_order_link_fields_fixed();


--
-- Name: purchase_order_line assert_order_link_fields_fixed_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER assert_order_link_fields_fixed_t BEFORE UPDATE OF order_id, variation_id ON purchasing.purchase_order_line FOR EACH ROW WHEN (((old.order_id IS DISTINCT FROM new.order_id) OR (old.variation_id IS DISTINCT FROM new.variation_id))) EXECUTE FUNCTION purchasing.assert_order_link_fields_fixed();


--
-- Name: receipt assert_receipt_links_on_post_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER assert_receipt_links_on_post_t BEFORE UPDATE OF status ON purchasing.receipt FOR EACH ROW WHEN (((old.status = 'draft'::text) AND (new.status = 'posted'::text))) EXECUTE FUNCTION purchasing.assert_receipt_links_on_post();


--
-- Name: receipt assert_receipt_order_scope_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER assert_receipt_order_scope_t BEFORE INSERT OR UPDATE OF order_id, branch_id, supplier_id ON purchasing.receipt FOR EACH ROW EXECUTE FUNCTION purchasing.assert_receipt_order_scope();


--
-- Name: receipt_charge posted_receipt_charge_immutable_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER posted_receipt_charge_immutable_t BEFORE INSERT OR DELETE OR UPDATE ON purchasing.receipt_charge FOR EACH ROW EXECUTE FUNCTION purchasing.posted_receipt_child_immutable();


--
-- Name: receipt posted_receipt_immutable_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER posted_receipt_immutable_t BEFORE DELETE OR UPDATE ON purchasing.receipt FOR EACH ROW WHEN ((old.status = 'posted'::text)) EXECUTE FUNCTION purchasing.posted_receipt_immutable();


--
-- Name: receipt_line posted_receipt_line_immutable_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER posted_receipt_line_immutable_t BEFORE INSERT OR DELETE OR UPDATE ON purchasing.receipt_line FOR EACH ROW EXECUTE FUNCTION purchasing.posted_receipt_child_immutable();


--
-- Name: purchase_order purchase_order_warehouse_in_branch_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER purchase_order_warehouse_in_branch_t BEFORE INSERT OR UPDATE OF warehouse_id, branch_id ON purchasing.purchase_order FOR EACH ROW EXECUTE FUNCTION purchasing.assert_warehouse_in_branch();


--
-- Name: receipt_charge receipt_charge_expense_account_guard; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER receipt_charge_expense_account_guard BEFORE INSERT OR UPDATE OF expense_account_code ON purchasing.receipt_charge FOR EACH ROW EXECUTE FUNCTION purchasing.assert_receipt_charge_expense_account();


--
-- Name: receipt receipt_warehouse_in_branch_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER receipt_warehouse_in_branch_t BEFORE INSERT OR UPDATE ON purchasing.receipt FOR EACH ROW EXECUTE FUNCTION purchasing.assert_warehouse_in_branch();


--
-- Name: receipt used_charge_receipt_branch_t; Type: TRIGGER; Schema: purchasing; Owner: -
--

CREATE TRIGGER used_charge_receipt_branch_t BEFORE UPDATE OF branch_id ON purchasing.receipt FOR EACH ROW EXECUTE FUNCTION purchasing.guard_used_charge_branch();


--
-- Name: invoice assign_invoice_number; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER assign_invoice_number BEFORE INSERT OR UPDATE OF number ON sales.invoice FOR EACH ROW EXECUTE FUNCTION sales.assign_invoice_number();


--
-- Name: invoice cancel_checkout; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER cancel_checkout AFTER UPDATE OF status ON sales.invoice FOR EACH ROW WHEN ((new.status = 'cancelled'::text)) EXECUTE FUNCTION sales.refresh_checkout();


--
-- Name: cash_shift cash_shift_open_draft_cash_guard; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER cash_shift_open_draft_cash_guard BEFORE UPDATE OF status ON sales.cash_shift FOR EACH ROW WHEN ((new.counted_cash IS NULL)) EXECUTE FUNCTION sales.cash_shift_open_draft_cash_guard();


--
-- Name: invoice draft_hold; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER draft_hold BEFORE UPDATE ON sales.invoice FOR EACH ROW WHEN ((old.status = 'draft'::text)) EXECUTE FUNCTION sales.check_draft_hold();


--
-- Name: invoice_line draft_hold; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER draft_hold BEFORE INSERT OR DELETE OR UPDATE ON sales.invoice_line FOR EACH ROW EXECUTE FUNCTION sales.check_draft_hold();


--
-- Name: invoice_line edit_checkout; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER edit_checkout AFTER INSERT OR DELETE OR UPDATE OF qty, variation_id ON sales.invoice_line FOR EACH ROW EXECUTE FUNCTION sales.refresh_checkout();


--
-- Name: exchange exchange_complete; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE CONSTRAINT TRIGGER exchange_complete AFTER INSERT ON sales.exchange DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sales.exchange_complete();


--
-- Name: exchange exchange_immutable; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER exchange_immutable BEFORE DELETE OR UPDATE ON sales.exchange FOR EACH ROW EXECUTE FUNCTION sales.exchange_immutable();


--
-- Name: provider_callback_event guarded_insert; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER guarded_insert BEFORE INSERT ON sales.provider_callback_event FOR EACH ROW EXECUTE FUNCTION sales.provider_store_insert_guard();


--
-- Name: provider_intent guarded_insert; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER guarded_insert BEFORE INSERT ON sales.provider_intent FOR EACH ROW EXECUTE FUNCTION sales.provider_store_insert_guard();


--
-- Name: provider_intent_event guarded_insert; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER guarded_insert BEFORE INSERT ON sales.provider_intent_event FOR EACH ROW EXECUTE FUNCTION sales.provider_store_insert_guard();


--
-- Name: invoice_number immutable; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER immutable BEFORE DELETE OR UPDATE ON sales.invoice_number FOR EACH ROW EXECUTE FUNCTION sales.invoice_number_immutable();


--
-- Name: provider_callback_event immutable; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER immutable BEFORE DELETE OR UPDATE ON sales.provider_callback_event FOR EACH ROW EXECUTE FUNCTION sales.provider_store_immutable();


--
-- Name: provider_intent immutable; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER immutable BEFORE DELETE OR UPDATE ON sales.provider_intent FOR EACH ROW EXECUTE FUNCTION sales.provider_store_immutable();


--
-- Name: provider_intent_event immutable; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER immutable BEFORE DELETE OR UPDATE ON sales.provider_intent_event FOR EACH ROW EXECUTE FUNCTION sales.provider_store_immutable();


--
-- Name: invoice instagram_invoice_guard; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER instagram_invoice_guard BEFORE INSERT OR UPDATE ON sales.invoice FOR EACH ROW EXECUTE FUNCTION sales.instagram_invoice_guard();


--
-- Name: invoice_line instagram_line_guard; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER instagram_line_guard BEFORE INSERT OR DELETE OR UPDATE ON sales.invoice_line FOR EACH ROW EXECUTE FUNCTION sales.instagram_line_guard();


--
-- Name: instagram_order instagram_no_confirming_commit; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE CONSTRAINT TRIGGER instagram_no_confirming_commit AFTER INSERT OR UPDATE ON sales.instagram_order DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sales.instagram_no_confirming_commit();


--
-- Name: instagram_order instagram_order_state_guard; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER instagram_order_state_guard BEFORE INSERT OR UPDATE ON sales.instagram_order FOR EACH ROW EXECUTE FUNCTION sales.instagram_order_state_guard();


--
-- Name: invoice_gift invoice_gift_kinds; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_gift_kinds BEFORE INSERT OR UPDATE ON sales.invoice_gift FOR EACH ROW EXECUTE FUNCTION sales.check_gift_kinds();


--
-- Name: invoice_gift invoice_gift_not_priced; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_gift_not_priced BEFORE INSERT OR UPDATE ON sales.invoice_gift FOR EACH ROW EXECUTE FUNCTION sales.assert_gift_not_priced();


--
-- Name: invoice invoice_instore_push; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_instore_push AFTER UPDATE OF finalized_at ON sales.invoice FOR EACH ROW EXECUTE FUNCTION sales.notify_instore_purchase();


--
-- Name: invoice_line invoice_line_activity; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_line_activity AFTER INSERT OR DELETE OR UPDATE ON sales.invoice_line FOR EACH ROW EXECUTE FUNCTION sales.touch_draft_activity();


--
-- Name: invoice_line invoice_line_draft_guard; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_line_draft_guard BEFORE INSERT OR DELETE OR UPDATE ON sales.invoice_line FOR EACH ROW EXECUTE FUNCTION sales.invoice_line_draft_guard();


--
-- Name: invoice_line invoice_line_no_truncate; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_line_no_truncate BEFORE TRUNCATE ON sales.invoice_line FOR EACH STATEMENT EXECUTE FUNCTION sales.invoice_line_no_truncate();


--
-- Name: invoice_line invoice_line_reason_guard; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_line_reason_guard BEFORE INSERT OR UPDATE ON sales.invoice_line FOR EACH ROW EXECUTE FUNCTION sales.invoice_line_reason_guard();


--
-- Name: invoice invoice_no_priced_gift_on_finalize; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_no_priced_gift_on_finalize BEFORE UPDATE OF status ON sales.invoice FOR EACH ROW WHEN (((old.status = ANY (ARRAY['draft'::text, 'confirmed'::text, 'partially_paid'::text])) AND (new.status = ANY (ARRAY['finalized'::text, 'paid'::text])))) EXECUTE FUNCTION sales.assert_no_priced_gift_on_finalize();


--
-- Name: invoice invoice_trading_shift; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_trading_shift BEFORE INSERT ON sales.invoice FOR EACH ROW WHEN (((new.channel = 'pos'::text) AND (new.status = ANY (ARRAY['draft'::text, 'finalized'::text, 'paid'::text])))) EXECUTE FUNCTION sales.require_trading_shift();


--
-- Name: invoice invoice_trading_transition; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_trading_transition BEFORE UPDATE OF shift_id, status ON sales.invoice FOR EACH ROW WHEN (((new.channel = 'pos'::text) AND ((old.shift_id IS DISTINCT FROM new.shift_id) OR ((old.status = ANY (ARRAY['draft'::text, 'confirmed'::text, 'partially_paid'::text])) AND (new.status = ANY (ARRAY['finalized'::text, 'paid'::text])))))) EXECUTE FUNCTION sales.require_trading_shift();


--
-- Name: invoice invoice_workspace_metadata; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER invoice_workspace_metadata BEFORE INSERT OR UPDATE ON sales.invoice FOR EACH ROW EXECUTE FUNCTION sales.invoice_workspace_metadata();


--
-- Name: invoice_number no_truncate; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON sales.invoice_number FOR EACH STATEMENT EXECUTE FUNCTION sales.invoice_number_immutable();


--
-- Name: invoice_line sale_quantity_guard; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER sale_quantity_guard BEFORE INSERT OR UPDATE OF qty, invoice_id ON sales.invoice_line FOR EACH ROW EXECUTE FUNCTION sales.sale_quantity_guard();


--
-- Name: invoice snapshot_receipt_customer; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER snapshot_receipt_customer BEFORE UPDATE OF number ON sales.invoice FOR EACH ROW WHEN (((old.number IS NULL) AND (new.number IS NOT NULL))) EXECUTE FUNCTION sales.snapshot_receipt_customer();


--
-- Name: invoice stamp_receipt_token; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER stamp_receipt_token BEFORE UPDATE OF public_token ON sales.invoice FOR EACH ROW EXECUTE FUNCTION sales.stamp_receipt_token();


--
-- Name: customer stop_customer_receipts; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER stop_customer_receipts AFTER UPDATE OF receipt_preference ON sales.customer FOR EACH ROW WHEN (((new.receipt_preference IS FALSE) AND (old.receipt_preference IS NOT FALSE))) EXECUTE FUNCTION platform.stop_pending_receipts();


--
-- Name: checkout_hold sync_checkout; Type: TRIGGER; Schema: sales; Owner: -
--

CREATE TRIGGER sync_checkout AFTER INSERT OR UPDATE ON sales.checkout_hold FOR EACH ROW EXECUTE FUNCTION sales.sync_checkout_hold();


--
-- Name: account assert_postable_ledger_account_t; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER assert_postable_ledger_account_t BEFORE INSERT OR UPDATE ON treasury.account FOR EACH ROW EXECUTE FUNCTION treasury.assert_postable_ledger_account();


--
-- Name: bank_deposit check_deposit_reference; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER check_deposit_reference BEFORE INSERT ON treasury.bank_deposit FOR EACH ROW EXECUTE FUNCTION treasury.check_deposit_reference();


--
-- Name: settlement check_marketplace_statement; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER check_marketplace_statement BEFORE INSERT OR UPDATE ON treasury.settlement FOR EACH ROW WHEN ((new.status = 'posted'::text)) EXECUTE FUNCTION treasury.check_marketplace_statement();


--
-- Name: transaction check_transfer_reference; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER check_transfer_reference BEFORE INSERT OR UPDATE OF status, ref_no, to_account_id, purpose ON treasury.transaction FOR EACH ROW WHEN (((new.status = 'posted'::text) AND (new.purpose = ANY (ARRAY['transfer'::text, 'customer_receipt'::text])) AND (new.ref_no IS NOT NULL))) EXECUTE FUNCTION treasury.check_transfer_reference();


--
-- Name: cheque_event cheque_event_immutable_t; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER cheque_event_immutable_t BEFORE DELETE OR UPDATE ON treasury.cheque_event FOR EACH ROW EXECUTE FUNCTION treasury.cheque_event_immutable();


--
-- Name: cheque cheque_status_matches_events; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE CONSTRAINT TRIGGER cheque_status_matches_events AFTER INSERT OR UPDATE ON treasury.cheque DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION treasury.assert_cheque_status_from_events();


--
-- Name: payment draft_hold; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER draft_hold BEFORE INSERT OR UPDATE OF invoice_id, method_code, amount, direction ON treasury.payment FOR EACH ROW EXECUTE FUNCTION sales.check_draft_hold();


--
-- Name: payment exchange_payment_guard; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER exchange_payment_guard BEFORE UPDATE ON treasury.payment FOR EACH ROW EXECUTE FUNCTION sales.exchange_payment_guard();


--
-- Name: transaction expense_account_guard; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER expense_account_guard BEFORE INSERT OR UPDATE OF expense_account_code, purpose, status ON treasury.transaction FOR EACH ROW EXECUTE FUNCTION treasury.expense_account_guard();


--
-- Name: payment guard_digipay_manual; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER guard_digipay_manual BEFORE INSERT OR UPDATE ON treasury.payment FOR EACH ROW EXECUTE FUNCTION treasury.guard_digipay_manual();


--
-- Name: account guard_pending_mapping; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER guard_pending_mapping BEFORE UPDATE OF branch_id, ledger_account_code, kind ON treasury.account FOR EACH ROW EXECUTE FUNCTION treasury.guard_pending_mapping();


--
-- Name: payment guard_snappay_manual; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER guard_snappay_manual BEFORE INSERT OR UPDATE ON treasury.payment FOR EACH ROW EXECUTE FUNCTION treasury.guard_snappay_manual();


--
-- Name: bank_deposit immutable_deposit; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER immutable_deposit BEFORE DELETE OR UPDATE ON treasury.bank_deposit FOR EACH ROW EXECUTE FUNCTION treasury.guard_deposit();


--
-- Name: payment instagram_payment_guard; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER instagram_payment_guard BEFORE INSERT OR UPDATE OF invoice_id ON treasury.payment FOR EACH ROW EXECUTE FUNCTION sales.instagram_payment_guard();


--
-- Name: payment invoice_payment_activity; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER invoice_payment_activity AFTER INSERT OR UPDATE ON treasury.payment FOR EACH ROW EXECUTE FUNCTION sales.touch_draft_activity();


--
-- Name: transaction linked_receipt_guard; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER linked_receipt_guard BEFORE UPDATE OF status, amount, party_id, party_type, purpose, branch_id, to_account_id, entry_id ON treasury.transaction FOR EACH ROW EXECUTE FUNCTION treasury.guard_allocated_receipt();


--
-- Name: payment payment_fill_terminal; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER payment_fill_terminal BEFORE INSERT OR UPDATE OF status ON treasury.payment FOR EACH ROW EXECUTE FUNCTION treasury.payment_fill_terminal();


--
-- Name: payment payment_funding_guard; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER payment_funding_guard BEFORE INSERT OR UPDATE OF amount, status, method_code, invoice_id, direction ON treasury.payment FOR EACH ROW EXECUTE FUNCTION treasury.payment_funding_guard();


--
-- Name: payment payment_trading_shift; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER payment_trading_shift BEFORE INSERT ON treasury.payment FOR EACH ROW WHEN ((new.shift_id IS NOT NULL)) EXECUTE FUNCTION sales.require_trading_shift();


--
-- Name: payment pos_customer_payment_guard; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER pos_customer_payment_guard BEFORE INSERT OR UPDATE ON treasury.payment FOR EACH ROW EXECUTE FUNCTION treasury.pos_customer_payment_guard();


--
-- Name: cheque protect_posted_cheque_t; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER protect_posted_cheque_t BEFORE UPDATE ON treasury.cheque FOR EACH ROW EXECUTE FUNCTION treasury.protect_posted_cheque();


--
-- Name: payment return_payout_reference; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER return_payout_reference BEFORE INSERT ON treasury.payment FOR EACH ROW WHEN (((new.return_id IS NOT NULL) AND (new.direction = 'out'::text))) EXECUTE FUNCTION sales.return_payout_reference();


--
-- Name: payment route_shopino_payment; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER route_shopino_payment BEFORE INSERT OR UPDATE ON treasury.payment FOR EACH ROW EXECUTE FUNCTION treasury.route_shopino_payment();


--
-- Name: account settlement_terms_guard; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER settlement_terms_guard BEFORE UPDATE ON treasury.account FOR EACH ROW EXECUTE FUNCTION treasury.settlement_terms_guard();


--
-- Name: transaction transaction_account_branch_t; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER transaction_account_branch_t BEFORE INSERT OR UPDATE OF branch_id, from_account_id, to_account_id ON treasury.transaction FOR EACH ROW EXECUTE FUNCTION treasury.assert_transaction_account_branch();


--
-- Name: account used_charge_account_branch_t; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER used_charge_account_branch_t BEFORE UPDATE OF branch_id ON treasury.account FOR EACH ROW EXECUTE FUNCTION purchasing.guard_used_charge_branch();


--
-- Name: account used_transaction_account_branch_t; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER used_transaction_account_branch_t BEFORE UPDATE OF branch_id ON treasury.account FOR EACH ROW EXECUTE FUNCTION treasury.guard_used_transaction_account_branch();


--
-- Name: receipt_allocation validate_receipt_allocation; Type: TRIGGER; Schema: treasury; Owner: -
--

CREATE TRIGGER validate_receipt_allocation BEFORE INSERT OR DELETE OR UPDATE ON treasury.receipt_allocation FOR EACH ROW EXECUTE FUNCTION treasury.check_receipt_allocation();


--
-- Name: category category_parent_id_fkey; Type: FK CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.category
    ADD CONSTRAINT category_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES catalog.category(id);


--
-- Name: price price_created_by_fkey; Type: FK CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.price
    ADD CONSTRAINT price_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: price price_variation_id_fkey; Type: FK CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.price
    ADD CONSTRAINT price_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: product product_brand_id_fkey; Type: FK CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.product
    ADD CONSTRAINT product_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES catalog.brand(id);


--
-- Name: product product_category_id_fkey; Type: FK CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.product
    ADD CONSTRAINT product_category_id_fkey FOREIGN KEY (category_id) REFERENCES catalog.category(id);


--
-- Name: variation_measure variation_measure_variation_id_fkey; Type: FK CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation_measure
    ADD CONSTRAINT variation_measure_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: variation variation_product_id_fkey; Type: FK CONSTRAINT; Schema: catalog; Owner: -
--

ALTER TABLE ONLY catalog.variation
    ADD CONSTRAINT variation_product_id_fkey FOREIGN KEY (product_id) REFERENCES catalog.product(id);


--
-- Name: api_client api_client_created_by_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.api_client
    ADD CONSTRAINT api_client_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: api_client api_client_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.api_client
    ADD CONSTRAINT api_client_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: approval_request approval_request_approved_by_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.approval_request
    ADD CONSTRAINT approval_request_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES identity.app_user(id);


--
-- Name: approval_request approval_request_requested_by_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.approval_request
    ADD CONSTRAINT approval_request_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES identity.app_user(id);


--
-- Name: auth_attempt auth_attempt_device_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.auth_attempt
    ADD CONSTRAINT auth_attempt_device_id_fkey FOREIGN KEY (device_id) REFERENCES identity.device(id);


--
-- Name: auth_attempt auth_attempt_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.auth_attempt
    ADD CONSTRAINT auth_attempt_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: device device_approved_by_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.device
    ADD CONSTRAINT device_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES identity.app_user(id);


--
-- Name: device device_branch_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.device
    ADD CONSTRAINT device_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: pending_login pending_login_device_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.pending_login
    ADD CONSTRAINT pending_login_device_id_fkey FOREIGN KEY (device_id) REFERENCES identity.device(id);


--
-- Name: pending_login pending_login_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.pending_login
    ADD CONSTRAINT pending_login_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id) ON DELETE CASCADE;


--
-- Name: permission_rule permission_rule_needs_approval_from_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.permission_rule
    ADD CONSTRAINT permission_rule_needs_approval_from_fkey FOREIGN KEY (needs_approval_from) REFERENCES identity.role(code);


--
-- Name: permission_rule permission_rule_role_code_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.permission_rule
    ADD CONSTRAINT permission_rule_role_code_fkey FOREIGN KEY (role_code) REFERENCES identity.role(code);


--
-- Name: recovery_code recovery_code_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.recovery_code
    ADD CONSTRAINT recovery_code_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id) ON DELETE CASCADE;


--
-- Name: session session_device_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_device_id_fkey FOREIGN KEY (device_id) REFERENCES identity.device(id);


--
-- Name: session session_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: sms_challenge sms_challenge_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.sms_challenge
    ADD CONSTRAINT sms_challenge_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: sms_factor sms_factor_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.sms_factor
    ADD CONSTRAINT sms_factor_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: staff_bonus staff_bonus_branch_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus
    ADD CONSTRAINT staff_bonus_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: staff_bonus staff_bonus_created_by_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus
    ADD CONSTRAINT staff_bonus_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: staff_bonus_decision staff_bonus_decision_actor_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus_decision
    ADD CONSTRAINT staff_bonus_decision_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: staff_bonus_decision staff_bonus_decision_bonus_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus_decision
    ADD CONSTRAINT staff_bonus_decision_bonus_id_fkey FOREIGN KEY (bonus_id) REFERENCES identity.staff_bonus(id);


--
-- Name: staff_bonus staff_bonus_owner_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus
    ADD CONSTRAINT staff_bonus_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES identity.app_user(id);


--
-- Name: staff_bonus_settlement staff_bonus_settlement_actor_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus_settlement
    ADD CONSTRAINT staff_bonus_settlement_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: staff_bonus_settlement staff_bonus_settlement_bonus_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_bonus_settlement
    ADD CONSTRAINT staff_bonus_settlement_bonus_id_fkey FOREIGN KEY (bonus_id) REFERENCES identity.staff_bonus(id);


--
-- Name: staff_withdrawal staff_withdrawal_branch_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal
    ADD CONSTRAINT staff_withdrawal_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: staff_withdrawal staff_withdrawal_owner_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal
    ADD CONSTRAINT staff_withdrawal_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES identity.app_user(id);


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_actor_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal_revision
    ADD CONSTRAINT staff_withdrawal_revision_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: staff_withdrawal_revision staff_withdrawal_revision_withdrawal_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal_revision
    ADD CONSTRAINT staff_withdrawal_revision_withdrawal_id_fkey FOREIGN KEY (withdrawal_id) REFERENCES identity.staff_withdrawal(id);


--
-- Name: staff_withdrawal_settlement staff_withdrawal_settlement_actor_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal_settlement
    ADD CONSTRAINT staff_withdrawal_settlement_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: staff_withdrawal_settlement staff_withdrawal_settlement_withdrawal_id_version_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.staff_withdrawal_settlement
    ADD CONSTRAINT staff_withdrawal_settlement_withdrawal_id_version_fkey FOREIGN KEY (withdrawal_id, version) REFERENCES identity.staff_withdrawal_revision(withdrawal_id, version);


--
-- Name: totp_enrollment totp_enrollment_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.totp_enrollment
    ADD CONSTRAINT totp_enrollment_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id) ON DELETE CASCADE;


--
-- Name: user_role user_role_branch_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.user_role
    ADD CONSTRAINT user_role_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: user_role user_role_role_code_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.user_role
    ADD CONSTRAINT user_role_role_code_fkey FOREIGN KEY (role_code) REFERENCES identity.role(code);


--
-- Name: user_role user_role_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.user_role
    ADD CONSTRAINT user_role_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: webauthn_challenge webauthn_challenge_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.webauthn_challenge
    ADD CONSTRAINT webauthn_challenge_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id) ON DELETE CASCADE;


--
-- Name: webauthn_credential webauthn_credential_user_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: -
--

ALTER TABLE ONLY identity.webauthn_credential
    ADD CONSTRAINT webauthn_credential_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id) ON DELETE CASCADE;


--
-- Name: cost_layer cost_layer_movement_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.cost_layer
    ADD CONSTRAINT cost_layer_movement_id_fkey FOREIGN KEY (movement_id) REFERENCES inventory.stock_movement(id);


--
-- Name: cost_layer cost_layer_variation_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.cost_layer
    ADD CONSTRAINT cost_layer_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: cost_layer cost_layer_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.cost_layer
    ADD CONSTRAINT cost_layer_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: stock_balance stock_balance_variation_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_balance
    ADD CONSTRAINT stock_balance_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: stock_balance stock_balance_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_balance
    ADD CONSTRAINT stock_balance_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: stock_count stock_count_branch_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count
    ADD CONSTRAINT stock_count_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: stock_count stock_count_created_by_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count
    ADD CONSTRAINT stock_count_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: stock_count_line stock_count_line_count_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count_line
    ADD CONSTRAINT stock_count_line_count_id_fkey FOREIGN KEY (count_id) REFERENCES inventory.stock_count(id) ON DELETE CASCADE;


--
-- Name: stock_count_line stock_count_line_variation_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count_line
    ADD CONSTRAINT stock_count_line_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: stock_count stock_count_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_count
    ADD CONSTRAINT stock_count_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: stock_movement stock_movement_user_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_movement
    ADD CONSTRAINT stock_movement_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: stock_movement stock_movement_variation_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_movement
    ADD CONSTRAINT stock_movement_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: stock_movement stock_movement_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_movement
    ADD CONSTRAINT stock_movement_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: stock_reservation stock_reservation_variation_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_reservation
    ADD CONSTRAINT stock_reservation_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: stock_reservation stock_reservation_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.stock_reservation
    ADD CONSTRAINT stock_reservation_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: transfer transfer_branch_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer
    ADD CONSTRAINT transfer_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: transfer transfer_created_by_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer
    ADD CONSTRAINT transfer_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: transfer transfer_from_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer
    ADD CONSTRAINT transfer_from_warehouse_id_fkey FOREIGN KEY (from_warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: transfer_line transfer_line_transfer_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer_line
    ADD CONSTRAINT transfer_line_transfer_id_fkey FOREIGN KEY (transfer_id) REFERENCES inventory.transfer(id) ON DELETE CASCADE;


--
-- Name: transfer_line transfer_line_variation_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer_line
    ADD CONSTRAINT transfer_line_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: transfer transfer_posted_by_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer
    ADD CONSTRAINT transfer_posted_by_fkey FOREIGN KEY (posted_by) REFERENCES identity.app_user(id);


--
-- Name: transfer transfer_to_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.transfer
    ADD CONSTRAINT transfer_to_warehouse_id_fkey FOREIGN KEY (to_warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: warehouse warehouse_branch_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.warehouse
    ADD CONSTRAINT warehouse_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: web_order_reservation web_order_reservation_actor_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.web_order_reservation
    ADD CONSTRAINT web_order_reservation_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: web_order_reservation web_order_reservation_branch_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.web_order_reservation
    ADD CONSTRAINT web_order_reservation_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: web_order_reservation web_order_reservation_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: inventory; Owner: -
--

ALTER TABLE ONLY inventory.web_order_reservation
    ADD CONSTRAINT web_order_reservation_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: account account_parent_code_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.account
    ADD CONSTRAINT account_parent_code_fkey FOREIGN KEY (parent_code) REFERENCES ledger.account(code);


--
-- Name: journal_entry journal_entry_branch_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_entry
    ADD CONSTRAINT journal_entry_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: journal_entry journal_entry_created_by_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_entry
    ADD CONSTRAINT journal_entry_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: journal_entry journal_entry_fiscal_year_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_entry
    ADD CONSTRAINT journal_entry_fiscal_year_fkey FOREIGN KEY (fiscal_year) REFERENCES ledger.fiscal_year(id);


--
-- Name: journal_entry journal_entry_reverses_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_entry
    ADD CONSTRAINT journal_entry_reverses_id_fkey FOREIGN KEY (reverses_id) REFERENCES ledger.journal_entry(id);


--
-- Name: journal_line journal_line_account_code_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_line
    ADD CONSTRAINT journal_line_account_code_fkey FOREIGN KEY (account_code) REFERENCES ledger.account(code);


--
-- Name: journal_line journal_line_cost_center_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_line
    ADD CONSTRAINT journal_line_cost_center_fkey FOREIGN KEY (cost_center) REFERENCES ledger.cost_center(code);


--
-- Name: journal_line journal_line_entry_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.journal_line
    ADD CONSTRAINT journal_line_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES ledger.journal_entry(id) ON DELETE CASCADE;


--
-- Name: manual_account manual_account_code_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.manual_account
    ADD CONSTRAINT manual_account_code_fkey FOREIGN KEY (code) REFERENCES ledger.account(code);


--
-- Name: posting_batch posting_batch_branch_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_batch
    ADD CONSTRAINT posting_batch_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: posting_batch posting_batch_cogs_entry_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_batch
    ADD CONSTRAINT posting_batch_cogs_entry_id_fkey FOREIGN KEY (cogs_entry_id) REFERENCES ledger.journal_entry(id);


--
-- Name: posting_batch posting_batch_posted_by_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_batch
    ADD CONSTRAINT posting_batch_posted_by_fkey FOREIGN KEY (posted_by) REFERENCES identity.app_user(id);


--
-- Name: posting_batch posting_batch_sale_entry_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_batch
    ADD CONSTRAINT posting_batch_sale_entry_id_fkey FOREIGN KEY (sale_entry_id) REFERENCES ledger.journal_entry(id);


--
-- Name: posting_batch posting_batch_shift_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_batch
    ADD CONSTRAINT posting_batch_shift_id_fkey FOREIGN KEY (shift_id) REFERENCES sales.cash_shift(id);


--
-- Name: posting_rule posting_rule_account_code_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.posting_rule
    ADD CONSTRAINT posting_rule_account_code_fkey FOREIGN KEY (account_code) REFERENCES ledger.account(code);


--
-- Name: backup_event backup_event_actor_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.backup_event
    ADD CONSTRAINT backup_event_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: document_counter document_counter_branch_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.document_counter
    ADD CONSTRAINT document_counter_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: invoice_sms_dispatch invoice_sms_dispatch_invoice_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.invoice_sms_dispatch
    ADD CONSTRAINT invoice_sms_dispatch_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: melipayamak_credential melipayamak_credential_updated_by_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.melipayamak_credential
    ADD CONSTRAINT melipayamak_credential_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES identity.app_user(id);


--
-- Name: receipt_print_job receipt_print_job_branch_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_print_job
    ADD CONSTRAINT receipt_print_job_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: receipt_print_job receipt_print_job_invoice_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_print_job
    ADD CONSTRAINT receipt_print_job_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: receipt_print_job receipt_print_job_requester_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_print_job
    ADD CONSTRAINT receipt_print_job_requester_fkey FOREIGN KEY (requester) REFERENCES identity.app_user(id);


--
-- Name: receipt_print_station receipt_print_station_branch_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.receipt_print_station
    ADD CONSTRAINT receipt_print_station_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: restore_drill restore_drill_performed_by_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: -
--

ALTER TABLE ONLY platform.restore_drill
    ADD CONSTRAINT restore_drill_performed_by_fkey FOREIGN KEY (performed_by) REFERENCES identity.app_user(id);


--
-- Name: purchase_order purchase_order_branch_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order
    ADD CONSTRAINT purchase_order_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: purchase_order purchase_order_created_by_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order
    ADD CONSTRAINT purchase_order_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: purchase_order_line purchase_order_line_order_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order_line
    ADD CONSTRAINT purchase_order_line_order_id_fkey FOREIGN KEY (order_id) REFERENCES purchasing.purchase_order(id) ON DELETE CASCADE;


--
-- Name: purchase_order_line purchase_order_line_variation_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order_line
    ADD CONSTRAINT purchase_order_line_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: purchase_order purchase_order_supplier_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order
    ADD CONSTRAINT purchase_order_supplier_id_fkey FOREIGN KEY (supplier_id) REFERENCES purchasing.supplier(id);


--
-- Name: purchase_order purchase_order_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_order
    ADD CONSTRAINT purchase_order_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: purchase_return purchase_return_branch_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return
    ADD CONSTRAINT purchase_return_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: purchase_return purchase_return_created_by_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return
    ADD CONSTRAINT purchase_return_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: purchase_return_line purchase_return_line_receipt_line_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return_line
    ADD CONSTRAINT purchase_return_line_receipt_line_id_fkey FOREIGN KEY (receipt_line_id) REFERENCES purchasing.receipt_line(id);


--
-- Name: purchase_return_line purchase_return_line_return_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return_line
    ADD CONSTRAINT purchase_return_line_return_id_fkey FOREIGN KEY (return_id) REFERENCES purchasing.purchase_return(id) ON DELETE CASCADE;


--
-- Name: purchase_return purchase_return_receipt_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return
    ADD CONSTRAINT purchase_return_receipt_id_fkey FOREIGN KEY (receipt_id) REFERENCES purchasing.receipt(id);


--
-- Name: purchase_return purchase_return_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.purchase_return
    ADD CONSTRAINT purchase_return_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: receipt receipt_branch_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt
    ADD CONSTRAINT receipt_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: receipt_charge receipt_charge_expense_account_code_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_charge
    ADD CONSTRAINT receipt_charge_expense_account_code_fkey FOREIGN KEY (expense_account_code) REFERENCES ledger.account(code);


--
-- Name: receipt_charge receipt_charge_paid_account_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_charge
    ADD CONSTRAINT receipt_charge_paid_account_id_fkey FOREIGN KEY (paid_account_id) REFERENCES treasury.account(id);


--
-- Name: receipt_charge receipt_charge_receipt_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_charge
    ADD CONSTRAINT receipt_charge_receipt_id_fkey FOREIGN KEY (receipt_id) REFERENCES purchasing.receipt(id) ON DELETE CASCADE;


--
-- Name: receipt receipt_created_by_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt
    ADD CONSTRAINT receipt_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: receipt_line receipt_line_order_line_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_line
    ADD CONSTRAINT receipt_line_order_line_id_fkey FOREIGN KEY (order_line_id) REFERENCES purchasing.purchase_order_line(id);


--
-- Name: receipt_line receipt_line_receipt_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_line
    ADD CONSTRAINT receipt_line_receipt_id_fkey FOREIGN KEY (receipt_id) REFERENCES purchasing.receipt(id) ON DELETE CASCADE;


--
-- Name: receipt_line receipt_line_variation_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt_line
    ADD CONSTRAINT receipt_line_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: receipt receipt_order_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt
    ADD CONSTRAINT receipt_order_id_fkey FOREIGN KEY (order_id) REFERENCES purchasing.purchase_order(id);


--
-- Name: receipt receipt_supplier_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt
    ADD CONSTRAINT receipt_supplier_id_fkey FOREIGN KEY (supplier_id) REFERENCES purchasing.supplier(id);


--
-- Name: receipt receipt_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: purchasing; Owner: -
--

ALTER TABLE ONLY purchasing.receipt
    ADD CONSTRAINT receipt_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: cash_shift cash_shift_approved_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.cash_shift
    ADD CONSTRAINT cash_shift_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES identity.app_user(id);


--
-- Name: cash_shift cash_shift_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.cash_shift
    ADD CONSTRAINT cash_shift_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: cash_shift cash_shift_user_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.cash_shift
    ADD CONSTRAINT cash_shift_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: checkout_hold checkout_hold_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.checkout_hold
    ADD CONSTRAINT checkout_hold_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: crm_call crm_call_agent_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_call
    ADD CONSTRAINT crm_call_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES identity.app_user(id);


--
-- Name: crm_call crm_call_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_call
    ADD CONSTRAINT crm_call_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: crm_call crm_call_seller_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_call
    ADD CONSTRAINT crm_call_seller_id_fkey FOREIGN KEY (seller_id) REFERENCES identity.app_user(id);


--
-- Name: crm_policy crm_policy_agent_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_policy
    ADD CONSTRAINT crm_policy_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES identity.app_user(id);


--
-- Name: crm_policy crm_policy_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_policy
    ADD CONSTRAINT crm_policy_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: crm_policy crm_policy_updated_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.crm_policy
    ADD CONSTRAINT crm_policy_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES identity.app_user(id);


--
-- Name: customer_branch customer_branch_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer_branch
    ADD CONSTRAINT customer_branch_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: customer_branch customer_branch_customer_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer_branch
    ADD CONSTRAINT customer_branch_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES sales.customer(id);


--
-- Name: customer_measure customer_measure_customer_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer_measure
    ADD CONSTRAINT customer_measure_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES sales.customer(id) ON DELETE CASCADE;


--
-- Name: customer_measure customer_measure_key_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer_measure
    ADD CONSTRAINT customer_measure_key_fkey FOREIGN KEY (key) REFERENCES sales.measure_key(key);


--
-- Name: customer customer_merged_into_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.customer
    ADD CONSTRAINT customer_merged_into_fkey FOREIGN KEY (merged_into) REFERENCES sales.customer(id);


--
-- Name: exchange exchange_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: exchange_loan exchange_loan_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_loan
    ADD CONSTRAINT exchange_loan_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: exchange_loan exchange_loan_case_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_loan
    ADD CONSTRAINT exchange_loan_case_id_fkey FOREIGN KEY (case_id) REFERENCES sales.open_exchange(id);


--
-- Name: exchange_loan exchange_loan_variation_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_loan
    ADD CONSTRAINT exchange_loan_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: exchange exchange_original_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_original_invoice_id_fkey FOREIGN KEY (original_invoice_id) REFERENCES sales.invoice(id);


--
-- Name: exchange exchange_receipt_root_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_receipt_root_id_fkey FOREIGN KEY (receipt_root_id) REFERENCES sales.invoice(id);


--
-- Name: exchange exchange_replacement_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_replacement_invoice_id_fkey FOREIGN KEY (replacement_invoice_id) REFERENCES sales.invoice(id);


--
-- Name: exchange_retained_line exchange_retained_line_exchange_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_retained_line
    ADD CONSTRAINT exchange_retained_line_exchange_id_fkey FOREIGN KEY (exchange_id) REFERENCES sales.exchange(id);


--
-- Name: exchange_retained_line exchange_retained_line_return_line_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_retained_line
    ADD CONSTRAINT exchange_retained_line_return_line_id_fkey FOREIGN KEY (return_line_id) REFERENCES sales.sale_return_line(id);


--
-- Name: exchange_retained_line exchange_retained_line_variation_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange_retained_line
    ADD CONSTRAINT exchange_retained_line_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: exchange exchange_return_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.exchange
    ADD CONSTRAINT exchange_return_id_fkey FOREIGN KEY (return_id) REFERENCES sales.sale_return(id);


--
-- Name: instagram_order instagram_order_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: instagram_order instagram_order_created_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: instagram_order instagram_order_customer_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES sales.customer(id);


--
-- Name: instagram_order instagram_order_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: instagram_order instagram_order_receiving_account_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_receiving_account_id_fkey FOREIGN KEY (receiving_account_id) REFERENCES treasury.account(id);


--
-- Name: instagram_order instagram_order_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_order
    ADD CONSTRAINT instagram_order_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: instagram_payment instagram_payment_account_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_account_id_fkey FOREIGN KEY (account_id) REFERENCES treasury.account(id);


--
-- Name: instagram_payment instagram_payment_order_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_order_id_fkey FOREIGN KEY (order_id) REFERENCES sales.instagram_order(id);


--
-- Name: instagram_payment instagram_payment_payment_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_payment_id_fkey FOREIGN KEY (payment_id) REFERENCES treasury.payment(id);


--
-- Name: instagram_payment instagram_payment_verified_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.instagram_payment
    ADD CONSTRAINT instagram_payment_verified_by_fkey FOREIGN KEY (verified_by) REFERENCES identity.app_user(id);


--
-- Name: invoice_archive invoice_archive_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_archive
    ADD CONSTRAINT invoice_archive_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: invoice_archive invoice_archive_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_archive
    ADD CONSTRAINT invoice_archive_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: invoice invoice_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: invoice invoice_created_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: invoice invoice_customer_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES sales.customer(id);


--
-- Name: invoice invoice_finalized_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_finalized_by_fkey FOREIGN KEY (finalized_by) REFERENCES identity.app_user(id);


--
-- Name: invoice_gift invoice_gift_color_code_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_gift
    ADD CONSTRAINT invoice_gift_color_code_fkey FOREIGN KEY (color_code) REFERENCES sales.gift_option(code);


--
-- Name: invoice_gift invoice_gift_flower_code_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_gift
    ADD CONSTRAINT invoice_gift_flower_code_fkey FOREIGN KEY (flower_code) REFERENCES sales.gift_option(code);


--
-- Name: invoice_gift invoice_gift_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_gift
    ADD CONSTRAINT invoice_gift_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id) ON DELETE CASCADE;


--
-- Name: invoice_gift invoice_gift_wrap_code_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_gift
    ADD CONSTRAINT invoice_gift_wrap_code_fkey FOREIGN KEY (wrap_code) REFERENCES sales.gift_option(code);


--
-- Name: invoice_line invoice_line_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_line
    ADD CONSTRAINT invoice_line_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id) ON DELETE CASCADE;


--
-- Name: invoice_line invoice_line_variation_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_line
    ADD CONSTRAINT invoice_line_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: invoice_number invoice_number_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_number
    ADD CONSTRAINT invoice_number_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: invoice invoice_posting_batch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_posting_batch_id_fkey FOREIGN KEY (posting_batch_id) REFERENCES ledger.posting_batch(id);


--
-- Name: invoice invoice_recipient_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES sales.customer(id);


--
-- Name: invoice_review invoice_review_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_review
    ADD CONSTRAINT invoice_review_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: invoice_review invoice_review_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice_review
    ADD CONSTRAINT invoice_review_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: invoice invoice_seller_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_seller_id_fkey FOREIGN KEY (seller_id) REFERENCES identity.app_user(id);


--
-- Name: invoice invoice_shift_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_shift_id_fkey FOREIGN KEY (shift_id) REFERENCES sales.cash_shift(id);


--
-- Name: invoice invoice_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.invoice
    ADD CONSTRAINT invoice_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: lost_sale lost_sale_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.lost_sale
    ADD CONSTRAINT lost_sale_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: lost_sale lost_sale_product_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.lost_sale
    ADD CONSTRAINT lost_sale_product_id_fkey FOREIGN KEY (product_id) REFERENCES catalog.product(id);


--
-- Name: lost_sale lost_sale_user_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.lost_sale
    ADD CONSTRAINT lost_sale_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.app_user(id);


--
-- Name: lost_sale lost_sale_variation_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.lost_sale
    ADD CONSTRAINT lost_sale_variation_id_fkey FOREIGN KEY (variation_id) REFERENCES catalog.variation(id);


--
-- Name: open_exchange open_exchange_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: open_exchange open_exchange_adjustment_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_adjustment_id_fkey FOREIGN KEY (adjustment_id) REFERENCES ledger.journal_entry(id);


--
-- Name: open_exchange open_exchange_custody_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_custody_id_fkey FOREIGN KEY (custody_id) REFERENCES inventory.warehouse(id);


--
-- Name: open_exchange open_exchange_refund_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_refund_id_fkey FOREIGN KEY (refund_id) REFERENCES treasury.payment(id);


--
-- Name: open_exchange open_exchange_return_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_return_id_fkey FOREIGN KEY (return_id) REFERENCES sales.sale_return(id);


--
-- Name: open_exchange open_exchange_root_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_root_id_fkey FOREIGN KEY (root_id) REFERENCES sales.invoice(id);


--
-- Name: open_exchange open_exchange_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.open_exchange
    ADD CONSTRAINT open_exchange_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: provider_callback_event provider_callback_event_intent_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_callback_event
    ADD CONSTRAINT provider_callback_event_intent_id_fkey FOREIGN KEY (intent_id) REFERENCES sales.provider_intent(id);


--
-- Name: provider_intent provider_intent_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent
    ADD CONSTRAINT provider_intent_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: provider_intent provider_intent_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent
    ADD CONSTRAINT provider_intent_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: provider_intent_event provider_intent_event_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent_event
    ADD CONSTRAINT provider_intent_event_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: provider_intent_event provider_intent_event_intent_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent_event
    ADD CONSTRAINT provider_intent_event_intent_id_fkey FOREIGN KEY (intent_id) REFERENCES sales.provider_intent(id);


--
-- Name: provider_intent provider_intent_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.provider_intent
    ADD CONSTRAINT provider_intent_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: return_approval return_approval_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.return_approval
    ADD CONSTRAINT return_approval_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: return_approval return_approval_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.return_approval
    ADD CONSTRAINT return_approval_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: return_approval return_approval_consumed_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.return_approval
    ADD CONSTRAINT return_approval_consumed_by_fkey FOREIGN KEY (consumed_by) REFERENCES sales.sale_return(id);


--
-- Name: return_approval return_approval_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.return_approval
    ADD CONSTRAINT return_approval_id_fkey FOREIGN KEY (id) REFERENCES identity.approval_request(id);


--
-- Name: return_approval return_approval_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.return_approval
    ADD CONSTRAINT return_approval_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: sale_return sale_return_approved_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES identity.app_user(id);


--
-- Name: sale_return sale_return_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: sale_return sale_return_created_by_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: sale_return sale_return_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: sale_return_line sale_return_line_invoice_line_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return_line
    ADD CONSTRAINT sale_return_line_invoice_line_id_fkey FOREIGN KEY (invoice_line_id) REFERENCES sales.invoice_line(id);


--
-- Name: sale_return_line sale_return_line_return_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return_line
    ADD CONSTRAINT sale_return_line_return_id_fkey FOREIGN KEY (return_id) REFERENCES sales.sale_return(id) ON DELETE CASCADE;


--
-- Name: sale_return sale_return_refund_method_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_refund_method_fkey FOREIGN KEY (refund_method) REFERENCES treasury.payment_method(code);


--
-- Name: sale_return sale_return_refund_payment_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_refund_payment_id_fkey FOREIGN KEY (refund_payment_id) REFERENCES treasury.payment(id);


--
-- Name: sale_return sale_return_shift_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_shift_id_fkey FOREIGN KEY (shift_id) REFERENCES sales.cash_shift(id);


--
-- Name: sale_return sale_return_warehouse_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.sale_return
    ADD CONSTRAINT sale_return_warehouse_id_fkey FOREIGN KEY (warehouse_id) REFERENCES inventory.warehouse(id);


--
-- Name: web_credit_use web_credit_use_actor_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_credit_use
    ADD CONSTRAINT web_credit_use_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: web_credit_use web_credit_use_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_credit_use
    ADD CONSTRAINT web_credit_use_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: web_credit_use web_credit_use_customer_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_credit_use
    ADD CONSTRAINT web_credit_use_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES sales.customer(id);


--
-- Name: web_credit_use web_credit_use_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_credit_use
    ADD CONSTRAINT web_credit_use_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: web_customer_profile web_customer_profile_customer_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_customer_profile
    ADD CONSTRAINT web_customer_profile_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES sales.customer(id);


--
-- Name: web_customer_profile web_customer_profile_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_customer_profile
    ADD CONSTRAINT web_customer_profile_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: web_refund_request web_refund_request_branch_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_refund_request
    ADD CONSTRAINT web_refund_request_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: web_refund_request web_refund_request_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_refund_request
    ADD CONSTRAINT web_refund_request_id_fkey FOREIGN KEY (id) REFERENCES identity.approval_request(id);


--
-- Name: web_refund_request web_refund_request_invoice_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_refund_request
    ADD CONSTRAINT web_refund_request_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: web_refund_request web_refund_request_payment_method_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_refund_request
    ADD CONSTRAINT web_refund_request_payment_method_fkey FOREIGN KEY (payment_method) REFERENCES treasury.payment_method(code);


--
-- Name: web_refund_request web_refund_request_return_id_fkey; Type: FK CONSTRAINT; Schema: sales; Owner: -
--

ALTER TABLE ONLY sales.web_refund_request
    ADD CONSTRAINT web_refund_request_return_id_fkey FOREIGN KEY (return_id) REFERENCES sales.sale_return(id);


--
-- Name: account account_branch_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.account
    ADD CONSTRAINT account_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: account account_driver_code_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.account
    ADD CONSTRAINT account_driver_code_fkey FOREIGN KEY (driver_code) REFERENCES platform.device_driver(code);


--
-- Name: account account_ledger_account_code_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.account
    ADD CONSTRAINT account_ledger_account_code_fkey FOREIGN KEY (ledger_account_code) REFERENCES ledger.account(code);


--
-- Name: account account_marketplace_method_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.account
    ADD CONSTRAINT account_marketplace_method_fkey FOREIGN KEY (marketplace_method) REFERENCES treasury.payment_method(code);


--
-- Name: account account_settlement_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.account
    ADD CONSTRAINT account_settlement_account_id_fkey FOREIGN KEY (settlement_account_id) REFERENCES treasury.account(id);


--
-- Name: bank_deposit bank_deposit_actor_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.bank_deposit
    ADD CONSTRAINT bank_deposit_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: bank_deposit bank_deposit_bank_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.bank_deposit
    ADD CONSTRAINT bank_deposit_bank_id_fkey FOREIGN KEY (bank_id) REFERENCES treasury.account(id);


--
-- Name: bank_deposit bank_deposit_entry_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.bank_deposit
    ADD CONSTRAINT bank_deposit_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES ledger.journal_entry(id);


--
-- Name: bank_deposit bank_deposit_settlement_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.bank_deposit
    ADD CONSTRAINT bank_deposit_settlement_id_fkey FOREIGN KEY (settlement_id) REFERENCES treasury.settlement(id);


--
-- Name: cheque cheque_bank_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_bank_account_id_fkey FOREIGN KEY (bank_account_id) REFERENCES treasury.account(id);


--
-- Name: cheque cheque_branch_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: cheque cheque_created_by_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: cheque cheque_deposit_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque
    ADD CONSTRAINT cheque_deposit_account_id_fkey FOREIGN KEY (deposit_account_id) REFERENCES treasury.account(id);


--
-- Name: cheque_event cheque_event_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque_event
    ADD CONSTRAINT cheque_event_account_id_fkey FOREIGN KEY (account_id) REFERENCES treasury.account(id);


--
-- Name: cheque_event cheque_event_cheque_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque_event
    ADD CONSTRAINT cheque_event_cheque_id_fkey FOREIGN KEY (cheque_id) REFERENCES treasury.cheque(id);


--
-- Name: cheque_event cheque_event_created_by_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque_event
    ADD CONSTRAINT cheque_event_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: cheque_event cheque_event_entry_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.cheque_event
    ADD CONSTRAINT cheque_event_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES ledger.journal_entry(id);


--
-- Name: payment payment_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_account_id_fkey FOREIGN KEY (account_id) REFERENCES treasury.account(id);


--
-- Name: payment payment_draft_refund_of_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_draft_refund_of_fkey FOREIGN KEY (draft_refund_of) REFERENCES treasury.payment(id);


--
-- Name: payment payment_invoice_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: payment payment_method_code_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_method_code_fkey FOREIGN KEY (method_code) REFERENCES treasury.payment_method(code);


--
-- Name: payment payment_refund_origin_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_refund_origin_id_fkey FOREIGN KEY (refund_origin_id) REFERENCES treasury.payment(id);


--
-- Name: payment payment_return_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_return_id_fkey FOREIGN KEY (return_id) REFERENCES sales.sale_return(id);


--
-- Name: payment payment_settlement_fk; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_settlement_fk FOREIGN KEY (settlement_id) REFERENCES treasury.settlement(id);


--
-- Name: payment payment_shift_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.payment
    ADD CONSTRAINT payment_shift_id_fkey FOREIGN KEY (shift_id) REFERENCES sales.cash_shift(id);


--
-- Name: receipt_allocation receipt_allocation_actor_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.receipt_allocation
    ADD CONSTRAINT receipt_allocation_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES identity.app_user(id);


--
-- Name: receipt_allocation receipt_allocation_invoice_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.receipt_allocation
    ADD CONSTRAINT receipt_allocation_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES sales.invoice(id);


--
-- Name: receipt_allocation receipt_allocation_receipt_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.receipt_allocation
    ADD CONSTRAINT receipt_allocation_receipt_id_fkey FOREIGN KEY (receipt_id) REFERENCES treasury.transaction(id);


--
-- Name: settlement settlement_bank_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.settlement
    ADD CONSTRAINT settlement_bank_account_id_fkey FOREIGN KEY (bank_account_id) REFERENCES treasury.account(id);


--
-- Name: settlement settlement_branch_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.settlement
    ADD CONSTRAINT settlement_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: settlement settlement_created_by_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.settlement
    ADD CONSTRAINT settlement_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: settlement settlement_entry_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.settlement
    ADD CONSTRAINT settlement_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES ledger.journal_entry(id);


--
-- Name: settlement settlement_source_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.settlement
    ADD CONSTRAINT settlement_source_account_id_fkey FOREIGN KEY (source_account_id) REFERENCES treasury.account(id);


--
-- Name: transaction transaction_branch_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES platform.branch(id);


--
-- Name: transaction transaction_created_by_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_created_by_fkey FOREIGN KEY (created_by) REFERENCES identity.app_user(id);


--
-- Name: transaction transaction_entry_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES ledger.journal_entry(id);


--
-- Name: transaction transaction_expense_account_code_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_expense_account_code_fkey FOREIGN KEY (expense_account_code) REFERENCES ledger.account(code);


--
-- Name: transaction transaction_from_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_from_account_id_fkey FOREIGN KEY (from_account_id) REFERENCES treasury.account(id);


--
-- Name: transaction transaction_shift_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_shift_id_fkey FOREIGN KEY (shift_id) REFERENCES sales.cash_shift(id);


--
-- Name: transaction transaction_to_account_id_fkey; Type: FK CONSTRAINT; Schema: treasury; Owner: -
--

ALTER TABLE ONLY treasury.transaction
    ADD CONSTRAINT transaction_to_account_id_fkey FOREIGN KEY (to_account_id) REFERENCES treasury.account(id);


--
-- Name: FUNCTION push_web_price(p_variation uuid); Type: ACL; Schema: catalog; Owner: -
--

REVOKE ALL ON FUNCTION catalog.push_web_price(p_variation uuid) FROM PUBLIC;


--
-- Name: FUNCTION set_price(p_variation_id uuid, p_amount platform.money, p_kind text, p_reason text, p_price_list text); Type: ACL; Schema: catalog; Owner: -
--

REVOKE ALL ON FUNCTION catalog.set_price(p_variation_id uuid, p_amount platform.money, p_kind text, p_reason text, p_price_list text) FROM PUBLIC;


--
-- Name: FUNCTION staff_bonus_audit(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_bonus_audit() FROM PUBLIC;


--
-- Name: FUNCTION staff_bonus_decision_audit(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_bonus_decision_audit() FROM PUBLIC;


--
-- Name: FUNCTION staff_bonus_decision_guard(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_bonus_decision_guard() FROM PUBLIC;


--
-- Name: FUNCTION staff_bonus_guard(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_bonus_guard() FROM PUBLIC;


--
-- Name: FUNCTION staff_bonus_immutable(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_bonus_immutable() FROM PUBLIC;


--
-- Name: FUNCTION staff_bonus_settlement_audit(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_bonus_settlement_audit() FROM PUBLIC;


--
-- Name: FUNCTION staff_bonus_settlement_guard(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_bonus_settlement_guard() FROM PUBLIC;


--
-- Name: FUNCTION staff_withdrawal_revision_lock(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_withdrawal_revision_lock() FROM PUBLIC;


--
-- Name: FUNCTION staff_withdrawal_settlement_audit(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_withdrawal_settlement_audit() FROM PUBLIC;


--
-- Name: FUNCTION staff_withdrawal_settlement_guard(); Type: ACL; Schema: identity; Owner: -
--

REVOKE ALL ON FUNCTION identity.staff_withdrawal_settlement_guard() FROM PUBLIC;


--
-- Name: FUNCTION apply_movement(p_variation uuid, p_warehouse uuid, p_qty platform.qty, p_kind text, p_ref_type text, p_ref_id uuid, p_user uuid, p_unit_cost platform.money, p_allow_negative boolean, p_occurred_at timestamp with time zone, p_note text, p_value_delta platform.money); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.apply_movement(p_variation uuid, p_warehouse uuid, p_qty platform.qty, p_kind text, p_ref_type text, p_ref_id uuid, p_user uuid, p_unit_cost platform.money, p_allow_negative boolean, p_occurred_at timestamp with time zone, p_note text, p_value_delta platform.money) FROM PUBLIC;


--
-- Name: FUNCTION bump_rev_on_variation_status(); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.bump_rev_on_variation_status() FROM PUBLIC;


--
-- Name: FUNCTION guard_fifo_transition(); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.guard_fifo_transition() FROM PUBLIC;


--
-- Name: FUNCTION lock_stock(p_variation uuid, p_warehouse uuid); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.lock_stock(p_variation uuid, p_warehouse uuid) FROM PUBLIC;


--
-- Name: FUNCTION post_stock_count(p_count uuid, p_user uuid); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.post_stock_count(p_count uuid, p_user uuid) FROM PUBLIC;


--
-- Name: FUNCTION push_web_stock(p_variation uuid, p_warehouse uuid); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.push_web_stock(p_variation uuid, p_warehouse uuid) FROM PUBLIC;


--
-- Name: FUNCTION revalue_to_cost(p_variation uuid, p_warehouse uuid, p_unit_cost platform.money, p_user uuid, p_ref_type text, p_ref_id uuid, p_occurred_at timestamp with time zone, p_note text); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.revalue_to_cost(p_variation uuid, p_warehouse uuid, p_unit_cost platform.money, p_user uuid, p_ref_type text, p_ref_id uuid, p_occurred_at timestamp with time zone, p_note text) FROM PUBLIC;


--
-- Name: FUNCTION web_order_reserve(p_actor uuid, p_external text, p_branch uuid, p_warehouse uuid, p_lines jsonb, p_action text, p_delivered boolean); Type: ACL; Schema: inventory; Owner: -
--

REVOKE ALL ON FUNCTION inventory.web_order_reserve(p_actor uuid, p_external text, p_branch uuid, p_warehouse uuid, p_lines jsonb, p_action text, p_delivered boolean) FROM PUBLIC;


--
-- Name: FUNCTION enqueue_web_push(p_topic text, p_payload jsonb); Type: ACL; Schema: platform; Owner: -
--

REVOKE ALL ON FUNCTION platform.enqueue_web_push(p_topic text, p_payload jsonb) FROM PUBLIC;


--
-- Name: FUNCTION assert_order_link_fields_fixed(); Type: ACL; Schema: purchasing; Owner: -
--

REVOKE ALL ON FUNCTION purchasing.assert_order_link_fields_fixed() FROM PUBLIC;


--
-- Name: FUNCTION assert_receipt_links_on_post(); Type: ACL; Schema: purchasing; Owner: -
--

REVOKE ALL ON FUNCTION purchasing.assert_receipt_links_on_post() FROM PUBLIC;


--
-- Name: FUNCTION assert_receipt_order_scope(); Type: ACL; Schema: purchasing; Owner: -
--

REVOKE ALL ON FUNCTION purchasing.assert_receipt_order_scope() FROM PUBLIC;


--
-- Name: FUNCTION assert_warehouse_in_branch(); Type: ACL; Schema: purchasing; Owner: -
--

REVOKE ALL ON FUNCTION purchasing.assert_warehouse_in_branch() FROM PUBLIC;


--
-- Name: FUNCTION posted_receipt_child_immutable(); Type: ACL; Schema: purchasing; Owner: -
--

REVOKE ALL ON FUNCTION purchasing.posted_receipt_child_immutable() FROM PUBLIC;


--
-- Name: FUNCTION posted_receipt_immutable(); Type: ACL; Schema: purchasing; Owner: -
--

REVOKE ALL ON FUNCTION purchasing.posted_receipt_immutable() FROM PUBLIC;


--
-- Name: FUNCTION assert_gift_not_priced(); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.assert_gift_not_priced() FROM PUBLIC;


--
-- Name: FUNCTION assert_no_priced_gift_on_finalize(); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.assert_no_priced_gift_on_finalize() FROM PUBLIC;


--
-- Name: FUNCTION assert_sale_quantity(p_qty numeric); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.assert_sale_quantity(p_qty numeric) FROM PUBLIC;


--
-- Name: FUNCTION assign_invoice_number(); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.assign_invoice_number() FROM PUBLIC;


--
-- Name: FUNCTION claim_provider_intent(p_intent uuid, p_version integer, p_operation text, p_actor uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.claim_provider_intent(p_intent uuid, p_version integer, p_operation text, p_actor uuid) FROM PUBLIC;


--
-- Name: FUNCTION create_provider_intent(p_invoice uuid, p_provider text, p_key uuid, p_revision text, p_actor uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.create_provider_intent(p_invoice uuid, p_provider text, p_key uuid, p_revision text, p_actor uuid) FROM PUBLIC;


--
-- Name: FUNCTION expire_provider_intent(p_intent uuid, p_version integer, p_actor uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.expire_provider_intent(p_intent uuid, p_version integer, p_actor uuid) FROM PUBLIC;


--
-- Name: FUNCTION finish_provider_intent(p_intent uuid, p_version integer, p_claim uuid, p_outcome text, p_evidence jsonb, p_actor uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.finish_provider_intent(p_intent uuid, p_version integer, p_claim uuid, p_outcome text, p_evidence jsonb, p_actor uuid) FROM PUBLIC;


--
-- Name: FUNCTION instagram_begin_confirm(p_order uuid, p_actor uuid, p_version integer, p_account uuid, p_amount platform.money, p_ref text, p_paid_at timestamp with time zone); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_begin_confirm(p_order uuid, p_actor uuid, p_version integer, p_account uuid, p_amount platform.money, p_ref text, p_paid_at timestamp with time zone) FROM PUBLIC;


--
-- Name: FUNCTION instagram_expire_due(p_actor uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_expire_due(p_actor uuid) FROM PUBLIC;


--
-- Name: FUNCTION instagram_finish_confirm(p_order uuid, p_actor uuid, p_payment uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_finish_confirm(p_order uuid, p_actor uuid, p_payment uuid) FROM PUBLIC;


--
-- Name: FUNCTION instagram_mark_payment(p_order uuid, p_actor uuid, p_state text, p_note text); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_mark_payment(p_order uuid, p_actor uuid, p_state text, p_note text) FROM PUBLIC;


--
-- Name: FUNCTION instagram_release(p_order uuid, p_actor uuid, p_to text, p_reason text); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_release(p_order uuid, p_actor uuid, p_to text, p_reason text) FROM PUBLIC;


--
-- Name: FUNCTION instagram_release_hold(p_order uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_release_hold(p_order uuid) FROM PUBLIC;


--
-- Name: FUNCTION instagram_reserve(p_order uuid, p_actor uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_reserve(p_order uuid, p_actor uuid) FROM PUBLIC;


--
-- Name: FUNCTION instagram_set_shipping(p_order uuid, p_actor uuid, p_state text, p_tracking text); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_set_shipping(p_order uuid, p_actor uuid, p_state text, p_tracking text) FROM PUBLIC;


--
-- Name: FUNCTION instagram_take_hold(p_order uuid, p_until timestamp with time zone); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.instagram_take_hold(p_order uuid, p_until timestamp with time zone) FROM PUBLIC;


--
-- Name: FUNCTION notify_instore_purchase(); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.notify_instore_purchase() FROM PUBLIC;


--
-- Name: FUNCTION record_provider_callback(p_intent uuid, p_key uuid, p_reference text, p_amount text, p_signal text, p_actor uuid); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.record_provider_callback(p_intent uuid, p_key uuid, p_reference text, p_amount text, p_signal text, p_actor uuid) FROM PUBLIC;


--
-- Name: FUNCTION sale_quantity_guard(); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.sale_quantity_guard() FROM PUBLIC;


--
-- Name: FUNCTION sync_checkout_hold(); Type: ACL; Schema: sales; Owner: -
--

REVOKE ALL ON FUNCTION sales.sync_checkout_hold() FROM PUBLIC;


--
-- PostgreSQL database dump complete
--

\unrestrict dCAngL2ZumppJyYEWbXAXVHBp2N1ZyTsc7NZ6Yi6CSOnHBeYv17hCc6H8ihFGvC
