/**
 * لایه داده گزارش‌ها — تایپ‌ها و تماس‌ها، بدون منطق UI.
 *
 * ── سه چیزی که این لایه نگه می‌دارد ────────────────────────────────
 *
 * **پول رشته است.** هر مبلغی `string` است. تنها عدد واقعی
 * `marginPercent` است — یک درصد، نه یک مبلغ.
 *
 * **`null` یعنی «اجازه دیدنش را نداری»، نه صفر.** ستون‌های بها و سود
 * برای کاربری که `cost.view` ندارد `null` برمی‌گردند. صفحه باید «—»
 * نشان بدهد، نه «۰» — صفر یک ادعای مالی است.
 *
 * **شعبه را کلاینت تحمیل نمی‌کند.** `branchId` اختیاری است؛ اگر
 * نفرستیم، سرور خودش شعبه کاربر را می‌گذارد. برای کاربری که به چند
 * شعبه دسترسی دارد، سرور ۴۲۲ «شعبه را مشخص کنید» می‌دهد.
 */
import { api, type RequestOptions } from "./api.ts";
import { parseRial } from "./money.ts";

/**
 * جمع ستونِ جدولِ جلوی چشم با `bigint`. اگر حتی یک سطر `null` باشد (بی
 * `cost.view`)، جمع هم نامعلوم است — نه جمعِ سطرهای معلوم، که کمتر از
 * واقعیت است و صفر-مانند خوانده می‌شود.
 */
export function sumRialOrNull(values: readonly (string | null)[]): bigint | null {
  let total = 0n;
  for (const v of values) {
    if (v === null) return null;
    total += parseRial(v);
  }
  return total;
}

export interface SalesRow {
  businessDate: string;
  channel: string;
  invoiceCount: number;
  grossAmount: string;
  discountAmount: string;
  netAmount: string;
  returnCount: number;
  returnAmount: string;
  /** `null` یعنی `cost.view` ندارد — نه اینکه بها صفر بوده. */
  cogsAmount: string | null;
  profitAmount: string | null;
}

export interface ProfitRow {
  variationId: string;
  sku: string;
  productName: string;
  color: string;
  size: string;
  qtySold: string;
  qtyReturned: string;
  netAmount: string;
  cogsAmount: string;
  profitAmount: string;
  /** `null` یعنی فروش خالص صفر شده؛ درصد بی‌معناست. */
  marginPercent: number | null;
}

export interface ValuationResult {
  rows: ValuationRow[];
  total?: number;
  totals?: { onHand: string; reserved: string; available: string; value: string };
}

export interface ValuationRow {
  availabilityReason?: string;
  warehouseId: string;
  warehouseName: string;
  variationId: string;
  sku: string;
  productName: string;
  color: string;
  size: string;
  onHand: string;
  reserved: string;
  available: string;
  totalValue: string;
  unitCost: string | null;
}

/** کمبود موجودی (۱۰۴): یک سطر = (تنوع، انبار). تعداد رشته است. */
export interface LowStockRow {
  availabilityReason?: string;
  warehouseId: string;
  warehouseName: string;
  variationId: string;
  productId: string;
  sku: string;
  productName: string;
  color: string;
  size: string;
  onHand: string;
  reserved: string;
  available: string;
}
/** `threshold = null` یعنی آستانه تعریف نشده — نامعلوم، نه «کمبودی نیست». */
export interface LowStockResult {
  threshold: string | null;
  total: number | null;
  /** صفحهٔ ۱-پایه؛ شمار کل و سطرهای همین صفحه از یک snapshot سرورند. */
  page: number;
  pageSize: number | null;
  pages: number;
  truncated: boolean;
  rows: LowStockRow[];
}

export interface MovementRow {
  occurredAt: string;
  warehouseName: string;
  kind: string;
  qty: string;
  unitCost: string | null;
  valueDelta: string | null;
  runningQty: string;
  refType: string | null;
  refId: string | null;
  note: string | null;
}

export interface LedgerRow {
  entryDate: string;
  entryNumber: string;
  description: string | null;
  partyName: string | null;
  debit: string;
  credit: string;
  running: string;
}

export interface TrialRow {
  code: string;
  name: string;
  accountType: string;
  openingBalance: string;
  debit: string;
  credit: string;
  closingBalance: string;
}

export interface PartyRow {
  partyType: string;
  partyId: string;
  partyName: string | null;
  code: string;
  parentName: string;
  debit: string;
  credit: string;
  balance: string;
}

export interface ShiftRow {
  shiftId: string;
  branchName: string;
  userName: string;
  openedAt: string;
  closedAt: string | null;
  openingCash: string;
  cashSales: string;
  cashRefunds: string;
  cashIn: string;
  cashOut: string;
  /** شیفت باز هنوز شمرده نشده — `null` است، نه صفر. */
  expectedCash: string | null;
  countedCash: string | null;
  variance: string | null;
  status: string;
}

export interface Period {
  from: string;
  to: string;
  branchId?: string | undefined;
}

/** حرکت انبار — برچسب فارسی، چون `kind` یک کد است. */
export const MOVEMENT_KIND: Record<string, string> = {
  purchase_receipt: "رسید خرید",
  purchase_return: "برگشت از خرید",
  sale: "فروش",
  sale_return: "مرجوعی فروش",
  transfer_in: "انتقال ورودی",
  transfer_out: "انتقال خروجی",
  adjustment: "تعدیل",
  stock_count: "انبارگردانی",
  revaluation: "تجدید ارزیابی",
  opening: "افتتاحیه",
};

export const CHANNEL_LABEL: Record<string, string> = {
  pos: "صندوق",
  web: "سایت",
  phone: "تلفنی",
  instagram: "اینستاگرام",
};

export const PARTY_LABEL: Record<string, string> = {
  customer: "مشتری",
  supplier: "تأمین‌کننده",
};

function qs(p: Period, extra: Record<string, string | number | undefined> = {}): string {
  const q = new URLSearchParams({ from: p.from, to: p.to });
  if (p.branchId) q.set("branchId", p.branchId);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== "") q.set(k, String(v));
  }
  return q.toString();
}

export interface HourlyRow {
  hourTotal: string;
  businessDate: string;
  hourOfDay: number;
  channel: string;
  invoiceCount: number;
  itemQty: string;
  netAmount: string;
}

export interface CompareRow {
  channel: string;
  invoiceCount: number;
  netAmount: string;
  profitAmount: string | null;
  prevInvoiceCount: number;
  prevNetAmount: string;
  prevProfitAmount: string | null;
  deltaAmount: string;
  /** `null` یعنی دوره مبنا صفر بود — با «صفر درصد» یکی نیست. */
  deltaPercent: number | null;
  direction: "up" | "down" | "flat";
}

export interface BasketRow {
  businessDate: string;
  channel: string;
  invoiceCount: number;
  knownCustomers: number;
  anonymousCount: number;
  itemQty: string;
  lineCount: number;
  netAmount: string;
  qtyPerInvoice: string;
}

export interface CustomerBasketRow {
  customerId: string;
  fullName: string | null;
  mobile: string | null;
  invoiceCount: number;
  itemQty: string;
  netAmount: string;
  lastPurchase: string;
}

export interface PendingSales { count: number; net: string; cost: string }

export const reports = {
  statements:(p:Period,opts?:RequestOptions)=>api.get<{pending?:PendingSales; rows:Array<{section:string;label:string;amount:string}>}>(`/reports/statements?${qs(p)}`,opts),
  sales: (p: Period, opts?: RequestOptions) => api.get<{ pending?:PendingSales; rows: SalesRow[] }>(`/reports/sales?${qs(p)}`, opts),

  hourly: (p: Period, opts?: RequestOptions) => api.get<{ rows: HourlyRow[] }>(`/reports/hourly?${qs(p)}`, opts),

  /** هر دو بازه صریح‌اند — تقویم جلالی در `lib/jalali-period.ts` حسابشان می‌کند. */
  compare: (p: Period, prev: { from: string; to: string }, opts?: RequestOptions) =>
    api.get<{ rows: CompareRow[] }>(
      `/reports/compare?${qs(p, { prevFrom: prev.from, prevTo: prev.to })}`, opts,
    ),

  basket: (p: Period, opts?: RequestOptions) => api.get<{ rows: BasketRow[] }>(`/reports/basket?${qs(p)}`, opts),

  customerBasket: (p: Period, opts?: RequestOptions, limit = 50) =>
    api.get<{ rows: CustomerBasketRow[] }>(`/reports/customer-basket?${qs(p, { limit })}`, opts),

  profitByProduct: (p: Period, opts?: RequestOptions, limit = 50) =>
    api.get<{ rows: ProfitRow[] }>(`/reports/profit-by-product?${qs(p, { limit })}`, opts),

  valuation: (scopeQuery: string, opts?: RequestOptions) =>
    api.get<ValuationResult>(
      `/reports/inventory-valuation${scopeQuery ? `?${scopeQuery}` : ""}`, opts,
    ),

  lowStock: (scope: { branchId?: string | undefined; warehouseId?: string | undefined; page?: number | undefined }, opts?: RequestOptions) => {
    const q = new URLSearchParams();
    if (scope.branchId) q.set("branchId", scope.branchId);
    if (scope.warehouseId) q.set("warehouseId", scope.warehouseId);
    if (scope.page && scope.page > 1) q.set("page", String(scope.page));
    const s = q.toString();
    return api.get<LowStockResult>(`/reports/low-stock${s === "" ? "" : `?${s}`}`, opts);
  },

  movements: (p: Period, variationId: string, warehouseId?: string, opts?: RequestOptions) =>
    api.get<{ rows: MovementRow[] }>(
      `/reports/stock-movements?${qs(p, { variationId, warehouseId })}`, opts,
    ),

  accountLedger: (p: Period, code: string, opts?: RequestOptions) =>
    api.get<{ rows: LedgerRow[] }>(`/reports/account-ledger?${qs(p, { code })}`, opts),

  trialBalance: (p: Period, opts?: RequestOptions) =>
    api.get<{ rows: TrialRow[] }>(`/reports/trial-balance?${qs(p)}`, opts),

  partyBalances: (partyType?: string, opts?: RequestOptions) =>
    api.get<{ rows: PartyRow[] }>(
      `/reports/party-balances${partyType ? `?partyType=${encodeURIComponent(partyType)}` : ""}`, opts,
    ),

  cashReconciliation: (p: Period, opts?: RequestOptions) =>
    api.get<{ rows: ShiftRow[] }>(`/reports/cash-reconciliation?${qs(p)}`, opts),
};

/**
 * نشانی دانلود CSV همان گزارش.
 *
 * ── چرا لینک، و نه `fetch` و ساخت Blob ────────────────────────────
 *
 * دانلود با `fetch` یعنی کل فایل اول در حافظه مرورگر بنشیند و بعد یک
 * `Blob` و یک `<a>` موقت ساخته شود. برای گزارشی که می‌تواند هزاران
 * سطر باشد این هم کند است هم بی‌دلیل: مرورگر خودش می‌تواند مستقیم
 * ذخیره کند، چون سرور `Content-Disposition: attachment` می‌فرستد.
 *
 * کوکی نشست `SameSite=Strict` و هم‌دامنه است، پس با یک پیمایش ساده
 * هم فرستاده می‌شود. `GET` است، پس توکن CSRF هم لازم ندارد.
 *
 * ⚠️ نشانی **همان** Endpoint صفحه است، فقط با `format=csv`. مسیر
 *    دانلود جدا یعنی دو نسخه از همان دروازه‌ها، و آن که عقب می‌ماند
 *    همان است که دور زده می‌شود.
 */
export function csvUrl(path: string, query: string): string {
  return `/api${path}?${query}${query === "" ? "" : "&"}format=csv`;
}

/** نشانی CSV برای گزارش‌های بازه‌دار. */
export function periodCsvUrl(
  path: string,
  p: Period,
  extra: Record<string, string | number | undefined> = {},
): string {
  return csvUrl(path, qs(p, extra));
}

/**
 * بازه پیش‌فرض: از اول همین ماه میلادی تا امروز.
 *
 * ⚠️ «امروز» **از سرور** می‌آید، نه از `new Date()` مرورگر. تبلتی که
 *    ساعتش عقب باشد، بازه‌ای می‌ساخت که فروش امروز را نداشت — و
 *    گزارشِ ناقص از گزارشِ نبوده بدتر است.
 *
 * تقویم شمسی نیست و عمداً: بازه‌ها به سرور به‌شکل ISO می‌روند و
 * `platform.business_date()` مرجع است. نمایش شمسی کار لایه نمایش
 * است و امروز هیچ‌جای این پروژه تبدیل تقویم ندارد.
 */
export function defaultPeriod(today: string): { from: string; to: string } {
  const from = `${today.slice(0, 7)}-01`;
  return { from, to: today };
}
