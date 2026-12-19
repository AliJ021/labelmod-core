import { wooOrigin } from "./woo-origin.ts";
import { randomBytes } from "node:crypto";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { retryAfterFor } from "../worker/retry-after.ts";
import { isIP } from "node:net";
import { z } from "zod";
import { SmsError } from "../worker/sms.ts";
import { pinnedLookup, resolveSafeTarget, signBody, type PinnedTarget, type HttpRequestFn } from "../worker/web-push.ts";

const uuidOrEmpty = z.union([z.string().uuid(), z.literal("")]);
export const wooReport = z.object({
  protocol: z.literal(1), pluginVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  wooVersion: z.string().regex(/^(?:\d+\.\d+(?:\.\d+)?(?:[-.][a-zA-Z0-9]+)*|unknown)$/).max(40), siteUrl: z.string().url().max(500),
  branchId: uuidOrEmpty, warehouseId: uuidOrEmpty,
  apiKeyConfigured: z.boolean(), pushConfigured: z.boolean().optional(), stockPolling: z.boolean(), pricePolling: z.boolean(),
  cronDisabled: z.boolean(), stockScheduled: z.boolean(),
  mapping: z.object({ linkedProducts: z.number().int().nonnegative().nullable(), orderIdentity: z.literal("sku"), stockIdentity: z.literal("variationId") }),
  order: z.object({
    found: z.boolean(), status: z.enum(["", "pending", "processing", "on-hold", "completed", "cancelled", "refunded", "failed", "unknown"]), paymentConfirmed: z.boolean(),
    eligible: z.boolean(), recorded: z.boolean(), scheduled: z.boolean(),
    attempts: z.number().int().nonnegative(), hasError: z.boolean(),
    missingSku: z.number().int().nonnegative(), missingMapping: z.number().int().nonnegative(),
  }).nullable(),
  // تله‌متری صف بحرانی افزونه (سفارش/مرجوعی/رزرو → Core). جدا سنجیده می‌شود (`wooQueueView`): نبود یا
  // نامعتبر بودنش فقط همان بخش را «نامعلوم» می‌کند، نه کل تست اتصال را.
  queue: z.unknown().optional(),
  stockHealth: z.unknown().optional(),
});

const count = z.number().int().nonnegative().nullable();
/**
 * قرارداد فقط‌خواندنی تله‌متری صف افزونه. `null` یعنی «افزونه نتوانست بشمارد»؛ میدانِ ناموجود (نسخهٔ
 * قدیمی‌تر افزونه) هم نامعلوم است — هیچ‌کدام صفر نمی‌شود. `failedActions` **سطر** نگه‌داشتهٔ Action Scheduler
 * است، نه کار منطقی؛ `deadTasks` فقط کارهای متوقف‌شده با شکست غیرمنتظره است، نه شکست قطعیِ تجاری.
 */
export const queueTelemetry = z.object({
  backend: z.enum(["action-scheduler", "wp-cron"]),
  group: z.string().max(64),
  pendingDue: count.optional(), pendingFuture: count.optional(), running: count.optional(),
  deadTasks: count, deadScope: z.literal("unexpected_failure_only"),
  deferredTasks: count, busyTasks: count.optional(),
  failedActions: count, failedActionsScope: z.literal("action_scheduler_retained_rows"),
});

export type WooQueueView =
  | { state: "known"; backend: "action-scheduler" | "wp-cron"; counts: {
      due: number | null; scheduled: number | null; running: number | null; deferred: number | null;
      busy: number | null; stoppedTasks: number | null; failedRows: number | null; } }
  | { state: "unknown"; code: "no_queue_telemetry" | "invalid_queue_telemetry"; message: string };

/** گزارش صف افزونه → نمای داشبورد. میدانِ نبوده `null` (نامعلوم) می‌شود، نه صفر. */
export function wooQueueView(raw: unknown): WooQueueView {
  if (raw === undefined) {
    return { state: "unknown", code: "no_queue_telemetry", message: "این نسخهٔ افزونه وضعیت صف را گزارش نمی‌کند؛ افزونه را به‌روز کنید." };
  }
  const q = queueTelemetry.safeParse(raw);
  if (!q.success) {
    return { state: "unknown", code: "invalid_queue_telemetry", message: "گزارش صف افزونه با قرارداد سازگار نیست؛ نسخهٔ افزونه را بررسی کنید." };
  }
  const v = q.data;
  return { state: "known", backend: v.backend, counts: {
    due: v.pendingDue ?? null, scheduled: v.pendingFuture ?? null, running: v.running ?? null,
    deferred: v.deferredTasks, busy: v.busyTasks ?? null, stoppedTasks: v.deadTasks, failedRows: v.failedActions,
  } };
}

/** بدنه محدود، اتصال پین‌شده، بدون دنبال‌کردن تغییر مسیر یا بازتاب خطای مقصد. */
export function readPinnedJson(target: PinnedTarget, body: string, headers: Record<string, string>, send: HttpRequestFn = request,
  maxBytes = 32768): Promise<{ status: number; body: unknown; responseType?: string; retryAfter?: string }> {
  return new Promise((resolve, reject) => {
    const host = target.url.hostname.replace(/^\[|\]$/g, "");
    const req = send({ protocol: "https:", hostname: host,
      port: target.url.port || 443, path: target.url.pathname, method: "POST",
      lookup: pinnedLookup(target.ips), servername: isIP(host) ? undefined : host, headers,
    }, res => {
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          clearTimeout(timer);
          const error = Object.assign(new Error("پاسخ بیش از حد بزرگ است"), { code: "RESPONSE_TOO_LARGE" });
          reject(error); req.destroy(error); return;
        }
        chunks.push(chunk);
      });
      res.on("error", err => { clearTimeout(timer); reject(err); });
      res.on("aborted", () => { clearTimeout(timer); reject(Object.assign(new Error("پاسخ ناتمام بود"), { code: "ECONNRESET" })); });
      res.on("end", () => {
        clearTimeout(timer);
        let parsed: unknown = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* پاسخ غیر JSON معتبر نیست. */ }
        const retryAfter = res.headers?.["retry-after"];
        const mime = res.headers?.["content-type"]?.split(";")[0]?.toLowerCase().trim();
        const responseType = mime && (mime.includes("json") ? "json" : mime === "text/html" ? "html" : "other");
        resolve({ status: res.statusCode ?? 0, body: parsed, ...(responseType && { responseType }), ...(retryAfter && { retryAfter }) });
      });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error("مهلت اتصال تمام شد"), { code: "ETIMEDOUT" })), 8000);
    timer.unref();
    req.on("error", err => { clearTimeout(timer); reject(err); });
    req.end(body);
  });
}

type ReadDiagnostic = { attempt: number; host: string; durationMs: number; responseType?: string; status?: number; reason: string; upstreamCode?: string };
export type WooCallDeps = { resolve?: typeof resolveSafeTarget; read?: typeof readPinnedJson;
  onAttempt?: (event: ReadDiagnostic) => void };
export type WooFailure = { ok: false; code: string; message: string; remote: null };
const wooFailure = (code: string, message: string): WooFailure => ({ ok: false, code, message, remote: null });

/**
 * یک درخواست امضاشده به مسیر افزونه — تنها تعریف، برای تست اتصال و «سفارش‌های سایت».
 * سنجش نشانی، اتصال پین‌شده، HMAC با Nonce تازه، بی دنبال‌کردن تغییر مسیر، و خطای امضا یکسان.
 * پاسخ ۲۰۰ یا ۴۰۴ به فراخوان برمی‌گردد تا معنای ۴۰۴ (مسیر نیست یا موضوع نیست) را خودش تعیین کند.
 */
type ReadRoute = "orders" | "diagnostics" | "delivery-audit";
type WooResponse = (WooFailure & { status?: number; upstreamCode?: string; responseType?: string; retrySeconds?: number }) | { ok: true; status: number; body: unknown; responseType?: string };

// Only this store has explicitly identified both hosts as the same installation.
function alternateStoreUrl(raw: string): URL | null {
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || raw.includes("?") || raw.includes("#")) return null;
  if (url.hostname === "labelmod.com") url.hostname = "www.labelmod.com";
  else if (url.hostname === "www.labelmod.com") url.hostname = "labelmod.com";
  else return null;
  return url;
}

export async function signedWooPost(config: { siteUrl: string; secret: string | undefined }, route: ReadRoute, payload: unknown,
  deps: WooCallDeps = {}, maxBytes?: number): Promise<WooResponse> {
  if (!config.secret) return wooFailure("missing_secret", "در تنظیمات اتصال ووکامرس کلید امضای ارسال لحظه‌ای را بسازید و در افزونه ذخیره کنید.");
  const body = JSON.stringify(payload);
  async function attempt(url: string, n: number) {
    const start = performance.now();
    const result = await readWooHost(url, config.secret!, route, body, deps, maxBytes);
    deps.onAttempt?.({ attempt: n, durationMs: Math.round(performance.now() - start), ...(result.responseType && { responseType: result.responseType }),
      host: URL.parse(url)?.hostname ?? "invalid", reason: result.ok ? "response" : result.code,
      ...(result.status !== undefined && { status: result.status }), ...(!result.ok && result.upstreamCode && { upstreamCode: result.upstreamCode }) });
    return result;
  }
  const primary = wooOrigin(config.siteUrl);
  const first = await attempt(primary, 1);
  const alternate = shouldTryAlternate(first) ? alternateStoreUrl(primary) : null;
  if (route === "orders" && !first.ok) {
    if (first.retrySeconds !== undefined && first.retrySeconds > 1) return first;
    const transient = first.code === "network" || [408, 421, 425, 500, 502, 503, 504].includes(first.status ?? 0)
      || (first.status === 409 && first.upstreamCode === "lmc_replay") || first.status === 429;
    if (transient) {
      await delay(first.retrySeconds === undefined ? (first.status === 429 ? 1000 : 200) : first.retrySeconds * 1000);
      return attempt(alternate?.href ?? primary, 2);
    }
    if (first.code !== "redirect") return first;
  }
  return alternate ? attempt(alternate.href, 2) : first;
}

function shouldTryAlternate(result: WooResponse): boolean {
  if (!result.ok) return ["network", "redirect", "remote_unavailable"].includes(result.code);
  if (result.status === 200) return result.body === null;
  // A genuine order lookup with no match is conclusive on either host.
  return result.status === 404 && z.object({ code: z.literal("lmc_order_not_found") }).safeParse(result.body).success === false;
}

async function readWooHost(siteUrl: string, secret: string, route: ReadRoute, body: string,
  deps: WooCallDeps, maxBytes?: number): Promise<WooResponse> {
  let target: PinnedTarget;
  try {
    // ابتدا خود نشانی تنظیم‌شده سنجیده می‌شود تا query/fragment/اطلاعات ورود حذف و پنهان نشوند.
    target = await (deps.resolve ?? resolveSafeTarget)(siteUrl);
    target.url.pathname = target.url.pathname.replace(/\/+$/, "") + "/wp-json/lmc/v1/" + route;
  } catch (error) {
    if (error instanceof SmsError && !error.permanent) return wooFailure("network", "نام سایت به نشانی شبکه تبدیل نشد.");
    return wooFailure("unsafe_target", "نشانی سایت یا DNS معتبر و عمومی نیست؛ HTTPS و دامنهٔ نهایی را در تنظیمات بررسی کنید.");
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  try {
    const headers = {
      "content-type": "application/json", "x-lmc-timestamp": timestamp, "x-lmc-nonce": nonce,
      "x-lmc-signature": "sha256=" + signBody(secret, timestamp, nonce, body),
    };
    const response = maxBytes === undefined
      ? await (deps.read ?? readPinnedJson)(target, body, headers)
      : await (deps.read ?? readPinnedJson)(target, body, headers, undefined, maxBytes);
    const rawCode = z.object({ code: z.enum(["lmc_replay", "lmc_no_secret", "lmc_missing_headers", "lmc_stale",
      "lmc_bad_signature", "lmc_bad_nonce", "lmc_nonce_unavailable", "lmc_bad_orders_query", "rest_no_route", "rest_forbidden",
      "rest_invalid_param", "rest_cannot_access", "lmc_order_not_found"]) }).safeParse(response.body);
    const failed = (code: string, message: string) => {
      const retrySeconds = retryAfterFor(response.status, response.retryAfter, Date.now());
      return { ...wooFailure(code, route === "orders" ? `${message} (HTTP ${response.status})` : message), status: response.status, ...(response.responseType && { responseType: response.responseType }),
        ...(rawCode.success && { upstreamCode: rawCode.data.code }), ...(retrySeconds !== null && { retrySeconds }) };
    };
    if (response.status >= 300 && response.status < 400) return failed("redirect", "سایت تغییر مسیر می‌دهد؛ نشانی HTTPS نهایی را وارد کنید. تغییر مسیر دنبال نشد.");
    // ۴۰۰ یعنی افزونه امضا را پذیرفت ولی خودِ درخواست (فیلتر، صفحه، شناسه) را نه؛ «افزونه خاموش است» نیست.
    if (response.status === 400) return failed("bad_query", "افزونه این درخواست را نپذیرفت؛ فیلتر یا صفحه را تغییر دهید، یا نسخهٔ افزونه را بررسی کنید.");
    if (route === "orders" && response.status === 403 && response.responseType === "html") {
      return failed("authentication", "سایت دسترسی را رد کرد و یک صفحهٔ HTML برگرداند. پاسخ افزونه دریافت نشد.");
    }
    if ([401, 403].includes(response.status)) return failed("authentication", "امضای اتصال پذیرفته نشد؛ یکسان‌بودن کلید امضا و ساعت دو سرور را بررسی کنید.");
    if (response.status === 429) return failed("rate_limit", "سایت درخواست‌های زیادی دریافت کرده است؛ کمی بعد دوباره تلاش کنید.");
    if (response.status > 400 && response.status < 500 && response.status !== 404 && response.status !== 408) return failed("request_rejected", "سایت درخواست خواندن سفارش‌ها را نپذیرفت.");
    if (response.status !== 200 && response.status !== 404) return failed("remote_unavailable", "افزونه پاسخ موفق نداد؛ فعال‌بودن افزونه، کلید امضا و جدول Nonce را بررسی کنید.");
    return { ok: true, status: response.status, body: response.body, ...(response.responseType && { responseType: response.responseType }) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const upstreamCode = typeof code === "string" && /^[A-Z][A-Z0-9_]{1,55}$/.test(code) ? code : "TRANSPORT_ERROR";
    const permanent = upstreamCode === "RESPONSE_TOO_LARGE" || /CERT|TLS|SSL/.test(upstreamCode);
    return { ...wooFailure(permanent ? "transport_rejected" : "network", "پاسخ کامل دریافت نشد؛ اتصال یا اندازهٔ پاسخ سایت را بررسی کنید."), upstreamCode };
  }
}

/** هویت همان فروشگاه و همان مسیر نصب؛ دو نام تأییدشدهٔ لیبل‌مد یک فروشگاه‌اند. */
export function sameWooSite(configured: string, reported: string): boolean {
  const expected = new URL(configured);
  const actual = new URL(reported);
  return !(actual.username || actual.password || actual.search || actual.hash || (actual.origin !== expected.origin && actual.origin !== alternateStoreUrl(configured)?.origin)
    || actual.pathname.replace(/\/+$/, "") !== expected.pathname.replace(/\/+$/, ""));
}

export async function testWooConnection(config: { siteUrl: string; secret: string | undefined }, orderId?: number,
  deps: WooCallDeps = {}) {
  const response = await signedWooPost(config, "diagnostics", orderId === undefined ? {} : { orderId }, deps);
  if (!response.ok) return response;
  if (response.status === 404) return wooFailure("plugin_route", "مسیر تست اتصال پیدا نشد؛ نسخهٔ تازهٔ افزونه و تنظیم پیوندهای یکتا را بررسی کنید.");
  const parsed = wooReport.safeParse(response.body);
  if (!parsed.success) return wooFailure("invalid_response", "پاسخ با قرارداد تست اتصال سازگار نیست؛ نسخهٔ افزونه را بررسی کنید.");
  if (!sameWooSite(config.siteUrl, parsed.data.siteUrl)) {
    return wooFailure("site_mismatch", "هویت سایت پاسخ‌دهنده با نشانی تنظیم‌شده یکسان نیست؛ دامنه و مسیر نصب را بررسی کنید.");
  }
  return { ok: true as const, code: "connected", message: "امضا و هویت سایت تأیید شد؛ ثبت سفارش و اجرای Worker با این آزمون اثبات نمی‌شود.", remote: parsed.data };
}
