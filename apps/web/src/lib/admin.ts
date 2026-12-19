/**
 * کلاینت کدینگ حساب، پایانه‌ها و سقف مجوزها.
 *
 * سه چیزی که مالک خواست از صفحه عوض شوند و **کلید تنظیم نیستند،
 * جدول‌اند** — پس صفحه خودکارِ `platform.setting` جوابشان نمی‌داد.
 *
 * مثل بقیه کلاینت‌های این پروژه، اینجا هیچ قاعده‌ای تکرار نمی‌شود:
 * سلسله‌مراتب حساب، سقف درصد و نگهبان قفل‌شدن همه در دیتابیس‌اند و
 * پیام خطایشان فارسی و برای کاربر است. این فایل فقط شکل داده را
 * می‌داند.
 */
import { api } from "./api.ts";

export type AccountLevel = "group" | "kol" | "moin" | "tafsili";
export type AccountNature = "debit" | "credit";
export type AccountType =
  | "asset"
  | "liability"
  | "equity"
  | "revenue"
  | "expense"
  | "contra_revenue";

export interface Account {
  code: string;
  parentCode: string | null;
  name: string;
  level: AccountLevel;
  nature: AccountNature;
  type: AccountType;
  isPostable: boolean;
  isActive: boolean;
  /** حسابی که فرزند دارد نمی‌تواند سند بپذیرد. */
  hasChildren: boolean;
  /** حسابی که سند خورده، ماهیت و نوعش قفل است. */
  hasEntries: boolean;
}

/**
 * یک سطر نگاشت حساب.
 *
 * `eventType`/`leg`/`side` **کلید**اند نه میدان قابل ویرایش: قرارداد
 * کدند و `sales.post_batch()` مؤلفه را به نام می‌خواند. تنها چیزی که
 * صفحه عوض می‌کند `accountCode` است.
 */
export interface PostingRule {
  id: number;
  eventType: string;
  leg: string;
  side: "debit" | "credit";
  accountCode: string;
  accountName: string;
  accountType: AccountType;
  accountNature: AccountNature;
  partyType: string | null;
  description: string;
  isActive: boolean;
  /** روشن یعنی تراکنش هم می‌تواند حساب را تعیین کند (کدام صندوق، کدام بانک). */
  allowAccountOverride: boolean;
  /**
   * شمار سطرهای سند روی **حساب فعلی** — نه روی این قاعده.
   *
   * ⚠️ تغییر نگاشت سندهای قبلی را بازنویسی نمی‌کند و نباید بکند؛ این
   *    عدد فقط به کاربر می‌گوید انتظار نداشته باشد عوض شوند.
   */
  entryCount: number;
}

/** یک زنگ خطر سیستم — از `platform.health_alerts()`. */
export interface HealthAlert {
  code: string;
  severity: "critical" | "warn";
  title: string;
  /** شمار سطرهای مشکل‌دار. عدد است نه پول. */
  count: number;
  detail: string;
}

/** یک پیام که پس از سقف تلاش نرفت. */
export interface DeadLetter {
  /** ⚠️ رشته است، نه عدد: `bigint` صف از حد امن `number` می‌گذرد. */
  id: string;
  topic: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  age: string;
}

/** حسابی که می‌شود نگاشت را به آن برد: قابل ثبت و فعال. */
export interface PostingAccount {
  code: string;
  name: string;
  type: AccountType;
}

export interface AccountInput {
  name: string;
  level: AccountLevel;
  parentCode: string | null;
  nature: AccountNature;
  type: AccountType;
  isPostable: boolean;
}

export interface SettlementTerm {
  id: string;
  code: string;
  name: string;
  kind: string;
  /** رشته است، نه عدد: `numeric(5,3)` و `number` جاوااسکریپت ۰٫۲۳۵ را دقیق نگه نمی‌دارد. */
  feePercent: string;
  settlementDays: number;
  /** از `settings.security` می‌آید — سرور تصمیم می‌گیرد، نه کلاینت. */
  canEdit: boolean;
}

export interface DeviceDriver {
  code: string;
  label: string;
  deviceKind: string;
  vendor: string | null;
  sdkDocUrl: string | null;
  notes: string | null;
  /** ⚠️ `false` یعنی مستنداتش ثبت شده ولی کدش نوشته نشده. */
  isImplemented: boolean;
  /** `false` یعنی بازنشسته — در فهرست انتخاب پایانه نمی‌آید. */
  isActive: boolean;
}

/**
 * ورودی افزودن یا ویرایش یک درایور.
 *
 * ⚠️ `isImplemented` عمداً اینجا نیست. آن یک واقعیت درباره کد سرور
 * است، نه یک تنظیم — و سرور هم از این مسیر دست‌نخورده رهایش می‌کند.
 */
export interface DriverInput {
  label: string;
  deviceKind: string;
  vendor: string | null;
  sdkDocUrl: string | null;
  notes: string | null;
  sortOrder?: number;
  reason?: string;
}

export interface TerminalDriver {
  accountId: string;
  accountCode: string;
  accountName: string;
  kind: string;
  driverCode: string | null;
  driverLabel: string | null;
  vendor: string | null;
  sdkDocUrl: string | null;
  isImplemented: boolean | null;
  driverConfig: Record<string, unknown>;
  canEdit: boolean;
}

export interface PermissionRule {
  roleCode: string;
  roleName: string;
  operation: string;
  allowed: boolean;
  /** پول در JSON رشته است. `null` یعنی بی‌سقف — که با «۰» یکی نیست. */
  maxAmount: string | null;
  maxPercent: number | null;
  needsApprovalFrom: string | null;
  hasRule: boolean;
}

export interface Tafsili {
  parentCode: string;
  parentName: string;
  code: string;
  partyType: string;
  partyId: string;
  partyName: string | null;
  debit: string;
  credit: string;
  balance: string;
}

export interface OpeningLeg {
  leg: string;
  amount: string;
}

/**
 * مؤلفه‌های سند افتتاحیه.
 *
 * این فهرست از `db/seed/020_posting_rules.sql` می‌آید و همان‌جا هم
 * اجبار می‌شود؛ اگر روزی مؤلفه‌ای اضافه شود، سرور مؤلفه ناشناخته را رد
 * می‌کند و اینجا هم باید اضافه شود. برچسب فارسی‌اش اینجاست چون
 * **متن رابط کاربری** است، نه قاعده مالی.
 */
export const OPENING_LEGS: Array<{ leg: string; label: string; side: "debit" | "credit" }> = [
  { leg: "cash", label: "موجودی صندوق", side: "debit" },
  { leg: "bank", label: "موجودی بانک", side: "debit" },
  { leg: "inventory", label: "موجودی کالا", side: "debit" },
  { leg: "receivable", label: "مانده بدهکاران", side: "debit" },
  { leg: "payable", label: "مانده بستانکاران", side: "credit" },
  { leg: "equity", label: "سود و زیان انباشته", side: "credit" },
];

/**
 * دستگاه مورد اعتماد.
 *
 * ⚠️ راز دستگاه هرگز اینجا نمی‌آید — نه خودش، نه هشش. `enrolled` فقط
 *    می‌گوید ثبت‌نام کامل شده یا نه. نمای `identity.device_overview`
 *    اصلاً ستونش را ندارد.
 */
export interface Device {
  id: string;
  fingerprint: string;
  label: string;
  kind: string;
  branchId: string | null;
  branchName: string | null;
  isApproved: boolean;
  approvedAt: string | null;
  approvedByName: string | null;
  enrolled: boolean;
  enrolledAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  activeSessions: number;
}

export interface LiveSession {
  id: string;
  userId: string;
  username: string;
  fullName: string;
  deviceId: string | null;
  deviceLabel: string | null;
  authMethod: string;
  /** نشستی که با PIN باز شده — عملیات حساس رویش بسته است. */
  pinUnlocked: boolean;
  ip: string | null;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
}

export const admin = {
  tafsili: () => api.get<{ rows: Tafsili[] }>("/tafsili"),

  postOpening: (input: { branchId: string; fiscalYear: number; legs: OpeningLeg[] }) =>
    api.post<{ entryId: string }>("/opening-balance", input),

  accounts: (signal?: AbortSignal) => api.get<{ accounts: Account[] }>("/accounts", signal ? {signal} : {}),

  saveAccount: (code: string, input: AccountInput) =>
    api.put<Account>(`/accounts/${encodeURIComponent(code)}`, input),

  setAccountActive: (code: string, isActive: boolean) =>
    api.patch<{ code: string; isActive: boolean }>(
      `/accounts/${encodeURIComponent(code)}/active`,
      { isActive },
    ),

  postingRules: (signal?: AbortSignal) =>
    api.get<{ rules: PostingRule[]; accounts: PostingAccount[] }>("/posting-rules", signal ? {signal} : {}),

  /**
   * تغییر نگاشت یک قاعده.
   *
   * `PUT` است چون هویت عملیات همان کلید (رویداد، مؤلفه، سمت) است و
   * بدنه حالت **مطلق** را می‌گوید. `reason` اختیاری نیست — دیتابیس
   * بی‌آن رد می‌کند.
   */
  setPostingRule: (
    key: { eventType: string; leg: string; side: string },
    accountCode: string,
    reason: string,
  ) =>
    api.put<{ eventType: string; leg: string; side: string; accountCode: string }>(
      `/posting-rules/${encodeURIComponent(key.eventType)}/${encodeURIComponent(key.leg)}/${encodeURIComponent(key.side)}`,
      { accountCode, reason },
    ),

  healthAlerts: (signal?: AbortSignal) => api.get<{ alerts: HealthAlert[] }>("/health/alerts", signal ? {signal} : {}),

  deadLetters: (signal?: AbortSignal, page = 1) => api.get<{ messages: DeadLetter[]; total?: number }>(page === 1 ? "/health/dead-letters" : "/health/dead-letters?page=" + page, signal ? {signal} : {}),

  /**
   * زنده‌کردن یک پیامِ مرده.
   *
   * `POST` است نه `PUT`: هر فراخوان یک تلاش تازه با ردّ حسابرسی خودش
   * است، پس `Idempotency-Key` هم نمی‌گیرد.
   */
  requeueDeadLetter: (id: string, reason: string) =>
    api.post<{ id: string; status: string; attempts: number }>(
      `/health/dead-letters/${encodeURIComponent(id)}/requeue`,
      { reason },
    ),

  settlementTerms: (signal?: AbortSignal) => api.get<{ terms: SettlementTerm[] }>("/settlement-terms", signal ? {signal} : {}),

  /** `includeRetired` بازنشسته‌ها را هم می‌آورد تا بشود برشان گرداند. */
  deviceDrivers: (includeRetired = false, signal?: AbortSignal) =>
    api.get<{ drivers: DeviceDriver[] }>(
      `/device-drivers${includeRetired ? "?includeRetired=1" : ""}`, signal ? {signal} : {},
    ),

  /**
   * افزودن یا ویرایش یک درایور و مستندات SDK آن.
   *
   * `PUT` است چون هویت عملیات خودِ `code` است و بدنه حالت **مطلق**
   * درایور را می‌گوید — ارسال دوباره همان بدنه همان نتیجه را می‌دهد.
   */
  saveDriver: (code: string, input: DriverInput) =>
    api.put<DeviceDriver>(`/device-drivers/${encodeURIComponent(code)}`, input),

  /** بازنشستگی یا بازگرداندن. حذف نیست — پایانه‌ها به آن ارجاع دارند. */
  setDriverActive: (code: string, isActive: boolean, reason?: string) =>
    api.patch<DeviceDriver>(
      `/device-drivers/${encodeURIComponent(code)}/active`,
      { isActive, reason },
    ),

  terminalDrivers: (signal?: AbortSignal) => api.get<{ terminals: TerminalDriver[] }>("/terminal-drivers", signal ? {signal} : {}),

  /** راز اینجا نمی‌رود — کلید و رمز از متغیر محیطی سرور می‌آیند. */
  setTerminalDriver: (
    accountId: string,
    input: { driverCode: string | null; config?: Record<string, unknown>; reason?: string },
  ) => api.patch<TerminalDriver>(`/terminal-drivers/${accountId}`, input),

  saveTerms: (
    id: string,
    input: { settlementDays: number; feePercent: string; reason?: string },
  ) => api.patch<Pick<SettlementTerm, "id" | "settlementDays" | "feePercent">>(`/settlement-terms/${encodeURIComponent(id)}`, input),

  permissionRules: () => api.get<{ rules: PermissionRule[] }>("/permission-rules"),

  // ── دستگاه و نشست ────────────────────────────────────────────────
  devices: (pending = false) =>
    api.get<{ devices: Device[] }>(`/devices${pending ? "?pending=true" : ""}`),

  approveDevice: (id: string, input: { label?: string; branchId?: string } = {}) =>
    api.post<{ ok: boolean }>(`/devices/${id}/approve`, input),

  revokeDevice: (id: string, reason?: string) =>
    api.post<{ sessionsRevoked: number }>(`/devices/${id}/revoke`, {
      ...(reason ? { reason } : {}),
    }),

  sessions: (userId?: string) =>
    api.get<{ sessions: LiveSession[] }>(
      `/sessions${userId ? `?userId=${encodeURIComponent(userId)}` : ""}`,
    ),

  revokeUserSessions: (userId: string, reason?: string) =>
    api.post<{ revoked: number }>(`/users/${userId}/revoke-sessions`, {
      ...(reason ? { reason } : {}),
    }),

  savePermissionRule: (
    role: string,
    operation: string,
    input: {
      allowed: boolean;
      maxAmount: string | null;
      maxPercent: number | null;
      needsApprovalFrom: string | null;
      reason?: string;
    },
  ) =>
    api.put<PermissionRule>(
      `/permission-rules/${encodeURIComponent(role)}/${encodeURIComponent(operation)}`,
      input,
    ),
};

/** برچسب فارسی سطح — ترتیبش همان ترتیب درخت است. */
export const LEVEL_LABEL: Record<AccountLevel, string> = {
  group: "گروه",
  kol: "کل",
  moin: "معین",
  tafsili: "تفصیلی",
};

export const NATURE_LABEL: Record<AccountNature, string> = {
  debit: "بدهکار",
  credit: "بستانکار",
};

export const TYPE_LABEL: Record<AccountType, string> = {
  asset: "دارایی",
  liability: "بدهی",
  equity: "سرمایه",
  revenue: "درآمد",
  expense: "هزینه",
  contra_revenue: "کاهنده درآمد",
};

/** سطحی که فرزندِ یک سطح می‌شود. `null` یعنی تفصیلی، که ته درخت است. */
export function childLevel(level: AccountLevel): AccountLevel | null {
  return level === "group"
    ? "kol"
    : level === "kol"
      ? "moin"
      : level === "moin"
        ? "tafsili"
        : null;
}

/**
 * مرتب‌سازی درختی: هر حساب زیر والدش، و خواهرها بر اساس کد.
 *
 * مرتب‌سازی ساده بر اساس کد **تقریباً** همین را می‌دهد، ولی نه همیشه:
 * اگر کسی حساب کل «۱۰» بسازد، الفبایی پیش از «۱۱۰۱» می‌آید ولی زیر
 * گروه دیگری است. این نسخه از خودِ `parentCode` می‌سازد، پس با هر
 * کدینگی درست می‌ماند.
 */
export function sortTree(accounts: Account[]): Account[] {
  const byParent = new Map<string | null, Account[]>();
  for (const a of accounts) {
    const key = a.parentCode;
    const list = byParent.get(key);
    if (list) list.push(a);
    else byParent.set(key, [a]);
  }
  for (const list of byParent.values()) {
    list.sort((x, y) => x.code.localeCompare(y.code, "en"));
  }

  const out: Account[] = [];
  const seen = new Set<string>();

  function walk(parent: string | null) {
    for (const a of byParent.get(parent) ?? []) {
      // حلقه در درخت نباید صفحه را برای همیشه معلق کند. دیتابیس
      // جلویش را می‌گیرد، ولی صفحه نباید به آن تکیه کند.
      if (seen.has(a.code)) continue;
      seen.add(a.code);
      out.push(a);
      walk(a.code);
    }
  }
  walk(null);

  // حسابی که والدش در پاسخ نیامده (نباید پیش بیاید) هم باید دیده شود،
  // وگرنه از صفحه ناپدید می‌شود بی‌آنکه کسی بفهمد.
  for (const a of accounts) {
    if (!seen.has(a.code)) out.push(a);
  }
  return out;
}
