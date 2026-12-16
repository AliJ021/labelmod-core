import { existsSync } from "node:fs";
import { test as base, expect, type Page, type Route } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { freemem } from "node:os";
import { redactText, safeRequestPath } from "./redact";
import type { Product, Variation } from "../src/lib/catalog";
import type { AppUser, Customer } from "../src/lib/people";
import type { Me } from "../src/lib/session";
import type { Branch, DailyComparison, DailyHour, DailyHourly, DailyReport, DashboardPeriod, PeriodPayments, PeriodSales } from "../src/lib/pos";
import type { PermissionRule } from "../src/lib/admin";
import type { StockSync } from "../src/lib/stock-sync";
import type { DashboardOperations } from "../src/lib/dashboard-operations";
import { ZONES } from "../src/lib/navigation";

export const product: Product = { id: "11111111-1111-4111-8111-111111111111", code: "TR-1405", nameInternal: "شلوار پارچه‌ای رگولار با نام طولانی برای بررسی چیدمان", nameWeb: null, brandId: null, brandName: null, categoryId: null, categoryName: null, season: null, collection: null, fabric: null, fit: null, originCountry: null, taxRateCode: "standard", notes: null, status: "active", variationCount: 1, pricedCount: 1, sellableCount: 1, sellablePricedCount: 1, priceMin: "1234000", priceMax: "1234000" };
const variation: Variation = { id: "v1", color: "سرمه‌ای", size: "XL", sku: "TR-1405-NAVY-XL", barcode: "1234567890123", status: "active", price: "1234000", priceKind: "regular", priceSince: "2026-09-16T00:00:00Z", locked: false };
const me: Me = { id: "22222222-2222-4222-8222-222222222222", fullName: "مدیر آزمایشی", roles: ["admin"], expiresAt: "2027-01-01T00:00:00Z", elevated: true, enrollmentRequired: false, device: null };
const branches: Branch[] = [{ id: "b1", code: "TEST", name: "شعبه آزمایشی", warehouses: [{ id: "w1", code: "STORE", name: "انبار آزمایشی", kind: "store" }] }];
/** پاسخ `/reports/daily` مثل سرور: تفاضل دریافتی و فروش را «سرور» (این داده) می‌دهد، نه برنامه. */
export function dailyBody(o: Omit<DailyReport, "receivedMinusSales">): DailyReport {
  return { ...o, receivedMinusSales: String(BigInt(o.receivedAmount) - BigInt(o.salesAmount)) };
}
const daily: DailyReport = dailyBody({ businessDate: "2026-09-16", salesAmount: "12340000", receivedAmount: "11000000", profitAmount: "2340000", invoiceCount: 12, returnCount: 1 });
/**
 * «دیروز تا همین لحظه» نمونه، مثل پاسخ سرور (مهاجرت ۱۰۹): فروش دیروز ساعت ۱۰ و ۱۷، مرز همان ساعت جاری
 * (روز تمام‌شده: کل روز)؛ تجمعی، جمع و اختلاف با جمع ساعت‌های امروز — همان تعریف SQL، نه منطق برنامه.
 */
export function yesterdayUntil(today: Record<number, Partial<DailyHour>>, profitVisible: boolean, currentHour: number | null): DailyComparison {
  const lastHour = currentHour ?? 23;
  const y: Record<number, [bigint, bigint, bigint]> = { 10: [3000000n, 3000000n, 1000000n], 17: [6000000n, 5000000n, 2000000n] };
  let s = 0n, r = 0n, p = 0n;
  const hours = Array.from({ length: 24 }, (_, hour) => {
    if (hour > lastHour) return { hour, cumulative: null };
    s += y[hour]?.[0] ?? 0n; r += y[hour]?.[1] ?? 0n; p += y[hour]?.[2] ?? 0n;
    return { hour, cumulative: { sales: String(s), received: String(r), profit: profitVisible ? String(p) : null } };
  });
  const sum = (k: "salesAmount" | "receivedAmount" | "profitAmount") => Object.values(today).reduce((t, h) => t + BigInt(h[k] ?? "0"), 0n);
  return { businessDate: "2026-09-15", cutoff: "2026-09-15T20:30:00.000000Z", lastHour,
    total: { sales: String(s), received: String(r), profit: profitVisible ? String(p) : null },
    delta: { sales: String(sum("salesAmount") - s), received: String(sum("receivedAmount") - r), profit: profitVisible ? String(sum("profitAmount") - p) : null },
    hours };
}
/** ۲۴ ساعت خلاصه روز (مثل پاسخ سرور)؛ ساعت‌های نام‌برده جایگزین صفر می‌شوند. */
export function hourlyDay(over: Record<number, Partial<DailyHour>> = {}, profitVisible = true, businessDate = daily.businessDate, currentHour: number | null = null,
  comparison: DailyComparison | null = yesterdayUntil(over, profitVisible, currentHour)): DailyHourly {
  // فقط ساخت پاسخ ساختگی آزمون؛ برنامه جمع را از SQL دریافت می‌کند.
  let sales = 0n, received = 0n, profit = 0n;
  return { businessDate, currentHour, profitVisible, comparisonVisible: comparison !== null, comparison, hours: Array.from({ length: 24 }, (_, hour) => ({
    hour, salesAmount: "0", receivedAmount: "0", profitAmount: profitVisible ? "0" : null,
    invoiceCount: 0, returnCount: 0, paymentCount: 0, ...over[hour],
    ...(profitVisible ? {} : { profitAmount: null }),
  })).map(h => {
    sales += BigInt(h.salesAmount); received += BigInt(h.receivedAmount); profit += BigInt(h.profitAmount ?? "0");
    return { ...h, cumulative: { sales: String(sales), received: String(received), profit: profitVisible ? String(profit) : null } };
  }) };
}
/**
 * روند پیش‌فرض، **آشتی‌شده با `daily`**: جمع ساعت‌ها دقیقاً همان سه کارت است (همان ثابتی که
 * سرور تضمین می‌کند)، با یک ساعت مرجوعیِ منفی.
 */
/** کانال‌های همان روز پیش‌فرض؛ جمعشان دقیقاً `daily` است (همان ثابت مهاجرت ۱۰۸). */
export const DEFAULT_CHANNELS = { businessDate: "2026-09-16", profitVisible: true, channels: [
  { channel: "pos", salesShare: "0.7998", salesAmount: "9870000", receivedAmount: "8800000", profitAmount: "1900000", invoiceCount: 9, returnCount: 1 },
  { channel: "web", salesShare: "0.2001", salesAmount: "2470000", receivedAmount: "2200000", profitAmount: "440000", invoiceCount: 3, returnCount: 0 },
] };
export const DEFAULT_HOURLY = hourlyDay({
  11: { salesAmount: "4340000", receivedAmount: "4000000", profitAmount: "840000", invoiceCount: 5, paymentCount: 5 },
  18: { salesAmount: "9000000", receivedAmount: "7500000", profitAmount: "2000000", invoiceCount: 7, paymentCount: 6 },
  20: { salesAmount: "-1000000", receivedAmount: "-500000", profitAmount: "-500000", returnCount: 1, paymentCount: 1 },
});
/**
 * خلاصهٔ دورهٔ پیش‌فرض داشبورد — **خودسازگار** مثل پاسخ سرور: جمع کانال‌ها = جمع، خالص =
 * دریافتی − بازپرداخت، و تفاضل = جاری − مبنا. هر آزمونی که عدد خاصی بخواهد، `periodBody` را صدا می‌زند.
 */
/**
 * کارت همگام‌سازی سایت (دستهٔ C): پیش‌فرض یک وضعیت آرامِ **دانسته** است — ارسال روشن، صف خالی در هر دو جهت.
 * آزمونی که حالت خاصی بخواهد، `syncBody` را با بخش دلخواه صدا می‌زند.
 */
export function syncBody(o: { core?: Partial<StockSync["coreToWoo"]>; woo?: StockSync["wooToCore"] } = {}): StockSync {
  return {
    checkedAt: "2026-09-16T08:00:00.000Z",
    coreToWoo: { enabled: true, misconfigured: false, reconcileMinutes: 15,
      counts: { due: 0, scheduled: 0, retrying: 0, running: 0, leaseExpired: 0, deadExhausted: 0, deadRejected: 0 },
      oldestOpenSeconds: null, lastSentAt: "2026-09-16T07:59:00.000Z", sample: { total: 0, items: [] }, ...o.core },
    wooToCore: o.woo ?? { state: "known", backend: "action-scheduler", fetchedAt: "2026-09-16T08:00:00.000Z",
      counts: { due: 0, scheduled: 0, running: 0, deferred: 0, busy: 0, stoppedTasks: 0, failedRows: 0 } },
  };
}
/**
 * کارهای عملیاتی (دستهٔ D): پیش‌فرض آرام و **دانسته** — یک شیفت باز امروز، چکی سررسیدگذشته نیست، یک طلب.
 * آزمونی که حالت خاصی بخواهد، `opsBody` را با بخش دلخواه صدا می‌زند.
 */
export function opsBody(o: Partial<Pick<DashboardOperations, "shifts" | "cheques" | "receivables" | "lowStock">> = {}): DashboardOperations {
  const none = { count: 0, amount: "0", nextDue: null };
  return {
    businessDate: "2026-09-16", branchId: "b1",
    shifts: o.shifts ?? { state: "ready", openCount: 1, carriedOverCount: 0, closedToday: 0, varianceToday: 0,
      open: [{ id: "sh1", userName: "صندوق‌دار آزمون", openedAt: "2026-09-16T05:00:00.000Z", carriedOver: false }] },
    cheques: o.cheques ?? { state: "ready", warningDays: 7, received: { overdue: none, dueSoon: none }, issued: { overdue: none, dueSoon: none } },
    receivables: o.receivables ?? { state: "ready", owed: { count: 1, amount: "1500000" }, credit: { count: 0, amount: "0" } },
    lowStock: o.lowStock ?? { state: "ready", threshold: "2", total: 0, warehouses: [{ id: "w1", name: "قفسه فروشگاه", count: 0 }] },
  };
}
export function periodBody(o: { profitVisible?: boolean; branchId?: string | null; from?: string; to?: string; prevFrom?: string; prevTo?: string } = {}): DashboardPeriod {
  const pv = o.profitVisible ?? true;
  const sales = (n: number, g: bigint, rn: number, r: bigint, p: bigint): PeriodSales => ({
    invoiceCount: n, grossAmount: String(g), returnCount: rn, returnAmount: String(r), salesAmount: String(g - r),
    profitAmount: pv ? String(p) : null, averageInvoice: n === 0 ? null : String((g * 2n + BigInt(n)) / (BigInt(n) * 2n)),
  });
  const pay = (i: bigint, out: bigint, n: number, rn: number): PeriodPayments =>
    ({ receivedAmount: String(i), refundedAmount: String(out), netAmount: String(i - out), paymentCount: n, refundCount: rn });
  const sub = (a: string, b: string) => String(BigInt(a) - BigInt(b));
  const curPos = sales(30, 45_000_000n, 2, 1_500_000n, 9_000_000n), curWeb = sales(12, 18_000_001n, 1, 2_000_000n, 3_000_000n);
  const prevPos = sales(25, 40_000_000n, 1, 500_000n, 8_000_000n), prevWeb = sales(0, 0n, 0, 0n, 0n);
  const total = (a: PeriodSales, b: PeriodSales) => sales(a.invoiceCount + b.invoiceCount, BigInt(a.grossAmount) + BigInt(b.grossAmount),
    a.returnCount + b.returnCount, BigInt(a.returnAmount) + BigInt(b.returnAmount),
    pv ? BigInt(a.profitAmount!) + BigInt(b.profitAmount!) : 0n);
  const cur = { totals: total(curPos, curWeb), channels: [{ channel: "pos", ...curPos }, { channel: "web", ...curWeb }],
    payments: { totals: pay(52_000_000n, 3_500_000n, 41, 2), methods: [
      { methodCode: "card", methodName: "کارت‌خوان", ...pay(30_000_000n, 2_000_000n, 25, 1) },
      { methodCode: "cash", methodName: "نقدی", ...pay(22_000_000n, 1_500_000n, 16, 1) },
      { methodCode: "transfer", methodName: "کارت‌به‌کارت", ...pay(0n, 0n, 0, 0) }] } };
  const prev = { totals: total(prevPos, prevWeb), channels: [{ channel: "pos", ...prevPos }, { channel: "web", ...prevWeb }],
    payments: { totals: pay(39_000_000n, 500_000n, 24, 1), methods: [
      { methodCode: "card", methodName: "کارت‌خوان", ...pay(20_000_000n, 0n, 12, 0) },
      { methodCode: "cash", methodName: "نقدی", ...pay(18_000_000n, 500_000n, 11, 1) },
      { methodCode: "transfer", methodName: "کارت‌به‌کارت", ...pay(1_000_000n, 0n, 1, 0) }] } };
  const dSales = (a: PeriodSales, b: PeriodSales): PeriodSales => ({
    invoiceCount: a.invoiceCount - b.invoiceCount, grossAmount: sub(a.grossAmount, b.grossAmount), returnCount: a.returnCount - b.returnCount,
    returnAmount: sub(a.returnAmount, b.returnAmount), salesAmount: sub(a.salesAmount, b.salesAmount),
    profitAmount: pv ? sub(a.profitAmount!, b.profitAmount!) : null,
    averageInvoice: a.averageInvoice === null || b.averageInvoice === null ? null : sub(a.averageInvoice, b.averageInvoice),
  });
  const dPay = (a: PeriodPayments, b: PeriodPayments): PeriodPayments => ({
    receivedAmount: sub(a.receivedAmount, b.receivedAmount), refundedAmount: sub(a.refundedAmount, b.refundedAmount),
    netAmount: sub(a.netAmount, b.netAmount), paymentCount: a.paymentCount - b.paymentCount, refundCount: a.refundCount - b.refundCount,
  });
  return {
    businessDate: daily.businessDate, branchId: o.branchId === undefined ? "b1" : o.branchId, profitVisible: pv,
    current: { from: o.from ?? "2026-09-10", to: o.to ?? daily.businessDate, partial: (o.to ?? daily.businessDate) === daily.businessDate, ...cur },
    previous: { from: o.prevFrom ?? "2026-09-03", to: o.prevTo ?? "2026-09-09", ...prev },
    delta: {
      totals: dSales(cur.totals, prev.totals),
      channels: cur.channels.map((c, i) => ({ channel: c.channel, ...dSales(c, prev.channels[i]!) })),
      payments: { totals: dPay(cur.payments.totals, prev.payments.totals),
        methods: cur.payments.methods.map((m, i) => ({ methodCode: m.methodCode, methodName: m.methodName, ...dPay(m, prev.payments.methods[i]!) })) },
    },
  };
}
export const staff: AppUser = { id: "33333333-3333-4333-8333-333333333333", username: "synthetic_staff", fullName: "پرسنل آزمایشی", mobile: null, isActive: true, createdAt: "2026-01-01T00:00:00Z", hasPin: false, hasTotp: false, roles: [{ roleCode: "cashier", roleName: "صندوق‌دار", branchId: null, branchName: null }], activeSessions: 1 };
export const customer: Customer = { id: "c1", mobile: "09000000000", fullName: "مشتری آزمایشی با نام بلند برای بررسی چیدمان جدول", email: null, status: "active", creditLimit: "0", dueDays: 0, consentSms: false, consentMarketing: false, address: null, postalCode: null, city: null, province: null, tags: [], internalNote: null, createdAt: "2026-01-01T00:00:00Z", invoiceCount: 2, totalPurchased: "9876000", balance: "1234000" };
export const rule: PermissionRule = { roleCode: "admin", roleName: "مدیر", operation: "price.change", allowed: true, maxAmount: null, maxPercent: null, needsApprovalFrom: null, hasRule: true };

type Handler = (route: Route, url: URL) => Promise<void>;
export class MockApi {
  handlers = new Map<string, Handler>();
  calls: string[] = [];
  /** درخواست‌های API در راه: از ورود به route تا پایان پاسخ (حتی اگر صفحه لغوش کند). */
  inflight = 0;
  unexpected: string[] = [];
  errors: string[] = [];
  external: string[] = [];
  fonts: string[] = [];
  productRows = [product];
  permissionRows = [rule];
  defaults: Record<string, unknown> = {
    "GET /backups/bale": {schedule:{enabled:false,hour:0,minute:0},history:[]},
    "GET /catalog/attribute-terms": [{kind:"color",label:"استخوانی"},{kind:"size",label:"XL"}],
    "GET /pos/policy": { requireCustomer: false },
    "GET /auth/me": me, "GET /branches": { branches }, "GET /reports/daily": daily, "GET /reports/daily/hourly": DEFAULT_HOURLY, "GET /reports/daily/channels": DEFAULT_CHANNELS,
    "GET /pos/sellers": { sellers:[{id: me.id, name: me.fullName},{id:staff.id,name:staff.fullName}], sessionId:"test-session" },
    "GET /reports/dashboard/period": periodBody(),
    "GET /dashboard/stock-sync": syncBody(),
    "GET /dashboard/operations": opsBody(),
    "GET /posting-batches/unposted": { rows: [] }, "GET /auth/can": { verdict: "allow", approver: null, reason: "" },
    "GET /settings": { groups: [] }, "GET /settlement-terms": { terms: [] }, "GET /terminal-drivers": { terminals: [] }, "GET /customers": { customers: [] },
    "GET /products/ref-data": { brands: [], categories: [] }, "GET /seasons": { seasons: [] },
    ["GET /products/" + product.id]: { product, variations: [variation] },
    ["GET /products/" + product.id + "/stock-matrix"]: { totalOnHand:"12", cells:{ navy:{ XL:{variationId:"v1",onHand:"12",reserved:"2"} } } },
    "GET /auth/2fa/sms/status": { enabled:false, maskedMobile:null },
    "GET /variations/v1/price-history": { history: [] },
    "GET /reports/sales": { rows: [] }, "GET /reports/hourly": { rows: [] }, "GET /reports/cash-reconciliation": { rows: [] },
    "GET /treasury/accounts": { accounts: [] }, "GET /treasury/balances": { balances: [] }, "GET /products/summary": { activeProducts: 8, activeVariations: 28, inventoryValue: "1220800000", pricesLast30Days: 0 }, "GET /treasury/transactions": { transactions: [] }, "GET /treasury/drawers": { businessDate: "2026-09-16", shiftsVisible: true, shifts: [], moves: [] },
    "GET /purchasing/expense-accounts": [], "GET /purchasing/pay-accounts": [], "GET /suppliers": [],
    "GET /receipts": [], "GET /purchase-returns": { returns: [] }, "GET /open-exchanges": { cases: [] }, "GET /returns/today": { businessDate: "2026-09-16", returns: [] }, "GET /stock-counts": [], "GET /cheques/due": { due: [] },
    "GET /dashboard/recent-sales": { rows: [] },
    "GET /invoices": { rows: [], total: 0, pageSize: 50 },
    "GET /reports/daily/trend": { businessDate: "2026-09-16", profitVisible: true, buckets: [] },
    "GET /users": { users: [staff, { ...staff, id: me.id, username: "synthetic_admin", fullName: me.fullName }] }, "GET /roles": { roles: [{ code: "cashier", name: "صندوق‌دار" }] },
    "POST /auth/change-password": { ok: true }, "POST /auth/lock": { locked: true }, "POST /auth/logout": { ok: true },
    "GET /auth/pin": { hasPin:false, length:4 },
  };
  async install(page: Page) {
    page.on("pageerror", e => this.errors.push(e.message));
    page.on("response", r => { if (r.url().endsWith(".woff2") && r.ok()) this.fonts.push(r.url()); });
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://127.0.0.1:4173") { this.external.push(url.href); await route.abort(); return; }
      if (!url.pathname.startsWith("/api/")) { await route.continue(); return; }
      const key = route.request().method() + " " + url.pathname.slice(4);
      this.calls.push(key + url.search);
      this.inflight++;
      try { await this.respond(route, url, key); } finally { this.inflight--; }
    });
  }
  /**
   * تا همهٔ درخواست‌های API در راه پاسخ بگیرند صبر می‌کند — پیش از ترک صفحه، تا WebKit قطع درخواست با
   * ناوبری را «خطای صفحه» نشمارد. `waitForLoadState("networkidle")` این کار را نمی‌کند: آن یک نقطهٔ
   * یک‌بارهٔ ناوبری است و پس از رسیدن، فراخوان دوباره بی‌درنگ برمی‌گردد؛ ردّ CI (webkit-dark-768،
   * run 42480673872) بیست درخواست `auth/can` و `/branches` در راه را هنگام ناوبری بعدی نشان داد.
   * پیش از صدا زدن، چیزی از صفحه که پس از سوار شدن برنامه می‌آید دیده شده باشد.
   */
  async settled() {
    await expect.poll(() => this.inflight, { message: "API requests still in flight" }).toBe(0);
  }
  private async respond(route: Route, url: URL, key: string) {
      const handler = this.handlers.get(key);
      if (handler) { await handler(route, url); return; }
      if (key === "GET /labels/frame") {
        const labelModule = "../../api/src/catalog/label.ts";
        const { LABEL_FRAME_HTML, LABEL_FRAME_CSP } = await import(labelModule);
        await route.fulfill({ contentType: "text/html", body: LABEL_FRAME_HTML, headers: { "content-security-policy": LABEL_FRAME_CSP } });
        return;
      }
      const body = key === "GET /products" ? { products: this.productRows, page: 1, hasMore: false } : key === "GET /permission-rules" ? { rules: this.permissionRows } : this.defaults[key];
      if (body === undefined) { this.unexpected.push(key + url.search); await route.fulfill({ status: 501, json: { error: { code: "unmocked", message: key } } }); return; }
      await route.fulfill({ json: body });
  }
}
/**
 * شواهد شکست (پایدار، فقط هنگام شکست): رویدادهای صفحه، زمینه و مرورگر را فقط ثبت می‌کند و
 * هیچ ادعایی ندارد. پرونده فقط برای آزمون ناموفق نوشته می‌شود و CI آن را در لاگ چاپ می‌کند.
 * زمینه: شکست متناوب webkit-dark-375 در PR #106 که علتش ثابت نشد و artifactش از بیرون خوانا نبود.
 * هدر، کوکی و بدنهٔ درخواست ثبت نمی‌شود — فقط روش، مسیر و متن خطا. Query و Fragment
 * هیچ نشانی‌ای ثبت نمی‌شود (LM-106-L03): درخواست و ناوبری فقط مسیر، و کل متن پیش از نوشتن
 * از `redactText` می‌گذرد.
 */
export const test = base.extend<{ api: MockApi; diagnostics: void }>({
  diagnostics: [async ({ page }, use, testInfo) => {
    const started = Date.now(), log: string[] = [];
    const mb = (n: number) => Math.round(n / 1048576);
    const note = (m: string) => { log.push(`${new Date().toISOString()} +${((Date.now() - started) / 1000).toFixed(2)}s ${m}`); };
    const context = page.context(), browser = context.browser();
    note(`start project=${testInfo.project.name} worker=${testInfo.workerIndex} parallel=${testInfo.parallelIndex} pid=${process.pid} rssMB=${mb(process.memoryUsage().rss)} freeMB=${mb(freemem())}`);
    page.on("crash", () => note("PAGE CRASH (web content process died)"));
    page.on("close", () => note("page close event"));
    context.on("close", () => note("context close event"));
    const disconnected = () => note("BROWSER DISCONNECTED");
    browser?.on("disconnected", disconnected);
    page.on("pageerror", e => note(`pageerror: ${e.message.slice(0, 300)}`));
    page.on("console", m => { if (m.type() === "error" || m.type() === "warning") note(`console.${m.type()}: ${m.text().slice(0, 300)}`); });
    page.on("requestfailed", r => note(`requestfailed ${r.method()} ${safeRequestPath(r.url())} :: ${r.failure()?.errorText ?? "?"}`));
    page.on("framenavigated", f => { if (f === page.mainFrame()) note(`navigated ${safeRequestPath(f.url())}`); });
    await use();
    browser?.off("disconnected", disconnected);
    if (testInfo.status !== testInfo.expectedStatus) {
      note(`end status=${testInfo.status} pageClosed=${page.isClosed()} browserConnected=${browser?.isConnected() ?? "n/a"} rssMB=${mb(process.memoryUsage().rss)} freeMB=${mb(freemem())}`);
      await writeFile(testInfo.outputPath("diagnostics.log"), redactText(log.join("\n")) + "\n");
    }
  }, { auto: true }],
  api: [async ({ page }, use) => {
    const api = new MockApi(); await api.install(page); await use(api);
    expect(api.unexpected, "Unexpected API request").toEqual([]);
    expect(api.errors, "Uncaught browser exception").toEqual([]);
    expect(api.external, "External requests are forbidden").toEqual([]);
  }, { auto: true }],
});
export { expect };
export async function openCatalog(page: Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: "کالا و قیمت", exact: true }).click();
  await expect(page.locator("main").getByRole("searchbox")).toBeVisible();
}
export async function settings(page: Page, value: string, label: string) {
  await openZone(page, "تنظیمات");
  await expect(page.locator(".settings-nav")).toBeVisible();
  const picker = page.getByRole("combobox", { name: "بخش تنظیمات" });
  if (await picker.isVisible()) await picker.selectOption(value);
  else await page.getByRole("tab", { name: label, exact: true }).click();
}
/** بخش «برداشت و پاداش» — همان الگوی ناوبری بخش‌ها، در ناحیهٔ منوی اصلی. */
export async function personnel(page: Page, value: string, label: string) {
  if (new URL(page.url()).searchParams.get("page") !== "personnel") await openZone(page, "برداشت و پاداش");
  await expect(page.locator(".settings-nav")).toBeVisible();
  const picker = page.getByRole("combobox", { name: "بخش برداشت و پاداش" });
  if (await picker.isVisible()) await picker.selectOption(value);
  else await page.getByRole("tab", { name: label, exact: true }).click();
}
export async function fontsReady(page: Page) {
  await page.evaluate(async () => {
    for (const weight of [300, 400, 500, 600, 700, 800]) await document.fonts.load(weight + " 16px Vazirmatn", "کالا");
    for (const weight of [400, 500, 600, 700]) await document.fonts.load(weight + ' 16px "IBM Plex Mono"', "12345");
    await document.fonts.ready;
  });
  await expect.poll(() => page.evaluate(() => [...document.fonts].every(font => font.status === "loaded"))).toBe(true);
}

export async function openZone(page: Page, name: string) {
  const nav = page.getByRole("tablist", { name: "بخش‌ها", exact: true });
  const phone = page.viewportSize()!.width < 900;
  // صندوقِ گوشی (طرح ۱۰، تصمیم مالک) نوار پایین ندارد؛ آنجا همهٔ بخش‌ها از ☰ سربرگ‌اند.
  const posPhone = phone && await page.locator(".workspace--pos-phone").count() > 0;
  if (!posPhone) await expect(nav).toBeVisible();
  // گوشی: فقط مقصدهای نوار پایین زبانه‌اند؛ بقیه از برگهٔ مودال «بیشتر» (پیوند، نه زبانه).
  if (!phone || (!posPhone && MOBILE_PRIMARY.includes(name))) {
    await nav.getByRole("tab", { name, exact: true }).click();
    return;
  }
  await page.getByRole("button", { name: posPhone ? "بازکردن منو" : "بخش‌های بیشتر", exact: true }).click();
  await page.getByRole("dialog", { name: "همهٔ بخش‌ها" }).getByRole("link", { name, exact: true }).click();
}

/**
 * حساب و خروج (طرح ۱۰): در دسکتاپ پای نوار کناری، در گوشی پای منوی ☰. محدوده‌ای که این دو کنترل
 * در آن‌اند را برمی‌گرداند و در گوشی منو را باز می‌کند.
 */
export async function accountScope(page: Page) {
  if (page.viewportSize()!.width >= 900) return page.locator("body");
  await page.getByRole("button", { name: "بازکردن منو", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "همهٔ بخش‌ها" });
  await expect(sheet).toBeVisible();
  return sheet;
}
const MOBILE_PRIMARY: readonly string[] = ZONES.filter(z => z.mobilePrimary).map(z => z.label);

export const panelFont = existsSync(new URL("../src/assets/fonts/Digikala-variable.woff2", import.meta.url)) ? "Digikala" : "Vazirmatn";
