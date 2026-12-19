/**
 * لایه داده صندوق — تایپ‌ها و تماس‌ها، بدون هیچ منطق UI.
 *
 * ── دو قاعده که این فایل نگهشان می‌دارد ────────────────────────────
 *
 * **پول رشته است.** هر مبلغی که از سرور می‌آید یا به سرور می‌رود
 * `string` است، نه `number`. مبالغ ریالی سریع از محدوده دقیق
 * `number` جاوااسکریپت رد می‌شوند و آن‌وقت جمع فاکتور بی‌صدا یکی دو
 * ریال با جمع سطرها فرق می‌کند. تبدیل فقط در `lib/money.ts` و فقط
 * برای **نمایش**.
 *
 * **قیمت از کلاینت نمی‌آید — مگر از یک مسیر، و آن مسیر مجوزدار است.**
 * `scan`، `setLineQty` و `setLineDiscount` هیچ‌وقت قیمت نمی‌فرستند؛
 * صندوق فقط می‌گوید «این بارکد، این تعداد» و قیمت را سرور از
 * `catalog.price` می‌خواند. تنها استثنا `setLinePrice` است که پشت
 * `sale.price_override` و سقف «کاهش کل» نشسته و با PIN باز نمی‌شود.
 *
 * **جمع‌ها از پاسخ سرور خوانده می‌شوند، نه دوباره حساب.** هر تماسی که
 * سبد را عوض می‌کند، **کل فاکتور** را برمی‌گرداند. دو تعریف از یک
 * جمع، دیر یا زود از هم جدا می‌افتند.
 */
import { api, type RequestOptions } from "./api.ts";

// ── تایپ‌ها ─────────────────────────────────────────────────────────

export interface Warehouse {
  id: string;
  code: string;
  name: string;
  /** `store` قفسه فروشگاه، `stock` انبار پشتیبان، `defective` معیوب. */
  kind: string;
}

export interface Branch {
  id: string;
  code: string;
  name: string;
  warehouses: Warehouse[];
}

export interface PaymentMethod {
  code: string;
  name: string;
  kind: string;
  /** فرم پرداخت با این می‌فهمد شماره پیگیری بخواهد یا نه. */
  requiresRef: boolean;
}

export interface InvoiceCustomer {
  spendableCredit?:string;
  id: string;
  fullName: string | null;
  /** شمارهٔ نرمال‌شده در دیتابیس (`sales.normalize_mobile`). */
  mobile: string | null;
  /** `blocked` یعنی نسیه رد می‌شود؛ سرور دروازه است. */
  status: string;
}

export interface Shift {
  saleCutoffAt?: string | null;
  id: string;
  branchId: string;
  userId: string;
  openedAt: string;
  openingCash: string;
  closedAt: string | null;
  countedCash: string | null;
  expectedCash: string | null;
  variance: string | null;
  status: string;
  /** شمارش پایان شیفت قبل هنگام باز شدن؛ `null` یعنی سنجش نشد (مهاجرت ۱۲۰). */
  openingExpected?: string | null;
  openingVariance?: string | null;
  openingNote?: string | null;
}

export interface InvoiceLine {
  id: string;
  lineNo: number;
  variationId: string;
  sku: string;
  productName: string;
  color?: string | null;
  size?: string | null;
  qty: string;
  unitPrice: string;
  discountAmount: string;
  netAmount: string;
  discountReason: string | null;
  /** فقط وقتی مقدار دارد که قیمت دستی خورده باشد. */
  listPrice: string | null;
  priceOverrideReason: string | null;
}

export interface InvoiceGift {
  wrapCode: string | null;
  colorCode: string | null;
  flowerCode: string | null;
  note: string | null;
  hidePrices: boolean;
}

export interface Invoice {
  id: string;
  createdBy?: string | null;
  /** نام ثبت‌کننده، فقط برای سربرگ صندوق؛ پاسخ قدیمی‌تر ندارد و «—» می‌شود. */
  createdByName?: string | null;
  sellerName?: string | null;
  sellerId?: string | null;
  stockHold?: { expiresAt: string | null; reviewAt: string | null } | null;
  reviewReason?: string | null;
  managerRequestId?: string | null;
  number: string | null;
  branchId: string;
  warehouseId: string;
  shiftId: string | null;
  customerId: string | null;
  /** گیرنده، وقتی خرید برای دیگری است. */
  recipientId: string | null;
  gift: InvoiceGift | null;
  channel: string;
  status: string;
  grossAmount: string;
  discountAmount: string;
  netAmount: string;
  taxAmount: string;
  shippingAmount: string;
  payableAmount: string;
  /** روی پیش‌نویس عمداً صفر است — این ستون را `finalize_invoice` می‌نویسد. */
  paidAmount: string;
  occurredAt: string;
  lines: InvoiceLine[];
  /**
   * تسویهٔ قطعی پس از نهایی‌سازی (F-115-02) — از ستون‌هایی که `finalize_invoice`
   * زیر قفل نوشته. پیش‌نویس `null` است؛ `null` با صفر یکی نیست.
   */
  settlement?: InvoiceSettlement | null;
}

/** همه ریال و رشته؛ `changeAmount` باقی پول نقد و `dueAmount` بدهی نسیهٔ همین فاکتور. */
export interface InvoiceSettlement {
  payableAmount: string;
  paidAmount: string;
  receivedAmount: string;
  changeAmount: string;
  dueAmount: string;
}

/**
 * وضعیت **یک** قصد پرداخت با شناسهٔ خودش (F-115-01). `terminal: false` یعنی
 * «هنوز پیدا نشد» — نه «ثبت نشد».
 */
export type PaymentIntentStatus =
  | { state: "recorded"; terminal: true;
      payment: { id: string; methodCode: string; amount: string; refNo: string | null; status: string; shiftId?: string | null } }
  | { state: "abandoned" | "key_conflict"; terminal: true }
  | { state: "invoice_closed"; terminal: true; invoiceStatus: string }
  | { state: "not_found"; terminal: false };

export interface PaymentResult {
  paymentId: string;
  replayed: boolean;
  /**
   * جمع **همه** پرداخت‌های موفق این فاکتور، نه مبلغ همین پرداخت.
   *
   * از `sum()` سرور می‌آید. در Replay هم جمعِ لحظه پاسخ برمی‌گردد،
   * پس اگر بعدش پرداخت دیگری ثبت شده باشد عدد بزرگ‌تر است.
   */
  receivedAmount: string;
  invoice: Invoice;
}

export interface ReturnReason {
  code: string;
  label: string;
}

/** یک سطر فاکتور، از دید «چقدرش هنوز قابل برگشت است». */
export interface ReturnableLine {
  invoiceLineId: string;
  variationId: string;
  soldQty: string;
  returnedQty: string;
  remainingQty: string;
  unitPrice: string;
  netAmount: string;
  returnedNetAmount?: string;
  taxAmount?: string;
  returnedTaxAmount?: string;
}

export interface Returnable {
  receiptSources?: { id: string; items: string }[];
  invoiceId: string;
  invoiceStatus: string;
  daysSinceSale: number;
  /**
   * مهلت مرجوعی به **ساعت** سنجیده می‌شود، نه روز.
   *
   * گرد کردن روز نمی‌تواند ۴۸ ساعت را بیان کند: با «۲ روز»، فاکتور
   * ۷۱ ساعته هم داخل مهلت شمرده می‌شد.
   */
  hoursSinceSale: number;
  /** دیرتر از مهلت — همچنان ممکن، ولی تأیید مدیر می‌خواهد. */
  late: boolean;
  /** مهلت به ساعت، از همان تنظیمی که `late` را تعیین کرد؛ پاسخ قدیمی‌تر ندارد. */
  windowHours?: number;
  lines: ReturnableLine[];
}

export interface SaleReturn {
  id: string;
  number: string | null;
  invoiceId: string;
  branchId: string;
  status: string;
  reasonCode: string;
  reasonNote: string | null;
  netAmount: string;
  taxAmount: string;
  refundAmount: string;
  refundMethod: string | null;
  receivableApplied: string;
  creditApplied: string;
  cogsAmount: string | null;
  occurredAt: string;
}

export interface DailyReport {
  exchangeCount?: number;
  businessDate: string;
  salesAmount: string;
  receivedAmount: string;
  /** `null` یعنی اجازه دیدن سود نیست — نه اینکه سود صفر بوده. */
  profitAmount: string | null;
  invoiceCount: number;
  returnCount: number;
  /** دریافتی − فروش همان روز، حساب‌شده در SQL (نه در مرورگر). */
  receivedMinusSales: string;
  /**
   * تصمیم مالک (مهاجرت ۱۱۳): بخشی از همان دریافتی که بابت فاکتورهای روزهای قبل است؛ علامت‌دار (بازپرداخت
   * مرجوعیِ فاکتور قبلی منفی). نبودنش (پاسخ قدیمی) یعنی سطر نمایش داده نمی‌شود، نه صفر.
   */
  receivedEarlier?: string;
}

/**
 * همان خلاصه روز به تفکیک ساعت کاری (مهاجرت ۰۸۳). سرور همیشه ۲۴ ساعت
 * (۰ تا ۲۳، مرتب) می‌دهد و جمعشان دقیقاً همان `DailyReport` است. سود بی
 * `cost.view` در همهٔ ساعت‌ها `null` و `profitVisible` برابر `false` است.
 */
export interface DailyHour {
  /** جمع تجمعی فقط از SQL؛ سود نامعلوم همچنان null است. */
  cumulative: { sales: string; received: string; profit: string | null };
  hour: number;
  salesAmount: string;
  receivedAmount: string;
  profitAmount: string | null;
  invoiceCount: number;
  returnCount: number;
  paymentCount: number;
}
/**
 * `currentHour`: ساعت جاری کسب‌وکار برای امروز (از سرور)، `null` برای روز گذشته.
 * ساعت‌های پس از آن «هنوز نیامده»اند، نه صفر.
 */
export interface DailyHourly {
  businessDate: string; currentHour: number | null; profitVisible: boolean; hours: DailyHour[];
  /** فقط با `report.view`؛ صندوق‌دارِ «فقط امروز» `false` و `comparison: null`. */
  comparisonVisible: boolean;
  comparison: DailyComparison | null;
}
/**
 * روز قبل **تا همین لحظه** (مهاجرت ۱۰۹، `sales.previous_day_cutoff`): مرز = آغاز روز قبل +
 * مدت سپری‌شده از آغاز این روز؛ برای روز تمام‌شده کل روز قبل. تجمعی، جمع و اختلاف همه از SQL.
 * ساعت پس از `lastHour` مقدار ندارد (`null`، نه صفر). سود بی `cost.view` همان `null`.
 */
export interface DailyComparison {
  businessDate: string;
  cutoff: string;
  lastHour: number | null;
  total: { sales: string; received: string; profit: string | null };
  /** خلاصهٔ این روز منهای روز قبل تا مرز — از SQL. */
  delta: { sales: string; received: string; profit: string | null };
  hours: { hour: number; cumulative: { sales: string; received: string; profit: string | null } | null }[];
}

/** خلاصه روز به تفکیک کانال فاکتور (مهاجرت ۱۰۸). جمع کانال‌ها همان خلاصه روز است؛ روز خالی آرایهٔ خالی. */
export interface DailyChannel { breakdown?:{sales:string;returns:string;difference:string};exchangeCount?: number; channel: string; salesShare: string | null; salesAmount: string; receivedAmount: string; profitAmount: string | null; invoiceCount: number; returnCount: number }
export interface DailyChannels { businessDate: string; profitVisible: boolean; channels: DailyChannel[] }

/**
 * یک سطل روند روزانه/ماهانه (مهاجرت ۰۹۳): جمع خلاصه روزِ روزهای `from` تا `to`
 * (هر دو شامل)، حساب‌شده در SQL. `partial` یعنی امروز در این سطل است و هنوز تمام نشده.
 */
export interface DailyBucket {
  from: string;
  to: string;
  partial: boolean;
  salesAmount: string;
  receivedAmount: string;
  profitAmount: string | null;
  invoiceCount: number;
  returnCount: number;
  paymentCount: number;
}
export interface DailyTrend { businessDate: string; profitVisible: boolean; buckets: DailyBucket[] }

/**
 * خلاصهٔ دوره‌ای داشبورد (`/reports/dashboard/period`، مهاجرت ۰۹۹). همهٔ پول رشتهٔ
 * ریالی و همهٔ جمع و تفاضل از SQL؛ درصدی در پاسخ نیست. `profitAmount` بی
 * `cost.view` تهی است و `averageInvoice` بی فاکتور تهی — هیچ‌کدام صفر نیست.
 */
export interface PeriodSales {
  invoiceCount: number; grossAmount: string; returnCount: number; returnAmount: string;
  salesAmount: string; profitAmount: string | null; averageInvoice: string | null;
}
export interface PeriodPayments {
  receivedAmount: string; refundedAmount: string; netAmount: string; paymentCount: number; refundCount: number;
}
export interface PeriodSide {
  totals: PeriodSales;
  channels: (PeriodSales & { channel: string })[];
  payments: { totals: PeriodPayments; methods: (PeriodPayments & { methodCode: string; methodName: string })[] };
}
export interface DashboardPeriod {
  businessDate: string; branchId: string | null; profitVisible: boolean;
  current: PeriodSide & { from: string; to: string; partial: boolean };
  previous: PeriodSide & { from: string; to: string };
  delta: PeriodSide;
}

/** درآمدی که هنوز به دفتر نرفته — زنگ خطر داشبورد. */
export interface PostingDay {
  day: string; count: number; gross: string; discount: string; shipping: string; tax: string;
  payable: string; cogs: string; exchanged: string; receipts: string; allocated: string; receivable: string;
  returns: number; uncertain: boolean; existing: boolean; closed: boolean; costMismatch: boolean;
}

export interface UnpostedRow {
  waiting?: boolean;
  firstDay?: string;
  lastDay?: string;
  review?: string | null;
  batchId: string;
  batchKind: string;
  branchId: string;
  channel: string;
  businessDate: string;
  invoiceCount: number;
  payableAmount: string;
  cogsAmount: string;
}

/**
 * آیا این دوره از داشبورد بسته می‌شود؟
 *
 * سه شرط، و هر سه دلیل مالی دارند — نه سلیقه UI:
 *
 * **فقط دوره کانال.** دوره شیفت با شمردن پول کشو بسته می‌شود؛
 * `sales.close_channel_day` هم فقط `kind = 'channel_day'` را می‌شناسد
 * و برای دوره شیفت خطا می‌دهد.
 *
 * **دوره امروز نه.** بستن دوره یعنی هر فاکتور بعدیِ همان روز و همان
 * کانال با «دوره ثبت این فاکتور قبلاً بسته شده است» رد می‌شود —
 * `sales.resolve_posting_batch` این را اجبار می‌کند. کار شبانه هم به
 * همین دلیل امروز را رد می‌کند. `today` باید از **سرور** بیاید
 * (`platform.business_date()`)، نه از ساعت مرورگر: تبلتی که ساعتش
 * عقب است، دوره امروز را «دیروز» می‌دید.
 *
 * **مجوز `period.close`.** که فقط یک راحتی است؛ دروازه سرور است.
 */
export function canClosePeriod(
  row: UnpostedRow,
  today: string,
  mayClose: boolean,
): boolean {
  return row.batchKind === "channel_day" && row.businessDate < today && !row.waiting && mayClose;
}

/**
 * چرا دکمه‌ای نیست — «هیچ» بدتر از یک جمله است.
 *
 * `undefined` یعنی دکمه هست و توضیحی لازم نیست.
 */
export function periodNote(
  row: UnpostedRow,
  today: string,
  mayClose: boolean,
): string | undefined {
  if (row.batchKind !== "channel_day") return "با بستن شیفت صندوق بسته می‌شود";
  if (row.businessDate === today) return "دوره امروز هنوز باز است";
  if (row.businessDate > today) return "تاریخ این دوره در آینده است";
  if (row.waiting) return "مهلت ثبت خودکار تمام نشده است";
  if (!mayClose) return "بستن دوره دسترسی حسابدار می‌خواهد";
  return undefined;
}

export interface ScanResult {
  invoice: Invoice;
  /** درخواست تازه اجرا شد یا پاسخ قبلی برگشت. */
  replayed: boolean;
}

export interface CreatedInvoice extends Invoice {
  replayed?: boolean;
}

// ── تماس‌ها ─────────────────────────────────────────────────────────

/** فقط شعبه‌های مجاز همین کاربر، با انبارهای فعالشان. */
export const pos = {
  branches: (opts?: RequestOptions) => api.get<{ branches: Branch[]; allBranches: boolean }>("/branches", opts)
    .then(r => { lastBranches = r.branches; for (const l of branchListeners) l(r.branches); return r; }),

  /** `creditEnabled` نبود (API پیش از ۰۹۶) یعنی روشن — همان رفتار قبلی. */
  policy: (branchId: string, opts?: RequestOptions) => api.get<{ requireCustomer: boolean; creditEnabled?: boolean; allowFractionalQty?: boolean }>(
    `/pos/policy?branchId=${encodeURIComponent(branchId)}`, opts),

  /**
   * روش‌های فعال. با `branchId`، اسنپ‌پی فقط وقتی می‌آید که **همان شعبه** حساب
   * معتبر دارد (همان سنجش ثبت پرداخت)؛ بی آن اسنپ‌پی هرگز نمی‌آید.
   */
  paymentMethods: (branchId?: string) => api.get<{ methods: PaymentMethod[] }>(
    branchId === undefined ? "/payment-methods" : `/payment-methods?branchId=${encodeURIComponent(branchId)}`),

  /** مشتری وصل‌شده به سبد — فقط نام، شماره و وضعیت؛ `null` یعنی فروش ناشناس. */
  invoiceCustomer: (invoiceId: string, opts?: RequestOptions) =>
    api.get<{ customer: InvoiceCustomer | null }>(`/invoices/${invoiceId}/customer?checkout=1`, opts),

  /** پرداخت‌های موفق ورودی همین فاکتور (باقی پول خروجی جدا ثبت می‌شود). */
  invoicePayments: (invoiceId: string, opts?: RequestOptions) =>
    api.get<{ payments: Array<{ id: string; name: string; amount: string }> }>(`/invoices/${invoiceId}/payments`, opts),

  /** `null` یعنی این کاربر در این شعبه شیفت باز ندارد. */
  openShifts: (branchId: string) =>
    api.get<Array<{ id: string; userName: string; openedAt: string }>>(`/shifts/open?branchId=${encodeURIComponent(branchId)}`),

  currentShift: (branchId: string) =>
    api.get<Shift | null>(`/shifts/current?branchId=${encodeURIComponent(branchId)}`, {signal: AbortSignal.timeout(15000)}),

  /** `openingNote`: دلیل اختلاف با شمارش پایان شیفت قبل (مهاجرت ۱۲۰). */
  openShift: (input: { branchId: string; openingCash: string; openingNote?: string }) =>
    api.post<Shift>("/shifts", input, {signal: AbortSignal.timeout(15000)}),

  shiftSaleStatus: (id: string, branchId: string) => api.get<{salesEnded: boolean}>(
    `/shifts/${id}/sale-status?branchId=${encodeURIComponent(branchId)}`, {signal: AbortSignal.timeout(15000)}),

  closeShift: (
    shiftId: string,
    input: { countedCash: string; note?: string },
    opts?: RequestOptions,
  ) => api.post<Shift & { replayed: boolean }>(`/shifts/${shiftId}/close`, input, opts),

  createInvoice: (
    input: { branchId: string; warehouseId: string; channel?: string; customerId?: string; sellerId?: string },
    opts?: RequestOptions,
  ) => api.post<CreatedInvoice>("/invoices", input, opts),

  /**
   * یک فاکتور، **با** «چقدر تا حالا گرفته‌ایم».
   *
   * `receivedAmount` فقط از این مسیر می‌آید و لازم است چون
   * `paidAmount` روی پیش‌نویس عمداً صفر است. بدون آن، سبدی که پس از
   * Reload بازیابی می‌شود «دریافتی صفر» نشان می‌داد و همان مبلغ
   * دوباره از مشتری گرفته می‌شد.
   */
  checkoutHold: (id: string, minutes?: number | null) =>
    api.post<{ stockHold: NonNullable<Invoice["stockHold"]> }>(`/invoices/${id}/checkout-hold`, minutes === undefined ? {} : { minutes }),
  invoice: (id: string) => api.get<Invoice & { receivedAmount: string }>(`/invoices/${id}`),

  /**
   * فاکتور از روی **شماره رسید** — نقطه شروع هر مرجوعی.
   *
   * شماره در سطح شعبه یکتاست، نه سراسری، پس `branchId` اجباری است.
   */
  invoiceByNumber: (number: string, branchId: string) =>
    api.get<Invoice & { receivedAmount: string }>(
      `/invoices/lookup?number=${encodeURIComponent(number)}&branchId=${encodeURIComponent(branchId)}`,
    ),

  /**
   * اسکن — کالای تکراری روی همان سطر شمرده می‌شود.
   *
   * `qty` رشته و عدد صحیح است: صندوق پوشاک کالای تعدادی می‌فروشد و
   * «۱٫۵ پیراهن» یک اشتباه تایپی است. دیتابیس اعشاری می‌پذیرد؛ این
   * محدودیت عمداً فقط اینجا و در Endpoint صندوق است.
   */
  scan: (
    invoiceId: string,
    input: { barcode?: string; variationId?: string; qty?: string },
    opts?: RequestOptions,
  ) => api.post<ScanResult>(`/invoices/${invoiceId}/scan`, input, opts),

  /** تعداد **مطلق** است نه دلتا — کلیک دوم روی «+» دو بار شمرده نمی‌شود. */
  setLineQty: (invoiceId: string, lineId: string, qty: string, opts?: RequestOptions) =>
    api.patch<Invoice>(`/invoices/${invoiceId}/lines/${lineId}`, { qty }, opts),

  discountCart: (invoice: Invoice, amount: bigint, reason: string) =>
    api.patch<Invoice>(`/invoices/${invoice.id}/cart-discount`, {
      amount: amount.toString(), reason: reason.trim(),
      expected: invoice.lines.map(l => ({id:l.id, net:l.netAmount, discount:l.discountAmount, qty:l.qty})),
    }),

  /**
   * تخفیف روی سطر موجود — بدون بازقیمت‌گذاری.
   *
   * سقف و مجوزش را سرور می‌سنجد، با **همان** دروازه‌ای که افزودن قلم
   * می‌سنجد. تخفیف بالای سقف نقش، ۴۰۳ یا ۴۲۸ می‌گیرد نه رد خاموش.
   */
  setLineDiscount: (
    invoiceId: string,
    lineId: string,
    input: { discountAmount: string; discountReason?: string },
    opts?: RequestOptions,
  ) => api.patch<Invoice>(`/invoices/${invoiceId}/lines/${lineId}/discount`, input, opts),

  /**
   * قیمت دستی روی سطر — «مثل دشت».
   *
   * تنها جایی در این فایل که قیمت به سرور می‌رود، و عمداً مسیر خودش
   * را دارد: مجوز `sale.price_override` جدا از سقف تخفیف سنجیده
   * می‌شود و با PIN هم باز نمی‌شود.
   *
   * فرستادن **قیمت فهرست** یعنی «برگرد به فهرست» — سرور خودش
   * Snapshot و دلیل را پاک می‌کند.
   */
  setLinePrice: (
    invoiceId: string,
    lineId: string,
    input: { unitPrice: string; priceOverrideReason?: string },
    opts?: RequestOptions,
  ) => api.patch<Invoice>(`/invoices/${invoiceId}/lines/${lineId}/price`, input, opts),

  /**
   * چسباندن مشتری به سبد — اختیاری.
   *
   * نرمال‌سازی شماره در **دیتابیس** انجام می‌شود، نه اینجا: دو تعریف
   * یعنی مشتری‌ای که یک بار آنلاین و یک بار حضوری خرید کند دو حساب
   * داشته باشد. اینجا فقط رقم فارسی به لاتین می‌شود، چون صفحه‌کلید
   * فارسی «۰۹۱۲…» می‌فرستد.
   */
  attachCustomer: (
    invoiceId: string,
    input: { mobile: string; fullName?: string; salutation?: "mr" | "ms"; birthDate?: string; consentSms?: boolean; consentMarketing?: boolean; requireNameForNew?: boolean },
    opts?: RequestOptions,
  ) => api.patch<Invoice>(`/invoices/${invoiceId}/customer`, input, opts),

  /**
   * گیرنده — «خرید برای دیگری».
   *
   * `mobile: null` یعنی گیرنده ندارد و ارجاع پاک می‌شود. شماره از
   * همان `normalize_mobile` دیتابیس می‌گذرد، پس گیرنده یک **مشتری
   * واقعی** می‌شود و اندازه‌هایش در پرونده خودش می‌نشیند.
   */
  setRecipient: (
    invoiceId: string,
    input: { mobile: string | null; fullName?: string },
  ) => api.patch<Invoice>(`/invoices/${invoiceId}/recipient`, input),

  giftOptions: () =>
    api.get<{
      options: Array<{ code: string; kind: string; label: string; price: string }>;
    }>("/gift-options"),

  /** بسته‌بندی هدیه. `isGift: false` سطر را پاک می‌کند. */
  setGift: (
    invoiceId: string,
    input: {
      isGift?: boolean;
      wrapCode?: string | null;
      colorCode?: string | null;
      flowerCode?: string | null;
      note?: string | null;
      hidePrices?: boolean;
    },
  ) => api.put<Invoice>(`/invoices/${invoiceId}/gift`, input),

  removeLine: (invoiceId: string, lineId: string, opts?: RequestOptions) =>
    api.del<Invoice>(`/invoices/${invoiceId}/lines/${lineId}`, opts),

  pay: (
    invoiceId: string,
    input: { methodCode: string; amount: string; refNo?: string; accountId?: string; shiftId?: string },
    opts?: RequestOptions,
  ) => api.post<PaymentResult>(`/invoices/${invoiceId}/payments`, input, opts),

  finalize: (invoiceId: string, opts?: RequestOptions) =>
    api.post<Invoice & { replayed: boolean }>(`/invoices/${invoiceId}/finalize`, {}, opts),

  /** «بررسی وضعیت» یک پرداخت — فقط خواندن، با همان شناسهٔ ارسال (`Idempotency-Key`). */
  paymentIntent: (invoiceId: string, key: string) =>
    api.get<PaymentIntentStatus>(`/invoices/${invoiceId}/payment-intents/${encodeURIComponent(key)}`),

  /** «این پرداخت انجام نشده» — شناسه را در سرور مهر می‌کند؛ اگر پیش‌تر ثبت شده، «ثبت شد» برمی‌گردد. */
  abandonPaymentIntent: (invoiceId: string, key: string) =>
    api.post<PaymentIntentStatus>(`/invoices/${invoiceId}/payment-intents/${encodeURIComponent(key)}/abandon`, {}),

  /**
   * خلاصه یک روز کاری.
   *
   * `profitAmount` وقتی `null` است که کاربر `cost.view` نداشته باشد —
   * **نه صفر**. صفر یک ادعای مالی است؛ «اجازه دیدنش را نداری» ادعای
   * دیگری. یکی‌کردنشان یعنی صندوق‌دار فکر کند فروشگاه ضرر کرده.
   */
  /** همان دروازهٔ `dailyReport`؛ کارت «فروش به تفکیک کانال». */
  dailyChannels: (branchId: string, date?: string, opts?: RequestOptions) =>
    api.get<DailyChannels>(
      `/reports/daily/channels?branchId=${encodeURIComponent(branchId)}` +
        (date === undefined ? "" : `&date=${encodeURIComponent(date)}`),
      opts,
    ),

  /** همان دروازهٔ `dailyReport`؛ یک درخواست برای هر سه روند ساعتی. */
  dailyHourly: (branchId: string, date?: string, opts?: RequestOptions) =>
    api.get<DailyHourly>(
      `/reports/daily/hourly?branchId=${encodeURIComponent(branchId)}` +
        (date === undefined ? "" : `&date=${encodeURIComponent(date)}`),
      opts,
    ),

  /**
   * روند روزانه/ماهانه: مرزها از مرورگر (ماه جلالی را مرورگر می‌فهمد)، جمع در SQL.
   * `report.view` می‌خواهد؛ صندوق‌دار ۴۰۳ می‌گیرد و پنل «بی‌دسترسی» نشان می‌دهد.
   */
  dailyTrend: (branchId: string, bounds: readonly string[], opts?: RequestOptions) =>
    api.get<DailyTrend>(
      `/reports/daily/trend?branchId=${encodeURIComponent(branchId)}&bounds=${encodeURIComponent(bounds.join(","))}`,
      opts,
    ),

  /**
   * خلاصهٔ دوره و دورهٔ مبنا (`report.view`). `branchId` تهی یعنی «همهٔ شعبه‌ها» و
   * فقط برای دامنهٔ سراسری معنا دارد؛ سرور خودش تصمیم می‌گیرد، نه این پارامتر.
   */
  dashboardPeriod: (q: { branchId: string | null; from: string; to: string; prevFrom: string; prevTo: string }, opts?: RequestOptions) =>
    api.get<DashboardPeriod>(
      `/reports/dashboard/period?from=${q.from}&to=${q.to}&prevFrom=${q.prevFrom}&prevTo=${q.prevTo}` +
        (q.branchId === null ? "" : `&branchId=${encodeURIComponent(q.branchId)}`),
      opts,
    ),

  dailyReport: (branchId: string, date?: string, opts?: RequestOptions) =>
    api.get<DailyReport>(
      `/reports/daily?branchId=${encodeURIComponent(branchId)}` +
        (date === undefined ? "" : `&date=${encodeURIComponent(date)}`),
      opts,
    ),

  /**
   * دوره‌هایی که درآمدشان هنوز به دفتر نرفته.
   *
   * پشت `cost.view` است، پس صندوق‌دار ۴۰۳ می‌گیرد — و داشبورد باید
   * آن را یک «خطا» نداند، بلکه فقط کارت را نشان ندهد.
   */
  pendingInvoices: (batch: string, page: number, opts?: RequestOptions) =>
    api.get<{ days?: PostingDay[]; invoices: { number: string | null; day: string; amount: string }[]; more: boolean }>(
      `/posting-batches/unposted?batch=${encodeURIComponent(batch)}&page=${page}`, opts),
  unpostedRevenue: (opts?: RequestOptions) => api.get<{ rows: UnpostedRow[] }>("/posting-batches/unposted", opts),

  /**
   * بستن دوره ثبت یک کانال در یک روز — سند فروش و بهای تمام‌شده.
   *
   * **موجودی را دست نمی‌زند.** کالا همان لحظه فروش از انبار خارج شده؛
   * آنچه اینجا بسته می‌شود فقط سند حسابداری است.
   *
   * `Idempotency-Key` نمی‌فرستد و نباید بفرستد: سرور کلید را از
   * (شعبه، کانال، تاریخ) می‌سازد و هدر کلاینت را عمداً نادیده
   * می‌گیرد. هویت این عملیات همان سه‌تایی است، نه هدری که مرورگر
   * تولید کرده.
   */
  closeChannelDay: (input: { branchId: string; channel: string; date: string }) =>
    api.post<{
      batchId: string;
      saleEntry: string | null;
      cogsEntry: string | null;
      replayed: boolean;
    }>("/posting-batches/close-channel-day", input),

  /** علت‌های مجاز مرجوعی با برچسب فارسی — از `platform.setting`. */
  returnReasons: () => api.get<{ reasons: ReturnReason[] }>("/return-reasons"),

  returnable: (invoiceId: string) =>
    api.get<Returnable>(`/invoices/${invoiceId}/returnable`),

  createReturn: (
    input: {
      invoiceId: string;
      reasonCode: string;
      reasonNote?: string;
      refundAmount: string;
      refundMethod?: string;
      refundReference?: string;
      refundPaymentId?: string;
      shiftId?: string;
      lines: Array<{ invoiceLineId: string; qty: string; restock?: boolean }>;
    },
    opts?: RequestOptions,
  ) => api.post<SaleReturn>("/returns", input, opts),

  /**
   * مقصد کالای سالمِ برگشتی — قفسه یا آوتلت.
   *
   * فقط روی پیش‌نویس کار می‌کند: پس از ثبت، حرکت انبار ثبت شده و
   * تغییرناپذیر است. کالای **معیوب** فارغ از این انتخاب به انبار
   * معیوب می‌رود.
   */
  setReturnWarehouse: (returnId: string, warehouseId: string) =>
    api.put<SaleReturn>(`/returns/${returnId}/warehouse`, { warehouseId }),

  seasons: () =>
    api.get<{ seasons: Array<{ code: string; label: string; climate: string }> }>(
      "/seasons",
    ),

  /** ثبت — اینجاست که کالا برمی‌گردد و پول از کشو بیرون می‌رود. */
  postReturn: (returnId: string, opts?: RequestOptions) =>
    api.post<SaleReturn & { replayed: boolean }>(`/returns/${returnId}/post`, {}, opts),

  cancelReturn: (returnId: string) =>
    api.post<SaleReturn>(`/returns/${returnId}/cancel`, {}),

  draftPayments: (id: string) => api.get<{ payments: DraftPayment[]; originalOnly:boolean }>(`/invoices/${id}/draft-payments`),
  refundDraft: (id: string, body: { requestId?: string; reason: string; paymentIds: string[]; payoutMethod?: string; refundReference?: string }, key: string) =>
    api.post<{ invoice: Invoice; replayed: boolean }>(`/invoices/${id}/refund-draft`, body, { idempotencyKey: key }),

  cancel: (invoiceId: string, reason?: string) =>
    api.post<Invoice>(`/invoices/${invoiceId}/cancel`, reason === undefined ? {} : { reason }),
};

export interface DraftPayment {
  method_code?: string;
  id: string; amount: string; status: string; direction: string; kind: string; name: string;
  settlement_id: string | null; settled_at: string | null; fee_amount: string;
}

/**
 * آخرین پاسخ `/branches` همین نشست، برای کارت شعبهٔ منو (طرح ۱۰). کارت درخواست خودش را
 * نمی‌زند: صفحه‌ها همین مسیر را می‌خوانند و کارت از همان پاسخ پر می‌شود. یک درخواستِ
 * اضافه‌ی هم‌زمان با بارشدن صفحه، در جابه‌جایی سریع (WebKit) خطای صفحه گزارش می‌شد.
 */
let lastBranches: Branch[] | null = null;
const branchListeners = new Set<(b: Branch[]) => void>();
export function knownBranches(): Branch[] | null { return lastBranches; }
export function onBranches(listener: (b: Branch[]) => void): () => void {
  branchListeners.add(listener);
  return () => { branchListeners.delete(listener); };
}
