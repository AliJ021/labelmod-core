/**
 * حلقه Worker — برداشتن، فرستادن، بستن.
 *
 * اعلان صندوق پس از ثبت قطعی، همین حلقه را زودتر بیدار می‌کند.
 *
 * صف ماندگار و بررسی دوره‌ای، تحویل پس از قطعی و تلاش مجدد را تضمین می‌کنند.
 *
 * ── و چرا تولیدکننده هشدار چک هم اینجاست ────────────────────────────
 *
 * چک برخلاف فاکتور رویدادی ندارد که هشدارش را بزند؛ فقط تاریخ نزدیک
 * می‌شود. یک cron جدا می‌شد یک قطعه متحرک تازه که ممکن است نصب نشود.
 * `enqueue_due_cheque_alerts()` روی کلید (چک، روز کاری) Idempotent است،
 * پس فراخوانی ساعتی‌اش بی‌ضرر است.
 */
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "kysely";
import type { Db } from "../db/client.ts";
import { HANDLERS, type OutboxMessage } from "./handlers.ts";
import { readMeliConnection } from "../platform/melipayamak-credential.ts";
import { makeSender, SmsError } from "./sms.ts";
import { readNotifySettings } from "./settings.ts";
import { makeWebhookSender } from "./webhook.ts";
import { wooSigningKey } from "../lib/private-key-file.ts";
import { makeWebPushSender } from "./web-push.ts";

/** کاربر «سیستم» (seed): نامِ کارهای خودکار بی آدم پشتشان؛ هرگز وارد نمی‌شود. */
const SYSTEM_USER = "00000000-0000-7000-8000-0000000000f1";

export interface LoopOptions {
  db: Db;
  /** نام این Worker — در `claimed_by` می‌نشیند، برای وقتی دوتا بالاست. */
  workerName: string;
  /** کلید سرویس پیامک. راز است و از محیط می‌آید، نه از تنظیمات. */
  smsApiKey: string;
  smsCredentialKey?: string | undefined;
  /**
   * توکن Webhook. مثل کلید پیامک راز است و از محیط می‌آید
   * (`NOTIFY_WEBHOOK_TOKEN`)، نه از `platform.setting` — مقدار هر تنظیم
   * در `audit_log` می‌نشیند و صفحهٔ تنظیمات نشانش می‌دهد.
   */
  webhookToken: string | undefined;
  /**
   * کلید امضای Push سایت — از `WEB_PUSH_SECRET`.
   *
   * ⚠️ همان قاعدهٔ `SMS_API_KEY`: مقدار هر `platform.setting` در
   *    `audit_log` می‌نشیند و صفحهٔ تنظیمات نشانش می‌دهد. یک راز
   *    نباید هیچ‌کدام را ببیند.
   */
  webPushSecret: string | undefined;
  /**
   * وابستگی‌های فرستندهٔ Push — **فقط برای تست یکپارچه**.
   *
   * ⚠️ هیچ مسیر تولیدی این را ست نمی‌کند و `worker.ts` اصلاً پاسش
   *    نمی‌دهد؛ یک بند در `source-hygiene.test.ts` همین را قفل کرده.
   *    دلیل وجودش این است که تست یکپارچه باید به یک گیرندهٔ **واقعی
   *    روی 127.0.0.1** برسد، و نگهبان SSRF (به‌درستی) نشانی داخلی را
   *    رد می‌کند. ضعیف‌کردن آن نگهبان برای تست، همان کلاسی است که این
   *    مخزن جای دیگر ممنوع کرده — پس به‌جایش مقصد در خودِ تست نگاشت
   *    می‌شود و نگهبان دست‌نخورده می‌ماند.
   */
  webPushDeps?: Parameters<typeof makeWebPushSender>[1];
  batchSize: number;
  leaseSeconds: number;
  /**
   * کدام خطِ موضوع‌ها (`WORKER_LANES`). پیش‌فرض `all`: یک Worker برای همه،
   * همان رفتار پیش از تفکیک.
   */
  lane?: WorkerLane | undefined;
  /**
   * این دور تولیدکننده‌ها (هشدار چک، زنگ سلامت، انقضای اینستاگرام) را اجرا
   * نکند. فقط `runLoop` ست می‌کند؛ پیش‌فرض اجرا است، همان رفتار پیشین `tick`.
   */
  skipProducers?: boolean | undefined;
  log: (line: string) => void;
}

/**
 * فاصلهٔ تولیدکننده‌ها، جدا از فاصلهٔ دور.
 *
 * ⚠️ از ۲۰۲۶/۱۱/۱۷ دور هر ۱ ثانیه است تا موجودی سایت زود برسد. تولیدکننده‌ها
 *    روزانه Idempotentاند و به این سرعت نیازی ندارند؛ ولی `enqueue_health_alerts`
 *    کل `health_alerts()` را می‌راند که زنجیرهٔ حسابرسی را بازمحاسبه می‌کند
 *    (بازبینی مستقل: ~۱٫۱ ثانیه با ۱۰۰ هزار سطر). هر ثانیه اجرایش یعنی دیتابیس
 *    دائم مشغول.
 * ⚠️ و **در حلقهٔ جدا** (`runLoop`)، نه در همان دور: اگر یک بار در دقیقه پیش از
 *    برداشتن پیام‌ها اجرا می‌شد، Push موجودی همان دور تا پایانش (تا ~۱ ثانیه)
 *    منتظر می‌ماند. حالا حلقهٔ Push هرگز پشت تولیدکننده‌ها نمی‌ایستد؛
 *    `web-push.integration.test.ts` با تولیدکنندهٔ سه‌ثانیه‌ای همین را می‌سنجد.
 */
export const PRODUCER_INTERVAL_MS = 60_000;

/** آیا تولیدکننده‌ها در این دور اجرا شوند؟ `null` = هنوز هرگز (اولین دور). */
export function producersDue(lastAt: number | null, now: number, intervalMs = PRODUCER_INTERVAL_MS): boolean {
  return lastAt === null || now - lastAt >= intervalMs || now < lastAt;
}

/**
 * موضوع‌های Push سایت — خطِ `web`.
 *
 * ⚠️ تقسیم با **مکمل** است، نه با دو فهرست: خط `notify` همه‌چیز است جز
 *    همین‌ها (`p_exclude`). پس دو خط هرگز هم‌پوشانی ندارند و با هم کامل‌اند،
 *    حتی برای موضوعی که فردا اضافه شود یا اصلاً Handler نداشته باشد (آن
 *    در `notify` نامهٔ مرده می‌شود، نه اینکه هیچ‌کس برش ندارد).
 *    `worker-lanes.test.ts` همین را روی `HANDLERS` می‌سنجد.
 */
export const WEB_TOPICS = ["web.stock_push", "web.price_push", "web.instore_push"] as const;

export type WorkerLane = "all" | "web" | "notify";

export const WORKER_LANES: Record<WorkerLane, {
  topics: readonly string[] | null;
  exclude: readonly string[] | null;
  /** هشدار چک و سلامت را می‌سازد؟ فقط خطی که مصرف‌کنندهٔ همان موضوع‌هاست. */
  producers: boolean;
}> = {
  all: { topics: null, exclude: null, producers: true },
  web: { topics: WEB_TOPICS, exclude: null, producers: false },
  notify: { topics: null, exclude: WEB_TOPICS, producers: true },
};

/**
 * بیشینهٔ زمان یک پیام: پیامک ۲۰ ثانیه + Webhook ۱۰ ثانیه برای فاکتور،
 * با حاشیهٔ دوبرابر. اجاره پیش از **هر** پیام تمدید می‌شود، پس فقط باید
 * یک پیام را بپوشاند، نه کل دسته — ولی کمتر از این یعنی پیام وسط ارسال
 * به Worker دیگری برسد.
 */
export const MESSAGE_BUDGET_SECONDS = 60;

export interface TickResult {
  claimed: number;
  sent: number;
  skipped: number;
  failed: number;
  dead: number;
  /** پیامی که اجاره‌اش به Worker دیگری رسید؛ این Worker هیچ وضعیتی از آن را عوض نکرد. */
  lost: number;
  enqueuedCheques: number;
  enqueuedAlerts: number;
  /** رزرو سفارش اینستاگرامِ سررسیده که بی واریزِ در جریان آزاد شد (مهاجرت ۱۰۲). */
  expiredInstagram: number;
}

/**
 * یک دور کامل.
 *
 * جدا از حلقه است تا تست بتواند **یک دور** را بدون تایمر و بدون
 * انتظار اجرا کند. حلقه‌ای که فقط با `setInterval` وجود داشته باشد،
 * فقط با `sleep` تست می‌شود — و تستی که `sleep` دارد، دیر یا زود
 * ناپایدار می‌شود.
 */
/**
 * موضوع‌هایی که **تنها** کانالشان پیامک است.
 *
 * ⚠️ افزودن موضوع تازه به اینجا یعنی «اگر پیامک خاموش باشد، این پیام
 *    اصلاً کاری ندارد». برای موضوعی که کانال دیگری هم دارد (Webhook،
 *    Push سایت) این **غلط** است و پیام را بی‌صدا می‌بلعد.
 */
async function closeDigest(db: LoopOptions["db"], msg: {payload:Record<string,unknown>}, state:"failed"|"skipped") {
  await sql`UPDATE platform.manager_digest SET state=${state}, updated_at=now()
    WHERE report_date::text=${String(msg.payload["date"] ?? "")} AND state='queued'`.execute(db);
}

const SMS_ONLY_TOPICS = new Set(["cheque.due", "manager.digest"]);

/**
 * تولیدکننده‌ها: هشدار چک، زنگ سلامت و انقضای رزرو اینستاگرام. هر سه روزانه یا
 * ساعتی Idempotentاند و پیامشان را در صف می‌گذارند؛ دور بعدِ مصرف می‌فرستدشان.
 */
export async function runProducers(
  opts: Pick<LoopOptions, "db" | "log">,
): Promise<Pick<TickResult, "enqueuedCheques" | "enqueuedAlerts" | "expiredInstagram">> {
  const result = { enqueuedCheques: 0, enqueuedAlerts: 0, expiredInstagram: 0 };
  // هشدار چک: تولید پیام؛ دور مصرفِ بعدی می‌فرستدش.
  await sql`WITH day AS (
    INSERT INTO platform.manager_digest(report_date)
    SELECT platform.business_date()-1 FROM platform.melipayamak_credential WHERE singleton AND digest_enabled
      AND platform.setting_text('notify.sms_enabled','false')='true'
      AND platform.setting_text('notify.sms_provider','log')='melipayamak'
    ON CONFLICT DO NOTHING RETURNING report_date
  ) INSERT INTO platform.outbox_message(topic,payload)
    SELECT 'manager.digest',jsonb_build_object('date',report_date) FROM day`.execute(opts.db);
  await sql`DELETE FROM platform.receipt_access WHERE created_at<now()-interval '1 day'`.execute(opts.db);
  const cheques = await sql<{ n: number }>`
    SELECT treasury.enqueue_due_cheque_alerts() AS n
  `.execute(opts.db);
  result.enqueuedCheques = Number(cheques.rows[0]?.n ?? 0);
  await sql`SELECT sales.auto_close_due_shifts(${SYSTEM_USER}::uuid)`.execute(opts.db);

  /*
   * زنگ خطر سیستم — همان‌جا و به همان دلیل که هشدار چک اینجاست.
   *
   * هشت زنگ از قبل بودند و کار می‌کردند؛ آنچه نبود، رسیدنشان به آدم
   * بود: همه فقط با اجرای دستی `ops/deploy.sh status` دیده می‌شدند.
   * `enqueue_health_alerts()` روی کلید (کد زنگ، روز کاری) Idempotent
   * است، پس فراخوانی ساعتی‌اش حداکثر یک پیام در روز می‌سازد.
   */
  const alerts = await sql<{ n: number }>`
    SELECT platform.enqueue_health_alerts() AS n
  `.execute(opts.db);
  result.enqueuedAlerts = Number(alerts.rows[0]?.n ?? 0);

  /*
   * انقضای رزرو سفارش اینستاگرام (docs/INSTAGRAM-ORDERS.md). تابع خودش
   * سفارشی را که واریزش «ادعاشده» یا «نیازمند رسیدگی» است آزاد نمی‌کند و
   * با SKIP LOCKED از سفارشِ در حال تأیید واریز می‌گذرد؛ تکرارش بی‌ضرر است.
   * شکستش ثبت می‌شود ولی پیامک، Push و هشدار سلامت همین مسیر را نمی‌خواباند؛ تابع خودش هر سفارش
   * را در زیرتراکنش جدا می‌زند و این catch فقط خطای کلی (اتصال، تابع ناموجود) را می‌گیرد.
   */
  try {
    const expired = await sql<{ n: number }>`
      SELECT sales.instagram_expire_due(${SYSTEM_USER}::uuid) AS n
    `.execute(opts.db);
    result.expiredInstagram = Number(expired.rows[0]?.n ?? 0);
  } catch (err) {
    opts.log(`✗ انقضای رزرو اینستاگرام: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await sql`SELECT sales.expire_checkout_holds()`.execute(opts.db);
  } catch (err) {
    opts.log(`✗ انقضای رزرو صندوق: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}

export async function tick(opts: LoopOptions): Promise<TickResult> {
  const out: TickResult = {
    claimed: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    dead: 0,
    lost: 0,
    enqueuedCheques: 0,
    enqueuedAlerts: 0,
    expiredInstagram: 0,
  };

  assertLease(opts.leaseSeconds);
  const lane = WORKER_LANES[opts.lane ?? "all"];
  const settings = await readNotifySettings(opts.db);

  // تولیدکننده‌ها فقط در خطی که مصرف‌کنندهٔ پیامشان است (نه `web`). `runLoop`
  // آن‌ها را در حلقهٔ جدای خودشان می‌زند (`skipProducers`)؛ این مسیر برای فراخوان مستقیم است.
  if (lane.producers && opts.skipProducers !== true) {
    Object.assign(out, await runProducers(opts));
  }

  const claimed = await sql<{
    id: string;
    topic: string;
    payload: Record<string, unknown>;
    attempts: number;
    claim_token: string;
  }>`
    SELECT * FROM platform.claim_outbox(
      ${opts.batchSize}::int, ${opts.workerName}::text, ${opts.leaseSeconds}::int,
      ${lane.topics === null ? null : [...lane.topics]}::text[],
      ${lane.exclude === null ? null : [...lane.exclude]}::text[])
  `.execute(opts.db);

  out.claimed = claimed.rows.length;
  if (claimed.rows.length === 0) return out;

  const context = (settings: Awaited<ReturnType<typeof readNotifySettings>>) => {
    // خطای تنظیم پیامک فقط هنگام ارسال همان پیام اثر دارد؛ Push سایت مستقل است.
    const sender = {
      async send(to: string, text: string, pattern?: import("./sms.ts").SmsPattern) {
        const connection = settings.provider === "melipayamak"
          ? await readMeliConnection(opts.db, opts.smsCredentialKey) : { apiKey: opts.smsApiKey };
        return makeSender({ provider: settings.provider, sender: settings.sender, ...connection }).send(to, text, pattern);
      },
    };

    /*
     * ⚠️ فرستندهٔ Webhook هم مثل فرستندهٔ پیامک **بعد از** برداشتن پیام‌ها
     *    ساخته می‌شود. خاموش‌بودنش خطا نیست — `makeWebhookSender` خودش
     *    بی‌صدا برمی‌گردد — پس اینجا `try` لازم ندارد.
     */
    const webhook = makeWebhookSender({
      enabled: settings.webhookEnabled,
      url: settings.webhookUrl,
      token: opts.webhookToken,
    });

    const webPush = {
      async send(message: Parameters<ReturnType<typeof makeWebPushSender>["send"]>[0]) {
        const secret = settings.webPushEnabled ? await wooSigningKey(opts.webPushSecret) : undefined;
        return makeWebPushSender({ enabled: settings.webPushEnabled, baseUrl: settings.webSiteUrl, secret }, opts.webPushDeps).send(message);
      },
    };

    return { db: opts.db, settings, sms: sender, smsCredentialKey: opts.smsCredentialKey, webhook, webPush };
  };
  const batchContext = context(settings);

  for (const row of claimed.rows) {
    const msg: OutboxMessage = {
      id: row.id,
      topic: row.topic,
      payload: row.payload ?? {},
      attempts: row.attempts,
    };
    const lease: Lease = { id: row.id, token: row.claim_token };

    /*
     * ⚠️ تمدید پیش از هر پیام، با همان توکن. دسته پشت سر هم فرستاده
     *    می‌شود و انتهایش ممکن است پیش از نوبتش منقضی و به Worker دیگری
     *    رسیده باشد. `false` یعنی مالک دیگری دارد: نه فرستاده می‌شود، نه
     *    بسته — وگرنه همان تحویل دوگانه‌ای بود که اجاره برای جلوگیری از آن
     *    است.
     */
    if (!(await renew(opts, lease))) {
      out.lost++;
      opts.log(`↷ ${msg.topic} #${msg.id} — اجاره به Worker دیگری رسید؛ فرستاده نشد`);
      continue;
    }

    const snapshot = msg.topic === "web.stock_push" || msg.topic === "web.price_push";
    if (snapshot && await retireSuperseded(opts.db, lease)) {
      out.skipped++;
      continue;
    }
    const handler = HANDLERS[msg.topic];
    if (!handler) {
      // موضوع ناشناخته با تلاش دوباره شناخته نمی‌شود. مستقیم نامه
      // مرده، تا در `platform.outbox_dead` دیده شود.
      const status = await failMessage(
        opts,
        lease,
        `موضوع ناشناخته: ${msg.topic}`,
        settings.maxAttempts,
        true,
        null,
      );
      if (status === "lost") out.lost++;
      else out.dead++;
      continue;
    }

    /*
     * ⚠️ خاموش‌بودن پیامک یک شکست نیست: پیام موفق بسته می‌شود.
     *
     * ⚠️ **ولی فقط برای موضوع‌هایی که تنها کانالشان پیامک است.** نسخهٔ
     *    قبلی این شرط را روی **همهٔ** موضوع‌ها می‌زد، و آن یک باگ واقعی
     *    بود که با ADR-007 پیدا شد:
     *
     *      notify.sms_enabled = false  +  notify.webhook_enabled = true
     *      → هشدار سلامت **بی‌صدا بسته می‌شد** و هیچ Webhookی نمی‌رفت.
     *
     *    یعنی همان کلاس FND-021 دوباره: یک کلید تنظیم که روشن است و
     *    هیچ کاری نمی‌کند. Push سایت هم از همین‌جا رد می‌شد — پیام
     *    `sent` علامت می‌خورد بی‌آنکه هرگز فرستاده شود.
     */
    let result: Awaited<ReturnType<typeof handler>>;
    try {
      // A cashier may disable receipts while an earlier network call is still pending.
      const current = msg.topic.startsWith("web.") ? batchContext : context(await readNotifySettings(opts.db));
      const dryRun = current.settings.provider === "log" || msg.payload["sms_test_mode"] === true;
      if (dryRun && msg.topic === "health.alert") current.settings.smsEnabled = false;
      if ((SMS_ONLY_TOPICS.has(msg.topic) || msg.topic === "auth.sms_otp" || msg.topic === "customer.receipt_otp")
          && (!current.settings.smsEnabled || dryRun)) {
        if (msg.topic === "manager.digest") await closeDigest(opts.db, msg, "skipped");
        if (await complete(opts, lease)) out.skipped++;
        else out.lost++;
        continue;
      }
      result = await handler(current, msg);
    } catch (err) {
      const permanent = err instanceof SmsError && (err.permanent || err.uncertain);
      const retryAfter = err instanceof SmsError ? err.retryAfterSeconds : null;
      const message = err instanceof Error ? err.message : String(err);
      if (snapshot && await retireSuperseded(opts.db, lease)) {
        out.skipped++;
        continue;
      }
      const status = await failMessage(opts, lease, message, settings.maxAttempts, permanent, retryAfter)
        .catch(async (failure: unknown) => {
          // A newer change may have committed between dispatch and retry.
          if (snapshot && isPendingCollision(failure) && await retireSuperseded(opts.db, lease)) return "superseded";
          throw failure;
        });
      if (status === "superseded") {
        out.skipped++;
        continue;
      }
      if (status === "lost") {
        out.lost++;
        opts.log(`↷ ${msg.topic} #${msg.id} — شکست خورد ولی اجاره دیگر مال این Worker نبود؛ ثبت نشد`);
        continue;
      }
      if (status === "dead" && msg.topic === "manager.digest") await closeDigest(opts.db, msg, "failed");
      if (status === "dead" && msg.topic === "invoice.finalized") {
        await sql`UPDATE platform.invoice_sms_dispatch
          SET state='failed', reason=coalesce(reason,'ارسال رسید ناموفق بود. تنظیمات پیامک و نشانی عمومی را بررسی کنید.'),updated_at=now()
          WHERE invoice_id::text=${String(msg.payload["invoice_id"] ?? "")} AND state='pending'`.execute(opts.db);
      }
      if (status === "dead") out.dead++;
      else out.failed++;
      opts.log(`✗ ${msg.topic} #${msg.id} — ${message}${status === "dead" ? " (مرده)" : ""}`);
      continue;
    }

    /*
     * ⚠️ فرستاده شد ولی بستن رد شد: اجاره وسط ارسال به Worker دیگری رسید.
     *    وضعیت مال مالک تازه است و دست نمی‌خورد؛ تحویل «حداقل یک بار» است
     *    و Handlerها Idempotent‌اند. این «فرستاده» شمرده نمی‌شود.
     */
    if (await complete(opts, lease)) {
      if (result.skipped) out.skipped++;
      else out.sent++;
      opts.log(`✓ ${msg.topic} #${msg.id} — ${result.note}`);
    } else {
      out.lost++;
      opts.log(`↷ ${msg.topic} #${msg.id} — فرستاده شد ولی اجاره به Worker دیگری رسیده بود؛ بسته نشد`);
    }
  }

  return out;
}

/** شناسه و توکن اجارهٔ همین برداشت — بستن و تمدید فقط با هر دو. */
interface Lease {
  id: string;
  token: string;
}

export function assertLease(leaseSeconds: number): void {
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < MESSAGE_BUDGET_SECONDS || leaseSeconds > 3600) {
    throw new Error(
      `مهلت اجارهٔ Worker باید بین ${MESSAGE_BUDGET_SECONDS} و ۳۶۰۰ ثانیه باشد تا یک پیام را بپوشاند: ${leaseSeconds}`,
    );
  }
}

async function renew(opts: LoopOptions, lease: Lease): Promise<boolean> {
  const r = await sql<{ ok: boolean }>`
    SELECT platform.renew_outbox(
      ${lease.id}::bigint, ${lease.token}::uuid, ${opts.leaseSeconds}::int) AS ok
  `.execute(opts.db);
  return r.rows[0]?.ok === true;
}

async function complete(opts: LoopOptions, lease: Lease): Promise<boolean> {
  const r = await sql<{ ok: boolean }>`
    SELECT platform.complete_outbox(${lease.id}::bigint, ${lease.token}::uuid) AS ok
  `.execute(opts.db);
  return r.rows[0]?.ok === true;
}

function isPendingCollision(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505"
    && "constraint" in error && error.constraint === "outbox_pending_entity_idx";
}

// Preserve the old row without counting it as a successful delivery. Both the lease
// and a newer committed snapshot must still exist. Never touch dead letters.
async function retireSuperseded(db: Db, lease: Lease): Promise<boolean> {
  const result = await sql`
    UPDATE platform.outbox_message m
       SET status='failed', claim_token=NULL, last_error='نسخهٔ جدیدتر جایگزین شد'
     WHERE m.id=${lease.id}::bigint AND m.status='sending' AND m.claim_token=${lease.token}::uuid
       AND m.topic IN ('web.stock_push','web.price_push')
       AND EXISTS (
         SELECT 1 FROM platform.outbox_message newer
         WHERE newer.id > m.id AND newer.topic=m.topic AND newer.status <> 'failed'
           AND newer.payload->>'variationId'=m.payload->>'variationId'
           AND (newer.payload->>'warehouseId') IS NOT DISTINCT FROM (m.payload->>'warehouseId')
           AND jsonb_typeof(newer.payload->'version')='number'
           AND jsonb_typeof(m.payload->'version')='number'
           AND newer.payload->'version' > m.payload->'version'
       ) RETURNING id`.execute(db);
  return result.rows.length === 1;
}

async function failMessage(
  opts: LoopOptions,
  lease: Lease,
  error: string,
  maxAttempts: number,
  permanent: boolean,
  retryAfterSeconds: number | null,
): Promise<"pending" | "dead" | "lost"> {
  const r = await sql<{ status: string }>`
    SELECT platform.fail_outbox(
      ${lease.id}::bigint, ${lease.token}::uuid, ${error}::text, ${maxAttempts}::int,
      ${permanent}::boolean, ${retryAfterSeconds}::int) AS status
  `.execute(opts.db);
  const status = r.rows[0]?.status;
  if (status === "pending" || status === "dead" || status === "lost") return status;
  throw new Error(`پاسخ نامعتبر fail_outbox: ${String(status)}`);
}

/**
 * زمان دور بعد — محدود در هر سه حالت.
 * خطای دور لرزش ۰ تا ۲۰٪ رو به بالا دارد (`ERROR_JITTER`)؛ بی‌کاری و دستهٔ پر نه.
 *
 * - **دستهٔ پر** یعنی صف عقب است: دور بعد بی‌درنگ، ولی حداکثر
 *   `MAX_BACKLOG_STREAK` بار پیاپی؛ بعد یک فاصلهٔ عادی تا دیتابیس و لاگ
 *   نفس بکشند.
 * - **دستهٔ ناقص یا خالی**: همان `intervalMs` (پیکربندی ۵۰۰ تا ۶۰۰٬۰۰۰).
 * - **خطای دور** (قطعی دیتابیس): دو برابر شونده از `intervalMs` با سقف
 *   `max(intervalMs, MAX_ERROR_BACKOFF_MS)`؛ اولین دور سالم صفرش می‌کند.
 */
export const MAX_BACKLOG_STREAK = 50;
export const MAX_ERROR_BACKOFF_MS = 60_000;

export interface PaceState {
  backlog: number;
  errors: number;
}

export const ERROR_JITTER = 0.2;

export function nextPace(
  state: PaceState,
  outcome: { ok: true; claimed: number } | { ok: false },
  intervalMs: number,
  batchSize: number,
  /** فقط آزمون مقدار ثابت می‌دهد؛ تولید `Math.random`. خروجی در [0, 1]. */
  rand: () => number = Math.random,
): { delayMs: number; state: PaceState } {
  if (!outcome.ok) {
    const errors = state.errors + 1;
    const cap = Math.max(intervalMs, MAX_ERROR_BACKOFF_MS);
    const base = Math.min(intervalMs * 2 ** Math.min(errors, 20), cap);
    // ⚠️ لرزش محدود و رو به بالا (۰ تا ۲۰٪): چند Worker که با یک قطعی دیتابیس هم‌زمان شکستند،
    //    نباید با هم برگردند. پایه هرگز کوتاه نمی‌شود.
    const j = Math.min(1, Math.max(0, rand()));
    return { delayMs: Math.round(base * (1 + ERROR_JITTER * j)), state: { backlog: 0, errors } };
  }
  if (outcome.claimed >= batchSize && state.backlog < MAX_BACKLOG_STREAK) {
    return { delayMs: 0, state: { backlog: state.backlog + 1, errors: 0 } };
  }
  return { delayMs: intervalMs, state: { backlog: 0, errors: 0 } };
}

/**
 * حلقه بی‌پایان، تا وقتی `stop` صدا زده شود.
 *
 * ── خاموشی تمیز، و چرا اهمیت دارد ───────────────────────────────────
 *
 * `docker compose down` یک `SIGTERM` می‌فرستد و ده ثانیه صبر می‌کند.
 * Workerی که وسط ارسال کشته شود، پیامش در `sending` می‌ماند و تا
 * پایان اجاره دوباره برداشته نمی‌شود — یعنی پیامک فاکتور دو دقیقه دیر
 * می‌رسد. با خاموشی تمیز، دورِ جاری تمام می‌شود و بعد بیرون می‌آییم.
 *
 * ── دو حلقه، نه یکی ────────────────────────────────────────────────
 *
 * حلقهٔ مصرف (Push سایت، پیامک، Webhook) هر `intervalMs` اجرا می‌شود و هرگز
 * تولیدکننده‌ها را صدا نمی‌زند. تولیدکننده‌ها حلقهٔ خودشان را دارند (دقیقه‌ای،
 * `PRODUCER_INTERVAL_MS`) و روی اتصال دیگری از همان استخر اجرا می‌شوند؛ کندی
 * یا شکستشان Push موجودی را حتی یک دور عقب نمی‌اندازد.
 */
export function runLoop(
  opts: LoopOptions & { intervalMs: number },
): { stop: () => Promise<void>; wake: () => void } {
  assertLease(opts.leaseSeconds);
  let running = true;
  let current: Promise<unknown> = Promise.resolve();
  let pace: PaceState = { backlog: 0, errors: 0 };
  const lane = WORKER_LANES[opts.lane ?? "all"];

  const shutdown = new AbortController();
  let pendingWake = false;
  let idle: AbortController | undefined;
  const sleep = (ms: number, signal = shutdown.signal) =>
    delay(ms, undefined, { ref: false, signal }).catch((err: Error) => {
      if (err.name !== "AbortError") throw err;
    });

  const loop = async () => {
    while (running) {
      pendingWake = false;
      let outcome: { ok: true; claimed: number } | { ok: false };
      try {
        current = tick({ ...opts, skipProducers: true });
        const r = (await current) as TickResult;
        outcome = { ok: true, claimed: r.claimed };
        // دور خالی لاگ نمی‌خورد: Workerی که هر پنج ثانیه «کاری نبود»
        // بنویسد، لاگ را طوری پر می‌کند که خطای واقعی گم شود.
        // تولیدکننده‌ها در حلقهٔ خودشان لاگ می‌خورند.
        if (r.claimed > 0) {
          opts.log(
            `دور: ${r.claimed} برداشته، ${r.sent} فرستاده، ${r.skipped} بدون ارسال، ${r.failed} ناموفق، ` +
              `${r.dead} مرده، ${r.lost} اجارهٔ ازدست‌رفته`,
          );
        }
      } catch (err) {
        // یک دور شکسته نباید Worker را بکشد: قطعی لحظه‌ای دیتابیس
        // عادی است و دور بعد معمولاً کار می‌کند.
        outcome = { ok: false };
        opts.log(`✗ دور ناموفق: ${err instanceof Error ? err.message : String(err)}`);
      }
      const interruptible = outcome.ok && outcome.claimed < opts.batchSize;
      const next = nextPace(pace, outcome, opts.intervalMs, opts.batchSize);
      pace = next.state;
      if (!running) break;
      if (interruptible) {
        // A commit can arrive while tick is reading settings or delivering.
        if (pendingWake) continue;
        idle = new AbortController();
        await sleep(next.delayMs, idle.signal);
        idle = undefined;
      } else {
        // Neither a notification nor a burst of sales overrides error/backlog pacing.
        await sleep(next.delayMs);
      }
    }
  };

  /*
   * حلقهٔ تولیدکننده‌ها. هر `intervalMs` بیدار می‌شود تا خاموشی منتظر یک دقیقه
   * نماند، ولی فقط وقتی `producersDue` اجرا می‌کند. زمان پیش از اجرا ثبت می‌شود:
   * اجرای شکسته هم تا یک دقیقهٔ بعد تکرار نمی‌شود.
   */
  let producing: Promise<unknown> = Promise.resolve();
  const producerLoop = async () => {
    let producersAt: number | null = null;
    while (running) {
      const now = Date.now();
      if (producersDue(producersAt, now)) {
        producersAt = now;
        try {
          producing = runProducers(opts);
          const r = (await producing) as Awaited<ReturnType<typeof runProducers>>;
          if (r.enqueuedCheques > 0 || r.enqueuedAlerts > 0 || r.expiredInstagram > 0) {
            opts.log(
              `تولید: ${r.enqueuedCheques} هشدار چک، ${r.enqueuedAlerts} زنگ سلامت، ` +
                `${r.expiredInstagram} رزرو اینستاگرام منقضی`,
            );
          }
        } catch (err) {
          opts.log(`✗ تولیدکننده‌ها: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (running) await sleep(opts.intervalMs);
    }
  };

  const done = loop();
  const producersDone = lane.producers ? producerLoop() : Promise.resolve();

  return {
    wake() {
      pendingWake = true;
      idle?.abort();
    },
    async stop() {
      running = false;
      shutdown.abort();
      idle?.abort();
      await current.catch(() => undefined);
      await producing.catch(() => undefined);
      await done.catch(() => undefined);
      await producersDone.catch(() => undefined);
    },
  };
}
