BEGIN;
SET LOCAL lock_timeout='5s';

-- بستن عادی حتی پیش از ثبت زمان پایان شیفت نباید فروش روزهای بعد را به روز اول ببرد.
-- در ثبت تفکیکی، فروش و بهای تمام‌شدهٔ هر روز پیش از قطعی شدن دسته ثبت می‌شوند.
CREATE OR REPLACE FUNCTION sales.check_shift_posting_dates() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE OR REPLACE FUNCTION sales.auto_close_due_shifts(p_actor uuid, p_user uuid DEFAULT NULL, p_branch uuid DEFAULT NULL) RETURNS integer LANGUAGE plpgsql AS $$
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

-- تطبیق حساب هنگام دریافت، آماده‌سازی تسویه و تأیید واریز بانک.
CREATE FUNCTION treasury.payment_account_matches(p_method text, p_account uuid, p_branch uuid, p_new boolean DEFAULT true)
RETURNS boolean LANGUAGE sql STABLE AS $$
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

CREATE FUNCTION treasury.deposit_eligible(t treasury.payment, source_account treasury.account)
RETURNS boolean LANGUAGE sql STABLE AS $$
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

CREATE OR REPLACE FUNCTION treasury.prepare_deposits(p_user uuid, p_today date, p_branch uuid)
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

CREATE OR REPLACE FUNCTION treasury.confirm_deposit(p_id uuid,p_branch uuid,p_remaining numeric,p_amount numeric,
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

COMMIT;
