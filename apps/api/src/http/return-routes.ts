import { wakeStockWorker } from "../worker/pos-wake.ts";
/**
 * مسیرهای برگشت از فروش.
 *
 * چهار دروازه پیش از هر نوشتنی، به همین ترتیب:
 *
 * ۱. **دامنه شعبه** — فاکتور باید شعبه‌ای باشد که کاربر به آن دسترسی دارد.
 * ۲. **مهلت** — داخل مهلت `return.same_day`، خارج از آن `return.late`.
 * ۳. **بازپرداخت** — هر پول برگشتی `refund.cash` می‌خواهد.
 * ۴. **کشو** — بازپرداخت نقدی بدون شیفت باز، شمارش صندوق را می‌شکند.
 *
 * دروازه چهارم در دیتابیس نیست و نمی‌تواند باشد: `post_return` یک
 * `treasury.payment` با `shift_id` برگ مرجوعی می‌سازد و اگر آن `NULL`
 * یا متعلق به شیفتِ بسته باشد، پول از کشو رفته ولی در شمارش نیامده
 * است. مغایرت کاذبی که هیچ‌کس نمی‌تواند توضیحش دهد.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { AuthError, type ResolvedSession } from "../auth/service.ts";
import { requireManualReturnChannel } from "../auth/human-session.ts";
import { can, requireForSession } from "../auth/permission.ts";
import { resolveCashDrawer } from "../treasury/cash-drawer.ts";
import type { Db } from "../db/client.ts";
import { parseMoney } from "../lib/money.ts";
import { runOnce } from "../lib/idempotency.ts";
import { assertBranch, assertWarehouseInBranch, branchesOf } from "../sales/scope.ts";
import { requireInvoiceRead } from "../sales/invoice-access.ts";
import {
  ReturnError,
  returnToJson,
  returnableToJson,
  type ReturnService,
} from "../sales/return.ts";
import type { ShiftService } from "../sales/shift.ts";
import { registerReturnApprovals } from "./return-approval-routes.ts";
import { recordApproval } from "../sales/return-approval.ts";
import { registerExchangeRoutes } from "./exchange-routes.ts";

import { previewRefundPlan, splitRefundSchema } from "../sales/refund-plan.ts";

const moneyString = z
  .string()
  .regex(/^\d+$/, "مبلغ باید رقم صحیح باشد (ریال، بدون اعشار)");

const uuid = z.string().uuid("شناسه نامعتبر");

/**
 * محدودیت نرخ روی مسیرهایی که پول را از کسب‌وکار خارج می‌کنند.
 *
 * `.claude/rules/api.md` آن را برای «Endpointهای پرداخت» خواسته و
 * بازپرداخت سنگین‌ترینشان است. سقف عمداً بالاست: یک صندوق‌دار در
 * شلوغ‌ترین ساعت هم چند مرجوعی در دقیقه نمی‌زند، ولی یک حلقه خودکار
 * صدها. محدودیتی که وسط شیفت واقعی فعال شود، از نبودش بدتر است.
 */
const MONEY_OUT_LIMIT = { rateLimit: { max: 30, timeWindow: "1 minute" } };

/**
 * شناسه‌های داده‌ای — کد علت و کد روش پرداخت.
 *
 * محدود به حروف کوچک، رقم و زیرخط. دو دلیل، هر دو واقعی:
 *
 * ۱. هر مقدار موجود در `return.reason_codes` و `treasury.payment_method`
 *    همین شکل را دارد، پس محدودیت چیزی را نمی‌شکند.
 * ۲. پیام خطای «این کد مجاز نیست» همان کد را به کاربر برمی‌گرداند.
 *    بازتاب ورودی خام در پاسخ، همان جایی است که XSS از آن شروع می‌شود
 *    — حتی اگر امروز UI نداریم و CSP هم بدون unsafe-inline است.
 *    ارزان‌ترین دفاع این است که چیزی برای بازتاب نماند.
 */
const dataCode = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_]+$/, "کد باید فقط حروف کوچک لاتین، رقم و زیرخط باشد");

const createReturnBody = z.object({
  invoiceId: uuid,
  reasonCode: dataCode,
  reasonNote: z.string().max(500).optional(),
  refundAmount: moneyString.default("0"),
  refundMethod: dataCode.optional(),
  refundReference: z.preprocess(v=>typeof v==="string" && !v.trim()?undefined:v,z.string().trim().min(1).max(200).optional()),
  refundPaymentId: uuid.optional(),
  /**
   * کدام کشو؟ — فقط وقتی **چند** کشو در شعبه باز است.
   *
   * با یک کشوی باز لازم نیست و دروازه خودش پیدایش می‌کند. با دو کشو،
   * حدس‌زدن یعنی مغایرت را از یک صندوق‌دار به دیگری منتقل کنیم، پس
   * کلاینت باید بگوید پول از کدام کشو رفت — همان قراری که مسیر خزانه
   * دارد. مقدار فرستاده‌شده اعتبارسنجی می‌شود: باید در **همین شعبه**
   * باز باشد.
   */
  shiftId: uuid.optional(),
  lines: z
    .array(
      z.object({
        invoiceLineId: uuid,
        qty: z.string().regex(/^\d+(\.\d{1,3})?$/, "تعداد نامعتبر"),
        restock: z.boolean().optional(),
        condition: z.enum(["sellable", "defective"]).optional(),
      }),
    )
    .min(1, "برگ مرجوعی بدون قلم ساخته نمی‌شود")
    .max(200),
});

export interface ReturnRouteDeps {
  db: Db;
  returns: ReturnService;
  shifts: ShiftService;
}

export function registerReturnRoutes(app: FastifyInstance, deps: ReturnRouteDeps): void {
  const { db, returns } = deps;
  registerExchangeRoutes(app, deps);
  registerReturnApprovals(app,db);

  const session = (req: { session: unknown }) => {
    const s = req.session as ResolvedSession | null;
    if (!s) throw new AuthError("no_session", "وارد نشده‌اید");
    return s;
  };

  const seesCost = async (s: ResolvedSession): Promise<boolean> =>
    (await can(db, { userId: s.userId, operation: "cost.view", viaPin: s.pinUnlocked })).verdict === "allow";

  /** آنچه از فاکتور هنوز قابل برگشت است — پیش‌نمایش صندوق. */
  app.get("/invoices/:id/returnable", async (req) => {
    const s = session(req);
    await requireInvoiceRead(db, s);
    const { id } = z.object({ id: uuid }).parse(req.params);

    const inv = await db
      .selectFrom("sales.invoice")
      .select(["branch_id", "status"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!inv) throw new ReturnError("invoice_not_found", "فاکتور یافت نشد", 404);
    await assertBranch(db, s.userId, inv.branch_id);

    const window = await returns.returnWindow(id);
    return {
      invoiceId: id,
      invoiceStatus: inv.status,
      // هر دو برمی‌گردند: صندوق‌دار «۲ روز پیش» را راحت‌تر می‌خواند،
      // ولی تصمیم «دیرهنگام» فقط از ساعت می‌آید — مهلت ۴۸ ساعته با
      // شمارش روز بیان‌شدنی نیست.
      daysSinceSale: window.daysSince,
      hoursSinceSale: window.hoursSince,
      late: window.late,
      windowHours: window.windowHours,
      receiptSources: (await sql<{ id:string; items:string }>`
        SELECT i.id,string_agg(concat_ws(' · ',p.name_internal,v.color,v.size,v.sku),'، ' ORDER BY l.line_no) AS items
        FROM sales.receipt_members(sales.exchange_receipt_root(${id}::uuid)) m
        JOIN sales.invoice i ON i.id=m.id AND i.branch_id=${inv.branch_id}::uuid
        JOIN sales.invoice_line l ON l.invoice_id=i.id AND l.qty>l.returned_qty
        JOIN catalog.variation v ON v.id=l.variation_id JOIN catalog.product p ON p.id=v.product_id
        GROUP BY i.id ORDER BY i.occurred_at,i.id`.execute(db)).rows,
      lines: returnableToJson(await returns.returnable(id)),
    };
  });

  /**
   * «حساب مرجوعی» پیش از ثبت — فقط‌خواندنی، همان دروازهٔ `returnable`.
   *
   * هر عدد از `sales.return_account_preview` (مهاجرت ۱۱۶) با همان عبارت‌های `post_return`:
   * ارزش کالا، بدهی همین فاکتور، صرف بدهی، سقف و پیشنهاد بازپرداخت، و اعتبار مشتری. مرورگر
   * هیچ مبلغی حساب نمی‌کند. بازپرداخت نامجاز خطا نیست و در `problem` برمی‌گردد؛ ثبت همان را رد می‌کند.
   */
  app.post("/invoices/:id/return-account", async (req) => {
    const s = session(req);
    await requireInvoiceRead(db, s);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({
      lines: z.array(z.object({ invoiceLineId: uuid, qty: z.string().regex(/^\d+(\.\d{1,3})?$/, "تعداد نامعتبر") })).min(1).max(200),
      refundAmount: moneyString.optional(),
      fullCancellation: z.literal(true).optional(),
    }).parse(req.body);
    const inv = await db.selectFrom("sales.invoice").select(["branch_id"]).where("id", "=", id).executeTakeFirst();
    if (!inv) throw new ReturnError("invoice_not_found", "فاکتور یافت نشد", 404);
    await assertBranch(db, s.userId, inv.branch_id);
    const lines = body.lines.map(l => ({ invoiceLineId: l.invoiceLineId, qty: l.qty }));
    const row = (await sql<{ value: string; outstanding: string; funds: string; max: string; suggested: string; refund: string;
      debt: string; credit: string; problem: string | null }>`
      SELECT returned_value::text AS value, outstanding::text, funds::text, max_refund::text AS max, suggested_refund::text AS suggested,
             refund::text, debt_applied::text AS debt, customer_credit::text AS credit, problem
        FROM sales.return_account_preview(${id}::uuid, ${JSON.stringify(lines)}::jsonb, ${body.refundAmount ?? null}::numeric, ${body.fullCancellation ?? false})`.execute(db)).rows[0]!;
    return { splitPlan: await previewRefundPlan(db,id,BigInt(row.refund),s), returnedValue: row.value, outstanding: row.outstanding, funds: row.funds, maxRefund: row.max, suggestedRefund: row.suggested,
      refundAmount: row.refund, debtApplied: row.debt, customerCredit: row.credit, problem: row.problem };
  });

  /**
   * ساخت برگ مرجوعی (پیش‌نویس).
   *
   * هنوز نه کالایی برمی‌گردد نه پولی — ولی مجوزها **همین‌جا** سنجیده
   * می‌شوند، چون همین‌جاست که تصمیم گرفته می‌شود. در `/post` دوباره
   * سنجیده می‌شوند، چون بین این دو ممکن است دسترسی پس گرفته شده باشد.
   */
  app.post("/returns/commit", { config: MONEY_OUT_LIMIT }, async req => {
    const s = session(req);
    const body = createReturnBody.extend({ splitRefund:splitRefundSchema.optional(), warehouseId: uuid.optional(), fullCancellation:z.literal(true).optional(), confirmed: z.literal(true) }).parse(req.body);
    const key = uuid.parse(req.headers["idempotency-key"]);
    const inv = await db.selectFrom("sales.invoice").select("branch_id").where("id", "=", body.invoiceId).executeTakeFirst();
    if (!inv) throw new ReturnError("invoice_not_found", "فاکتور یافت نشد", 404);
    await assertBranch(db, s.userId, inv.branch_id);
    if (body.warehouseId) await assertWarehouseInBranch(db, body.warehouseId, inv.branch_id);
    const out = await runOnce(db, { key, source: `api.return.commit.${s.userId}`, payload: body,
      run: async trx => {
        await requireManualReturnChannel(trx, body.invoiceId);
        await trx.selectFrom("sales.invoice").select("id").where("id","=",body.invoiceId).forUpdate().executeTakeFirstOrThrow();
        if (body.fullCancellation) {
          const qty = new Map(body.lines.map(l => [l.invoiceLineId,Number(l.qty)]));
          const remaining = await sql<{id:string; qty:string}>`SELECT id,(qty-returned_qty)::text AS qty FROM sales.invoice_line
            WHERE invoice_id=${body.invoiceId}::uuid AND qty>returned_qty`.execute(trx);
          const preview = await sql<{amount:string}>`SELECT suggested_refund::text AS amount FROM
            sales.return_account_preview(${body.invoiceId}::uuid,${JSON.stringify(body.lines)}::jsonb,NULL,true)`.execute(trx);
          if (remaining.rows.length !== qty.size || remaining.rows.some(l => Number(l.qty)!==qty.get(l.id)) ||
              parseMoney(preview.rows[0]!.amount)!==parseMoney(body.refundAmount))
            throw new ReturnError("cancellation_changed","مبلغ یا اقلام قابل ابطال تغییر کرده است. فاکتور را دوباره باز کنید.",409);
        }
        if (body.splitRefund && (body.refundMethod || body.refundPaymentId || body.refundReference))
          throw new ReturnError("conflicting_refund_methods","ترکیب برگشت و روش تکی هم‌زمان قابل ثبت نیستند.",422);
        const splitMethods=body.splitRefund?.legs.map(l=>l.method);
        const gateMethod = splitMethods?.length ? (await trx.selectFrom("treasury.payment_method").select("code")
          .where("code","in",splitMethods).where("kind","=","cash").executeTakeFirst())?.code ?? splitMethods[0] : body.refundMethod;
        const gate = await returnGate(deps, s, { invoiceId: body.invoiceId, branchId: inv.branch_id,
          refund: parseMoney(body.refundAmount), refundMethod: gateMethod, shiftId: body.shiftId });
        const id = await returns.createDraftIn(trx, { ...body, refundAmount: parseMoney(body.refundAmount),
          shiftId: gate.shiftId, actorId: s.userId });
        if (body.fullCancellation)
          await sql`UPDATE sales.sale_return SET shipping_amount=sales.return_shipping_remaining(${body.invoiceId}::uuid)
            WHERE id=${id}::uuid`.execute(trx);
        if (body.warehouseId) await sql`SELECT sales.set_return_warehouse(${id}::uuid,${body.warehouseId}::uuid,${s.userId}::uuid)`.execute(trx);
        await returns.postIn(trx, id, s.userId, body.splitRefund,key);
        if (body.fullCancellation) {
          await sql`SELECT platform.audit('invoice.full_cancellation','sale_return',${id}::text,
            jsonb_build_object('invoice',${body.invoiceId}::uuid),${s.userId}::uuid,${body.reasonNote ?? null})`.execute(trx);
        }
        return { value: id, ref: id };
      }, replay: async ref => ref,
    }).catch(err=>recordApproval(db,err));
    if (!out.replayed) wakeStockWorker(db, req.log);
    return { ...returnToJson((await returns.byId(out.value))!, await seesCost(s)), replayed: out.replayed };
  });
  app.get("/returns/status/:key", async req => {
    const s = session(req);
    await requireInvoiceRead(db, s);
    const { key } = z.object({ key: uuid }).parse(req.params);
    const inbox = await db.selectFrom("platform.inbox_message").select(["result_ref", "payload"])
      .where("source", "=", `api.return.commit.${s.userId}`).where("event_id", "=", key).executeTakeFirst();
    if (inbox && (inbox.payload as { abandoned?: boolean })?.abandoned) return { status: "abandoned" };
    if (!inbox?.result_ref) {
      const record=(await sql<{status:string}>`SELECT a.status FROM sales.return_approval r JOIN identity.approval_request a USING(id)
        WHERE r.actor_id=${s.userId}::uuid AND r.intent=${key}`.execute(db)).rows[0];
      return {status:record ? "approval_"+record.status : "not_found"};
    }
    const r = await returns.byId(inbox.result_ref);
    if (!r) return { status: "not_found" };
    await assertBranch(db, s.userId, r.branchId);
    return { ...returnToJson(r, await seesCost(s)), status: "posted" };
  });
  app.post("/returns/status/:key/abandon", async req => {
    const s = session(req);
    await requireInvoiceRead(db, s);
    const { key } = z.object({ key: uuid }).parse(req.params);
    z.object({ noExternalPayment: z.literal(true) }).parse(req.body);
    await db.transaction().execute(async trx => {
      await trx.insertInto("platform.inbox_message").values({ source: `api.return.commit.${s.userId}`, event_id: key,
        payload: JSON.stringify({ abandoned: true }), result_ref: null })
        .onConflict(oc => oc.columns(["source", "event_id"]).doNothing()).execute();
      await sql`SELECT platform.audit('return.abandon','return_intent',${key},'{}'::jsonb,${s.userId}::uuid)`.execute(trx);
    });
    return { checked: true };
  });

  app.post("/returns", { config: MONEY_OUT_LIMIT }, async (req, reply) => {
    const s = session(req);
    const body = createReturnBody.parse(req.body);
    const refund = parseMoney(body.refundAmount);
    await requireManualReturnChannel(db, body.invoiceId);

    const inv = await db
      .selectFrom("sales.invoice")
      .select(["branch_id"])
      .where("id", "=", body.invoiceId)
      .executeTakeFirst();
    if (!inv) throw new ReturnError("invoice_not_found", "فاکتور یافت نشد", 404);
    await assertBranch(db, s.userId, inv.branch_id);

    const gate = await returnGate(deps, s, {
      invoiceId: body.invoiceId,
      branchId: inv.branch_id,
      refund,
      ...(body.refundMethod === undefined ? {} : { refundMethod: body.refundMethod }),
      ...(body.shiftId === undefined ? {} : { shiftId: body.shiftId }),
    });

    const r = await returns.createDraft({
      invoiceId: body.invoiceId,
      reasonCode: body.reasonCode,
      refundAmount: refund,
      lines: body.lines,
      actorId: s.userId,
      ...(body.refundReference === undefined ? {} : { refundReference: body.refundReference }),
      ...(body.refundPaymentId === undefined ? {} : { refundPaymentId: body.refundPaymentId }),
      ...(body.reasonNote === undefined ? {} : { reasonNote: body.reasonNote }),
      ...(body.refundMethod === undefined ? {} : { refundMethod: body.refundMethod }),
      ...(gate.shiftId === undefined ? {} : { shiftId: gate.shiftId }),
    });
    return reply.code(201).send(returnToJson(r, await seesCost(s)));
  });

  /**
   * «مرجوعی‌های امروز» (طرح ۱۰، تصمیم مالک ۲۰۲۶/۱۱/۰۹) — فقط برگ‌های **ثبت‌شده** با تاریخ کاری امروز
   * سرور، در دامنهٔ شعبهٔ کاربر. فقط‌خواندنی است و هیچ مبلغی حساب نمی‌کند: بازپرداخت و ارزش همان ستون‌هایی‌اند
   * که `post_return` نوشته. مجوزش همان مجوز صفحهٔ مرجوعی است (همان‌روز یا دیرهنگام)، نه فروش.
   */
  app.get("/returns/today", async (req) => {
    const s = session(req);
    const sameDay = await can(db, { userId: s.userId, operation: "return.same_day", viaPin: s.pinUnlocked });
    if (sameDay.verdict !== "allow") await requireForSession(db, s, "return.late");
    const scope = await branchesOf(db, s.userId);
    const day = (await sql<{ d: string }>`SELECT platform.business_date()::text AS d`.execute(db)).rows[0]!.d;
    if (scope !== "all" && scope.length === 0) return { businessDate: day, returns: [] };
    const rows = await sql<{
      id: string; number: string | null; kind: string; occurredAt: Date; createdByName: string | null; invoiceNumber: string | null;
      firstItem: string | null; lineCount: number; totalQty: string; sellable: number; defective: number; notRestocked: number;
      netAmount: string; refundAmount: string; refundMethod: string | null; drawerName: string | null;
    }>`
      SELECT r.id, r.number, CASE WHEN pending.id IS NULL THEN r.kind WHEN pending.closed_at IS NULL THEN 'pending'
               WHEN EXISTS (SELECT FROM sales.exchange e WHERE e.return_id=r.id) THEN 'exchange' ELSE 'return' END kind,
             pending.id AS "pendingCase", r.occurred_at AS "occurredAt", u.full_name AS "createdByName",
             sales.invoice_display_number(r.invoice_id) AS "invoiceNumber",
             (SELECT concat_ws(' · ', p.name_internal, v.size) || ' × ' || trim(trailing '.' FROM trim(trailing '0' FROM l.qty::text))
                FROM sales.sale_return_line l
                JOIN sales.invoice_line il ON il.id = l.invoice_line_id
                JOIN catalog.variation v ON v.id = il.variation_id
                JOIN catalog.product p ON p.id = v.product_id
               WHERE l.return_id = r.id ORDER BY l.id LIMIT 1) AS "firstItem",
             (SELECT count(*)::int FROM sales.sale_return_line l WHERE l.return_id = r.id) AS "lineCount",
             (SELECT coalesce(sum(l.qty), 0)::text FROM sales.sale_return_line l WHERE l.return_id = r.id) AS "totalQty",
             (SELECT count(*)::int FROM sales.sale_return_line l WHERE l.return_id = r.id AND l.restock AND l.condition = 'sellable') AS sellable,
             (SELECT count(*)::int FROM sales.sale_return_line l WHERE l.return_id = r.id AND l.restock AND l.condition = 'defective') AS defective,
             (SELECT count(*)::int FROM sales.sale_return_line l WHERE l.return_id = r.id AND NOT l.restock) AS "notRestocked",
             r.net_amount::text AS "netAmount", coalesce(payout.amount,r.refund_amount)::text AS "refundAmount",
             coalesce((SELECT string_agg(m.name || ' (' || p.amount::text || ' ریال)', ' + ' ORDER BY p.method_code,p.id)
               FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
               WHERE p.return_id=r.id AND p.direction='out' AND p.status IN ('succeeded','settled','reconciled') HAVING count(*)>1),
               pm.name,(SELECT m.name FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
                        WHERE p.return_id=r.id AND p.direction='out' LIMIT 1)) AS "refundMethod", su.full_name AS "drawerName"
        FROM sales.sale_return r
        LEFT JOIN identity.app_user u ON u.id = r.created_by
        LEFT JOIN treasury.payment_method pm ON pm.code = r.refund_method
        LEFT JOIN sales.open_exchange pending ON pending.return_id=r.id
        LEFT JOIN treasury.payment payout ON payout.id=pending.refund_id AND payout.status IN ('succeeded','settled','reconciled')
        LEFT JOIN sales.cash_shift cs ON cs.id = coalesce(payout.shift_id,r.shift_id)
        LEFT JOIN identity.app_user su ON su.id = cs.user_id
       WHERE r.status = 'posted'
         AND platform.business_date(r.occurred_at) = platform.business_date()
         AND ${scope === "all" ? sql`true` : sql`r.branch_id = ANY(${scope}::uuid[])`}
       ORDER BY r.occurred_at DESC, r.id DESC
       LIMIT 200`.execute(db);
    return { businessDate: day, returns: rows.rows.map((r) => ({ ...r, occurredAt: new Date(r.occurredAt).toISOString() })) };
  });

  app.get("/returns/:id", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const r = await returns.byId(id);
    if (!r) throw new ReturnError("return_not_found", "برگ مرجوعی یافت نشد", 404);
    await assertBranch(db, s.userId, r.branchId);
    return returnToJson(r, await seesCost(s));
  });

  /**
   * مقصد کالای سالمِ برگشتی — قفسه یا آوتلت.
   *
   * ⚠️ کالای **معیوب** اینجا نمی‌آید: `post_return` خودش هر سطری را
   * که `condition = 'defective'` باشد به انبار معیوب می‌فرستد، فارغ
   * از این انتخاب. مقصد اینجا فقط برای کالای قابل فروش است.
   *
   * تصمیم «به قفسه یا به آوتلت» انسانی است، نه نتیجه یک محاسبه —
   * مثل بستن سفارش خرید. سیستمی که خودش تصمیم بگیرد، کالای نو را
   * حراج می‌کند یا کالای فصل‌گذشته را به قفسه برمی‌گرداند.
   *
   * `Idempotency-Key` نمی‌خواهد: تعیین مقصد مطلق است نه افزایشی، و
   * ارسال دوباره همان نتیجه را می‌دهد. به همین دلیل `PUT` است.
   */
  app.put("/returns/:id/warehouse", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ warehouseId: uuid }).parse(req.body);

    const r = await returns.byId(id);
    if (!r) throw new ReturnError("return_not_found", "برگ مرجوعی یافت نشد", 404);

    // سه سنجش، نه یکی — همان الگوی `transfer-routes.ts`:
    // شعبه برگه، مجوز عملیات، و انبار مقصد.
    //
    // ⚠️ مجوزش همان `return.same_day` / `return.late` است که ساخت
    // پیش‌نویس می‌خواهد، نه یک عملیات تازه: تعیین مقصد بخشی از همان
    // برگه است و هیچ پولی جابه‌جا نمی‌کند. یک مجوز تازه یعنی یک ردیف
    // بیشتر در `permission_rule` که هیچ تصمیم متمایزی را نمایندگی
    // نمی‌کند — و مالک باید بفهمد تفاوتش با آن یکی چیست.
    await assertBranch(db, s.userId, r.branchId);
    const w = await returns.returnWindow(r.invoiceId);
    await requireForSession(db, s, w.late ? "return.late" : "return.same_day");
    await assertWarehouseInBranch(db, body.warehouseId, r.branchId);

    await returns.setWarehouse({
      id,
      warehouseId: body.warehouseId,
      actorId: s.userId,
    });
    const after = await returns.byId(id);
    return returnToJson(after!, await seesCost(s));
  });

  /**
   * ثبت مرجوعی — تنها جایی که کالا برمی‌گردد و پول خارج می‌شود.
   *
   * Idempotent با `Idempotency-Key`: کلیک دوم یا Retry شبکه نباید کالا
   * را دو بار به انبار برگرداند و دو بار پول بدهد. خودِ `post_return`
   * هم برگ ثبت‌شده را دوباره ثبت نمی‌کند، ولی آن لایه دوم است نه اول.
   */
  app.post("/returns/:id/post", { config: MONEY_OUT_LIMIT }, async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);

    const r = await returns.byId(id);
    if (!r) throw new ReturnError("return_not_found", "برگ مرجوعی یافت نشد", 404);
    await assertBranch(db, s.userId, r.branchId);

    if (r.status === "cancelled") {
      throw new ReturnError("return_cancelled", "برگ مرجوعی باطل‌شده ثبت نمی‌شود");
    }

    if (r.status !== "posted") {
      // مجوز دوباره سنجیده می‌شود: میان ساخت پیش‌نویس و ثبت آن،
      // ممکن است نقش کاربر عوض شده یا شیفتش بسته شده باشد.
      await returnGate(deps, s, {
        invoiceId: r.invoiceId,
        branchId: r.branchId,
        refund: r.refundAmount,
        ...(r.refundMethod === null ? {} : { refundMethod: r.refundMethod }),
        ...(r.shiftId === null ? {} : { shiftId: r.shiftId }),
        atPost: true,
      });
    }

    const out = await runOnce<{ number: string }>(db, {
      key: idempotencyKey(req),
      source: "api.return.post",
      payload: { returnId: id },
      run: async (trx) => {
        if (r.status !== "posted") await requireManualReturnChannel(trx, r.invoiceId);
        const number = await returns.postIn(trx, id, s.userId,undefined,"draft:"+id);
        return { value: { number }, ref: id };
      },
      replay: async (ref) => {
        const done = await returns.byId(ref);
        return { number: done?.number ?? "" };
      },
    }).catch(err=>recordApproval(db,err));

    if (!out.replayed) wakeStockWorker(db, req.log);
    const posted = await returns.byId(id);
    return {
      ...returnToJson(posted as NonNullable<typeof posted>, await seesCost(s)),
      replayed: out.replayed,
    };
  });

  /** رها کردن پیش‌نویس. مثل ابطال سبد، اثر مالی ندارد. */
  app.post("/returns/:id/cancel", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const r = await returns.byId(id);
    if (!r) throw new ReturnError("return_not_found", "برگ مرجوعی یافت نشد", 404);
    await assertBranch(db, s.userId, r.branchId);
    await requireForSession(db, s, "sale.create");
    return returnToJson(await returns.cancelDraft(id, s.userId), await seesCost(s));
  });

  // ── دروازه مشترک ساخت و ثبت ─────────────────────────────────────

  /**
   * مهلت، مجوز بازپرداخت و شیفت — یک جا، تا ساخت و ثبت نتوانند از هم
   * جدا بیفتند.
   *
   * برمی‌گرداند: شیفتی که برگ مرجوعی باید به آن بچسبد (اگر لازم است).
   */
  async function returnGate(
    d: ReturnRouteDeps,
    s: { userId: string; pinUnlocked: boolean },
    input: {
      invoiceId: string;
      branchId: string;
      refund: bigint;
      refundMethod?: string | undefined;
      /**
       * کشوی انتخاب‌شده — از بدنه درخواست (ساخت پیش‌نویس) یا از خودِ
       * برگ (لحظه ثبت). `undefined` یعنی «خودت پیدا کن»، که فقط با یک
       * کشوی باز ممکن است.
       */
      shiftId?: string | undefined;
      /** لحظه ثبت: کشوی برگ باید همان باشد، وگرنه ۴۰۹ روشن‌تر است. */
      atPost?: boolean;
    },
  ): Promise<{ shiftId: string | undefined }> {
    // ۱. مهلت. `return.same_day` را صندوق‌دار دارد؛ `return.late` را نه
    //    — یعنی مرجوعی دیرهنگام تصمیم سرپرست است. این داده است نه کد.
    const window = await d.returns.returnWindow(input.invoiceId);
    await requireForSession(
      db,
      s,
      window.late ? "return.late" : "return.same_day",
      { amount: input.refund },
    );

    if (input.refund === 0n) return { shiftId: undefined };

    // ۲. هر بازپرداختی — نقدی، کارتی یا کارت‌به‌کارت — `refund.cash`
    //    می‌خواهد. تنها مجوز بازپرداخت در `permission_rule` همین است و
    //    صندوق‌دار آن را ندارد. پول برگشتی، هر شکلی که داشته باشد،
    //    پولی است که از کسب‌وکار خارج می‌شود.
    await requireForSession(db, s, "refund.cash", { amount: input.refund });

    const method = input.refundMethod ?? "cash";
    const { kind } = await d.returns.assertRefundMethod(method);
    if (kind !== "cash") return { shiftId: undefined };

    // ۳. بازپرداخت نقدی باید در یک شیفت **باز** بنشیند — و کشو از
    //    **شعبه** پیدا می‌شود، نه از کاربر عامل. همان تعریفی که مسیر
    //    خزانه از آن می‌گذرد: `treasury/cash-drawer.ts`.
    //
    //    ⚠️ نسخه قبلی `shifts.current(s.userId, branchId)` می‌خواست —
    //    شیفت **خودِ کاربر**. و چون `refund.cash` را صندوق‌دار ندارد،
    //    نتیجه‌اش این بود که در یک روز عادی با یک کشو هیچ‌کس نمی‌توانست
    //    بازپرداخت نقدی بزند: صاحب کشو ۴۰۳ و مجوزدارِ بی‌کشو ۴۲۲.
    const drawer = await resolveCashDrawer(d.shifts, input.branchId, input.shiftId);
    if (!drawer.ok) {
      // پیش‌نویسی که برای شیفت دیروز ساخته شده، امروز ثبت نمی‌شود:
      // شیفت دیروز بسته و شمارشش انجام شده است. آنجا «کشوی اشتباه»
      // پیام درستی نیست — «شیفتت عوض شده» است.
      if (input.atPost === true && drawer.code === "wrong_shift") {
        throw new ReturnError(
          "shift_changed",
          "شیفت این برگ مرجوعی دیگر باز نیست. برگ تازه بزنید.",
          409,
        );
      }
      throw new ReturnError(
        drawer.code,
        drawer.code === "no_open_shift"
          ? "بازپرداخت نقدی بدون شیفت باز ممکن نیست — پول از کشو خارج می‌شود و در شمارش نمی‌آید."
          : drawer.message,
        drawer.status,
      );
    }
    return { shiftId: drawer.shiftId };
  }
}

function idempotencyKey(req: { headers: Record<string, unknown> }): string | undefined {
  const raw = req.headers["idempotency-key"];
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}
