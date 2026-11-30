/**
 * «سفارش‌های سایت» برای مدیر — فقط‌خواندنی.
 *
 *   GET  /web/orders?page=&status=&from=&to=&payment=&shipping=&until=   فهرست ۲۰تایی، تازه‌ترین اول
 *   POST /web/orders/search   {…همان فیلترها, q}                        همان فهرست با جست‌وجو؛ فقط‌خواندنی
 *   GET  /web/orders/:orderId?items=&notes=                             جزئیات، اقلام و یادداشت صفحه‌بندی‌شده
 *
 * - **مجوز:** `web.orders.view` از `identity.can()`. در Seed فقط مدیر آن را دارد (مهاجرت ۱۰۱).
 * - **دامنه:** دامنهٔ شعبهٔ انبار سایت **پیش از** هر درخواست بیرونی سنجیده می‌شود، همان قاعدهٔ تست اتصال.
 * - **مسیر خواندن:** هیچ چیزی در Core یا سایت نوشته نمی‌شود. خواندن از راه دروازهٔ امضاشدهٔ
 *   `signedWooPost` است. هر شکست اتصال یا قرارداد `unavailable` با دلیل است؛ «فهرست خالی» گفته نمی‌شود.
 * - **پاسخ:** `no-store`، و سقف نرخ دارد چون هر درخواست به سایت بیرونی می‌رود.
 * - **عبارت جست‌وجو (`q`، شاید تلفن یا ایمیل) هرگز در نشانی نیست** (بازبینی ریشه روی 2a4e62e): لاگ دسترسی
 *   JSON در `ops/deploy/Caddyfile` نشانی کامل را بی پوشاندن نگه می‌دارد. پس جست‌وجو فقط در بدنهٔ
 *   `POST /web/orders/search` است و `GET` با `q` رد می‌شود. POST اینجا فقط‌خواندنی است: چیزی نمی‌نویسد، پس
 *   `Idempotency-Key` لازم ندارد؛ CSRF مثل هر POST نشست اعمال می‌شود.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { AuthError } from "../auth/service.ts";
import { requireForSession } from "../auth/permission.ts";
import { assertBranch } from "../sales/scope.ts";
import { wooSigningKey } from "../lib/private-key-file.ts";
import { readWooSite } from "../platform/woocommerce-site.ts";
import { hasControlChars } from "../lib/text.ts";
import {
  makeWooOrdersReader, WOO_ORDERS_PAGE_MAX, WOO_PAYMENT_ID, WOO_SHIPPING_ID, type WooOrdersReader, type WooOrdersSite,
} from "../platform/woocommerce-orders.ts";

const RATE = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

export function registerWebOrdersRoutes(app: FastifyInstance, db: Db, secret: string | undefined,
  reader?: WooOrdersReader) {
  function forRequest(req: FastifyRequest, reference: string) {
    return reader ?? makeWooOrdersReader({ onAttempt(event) {
      const fields = { correlationId: req.id, reference, ...event };
      if (event.reason !== "response" || event.status !== 200) req.log.warn(fields, "woocommerce.orders.read");
      else req.log.info(fields, "woocommerce.orders.read");
    } });
  }

  function result<T extends { state: string; code?: string }>(req: FastifyRequest, reference: string, data: T, fetchedAt: string) {
    if (data.state !== "unavailable") return { ...data, fetchedAt };
    req.log.warn({ correlationId: req.id, reference, reason: data.code }, "woocommerce.orders.unavailable");
    return { ...data, fetchedAt, reference };
  }
  /** مجوز، سپس دامنه، سپس سایت — هیچ‌کدام پس از درخواست بیرونی نیست. */
  async function site(req: FastifyRequest): Promise<WooOrdersSite | { state: "unavailable"; code: string; message: string }> {
    if (!req.session) throw new AuthError("no_session", "وارد نشده‌اید");
    await requireForSession(db, req.session, "web.orders.view");
    const signingKey = await wooSigningKey(secret);
    const local = await readWooSite(db, signingKey);
    if (!local.warehouseId) {
      return { state: "unavailable", code: "warehouse", message: "انبار سایت تعیین نشده یا معتبر نیست؛ web.stock_warehouse را بررسی کنید." };
    }
    await assertBranch(db, req.session.userId, local.branchId);
    if (!local.siteUrl) return { state: "unavailable", code: "site_url", message: "نشانی سایت (web.site_url) تنظیم نشده است." };
    return { siteUrl: local.siteUrl, secret: signingKey, branchId: local.branchId, warehouseId: local.warehouseId };
  }

  /** فیلترهای فهرست؛ `coerce` چون GET رشته می‌دهد و بدنهٔ POST عدد. */
  const filters = {
    page: z.coerce.number().int().min(1).max(WOO_ORDERS_PAGE_MAX).default(1),
    status: z.enum(["processing", "completed"]).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    payment: z.string().regex(WOO_PAYMENT_ID).optional(),
    shipping: z.string().regex(WOO_SHIPPING_ID).optional(),
    until: z.coerce.number().int().min(1).max(4102444800).optional(),
  };
  const range = (v: { from?: string | undefined; to?: string | undefined }) => !v.from || !v.to || v.from <= v.to;

  async function list(req: FastifyRequest, reply: FastifyReply, q: z.infer<z.ZodObject<typeof filters>>, search: string | null) {
    const s = await site(req);
    reply.header("cache-control", "no-store");
    const fetchedAt = new Date().toISOString();
    const reference = randomUUID();
    if ("state" in s) return result(req, reference, s, fetchedAt);
    return result(req, reference, await forRequest(req, reference).page(s, {
      page: q.page, status: q.status ?? null, search, dateFrom: q.from ?? null, dateTo: q.to ?? null,
      paymentMethod: q.payment ?? null, shippingMethod: q.shipping ?? null, until: q.until ?? null,
    }), fetchedAt);
  }

  app.get("/web/orders", RATE, async (req, reply) => {
    // strict: `q` در نشانی پذیرفته نمی‌شود، نه اینکه نادیده گرفته شود.
    const q = z.object(filters).strict().refine(range).parse(req.query);
    return list(req, reply, q, null);
  });

  app.post("/web/orders/search", RATE, async (req, reply) => {
    const b = z.object({ ...filters, q: z.string().trim().min(1).max(100).refine(v => !hasControlChars(v)) })
      .strict().refine(range).parse(req.body);
    return list(req, reply, b, b.q);
  });

  app.get("/web/orders/:orderId", RATE, async (req, reply) => {
    const p = z.object({ orderId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().parse(req.params);
    const q = z.object({
      items: z.coerce.number().int().min(1).max(10000).default(1),
      notes: z.coerce.number().int().min(1).max(10000).default(1),
    }).strict().parse(req.query);
    const s = await site(req);
    reply.header("cache-control", "no-store");
    const fetchedAt = new Date().toISOString();
    const reference = randomUUID();
    if ("state" in s) return result(req, reference, s, fetchedAt);
    return result(req, reference, await forRequest(req, reference).order(s, p.orderId, q.items, q.notes), fetchedAt);
  });
}
