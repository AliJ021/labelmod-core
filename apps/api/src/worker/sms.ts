/**
 * ارسال پیامک — یک رابط، چند سرویس‌دهنده.
 *
 * ── چرا انتخاب سرویس‌دهنده یک تنظیم است، نه یک وابستگی ──────────────
 *
 * هیچ‌کدام از سرویس‌های پیامک ایرانی قرارداد پایداری ندارند: قیمت عوض
 * می‌شود، پنل قطع می‌شود، شماره فرستنده باطل می‌شود. اگر نام سرویس در
 * کد بنشیند، عوض‌کردنش یک Deploy است — دقیقاً وقتی که فروشگاه پیامک
 * نمی‌فرستد و مالک عجله دارد.
 *
 * پس `notify.sms_provider` یک تنظیم است و اینجا فقط آداپتور.
 *
 * ── و چرا کلید در محیط است، نه در تنظیمات ───────────────────────────
 *
 * مقدار هر تنظیم در `audit_log` می‌نشیند و صفحه تنظیمات نشانش می‌دهد.
 * کلید سرویس یک **راز** است: از `SMS_API_KEY` می‌آید، مثل رمز دیتابیس.
 * همان تفکیکی که کل این پروژه دارد — تصمیم در جدول، راز در محیط.
 *
 * ── «log» یک آداپتور واقعی است، نه یک Stub ──────────────────────────
 *
 * پیش‌فرض است و باید باشد: تا وقتی مالک اعتبار نخریده و شماره فرستنده
 * تأیید نشده، پیامک واقعی نباید برود. با `log` همه‌چیز کار می‌کند —
 * صف، Backoff، نامه مرده — و فقط عدم ارسال در لاگ ثبت می‌شود. اولین
 * پیامک واقعی آن‌وقت یک تغییر تنظیم است، نه یک استقرار.
 */
import { retryAfterFor } from "./retry-after.ts";

/** خطای ارسال، با تفکیکی که کل رفتار Retry رویش می‌ایستد. */
export class SmsError extends Error {
  /** آیا تلاش دوباره معنا دارد؟ شماره غلط با تلاش صدم هم درست نمی‌شود. */
  readonly permanent: boolean;
  /**
   * کفِ تأخیر تلاش بعدی از هدر `Retry-After` سرور (ثانیه)، فقط پس از
   * سنجش `parseRetryAfter`. `null` یعنی Backoff عادی صف.
   */
  readonly retryAfterSeconds: number | null;

  readonly uncertain: boolean;

  constructor(message: string, permanent = false, retryAfterSeconds: number | null = null, uncertain = false) {

    super(message);
    this.name = "SmsError";
    this.permanent = permanent;
    this.uncertain = uncertain;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type SmsPattern = { purpose: "otp" | "cheque" | "health"; args: string[] } | {purpose:"invoice";args:string[];bodyId?:number|null} | { purpose: "digest"; args: string[]; bodyId: number | null };

export interface SmsConfig {
  transport?: "console" | "panel";
  accountName?: string;
  otpPattern?: number | null;
  invoicePattern?: number | null;
  digestPattern?: number | null;
  chequePattern?: number | null;
  healthPattern?: number | null;
  provider: string;
  sender: string;
  apiKey: string;
}

export interface SmsSender {
  send(to: string, text: string, pattern?: SmsPattern): Promise<void | string>;
}

/**
 * شماره موبایل ایرانی → شکل استاندارد `09xxxxxxxxx`.
 *
 * ⚠️ این **دومین** تعریف نرمال‌سازی نیست: `sales.normalize_mobile()` در
 *    دیتابیس شماره را برای **تطبیق مشتری** یکسان می‌کند. اینجا شماره
 *    را برای **سرویس‌دهنده** آماده می‌کنیم، که فرمت خودش را می‌خواهد.
 *    دو کار متفاوت روی یک داده.
 *
 * `null` یعنی شماره اصلاً موبایل ایران نیست — یک خطای دائمی، نه چیزی
 * که با تلاش دوباره درست شود.
 */
export function smsDigits(value: string) {
  return value.trim().replace(/[۰-۹٠-٩]/g, digit => String(digit.charCodeAt(0) & 15));
}

export function toLocalMobile(raw: string): string | null {
  // رقم فارسی و عربی هم می‌آید: مشتری در فرم سایت با صفحه‌کلید فارسی
  // تایپ می‌کند و «۰۹۱۲…» برای سرویس‌دهنده یک رشته بی‌معناست.
  const digits = raw
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/\D/g, "");

  // «۰۰۹۸…» هم می‌آید: شکل بین‌المللی که کاربر به‌جای «+» با دو صفر
  // نوشته. اول این، چون «0098…» با الگوی «98…» هم می‌خواند و نتیجه
  // غلط می‌داد.
  if (/^0098\d{10}$/.test(digits)) return `0${digits.slice(4)}`;
  if (/^98\d{10}$/.test(digits)) return `0${digits.slice(2)}`;
  if (/^09\d{9}$/.test(digits)) return digits;
  if (/^9\d{9}$/.test(digits)) return `0${digits}`;
  return null;
}

/** آداپتور بر اساس تنظیم. سرویس ناشناخته یک خطای دائمی است. */
export function makeSender(config: SmsConfig): SmsSender {
  switch (config.provider) {
    case "log":
      return logSender();
    case "kavenegar":
      return kavenegarSender(config);
    case "smsir":
      return smsIrSender(config);
    case "melipayamak":
      return meliPayamakSender(config);
    default:
      // نه یک پیش‌فرض بی‌صدا: سرویس‌دهنده‌ای که نمی‌شناسیم یعنی تنظیم
      // غلط است، و پیامکی که به «log» برود در حالی که مالک فکر می‌کند
      // رفته، از نرفتنش بدتر است.
      throw new SmsError(`سرویس‌دهنده پیامک «${config.provider}» شناخته نشد`, true);
  }
}

/** هیچ پیامکی نمی‌رود؛ متن در خروجی می‌نشیند. پیش‌فرض. */
function logSender(): SmsSender {
  return {
    async send() {
      process.stdout.write(
        "[پیامک — حالت آزمایشی، ارسال نشد]\n",
      );
    },
  };
}

/**
 * پاسخ سرویس‌دهنده → خطای ما.
 *
 * ۴xx یعنی درخواست غلط بود (شماره نامعتبر، اعتبار تمام، فرستنده
 * باطل) و تلاش دوباره همان جواب را می‌گیرد. ۵xx و خطای شبکه یعنی شاید
 * دفعه بعد برود. همان تفکیکی که افزونه ووکامرس دارد.
 */
async function check(res: Response, provider: string): Promise<string> {
  if (res.ok) {
    const data = await res.json().catch(() => null) as {
      status?: unknown; data?: {messageIds?:unknown[]}; return?:{status?:unknown}; entries?:{messageid?:unknown}[];
    } | null;
    const bulk = provider === "sms.ir";
    const status = bulk ? data?.status : data?.return?.status;
    const ids = bulk ? data?.data?.messageIds : data?.entries;
    const id = bulk ? data?.data?.messageIds?.[0] : data?.entries?.[0]?.messageid;
    const valid = typeof id === "number" ? Number.isSafeInteger(id) && id > 0
      : typeof id === "string" && /^[1-9]\d*$/.test(id);
    if ((typeof status === "number" || typeof status === "string") &&
        /^\d+$/.test(String(status)) && Number(status) !== (bulk ? 1 : 200)) {
      throw new SmsError(`${provider} درخواست را نپذیرفت. گزارش سرویس را بررسی کنید.`, true);
    }
    if (bulk && Number(status) === 1 && (id === null || id === 0 || id === "0")) {
      throw new SmsError("سرویس پیامک این گیرنده را نپذیرفت.", true);
    }
    if (String(status) !== (bulk ? "1" : "200") || !Array.isArray(ids) || ids.length !== 1 || !valid) {
      throw new SmsError("پاسخ سرویس پیامک تأیید معتبر ندارد. گزارش سرویس را بررسی کنید.", true, null, true);
    }
    return String(id);
  }
  await res.body?.cancel().catch(() => undefined);
  const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
  throw new SmsError(
    `${provider} پاسخ ${res.status} داد`,
    permanent,
    retryAfterFor(res.status, res.headers.get("retry-after"), Date.now()),
    res.status >= 500 || res.status === 408,
  );
}

/** کاوه‌نگار — https://api.kavenegar.com */
async function postSms(url: string, init: RequestInit) {
  try { return await fetch(url, { ...init, redirect: "error" }); }
  catch { throw new SmsError("نتیجه ارسال نامعلوم است. گزارش سرویس پیامک را بررسی کنید.", true, null, true); }
}

function kavenegarSender(config: SmsConfig): SmsSender {
  if (!config.apiKey) {
    throw new SmsError("کلید سرویس پیامک (SMS_API_KEY) تنظیم نشده است", true);
  }
  return {
    async send(to, text) {
      const url = `https://api.kavenegar.com/v1/${encodeURIComponent(
        config.apiKey,
      )}/sms/send.json`;
      const params = new URLSearchParams({ receptor: to, message: text });
      if (config.sender) params.set("sender", config.sender);

      const res = await postSms(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params,
        signal: AbortSignal.timeout(20_000),
      });
      return check(res, "کاوه‌نگار");
    },
  };
}

/** sms.ir — https://api.sms.ir */
function smsIrSender(config: SmsConfig): SmsSender {
  if (!config.apiKey) {
    throw new SmsError("کلید سرویس پیامک (SMS_API_KEY) تنظیم نشده است", true);
  }
  return {
    async send(to, text) {
      const res = await postSms("https://api.sms.ir/v1/send/bulk", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-api-key": config.apiKey,
        },
        body: JSON.stringify({
          lineNumber: config.sender || undefined,
          messageText: text,
          mobiles: [to],
        }),
        signal: AbortSignal.timeout(20_000),
      });
      return check(res, "sms.ir");
    },
  };
}

function panelStatusOk(status: unknown) {
  return status === 1 || status === "1";
}

function noConsoleError(status: unknown) {
  return status === undefined || status === null || status === "";
}

function meliReceipt(data: Record<string, unknown>, panel: boolean): string {
  const status = panel ? data.RetStatus : data.status;
  const id = panel ? data.Value : data.recId;
  const scalar = typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));
  const digits = scalar ? String(id) : "";
  const validId = panel ? /^[1-9]\d{5,}$/.test(digits) : /^[1-9]\d*$/.test(digits);
  const success = panel ? panelStatusOk(status) : noConsoleError(status);
  if (success && validId) return digits;

  // A receipt ID and an error in the same response are contradictory.
  // Only definite rejections can be reported as failed without reconciliation.
  const refused = panel
    ? !success && ((typeof status === "number" && Number.isSafeInteger(status)) ||
       (typeof status === "string" && /^(?:0|-?[1-9]\d*)$/.test(status)))
    : typeof status === "string" && status.trim() !== "";
  const errorCode = /^(?:0|-[1-9]\d*)$/.test(digits) || (panel && /^[1-9]\d{0,4}$/.test(digits));
  if (!validId && (refused || errorCode)) {
    throw new SmsError("ملی‌پیامک درخواست را نپذیرفت. اعتبار، خط فرستنده و الگو را بررسی کنید.", true);
  }
  throw new SmsError("نتیجهٔ ارسال ملی‌پیامک نامعلوم است. گزارش سرویس را بررسی کنید.", true, null, true);
}

/** ملی‌پیامک — قرارداد کلیددار https://console.melipayamak.com/send/simple */
function meliPayamakSender(config: SmsConfig): SmsSender {
  if (!config.apiKey.trim()) {
    throw new SmsError("کلید ملی‌پیامک را در تنظیمات پیامک، بخش اتصال ذخیره کنید.", true);
  }
  config = { ...config, sender: smsDigits(config.sender) };
  const panel = config.transport === "panel";
  if (panel && !config.accountName?.trim()) throw new SmsError("نام کاربری پنل ملی‌پیامک لازم است", true);
  if (!config.otpPattern && !config.invoicePattern && !config.digestPattern && !config.chequePattern && !config.healthPattern && !/^\d+$/.test(config.sender)) {
    throw new SmsError("شماره فرستنده ملی‌پیامک تنظیم نشده یا نامعتبر است", true);
  }
  return {
    async send(to, text, pattern) {
      const mobile = toLocalMobile(to);
      if (!mobile || !/^09\d{9}$/.test(mobile)) {
        throw new SmsError("شماره گیرنده پیامک نامعتبر است", true);
      }
      let bodyId: number | null | undefined;
      switch (pattern?.purpose) {
        case "otp": bodyId=config.otpPattern; break;
        case "cheque": bodyId=config.chequePattern; break;
        case "health": bodyId=config.healthPattern; break;
        case "invoice": bodyId=pattern.bodyId===undefined ? config.invoicePattern : pattern.bodyId; break;
        case "digest": bodyId=pattern.bodyId; break;
      }
      if (!bodyId && !/^\d+$/.test(config.sender))
        throw new SmsError("ارسال متن آزاد به خط فرستندهٔ تأییدشده نیاز دارد", true);
      const args = pattern?.args ?? [];
      if (bodyId && pattern?.purpose === "invoice" && (args.length !== 2 || args.some(arg => /https?:/i.test(arg))))
        throw new SmsError("پترن رسید فقط شماره فاکتور و مبلغ دارد. نشانی فروشگاه را در متن ثابت پترن بنویسید.", true);
      if (panel && bodyId && args.some(value => value.includes(";")))
        throw new SmsError("پارامتر پترن ملی‌پیامک شامل جداکننده نامعتبر است", true);
      const url = panel
        ? "https://rest.payamak-panel.com/api/SendSMS/" + (bodyId ? "BaseServiceNumber" : "SendSMS")
        : `https://console.melipayamak.com/api/send/${bodyId ? "shared" : "simple"}/${encodeURIComponent(config.apiKey)}`;
      const body = panel
        ? new URLSearchParams({ username: config.accountName!, password: config.apiKey, to: mobile,
            ...(bodyId ? { bodyId: String(bodyId), text: args.join(";") } : { from: config.sender, text, isFlash: "false" }) })
        : JSON.stringify(bodyId ? { bodyId, to: mobile, args } : { from: config.sender, to: mobile, text });
      let res: Response;
      try {
        res = await fetch(url, {
            method: "POST",
            redirect: "error",
            headers: { "content-type": panel ? "application/x-www-form-urlencoded" : "application/json", accept: "application/json" },
            body,
            signal: AbortSignal.timeout(20_000),
          },
        );
      } catch {
        // URL حاوی کلید است؛ خطای خام fetch نباید وارد outbox/log شود.
        throw new SmsError("ارتباط با ملی‌پیامک کامل نشد؛ وضعیت ارسال نامشخص است", true, null, true);
      }
      if (!res.ok) {
        throw new SmsError(
          `ملی‌پیامک پاسخ HTTP ${res.status} داد`,
          res.status >= 400 && res.status < 500 && res.status !== 429,
          retryAfterFor(res.status, res.headers.get("retry-after"), Date.now()),
          res.status >= 500 || res.status === 408,
        );
      }
      let payload: unknown;
      try { payload = await res.json(); }
      catch { throw new SmsError("پاسخ ملی‌پیامک JSON معتبر نیست؛ وضعیت ارسال نامشخص است", true, null, true); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new SmsError("پاسخ ملی‌پیامک فاقد تأیید معتبر ارسال است", true, null, true);
      }
      return meliReceipt(payload as Record<string, unknown>, panel);
    },
  };
}

/** Account probe is read-only. Never return provider text or a URL containing a key. */
export async function meliCredit(connection: { transport: "console" | "panel"; apiKey: string; accountName: string }): Promise<number> {
  if (!connection.apiKey) throw new SmsError("کلید اتصال ذخیره نشده است", true);
  const panel = connection.transport === "panel";
  if (panel && !connection.accountName) throw new SmsError("نام کاربری پنل را وارد کنید", true);
  let response: Response;
  try {
    response = panel
      ? await fetch("https://rest.payamak-panel.com/api/SendSMS/GetCredit", { method: "POST",
          body: new URLSearchParams({ username: connection.accountName, password: connection.apiKey }),
          redirect: "error", signal: AbortSignal.timeout(8000) })
      : await fetch(`https://console.melipayamak.com/api/receive/credit/${encodeURIComponent(connection.apiKey)}`,
          { redirect: "error", signal: AbortSignal.timeout(8000) });
  } catch { throw new SmsError("ارتباط با وب‌سرویس ملی‌پیامک برقرار نشد"); }
  if (!response.ok) throw new SmsError(`ملی‌پیامک درخواست بررسی اعتبار را نپذیرفت (HTTP ${response.status})`);
  const raw: unknown = await response.json().catch(() => null);
  const data = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const amount: unknown = panel ? data?.Value : data?.amount;
  if ((panel ? !panelStatusOk(data?.RetStatus) : !noConsoleError(data?.status)) ||
      (typeof amount !== "number" && typeof amount !== "string") || !/^\d+(?:\.\d+)?$/.test(String(amount)) ||
      !Number.isFinite(Number(amount))) throw new SmsError("اعتبار حساب تأیید نشد؛ نوع کلید و نام کاربری را بررسی کنید");
  return Number(amount);
}
