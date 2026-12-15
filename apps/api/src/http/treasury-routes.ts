/**
 * مسیرهای خزانه و چک.
 *
 * دو حوزه‌ای که تابع دیتابیس و تست کامل داشتند و **هیچ مسیر API**:
 * `treasury.post_transaction()` از مهاجرت ۰۰۴ و
 * `treasury.post_cheque_event()` از ۰۰۵.
 *
 * ── چهار دروازه ─────────────────────────────────────────────────────
 *
 * ۱. **مجوز.** `treasury.manage` برای حرکت نقد، `cheque.manage` برای
 *    چک. هر دو در Seed، هیچ‌کدام در کد.
 *
 * ۲. **دامنه شعبه.** `assertBranch` — همان چیزی که فروش و خرید دارند.
 *
 * ۳. **کشو.** پول نقدی که از کشوی یک شیفت باز رد شود و `shift_id`
 *    نگیرد، شمارش پایان شیفت را می‌شکند. این دروازه در دیتابیس نیست و
 *    نمی‌تواند باشد: دیتابیس نمی‌داند کدام کاربر کدام شیفت را باز
 *    دارد. دقیقاً مثل بازپرداخت نقدی در `return-routes.ts`.
 *
 * ۴. **Idempotency.** هر مسیر تغییردهنده وضعیت.
 *
 * ── چرا چک مسیر «ثبت و ثبت» ندارد ───────────────────────────────────
 *
 * برخلاف حرکت نقد که ساخت و ثبتش یک لحظه است، چک عمداً دو گام دارد:
 * `POST /cheques` برگه را به‌شکل `draft` ثبت می‌کند — بدون هیچ سندی —
 * و `POST /cheques/:id/events` ماشین وضعیت را حرکت می‌دهد. برگه‌ای که
 * هنوز نه دریافت شده نه صادر، هیچ اثر مالی ندارد.
 */
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { AuthError } from "../auth/service.ts";
import { can, requireForSession } from "../auth/permission.ts";
import type { Db } from "../db/client.ts";
import { parseMoney } from "../lib/money.ts";
import { runOnce, setActor } from "../lib/idempotency.ts";
import { resolveCashDrawer } from "../treasury/cash-drawer.ts";
import { assertBranch, branchesOf } from "../sales/scope.ts";
import type { ShiftService } from "../sales/shift.ts";
import {
  TreasuryError,
  type Purpose,
  type TreasuryService,
} from "../treasury/transaction.ts";
import { CHEQUE_ACTIONS, ChequeError, type ChequeService } from "../treasury/cheque.ts";
import { CONTROL_CHARS } from "../lib/text.ts";

const uuid = z.string().uuid("شناسه نامعتبر");

/** پول در JSON رشته است — رقم صحیح ریالی، بدون اعشار و جداکننده. */
const moneyString = z
  .string()
  .regex(/^\d+$/, "مبلغ باید رقم صحیح باشد (ریال، بدون اعشار)")
  .refine((v) => v.length <= 18, { message: "مبلغ بزرگ‌تر از حد مجاز است" });

/** نویسه‌های کنترلی و جهت‌دهی — همان فهرست بقیه مرزهای API. */
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `حداکثر ${max} نویسه`)
    .refine((v) => !CONTROL_CHARS.test(v), { message: "شامل نویسه کنترلی است" });

const optionalText = (max: number) =>
  text(max)
    .transform((v) => (v === "" ? undefined : v))
    .optional();

const requiredText = (max: number) => text(max).min(1, "نمی‌تواند خالی باشد");

/** تاریخ میلادی ISO — کلاینت تقویم فارسی را خودش تبدیل می‌کند. */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "تاریخ باید به شکل YYYY-MM-DD باشد")
  .refine((v) => {
    const date = new Date(`${v}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === v;
  }, "تاریخ تقویمی معتبر نیست");

/**
 * محدودیت نرخ روی مسیرهایی که پول جابه‌جا می‌کنند.
 *
 * سقف عمداً بالاست: یک مدیر در شلوغ‌ترین روز هم چند پرداخت در دقیقه
 * نمی‌زند، ولی یک حلقه خودکار صدها. محدودیتی که وسط کار واقعی فعال
 * شود، از نبودش بدتر است.
 */
const MONEY_LIMIT = { rateLimit: { max: 30, timeWindow: "1 minute" } };

/**
 * بدنه حرکت نقد.
 *
 * شکل حساب‌ها را دیتابیس اجبار می‌کند (`transaction_direction_shape`)،
 * ولی اینجا هم سنجیده می‌شود تا کاربر پیام فارسی بگیرد نه نقض قید.
 * **دو نسخه از یک قاعده نیست**: دیتابیس مرجع است و این فقط بازخورد
 * زودتر — اگر روزی قید عوض شود، دیتابیس همچنان جلویش را می‌گیرد.
 */
const allocations = z.array(z.object({
  invoiceId:uuid, expectedDue:moneyString, amount:moneyString.refine(value => /^\d{1,18}$/.test(value) && BigInt(value)>0n, "مبلغ باید مثبت باشد"),
}).strict()).min(1).max(100);

const txBody = z
  .object({
    allocations: allocations.optional(),
    branchId: uuid,
    purpose: z.enum([
      "supplier_payment",
      "customer_receipt",
      "expense",
      "capital",
      "transfer",
    ]),
    amount: moneyString,
    fromAccountId: uuid.optional(),
    toAccountId: uuid.optional(),
    partyType: z.enum(["supplier", "customer", "user", "other"]).optional(),
    partyId: uuid.optional(),
    expenseAccountCode: optionalText(20),
    shiftId: uuid.optional(),
    occurredAt: z.string().datetime().optional(),
    refNo: optionalText(60),
    note: optionalText(300),
  })
  .refine(
    (v) =>
      v.purpose !== "transfer" ||
      (v.fromAccountId !== undefined &&
        v.toAccountId !== undefined &&
        v.fromAccountId !== v.toAccountId),
    { message: "انتقال به دو حساب متفاوت نیاز دارد" },
  )
  .refine(
    (v) =>
      !["supplier_payment", "expense"].includes(v.purpose) ||
      (v.fromAccountId !== undefined && v.toAccountId === undefined),
    { message: "پرداخت و هزینه فقط حساب مبدأ می‌گیرند" },
  )
  .refine(
    (v) =>
      !["customer_receipt", "capital"].includes(v.purpose) ||
      (v.toAccountId !== undefined && v.fromAccountId === undefined),
    { message: "دریافت و آورده فقط حساب مقصد می‌گیرند" },
  )
  .refine((v) => v.purpose !== "expense" || v.expenseAccountCode !== undefined, {
    message: "برای هزینه، سرفصل هزینه لازم است",
  })
  .refine(
    (v) =>
      !["supplier_payment", "customer_receipt"].includes(v.purpose) ||
      v.partyId !== undefined,
    { message: "پرداخت به تأمین‌کننده و دریافت از مشتری، شخص لازم دارند" },
  );

const chequeBody = z.object({
  direction: z.enum(["received", "issued"]),
  branchId: uuid,
  chequeNo: requiredText(30),
  sayadId: optionalText(16),
  bankName: requiredText(60),
  bankBranch: optionalText(60),
  accountNo: optionalText(40),
  drawerName: optionalText(80),
  amount: moneyString,
  issuedOn: isoDate,
  dueOn: isoDate,
  partyType: z.enum(["customer", "supplier"]),
  partyId: uuid,
  bankAccountId: uuid.optional(),
  note: optionalText(300),
});

const eventBody = z.object({
  action: z.enum(CHEQUE_ACTIONS),
  /** حساب بانکی — برای `deposit`، `clear` و `pay`. */
  accountId: uuid.optional(),
  /** تأمین‌کننده‌ای که چک به او خرج می‌شود — فقط `endorse`. */
  partyId: uuid.optional(),
  on: isoDate.optional(),
  note: optionalText(300),
});

export interface TreasuryRouteDeps {
  db: Db;
  treasury: TreasuryService;
  cheques: ChequeService;
  shifts: ShiftService;
}

export function registerTreasuryRoutes(
  app: FastifyInstance,
  deps: TreasuryRouteDeps,
): void {
  const { db, treasury, cheques, shifts } = deps;

  const session = (req: { session: unknown }) => {
    const s = req.session as { userId: string; pinUnlocked: boolean } | null;
    if (!s) throw new AuthError("no_session", "وارد نشده‌اید");
    return s;
  };

  /** شعبه‌های این کاربر — `undefined` یعنی همه. */
  const scopeOf = async (userId: string): Promise<string[] | undefined> => {
    const scope = await branchesOf(db, userId);
    return scope === "all" ? undefined : scope;
  };

  // ── حساب‌های خزانه ─────────────────────────────────────────────────

  app.get("/treasury/deposits", async req => {
    const s = session(req);
    const { branchId } = z.object({branchId:uuid}).parse(req.query);
    await requireForSession(db, s, "treasury.manage");
    await requireForSession(db, s, "report.view");
    await assertBranch(db, s.userId, branchId);
    const rows = await sql`
      WITH batches AS (
        SELECT * FROM treasury.settlement WHERE branch_id=${branchId}::uuid AND requires_deposit AND status='draft'
        UNION ALL
        (SELECT * FROM treasury.settlement WHERE branch_id=${branchId}::uuid AND status='posted'
          ORDER BY occurred_at DESC,id DESC LIMIT 30)
      )
      SELECT s.id,s.number,s.status,s.requires_deposit AS "matchedWorkflow",
        a.name AS terminal,b.name AS bank,s.period_from::text AS "from",s.period_to::text AS "to",
        s.gross_amount::text AS gross,s.fee_amount::text AS fee,s.net_amount::text AS expected,
        s.bank_reported_amount::text AS received,
        CASE WHEN s.status='posted' THEN '0' ELSE (s.net_amount-s.bank_reported_amount)::text END AS remaining,
        coalesce((SELECT jsonb_agg(jsonb_build_object('amount',d.amount::text,'ref',d.bank_ref,'on',d.deposit_date)
          ORDER BY d.deposit_date,d.id) FROM treasury.bank_deposit d WHERE d.settlement_id=s.id),'[]') AS deposits
      FROM batches s JOIN treasury.account a ON a.id=s.source_account_id JOIN treasury.account b ON b.id=s.bank_account_id
      ORDER BY (s.status='posted'),s.period_to DESC,s.id`.execute(db);
    const today = await sql<{day:string}>`SELECT platform.business_date()::text AS day`.execute(db);
    return { rows:rows.rows, today:today.rows[0]!.day };
  });

  // Refresh only prepares eligible payments. Neither the scheduler nor this route posts money.
  app.post("/treasury/deposits/prepare", {config:MONEY_LIMIT}, async req => {
    const s = session(req);
    const {branchId} = z.object({branchId:uuid}).strict().parse(req.body);
    await requireForSession(db, s, "treasury.manage");
    await requireForSession(db, s, "report.view");
    await assertBranch(db,s.userId,branchId);
    return db.transaction().execute(async trx => {
      await setActor(trx,s.userId,req.ip);
      const result = await sql<{account:string;skipped:string|null}>`
        SELECT account_code AS account, skipped FROM treasury.prepare_deposits(
          ${s.userId}::uuid,platform.business_date(),${branchId}::uuid)`.execute(trx);
      return {prepared:result.rows.filter(r=>!r.skipped).length, skipped:result.rows.filter(r=>r.skipped)};
    });
  });

  app.post("/treasury/deposits/:id/confirm", {config:MONEY_LIMIT}, async req => {
    const s = session(req);
    const {id} = z.object({id:uuid}).parse(req.params);
    const body = z.object({
      branchId:uuid, remaining:moneyString, amount:moneyString, on:isoDate,
      reference:text(60).refine(v=>/^[A-Za-z0-9۰-۹٠-٩ -]+$/.test(v),"شماره پیگیری معتبر نیست"),
    }).strict().parse(req.body);
    const key = idempotencyKey(req);
    if (!key || parseMoney(body.amount)<=0n)
      throw new TreasuryError("invalid_deposit","مبلغ مثبت و شناسه یکتای درخواست لازم است.",400);
    await requireForSession(db,s,"treasury.manage",{amount:parseMoney(body.amount)});
    await requireForSession(db,s,"report.view");
    await assertBranch(db,s.userId,body.branchId);
    const out = await runOnce<string>(db,{
      key,source:"api.treasury.confirm-deposit",payload:{actorId:s.userId,id,...body},
      run:async trx=>{
        await setActor(trx,s.userId,req.ip);
        const row = await sql<{deposit:string}>`SELECT treasury.confirm_deposit(
          ${id}::uuid,${body.branchId}::uuid,${body.remaining}::numeric,${body.amount}::numeric,
          ${body.reference},${body.on}::date,${s.userId}::uuid) AS deposit`.execute(trx);
        const deposit = row.rows[0]!.deposit;
        return {value:deposit,ref:deposit};
      },
      replay:async ref=>ref,
    });
    return {id:out.value,replayed:out.replayed};
  });

  app.get("/treasury/accounts", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "treasury.manage");
    const q = z
      .object({
        kind: z.enum(["cash_box", "bank", "card_terminal", "gateway"]).optional(),
      })
      .parse(req.query ?? {});
    const branchIds = await scopeOf(s.userId);
    return {
      accounts: await treasury.accounts({
        ...q,
        ...(branchIds === undefined ? {} : { branchIds }),
      }),
    };
  });

  /**
   * ماندهٔ دفتری حساب‌های خزانه (طرح ۱۰، ردیف بالای «خزانه و چک»).
   *
   * - تعریف «ثبت‌شده» همان تراز آزمایشی است (`ledger.report_trial_balance`):
   *   فقط سند `confirmed` و `final`. فروش امروز تا بستن دوره در این عدد نیست و
   *   صفحه همین را می‌نویسد؛ عدد دفتر است، نه شمارش کشو.
   * - مانده به‌ازای **سرفصل دفتر** است، نه حساب خزانه: چند کشو یا پایانه می‌توانند
   *   یک سرفصل داشته باشند و مانده‌شان در دفتر از هم جدا نیست. نامشان کنار هم می‌آید.
   * - دامنهٔ شعبه روی سند است: کاربر شعبه‌ای فقط اسناد شعبه‌های خودش را می‌بیند،
   *   حتی برای حساب سراسری.
   * - عدد دفتر است، پس `report.view` هم لازم است، نه فقط `treasury.manage`.
   */
  app.get("/treasury/balances", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "treasury.manage");
    await requireForSession(db, s, "report.view");
    const branchIds = await scopeOf(s.userId);
    const all = branchIds === undefined;
    const scope = branchIds ?? [];
    const rows = await sql<{ code: string; accountName: string; kinds: string[]; treasuryAccounts: string; balance: string; lastEntry: string | null }>`
      WITH acc AS (
        SELECT ledger_account_code AS code, array_agg(DISTINCT kind ORDER BY kind) AS kinds,
               string_agg(name, '، ' ORDER BY code) AS names
          FROM treasury.account
         WHERE is_active AND (${all} OR branch_id IS NULL OR branch_id = ANY(${scope}::uuid[]))
         GROUP BY 1
      )
      SELECT acc.code, la.name AS "accountName", acc.kinds, acc.names AS "treasuryAccounts",
             coalesce(b.balance, 0)::text AS balance, b.last_entry::text AS "lastEntry"
        FROM acc JOIN ledger.account la ON la.code = acc.code
        LEFT JOIN LATERAL (
          SELECT sum(l.debit - l.credit) AS balance, max(e.entry_date) AS last_entry
            FROM ledger.journal_line l JOIN ledger.journal_entry e ON e.id = l.entry_id
           WHERE l.account_code = acc.code AND e.status IN ('confirmed', 'final')
             AND (${all} OR e.branch_id = ANY(${scope}::uuid[]))
        ) b ON true
       ORDER BY acc.code`.execute(db);
    return { balances: rows.rows };
  });

  /**
   * طرح ۱۰ — «شیفت‌ها و کشوها» و «حرکت‌های نقد غیرفروشی امروز» یک شعبه.
   *
   * - **کشوها** (پشت `report.view`، همان قاعدهٔ کارت کشوهای داشبورد و گزارش مغایرت نقد):
   *   شیفت‌های باز، به‌علاوهٔ شیفت‌های امروز و دیروز. «انتظار نقد» کشوی باز از
   *   `sales.shift_expected_cash` (۱۱۰) است — همان فرمول `close_shift`، با آزمون برابری؛ کشوی
   *   بسته همان `expected_cash` ثبت‌شده. شمرده و مغایرت فقط پس از بستن وجود دارند (`null`، نه صفر).
   * - **حرکت‌ها** (پشت `treasury.manage`): حرکت خزانهٔ ثبت‌شدهٔ امروز که از کشوی صندوق رد شده؛
   *   حرکتی که شیفت ندارد هم می‌آید (`drawerName: null`) — پنهان‌کردنش همان پولی را گم می‌کرد
   *   که شمارش کشو نمی‌بیند.
   *   علامت مبلغ از دید کشو در SQL: خروج از کشو منفی، ورود مثبت.
   * - «امروز» از `platform.business_date()` است، نه ساعت سرور یا مرورگر.
   */
  app.get("/treasury/drawers", async (req) => {
    const s = session(req);
    const { branchId } = z.object({ branchId: uuid }).parse(req.query ?? {});
    await requireForSession(db, s, "treasury.manage");
    await assertBranch(db, s.userId, branchId);
    const reports = await can(db, { userId: s.userId, operation: "report.view", viaPin: s.pinUnlocked });
    const shiftsVisible = reports.verdict === "allow";

    const day = await sql<{ d: string }>`SELECT platform.business_date()::text AS d`.execute(db);
    const shifts = shiftsVisible ? (await sql<{
      id: string; userName: string; openedAt: Date; closedAt: Date | null; status: string; carriedOver: boolean;
      openingCash: string; expectedCash: string | null; countedCash: string | null; variance: string | null;
    }>`
      SELECT s.id::text, u.full_name AS "userName", s.opened_at AS "openedAt", s.closed_at AS "closedAt", s.status, s.close_review AS "closeReview",
             (s.status = 'open' AND s.opened_at < platform.business_day_start(platform.business_date())) AS "carriedOver",
             s.opening_cash::text AS "openingCash",
             (CASE WHEN s.status = 'open' THEN sales.shift_expected_cash(s.id) ELSE s.expected_cash END)::text AS "expectedCash",
             s.counted_cash::text AS "countedCash", s.variance::text AS variance
        FROM sales.cash_shift s
        JOIN identity.app_user u ON u.id = s.user_id
       WHERE s.branch_id = ${branchId}::uuid
         AND (s.status = 'open' OR s.opened_at >= platform.business_day_start(platform.business_date() - 1))
       ORDER BY (s.status = 'open') DESC, s.opened_at DESC, s.id
       LIMIT 20`.execute(db)).rows.map(r => ({
        ...r, openedAt: r.openedAt.toISOString(), closedAt: r.closedAt === null ? null : r.closedAt.toISOString(),
      })) : null;

    const moves = await sql<{
      id: string; occurredAt: Date; drawerName: string | null; purpose: string; note: string | null; createdByName: string | null;
      counterpartCode: string | null; counterpartName: string | null; drawerAmount: string;
    }>`
      SELECT t.id::text, t.occurred_at AS "occurredAt", su.full_name AS "drawerName", t.purpose, t.note,
             cu.full_name AS "createdByName",
             CASE WHEN fa.kind = 'cash_box' THEN coalesce(t.expense_account_code, ta.ledger_account_code)
                  ELSE fa.ledger_account_code END AS "counterpartCode",
             CASE WHEN fa.kind = 'cash_box' THEN coalesce(ea.name, ta.name)
                  ELSE coalesce(fa.name, CASE t.party_type
                    WHEN 'supplier' THEN (SELECT x.name      FROM purchasing.supplier x WHERE x.id = t.party_id)
                    WHEN 'customer' THEN (SELECT x.full_name FROM sales.customer     x WHERE x.id = t.party_id)
                    WHEN 'user'     THEN (SELECT x.full_name FROM identity.app_user  x WHERE x.id = t.party_id) END) END AS "counterpartName",
             (CASE WHEN fa.kind = 'cash_box' AND ta.kind = 'cash_box' THEN 0
                   WHEN fa.kind = 'cash_box' THEN -t.amount
                   ELSE t.amount END)::text AS "drawerAmount"
        FROM treasury.transaction t
        LEFT JOIN sales.cash_shift sh ON sh.id = t.shift_id
        LEFT JOIN identity.app_user su ON su.id = sh.user_id
        LEFT JOIN identity.app_user cu ON cu.id = t.created_by
        LEFT JOIN treasury.account fa ON fa.id = t.from_account_id
        LEFT JOIN treasury.account ta ON ta.id = t.to_account_id
        LEFT JOIN ledger.account ea ON ea.code = t.expense_account_code
       WHERE t.branch_id = ${branchId}::uuid AND t.status = 'posted'
         AND (fa.kind = 'cash_box' OR ta.kind = 'cash_box')
         AND t.occurred_at >= platform.business_day_start(platform.business_date())
         AND t.occurred_at <  platform.business_day_start(platform.business_date() + 1)
       ORDER BY t.occurred_at DESC, t.id
       LIMIT 100`.execute(db);

    return {
      businessDate: day.rows[0]!.d,
      shiftsVisible,
      canReconcile: shiftsVisible && (await can(db, {userId:s.userId,operation:"shift.close",viaPin:s.pinUnlocked})).verdict === "allow",
      shifts,
      moves: moves.rows.map(r => ({ ...r, occurredAt: r.occurredAt.toISOString() })),
    };
  });

  // ── حرکت نقد ───────────────────────────────────────────────────────

  app.get("/treasury/transactions", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "treasury.manage");
    const q = z
      .object({
        shiftId: uuid.optional(),
        purpose: z
          .enum([
            "supplier_payment",
            "customer_receipt",
            "expense",
            "capital",
            "transfer",
          ])
          .optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .parse(req.query ?? {});

    const branchIds = await scopeOf(s.userId);
    return {
      transactions: await treasury.list({
        ...(branchIds === undefined ? {} : { branchIds }),
        ...q,
      }),
    };
  });

  /**
   * ثبت حرکت نقد — ساخت و ثبت در یک تراکنش.
   *
   * ⚠️ دروازه کشو اینجاست: اگر حسابِ درگیر `cash_box` باشد و کاربر
   *    شیفت باز داشته باشد، `shift_id` **اجباری** است و باید همان
   *    شیفت باشد. بدون این، پول از کشو می‌رود و در شمارش پایان شیفت
   *    نمی‌آید — یک مغایرت کاذب که هیچ‌کس نمی‌تواند توضیحش بدهد.
   */
  app.get("/treasury/customer-receipts", async req => {
    const s = session(req);
    const q = z.object({ branchId: uuid, customerId: uuid }).parse(req.query);
    await requireForSession(db, s, "treasury.manage");
    await requireForSession(db, s, "report.view");
    await assertBranch(db, s.userId, q.branchId);
    const receipts = await sql`
      SELECT r.id,r.number,r.ref_no AS "refNo",r.occurred_at AS "occurredAt",a.name AS account,
             r.amount::text AS amount,r.available::text AS available
      FROM treasury.customer_receipt_source r JOIN treasury.account a ON a.id=r.to_account_id
      WHERE r.branch_id=${q.branchId}::uuid AND r.party_id=${q.customerId}::uuid AND r.available>0
      ORDER BY r.occurred_at DESC,r.id`.execute(db);
    const invoices = await sql`
      SELECT i.id,sales.invoice_display_number(i.id) AS number,i.occurred_at AS "occurredAt",sum(b.due)::text AS due
      FROM sales.credit_balance b JOIN sales.invoice i ON i.id=b.root_id
      WHERE b.customer_id=${q.customerId}::uuid AND b.branch_id=${q.branchId}::uuid
        AND i.customer_id=b.customer_id AND i.branch_id=b.branch_id
      GROUP BY i.id HAVING sum(b.due)>0 ORDER BY i.occurred_at,i.id`.execute(db);
    return { receipts: receipts.rows, invoices: invoices.rows };
  });

  // Matching a posted receipt must never call the posting service or resolve today's drawer.
  app.post("/treasury/customer-receipts/:id/allocate", { config: MONEY_LIMIT }, async req => {
    const s = session(req);
    const { id } = z.object({ id:uuid }).parse(req.params);
    const body = z.object({ branchId:uuid, customerId:uuid, available:moneyString, allocations }).strict().parse(req.body);
    const key = idempotencyKey(req);
    if (!key) throw new TreasuryError("idempotency_required","شناسهٔ یکتای درخواست لازم است.",400);
    await requireForSession(db, s, "treasury.manage", {
      amount: body.allocations.reduce((sum,item) => sum + parseMoney(item.amount),0n),
    });
    await requireForSession(db, s, "report.view");
    await assertBranch(db,s.userId,body.branchId);
    const out = await runOnce<string>(db, {
      key, source:"api.treasury.allocate",payload:{ actorId:s.userId, id, ...body },
      run: async trx => {
        await setActor(trx,s.userId);
        await sql`SELECT treasury.allocate_receipt(${id}::uuid,${body.branchId}::uuid,${body.customerId}::uuid,
          ${body.available}::numeric,${JSON.stringify(body.allocations)}::jsonb,${s.userId}::uuid)`.execute(trx);
        return {value:id,ref:id};
      },
      replay: async ref => ref,
    });
    return { id:out.value, replayed:out.replayed };
  });

  app.post("/treasury/transactions", { config: MONEY_LIMIT }, async (req, reply) => {
    const s = session(req);
    const body = txBody.parse(req.body);
    if (body.allocations) {
      if (body.purpose !== "customer_receipt" || body.partyType !== "customer" || !body.partyId || !idempotencyKey(req))
        throw new TreasuryError("invalid_receipt","تسویه به دریافت مشتری و شناسهٔ یکتای درخواست نیاز دارد.",422);
      await requireForSession(db, s, "report.view");
    }
    await requireForSession(db, s, "treasury.manage", {
      amount: parseMoney(body.amount),
    });
    await assertBranch(db, s.userId, body.branchId);

    const input = {
      branchId: body.branchId,
      purpose: body.purpose as Purpose,
      amount: parseMoney(body.amount),
      fromAccountId: body.fromAccountId,
      toAccountId: body.toAccountId,
      partyType: body.partyType,
      partyId: body.partyId,
      expenseAccountCode: body.expenseAccountCode,
      refNo: body.refNo,
      note: body.note,
      actorId: s.userId,
      ...(body.occurredAt === undefined
        ? {}
        : { occurredAt: new Date(body.occurredAt) }),
    };

    const shiftId = await resolveShift(body.shiftId);
    const out = await runOnce<string>(db, {
      key: idempotencyKey(req),
      source: "api.treasury.transaction",
      payload: { actorId: s.userId, ...body, shiftId },
      // اثر مالی روی **همان** تراکنش Inbox — نه تراکنش جدا (LM-04).
      run: async (trx) => {
        if (body.purpose === "customer_receipt" && body.refNo) {
          await sql`SELECT id FROM treasury.account WHERE id=${body.toAccountId}::uuid FOR UPDATE`.execute(trx);
          const prior = await sql<{number:string|null; available:string|null}>`
            SELECT r.number,r.available::text FROM treasury.transaction t
            LEFT JOIN treasury.customer_receipt_source r ON r.id=t.id AND r.branch_id=${body.branchId}::uuid
              AND r.party_id=${body.allocations ? body.partyId : null}::uuid
            WHERE t.purpose='customer_receipt' AND t.status='posted'
              AND t.to_account_id=${body.toAccountId}::uuid
              AND treasury.deposit_reference(t.ref_no)=treasury.deposit_reference(${body.refNo})
            ORDER BY r.available DESC NULLS LAST,t.id LIMIT 1`.execute(trx);
          const match = prior.rows[0];
          if (match) {
            // Only allocation requests passed report.view. Never disclose another customer's receipt.
            const detail = match.number && match.available !== null
              ? `رسید ${match.number} با ماندهٔ قابل تخصیص ${BigInt(match.available).toLocaleString("fa-IR")} ریال قبلاً ثبت شده است.`
              : "این شماره پیگیری قبلاً برای این حساب ثبت شده است.";
            throw new TreasuryError("duplicate_receipt",detail+" دریافت‌های قبلی را بررسی کنید.");
          }
        }
        const id = await treasury.createAndPostIn(trx, {
          ...input,
          ...(shiftId === null ? {} : { shiftId }),
        });
        if (body.allocations) {
          await setActor(trx,s.userId);
          await sql`SELECT treasury.allocate_receipt(${id}::uuid,${body.branchId}::uuid,${body.partyId}::uuid,
            ${body.amount}::numeric,${JSON.stringify(body.allocations)}::jsonb,${s.userId}::uuid)`.execute(trx);
        }
        return { value: id, ref: id };
      },
      replay: async (ref) => ref,
    });

    return reply
      .code(out.replayed ? 200 : 201)
      .send({ id: out.value, replayed: out.replayed });

    /**
     * دروازه کشو — بازگشت `null` یعنی این حرکت به شیفت ربطی ندارد.
     *
     * ⚠️ شیفت از **شعبه** گرفته می‌شود، نه از کاربر عامل. پولی که از
     *    کشو خارج می‌شود لزوماً به دست صاحب همان کشو خارج نمی‌شود:
     *    مدیر برای کرایه پیک از کشوی صندوق‌دار برمی‌دارد و خودش
     *    شیفتی ندارد. نسخه اول این دروازه شیفتِ خودِ کاربر را
     *    می‌خواست و همان هزینه واقعی را رد می‌کرد.
     */
    async function resolveShift(given: string | undefined): Promise<string | null> {
      if (!(await treasury.touchesCashBox(input))) {
        // حساب بانکی شیفت نمی‌خواهد. اگر کلاینت شیفت فرستاده، رد
        // می‌شود: شیفتی که به پول کشو ربط ندارد، شمارش را گمراه می‌کند.
        if (given !== undefined) {
          throw new TreasuryError(
            "shift_not_applicable",
            "این حرکت از کشوی صندوق رد نمی‌شود، پس شیفت نمی‌گیرد.",
            422,
          );
        }
        return null;
      }

      // تصمیم «کدام کشو» یک تعریف دارد: `treasury/cash-drawer.ts`.
      // مسیر مرجوعی هم از همان می‌گذرد — نسخه دومش شیفتِ خودِ کاربر را
      // می‌خواست و بازپرداخت نقدی را عملاً ناممکن کرده بود.
      const drawer = await resolveCashDrawer(shifts, body.branchId, given);
      if (!drawer.ok) throw new TreasuryError(drawer.code, drawer.message, drawer.status);
      return drawer.shiftId;
    }
  });

  // ── چک ─────────────────────────────────────────────────────────────

  app.get("/cheques", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "cheque.manage");
    const q = z
      .object({
        direction: z.enum(["received", "issued"]).optional(),
        status: optionalText(20),
        limit: z.coerce.number().int().min(1).max(500).default(200),
      })
      .parse(req.query ?? {});

    const branchIds = await scopeOf(s.userId);
    return {
      cheques: await cheques.list({
        ...(branchIds === undefined ? {} : { branchIds }),
        ...q,
      }),
    };
  });

  /**
   * سررسیدها.
   *
   * ⚠️ `urgency` را دیتابیس حساب می‌کند، نه مرورگر. «امروز» یک تعریف
   *    دارد (`platform.business_date()`)؛ حساب‌کردنش در کلاینت یعنی
   *    چکی که روی سرور سررسیدشده است در مرورگر «فردا» دیده شود.
   */
  app.get("/cheques/due", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "cheque.manage");
    const branchIds = await scopeOf(s.userId);
    return { due: await cheques.due(branchIds), totals: await cheques.dueTotals(branchIds) };
  });

  app.get("/cheques/:id", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "cheque.manage");
    const { id } = z.object({ id: uuid }).parse(req.params);

    const found = await cheques.get(id, await scopeOf(s.userId));
    if (!found) throw new ChequeError("cheque_not_found", "چک یافت نشد", 404);

    return { cheque: found, events: await cheques.events(id) };
  });

  app.post("/cheques", { config: MONEY_LIMIT }, async (req, reply) => {
    const s = session(req);
    const body = chequeBody.parse(req.body);
    await requireForSession(db, s, "cheque.manage", {
      amount: parseMoney(body.amount),
    });
    await assertBranch(db, s.userId, body.branchId);

    const out = await runOnce<string>(db, {
      key: idempotencyKey(req),
      source: "api.cheque.create",
      payload: { actorId: s.userId, ...body },
      run: async (trx) => {
        const id = await cheques.createIn(trx, {
          ...body,
          amount: parseMoney(body.amount),
          actorId: s.userId,
        });
        return { value: id, ref: id };
      },
      replay: async (ref) => ref,
    });

    return reply
      .code(out.replayed ? 200 : 201)
      .send({ id: out.value, replayed: out.replayed });
  });

  /**
   * یک گذار روی ماشین وضعیت چک.
   *
   * کلید Idempotency از **خودِ عملیات** ساخته می‌شود اگر کلاینت
   * نفرستد: (چک، عمل) هویت این کار است. دو بار زدن «وصول شد» نباید
   * دو سند بزند — و `post_cheque_event` هم خودش گذار تکراری را رد
   * می‌کند، پس دو لایه دفاع.
   */
  app.post("/cheques/:id/events", { config: MONEY_LIMIT }, async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = eventBody.parse(req.body);
    await requireForSession(db, s, "cheque.manage");
    // دامنهٔ شعبه روی **خودِ چک**: مجوز `cheque.manage` به‌تنهایی یعنی کاربر
    // شعبهٔ دیگر با دانستن شناسه، روی این چک سند مالی بزند. ۴۰۴ همان پاسخ
    // `GET /cheques/:id` است تا وجود چک هم افشا نشود.
    if (!(await cheques.get(id, await scopeOf(s.userId)))) {
      throw new ChequeError("cheque_not_found", "چک یافت نشد", 404);
    }

    const out = await runOnce<{ ok: true }>(db, {
      key: idempotencyKey(req) ?? `cheque:${id}:${body.action}`,
      source: "api.cheque.event",
      payload: { actorId: s.userId, chequeId: id, ...body },
      run: async (trx) => {
        await cheques.postEventIn(trx, {
          chequeId: id,
          action: body.action,
          accountId: body.accountId,
          partyId: body.partyId,
          on: body.on,
          note: body.note,
          actorId: s.userId,
        });
        return { value: { ok: true as const }, ref: id };
      },
      replay: async () => ({ ok: true as const }),
    });

    return { ok: out.value.ok, replayed: out.replayed };
  });
}

function idempotencyKey(req: { headers: Record<string, unknown> }): string | undefined {
  const raw = req.headers["idempotency-key"];
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}
