import { readExchangeReceipt } from "../sales/exchange-receipt.ts";
/**
 * مسیرهای عمومی — بدون نشست، بدون کوکی.
 *
 * امروز فقط یکی: صفحه فاکتور مشتری، همان لینکی که در پیامک می‌رود.
 *
 * ── چرا اصلاً یک مسیر بدون احراز هویت ───────────────────────────────
 *
 * مشتری حساب کاربری ندارد و نباید داشته باشد. ساختن حساب برای دیدن یک
 * فاکتور، یعنی هیچ‌کس فاکتورش را نمی‌بیند.
 *
 * ── و چه چیزی جای احراز هویت را می‌گیرد ─────────────────────────────
 *
 * توکن ۲۴ بایت تصادفی روی خودِ فاکتور (`sales.ensure_public_token`).
 * شمردنی نیست و حدس‌زدنی هم.
 *
 * سه چیز که این مسیر را از یک نشت جدا می‌کند:
 *
 * ۱. **فقط فاکتور نهایی‌شده.** پیش‌نویس هنوز سبد است، نه سند؛ و
 *    فاکتور باطل‌شده نباید مثل یک فاکتور معتبر دیده شود.
 * ۲. **پاسخ یکسان برای توکن غلط و فاکتور نامناسب.** اگر «یافت نشد» و
 *    «هست ولی پیش‌نویس است» دو پاسخ می‌گرفتند، همان تفاوت یک راه
 *    شمارش بود.
 * ۳. **`X-Robots-Tag: noindex`.** لینکی که در پیامک می‌رود ممکن است در
 *    یک پیام‌رسان باز شود و خزنده‌اش دنبالش کند. فاکتور مشتری نباید
 *    در گوگل پیدا شود.
 */
import { receiptMobile, registerCustomerReceipts } from "./customer-receipts.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import type { Db } from "../db/client.ts";
import { parseMoney } from "../lib/money.ts";
import { STORE_BRAND } from "../lib/store-brand.ts";
import {
  invoicePage,
  receiptFooterFromSettings,
  INVOICE_PAGE_CSP,
  type InvoicePageLine,
} from "../sales/invoice-page.ts";

/** مسیرهایی که این ماژول ثبت می‌کند و باید در فهرست عمومی باشند. */
export const PUBLIC_ROUTE_PATHS = ["/i/:token", "/customer-receipts", "/customer-receipts/start", "/customer-receipts/verify","/customer-receipts/logout","/customer-receipts/view/:id"] as const;

const tokenParam = z.object({
  // همان الفبای base64url که `ensure_public_token` می‌سازد. طول ثابت
  // نیست چون padding حذف می‌شود، ولی الگو هست: هر چیز دیگری اصلاً به
  // دیتابیس نمی‌رسد.
  token: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/),
});

interface Row {
  id: string;
  allowed: boolean;
  number: string;
  occurred_at: Date;
  customer_name: string | null;
  net_amount: string;
  tax_amount: string;
  shipping_amount: string;
  payable_amount: string;
  paid_amount: string;
  exchange_amount: string;
  due_amount: string;
  shop_name: string | null;
  timezone: string;
  return_hours: string | null;
  site_url: string | null;
}

export function registerPublicRoutes(app: FastifyInstance, deps: { db: Db; master?: string | undefined }): void {
  const { db } = deps;
  registerCustomerReceipts(app,db,deps.master);

  // تنها مسیر محتوایی بی‌نشست: سقف نرخ به‌ازای IP (یافتهٔ ممیزی LM-23).
  // توکن ۲۴ بایتی حدس‌زدنی نیست؛ این سقف جلوی پیمایش انبوه و بار بی‌حساب را
  // می‌گیرد. شصت در دقیقه برای مشتری‌ای که لینک پیامکش را باز می‌کند بس است.
  const limits = {config:{rateLimit:{max:60,timeWindow:"1 minute"}}};
  app.get("/i/:token",limits,async(req,reply)=>{
    const parsed=tokenParam.safeParse(req.params);
    if (!parsed.success) return notFound(reply);
    return render(req,reply,parsed.data.token,null);
  });
  app.get("/customer-receipts/view/:id",limits,async(req,reply)=>{
    const id=z.object({id:z.uuid()}).safeParse(req.params);
    if (!id.success) return notFound(reply);
    return render(req,reply,null,id.data.id);
  });
  async function render(req:FastifyRequest,reply:FastifyReply,token:string|null,id:string|null) {
    const mobile=await receiptMobile(db,req);
    if(id && !mobile)return notFound(reply);


    const head = await sql<Row>`
      SELECT i.id, (c.mobile_normalized=${mobile} OR (i.public_token IS NOT NULL AND
        clock_timestamp()<coalesce(i.public_token_issued_at, (SELECT introduced_at FROM platform.receipt_link_policy WHERE singleton))
        +make_interval(days=>platform.setting_text('receipt.link_days','30')::int))) IS TRUE AS allowed,
             sales.invoice_display_number(i.id) AS number, i.occurred_at,
             coalesce(i.receipt_customer_name,c.full_name) AS customer_name,
             i.net_amount::text, i.tax_amount::text, i.shipping_amount::text,
             i.payable_amount::text, i.paid_amount::text,
             sales.exchange_in(i.id)::text AS exchange_amount,
             greatest(i.payable_amount
               -coalesce((SELECT sum(r.net_amount+r.tax_amount+r.shipping_amount-r.refund_amount)
                 FROM sales.sale_return r WHERE r.invoice_id=i.id AND r.status='posted'),0)
               -coalesce((SELECT sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END)
                 FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code
                 WHERE p.invoice_id=i.id AND m.kind<>'credit' AND p.status IN ('succeeded','settled','reconciled')),0)
               +sales.exchange_out(i.id)-sales.exchange_in(i.id),0)::text AS due_amount,
             (SELECT b.name FROM platform.branch b WHERE b.id = i.branch_id) AS shop_name,
             platform.setting_text('platform.timezone', 'Asia/Tehran') AS timezone,
             (SELECT value::text FROM platform.setting WHERE key = 'return.window_hours') AS return_hours,
             platform.setting_text('web.site_url', '') AS site_url
        FROM sales.invoice i
        LEFT JOIN sales.customer c ON c.id = i.customer_id
       WHERE ${id ? sql`i.id=${id}::uuid AND c.mobile_normalized=${mobile}` : sql`i.public_token=${token}`}
         -- فقط سند واقعی. پیش‌نویس هنوز سبد است و باطل‌شده دیگر سند
         -- نیست؛ هیچ‌کدام نباید مثل فاکتور معتبر دیده شوند.
         AND i.status IN ('finalized','paid','partially_returned','returned')
    `.execute(db);

    const row = head.rows[0];
    if (!row) return notFound(reply);
    if (!row.allowed) return reply.header("Cache-Control","no-store").header("Referrer-Policy","no-referrer").redirect("../customer-receipts",303);

    const lines = await sql<{
      product_name: string;
      color: string | null;
      size: string | null;
      qty: string;
      list_price: string | null;
      unit_price: string;
      discount_amount: string;
      net_amount: string;
    }>`
      SELECT p.name_internal AS product_name, v.color, v.size,
             l.qty::text, l.unit_price::text, l.list_price::text,
             l.discount_amount::text, l.net_amount::text
        FROM sales.invoice_line l
        JOIN sales.invoice    i ON i.id = l.invoice_id
        JOIN catalog.variation v ON v.id = l.variation_id
        JOIN catalog.product   p ON p.id = v.product_id
       WHERE i.id = ${row.id}::uuid
       ORDER BY l.line_no
    `.execute(db);

    const pageLines: InvoicePageLine[] = lines.rows.map((l) => ({
      productName: l.product_name,
      color: l.color,
      size: l.size,
      qty: l.qty,
      unitPrice: parseMoney(l.unit_price),
      listPrice: l.list_price === null ? null : parseMoney(l.list_price),
      discountAmount: parseMoney(l.discount_amount),
      netAmount: parseMoney(l.net_amount),
    }));

    const family = await readExchangeReceipt(db,row.id);
    const html = invoicePage(
      {
        number: row.number,
        occurredAt: row.occurred_at,
        shopName: STORE_BRAND,
        customerName: row.customer_name,
        lines: pageLines,
        netAmount: parseMoney(row.net_amount),
        taxAmount: parseMoney(row.tax_amount),
        shippingAmount: parseMoney(row.shipping_amount),
        payableAmount: parseMoney(row.payable_amount),
        paidAmount: parseMoney(row.paid_amount),
        exchangeAmount: parseMoney(row.exchange_amount),
        dueAmount: parseMoney(row.due_amount),
        ...(family && { ...family, dueAmount: BigInt(family.remaining), exchangeAmount: 0n }),
        ...receiptFooterFromSettings(row),
      },
      row.timezone,
    );

    return reply
      .code(200)
      .header("content-type", "text/html; charset=utf-8")
      .header("content-security-policy", INVOICE_PAGE_CSP)
      // فاکتور مشتری نباید در گوگل پیدا شود.
      .header("x-robots-tag", "noindex, nofollow")
      // و نباید در Cache واسط بماند: لینک عمومی است ولی محتوا شخصی.
      .header("cache-control", "private, no-store")
      .send(html);
  }
}

/**
 * یک پاسخ، برای هر دلیلِ ندیدن.
 *
 * توکن غلط، فاکتور پیش‌نویس و فاکتور باطل‌شده همه همین را می‌گیرند —
 * تفاوتشان یک راه شمارش بود.
 */
function notFound(reply: {
  code: (n: number) => {
    header: (k: string, v: string) => {
      header: (k: string, v: string) => { send: (b: string) => unknown };
    };
  };
}): unknown {
  return reply
    .code(404)
    .header("content-type", "text/html; charset=utf-8")
    .header("content-security-policy", INVOICE_PAGE_CSP)
    .send(
      `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8">
<title>یافت نشد</title>
<style>body{font-family:Vazirmatn,Tahoma,sans-serif;background:#EDEBF2;color:#14121C;
display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:24px}</style>
<div><h1>این فاکتور در دسترس نیست</h1>
<p>ممکن است لینک ناقص کپی شده باشد. لطفاً دوباره از پیامک بازش کنید.</p></div></html>`,
    );
}
