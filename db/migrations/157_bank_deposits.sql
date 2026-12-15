BEGIN;
SET LOCAL lock_timeout='5s';

-- Existing posted settlements stay as they are. Only new batches require a bank reference.
ALTER TABLE treasury.settlement ADD COLUMN requires_deposit boolean NOT NULL DEFAULT false;
CREATE TABLE treasury.bank_deposit (
  id uuid PRIMARY KEY,
  settlement_id uuid NOT NULL REFERENCES treasury.settlement(id),
  bank_id uuid NOT NULL REFERENCES treasury.account(id),
  bank_ref text NOT NULL CHECK (bank_ref ~ '^[A-Z0-9]{1,60}$'),
  deposit_date date NOT NULL,
  amount platform.money NOT NULL CHECK (amount > 0),
  fee platform.money NOT NULL CHECK (fee >= 0),
  entry_id uuid NOT NULL UNIQUE REFERENCES ledger.journal_entry(id),
  actor_id uuid NOT NULL REFERENCES identity.app_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bank_id,bank_ref)
);
CREATE INDEX deposit_match ON treasury.bank_deposit(settlement_id);
CREATE INDEX pending_deposits ON treasury.settlement(branch_id,period_to)
  WHERE requires_deposit AND status='draft';

CREATE FUNCTION treasury.guard_deposit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'واریز ثبت‌شده قابل تغییر یا حذف نیست.';
END $$;
CREATE TRIGGER immutable_deposit BEFORE UPDATE OR DELETE ON treasury.bank_deposit
  FOR EACH ROW EXECUTE FUNCTION treasury.guard_deposit();

-- Both the scheduled run and a branch-scoped manual refresh use the same locked payment set.
CREATE FUNCTION treasury.prepare_deposits(p_user uuid, p_today date, p_branch uuid)
RETURNS TABLE(account_code text, period_from date, period_to date, settlement_id uuid,
              gross platform.money, fee platform.money, net platform.money, skipped text)
LANGUAGE plpgsql AS $$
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
      LEFT JOIN sales.invoice i ON i.id=p.invoice_id
      LEFT JOIN sales.sale_return r ON r.id=p.return_id
      WHERE p.account_id=a.id AND p.status='succeeded' AND p.settlement_id IS NULL AND p.settled_at IS NULL
        AND platform.business_date(p.occurred_at)<=period_to
        AND ((i.branch_id=a.branch_id AND i.status IN ('finalized','paid','partially_returned','returned'))
          OR (r.branch_id=a.branch_id AND r.status='posted'))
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

CREATE OR REPLACE FUNCTION treasury.auto_settle_due(p_user uuid, p_today date DEFAULT platform.business_date())
RETURNS TABLE(account_code text, period_from date, period_to date, settlement_id uuid,
              gross platform.money, fee platform.money, net platform.money, skipped text)
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce((SELECT value::boolean FROM platform.setting WHERE key='treasury.auto_settlement'),false) THEN
    RETURN QUERY SELECT * FROM treasury.prepare_deposits(p_user,p_today,NULL);
  END IF;
END $$;
COMMENT ON FUNCTION treasury.auto_settle_due(uuid,date) IS 'محاسبهٔ سررسیدها بدون افزایش بانک تا تأیید واریز';
UPDATE platform.setting SET label='محاسبهٔ شبانهٔ واریزهای مورد انتظار',
  description='آماده‌سازی تطبیق کارت‌خوان و درگاه بدون ثبت خودکار در بانک',
  help='مبلغ پس از کسر برگشت و کارمزد قراردادی در خزانه، بخش تطبیق واریزی بانک، آماده می‌شود. فقط واریز تأییدشده به بانک اضافه می‌شود. وقتی خاموش است، محاسبه را از همان بخش انجام دهید.'
WHERE key='treasury.auto_settlement';

CREATE FUNCTION treasury.deposit_reference(raw text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT upper(translate(trim(raw),'۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩ -','01234567890123456789'))
$$;

-- Serialize on the destination account in both directions. Covers transfers entered outside this screen.
CREATE FUNCTION treasury.check_transfer_reference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM FROM treasury.account WHERE id=NEW.to_account_id AND kind='bank' FOR UPDATE;
  IF FOUND AND EXISTS (SELECT FROM treasury.bank_deposit d WHERE d.bank_id=NEW.to_account_id
      AND d.bank_ref=treasury.deposit_reference(NEW.ref_no)) THEN
    RAISE EXCEPTION 'این واریز قبلاً در تطبیق بانک ثبت شده است.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_transfer_reference BEFORE INSERT OR UPDATE OF status,ref_no,to_account_id,purpose
  ON treasury.transaction FOR EACH ROW
  WHEN (NEW.status='posted' AND NEW.purpose='transfer' AND NEW.ref_no IS NOT NULL)
  EXECUTE FUNCTION treasury.check_transfer_reference();

CREATE FUNCTION treasury.guard_pending_mapping() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.branch_id,NEW.ledger_account_code,NEW.kind) IS DISTINCT FROM
     (OLD.branch_id,OLD.ledger_account_code,OLD.kind) AND EXISTS (
      SELECT FROM treasury.settlement s WHERE s.requires_deposit AND s.status='draft'
        AND OLD.id IN (s.source_account_id,s.bank_account_id)) THEN
    RAISE EXCEPTION 'ابتدا واریزهای باز این حساب را بررسی کنید.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_pending_mapping BEFORE UPDATE OF branch_id,ledger_account_code,kind
  ON treasury.account FOR EACH ROW EXECUTE FUNCTION treasury.guard_pending_mapping();

CREATE FUNCTION treasury.confirm_deposit(p_id uuid,p_branch uuid,p_remaining numeric,p_amount numeric,
  p_ref text,p_on date,p_actor uuid) RETURNS uuid LANGUAGE plpgsql AS $$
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
      SELECT FROM treasury.payment WHERE settlement_id=s.id AND (status<>'succeeded' OR account_id IS DISTINCT FROM src.id)) THEN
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
END $$;

CREATE OR REPLACE FUNCTION treasury.post_settlement(p_settlement uuid, p_user uuid DEFAULT NULL::uuid) RETURNS uuid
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

CREATE OR REPLACE FUNCTION platform.health_alerts() RETURNS TABLE(code text, severity text, title text, n bigint, detail text)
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

COMMIT;
