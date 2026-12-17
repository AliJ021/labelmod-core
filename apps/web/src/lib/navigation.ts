/**
 * رجیستری واحد ناوبری — یک طبقه‌بندی، چند نمایش (docs/UI_PATTERNS.md، «ناوبری»).
 *
 * نوار کناری دسکتاپ، نوار پایین موبایل، برگهٔ «بیشتر» و جست‌وجوی بخش‌ها
 * از همین فهرست ساخته می‌شوند. مسیرهای legacy می‌توانند در ZONES بمانند، اما
 * با `showInNavigation: false` از گزینه‌های روزمره و جست‌وجو کنار می‌روند.
 * مقصد تازه یعنی یک سطر اینجا، نه سه ویرایش در سه کامپوننت.
 *
 * `anyOf` فقط برای **نمایش** است: مقصدی که کاربر هیچ‌کدام از
 * عملیاتش را ندارد پنهان می‌شود تا رد سرور تجربهٔ عادی نباشد. دروازهٔ
 * واقعی همچنان `identity.can()` در سرور است؛ اینجا هیچ تصمیم دسترسی
 * گرفته نمی‌شود که سرور دوباره نگیرد.
 *
 * ⚠️ نمایش **محافظه‌کار** است (یافتهٔ F-110-01): مقصد مجوزدار فقط با پاسخ
 *    صریح «allow» دیده می‌شود. «نامعلوم» — پیش از پاسخ یا پس از خطای شبکه —
 *    هرگز «مجاز» تعبیر نمی‌شود؛ وگرنه کل طبقه‌بندی مدیریتی پیش از پاسخ
 *    سرور به صندوق‌دار نشان داده می‌شد و با خطای شبکه همان‌جا می‌ماند.
 *
 * ⚠️ `anyOf: []` یعنی «برای هر کاربر واردشده»:
 *    - داشبورد: خلاصهٔ امروز برای صندوق‌دار هم باز است (`/reports/daily`).
 *    - تنظیمات: بخش‌های شخصی (نمایش، PIN، ورود دومرحله‌ای) برای همه است؛
 *      بخش‌های مدیریتی درون آن از `settings-registry.ts` جدا سنجیده می‌شوند.
 */
import type { IconName } from "../components/Icon.tsx";
import { SETTINGS_SECTIONS, SETTINGS_OPERATIONS, settingsAnyOf } from "./settings-registry.ts";
import { PERSONNEL_OPERATIONS, personnelAnyOf } from "./personnel-registry.ts";

export const NAV_GROUPS = [
  { key: "daily", label: "کار روزانه" },
  { key: "stock", label: "کالا و انبار" },
  { key: "money", label: "مالی و گزارش" },
  { key: "people", label: "اشخاص" },
  { key: "system", label: "سامانه" },
] as const;
export type NavGroup = (typeof NAV_GROUPS)[number]["key"];

/** Bookmarkable application state; financial drafts remain on the server. */
export const ZONES = [
  { key: "dashboard", label: "داشبورد", icon: "dashboard", navGroup: "daily", mobilePrimary: true, anyOf: [] },
  { key: "pos", label: "صندوق", icon: "register", navGroup: "daily", mobilePrimary: true, anyOf: ["sale.create", "instagram.pos.sell"] },
  { key: "invoices", label: "فاکتورها", icon: "receipt", navGroup: "daily", mobilePrimary: true, anyOf: ["sale.create", "return.same_day", "return.late"] },
  { key: "returns", label: "مرجوعی و تعویض", icon: "return", navGroup: "daily", mobilePrimary: false, anyOf: ["return.same_day", "return.late"] },
  { key: "site-orders", label: "سفارش‌های سایت", icon: "external", navGroup: "daily", mobilePrimary: false, anyOf: ["web.orders.view"] },
  // فقط برای بازکردن سابقه‌های قدیمی با نشانی مستقیم؛ فروش جدید از صندوق انجام می‌شود.
  // در ناوبری، جست‌وجوی سراسری و «بیشتر» نشان داده نمی‌شود.
  { key: "instagram-orders", label: "سفارش اینستاگرام", icon: "sparkle", navGroup: "daily", mobilePrimary: false,
    showInNavigation: false, anyOf: ["instagram.order.manage", "instagram.payment.verify"] },
  { key: "catalog", label: "کالا و قیمت", icon: "tag", navGroup: "stock", mobilePrimary: true, anyOf: ["catalog.manage"] },
  { key: "purchasing", label: "انبار و خرید", icon: "box", navGroup: "stock", mobilePrimary: false, anyOf: ["stock.receive"] },
  { key: "treasury", label: "خزانه و چک", icon: "vault", navGroup: "money", mobilePrimary: false, anyOf: ["treasury.manage"] },
  { key: "crm", label: "پیگیری مشتریان · CRM", icon: "people", navGroup: "people", mobilePrimary: false, anyOf: ["crm.followup"] },
  { key: "customers", label: "مشتریان", icon: "people", navGroup: "people", mobilePrimary: false, anyOf: ["customer.manage"] },
  { key: "personnel", label: "برداشت و پاداش", icon: "user", navGroup: "people", mobilePrimary: false, anyOf: [] },
  { key: "reports", label: "گزارش‌ها", icon: "chart", navGroup: "money", mobilePrimary: false, anyOf: ["report.view"] },
  { key: "settings", label: "تنظیمات", icon: "settings", navGroup: "system", mobilePrimary: false, anyOf: [] },
] as const satisfies readonly {
  key: string; label: string; icon: IconName; navGroup: NavGroup; mobilePrimary: boolean;
  showInNavigation?: boolean; anyOf: readonly string[];
}[];
export type Zone = (typeof ZONES)[number]["key"];
export type ZoneEntry = (typeof ZONES)[number];
export function isNavigationZone(zone: ZoneEntry): boolean {
  return !("showInNavigation" in zone && zone.showInNavigation === false);
}

/**
 * ترتیب نمایش ناوبری: گروه به گروه، و داخل گروه همان ترتیب ZONES.
 * سرعنوان گروه از `group` می‌آید و TabList خودش آن را می‌کشد.
 */
export type NavItem = ZoneEntry & { group: string };
export const NAV_ITEMS: readonly NavItem[] = NAV_GROUPS.flatMap(g =>
  ZONES.filter(z => z.navGroup === g.key && isNavigationZone(z)).map(z => ({ ...z, group: g.label })));

/** عملیات ناوبری و مسیرهای legacy نگه‌داشته‌شده، به‌علاوهٔ تنظیمات و برداشت/پاداش. */
export const NAV_OPERATIONS: readonly string[] = [...new Set([...ZONES.flatMap(z => z.anyOf), ...SETTINGS_OPERATIONS, ...PERSONNEL_OPERATIONS])];

export type Verdict = "allow" | "deny" | "unknown";

/**
 * وضعیت پاسخ‌های مجوز، نه فقط خودِ پاسخ‌ها:
 *   loading   هنوز همهٔ پرسش‌ها برنگشته‌اند.
 *   ready     همه برگشتند (allow یا deny).
 *   degraded  دست‌کم یکی نرسید؛ همان «نامعلوم» می‌ماند و پنهان است.
 */
export type AccessState = "loading" | "ready" | "degraded";
export interface NavAccess {
  state: AccessState;
  verdicts: ReadonlyMap<string, Verdict>;
  retry: () => void;
}

/**
 * دسترسی به یک مقصد از روی `anyOf`:
 *   allow    بی‌شرط (`[]`) یا دست‌کم یک عملیات صریحاً مجاز
 *   deny     همهٔ عملیات صریحاً رد
 *   unknown  هنوز پاسخ نیامده یا نرسیده — **نه** مجاز
 */
export function accessOf(anyOf: readonly string[], verdicts: ReadonlyMap<string, Verdict>): Verdict {
  if (anyOf.length === 0 || anyOf.some(op => verdicts.get(op) === "allow")) return "allow";
  return anyOf.every(op => verdicts.get(op) === "deny") ? "deny" : "unknown";
}

/**
 * کدام مقصدهای ناوبری دیده شوند؟ فقط «allow» — با یک استثنا: بخش ناوبری
 * که همین حالا باز است دیده می‌شود تا زبانهٔ انتخاب‌شده ناپدید نشود.
 * مسیرهای `showInNavigation: false` حتی اگر مستقیم باز شوند در ناوبری نمی‌آیند.
 * سرور همچنان دسترسی دادهٔ پشت صفحه را می‌سنجد.
 */
export function visibleZones(verdicts: ReadonlyMap<string, Verdict>, current: Zone): NavItem[] {
  return NAV_ITEMS.filter(z => z.key === current || accessOf(z.anyOf, verdicts) === "allow");
}

/**
 * جای‌نگهدارهای «در حال بررسی»: مقصدهای مجوزداری که هنوز پاسخ ندارند، فقط
 * در `loading`. برچسب و گروهشان نشان داده نمی‌شود (همان افشایی که
 * بسته شد)؛ فقط جایشان تا نوار با آمدن پاسخ جابه‌جا نشود.
 */
export function pendingZones(access: Pick<NavAccess, "state" | "verdicts">, current: Zone): NavItem[] {
  if (access.state !== "loading") return [];
  return NAV_ITEMS.filter(z => z.key !== current && accessOf(z.anyOf, access.verdicts) === "unknown");
}

export function normalizeSearch(value: string): string {
  return value.normalize("NFKC").replace(/[يى]/g, "ی").replace(/ك/g, "ک")
    .replace(/[۰-۹٠-٩]/g, c => String(c.charCodeAt(0) - (c >= "۰" ? 1776 : 1632)))
    .replace(/[‌‍\s]+/g, " ").trim();
}

export function routeUrl(zone: Zone, section?: string): string {
  const params = new URLSearchParams({ page: zone });
  if (section) params.set(`${zone}.tab`, section);
  return `/?${params}`;
}

export function zoneOps(zone: Zone): readonly string[] {
  return ZONES.find(z => z.key === zone)?.anyOf ?? [];
}
export interface Feature {allOf?:readonly string[];hint?:string;label: string; words: string; href: string; anyOf: readonly string[]}
const primaryFeatures: readonly Feature[] = [
  ...ZONES.filter(isNavigationZone).map(z => ({ label: z.label, words: z.label, href: routeUrl(z.key), anyOf: z.anyOf })),
  { label: "چاپ فاکتور و پیش‌نویس‌ها", words: "رسید چاپ پیش نویس رهاشده", href: routeUrl("invoices"), anyOf: zoneOps("invoices") },
  { label: "فروش هر کاربر", words: "صندوق دار فروشنده ثبت کننده نهایی کننده", href: routeUrl("reports", "staff"), anyOf: ["report.view"] },
  { label: "ساخت و تغییر PIN", words: "پین رمز قفل PIN", href: routeUrl("settings", "pin"), anyOf: settingsAnyOf("pin") },
  { label: "ورود دومرحله‌ای و پیامک", words: "امنیت پیامک OTP", href: routeUrl("settings", "twofactor"), anyOf: settingsAnyOf("twofactor") },
  { label: "برداشت‌های من", words: "برداشت مساعده دریافت شخصی ثبت برداشت", href: routeUrl("personnel", "withdrawals"), anyOf: personnelAnyOf("withdrawals") },
  { label: "پاداش‌های من", words: "پاداش درخواست پاداش تشویقی شخصی", href: routeUrl("personnel", "bonuses"), anyOf: personnelAnyOf("bonuses") },
  { label: "دفتر برداشت پرسنل", words: "برداشت پرسنل کارکنان مساعده اصلاح مدیر", href: routeUrl("personnel", "withdrawal-log"), anyOf: personnelAnyOf("withdrawal-log") },
  { label: "دفتر پاداش پرسنل", words: "پاداش پرسنل کارکنان تأیید اعطا تسویه مدیر", href: routeUrl("personnel", "bonus-log"), anyOf: personnelAnyOf("bonus-log") },
  { label: "چاپ لیبل بارکد کالا", words: "بارکد لیبل چاپ برچسب", href: "/?page=catalog&catalog.labels=1", anyOf: ["catalog.manage"] },
  { label: "موجودی و گردش کالا", words: "انبار موجودی گردش", href: routeUrl("reports", "stock"), anyOf: ["report.view"] },
  { label: "کدینگ حساب", words: "دفتر حساب کدینگ", href: routeUrl("settings", "accounts"), anyOf: settingsAnyOf("accounts") },
  { label: "دستگاه‌ها و PIN صندوق", words: "تایید دستگاه صندوق", href: routeUrl("settings", "devices"), anyOf: settingsAnyOf("devices") },
  { label: "رسید خرید", words: "خرید تامین کننده رسید", href: routeUrl("purchasing", "receipts"), anyOf: ["stock.receive"] },
  { label: "انبارگردانی", words: "شمارش کسری موجودی", href: routeUrl("purchasing", "count"), anyOf: ["stock.count"] },
  { label: "تنظیم اسنپ‌پی", words: "اسنپ پی پرداخت تسویه", href: routeUrl("settings", "snappay"), anyOf: settingsAnyOf("snappay") },
  { label: "تنظیم دیجی‌پی", words: "دیجی پی پرداخت تسویه", href: routeUrl("settings", "digipay"), anyOf: settingsAnyOf("digipay") },
  { label: "پشتیبان‌گیری و بازیابی", words: "بکاپ backup دانلود ریستور restore", href: routeUrl("settings", "backups"), anyOf: settingsAnyOf("backups") },
];

type Destination = Omit<Feature,"anyOf"|"href"> & {zone:Zone;tab:string;anyOf?:readonly string[]};
const destinations: Destination[]=[
  {"zone": "catalog", "tab": "", "label": "توقف فروش سایز", "words": "غیرفعال کردن سایز قطع فروش فعال کردن تنوع", "hint": "کالا را باز کنید و در تنوع‌ها کنار سایز، توقف فروش را بزنید."},
  {"zone": "catalog", "tab": "", "label": "ساخت تنوع کالا", "words": "رنگ سایز ویژگی ترکیب اندازه بارکد تنوع جدید", "hint": "کالا را باز کنید و رنگ و سایزهای مدل را انتخاب کنید."},
  {"zone": "catalog", "tab": "", "label": "سابقهٔ موجودی کالا", "words": "لاگ ریز گردش ورود خروج انبار", "hint": "بعد از باز کردن کالا، گردش تنوع را بررسی کنید."},
  {"zone": "invoices", "tab": "", "label": "تسویه نسیه", "words": "دریافت مانده بدهی مشتری واریزی تسویه فاکتور", "hint": "فاکتور مانده‌دار را پیدا کنید و تسویه فاکتور را بزنید.", "anyOf": ["treasury.manage", "report.view"], "allOf": ["treasury.manage", "report.view"]},
  {"zone": "pos", "tab": "", "label": "اعتبار مشتری در صندوق", "words": "خرج اعتبار امتیاز باشگاه", "hint": "مشتری را انتخاب کنید و مبلغ قابل استفاده را بررسی کنید."},
  {"zone": "pos", "tab": "", "label": "شیفت صندوق", "words": "باز کردن بستن شیفت کشو", "hint": "در صندوق وضعیت شیفت شعبه را بررسی کنید."},
  {"zone": "pos", "tab": "", "label": "فروش اینستاگرام", "words": "اینستا آنلاین سفارش دایرکت", "hint": "نوع فروش را روی اینستاگرام بگذارید.", "anyOf": ["instagram.pos.sell"]},
  {"zone": "purchasing", "tab": "orders", "label": "سفارش خرید", "words": "ثبت سفارش تامین کننده محموله دریافت همه اقلام", "hint": "سفارش را باز کنید یا سفارش تازه بسازید."},
  {"zone": "purchasing", "tab": "returns", "label": "برگشت از خرید", "words": "پس دادن به تامین کننده مرجوعی خرید", "hint": "با نام کالا، رسید خرید تأمین‌کننده را پیدا کنید."},
  {"zone": "purchasing", "tab": "transfer", "label": "انتقال بین انبارها", "words": "جابجایی موجودی انتقال کالا", "hint": "مبدأ و مقصد انتقال را بررسی کنید.", "anyOf": ["stock.transfer"]},
  {"zone": "returns", "tab": "exchanges", "label": "تعویض در انتظار", "words": "تعویض باز معلق چند مرحله ای تحویل موقت", "hint": "شعبه و پروندهٔ تعویض باز را انتخاب کنید."},
  {"zone": "returns", "tab": "web", "label": "درخواست‌های تأیید", "words": "درخواست مرجوعی سایت بازپرداخت", "hint": "درخواست مشتری و فاکتور سایت را بررسی کنید."},
  {"zone": "crm", "tab": "", "label": "تماس‌های امروز", "words": "فهرست پیگیری پشتیبانی مشتری crm", "hint": "روی نام مشتری بزنید و فاکتور مورد نظر را باز کنید."},
  {"zone": "treasury", "tab": "deposits", "label": "تطبیق واریزی بانک", "words": "مغایرت بانک کارت به کارت کارتخوان تسویه اختلاف", "hint": "واریزی را با گردش حساب مقایسه کنید."},
  {"zone": "treasury", "tab": "cash", "label": "حرکت پول", "words": "پرداخت دریافت هزینه انتقال وجه", "hint": "نوع عملیات و حساب را انتخاب کنید."},
  {"zone": "treasury", "tab": "cheques", "label": "چک‌ها", "words": "صدور چک وصول برگشتی", "hint": "چک دریافتی یا پرداختی را پیدا کنید.", "anyOf": ["cheque.manage"]},
  {"zone": "treasury", "tab": "due", "label": "سررسیدها", "words": "موعد چک پرداخت", "hint": "بازهٔ سررسید را بررسی کنید.", "anyOf": ["cheque.manage"]},
  {"zone": "reports", "tab": "manager", "label": "پنل مدیریتی", "words": "عملکرد مدیر مقایسه", "hint": "بازهٔ گزارش مدیریت را انتخاب کنید."},
  {"zone": "reports", "tab": "sales", "label": "گزارش فروش", "words": "آمار فروش کانال مرجوعی اختلاف تعویض", "hint": "بازه و شعبهٔ فروش را انتخاب کنید."},
  {"zone": "reports", "tab": "snappay", "label": "گزارش اسنپ‌پی", "words": "اقساط کارمزد", "hint": "بازهٔ خریدهای اقساطی را بررسی کنید."},
  {"zone": "reports", "tab": "profit", "label": "سود کالا", "words": "حاشیه سود بهای تمام شده", "hint": "سود هر کالا را در بازهٔ انتخابی ببینید.", "anyOf": ["report.view", "cost.view"], "allOf": ["report.view", "cost.view"]},
  {"zone": "reports", "tab": "lowstock", "label": "کمبود موجودی", "words": "کسری حداقل سفارش مجدد", "hint": "انبار مورد نظر را انتخاب کنید."},
  {"zone": "reports", "tab": "ledger", "label": "دفتر حساب", "words": "گردش حساب روزنامه سند بدهکار بستانکار", "hint": "حساب و دوره را مشخص کنید."},
  {"zone": "reports", "tab": "statements", "label": "صورت‌های مالی", "words": "سود و زیان ترازنامه", "hint": "دورهٔ مالی را بررسی کنید.", "anyOf": ["report.view", "cost.view"], "allOf": ["report.view", "cost.view"]},
  {"zone": "reports", "tab": "trial", "label": "تراز آزمایشی", "words": "مانده سرفصل", "hint": "دورهٔ تراز را انتخاب کنید."},
  {"zone": "reports", "tab": "parties", "label": "دریافتنی و پرداختنی", "words": "طلب بدهی مشتری تامین کننده", "hint": "ماندهٔ طرف حساب را بررسی کنید."},
  {"zone": "reports", "tab": "cash", "label": "مغایرت نقد", "words": "اختلاف کشو کسری اضافی شیفت", "hint": "مغایرت شیفت‌ها را بررسی کنید."},
];
const settingsWords:Record<string,string>={appearance:"تم رنگ روشن تاریک تراکم حرکت افکت",keys:"تنظیمات عمومی سیاست فروش",sms:"پیام کوتاه ملی پیامک اعلان",health:"وضعیت اتصال سلامت سرویس",woocommerce:"همگام سازی سایت وردپرس ووکامرس",mapping:"اتصال نگاشت حساب",terminals:"کارتخوان پایانه",opening:"مانده اول دوره افتتاحیه",staff:"کاربران ساخت کاربر پرسنل",permissions:"نقش دسترسی مجوز صندوق دار"};
/**
 * زبانه‌های داشبورد (طرح ۱۰) — مقصد ناوبری‌اند، پس همین‌جا. «نمای کلی» همیشه هست؛
 * بقیه فقط با allow صریح همان مجوزی که بخش خودش می‌خواست. انتخاب **شاخص** درون
 * «نمای کلی» (فروش، دریافتی، سود) محلی می‌ماند و در نشانی نیست.
 */
export const DASHBOARD_TABS = [
  { key: "overview", label: "نمای کلی", icon: "dashboard", anyOf: [] },
  { key: "sales", label: "فروش و پرداخت", icon: "chart", anyOf: ["report.view"] },
  { key: "ops", label: "عملیات روزانه", icon: "clock", anyOf: ["report.view"] },
  { key: "sync", label: "همگام‌سازی سایت", icon: "link", anyOf: ["settings.view"] },
] as const;
export type DashboardTab = (typeof DASHBOARD_TABS)[number]["key"];
export function dashboardTabs(verdicts: NavAccess["verdicts"]): (typeof DASHBOARD_TABS)[number][] {
  return DASHBOARD_TABS.filter(t => t.anyOf.length === 0 || accessOf(t.anyOf, verdicts) === "allow");
}

const dashboardWords = {
  overview: "نمای امروز تفکیک کانال ها فروش منفی مرجوعی اختلاف تعویض",
  sales: "فروش روزانه پرداخت ها دریافت های امروز",
  ops: "عملیات روز وضعیت روزانه صندوق",
  sync: "سلامت همگام سازی سایت ووکامرس",
};
export const FEATURES:readonly Feature[]=[
  ...DASHBOARD_TABS.map(t=>({label: t.label, words: dashboardWords[t.key], href: routeUrl("dashboard", t.key),
    hint: "داشبورد · " + t.label, anyOf: t.anyOf})),
  ...primaryFeatures,
  ...SETTINGS_SECTIONS.filter(s=>!primaryFeatures.some(f=>f.href===routeUrl("settings",s.key)))
    .map(s=>({label:s.key==="keys"?"تنظیمات عمومی":s.label,href:routeUrl("settings",s.key),words:settingsWords[s.key]??s.label,hint:"تنظیمات · "+s.group+" · "+s.label,anyOf:s.anyOf})),
  ...destinations.map(({zone,tab,anyOf,...rest})=>({...rest,href:routeUrl(zone,tab),anyOf:anyOf??zoneOps(zone)})),
  {label:"بایگانی کالا",words:"کالای غیرفعال آرشیو",href:"/?page=catalog&catalog.archived=1",anyOf:zoneOps("catalog"),hint:"فهرست کالاهای بایگانی‌شده را باز کنید."},
];
function folded(value:string){
  return normalizeSearch(value).toLowerCase().replace(/[أإآ]/g,"ا").replace(/[\u064b-\u065fـ]/g,"").replace(/[^a-z0-9\u0621-\u06ff]+/g,"");
}
function featureMatches(query:string) {
  const needle=folded(query);
  if(!needle)return [];
  const terms=normalizeSearch(query).split(" ").map(folded).filter(Boolean);
  return FEATURES.flatMap(f=>{
    const label=folded(f.label),keywords=folded(f.words);
    const score=label===needle?5:label.startsWith(needle)?4:label.includes(needle)?3:keywords.includes(needle)?2:
      terms.length>1&&terms.every(word=>label.includes(word)||keywords.includes(word))?1:0;
    return score?[{...f,score}]:[];
  }).sort((a,b)=>b.score-a.score);
}

// Resolve only permissions for actual keyword matches. Never reuse grants across searches.
export function featureOperations(query: string) {
  return [...new Set(featureMatches(query).flatMap(f => [...f.anyOf, ...(f.allOf ?? [])]))];
}

export function findFeatures(query: string, allowed: ReadonlySet<string>) {
  return featureMatches(query).filter(f =>
    (!f.anyOf.length || f.anyOf.some(p => allowed.has(p))) && (!f.allOf || f.allOf.every(p => allowed.has(p))));
}

/**
 * کارهای پرتکرار داشبورد — از همین رجیستری، نه فهرست جدا (دستهٔ ۱ گسترش).
 *
 * `anyOf` هر کار از **مقصدش** می‌آید (`zoneOps` یا همان سطر `FEATURES`)، پس
 * هیچ عملیات تازه‌ای پرسیده نمی‌شود و معماری مجوز دومی ساخته نمی‌شود. همان
 * قاعدهٔ محافظه‌کار ناوبری: فقط allow صریح دیده می‌شود؛ پیش از پاسخ فقط
 * جای‌نگهدار بی‌برچسب؛ پس از خطا پنهان با پیام آرام. سرور همچنان دروازه است.
 */
export interface QuickAction { key: string; href: string; name: string; icon: IconName; anyOf: readonly string[] }
export const QUICK_ACTIONS: readonly QuickAction[] = [
  { key: "new-sale", href: routeUrl("pos"), name: "فروش جدید", icon: "register", anyOf: zoneOps("pos") },
  { key: "customer-receipt", href: "/?page=treasury&treasury.purpose=customer_receipt", name: "دریافت از مشتری", icon: "card", anyOf: zoneOps("treasury") },
  { key: "cash-move", href: "/?page=treasury&treasury.purpose=expense", name: "حرکت نقد صندوق", icon: "vault", anyOf: zoneOps("treasury") },
  { key: "receipt", href: routeUrl("purchasing", "receipts"), name: "رسید خرید", icon: "box", anyOf: FEATURES.find(f => f.href === routeUrl("purchasing", "receipts"))?.anyOf ?? zoneOps("purchasing") },
  { key: "return", href: routeUrl("returns"), name: "مرجوعی", icon: "return", anyOf: zoneOps("returns") },
  { key: "day-report", href: routeUrl("reports"), name: "گزارش روز", icon: "chart", anyOf: zoneOps("reports") },
];

/**
 * سرصفحهٔ ناحیه‌هایی که صفحه‌شان h1 ندارد (طرح ۱۰): ابروی گروه ناوبری، عنوان همان
 * نام ناحیه، و یک جملهٔ زمینه. ناحیه‌هایی که خودشان `PageHeader` دارند (داشبورد،
 * فاکتورها، گزارش‌ها، سفارش‌های سایت، پرسنل، تنظیمات) اینجا نیستند تا دو h1 نسازند.
 */
const ZONE_CONTEXT: Partial<Record<string, string>> = {
  returns: "مرجوعی و تعویض با بهای همان فروش؛ بازپرداخت از کشوی شعبه.",
  catalog: "کالا، تنوع، قیمت و چاپ لیبل بارکد.",
  purchasing: "رسید خرید، برگشت از خرید، انتقال بین انبار و انبارگردانی.",
  treasury: "حرکت نقد، چک‌ها و سررسیدها؛ مانده‌ها از سند ثبت‌شده.",
  crm: "تماس پس از خرید، پیگیری مشکلات و بازخورد فروشندگان.",
  customers: "مشتریان، مانده و اعتبار، و رضایت پیامک.",
  personnel: "دفتر عملیاتی پرسنل؛ ثبت است، نه پرداخت.",
  settings: "تنظیمات شخصی، دسترسی‌ها، اتصال‌ها و دفتر حساب.",
};
export function zoneHeader(key: string): { eyebrow: string; title: string; context: string } | null {
  const context = ZONE_CONTEXT[key];
  const zone = NAV_ITEMS.find(z => z.key === key);
  return context && zone ? { eyebrow: zone.group, title: zone.label, context } : null;
}

export interface QuickActionView {
  /** فقط کارهای صریحاً مجاز. */
  visible: QuickAction[];
  /** تعداد جای‌نگهدار بی‌برچسب — فقط در `loading`. */
  pending: number;
  /** پاسخ بعضی رسید نه؛ آن کارها پنهان‌اند و پیام «بررسی دوباره» لازم است. */
  degraded: boolean;
}
export function quickActionView(access: Pick<NavAccess, "state" | "verdicts">): QuickActionView {
  const verdict = (a: QuickAction) => accessOf(a.anyOf, access.verdicts);
  const unknown = QUICK_ACTIONS.filter(a => verdict(a) === "unknown").length;
  return {
    visible: QUICK_ACTIONS.filter(a => verdict(a) === "allow"),
    pending: access.state === "loading" ? unknown : 0,
    degraded: access.state === "degraded" && unknown > 0,
  };
}
