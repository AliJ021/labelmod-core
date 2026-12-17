/**
 * مسیرهای سایت — ورودی ووکامرس.
 *
 * تنها گروهی که کلاینتش یک **ماشین** است، نه یک آدم پشت مرورگر. سه
 * پیامد دارد و هر سه عمدی‌اند:
 *
 * ۱. **احراز هویت با کلید API**، نه کوکی نشست. کلید یک نشست ساختگی
 *    می‌سازد که مجوزش از همان `permission_rule` می‌آید (`auth/api-key.ts`).
 *
 * ۲. **بدون دفاع CSRF.** CSRF یک حمله مبتنی بر کوکی است: مرورگر قربانی
 *    کوکی را خودکار می‌فرستد. هدر `Authorization` را هیچ مرورگری
 *    خودکار نمی‌فرستد. اعمالش اینجا فقط سایت را از کار می‌انداخت.
 *
 * ۳. **کلید Idempotency از شماره سفارش ووکامرس ساخته می‌شود، نه از
 *    هدر.** هویت این عملیات همان سفارش است؛ پذیرفتن هدر کلاینت تنها
 *    راهِ دور زدن قفل بود — همان قاعده‌ای که بستن دوره کانال دارد.
 */
import type { FastifyInstance, RouteHandlerMethod } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { AuthError } from "../auth/service.ts";
import { requireForSession } from "../auth/permission.ts";
import type { Db } from "../db/client.ts";
import { parseMoney, serializeMoney } from "../lib/money.ts";
import { runOnce } from "../lib/idempotency.ts";
import { assertBranch, assertWarehouseInBranch, ScopeError } from "../sales/scope.ts";
import { InvoiceError, type InvoiceService } from "../sales/invoice.ts";
import { assertMarkdownAllowed } from "../sales/markdown-gate.ts";
import type { WebOrderService } from "../sales/web-order.ts";

const uuid = z.string().uuid("شناسه نامعتبر");

const moneyString = z
  .string()
  .regex(/^\d+$/, "مبلغ باید رقم صحیح باشد (ریال، بدون اعشار)");

const qtyString = z
  .string()
  .regex(/^\d+(\.\d{1,3})?$/, "تعداد نامعتبر")
  .refine((v) => Number(v) > 0, { message: "تعداد باید بزرگ‌تر از صفر باشد" });

/**
 * یک سفارش سایت.
 *
 * `unitPrice` **اجباری** است و این عمدی است: مشتری همان چیزی را
 * پرداخت کرده که سایت نشانش داده. اگر نیاید و ما قیمت جاری را ثبت
 * کنیم، دفتر درآمدی می‌نویسد که هرگز دریافت نشده.
 */
const webOrderBody = z.object({
  checkoutHold: uuid.optional(),
  branchId: uuid,
  warehouseId: uuid,
  /** شماره سفارش ووکامرس — هویت این عملیات. */
  externalId: z.string().trim().min(1).max(64),
  customerMobile: z.string().trim().max(20).optional(),
  customerName: z.string().trim().max(120).optional(),
  customerProfile: z.object({
    address:z.string().trim().max(500).optional().catch(undefined),
    postalCode:z.string().regex(/^[0-9]{10}$/).optional().catch(undefined),
    province:z.string().trim().max(80).optional().catch(undefined),
    city:z.string().trim().max(80).optional().catch(undefined),
    guides:z.array(z.object({
      sku:z.string().trim().min(1).max(120), height:z.number().min(40).max(260),
      weight:z.number().min(2).max(400), size:z.string().trim().min(1).max(32)
    })).max(100).optional().catch(undefined)
  }).optional().catch(undefined),
  lines: z
    .array(
      z.object({
        sku: z.string().trim().min(1).max(64),
        qty: qtyString,
        unitPrice: moneyString,
        // اختیاری و بدون پیش‌فرض: اثرانگشت سفارش‌های قدیمی ثابت می‌ماند.
        discountAmount: moneyString.optional(),
      }),
    )
    .min(1, "سفارش بدون قلم ثبت نمی‌شود")
    .max(200),
  shippingAmount: moneyString.default("0"),
  paymentMethod: z.string().trim().min(1).max(40),
  paymentRef: z.string().trim().max(120).optional(),
  paidAmount: moneyString.default("0"),
  siteTotals:z.object({tax:moneyString,total:moneyString}).strict().optional(),
  codDelivered: z.boolean().optional(),
  note: z.string().trim().max(500).optional(),
});

export interface WebRouteDeps {
  db: Db;
  webOrders: WebOrderService;
  invoices: InvoiceService;
}

export function registerWebRoutes(app: FastifyInstance, deps: WebRouteDeps): void {
  const { db, webOrders, invoices } = deps;

  const session = (req: { session: unknown }) => {
    const s = req.session as
      | { userId: string; pinUnlocked: boolean; fullName: string }
      | null;
    if (!s) throw new AuthError("no_session", "وارد نشده‌اید");
    return s;
  };

  /**
   * اثبات شمول (ACK) — docs/STOCK-SYNC-PROTOCOL.md.
   *
   * پس از Commit رزرو یا سفارش، واترمارک هر تنوع (`stock_balance.row_version`) خوانده
   * می‌شود. هر عکسِ موجودیِ همان تنوع و انبار با `stockRev` بزرگ‌تر یا مساوی این عدد،
   * اثر همین سفارش را دارد؛ کمتر از آن ندارد. «HTTP 200» به‌تنهایی این را نمی‌گوید.
   * خواندن پس از Commit عمدی است: واترمارک فقط جلو می‌رود، پس عدد خوانده‌شده هم
   * برای Replay معتبر است.
   */
  async function stockWatermarks(warehouseId: string, skus: readonly string[]) {
    if (skus.length === 0) return [];
    const rows = await db
      .selectFrom("inventory.stock_balance as b")
      .innerJoin("catalog.variation as v", "v.id", "b.variation_id")
      .select(["v.sku", "v.id as variation_id", "b.row_version"])
      .where("b.warehouse_id", "=", warehouseId)
      .where("v.sku", "in", [...new Set(skus)])
      .execute();
    return rows.map((r) => ({ sku: r.sku, variationId: r.variation_id, stockRev: String(r.row_version) }));
  }

  const reservationScope = z.object({
    branchId: uuid, warehouseId: uuid, externalId: z.string().trim().min(1).max(64),
  });
  const reservationBody = reservationScope.extend({
    lines: z.array(z.object({ sku: z.string().trim().min(1).max(64), qty: qtyString }).strict()).min(1).max(200),
  }).strict();
  for (const action of ["reserve", "release"] as const) {
    app.post(action === "reserve" ? "/web/order-reservations" : "/web/order-reservations/release", async (req, reply) => {
      const s = session(req);
      const body = action === "reserve" ? reservationBody.parse(req.body) : reservationScope.strict().parse(req.body);
      await requireForSession(db, s, "sale.create");
      await assertBranch(db, s.userId, body.branchId);
      await assertWarehouseInBranch(db, body.warehouseId, body.branchId);
      const lines = "lines" in body ? body.lines : [];
      const result = await db.transaction().execute(async trx => {
        const out = await sql<{ result: { reservationId: string; status: string; replayed: boolean } }>`
          SELECT inventory.web_order_reserve(${s.userId}::uuid, ${body.externalId},
            ${body.branchId}::uuid, ${body.warehouseId}::uuid, ${JSON.stringify(lines)}::jsonb, ${action}) AS result
        `.execute(trx);
        return out.rows[0]!.result;
      });
      const stock = await stockWatermarks(body.warehouseId, (lines as ReadonlyArray<{ sku: string }>).map((l) => l.sku));
      return reply.code(result.replayed ? 200 : 201).send({ ...result, stock });
    });
  }

  /**
   * ثبت یک سفارش سایت.
   *
   * پیش‌نویس، اقلام، پرداخت و نهایی‌سازی همه در **یک** تراکنش با درج
   * Inbox. جدا کردنشان یعنی خرابی میانه، فاکتوری نیمه‌کاره جا بگذارد
   * که درآمدش هرگز به دفتر نمی‌رود و کسی دنبالش نمی‌گردد.
   *
   * سند درآمد و COGS اینجا زده نمی‌شود — کار بستن شبانه دوره کانال
   * است (ADR-003). `GET /posting-batches/unposted` زنگ خطر آن است.
   */
  const ingestWebOrder: RouteHandlerMethod = async (req, reply) => {
    const s = session(req);
    const body = webOrderBody.parse(req.body);
    const creditOrder=req.routeOptions.url==="/web/credit-orders";
    if((!creditOrder && body.checkoutHold) || creditOrder !== (body.paymentMethod==="store_credit") || (creditOrder &&
      (!("apiClientId" in s) || !body.siteTotals || body.codDelivered || body.paidAmount!==body.siteTotals.total))){
      throw new InvoiceError("invalid_credit_order","درخواست اعتبار سفارش سایت معتبر نیست.",422);
    }
    if (req.routeOptions.url === "/web/delivered-orders" && body.codDelivered !== true) {
      throw new InvoiceError("delivery_required", "تأیید تحویل سفارش لازم است", 422);
    }
    const stages: string[] = [];
    let stageStart = performance.now();
    function mark(stage: string) {
      const now = performance.now();
      stages.push(`${stage};dur=${(now - stageStart).toFixed(2)}`);
      stageStart = now;
    }

    await assertBranch(db, s.userId, body.branchId);
    await assertWarehouseInBranch(db, body.warehouseId, body.branchId);
    await requireForSession(db, s, "sale.create");

    // ── قیمت سایت از همان دروازه قیمت دستی می‌گذرد ─────────────────
    //
    // نه یک مسیر تازه: `assertMarkdownAllowed` همان تابعی است که صندوق
    // صدا می‌زند (`sales/markdown-gate.ts`). یعنی «کاهش کل» نسبت به
    // قیمت فهرست، برای سفارش سایت هم از همان نردبان
    // `sale.discount` / `sale.discount_high` می‌گذرد.
    //
    // ⚠️ و این همان جایی است که نقش `web` سقفش را می‌گیرد. اگر مالک
    //    بخواهد کمپین سایت سقف داشته باشد، یک UPDATE روی
    //    `permission_rule` است — نه یک Deploy. پیش‌فرض بی‌سقف است و
    //    دلیلش در seed نوشته شده: پول را سایت **قبلاً** گرفته و
    //    فاکتوری که ثبت نشود، درآمدی است که هیچ‌جا نیست.
    //
    // مجوز در تراکنش و با همان قیمت ذخیره‌شدهٔ قلم سنجیده می‌شود.

    // ⚠️ کلید از **شماره سفارش** ساخته می‌شود، نه از هدر کلاینت.
    //    هویت این عملیات همان سفارش است؛ ووکامرسی که دو بار Webhook
    //    بزند باید Replay بگیرد، نه فاکتور دوم.
    mark("access");
    const out = await runOnce<string>(db, {
      key: `woo-order:${body.externalId}`,
      source: "api.web.order",
      payload: {
        actorId: s.userId,
        branchId: body.branchId,
        warehouseId: body.warehouseId,
        externalId: body.externalId,
        lines: body.lines,
        shippingAmount: body.shippingAmount,
        paymentMethod: body.paymentMethod,
        ...(body.checkoutHold && {checkoutHold:body.checkoutHold,customerMobile:body.customerMobile,paymentRef:body.paymentRef}),
        paidAmount: body.paidAmount,
        ...(body.siteTotals && {siteTotals:body.siteTotals}),
        ...(body.codDelivered === undefined ? {} : { codDelivered: body.codDelivered }),
      },
      run: async (trx) => {
        mark("inbox");
        const id = await webOrders.ingest(trx, {
          branchId: body.branchId,
          warehouseId: body.warehouseId,
          externalId: body.externalId,
          lines: body.lines.map((l) => ({
            sku: l.sku,
            qty: l.qty,
            unitPrice: parseMoney(l.unitPrice),
            ...(l.discountAmount === undefined ? {} : { discountAmount: parseMoney(l.discountAmount) }),
          })),
          shippingAmount: parseMoney(body.shippingAmount),
          paymentMethod: body.paymentMethod,
          ...(body.checkoutHold && {checkoutHold:body.checkoutHold}),
          paidAmount: parseMoney(body.paidAmount),
          ...(body.siteTotals && {siteTotals:body.siteTotals}),
          actorId: s.userId,
          ...(body.codDelivered === undefined ? {} : { codDelivered: body.codDelivered }),
          ...(body.customerMobile === undefined
            ? {}
            : { customerMobile: body.customerMobile }),
          customerProfile: body.customerProfile,
          ...(body.customerName === undefined ? {} : { customerName: body.customerName }),
          ...(body.paymentRef === undefined ? {} : { paymentRef: body.paymentRef }),
          ...(body.note === undefined ? {} : { note: body.note }),
        }, (lineTrx, line) => assertMarkdownAllowed(lineTrx, invoices, s, {
          variationId: line.variationId, qty: line.qty, discount: line.discountAmount,
          settingPrice: line.unitPrice, listPrice: line.listPrice,
        }), mark);
        return { value: id, ref: id };
      },
      replay: async (ref) => ref,
    });

    mark(out.replayed ? "replay" : "commit");
    // Acknowledgement needs only the posted header and stock watermark, both read after commit.
    const [invoice, stock] = await Promise.all([
      db.selectFrom("sales.invoice").select(["id","status","payable_amount"])
        .select(sql<string | null>`sales.invoice_display_number(id)`.as("number"))
        .where("id","=",out.value).executeTakeFirst(),
      stockWatermarks(body.warehouseId, body.lines.map(line => line.sku)),
    ]);
    if (!invoice) throw new InvoiceError("invoice_not_found", "فاکتور یافت نشد", 404);
    mark("ack");
    reply.header("server-timing", [`lmc;dur=${reply.elapsedTime.toFixed(2)}`, ...stages].join(", "));
    return reply.code(out.replayed ? 200 : 201).send({
      invoiceId: invoice.id,
      number: invoice.number,
      status: invoice.status,
      // پول در JSON **رشته** است، نه عدد — و `bigint` را هم اصلاً
      // نمی‌شود Serialize کرد. `serializeMoney` تنها مرز تبدیل است.
      payableAmount: serializeMoney(parseMoney(invoice.payable_amount)),
      replayed: out.replayed,
      stock,
    });
  };
  // Historical recovery is read-only. A sale number or a current stock level alone
  // cannot prove that this particular order moved goods out of this warehouse.
  app.get("/web/order-stock-proof", async (req, reply) => {
    const s = session(req);
    const q = reservationScope.pick({branchId:true, warehouseId:true, externalId:true})
      .extend({invoiceId:uuid}).parse(req.query);
    await requireForSession(db, s, "sale.create");
    await assertBranch(db, s.userId, q.branchId);
    await assertWarehouseInBranch(db, q.warehouseId, q.branchId);
    reply.header("Cache-Control", "no-store");
    const result = await sql<{lineNo:number; sku:string; variationId:string; qty:string; stockRev:string}>`
      SELECT l.line_no AS "lineNo", v.sku, v.id AS "variationId", l.qty::text, b.row_version::text AS "stockRev"
      FROM platform.inbox_message msg
      JOIN sales.invoice i ON i.id::text = msg.result_ref
      JOIN sales.invoice_line l ON l.invoice_id = i.id
      JOIN catalog.variation v ON v.id = l.variation_id
      JOIN inventory.stock_balance b ON b.variation_id = v.id AND b.warehouse_id = i.warehouse_id
      WHERE msg.source = 'api.web.order' AND msg.event_id = ${"woo-order:" + q.externalId}
        AND msg.payload->>'actorId' = ${s.userId}
        AND i.id = ${q.invoiceId}::uuid AND i.branch_id = ${q.branchId}::uuid
        AND i.warehouse_id = ${q.warehouseId}::uuid AND i.channel = 'web'
        AND i.status IN ('finalized','paid')
        AND (SELECT -sum(m.qty) FROM inventory.stock_movement m WHERE m.ref_id=i.id
          AND m.ref_type='invoice' AND m.kind='sale' AND m.variation_id=v.id AND m.warehouse_id=b.warehouse_id)
          = (SELECT sum(x.qty) FROM sales.invoice_line x WHERE x.invoice_id=i.id AND x.variation_id=v.id)
      ORDER BY l.line_no`.execute(db);
    return {...q, lines:result.rows};
  });

  app.post("/web/orders", ingestWebOrder);
  app.post("/web/credit-orders", ingestWebOrder);
  // Only the authenticated Woo connector calls this. The browser never supplies a customer id.
  app.post("/web/store-credit",async(req,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const s=session(req);
    if(!("apiClientId" in s)) throw new ScopeError("فقط اتصال فروشگاه مجاز است.");
    const lookup={branchId:uuid, mobile:z.string().regex(/^09[0-9]{9}$/)};
    const target={...lookup,externalId:z.string().regex(/^[1-9][0-9]{0,18}$/)};
    const positive=z.string().regex(/^[1-9][0-9]{0,17}$/);
    const q=z.discriminatedUnion("action",[
      z.object({...lookup,action:z.literal("balance")}),
      z.object({...target,action:z.literal("reserve"),amount:positive,total:positive}),
      z.object({...target,action:z.literal("cancel"),hold:uuid})
    ]).parse(req.body);
    await assertBranch(db,s.userId,q.branchId);
    const webRole=await sql`SELECT 1 FROM identity.user_role WHERE user_id=${s.userId}::uuid
      AND role_code='web' AND (branch_id IS NULL OR branch_id=${q.branchId}::uuid)`.execute(db);
    if(!webRole.rows.length)throw new ScopeError("فقط اتصال فروشگاه مجاز است.");
    await requireForSession(db,s,"sale.create");
    const stale=()=>new InvoiceError("credit_changed","اعتبار یا وضعیت سفارش تغییر کرده است. مبلغ را دوباره بررسی کنید.");
    return db.transaction().execute(async trx=>{
      if(q.action==="reserve")await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`checkout:${q.externalId}`},0))`.execute(trx);
      const c=(await sql<{id:string}>`SELECT c.id FROM sales.customer c JOIN sales.customer_branch b ON b.customer_id=c.id
        WHERE c.mobile_normalized=${q.mobile} AND b.branch_id=${q.branchId}::uuid AND c.status='active' FOR UPDATE OF c`.execute(trx)).rows[0];
      if(!c){
        if(q.action==="balance")return {available:"0"};
        throw stale();
      }
      if(q.action==="cancel"){
        const released=await sql`UPDATE sales.web_credit_use SET cancelled_at=coalesce(cancelled_at,now())
          WHERE id=${q.hold}::uuid AND checkout AND customer_id=${c.id}::uuid AND actor_id=${s.userId}::uuid
            AND branch_id=${q.branchId}::uuid AND external_id=${q.externalId} AND invoice_id IS NULL RETURNING id`.execute(trx);
        if(!released.rows.length)throw stale();
        return {released:true};
      }
      const available=(await sql<{amount:string}>`SELECT sales.spendable_credit(${c.id}::uuid,NULL,ARRAY[${q.branchId}::uuid])::text amount`.execute(trx)).rows[0]!.amount;
      if(q.action==="balance")return {available};
      if(BigInt(q.amount)>BigInt(q.total))throw stale();
      const existing=await sql<{id:string}>`SELECT id FROM sales.web_credit_use WHERE checkout AND actor_id=${s.userId}::uuid
        AND branch_id=${q.branchId}::uuid AND external_id=${q.externalId} AND amount=${q.amount}::numeric AND total=${q.total}::numeric
        AND customer_id=${c.id}::uuid AND cancelled_at IS NULL AND invoice_id IS NULL`.execute(trx);
      if(existing.rows[0])return {hold:existing.rows[0].id,amount:q.amount};
      if(BigInt(q.amount)>BigInt(available))throw stale();
      const saved=await sql<{id:string}>`INSERT INTO sales.web_credit_use(customer_id,branch_id,actor_id,external_id,amount,total,checkout)
        SELECT ${c.id}::uuid,${q.branchId}::uuid,${s.userId}::uuid,${q.externalId},${q.amount}::numeric,${q.total}::numeric,true
        WHERE NOT EXISTS(SELECT FROM platform.inbox_message WHERE source='api.web.order' AND event_id=${`woo-order:${q.externalId}`})
        ON CONFLICT DO NOTHING RETURNING id`.execute(trx);
      if(!saved.rows[0])throw stale();
      return {hold:saved.rows[0].id,amount:q.amount};
    });
  });

  // Separate from order ingestion so an old order can fill missing profile data
  // without replaying a payment, stock movement or sale.
  app.post("/web/customer-profile",async req=>{
    const s=session(req);
    if(!("apiClientId" in s)) throw new InvoiceError("connector_required","فقط اتصال فروشگاه مجاز است.",403);
    const body=webOrderBody.pick({externalId:true,customerMobile:true,customerName:true,customerProfile:true}).parse(req.body);
    return db.transaction().execute(async trx=>{
      const matched=await sql<{id:string;customer:string;branch:string}>`SELECT i.id,c.id customer,i.branch_id branch
        FROM platform.inbox_message msg JOIN sales.invoice i ON i.id::text=msg.result_ref JOIN sales.customer c ON c.id=i.customer_id
        WHERE msg.event_id=${`woo-order:${body.externalId}`} AND msg.source='api.web.order' AND msg.payload->>'actorId'=${s.userId}
          AND i.channel='web' AND i.status NOT IN ('cancelled','draft') AND c.status='active'
          AND c.mobile_normalized=sales.normalize_mobile(${body.customerMobile??""}) FOR UPDATE OF c`.execute(trx);
      const row=matched.rows[0];
      if(!row) throw new InvoiceError("profile_mismatch","سفارش و شمارهٔ مشتری با فاکتور ثبت‌شده مطابقت ندارند.",409);
      await assertBranch(trx,s.userId,row.branch);
      await requireForSession(trx,s,"sale.create");
      const skus=await sql<{sku:string}>`SELECT v.sku FROM sales.invoice_line l JOIN catalog.variation v ON v.id=l.variation_id
        WHERE l.invoice_id=${row.id}::uuid`.execute(trx);
      await webOrders.completeProfile(trx,row.customer,row.id,{branchId:row.branch,customerName:body.customerName,
        customerProfile:body.customerProfile},skus.rows.map(v=>v.sku));
      return {accepted:true};
    });
  });
  // مسیر مجزا جلوی حذف بی‌صدای فیلد تخفیف روی API قدیمی در استقرار تدریجی را می‌گیرد.
  app.post("/web/discounted-orders", ingestWebOrder);
  app.post("/web/delivered-orders", ingestWebOrder);

  /**
   * خوراک موجودی — تا سایت بیش از موجودی نفروشد.
   *
   * ── کلید اتصال `variationId` است، نه SKU و نه نام ────────────────
   *
   * نام کالا در سایت و در حسابداری عمداً یکی نیست — تصمیم سئویی مالک.
   * SKU هم می‌تواند روزی عوض شود. پس خوراک `variationId` می‌فرستد و
   * افزونه آن را در متای کالا نگه می‌دارد؛ از آن به بعد نام و SKU هر
   * دو می‌توانند آزادانه فرق کنند بدون اینکه اتصال بشکند.
   *
   * SKU هنوز می‌آید، ولی فقط برای **یک بار** برقرار کردن اتصال روی
   * سایتی که هنوز متا ندارد. پس از آن، متا حرف آخر را می‌زند.
   *
   * ── قیمت حالا هست ────────────────────────────────────────────────
   *
   * تصمیم مالک: قیمت مرجع در حسابداری است و سایت از آن به‌روز می‌شود.
   * قیمت از `catalog.price` در **لحظه درخواست** خوانده می‌شود، از
   * فهرست قیمتی که خواسته شده (پیش‌فرض `default`).
   *
   * ⚠️ این با «قیمت سفارش سایت از کلاینت می‌آید» تعارض ندارد و آن
   *    قاعده سر جایش است: آنجا صحبت از **چیزی است که مشتری پرداخت
   *    کرده** و باید همان در دفتر بنشیند. اینجا صحبت از عددی است که
   *    ویترین **نشان می‌دهد**. اگر این دو در لحظه‌ای فرق کنند، همان
   *    که مشتری دیده و پرداخته درست است.
   *
   * `reserved` کم می‌شود: کالایی که در سبدی رزرو شده، برای سایت
   * موجود نیست.
   */
  app.get("/web/stock", async (req) => {
    const s = session(req);
    const query = z
      .object({
        warehouseId: uuid,
        variationId: uuid.optional(),
        /** فقط کالاهایی که پس از این زمان تغییر کرده‌اند. */
        since: z.string().datetime().optional(),
        sinceId: uuid.optional(),
        // A time-only checkpoint from an earlier catalog cannot cover never-stocked variants.
        restartCatalog: z.literal("1").optional(),
        limit: z.coerce.number().int().min(1).max(5000).default(1000),
        /** کدام فهرست قیمت به سایت برود. */
        priceList: z.string().trim().min(1).max(40).default("default"),
      })
      .parse(req.query ?? {});

    await requireForSession(db, s, "sale.create");

    const wh = await db
      .selectFrom("inventory.warehouse")
      .select("branch_id")
      .where("id", "=", query.warehouseId)
      .executeTakeFirst();
    if (!wh) throw new InvoiceError("warehouse_not_found", "انبار یافت نشد", 404);
    await assertBranch(db, s.userId, wh.branch_id);

    // Keep PostgreSQL microseconds throughout. A UUID breaks ties in batch imports.
    const after = query.since && !query.restartCatalog
      ? query.sinceId
        ? sql`WHERE (changed_at, variation_id) > (${query.since}::timestamptz, ${query.sinceId}::uuid)`
        : sql`WHERE changed_at > ${query.since}::timestamptz`
      : sql``;
    const result = await sql<{
      variation_id: string; sku: string; status: string; available: string;
      row_version: string; price: string | null; updated_at: string;
    }>`
      WITH feed AS (
        SELECT v.id AS variation_id, v.sku, v.status,
               CASE WHEN v.status = 'active' THEN greatest(0, b.on_hand - b.reserved)
                    ELSE 0 END AS available,
               coalesce(b.row_version, 0) AS row_version, price.amount AS price,
               greatest(v.created_at, b.updated_at, price.valid_from, last_end.valid_to) AS changed_at
          FROM catalog.variation v
          LEFT JOIN inventory.stock_balance b
            ON b.variation_id = v.id AND b.warehouse_id = ${query.warehouseId}::uuid
          LEFT JOIN LATERAL (
            SELECT amount, valid_from FROM catalog.price
             WHERE variation_id = v.id AND price_list = ${query.priceList}
               AND valid_from <= now() AND (valid_to IS NULL OR valid_to > now())
             ORDER BY valid_from DESC, id DESC LIMIT 1
          ) price ON true
          LEFT JOIN LATERAL (
            SELECT max(valid_to) AS valid_to FROM catalog.price
             WHERE variation_id = v.id AND price_list = ${query.priceList} AND valid_to <= now()
          ) last_end ON true
         ${query.variationId ? sql`WHERE v.id = ${query.variationId}::uuid` : sql``}
      )
      SELECT variation_id, sku, status, trim_scale(available)::text AS available, row_version::text, price::text,
             to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
        FROM feed ${after} ORDER BY changed_at, variation_id LIMIT ${query.limit}
    `.execute(db);
    const rows = result.rows;

    return {
      warehouseId: query.warehouseId,
      /**
       * زمان آخرین سطر — سایت همین را در درخواست بعدی `since`
       * می‌فرستد. با ساعت خودِ سایت کار نمی‌کند: اختلاف ساعت میان دو
       * ماشین یعنی یا تغییری جا بیفتد یا هر بار همه‌چیز دوباره
       * فرستاده شود.
       */
      cursor: rows.at(-1)?.updated_at ?? null,
      cursorId: rows.at(-1)?.variation_id ?? null,
      priceList: query.priceList,
      items: rows.map((r) => ({
        /** کلید اتصال — افزونه همین را در متای کالا نگه می‌دارد. */
        variationId: r.variation_id,
        /** فقط برای برقرار کردن اتصال اولیه، نه برای تطبیق همیشگی. */
        sku: r.sku,
        // کالای غیرفعال «صفر» است، نه «غایب»: اگر از خوراک حذف شود،
        // سایت عدد قبلی‌اش را نگه می‌دارد و می‌فروشد.
        available: r.available,
        // `null` یعنی «این کالا در این فهرست قیمت ندارد» — که با
        // «قیمتش صفر است» یکی نیست. افزونه باید ردش کند، نه اینکه
        // کالا را مجانی کند.
        price: r.price === null ? null : serializeMoney(parseMoney(r.price)),
        /** واترمارک همین سطر؛ با `stockRev` در Push و پاسخ رزرو/سفارش مقایسه‌پذیر است. */
        stockRev: String(r.row_version),
        /** وضعیت جزو محتوای عکس است: تغییرش در Core واترمارک را جلو می‌برد (۰۹۷). */
        active: r.status === "active",
      })),
    };
  });
  /**
   * خوراک خرید حضوری — تا سفارش فروشگاه در حساب کاربری سایت دیده شود.
   *
   * ── چرا Pull است و نه Push ────────────────────────────────────────
   *
   * همان الگوی خوراک موجودی. اگر سامانه به سایت Push می‌کرد، باید
   * آدرس و کلید سایت را می‌دانست و در قطعی سایت صف نگه می‌داشت. با
   * Pull، سایت هر وقت توانست می‌آید و مکان‌نما جای صف را می‌گیرد.
   *
   * ── حلقه بازگشتی: سفارش سایت هرگز برنمی‌گردد ─────────────────────
   *
   * `channel <> 'web'` یک نگهبان **در سرور** است، نه یک قرارداد در
   * افزونه. سفارشی که از سایت آمده اگر دوباره به سایت برود، افزونه
   * رکورد تازه می‌سازد، آن رکورد شاید Webhook بزند، و چرخه بسته
   * می‌شود. دو نگهبان داریم — این یکی و یکی در افزونه — چون یکی‌شان
   * روزی با یک تغییر بی‌ربط برداشته می‌شود.
   *
   * ── فقط مشتری شناخته‌شده ─────────────────────────────────────────
   *
   * بدون شماره موبایل، حسابی در سایت ساختنی نیست و رکورد به هیچ‌کس
   * نمی‌چسبد. فروش ناشناس عادی است و اینجا فقط رد می‌شود.
   *
   * ⚠️ این خوراک **اثر مالی ندارد**: نه سندی می‌زند، نه موجودی را
   *    تکان می‌دهد. کالا در همان `finalize_invoice` از انبار رفته.
   */
  app.get("/web/instore-purchases", async (req) => {
    const s = session(req);
    if (!("apiClientId" in s)) {
      throw new ScopeError("خوراک خرید مشتریان فقط از طریق کلید اتصال سایت در دسترس است");
    }
    const query = z
      .object({
        branchId: uuid,
        invoiceId: uuid.optional(),
        /**
         * مکان‌نمای صفحه قبل — از پاسخ پیشین، نه از ساعت سایت.
         *
         * ⚠️ **رشته می‌ماند و به `Date` تبدیل نمی‌شود.** `timestamptz`
         *    پستگرس میکروثانیه دارد و `Date` جاوااسکریپت میلی‌ثانیه؛
         *    رفتنِ مقدار از میان `Date` یعنی مکان‌نما کمی **عقب‌تر**
         *    از سطر واقعی برگردد و همان سطر در هر دور دوباره بیاید.
         *    سایت آن خرید را برای همیشه تکراری می‌دید.
         */
        since: z.string().min(1).max(40).optional(),
        sinceId: uuid.optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .parse(req.query ?? {});

    await requireForSession(db, s, "sale.create");
    await assertBranch(db, s.userId, query.branchId);

    let q = db
      .selectFrom("sales.invoice as i")
      .innerJoin("sales.customer as c", "c.id", "i.customer_id")
      .select([
        "i.id",
        sql<string | null>`sales.invoice_display_number(i.id)`.as("number"),
        "i.channel",
        "i.occurred_at",
        // با دقت کامل و به‌شکل متن — همان چیزی که مکان‌نما می‌شود.
        sql<string>`to_char(i.finalized_at at time zone 'UTC',
                            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as("finalized_at"),
        "i.net_amount",
        "i.discount_amount",
        "i.shipping_amount",
        "i.payable_amount",
        "c.mobile_normalized",
        "c.full_name",
      ])
      .where("i.branch_id", "=", query.branchId)
      // «فاکتور واقعی» چهار وضعیت دارد، نه دو تا: فاکتوری که مرجوعی
      // خورده هم یک خرید واقعی بوده و باید در حساب مشتری بماند.
      .where("i.status", "in", ["finalized", "paid", "partially_returned", "returned"])
      // نگهبان حلقه — سفارشی که از سایت آمده به سایت برنمی‌گردد. و خرید
      // اینستاگرام «خرید حضوری» نیست؛ برچسب نادرست در حساب مشتری سایت نمی‌سازد
      // (همان قاعدهٔ Trigger اعلان در مهاجرت ۱۰۲).
      .where("i.channel", "not in", ["web", "instagram"])
      .where(sql<boolean>`sales.exchange_receipt_root(i.id)=i.id`)
      .where("i.finalized_at", "is not", null)
      .where("c.mobile_normalized", "is not", null)
      .orderBy("i.finalized_at", "asc")
      .orderBy("i.id", "asc")
      .limit(query.limit);

    // اعلان Push فقط همان فاکتور را می‌خواهد؛ مجوز و دامنهٔ شعبه بالا حفظ می‌شوند.
    if (query.invoiceId) q = q.where("i.id", "=", query.invoiceId);

    // مکان‌نمای مرکب: دو فاکتور می‌توانند در یک لحظه نهایی شوند و
    // مکان‌نمای تک‌ستونی یا یکی‌شان را جا می‌اندازد یا هر بار
    // دوباره‌اش می‌فرستد.
    if (query.since) {
      // مقایسه در SQL و روی `timestamptz` — نه در TypeScript. تبدیل
      // متن به `Date` و برگرداندنش، میکروثانیه را می‌خورد.
      const at = query.since;
      const id = query.sinceId;
      q =
        id === undefined
          ? q.where(sql<boolean>`i.finalized_at > ${at}::timestamptz`)
          : q.where(
              sql<boolean>`(i.finalized_at, i.id) > (${at}::timestamptz, ${id}::uuid)`,
            );
    }

    const rows = await q.execute();

    const lines =
      rows.length === 0
        ? []
        : await db
            .selectFrom("sales.invoice_line as l")
            .innerJoin("catalog.variation as v", "v.id", "l.variation_id")
            .innerJoin("catalog.product as p", "p.id", "v.product_id")
            .select([
              "l.invoice_id",
              "l.line_no",
              "l.qty",
              "l.unit_price",
              "l.discount_amount",
              "l.net_amount",
              "v.id as variation_id",
              "v.sku",
              "v.color",
              "v.size",
              "p.name_internal",
              "p.name_web",
            ])
            .where(
              "l.invoice_id",
              "in",
              rows.map((r) => r.id),
            )
            .orderBy("l.invoice_id")
            .orderBy("l.line_no")
            .execute();

    const byInvoice = new Map<string, typeof lines>();
    for (const l of lines) {
      const list = byInvoice.get(l.invoice_id);
      if (list) list.push(l);
      else byInvoice.set(l.invoice_id, [l]);
    }

    const last = rows.at(-1);
    return {
      branchId: query.branchId,
      cursor: last?.finalized_at ?? null,
      cursorId: last?.id ?? null,
      items: rows.map((r) => ({
        /** هویت این خرید در سایت — افزونه با همین Replay را می‌گیرد. */
        invoiceId: r.id,
        number: r.number,
        channel: r.channel,
        occurredAt: r.occurred_at,
        finalizedAt: r.finalized_at,
        customer: {
          mobile: r.mobile_normalized,
          name: r.full_name,
        },
        netAmount: serializeMoney(parseMoney(r.net_amount)),
        discountAmount: serializeMoney(parseMoney(r.discount_amount)),
        shippingAmount: serializeMoney(parseMoney(r.shipping_amount)),
        payableAmount: serializeMoney(parseMoney(r.payable_amount)),
        lines: (byInvoice.get(r.id) ?? []).map((l) => ({
          variationId: l.variation_id,
          sku: l.sku,
          // نام **مشتری‌پسند** می‌رود، نه نام داخلی: این رکورد را
          // خودِ مشتری در حساب کاربری‌اش می‌بیند. اگر افزونه کالا را
          // با متا پیدا کند نام سایت را نشان می‌دهد و این فقط جای
          // خالی را پر می‌کند — ولی جای خالی هم نباید نام انبارداری
          // باشد.
          name: l.name_web ?? l.name_internal,
          color: l.color,
          size: l.size,
          qty: String(l.qty),
          unitPrice: serializeMoney(parseMoney(l.unit_price)),
          discountAmount: serializeMoney(parseMoney(l.discount_amount)),
          netAmount: serializeMoney(parseMoney(l.net_amount)),
        })),
      })),
    };
  });
}
