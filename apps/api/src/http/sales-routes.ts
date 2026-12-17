import { readExchangeReceipt } from "../sales/exchange-receipt.ts";
import { wakeStockWorker } from "../worker/pos-wake.ts";
import { sql } from "kysely";
import { latinDigits } from "../sales/invoice-page.ts";
/**
 * مسیرهای فروش و صندوق.
 *
 * سه قاعده‌ای که هر Handler اینجا رعایت می‌کند:
 *
 * ۱. مجوز از `requireForSession` — تا `viaPin` از نشست بیاید، نه از
 *    فراخوان. همان چیزی که یک بار فراموش شد و کنترل PIN را مرده کرد.
 * ۲. مجوز **پیش از** هر نوشتنی گرفته می‌شود، نه بعدش.
 * ۳. پول در ورودی و خروجی رشته است. `parseMoney` عدد را صریح رد می‌کند.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AuthError, type ResolvedSession } from "../auth/service.ts";
import { can, requireForSession, requireSellerForSession, saleOperationFor } from "../auth/permission.ts";
import type { Db } from "../db/client.ts";
import { parseMoney, serializeMoney } from "../lib/money.ts";
import { runOnce, setActor } from "../lib/idempotency.ts";
import { CONTROL_CHARS_MESSAGE, hasControlChars } from "../lib/text.ts";
import { InvoiceError, invoiceToJson, PAYMENT_INBOX_SOURCE, paymentIntentToJson, settlementToJson,
  type InvoiceService } from "../sales/invoice.ts";
import { ShiftError, shiftToJson, type ShiftService } from "../sales/shift.ts";
import { draftRefundMode } from "../sales/draft-refund-access.ts";
import { resolveManagerReview } from "../sales/invoice-review.ts";
import { assertBranch, assertWarehouseInBranch } from "../sales/scope.ts";
import { assertMarkdownAllowed as markdownGate } from "../sales/markdown-gate.ts";
import { requireInvoiceRead, requireInvoiceReadOf } from "../sales/invoice-access.ts";
import { resolveCashDrawer } from "../treasury/cash-drawer.ts";

/** پول در JSON رشته است — رقم صحیح، بدون اعشار و بدون جداکننده. */
const moneyString = z
  .string()
  .regex(/^\d+$/, "مبلغ باید رقم صحیح باشد (ریال، بدون اعشار)");

const uuid = z.string().uuid("شناسه نامعتبر");

const openShiftBody = z.object({
  branchId: uuid,
  openingCash: moneyString.default("0"),
  /** دلیل اختلاف با شمارش پایان شیفت قبل — مهاجرت ۱۲۰. */
  openingNote: z.string().trim().min(3, "دلیل اختلاف را کامل‌تر بنویسید").max(300).optional(),
});

const closeShiftBody = z.object({
  countedCash: moneyString,
  note: z.string().max(500).optional(),
});

const createInvoiceBody = z.object({
  sellerId: uuid.optional(),
  branchId: uuid,
  warehouseId: uuid,
  customerId: uuid.optional(),
  /** نبودن = حضوری؛ مگر کاربر فقط فروش اینستاگرام داشته باشد (سرور تعیین می‌کند). */
  channel: z.enum(["pos", "web", "phone", "instagram"]).optional(),
});

const addLineBody = z
  .object({
    variationId: uuid.optional(),
    barcode: z.string().min(1).max(64).optional(),
    qty: z.string().regex(/^\d+(\.\d{1,3})?$/, "تعداد نامعتبر"),
    discountAmount: moneyString.optional(),
    discountReason: z.string().max(200).optional(),
    /**
     * قیمت دستی — مثل دشت. اگر نیاید، قیمت از `catalog.price` خوانده
     * می‌شود؛ یعنی رفتار پیش‌فرض دست‌نخورده می‌ماند و کلاینتی که این
     * میدان را نمی‌فرستد هیچ قدرت تازه‌ای نمی‌گیرد.
     */
    unitPrice: moneyString.optional(),
    priceOverrideReason: z.string().max(200).optional(),
  })
  .refine((v) => v.variationId ?? v.barcode, {
    message: "کالا باید با شناسه یا بارکد مشخص شود",
  });

/**
 * Shape only: the shared database guard enforces the current sales quantity
 * policy in the write transaction (including stale clients and direct writers).
 */
const setLineQtyBody = z.object({
  qty: z.string().regex(/^\d+(\.\d{1,3})?$/, "تعداد نامعتبر؛ حداکثر سه رقم اعشار"),
});

/**
 * اسکن صندوق — بارکد و تعداد، هیچ قیمتی.
 *
 * `qty` پیش‌فرض «۱» است چون یک کشیدن اسکنر یعنی یک عدد.
 */
const scanBody = z
  .object({
    variationId: uuid.optional(),
    barcode: z.string().min(1).max(64).optional(),
    qty: z.string().regex(/^\d+(\.\d{1,3})?$/, "تعداد نامعتبر؛ حداکثر سه رقم اعشار").default("1"),
  })
  .refine((v) => v.variationId ?? v.barcode, {
    message: "کالا باید با شناسه یا بارکد مشخص شود",
  });

/**
 * قیمت دستی روی سطری که همین حالا در سبد است.
 *
 * `unitPrice` اجباری است — این مسیر فقط یک کار می‌کند. «برگرداندن به
 * قیمت فهرست» هم همین مسیر است: کافی است قیمت فهرست فرستاده شود و
 * تابع دیتابیس خودش Snapshot را پاک می‌کند.
 */
const setLinePriceBody = z.object({
  unitPrice: moneyString,
  priceOverrideReason: z.string().max(200).optional(),
});

/** تخفیف روی سطری که همین حالا در سبد است. */
const setLineDiscountBody = z.object({
  discountAmount: moneyString,
  discountReason: z.string().max(200).optional(),
});

const paymentBody = z.object({
  methodCode: z.string().min(1).max(32),
  amount: moneyString,
  refNo: z.string().max(64).optional(),
  accountId: uuid.optional(),
  /** کشوی نقد فروش اینستاگرام (۱۰۶) — فقط وقتی دو کشو باز است لازم می‌شود. */
  shiftId: uuid.optional(),
});

export interface SalesRouteDeps {
  db: Db;
  invoices: InvoiceService;
  shifts: ShiftService;
}

export function registerSalesRoutes(app: FastifyInstance, deps: SalesRouteDeps): void {
  const { db, invoices, shifts } = deps;

  const session = (req: { session: unknown }) => {
    const s = req.session as ResolvedSession | null;
    if (!s) throw new AuthError("no_session", "وارد نشده‌اید");
    return s;
  };

  /** مجوز فروش از کانال خودِ فاکتور (مهاجرت ۱۰۵): `instagram` → `instagram.pos.sell`، بقیه → `sale.create`. */
  const requireSaleFor = async (s: { userId: string; pinUnlocked: boolean }, invoiceId: string) => {
    const inv = await invoices.byId(invoiceId);
    return requireForSession(db, s, saleOperationFor(inv?.channel ?? "pos"));
  };

  // صندوق‌دار فقط سیاست لازم برای فروش را می‌خواند؛ تنظیمات مدیریتی افشا نمی‌شود.
  app.get("/pos/policy", async (req) => {
    const s = session(req);
    const { branchId } = z.object({ branchId: uuid }).parse(req.query);
    await assertBranch(db, s.userId, branchId);
    await requireSellerForSession(db, s);
    // نبودِ ردیف `sales.credit_enabled` (نصبِ پیش از ۰۹۶) یعنی روشن، همان رفتار قبلی.
    // این فقط نمایش است؛ دروازهٔ واقعی نسیه در `sales.finalize_invoice` است.
    const result = await sql<{ require_customer: boolean; credit_enabled: boolean; fractional_qty: boolean }>`
      SELECT platform.setting_bool('pos.require_customer', false) AS require_customer,
             platform.setting_bool('sales.credit_enabled', true) AS credit_enabled,
             platform.setting_bool('sales.allow_fractional_qty', false) AS fractional_qty
    `.execute(db);
    return { requireCustomer: result.rows[0]!.require_customer, creditEnabled: result.rows[0]!.credit_enabled,
      allowFractionalQty: result.rows[0]!.fractional_qty };
  });

  /**
   * دروازه «کاهش قیمت» — تعریفش در `sales/markdown-gate.ts` است.
   *
   * منتقل شد چون سفارش سایت هم قیمت می‌فرستد و باید از **همان** دروازه
   * بگذرد. دو نسخه از یک قاعده مالی یعنی یکی‌شان عقب می‌ماند، و همان
   * است که دور زده می‌شود.
   */
  // ── شیفت صندوق ──────────────────────────────────────────────────

  app.get("/shifts/open", async (req) => {
    const s = session(req);
    const { branchId } = z.object({ branchId: uuid }).parse(req.query);
    await assertBranch(db, s.userId, branchId);
    const sameDay = await can(db, { userId: s.userId, operation: "return.same_day", viaPin: s.pinUnlocked });
    const instagram = await can(db, { userId: s.userId, operation: "instagram.pos.sell", viaPin: s.pinUnlocked });
    if (sameDay.verdict !== "allow" && instagram.verdict !== "allow") await requireForSession(db, s, "return.late");
    const open = await shifts.openInBranch(branchId);
    const users = open.length === 0 ? [] : await db.selectFrom("identity.app_user")
      .select(["id", "full_name"]).where("id", "in", open.map((x) => x.userId)).execute();
    return open.map((x) => ({ id: x.id, openedAt: x.openedAt.toISOString(),
      userName: users.find((u) => u.id === x.userId)?.full_name ?? "—" }));
  });

  app.get("/shifts/current", async (req, reply) => {
    const s = session(req);
    const branchId = z.object({ branchId: uuid }).parse(req.query).branchId;
    await assertBranch(db, s.userId, branchId);
    const shift = await shifts.current(s.userId, branchId);
    return reply.header("Cache-Control", "no-store").send(shift ? shiftToJson(shift) : null);
  });

  app.get("/shifts/:id/sale-status", async (req, reply) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { branchId } = z.object({ branchId: uuid }).parse(req.query);
    await assertBranch(db, s.userId, branchId);
    await requireForSession(db, s, "sale.create");
    const row = await db.selectFrom("sales.cash_shift")
      .select(sql<boolean>`(status = 'closed' OR sale_ended_at IS NOT NULL OR sale_cutoff_at <= clock_timestamp()) IS TRUE`.as("salesEnded"))
      .where("id", "=", id).where("user_id", "=", s.userId).where("branch_id", "=", branchId).executeTakeFirst();
    if (!row) throw new ShiftError("shift_not_found", "این شیفت در صندوق و شعبهٔ شما پیدا نشد.", 404);
    return reply.header("Cache-Control", "no-store").send(row);
  });

  app.post("/shifts", async (req, reply) => {
    const s = session(req);
    const body = openShiftBody.parse(req.body);
    await assertBranch(db, s.userId, body.branchId);
    await requireForSession(db, s, "sale.create");

    const shift = await shifts.open({
      userId: s.userId,
      branchId: body.branchId,
      openingCash: parseMoney(body.openingCash),
      ...(body.openingNote === undefined ? {} : { openingNote: body.openingNote }),
    });
    return reply.code(201).send(shiftToJson(shift));
  });

  /**
   * بستن شیفت — سند تجمیعی فروش، COGS و مغایرت اینجا زده می‌شوند.
   *
   * مجوز جدا از فروش است: `shift.close`. صندوق‌داری که می‌تواند بفروشد،
   * لزوماً نباید بتواند کشو را ببندد.
   */
  app.post("/shifts/:id/close", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = closeShiftBody.parse(req.body);

    const shift = await shifts.byId(id);
    if (!shift) throw new ShiftError("shift_not_found", "شیفت یافت نشد", 404);
    await assertBranch(db, s.userId, shift.branchId);

    // مجوز `shift.close` جدا از `sale.create` است — و طبق داده فعلی
    // permission_rule، صندوق‌دار آن را ندارد. یعنی بستن کشو تصمیم
    // سرپرست است، حتی برای شیفت خودِ صندوق‌دار. این یک تصمیم داده‌ای
    // است نه کدی؛ اگر عوض شود، یک UPDATE کافی است.
    await requireForSession(db, s, "shift.close");

    // Idempotent: بستن شیفت سند فروش، COGS و مغایرت می‌زند. تکرار
    // درخواست تا امروز ۴۰۹ «شیفت قبلاً بسته شده» می‌گرفت — ایمن، ولی
    // برای صندوق‌داری که پاسخ اولش در شبکه گم شده، شبیه خطاست.
    const out = await runOnce<string>(db, {
      key: idempotencyKey(req),
      source: "api.shift.close",
      payload: {
        actorId: s.userId,
        shiftId: id,
        countedCash: body.countedCash,
        note: body.note ?? null,
      },
      run: async (trx) => {
        await shifts.closeIn(trx, {
          shiftId: id,
          countedCash: parseMoney(body.countedCash),
          actorId: s.userId,
          ...(body.note === undefined ? {} : { note: body.note }),
        });
        return { value: id, ref: id };
      },
      replay: async (ref) => ref,
    });

    const closed = await shifts.byId(out.value);
    if (!closed) throw new ShiftError("shift_not_found", "شیفت یافت نشد", 404);
    // دامنه در مسیر Replay هم دوباره سنجیده می‌شود.
    await assertBranch(db, s.userId, closed.branchId);
    return { ...shiftToJson(closed), replayed: out.replayed };
  });

  // ── سبد و فاکتور ────────────────────────────────────────────────

  const eligibleSeller = (branchId: string) => sql`u.is_active AND EXISTS (
    SELECT 1 FROM identity.user_role r WHERE r.user_id=u.id AND (r.branch_id IS NULL OR r.branch_id=${branchId}::uuid))`;

  app.get("/pos/sellers", async req => {
    const s = session(req);
    const { branchId, channel } = z.object({branchId: uuid, channel: z.enum(["pos", "instagram"]).default("pos")}).parse(req.query);
    await requireForSession(db, s, saleOperationFor(channel));
    await assertBranch(db, s.userId, branchId);
    const rows = await sql<{id:string; name:string}>`SELECT u.id,u.full_name AS name FROM identity.app_user u
      WHERE ${eligibleSeller(branchId)} ORDER BY u.full_name,u.id`.execute(db);
    return { sellers: rows.rows, sessionId: s.sessionId };
  });

  app.patch("/invoices/:id/seller", async req => {
    const s = session(req);
    const { id } = z.object({id:uuid}).parse(req.params);
    const { sellerId } = z.object({sellerId:uuid}).parse(req.body);
    await db.transaction().execute(async trx => {
      const inv = await trx.selectFrom("sales.invoice").selectAll().where("id","=",id).forUpdate().executeTakeFirst();
      if (!inv || inv.created_by !== s.userId || !["instagram", "pos"].includes(inv.channel) || inv.status !== "draft")
        throw new InvoiceError("draft_context","فقط ثبت‌کنندهٔ سبد باز قابل انتخاب است.");
      await assertBranch(trx,s.userId,inv.branch_id);
      await requireForSession(trx, s, saleOperationFor(inv.channel));
      if (inv.channel === "pos") {
        const shift = inv.shift_id && await trx.selectFrom("sales.cash_shift").select(["status","user_id"]).where("id","=",inv.shift_id).forShare().executeTakeFirst();
        if (!shift || shift.status !== "open" || shift.user_id !== s.userId) throw new InvoiceError("shift_not_open","شیفت فعال نیست.");
      } else {
        const legacy = await sql`SELECT 1 FROM sales.instagram_order WHERE invoice_id = ${id}::uuid`.execute(trx);
        if (inv.shift_id || legacy.rows.length) throw new InvoiceError("draft_context","این سفارش در صندوق ایجاد نشده است.");
      }
      const valid = await sql`SELECT u.id FROM identity.app_user u WHERE u.id=${sellerId}::uuid AND ${eligibleSeller(inv.branch_id)} FOR SHARE`.execute(trx);
      if (!valid.rows.length) throw new InvoiceError("seller_unavailable","پرسنل انتخاب‌شده در این شعبه فعال نیست.");
      await setActor(trx,s.userId);
      await trx.updateTable("sales.invoice").set({seller_id:sellerId}).where("id","=",id).execute();
      await sql`SELECT platform.audit('invoice.seller','invoice',${id},jsonb_build_object('previous',${inv.seller_id ?? inv.created_by}::uuid,'seller',${sellerId}::uuid),${s.userId}::uuid)`.execute(trx);
    });
    return invoiceToJson((await invoices.byId(id))!);
  });

  app.post("/invoices", async (req, reply) => {
    const s = session(req);
    const body = createInvoiceBody.parse(req.body);
    // دامنه پیش از مجوز: بی‌معناست که بپرسیم «می‌تواند بفروشد؟» وقتی
    // اصلاً به آن شعبه دسترسی ندارد.
    await assertBranch(db, s.userId, body.branchId);
    await assertWarehouseInBranch(db, body.warehouseId, body.branchId);

    // کانال را سرور تعیین می‌کند (مهاجرت ۱۰۵): کاربری که فقط فروش اینستاگرام دارد همیشه
    // `instagram` می‌گیرد، هرچه فرستاده باشد؛ و `instagram` فقط با `instagram.pos.sell`.
    // کانال در لحظهٔ درج ثابت می‌شود و تغییر بعدی نقش رویش اثر ندارد (نگهبان ۱۰۲).
    const allowed = async (operation: string) =>
      (await can(db, { userId: s.userId, operation, viaPin: s.pinUnlocked })).verdict === "allow";
    const [instore, instagram] = await Promise.all([allowed("sale.create"), allowed("instagram.pos.sell")]);
    const channel = !instore && instagram ? "instagram" : (body.channel ?? "pos");
    await requireForSession(db, s, saleOperationFor(channel));

    // فاکتور صندوق به شیفت باز کاربر می‌چسبد. بدون شیفت، درآمدش به
    // هیچ دوره ثبتی وصل نمی‌شود — همان الگوی C1. فروش اینستاگرام کشو ندارد و
    // به دورهٔ روزانهٔ کانال خودش می‌رود.
    let shiftId: string | undefined;
    if (channel === "pos") {
      const shift = await shifts.current(s.userId, body.branchId);
      if (!shift) {
        throw new ShiftError(
          "no_open_shift",
          "برای فروش صندوق باید شیفت باز داشته باشید.",
          422,
        );
      }
      shiftId = shift.id;
    }

    // Idempotent: دابل‌کلیک روی «فروش تازه» یا Retry شبکه تبلت نباید
    // یک پیش‌نویس دوم جا بگذارد.
    //
    // `shiftId` عمداً در Payload نیست: ورودی کلاینت نیست، از وضعیت
    // سرور می‌آید. اگر بود، Retry همان درخواست پس از عوض‌شدن شیفت
    // به‌جای Replay، Conflict می‌گرفت.
    const out = await runOnce<string>(db, {
      key: idempotencyKey(req),
      source: "api.invoice.create",
      payload: {
        actorId: s.userId,
        branchId: body.branchId,
        warehouseId: body.warehouseId,
        channel,
        customerId: body.customerId ?? null,
        ...(body.sellerId && { sellerId: body.sellerId }),
      },
      run: async (trx) => {
        // زمینهٔ «حالت صندوق» فقط برای همین درج؛ دیتابیس مجوز و شعبهٔ سازنده را خودش می‌سنجد.
        if (channel === "instagram") await sql`SELECT set_config('lmc.instagram_order', 'pos', true)`.execute(trx);
        const id = await invoices.createDraftIn(trx, {
          branchId: body.branchId,
          warehouseId: body.warehouseId,
          channel,
          actorId: s.userId,
          ...(shiftId === undefined ? {} : { shiftId }),
          ...(body.customerId === undefined ? {} : { customerId: body.customerId }),
        });
        if (body.sellerId) {
          const valid = await sql`SELECT u.id FROM identity.app_user u WHERE u.id=${body.sellerId}::uuid AND ${eligibleSeller(body.branchId)} FOR SHARE`.execute(trx);
          if (!valid.rows.length) throw new InvoiceError("seller_unavailable","انتخاب پرسنل در این شعبه مجاز نیست.");
          await trx.updateTable("sales.invoice").set({seller_id:body.sellerId}).where("id","=",id).execute();
          await sql`SELECT platform.audit('invoice.seller','invoice',${id},jsonb_build_object('seller',${body.sellerId}::uuid),${s.userId}::uuid)`.execute(trx);
        }
        if (channel === "instagram") await sql`SELECT set_config('lmc.instagram_order', '', true)`.execute(trx);
        return { value: id, ref: id };
      },
      replay: async (ref) => ref,
    });

    // مسیر Replay هم دامنه را دوباره می‌سنجد: بدون این، کاربر شعبه
    // دیگر با حدس‌زدن یک کلید، فاکتور کسی را می‌دید.
    await assertInvoiceInScope(db, s.userId, out.value, invoices);
    const inv = await invoices.byId(out.value);
    if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور ساخته نشد", 500);

    return reply.code(out.replayed ? 200 : 201).send({
      ...invoiceToJson(inv),
      replayed: out.replayed,
    });
  });

  /**
   * یک فاکتور، با «چقدر تا حالا گرفته‌ایم».
   *
   * `receivedAmount` اینجا لازم است چون `invoice.paidAmount` روی
   * پیش‌نویس عمداً صفر است — آن ستون را `finalize_invoice` می‌نویسد.
   * بدون این میدان، صندوقی که وسط فروش Reload شده هیچ راهی نداشت
   * بفهمد مشتری قبلاً بخشی از پول را داده: سبد را با «دریافتی صفر»
   * بازمی‌ساخت و همان مبلغ **دوباره** گرفته می‌شد.
   *
   * همان `paidSoFar` که مسیر پرداخت استفاده می‌کند — یک تعریف، نه دو
   * تا. جمع پرداخت‌های **واقعاً موفق**؛ «نامشخص» و «در انتظار» پول
   * شمرده نمی‌شوند.
   */
  /**
   * یافتن فاکتور از روی شماره رسید.
   *
   * مرجوعی از روی رسیدِ دست مشتری شروع می‌شود و روی آن یک **شماره**
   * چاپ شده، نه UUID. بدون این مسیر، صفحه مرجوعی راهی نداشت جز
   * اینکه از صندوق‌دار UUID بخواهد.
   *
   * **مسیر ثابت پیش از `/:id` ثبت می‌شود** تا مسیریاب Fastify
   * «lookup» را شناسه نخواند. ادعای پایدارش در تست هست، چون این
   * چیزی است که با یک جابه‌جایی بی‌ربط در همین فایل می‌شکند.
   *
   * جست‌وجو همیشه شعبه‌دار است؛ شمارهٔ قدیمی می‌تواند در شعبه‌ها تکرار شود.
   * شمارهٔ عددی تازه در همهٔ شعبه‌ها و سال‌های مالی یکتاست.
   */
  app.get("/invoices/by-phone", async (req) => {
    const s = session(req);
    await requireInvoiceRead(db, s);
    const q = z.object({ phone: z.string().trim().min(1).max(32), branchId: uuid,
      before: uuid.optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(req.query);
    await assertBranch(db, s.userId, q.branchId);
    // همان نرمال‌ساز مشتری؛ هرگز جست‌وجوی بخشی یا جست‌وجوی نام نیست.
    const result = await sql<{ id: string; number: string; occurredAt: Date; payableAmount: string; status: string }>`
      SELECT i.id, sales.invoice_display_number(i.id) AS number, i.occurred_at AS "occurredAt", coalesce(f.payable,i.payable_amount)::text AS "payableAmount", i.status
      FROM sales.invoice i JOIN sales.customer c ON c.id=i.customer_id
      LEFT JOIN LATERAL sales.exchanged_receipt_totals(i.id) f ON true
      WHERE sales.exchange_receipt_root(i.id)=i.id AND i.branch_id=${q.branchId}::uuid AND c.mobile_normalized=sales.normalize_mobile(${q.phone})
        AND i.status IN ('finalized','paid','partially_returned','returned')
        AND (${q.before ?? null}::uuid IS NULL OR i.id<${q.before ?? null}::uuid)
      ORDER BY i.id DESC LIMIT ${q.limit + 1}
    `.execute(db);
    const more = result.rows.length > q.limit;
    const invoices = result.rows.slice(0, q.limit);
    return { invoices, next: more ? invoices.at(-1)?.id ?? null : null };
  });

  app.get("/invoices/lookup", async (req) => {
    const s = session(req);
    await requireInvoiceRead(db, s);
    const q = z
      .object({ number: z.string().trim().min(1).max(64).transform(latinDigits), branchId: uuid })
      .parse(req.query);
    await assertBranch(db, s.userId, q.branchId);

    const row = await db
      .selectFrom("sales.invoice")
      .select("id")
      .where(eb => eb.or([eb("number", "=", q.number.trim()),
        sql<boolean>`id IN (SELECT invoice_id FROM sales.invoice_number WHERE number=${q.number})`]))
      .where("branch_id", "=", q.branchId)
      .executeTakeFirst();
    if (!row) throw new InvoiceError("invoice_not_found", "فاکتوری با این شماره پیدا نشد", 404);

    const inv = await invoices.byId(row.id);
    if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
    const family = await readExchangeReceipt(db,row.id);
    return {
      ...invoiceToJson(family ? {...inv,...family} : inv),
      receivedAmount: serializeMoney(family?.paidAmount ?? await invoices.paidSoFar(row.id)),
    };
  });

  app.post("/invoices/:id/resume-shift", async req => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { shiftId } = z.object({ shiftId: uuid }).strict().parse(req.body);
    await requireForSession(db, s, "sale.create");
    await db.transaction().execute(async trx => {
      const target = await trx.selectFrom("sales.cash_shift").selectAll().where("id", "=", shiftId).forUpdate().executeTakeFirst();
      if (!target || target.status !== "open" || target.sale_ended_at || target.user_id !== s.userId || (target.sale_cutoff_at && target.sale_cutoff_at.getTime() <= Date.now()))
        throw new InvoiceError("draft_context", "شیفت فعال خودتان را باز کنید.", 409);
      await assertBranch(trx, s.userId, target.branch_id);
      const inv = await trx.selectFrom("sales.invoice").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
      if (!inv || inv.status !== "draft" || inv.channel !== "pos" || inv.branch_id !== target.branch_id || inv.created_by !== s.userId || !inv.shift_id || inv.posting_batch_id)
        throw new InvoiceError("draft_context", "این پیش‌نویس برای ادامه در این شیفت مجاز نیست.", 403);
      if (inv.shift_id === target.id) return;
      const source = await trx.selectFrom("sales.cash_shift").select(["status","sale_ended_at","user_id"]).where("id","=",inv.shift_id).executeTakeFirstOrThrow();
      if (source.user_id !== s.userId || (source.status === "open" && !source.sale_ended_at))
        throw new InvoiceError("draft_context", "شیفت قبلی هنوز در حال فروش است.", 409);
      const unresolved = await trx.selectFrom("treasury.payment").select("id").where("invoice_id","=",id)
        .where("status","in",["pending","unknown","initiated"]).executeTakeFirst();
      if (unresolved) throw new InvoiceError("payment_review_required", "ابتدا نتیجهٔ پرداخت قبلی را تطبیق دهید.", 409);
      await setActor(trx,s.userId);
      // فقط تاریخ پیش‌نویس به روز فروش جدید منتقل می‌شود. تاریخ دریافت‌های قبلی ثابت می‌ماند.
      await trx.updateTable("sales.invoice").set({
        shift_id: shiftId,
        occurred_at: sql<Date>`CASE WHEN platform.business_date(occurred_at) <> platform.business_date()
          THEN now() ELSE occurred_at END`,
      }).where("id", "=", id).execute();
      await sql`SELECT platform.audit('invoice.resume_shift','invoice',${id}::text,
        jsonb_build_object('fromShift',${inv.shift_id}::text,'toShift',${shiftId}::text),${s.userId}::uuid)`.execute(trx);
    });
    return invoiceToJson((await invoices.byId(id))!);
  });

  app.get("/invoices/:id", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await requireInvoiceReadOf(db, s, () => invoices.byId(id));
    const inv = await invoices.byId(id);
    if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
    await assertBranch(db, s.userId, inv.branchId);
    if (inv.status === "draft") await assertInvoiceInScope(db, s.userId, id, invoices);
    return {
      ...invoiceToJson(inv),
      receivedAmount: serializeMoney(await invoices.paidSoFar(id)),
      // تسویهٔ قطعی پس از نهایی‌سازی (F-115-02)؛ پیش‌نویس `null`.
      settlement: settlementToJson(await invoices.settlement(id)),
    };
  });

  /**
   * افزودن قلم به سبد.
   *
   * قیمت **از دیتابیس** خوانده می‌شود، مگر اینکه کلاینت `unitPrice`
   * بفرستد — و آن‌وقت دو دروازه باز می‌شود، نه یکی.
   */
  async function requireLineEditor(s: { userId: string; pinUnlocked: boolean }, id: string) {
    try { await assertInvoiceInScope(db, s.userId, id, invoices); }
    catch (err) {
      if (!(err instanceof InvoiceError) || err.code !== "draft_owner_mismatch") throw err;
      if ((await can(db,{userId:s.userId,operation:"invoice.cancel",viaPin:s.pinUnlocked})).verdict !== "allow") throw err;
      const other = await invoices.byId(id);
      if (!other || other.status !== "draft") throw err;
      if (other.shiftId) {
        const shift = await db.selectFrom("sales.cash_shift").select("status").where("id","=",other.shiftId).executeTakeFirst();
        if (shift?.status !== "open") throw new InvoiceError("draft_shift_closed","شیفت این پیش‌نویس بسته است.");
      }
    }
  }

  app.post("/invoices/:id/lines", async (req, reply) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = addLineBody.parse(req.body);
    // Explicit supervisory price approval remains possible without taking over a cart.
    if (body.unitPrice !== undefined) await requireForSession(db, s, "sale.price_override");
    if (body.unitPrice === undefined) await requireLineEditor(s, id);
    else await assertInvoiceInScope(db, s.userId, id, invoices, false);
    await requireSaleFor(s, id);

    const discount = body.discountAmount ? parseMoney(body.discountAmount) : 0n;
    const manualPrice = body.unitPrice === undefined ? undefined : parseMoney(body.unitPrice);

    const inv = await invoices.addLine({
      invoiceId: id,
      qty: body.qty,
      actorId: s.userId,
      discountAmount: discount,
      ...(body.variationId === undefined ? {} : { variationId: body.variationId }),
      ...(body.barcode === undefined ? {} : { barcode: body.barcode }),
      ...(body.discountReason === undefined ? {} : { discountReason: body.discountReason }),
      ...(manualPrice === undefined ? {} : { unitPrice: manualPrice }),
      ...(body.priceOverrideReason === undefined
        ? {}
        : { priceOverrideReason: body.priceOverrideReason }),
    }, (trx, line) => markdownGate(trx, invoices, s, {
      variationId: line.variationId, qty: line.qty, discount: line.discountAmount,
      settingPrice: line.unitPrice, listPrice: line.listPrice,
    }));
    return reply.code(201).send(invoiceToJson(inv));
  });

  /**
   * تغییر تعداد یک قلم.
   *
   * `qty` **مطلق** است نه دلتا: کلیک دوم روی «+» که پاسخ اولی هنوز
   * نرسیده، با دلتا دو بار شمرده می‌شد. با مقدار مطلق، آخرین درخواست
   * برنده است و تکرارش اثری ندارد.
   *
   * `qty=0` رد می‌شود: حذف قلم مسیر خودش را دارد و یک عملیات دیگر
   * است — با دلیل و ردّ حسابرسی متفاوت.
   */
  app.patch("/invoices/:id/lines/:lineId", async (req) => {
    const s = session(req);
    const { id, lineId } = z.object({ id: uuid, lineId: uuid }).parse(req.params);
    const body = setLineQtyBody.parse(req.body);
    await requireLineEditor(s, id);
    await requireSaleFor(s, id);

    // سنجش مقدار **پس از** دامنه و مجوز: کاربری که به این فاکتور
    // دسترسی ندارد باید ۴۰۳ بگیرد، نه ۴۰۰ — وگرنه پاسخ خطا به ترتیبِ
    // ورودی وابسته می‌شود و با بقیه مسیرها یکدست نیست.
    if (Number(body.qty) <= 0) {
      throw new InvoiceError("bad_qty", "تعداد باید بزرگ‌تر از صفر باشد؛ برای حذف قلم از مسیر حذف استفاده کنید.", 400);
    }

    return invoiceToJson(
      await invoices.setLineQty({ invoiceId: id, lineId, qty: body.qty, actorId: s.userId }),
    );
  });

  app.patch("/invoices/:id/cart-discount", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({
      amount: moneyString,
      reason: z.string().trim().max(200).optional(),
      expected: z.array(z.object({
        id: uuid, net: moneyString, discount: moneyString, qty: z.string().min(1).max(32),
      })).min(1),
    }).strict().parse(req.body);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);
    const result = await invoices.discountCart({
      invoiceId: id, actorId: s.userId, amount: parseMoney(body.amount),
      reason: body.reason, expected: body.expected,
    }, (trx, line) => markdownGate(trx, invoices, s, {
      variationId: line.variationId, qty: line.qty, discount: line.discountAmount,
      effectivePrice: line.unitPrice, listPrice: line.listPrice,
    }));
    return invoiceToJson(result);
  });

  /**
   * تخفیف روی سطری که همین حالا در سبد است.
   *
   * تا امروز تخفیف فقط در لحظه **افزودن** قلم تنظیم می‌شد، پس
   * صندوق‌داری که کالا را اسکن کرده و بعد می‌خواهد تخفیف بدهد تنها
   * یک راه داشت: حذف سطر و افزودن دوباره‌اش. همان راهی که مهاجرت ۰۱۵
   * برای تغییر تعداد ردش کرد، و به همان دلیل — افزودن دوباره قیمت را
   * از `catalog.price` دوباره می‌خواند و Snapshot لحظه فروش را
   * می‌بازد.
   *
   * دروازه‌اش **همان** `assertMarkdownAllowed` مسیر افزودن قلم است.
   * قیمت دستی از این مسیر عوض نمی‌شود؛ آن هنوز فقط هنگام افزودن قلم
   * ممکن است، چون تغییر قیمت روی سطر موجود یعنی همان بازقیمت‌گذاری.
   */
  app.patch("/invoices/:id/lines/:lineId/discount", async (req) => {
    const s = session(req);
    const { id, lineId } = z.object({ id: uuid, lineId: uuid }).parse(req.params);
    const body = setLineDiscountBody.parse(req.body);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);

    return invoiceToJson(
      await invoices.setLineDiscount({
        invoiceId: id,
        lineId,
        discountAmount: body.discountAmount,
        actorId: s.userId,
        ...(body.discountReason === undefined ? {} : { discountReason: body.discountReason }),
      }, (trx, line) => markdownGate(trx, invoices, s, {
        variationId: line.variationId,
        qty: line.qty,
        discount: parseMoney(body.discountAmount),
        effectivePrice: line.unitPrice,
        listPrice: line.listPrice,
      })),
    );
  });

  /**
   * قیمت دستی روی سطری که همین حالا در سبد است — «مثل دشت».
   *
   * تا امروز قیمت دستی فقط در لحظه **افزودن** قلم ممکن بود، و صندوق
   * از آن مسیر استفاده نمی‌کرد: صندوق‌دار اسکن می‌کرد و بعد راهی
   * نداشت جز حذف سطر و ثبت دوباره‌اش. آن راه قیمت فهرست را از
   * `catalog.price` **دوباره** می‌خواند، پس حراجِ وسط شیفت، عددی را
   * که سقف تخفیف از آن سنجیده می‌شود بی‌صدا عوض می‌کرد.
   *
   * دروازه همان `assertMarkdownAllowed` است — هیچ منطق تازه‌ای اینجا
   * نیست. `settingPrice` یعنی «الان دارد قیمت نوشته می‌شود»، پس هم
   * `sale.price_override` سنجیده می‌شود و هم سقف کاهش کل؛ تخفیفِ
   * ثبت‌شده سطر هم در همان عدد می‌آید، وگرنه ترکیبِ تخفیف مجاز و
   * قیمت پایین‌تر از سقف رد می‌شد.
   */
  app.patch("/invoices/:id/lines/:lineId/price", async (req) => {
    const s = session(req);
    const { id, lineId } = z.object({ id: uuid, lineId: uuid }).parse(req.params);
    const body = setLinePriceBody.parse(req.body);
    await requireForSession(db, s, "sale.price_override");
    await assertInvoiceInScope(db, s.userId, id, invoices, false);
    await requireSaleFor(s, id);

    return invoiceToJson(
      await invoices.setLinePrice({
        invoiceId: id,
        lineId,
        unitPrice: parseMoney(body.unitPrice),
        actorId: s.userId,
        ...(body.priceOverrideReason === undefined
          ? {}
          : { priceOverrideReason: body.priceOverrideReason }),
      }, (trx, line) => markdownGate(trx, invoices, s, {
        variationId: line.variationId,
        qty: line.qty,
        discount: line.discountAmount,
        settingPrice: parseMoney(body.unitPrice),
        at: line.occurredAt,
        listPrice: line.listPrice,
      })),
    );
  });

  /**
   * اسکن یک بارکد.
   *
   * تفاوتش با `POST /lines` در یک جمله: این مسیر می‌داند اسکنر پشتش
   * است، پس اسکن دوباره همان کالا تعداد همان سطر را بالا می‌برد
   * به‌جای اینکه سطر دوم بسازد. `POST /lines` عمداً دست‌نخورده مانده.
   *
   * `Idempotency-Key` **اختیاری** است و باید برای هر کشیدن اسکنر
   * تازه باشد: دو بار اسکن عمدی یعنی دو عدد. کلید فقط برای این است
   * که Retry شبکه، عدد سوم نسازد.
   */
  /**
   * چسباندن مشتری به سبد — **اختیاری**، با شماره موبایل.
   *
   * تصمیم مالک: پرسیدن شماره پای صندوق اجباری نیست. فروش ناشناس
   * کارِ عادی است و این مسیر فقط وقتی صدا زده می‌شود که مشتری شماره
   * داده باشد.
   *
   * فایده‌اش دو چیز است: سابقه خرید مشتری، و دیده‌شدن همان خرید در
   * حساب کاربری سایت (`GET /web/instore-purchases`).
   *
   * مجوزش `sale.create` است، نه `customer.manage`: صندوق‌دار باید
   * بتواند شماره بگیرد بدون اینکه بتواند پرونده مشتری را ویرایش کند.
   */
  app.patch("/invoices/:id/customer", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);

    const body = z
      .object({
        mobile: z.string().trim().min(1).max(20),
        fullName: z.string().trim().max(120).optional(),
        salutation: z.enum(["mr","ms"]).optional(),
        birthDate: z.iso.date().refine(v => v <= new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tehran" }), "تاریخ تولد در آینده است").optional(),
        consentSms: z.boolean().optional(), consentMarketing: z.boolean().optional(),
        requireNameForNew: z.boolean().optional(),
      })
      .parse(req.body);

    return invoiceToJson(
      await invoices.attachCustomer({
        invoiceId: id,
        mobile: body.mobile,
        ...(body.fullName === undefined ? {} : { fullName: body.fullName }),
        salutation: body.salutation, birthDate: body.birthDate, consentSms: body.consentSms, consentMarketing: body.consentMarketing,
        ...(body.requireNameForNew === undefined ? {} : { requireNameForNew: body.requireNameForNew }),
        actorId: s.userId,
      }),
    );
  });

  /**
   * گیرنده — وقتی خرید برای دیگری است.
   *
   * ⚠️ گیرنده **یک مشتری است**، نه چند ستون روی فاکتور.
   *
   * وسوسه‌اش `recipientName` و `recipientMobile` بود. ولی گیرنده خودش
   * یک مشتری است: همان کسی که پارسال برایش خریدند، امسال ممکن است
   * خودش بیاید. با ستون روی فاکتور آن دو هرگز یکی نمی‌شدند و
   * اندازه‌هایی که برای هدیه ثبت شده بود، در پرونده خودش پیدا
   * نمی‌شد.
   *
   * پس شماره از همان `sales.normalize_mobile` می‌گذرد و شماره تکراری
   * مشتری دوم نمی‌سازد — همان قاعده‌ای که کل پرونده مشتری بر آن است.
   *
   * مجوزش `sale.create` است مثل مسیر مشتری: صندوق‌دار باید بتواند
   * گیرنده را ثبت کند بدون اینکه پرونده مشتری را ویرایش کند.
   */
  app.patch("/invoices/:id/recipient", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);

    const body = z
      .object({
        mobile: z.string().trim().min(1).max(20).nullable(),
        fullName: z.string().trim().max(120).optional(),
      })
      .parse(req.body);

    return invoiceToJson(
      await invoices.setRecipient({
        invoiceId: id,
        mobile: body.mobile,
        ...(body.fullName === undefined ? {} : { fullName: body.fullName }),
        actorId: s.userId,
      }),
    );
  });

  /**
   * مشتری وصل‌شده به سبد — برای نمایش «این فاکتور به نام کیست» (Batch 2.1).
   *
   * فاکتور فقط `customerId` دارد و پروندهٔ مشتری `customer.manage` می‌خواهد که
   * صندوق‌دار ندارد. این مسیر فقط همان سه میدانی را می‌دهد که صندوق‌دار برای
   * تأیید نسیه یا امتیاز لازم دارد — همان شماره‌ای که خودش وارد کرده — و همان
   * دروازه‌های سبد را دارد: `sale.create`، دامنهٔ شعبه و مالکیت پیش‌نویس.
   * سقف اعتبار، مانده و یادداشت داخلی عمداً بیرون نمی‌روند.
   */
  app.get("/invoices/:id/customer", async (req,reply) => {
    reply.header("Cache-Control","private, no-store");
    const {checkout}=z.object({checkout:z.literal("1").optional()}).parse(req.query);
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await requireSaleFor(s, id);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    const row = await db
      .selectFrom("sales.invoice as i")
      .leftJoin("sales.customer as c", "c.id", "i.customer_id")
      .select(["c.id as id", "c.full_name as fullName", "c.mobile_normalized as mobile", "c.status as status", sql<string|null>`CASE WHEN ${checkout==="1" && !("apiClientId" in s)} AND i.status='draft'
          AND i.created_by=${s.userId}::uuid AND i.channel IN ('pos','instagram')
          THEN least(coalesce(sales.spendable_credit(c.id,NULL,ARRAY[i.branch_id]),0),
            greatest(0,i.net_amount+i.tax_amount+i.shipping_amount-coalesce((SELECT sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END)
              FROM treasury.payment p WHERE p.invoice_id=i.id AND p.status IN ('succeeded','settled','reconciled')),0)))::text END`.as("spendableCredit")])
      .where("i.id", "=", id)
      .executeTakeFirst();
    return { customer: row?.id ? { id: row.id, fullName: row.fullName, mobile: row.mobile, status: row.status, ...(row.spendableCredit!==null && {spendableCredit:row.spendableCredit}) } : null };
  });

  /**
   * گزینه‌های بسته‌بندی هدیه.
   *
   * از `sales.gift_option` می‌آید نه از فهرستی در کد: فروشگاه امسال
   * سه رنگ کاغذ دارد و سال بعد پنج تا.
   */
  app.get("/gift-options", async (req) => {
    session(req);
    const r = await db
      .selectFrom("sales.gift_option")
      .select(["code", "kind", "label", "price", "sort_order"])
      .where("is_active", "=", true)
      .orderBy("sort_order")
      .execute();
    return {
      options: r.map((x) => ({
        code: x.code,
        kind: x.kind,
        label: x.label,
        // پول در JSON رشته است — حتی وقتی صفر است.
        price: x.price,
      })),
    };
  });

  /**
   * بسته‌بندی هدیه یک فاکتور.
   *
   * `PUT` است و `Idempotency-Key` نمی‌خواهد: مطلق است نه افزایشی، و
   * ارسال دوباره همان نتیجه را می‌دهد. بدنه خالی یعنی «هدیه نیست» و
   * سطر را پاک می‌کند.
   *
   * ⚠️ فقط روی فاکتور **باز**. برگه هدیه بخشی از همان سند است؛
   * تغییرش پس از تحویل یعنی آنچه مشتری برد با آنچه در سیستم است فرق
   * کند. سنجشش در دیتابیس است، نه اینجا.
   */
  app.put("/invoices/:id/gift", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);

    const body = z
      .object({
        isGift: z.boolean().default(true),
        wrapCode: z.string().trim().max(40).nullable().optional(),
        colorCode: z.string().trim().max(40).nullable().optional(),
        flowerCode: z.string().trim().max(40).nullable().optional(),
        note: z.string().max(500).nullable().optional(),
        hidePrices: z.boolean().optional(),
      })
      .parse(req.body ?? {});

    // ⚠️ نویسه کنترلی **رد** می‌شود، نه بی‌صدا پاک.
    //
    // یادداشت روی کارت هدیه چاپ می‌شود و ورودی کاربر است. پاک‌کردن
    // خاموش یعنی متنی چاپ شود که کاربر ننوشته؛ همان قاعده‌ای که
    // بقیه مسیرها دارند و تعریفش یک جاست: `lib/text.ts`.
    if (typeof body.note === "string" && hasControlChars(body.note)) {
      throw new InvoiceError("bad_note", `یادداشت ${CONTROL_CHARS_MESSAGE}`, 400);
    }

    return invoiceToJson(
      await invoices.setGift({
        invoiceId: id,
        isGift: body.isGift,
        wrapCode: body.wrapCode ?? null,
        colorCode: body.colorCode ?? null,
        flowerCode: body.flowerCode ?? null,
        note: body.note ?? null,
        hidePrices: body.hidePrices ?? true,
        actorId: s.userId,
      }),
    );
  });

  app.post("/invoices/:id/scan", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = scanBody.parse(req.body ?? {});
    await requireLineEditor(s, id);
    await requireSaleFor(s, id);

    // مثل مسیر تغییر تعداد: اول «اجازه داری؟»، بعد «ورودی درست است؟».
    if (Number(body.qty) <= 0) {
      throw new InvoiceError("bad_qty", "تعداد باید بزرگ‌تر از صفر باشد", 400);
    }

    const out = await runOnce<string>(db, {
      key: idempotencyKey(req),
      source: "api.invoice.scan",
      payload: {
        actorId: s.userId,
        invoiceId: id,
        variationId: body.variationId ?? null,
        barcode: body.barcode ?? null,
        qty: body.qty,
      },
      run: async (trx) => {
        await invoices.scanIn(trx, {
          invoiceId: id,
          qty: body.qty,
          actorId: s.userId,
          ...(body.variationId === undefined ? {} : { variationId: body.variationId }),
          ...(body.barcode === undefined ? {} : { barcode: body.barcode }),
        });
        return { value: id, ref: id };
      },
      replay: async (ref) => ref,
    });

    // پاسخ عمداً فقط فاکتور و replayed است. «کدام سطر عوض شد» و «ادغام
    // شد یا نه» را در مسیر Replay نمی‌شود بدون حدس بازسازی کرد، و
    // میدانی که در Replay حدسی باشد بدتر از نبودنش است.
    const inv = await invoices.byId(id);
    if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
    return { invoice: invoiceToJson(inv), replayed: out.replayed };
  });

  app.delete("/invoices/:id/lines/:lineId", async (req) => {
    const s = session(req);
    const { id, lineId } = z.object({ id: uuid, lineId: uuid }).parse(req.params);
    await requireLineEditor(s, id);
    await requireSaleFor(s, id);
    return invoiceToJson(await invoices.removeLine(id, lineId, s.userId));
  });

  /**
   * رها کردن سبد — مشتری رفت.
   *
   * مجوزش `sale.create` است نه `invoice.cancel`: سبدی که هیچ اثر مالی
   * ندارد، ابطال فاکتور نیست. اگر همان مجوز سنگین را می‌خواست،
   * صندوق‌دار وسط شیفت گیر می‌کرد و کسی باید سرپرست را صدا می‌زد.
   */
  app.post("/invoices/:id/cancel", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ reason: z.string().trim().max(200).optional(), archive: z.boolean().optional(), requestId: uuid.optional() }).parse(req.body ?? {});
    if (body.archive && !body.reason) throw new InvoiceError("reason_required", "دلیل حذف را وارد کنید.", 422);
    const archiveOwnOnly = !!body.archive && (await can(db,{userId:s.userId,operation:"invoice.cancel",viaPin:s.pinUnlocked})).verdict !== "allow";
    try { await assertInvoiceInScope(db, s.userId, id, invoices); }
    catch (error) {
      // رسیدگی صریح سرپرست به پیش‌نویس رهاشده، مجوز ادامهٔ فروش نیست.
      if (!(error instanceof InvoiceError) || !["draft_owner_mismatch", "draft_shift_closed"].includes(error.code)) throw error;
      await requireForSession(db, s, "invoice.cancel");
    }
    await requireSaleFor(s, id);
    const inv = await invoices.cancelDraft(id, s.userId, body.reason, body.archive, archiveOwnOnly,
      body.requestId ? tx => resolveManagerReview(tx,s,id,body.requestId,body.reason ?? "","cancel") : undefined);
    return invoiceToJson(inv);
  });

  app.get("/invoices/:id/draft-payments", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await assertInvoiceInScope(db, s.userId, id, invoices, false);
    const inv = await invoices.byId(id);
    if (inv?.status !== "draft") throw new InvoiceError("invoice_not_draft", "فاکتور پیش‌نویس نیست.");
    const payments = (await invoices.draftPayments(id)).filter(p => !["failed","reversed"].includes(p.status));
    const mode = await draftRefundMode(db,s,inv,payments);
    return { payments, originalOnly:mode==="original" };
  });
  app.get("/invoices/:id/payments", async (req) => {
    const s=session(req), {id}=z.object({id:uuid}).parse(req.params);
    await requireSaleFor(s, id);
    await assertInvoiceInScope(db,s.userId,id,invoices);
    const own=await db.selectFrom("sales.invoice").select("created_by").where("id","=",id).executeTakeFirst();
    if(own?.created_by!==s.userId) throw new InvoiceError("payment_forbidden","فقط پرداخت‌های فاکتور خودتان را می‌بینید.",403);
    return {payments:(await invoices.draftPayments(id)).filter(p=>p.status==="succeeded" && p.direction==="in")
      .map(p=>({id:p.id,name:p.name,amount:p.amount}))};
  });

  app.post("/invoices/:id/refund-draft", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({
      reason: z.string().trim().min(3).max(200),
      confirmed: z.literal(true).optional(), // Accept older clients. Never infer a confirmation.
      requestId: uuid.optional(),
      paymentIds: z.array(uuid).min(1).max(100),
      payoutMethod: z.enum(["cash","transfer"]).optional(),
      refundReference: z.string().trim().min(1).max(120).optional(),
    }).parse(req.body);
    await assertInvoiceInScope(db, s.userId, id, invoices, false);
    await requireForSession(db, s, "sale.refund_draft");
    const manager = (await can(db,{userId:s.userId,operation:"invoice.cancel",viaPin:s.pinUnlocked})).verdict==="allow";
    if (!manager) {
      await assertInvoiceInScope(db,s.userId,id,invoices);
      await requireSaleFor(s,id);
    }
    const key = idempotencyKey(req);
    if (!key) throw new InvoiceError("idempotency_required", "شناسه یکتای درخواست لازم است.", 400);
    const out = await runOnce<string>(db, {
      key, source: "api.invoice.refund_draft", payload: { actorId: s.userId, invoiceId: id, ...body },
      run: async (trx) => {
        if (body.requestId) await resolveManagerReview(trx,s,id,body.requestId,body.reason,"refund");
        const value = await invoices.refundDraftIn(trx, { invoiceId: id, actorId: s.userId,
          reason: body.reason, paymentIds: body.paymentIds, payoutMethod: body.payoutMethod,
          authorize: async (invoice,payments) => {
            const mode = await draftRefundMode(trx,s,invoice,payments);
            if (body.payoutMethod) {
              if (mode==="original") throw new InvoiceError("original_only","فقط روش دریافت اولیه مجاز است.",403);
              const amount = payments.reduce((sum,p)=>sum+parseMoney(p.amount),0n);
              await requireForSession(trx,s,"refund.cash",{amount});
            }
          },
          ...(body.refundReference === undefined ? {} : { refundReference: body.refundReference }) });
        return { value, ref: value };
      },
      replay: async (ref) => ref,
    });
    const inv = await invoices.byId(out.value);
    if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
    return { invoice: invoiceToJson(inv), replayed: out.replayed };
  });

  app.post("/invoices/:id/checkout-hold", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { minutes } = z.object({ minutes: z.number().int().min(1).max(43200).nullable().optional() }).strict().parse(req.body);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);
    return db.transaction().execute(async trx => {
      await setActor(trx, s.userId);
      await sql`SELECT sales.prepare_checkout(${id}::uuid,${minutes === undefined ? "prepare" : "review"},${minutes ?? null}::int)`.execute(trx);
      const invoice = await invoices.byId(id, trx);
      if (!invoice) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
      return { stockHold: invoice.stockHold };
    });
  });

  app.post("/invoices/:id/payments", async (req, reply) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = paymentBody.parse(req.body);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);

    // Replay واقعی، نه فقط جلوگیری از درج دوم.
    //
    // پیش از این، کلید فقط در `client_event_id` می‌نشست و قید یکتایی
    // پستگرس درج دوم را می‌شکست — یعنی پول دوباره ثبت نمی‌شد (خوب) ولی
    // کاربر خطای سرور می‌دید (بد). دفاعی که شبیه خرابی گزارش شود، در
    // عمل خاموش است.
    //
    // هر دو لایه سر جایشان می‌مانند: Inbox پاسخ درست را برمی‌گرداند و
    // قید یکتایی آخرین سد است.
    const method = await db.selectFrom("treasury.payment_method").select("kind")
      .where("code", "=", body.methodCode).executeTakeFirst();
    if (method?.kind === "credit") {
      await requireForSession(db, s, "sale.credit", { amount: parseMoney(body.amount) });
      // نسیه پول نیست و ردیف پرداخت هم نمی‌سازد (Batch 2.1). ردیف «نشانهٔ نسیه»
      // در `paidSoFar` و `post_batch` شمرده نمی‌شد، پس هیچ اثری نداشت جز اینکه
      // رها کردن سبد را به `invoice.cancel` می‌بست. نسیهٔ واقعی نتیجهٔ
      // نهایی‌سازی با مانده است (مشتری + `sale.credit` + سقف اعتبار در SQL).
      // مجوز **پیش از** این رد سنجیده می‌شود تا صندوق‌دار همان ۴۰۳ قبلی را بگیرد.
      throw new InvoiceError(
        "credit_not_a_payment",
        "نسیه روش پرداخت نیست؛ برای فروش نسیه، مشتری را وصل کنید و «ثبت نسیه» را بزنید.",
        422,
      );
    }
    const key = idempotencyKey(req);
    const out = await runOnce<string>(db, {
      key,
      source: PAYMENT_INBOX_SOURCE,
      payload: {
        actorId: s.userId,
        invoiceId: id,
        methodCode: body.methodCode,
        amount: body.amount,
        refNo: body.refNo ?? null,
        accountId: body.accountId ?? null,
        shiftId: body.shiftId ?? null,
      },
      run: async (trx) => {
        /*
         * نقد فروش اینستاگرام (مهاجرت ۱۰۶): فاکتور شیفت ندارد، پس پول به **کشوی باز همان شعبه**
         * می‌نشیند — همان تعریف بازپرداخت مرجوعی و حرکت نقد غیرفروشی (`treasury/cash-drawer.ts`).
         * بی کشو یا با دو کشوی نام‌نبرده ۴۲۲ است، نه حدس. داخل `run` است تا Replay همان کلید
         * (پاسخ گم‌شده) با تغییر کشوها رد نشود. باز بودن کشو را نگهبان ۱۰۶ زیر قفل دوباره می‌سنجد.
         */
        let drawerShiftId: string | undefined;
        if (method?.kind === "cash") {
          const target = await invoices.byId(id, trx);
          if (target?.channel === "instagram" && target.shiftId === null) {
            const drawer = await resolveCashDrawer(shifts, target.branchId, body.shiftId);
            if (!drawer.ok) {
              // پیام «پول از کدام کشو رفته» برای نقدِ ورودی گمراه‌کننده است؛ همان کد، متن خودِ این مسیر.
              const why = drawer.code === "no_open_shift" ? "الان کشوی بازی در این شعبه نیست"
                : drawer.code === "ambiguous_shift" ? "چند کشو در این شعبه باز است و حدس زده نمی‌شود کدام"
                  : "کشوی نام‌برده در این شعبه باز نیست";
              throw new InvoiceError(drawer.code,
                `نقد فروش اینستاگرام به کشوی باز همین شعبه می‌نشیند؛ ${why}. کشو را مشخص کنید یا روش دیگری انتخاب کنید.`,
                drawer.status);
            }
            drawerShiftId = drawer.shiftId;
          }
        }
        const paymentId = await invoices.addPaymentIn(trx, {
          invoiceId: id,
          methodCode: body.methodCode,
          amount: parseMoney(body.amount),
          actorId: s.userId,
          ...(body.refNo === undefined ? {} : { refNo: body.refNo }),
          ...(body.accountId === undefined ? {} : { accountId: body.accountId }),
          ...(key === undefined ? {} : { clientEventId: key }),
          ...(drawerShiftId === undefined ? {} : { drawerShiftId }),
          rejectNonCashOverpay: true,
        });
        return { value: paymentId, ref: paymentId };
      },
      replay: async (ref) => ref,
    });

    // نمای فعلی سرور، نه آنچه کلاینت حساب کرده.
    //
    // `invoice.paidAmount` روی پیش‌نویس عمداً صفر است: آن ستون را
    // `finalize_invoice` می‌نویسد. «چقدر تا حالا گرفته‌ایم» عدد دیگری
    // است و از `paidSoFar` می‌آید — جمع پرداخت‌های **واقعاً موفق**؛
    // «نامشخص» و «در انتظار» پول شمرده نمی‌شوند.
    //
    // دو نام جدا، چون دو چیز جدا هستند. اگر یکی می‌شدند، صندوق روی
    // پیش‌نویس عدد اشتباه نشان می‌داد یا فاکتور نهایی عدد دوباره
    // حساب‌شده.
    const inv = await invoices.byId(id);
    if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
    const received = await invoices.paidSoFar(id);

    return reply.code(out.replayed ? 200 : 201).send({
      paymentId: out.value,
      replayed: out.replayed,
      receivedAmount: serializeMoney(received),
      invoice: invoiceToJson(inv),
    });
  });

  /**
   * وضعیت **یک** قصد پرداخت با شناسهٔ خودش (F-115-01) — فقط خواندن.
   *
   * `:key` همان `Idempotency-Key` ارسال پرداخت است. جمع دریافتی هرگز هویت یک
   * پرداخت را ثابت نمی‌کند: پرداخت دیگری با همان مبلغ آن را جعل می‌کرد. دروازه‌ها
   * همان ثبت پرداخت است — `sale.create`، دامنهٔ شعبه و مالکیت سبد صندوق — و
   * پاسخ فقط وضعیت و ردیف **همان** شناسه روی **همین** فاکتور است.
   */
  const intentParams = z.object({ id: uuid, key: uuid });
  app.get("/invoices/:id/payment-intents/:key", async (req) => {
    const s = session(req);
    const { id, key } = intentParams.parse(req.params);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);
    return paymentIntentToJson(await invoices.paymentIntent(id, key));
  });

  /**
   * «این پرداخت انجام نشده» — مهر شناسه تا درخواست دیرِ همان قصد هرگز ثبت نشود.
   * بی اثر مالی و ذاتاً Idempotent (هویتش خودِ شناسه است). اگر همان شناسه پیش‌تر
   * ثبت شده باشد، پاسخ «ثبت شد» است، نه «رها شد».
   */
  app.post("/invoices/:id/payment-intents/:key/abandon", async (req) => {
    const s = session(req);
    const { id, key } = intentParams.parse(req.params);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);
    return paymentIntentToJson(await invoices.abandonPaymentIntent(id, key, s.userId));
  });

  /**
   * نهایی‌سازی — تنها جایی که کالا از انبار خارج می‌شود.
   *
   * Idempotent با هدر `Idempotency-Key`: کلیک دوم روی «نهایی‌کردن» یا
   * Retry شبکه تبلت نباید فاکتور دوم بسازد و کالا را دو بار کم کند.
   */
  app.post("/invoices/:id/finalize", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await assertInvoiceInScope(db, s.userId, id, invoices);
    await requireSaleFor(s, id);

    const out = await runOnce<{ number: string }>(db, {
      key: idempotencyKey(req),
      source: "api.invoice.finalize",
      payload: { invoiceId: id },
      run: async (trx) => {
        // فروش نسیه مجوز جداگانه دارد: اگر پول کامل نرسیده، این یک اعتبار
        // است نه یک فروش نقدی — و صندوق‌دار پیش‌فرض اجازه‌اش را ندارد.
        //
        // ⚠️ این تصمیم **زیر قفل فاکتور و در همین تراکنش** گرفته می‌شود، نه
        //    پیش از آن. وضعیت، مشتری، مبلغ قابل پرداخت و «چقدر رسیده» همه از
        //    یک تصویر می‌آیند. پیش‌تر دو خواندنِ جدا و بی‌قفل بودند و برگشتی که
        //    میانشان Commit می‌شد، پیش‌نویسی را که باطل شده بود «نسیه بی مشتری»
        //    (۴۲۲) می‌دید به‌جای تعارض (۴۰۹) — CI main، run 36663641135.
        //    ترتیب قفل همان `refundDraftIn` و `sales.finalize_invoice` است: اول
        //    فاکتور، بعد پرداخت‌ها. قفل دوباره‌ی همین سطر در `finalize_invoice`
        //    در همان تراکنش بی‌اثر است.
        await trx.selectFrom("sales.invoice").select("id").where("id", "=", id).forUpdate().execute();
        const inv = await invoices.byId(id, trx);
        if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
        // غیرپیش‌نویس را `finalize_invoice` خودش پاسخ می‌دهد: نهایی‌شده همان
        // شماره (Idempotent) و باطل‌شده تعارض ۴۰۹. این رفتار عوض نمی‌شود.
        if (inv.status === "draft") {
          const payable = inv.netAmount + inv.taxAmount + inv.shippingAmount;
          const paid = await invoices.paidSoFar(id, trx);
          if (paid < payable) {
            // فروش اینستاگرام هرگز نسیه نیست (۱۰۵)؛ دیتابیس هم همین را در گذار نهایی‌سازی رد می‌کند.
            if (inv.channel === "instagram") {
              throw new InvoiceError(
                "instagram_requires_full_payment",
                "فروش اینستاگرام فقط با دریافت کامل مبلغ نهایی می‌شود؛ مانده را با کارت‌به‌کارت یا روش دیگر ثبت کنید.",
                422,
              );
            }
            if (!inv.customerId) {
              throw new InvoiceError(
                "credit_needs_customer",
                "فروش نسیه بدون مشتری ممکن نیست — بدهی باید به شخصی بچسبد.",
                422,
              );
            }
            await requireForSession(trx, s, "sale.credit", { amount: payable - paid });
          }
          /*
           * فروش اینستاگرامِ بی‌شیفت در لحظهٔ نهایی‌سازی رخ می‌دهد (مهاجرت ۱۰۶، همان قاعدهٔ تأیید v1):
           * دورهٔ ثبت روزانه، سال مالی و تاریخ خروج کالا از occurred_at می‌آیند. سبدِ پیش از نیمه‌شب یا
           * Replay دیررس صف آفلاین وگرنه به روز دیروز می‌خورد یا به دورهٔ بسته‌شدهٔ دیروز گیر می‌کرد.
           * زیر همان قفل فاکتور و فقط روی پیش‌نویس؛ زمان پرداخت‌ها و فاکتور نهایی دست نمی‌خورند. Replay
           * همان کلید به اینجا نمی‌رسد (پاسخ ذخیره‌شده برمی‌گردد).
           */
          if (inv.channel === "instagram" && inv.shiftId === null) {
            // سفارش v1 زمانش را در تأیید واریز خودش می‌گیرد (۱۰۲) و از این مسیر نهایی نمی‌شود.
            await sql`UPDATE sales.invoice SET occurred_at = now() WHERE id = ${id}::uuid AND status = 'draft'
              AND NOT EXISTS (SELECT 1 FROM sales.instagram_order o WHERE o.invoice_id = ${id}::uuid)`.execute(trx);
          }
        }
        const number = await invoices.finalizeIn(trx, id, s.userId);
        return { value: { number }, ref: id };
      },
      replay: async (ref) => {
        const done = await invoices.byId(ref);
        return { number: done?.number ?? "" };
      },
    });

    // runOnce has committed the stock and durable outbox row. A missed wake-up
    // is covered by polling and cannot roll back the sale or delay its receipt.
    if (!out.replayed) wakeStockWorker(db, req.log);
    const finalized = await invoices.byId(id);
    return {
      ...invoiceToJson(finalized as NonNullable<typeof finalized>),
      replayed: out.replayed,
      // صفحهٔ «ثبت شد» از همین ساخته می‌شود، نه از تصویر کلاینت پیش از
      // نهایی‌سازی (F-115-02): پرداختی که میان آن تصویر و قفل نهایی‌سازی Commit
      // شده، اینجا دیده می‌شود. در Replay هم همان ستون‌ها خوانده می‌شوند.
      settlement: settlementToJson(await invoices.settlement(id)),
    };
  });

  // ── موجودی، برای اینکه صندوق پیش از فروش بداند ───────────────────

  app.get("/stock/:variationId", async (req) => {
    session(req);
    const { variationId } = z.object({ variationId: uuid }).parse(req.params);
    const { warehouseId } = z.object({ warehouseId: uuid }).parse(req.query);
    const wh = await db
      .selectFrom("inventory.warehouse")
      .select("branch_id")
      .where("id", "=", warehouseId)
      .executeTakeFirst();
    if (!wh) throw new InvoiceError("warehouse_not_found", "انبار یافت نشد", 404);
    await assertBranch(db, session(req).userId, wh.branch_id);

    const row = await db
      .selectFrom("inventory.stock_balance")
      .select(["on_hand", "reserved"])
      .where("variation_id", "=", variationId)
      .where("warehouse_id", "=", warehouseId)
      .executeTakeFirst();

    const price = await invoices.currentPrice(variationId).catch(() => null);
    return {
      variationId,
      warehouseId,
      onHand: row?.on_hand ?? "0",
      reserved: row?.reserved ?? "0",
      unitPrice: price === null ? null : serializeMoney(price),
    };
  });
}

/** فاکتور باید در دامنه شعبه‌های کاربر باشد. */
async function assertInvoiceInScope(
  db: Db,
  userId: string,
  invoiceId: string,
  invoices: InvoiceService,
  requireOwnership = true,
): Promise<void> {
  const inv = await invoices.byId(invoiceId);
  if (!inv) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
  await assertBranch(db, userId, inv.branchId);
  // پیش‌نویس فروش اینستاگرام (۱۰۵) شیفت ندارد؛ مالکش همان سازنده است — صندوق دیگری آن را ادامه نمی‌دهد.
  if (requireOwnership && inv.channel === "instagram" && inv.status === "draft") {
    const row = (await sql<{ created_by: string | null }>`SELECT created_by FROM sales.invoice WHERE id=${invoiceId}::uuid`.execute(db)).rows[0];
    if (!row || row.created_by !== userId)
      throw new InvoiceError("draft_owner_mismatch", "این فاکتور متعلق به صندوق شما نیست.", 403);
  }
  if (requireOwnership && inv.channel === "pos") {
    const context = await sql<{ created_by: string | null; user_id: string | null; status: string | null; branch_id: string | null }>`
      SELECT i.created_by, s.user_id, CASE WHEN s.sale_ended_at IS NOT NULL OR s.sale_cutoff_at <= clock_timestamp() THEN 'closed' ELSE s.status END AS status, s.branch_id
      FROM sales.invoice i LEFT JOIN sales.cash_shift s ON s.id=i.shift_id
      WHERE i.id=${invoiceId}::uuid`.execute(db);
    const row = context.rows[0];
    if (!row || row.created_by !== userId || row.user_id !== userId || row.branch_id !== inv.branchId)
      throw new InvoiceError("draft_owner_mismatch", "این فاکتور متعلق به صندوق شما نیست.", 403);
    if (inv.status === "draft" && row.status !== "open")
      throw new InvoiceError("draft_shift_closed", "برای ادامهٔ این پیش‌نویس، شیفت امروز را باز کنید.", 409);
  }
}

function idempotencyKey(req: { headers: Record<string, unknown> }): string | undefined {
  const raw = req.headers["idempotency-key"];
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}
