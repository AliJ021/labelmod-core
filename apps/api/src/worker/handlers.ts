/** صف ممکن است یک رویداد را چند بار تحویل دهد. وضعیت رسید را جدا از پایان کار صف نگه می‌داریم. */
import { sql } from "kysely";
import { deliverSmsChallenge } from "../auth/sms-factor.ts";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { parseMoney } from "../lib/money.ts";
import { toToman } from "../sales/invoice-page.ts";
import { deliverReceiptOtp } from "../http/customer-receipts.ts";
import { sendManagerDigest } from "./digest.ts";
import { invoiceText } from "./sms-copy.ts";
import { SmsError, toLocalMobile, type SmsSender } from "./sms.ts";
import type { NotifySettings } from "./settings.ts";
import type { WebhookSender } from "./webhook.ts";
import type { WebPushMessage, WebPushSender } from "./web-push.ts";

export interface HandlerContext {
  db: Db;
  settings: NotifySettings;
  sms: SmsSender;
  smsCredentialKey?: string | undefined;
  /**
   * ⚠️ تا امروز اینجا نبود و **هیچ Handlerی Webhook نمی‌فرستاد** — در
   *    حالی که `notify.webhook_enabled` در صفحهٔ تنظیمات وعدهٔ «ارسال
   *    لینک فاکتور» می‌داد و `makeWebhookSender` نوشته و تست شده بود.
   *    یک کلید تنظیم که روشن‌کردنش هیچ کاری نمی‌کند، بدتر از نبودنش است.
   */
  webhook: WebhookSender;
  /** ارسال لحظه‌ای موجودی و قیمت به سایت — ADR-007. */
  webPush: WebPushSender;
}

export interface OutboxMessage {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
  attempts: number;
}

/** نتیجه یک Handler. `skipped` یعنی «کاری نبود»، نه «نشد». */
export interface HandlerResult {
  done: true;
  note: string;
  skipped?: boolean;
}

/**
 * فاکتور نهایی شد → پیامک به مشتری، با لینک فاکتور.
 *
 * ⚠️ لینک از `platform.public_url` ساخته می‌شود، نه از هدر درخواست:
 *    Worker درخواستی ندارد که هدری داشته باشد، و هدر `Host` را کلاینت
 *    می‌فرستد — لینکی که از آن ساخته شود، به دامنه‌ای می‌رفت که مهاجم
 *    انتخاب کرده.
 */
export async function handleInvoiceFinalized(
  ctx: HandlerContext,
  msg: OutboxMessage,
): Promise<HandlerResult> {
  const invoiceId = String(msg.payload["invoice_id"] ?? "");
  if (!invoiceId) throw new SmsError("پیام بدون شناسه فاکتور", true);

  const { db, settings } = ctx;
  const provider = settings.provider;
  const receipt = (await sql<{
    number: string | null; payable_amount: string; mobile: string | null; shop_name: string;
    state: string | null; provider:string|null; reason: string | null; blocked: string | null; internal: boolean;
  }>`
    SELECT sales.invoice_display_number(i.id) AS number, i.payable_amount::text,
           c.mobile_normalized AS mobile, b.name AS shop_name,
           d.state, d.provider, d.reason, platform.receipt_sms_block(i) AS blocked,
           sales.exchange_receipt_root(i.id) <> i.id AS internal
    FROM sales.invoice i
    JOIN platform.branch b ON b.id=i.branch_id
    LEFT JOIN sales.customer c ON c.id=i.customer_id
    LEFT JOIN platform.invoice_sms_dispatch d ON d.invoice_id=i.id
    WHERE i.id=${invoiceId}::uuid
  `.execute(db)).rows[0];
  if (!receipt) throw new SmsError("فاکتور یافت نشد", true);

  const skip = async (reason: string): Promise<HandlerResult> => {
    await sql`UPDATE platform.invoice_sms_dispatch SET state='skipped', reason=${reason}, updated_at=now()
      WHERE invoice_id=${invoiceId}::uuid AND state='pending'`.execute(db);
    return { done: true, skipped: true, note: reason };
  };
  if (!receipt.state) {
    // Pre-upgrade events carry no purchase-time decision. Never infer permission retrospectively.
    const reason = "وضعیت دریافت رسید در زمان خرید مشخص نیست";
    await sql`INSERT INTO platform.invoice_sms_dispatch(invoice_id,state,reason)
      VALUES (${invoiceId}::uuid,'skipped',${reason}) ON CONFLICT DO NOTHING`.execute(db);
    return { done:true, skipped:true, note:reason };
  }
  if (receipt.state === "skipped" || receipt.state === "failed") {
    return { done:true, skipped:true, note:receipt.reason ?? "پیامک ارسال نشد" };
  }
  if (receipt.state === "sending" || receipt.state === "unknown") {
    throw new SmsError("نتیجهٔ تلاش قبلی مشخص نیست. پیش از ارسال مجدد گزارش سرویس را بررسی کنید.", true);
  }
  if (receipt.state !== "pending") return skip("رسید قبلاً پردازش شده است");
  if (receipt.provider === "log" && provider !== "log") return skip("هنگام خرید، حالت آزمایشی فعال بود");
  if (receipt.internal) return skip("تعویض روی رسید اصلی ثبت شده است");
  if (receipt.blocked) return skip(receipt.blocked);
  if (!receipt.number || !receipt.mobile) return skip("شماره فاکتور یا موبایل ثبت نشده است");
  const to = toLocalMobile(receipt.mobile);
  if (!to) return skip("شماره موبایل مشتری معتبر نیست");
  if (!settings.publicUrl) throw new SmsError("نشانی عمومی فاکتور مشخص نیست");

  const number = receipt.number;
  const amount = String(toToman(parseMoney(receipt.payable_amount)));
  const meli = provider === "melipayamak";
  // The invoice bearer URL must never be stored in SMS history.
  const fixed = settings.webSiteUrl ? settings.webSiteUrl + "/?labelmod_receipts=1" : settings.publicUrl + "/customer-receipts";
  const link = meli || provider === "log" ? fixed : await publicLink(db, invoiceId, settings.publicUrl);
  if (receipt.state === "pending") {
    const pattern = meli ? (await sql<{id:number|null;copy:string}>`
      SELECT invoice_pattern AS id, invoice_copy AS copy FROM platform.melipayamak_credential WHERE singleton
    `.execute(db)).rows[0] : undefined;
    if (pattern?.id && /\{(?![01]\})/.test(pattern.copy)) {
      throw new SmsError("الگوی رسید باید فقط شماره و مبلغ فاکتور را داشته باشد", true);
    }
    const text = invoiceText(receipt.shop_name, number, amount, meli ? fixed : link);
    const rendered = !meli ? null : pattern?.id
      ? pattern.copy.replace(/\{([01])\}/g, (_, n:string) => n==="0" ? number : amount) || null
      : text;

    // Claim once across providers, workers and retries, rechecking live policy in this statement.
    const claimed = (await sql<{state:string;reason:string|null}>`
      WITH decision AS MATERIALIZED (
        SELECT CASE WHEN c.mobile_normalized IS DISTINCT FROM ${receipt.mobile} THEN 'شماره مشتری تغییر کرده است'
                    ELSE platform.receipt_sms_block(i) END AS reason
        FROM sales.invoice i LEFT JOIN sales.customer c ON c.id=i.customer_id WHERE i.id=${invoiceId}::uuid
      )
      UPDATE platform.invoice_sms_dispatch d
      SET state=CASE WHEN x.reason IS NULL THEN 'sending' ELSE 'skipped' END,
          reason=x.reason, provider=${provider}, updated_at=now(),
          recipient_tail=CASE WHEN x.reason IS NULL AND ${provider}::text <> 'log' THEN ${to.slice(-4)}::text END,
          rendered=CASE WHEN x.reason IS NULL THEN ${rendered}::text END, pattern_id=${pattern?.id ?? null}
      FROM decision x WHERE d.invoice_id=${invoiceId}::uuid AND d.state='pending'
      RETURNING d.state,d.reason
    `.execute(db)).rows[0];
    if (!claimed || claimed.state === "skipped") {
      return { done:true, skipped:true, note:claimed?.reason ?? "رسید قبلاً پردازش شده است" };
    }
    let reference;
    try {
      reference = await ctx.sms.send(to, text, {purpose:"invoice",args:[number,amount],bodyId:pattern?.id ?? null});
    } catch (error) {
      // Only a definitive rejection can safely return to the retry queue.
      const uncertain = !(error instanceof SmsError) || error.uncertain;
      const state = uncertain ? "unknown" : error.permanent ? "failed" : "pending";
      const reason = uncertain ? "نتیجه نامعلوم است. گزارش سرویس پیامک را بررسی کنید." : error.message;
      await sql`UPDATE platform.invoice_sms_dispatch SET state=${state},reason=${reason},updated_at=now()
        WHERE invoice_id=${invoiceId}::uuid AND state='sending'`.execute(db);
      if (uncertain) throw new SmsError(reason, true, null, true);
      throw error;
    }
    const state = provider === "log" ? "skipped" : reference ? "accepted" : "submitted";
    await sql`UPDATE platform.invoice_sms_dispatch SET state=${state}, provider_ref=${reference ?? null},
      reason=${provider === "log" ? "حالت آزمایشی فعال است" : null},updated_at=now()
      WHERE invoice_id=${invoiceId}::uuid AND state='sending'`.execute(db);
  }

  return provider === "log"
    ? {done:true, skipped:true, note:"حالت آزمایشی، پیامکی ارسال نشد"}
    : {done:true, note:"درخواست رسید به سرویس پیامک ارسال شد"};
}

async function publicLink(db: Db, id: string, url: string) {
  const token = (await sql<{ token:string }>`SELECT sales.ensure_public_token(${id}::uuid) AS token`.execute(db)).rows[0]?.token;
  if (!token) throw new SmsError("ساخت نشانی فاکتور ناموفق بود");
  return url + "/i/" + token;
}

export async function handleInvoiceWebhook(ctx: HandlerContext, msg: OutboxMessage): Promise<HandlerResult> {
  const id = String(msg.payload["invoice_id"] ?? "");
  const { db, settings } = ctx;
  const skipped = {done:true, skipped:true, note:"ارسال لینک رسید متوقف است"} as const;
  if (!settings.webhookEnabled || !settings.webhookUrl) return skipped;
  const row = (await sql<{number:string; mobile:string; amount:string}>`
    SELECT sales.invoice_display_number(i.id) AS number, c.mobile_normalized AS mobile, i.payable_amount::text AS amount
    FROM platform.invoice_sms_dispatch d JOIN sales.invoice i ON i.id=d.invoice_id
    JOIN sales.customer c ON c.id=i.customer_id
    WHERE d.invoice_id=${id}::uuid AND d.webhook_pending
      AND sales.exchange_receipt_root(i.id)=i.id AND platform.receipt_sms_block(i,true) IS NULL
      AND platform.setting_bool('notify.webhook_enabled',false)
      AND btrim(platform.setting_text('notify.webhook_url',''))=${settings.webhookUrl}
  `.execute(db)).rows[0];
  const mobile = row && toLocalMobile(row.mobile);
  if (!row?.number || !mobile) return skipped;
  if (!settings.publicUrl) throw new SmsError("نشانی عمومی فاکتور مشخص نیست");
  const link = await publicLink(db, id, settings.publicUrl);
  await ctx.webhook.send({kind:"invoice", invoiceNumber:row.number, customerName:null,
    mobile, amountRial:row.amount, link});
  await sql`UPDATE platform.invoice_sms_dispatch SET webhook_pending=false WHERE invoice_id=${id}::uuid`.execute(db);
  return {done:true, note:"لینک رسید به پیام‌رسان ارسال شد"};
}

/**
 * چک نزدیک سررسید یا گذشته → پیامک به مدیر.
 *
 * ⚠️ متن پیام از **payload** ساخته می‌شود، نه از خواندن دوباره چک.
 *    payload عکسِ لحظه‌ای است که هشدار ساخته شد؛ اگر چک بین ساخت و
 *    ارسال وصول شده باشد، پیامِ «وصول شد» درست‌تر نیست — پیامی است که
 *    دیگر لازم نیست. پس وضعیت جاری هم سنجیده می‌شود و پیامِ بی‌موضوع
 *    بی‌سروصدا بسته می‌شود.
 */
export async function handleChequeDue(
  ctx: HandlerContext,
  msg: OutboxMessage,
): Promise<HandlerResult> {
  if (!ctx.settings.chequeDueSms) {
    return { done: true, skipped:true, note: "پیامک هشدار چک خاموش است" };
  }
  const to = toLocalMobile(ctx.settings.managerMobile);
  if (!to) {
    // مثل نشانی عمومی: قابل جبران با یک تغییر تنظیم، پس دائمی نیست.
    throw new SmsError("موبایل مدیر (notify.manager_mobile) تنظیم نشده است");
  }

  const chequeId = String(msg.payload["cheque_id"] ?? "");
  const still = await sql<{ status: string }>`
    SELECT status FROM treasury.cheque WHERE id = ${chequeId}::uuid
  `.execute(ctx.db);
  const status = still.rows[0]?.status;
  if (!status) throw new SmsError("چک یافت نشد", true);

  // وصول‌شده، برگشتی و باطل دیگر هشدار لازم ندارند.
  if (!["in_hand", "deposited", "issued", "endorsed"].includes(status)) {
    return { done: true, skipped:true, note: `چک دیگر باز نیست (${status})` };
  }

  const daysLeft = Number(msg.payload["days_left"] ?? 0);
  const amount = toToman(parseMoney(String(msg.payload["amount"] ?? "0")));
  // ⚠️ مقدارها `received` و `issued`‌اند (قید `treasury.cheque`)، نه
  //    چیزی که از حافظه حدس زده شود. «دریافتی» یعنی چک مشتری دست
  //    ماست و «پرداختی» یعنی چک ما دست تأمین‌کننده — دو کار کاملاً
  //    متفاوت برای مدیری که پیام را می‌خواند.
  const dir = msg.payload["direction"] === "received" ? "دریافتی" : "پرداختی";
  const party = String(msg.payload["party_name"] ?? "").trim();
  const no = String(msg.payload["cheque_no"] ?? "");

  const when =
    daysLeft < 0
      ? `${Math.abs(daysLeft)} روز از سررسیدش گذشته`
      : daysLeft === 0
        ? "امروز سررسید است"
        : `${daysLeft} روز تا سررسید`;

  await ctx.sms.send(
    to,
    `چک ${dir} ${no}${party ? ` — ${party}` : ""}\n` +
      `مبلغ: ${amount} تومان\n${when}.`,
    {purpose:"cheque",args:[dir,String(amount),when]},
  );

  return { done: true, note: "اطلاع‌رسانی چک انجام شد" };
}

/**
 * زنگ خطر سیستم → مدیر.
 *
 * ── چرا متن از payload ساخته می‌شود و زنگ دوباره خوانده نمی‌شود ──────
 *
 * همان دلیل هشدار چک: payload عکسِ لحظه‌ای است که زنگ به صدا درآمد.
 * ولی برخلاف چک، اینجا **دوباره سنجیده نمی‌شود** که زنگ هنوز فعال است
 * یا نه — و این عمدی است: «درآمد ثبت‌نشدهٔ دیروز حالا ثبت شده» یعنی
 * کسی دستی حلش کرده، و مالک باید بداند که چنین چیزی پیش آمده بود.
 * هشداری که پس از رفع مشکل بی‌صدا حذف شود، تاریخِ حادثه را پاک می‌کند.
 *
 * ⚠️ **خاموش‌بودن یک شکست نیست.** کلید خاموش، مقصد تنظیم‌نشده — هر دو
 *    با `complete` بسته می‌شوند نه `fail`. وگرنه `outbox_dead` پر
 *    می‌شد از هشدارهایی که قرار نبود بروند و خطای واقعی همان‌جا گم
 *    می‌شد.
 */
export async function handleHealthAlert(
  ctx: HandlerContext,
  msg: OutboxMessage,
): Promise<HandlerResult> {
  if (!ctx.settings.healthAlerts) {
    return { done: true, skipped:true, note: "هشدار سلامت خاموش است" };
  }

  const code = String(msg.payload["code"] ?? "");
  const title = String(msg.payload["title"] ?? "");
  if (code === "" || title === "") {
    // پیام بی‌کد با تلاش دوباره کد پیدا نمی‌کند.
    throw new SmsError("پیام هشدار بدون کد یا عنوان", true);
  }

  const severity = String(msg.payload["severity"] ?? "warn");
  const count = Number(msg.payload["count"] ?? 0);
  const detail = String(msg.payload["detail"] ?? "");
  const businessDate = String(msg.payload["business_date"] ?? "");
  const mark = severity === "critical" ? "⛔" : "⚠️";

  /*
   * ⚠️ `smsEnabled` اینجا هم سنجیده می‌شود، نه فقط در حلقه: تا امروز
   *    حلقه همهٔ پیام‌ها را با خاموشیِ پیامک می‌بست، پس این Handler
   *    هرگز با پیامکِ خاموش اجرا نمی‌شد. حالا که آن شرط فقط برای
   *    موضوع‌های پیامکی است، این Handler با پیامکِ خاموش هم می‌رسد — و
   *    بی این خط، تلاش می‌کرد پیامکی بفرستد که مالک خاموشش کرده.
   */
  const to = ctx.settings.smsEnabled && ctx.settings.provider !== "log" ? toLocalMobile(ctx.settings.managerMobile) : null;
  const canWebhook = ctx.settings.webhookEnabled && ctx.settings.webhookUrl !== "";

  // هیچ مقصدی تنظیم نشده: پیام بسته می‌شود با یادداشتی که در لاگ
  // دیده می‌شود. ناموفق‌کردنش یعنی نامهٔ مرده پر شود از هشدارهایی که
  // مقصد نداشتند — و همان‌جا یک خطای واقعی گم شود.
  if (!to && !canWebhook) {
    return { done: true, skipped:true, note: `هشدار ${code}: مقصدی تنظیم نشده` };
  }

  if (to && msg.payload["sms_finished"] !== true) {
    await ctx.sms.send(
      to,
      `${mark} ${title}\nتعداد: ${count.toLocaleString("fa-IR")}` +
        (detail === "" || detail === "—" ? "" : `\n${detail}`),
      {purpose:"health",args:[title,String(count)]},
    );
  }

  if (!canWebhook) return {done:true,note:"هشدار پیامکی انجام شد"};
  // A webhook retry must not repeat an accepted SMS or revive a disabled one.
  if (msg.payload["sms_finished"] !== true) {
    try {
      await sql`UPDATE platform.outbox_message
        SET payload = payload || '{"sms_finished":true}'::jsonb
        WHERE id=${msg.id} AND topic='health.alert'`.execute(ctx.db);
    } catch {
      throw new SmsError("ثبت وضعیت پیامک هشدار ممکن نشد. پیش از تلاش مجدد گزارش سرویس را بررسی کنید.", true);
    }
  }
  await ctx.webhook.send({
    kind: "health",
    code,
    severity,
    title,
    count,
    detail,
    businessDate,
  });

  return { done: true, note: "اطلاع‌رسانی هشدار انجام شد" };
}

/** موضوع → Handler. موضوع ناشناخته یک خطای دائمی است، نه یک حلقه. */
/**
 * موجودی یا قیمت یک تنوع عوض شد → سایت خبردار شود (ADR-007).
 *
 * ── چرا یک Handler برای دو موضوع ────────────────────────────────────
 *
 * تفاوتشان فقط مسیر REST مقصد است، و آن در `web-push.ts` از روی
 * `topic` انتخاب می‌شود. دو Handler یعنی دو نسخه از همان سه سنجش
 * (خاموشی، نشانی، امضا) و یکی‌شان دیر یا زود عقب می‌ماند.
 *
 * ⚠️ **خاموش‌بودن یک شکست نیست.** اگر `web.push_enabled` خاموش باشد یا
 *    نشانی سایت خالی، پیام با `complete_outbox` بسته می‌شود نه
 *    `fail_outbox` — وگرنه `platform.outbox_dead` پر می‌شد از چیزهایی
 *    که قرار نبود بروند و خطای واقعی همان‌جا گم می‌شد.
 *
 * ⚠️ و تحویل **«حداقل یک بار»** است. این Handler عمداً هیچ قفلی
 *    نمی‌گذارد، چون Payload **مقدار مطلق** می‌برد: تحویل تکراری همان
 *    عدد را دوباره می‌نشاند و بی‌ضرر است. با «−۱» قفل لازم بود و باز هم
 *    کافی نبود.
 */
export async function handleWebPush(
  ctx: HandlerContext,
  msg: OutboxMessage,
): Promise<HandlerResult> {
  if (!ctx.settings.webPushEnabled) {
    return { done: true, note: "ارسال لحظه‌ای به سایت خاموش است" };
  }
  if (ctx.settings.webSiteUrl === "") {
    // ⚠️ دائمی **نیست**: مالک می‌تواند نشانی را پر کند و پیام‌های در صف
    //    بعداً بروند. دائمی‌کردنش یعنی موجودی امروز برای همیشه نرود.
    throw new SmsError("نشانی سایت (web.site_url) تنظیم نشده است");
  }

  const variationId = String(msg.payload["variationId"] ?? "");
  if (variationId === "") {
    // بی شناسهٔ تنوع، افزونه نمی‌داند به کدام کالا بخورد. هیچ تلاشی
    // درستش نمی‌کند.
    throw new SmsError("پیام Push بدون variationId", true);
  }

  await ctx.webPush.send({
    topic: msg.topic as WebPushMessage["topic"],
    payload: msg.payload,
  });

  return { done: true, note: `سایت به‌روز شد (${variationId.slice(0, 8)}…)` };
}

/** اعلان فقط شناسه دارد؛ سایت داده را با کلید و دامنهٔ شعبهٔ خودش می‌خواند. */
export async function handleInstorePush(ctx: HandlerContext, msg: OutboxMessage): Promise<HandlerResult> {
  if (!ctx.settings.webPushEnabled) return { done: true, note: "ارسال لحظه‌ای به سایت خاموش است" };
  if (!ctx.settings.webSiteUrl) throw new SmsError("نشانی سایت (web.site_url) تنظیم نشده است");
  const parsed = z.object({ invoiceId: z.uuid(), branchId: z.uuid() }).strict().safeParse(msg.payload);
  if (!parsed.success) throw new SmsError("اعلان خرید حضوری نامعتبر است", true);
  await ctx.webPush.send({ topic: "web.instore_push", payload: parsed.data });
  return { done: true, note: "اعلان خرید حضوری تحویل سایت شد" };
}

export const HANDLERS: Record<
  string,
  (ctx: HandlerContext, msg: OutboxMessage) => Promise<HandlerResult>
> = {
  "auth.sms_otp": async (ctx, msg) => {
    const { challengeId } = z.object({ challengeId: z.string().uuid() }).parse(msg.payload);
    if (!ctx.settings.smsEnabled || ctx.settings.provider === "log") throw new SmsError("ارسال واقعی کد ورود غیرفعال است");
    await deliverSmsChallenge(ctx.db,challengeId,ctx.sms,ctx.smsCredentialKey);
    return { done: true, note: "درخواست کد ورود پردازش شد" };
  },
  "invoice.finalized": handleInvoiceFinalized,
  "invoice.webhook": handleInvoiceWebhook,
  "manager.digest": sendManagerDigest,
  "customer.receipt_otp": deliverReceiptOtp,
  "cheque.due": handleChequeDue,
  "health.alert": handleHealthAlert,
  "web.stock_push": handleWebPush,
  "web.price_push": handleWebPush,
  "web.instore_push": handleInstorePush,
};
