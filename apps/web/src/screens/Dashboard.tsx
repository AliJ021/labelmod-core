import { DashboardRibbon } from "../components/shell/Fabric.tsx";
/**
 * داشبورد — مرکز کنترل امروز، نه ویترین کارت (docs/UI_PATTERNS.md، «داشبورد»).
 *
 * ترتیب خواندن (بازطراحی مصوب مالک، ۲۰۲۶/۱۰/۱۸):
 *   ۱. سه شاخص **امروز**: فروش · وجه دریافتی · سود (design.md) — زبانه‌هایی که
 *      یک پنل مشترک را عوض می‌کنند.
 *   ۲. روند **فقط** شاخص انتخاب‌شده، ساعتی/روزانه/ماهانه؛ «مقایسهٔ هر سه» صریح است.
 *      ساعتی از `/reports/daily/hourly` (مهاجرت ۰۸۳، جمع ساعت‌ها همان سه کارت)؛ روزانه
 *      و ماهانه از `/reports/daily/trend` (مهاجرت ۰۹۳، جمع در SQL، ماه جلالی).
 *   ۲٫۵. مرور دوره (`DashboardPeriod`): بازه و دورهٔ مبنا، صندوق/سایت، مرجوعی جدا از
 *      بازپرداخت، ترکیب پرداخت — فقط با `report.view`.
 *   ۲٫۶. همگام‌سازی سایت (`DashboardSync`): Core → سایت و سایت → Core جدا، شمار دقیق هر حالت و
 *      «نامعلوم» بی صفر — فقط با `settings.view`، فقط‌خواندنی، بی ارسال دوباره.
 *   ۲٫۷. کارهای عملیاتی (`DashboardOperations`): شیفت‌های باز (و ماندهٔ دیروز)، سررسید چک و ماندهٔ خالص
 *      مشتریان همین شعبه — هر بخش با مجوز خودش (`report.view` / `cheque.manage`)، فقط‌خواندنی.
 *   ۳. پیگیری ثبت حسابداری فروش — بازشوندهٔ بسته با شمار و وضعیت واقعی در خلاصه.
 *      این ثبت دورهٔ فروش و شیفت در دفتر است، نه وضعیت کلی سایت یا سامانه.
 *   ۴. کارهای پرتکرار.
 *
 * هیچ عدد ساختگی روی این صفحه نمی‌نشیند. بخشی که داده یا مجوزش
 * نیست، می‌گوید چرا — نه صفر، نه نمونه.
 *
 * **تازگی** (lib/dashboard-freshness.ts): زیر عنوان می‌گوید داده‌ها از کی‌اند، و «به‌روزرسانی»
 * دستی دارد. خودکار هر دقیقه **فقط وقتی صفحه دیده می‌شود و شبکه هست**، با Backoff پس از شکست.
 * هم‌زمان فقط یک به‌روزرسانی در راه است؛ پاسخ‌ها با هم و یک‌جا نشانده می‌شوند و هیچ پاسخ
 * کهنه‌ای (خواندن روند پیش از به‌روزرسانی) نتیجهٔ تازه‌تر را بازنویسی نمی‌کند. شکست داده‌های
 * قبلی را نگه می‌دارد و صریح می‌گوید از کی‌اند — نه صفحهٔ خطا، نه سبز.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { navigate } from "../lib/use-url-state.ts";
import { useDashboardTab } from "./dashboard-tab.ts";
import { TabList, TabPanels, useTabsId } from "../components/Tabs.tsx";
import { Solid } from "../components/Glass.tsx";
import { Icon } from "../components/Icon.tsx";
import { accessOf, quickActionView, routeUrl, zoneOps, type DashboardTab, type NavAccess } from "../lib/navigation.ts";
import { OverviewCards, RecentSales } from "./DashboardOverviewExtras.tsx";
import { ApiError } from "../lib/api.ts";
import { parseRial } from "../lib/money.ts";
import { salesActivityLabel, channelLabel, formatCount, formatJalali } from "../lib/format.ts";
import {
  pos,
  type Branch,
  type DailyHourly,
  type DailyReport,
  type DailyTrend,
  type PostingDay,
  type UnpostedRow,
} from "../lib/pos.ts";
import {
  bucketPoints, DAYS, GRAINS, hourPoints, MONTHS, trendBounds, trendCopy, trendView,
  cumulativePoints, type Grain, type Metric, type TrendPoint,
} from "../lib/dashboard-trend.ts";
import { attentionItems, type AttentionItem } from "../lib/dashboard-attention.ts";
import { session } from "../lib/session.ts";
import { Money } from "../components/ui/Money.tsx";
import { Kpi, KpiTabs, type KpiTab } from "../components/ui/Kpi.tsx";
import { sparkPath } from "../lib/sparkline.ts";
import { DashboardChannels } from "./DashboardChannels.tsx";
import { PageHeader, SectionHeader } from "../components/ui/PageHeader.tsx";
import { StatusBadge, StatusIcon } from "../components/ui/Status.tsx";
import { Skeleton } from "../components/ui/Skeleton.tsx";
import { SafeAction } from "../components/ui/SafeAction.tsx";
import { LineChart, tickEvery } from "../components/ui/LineChart.tsx";
import { Segmented } from "../components/ui/Controls.tsx";
import { Ltr } from "../components/ui/Bidi.tsx";
import { ResultState } from "../components/ResultState.tsx";
import { DashboardPeriod, type PeriodReload } from "./DashboardPeriod.tsx";
import { DashboardSync } from "./DashboardSync.tsx";
import { DashboardOperations } from "./DashboardOperations.tsx";
import { Button } from "../components/ui/Controls.tsx";
import { useOnline } from "../lib/use-online.ts";
import { usePageVisible } from "../lib/use-page-visible.ts";
import { ageText, dueIn, formatClock, freshness, type Freshness } from "../lib/dashboard-freshness.ts";

/**
 * روند ساعتی خلاصه روز. `denied`: سرور این جزئیات را نداد (همان دروازهٔ
 * خلاصه روز است، پس در عمل با خودِ کارت‌ها می‌آید) — آن‌وقت کارت‌ها زبانه
 * نمی‌شوند، چون پنلی برای نشان‌دادن نیست.
 */
type Hourly = { state: "loading" } | { state: "ready"; data: DailyHourly } | { state: "error" } | { state: "denied" };

/**
 * روند روزانه/ماهانه — فقط با انتخاب، یک بار برای هر دانه‌بندی. `denied`: این نقش
 * `report.view` ندارد (صریح از دسترسی ناوبری، یا ۴۰۳ سرور) — نه صفر، نه خطا.
 */
type Trend = { state: "loading" } | { state: "ready"; data: DailyTrend } | { state: "error"; reference: string | null } | { state: "denied" };

/**
 * درآمد ثبت‌نشده. سه «چیزی نیست» از هم جدا می‌مانند: `ready` با آرایهٔ خالی
 * (سنجیدیم و مرتب است)، `denied` (این نقش `cost.view` ندارد — «مرتب» گفتن به او
 * اطمینان بی‌پشتوانه است) و `error` (نتوانستیم بسنجیم؛ ممکن است موردی منتظر باشد).
 */
type Unposted = { state: "loading" } | { state: "ready"; rows: UnpostedRow[] } | { state: "denied" } | { state: "error"; reference: string | null };

type Today = { report: DailyReport; unposted: Unposted; mayClose: boolean; hourly: Hourly };

/**
 * خواندن «امروز» — یک مسیر برای بار اول و هر به‌روزرسانی، **به ترتیب** (هر درخواست پس از قبلی، تا
 * لغو با pagehide درخواست بعدی را پس از رفتن سند نفرستد). شکست کارت‌ها پرتاب می‌شود؛ شکست هر بخش
 * دیگر همان حالت خطا یا بی‌دسترسیِ همان بخش است. `step` هر تکه را همان لحظه می‌دهد. `null` = لغو.
 */
async function readToday(branchId: string, signal: AbortSignal, step?: (part: Partial<Today>) => void): Promise<Today | null> {
  const report = await pos.dailyReport(branchId, undefined, { signal });
  if (signal.aborted) return null;
  step?.({ report });

  // درآمد ثبت‌نشده پشت `cost.view` است. ۴۰۳ «این بخش برای این نقش
  // نیست» است، نه خطا؛ ولی خطای واقعی هم «مرتب» یا «بی‌دسترسی» جلوه نمی‌کند.
  let unposted: Unposted;
  try {
    const { rows } = await pos.unpostedRevenue({ signal });
    unposted = { state: "ready", rows };
  } catch (err) {
    unposted = unpostedFailure(err);
  }
  if (signal.aborted) return null;
  step?.({ unposted });

  // جدا از بالا: اگر پرسش مجوز شکست بخورد، فهرست باید همچنان
  // دیده شود — فقط بدون دکمه.
  let mayClose: boolean;
  try {
    mayClose = (await session.can("period.close", { signal })).verdict === "allow";
  } catch {
    mayClose = false;
  }
  if (signal.aborted) return null;
  step?.({ mayClose });

  // روند ساعتی همان روز کاریِ کارت‌ها (تاریخ از پاسخ سرور، نه ساعت
  // مرورگر) و همان دروازه. یک درخواست برای هر سه شاخص؛ ۴۰۳ حالت
  // «بی‌جزئیات» است نه خطا، و خطای واقعی فقط همین بخش را می‌گیرد.
  let hourly: Hourly;
  try {
    hourly = { state: "ready", data: await pos.dailyHourly(branchId, report.businessDate, { signal }) };
  } catch (err) {
    hourly = err instanceof ApiError && err.status === 403 ? { state: "denied" } : { state: "error" };
  }
  if (signal.aborted) return null;
  step?.({ hourly });
  return { report, unposted, mayClose, hourly };
}

type DashTab = DashboardTab;

export function Dashboard({ access }: { access: NavAccess }) {
  const dashTabsId = useTabsId();
  const { tabs: dashTabs, tab: dashTab, setTab: setDashTab } = useDashboardTab(access);
  const [branch, setBranch] = useState<Branch | null>(null);
  /** همهٔ شعبه‌های در دامنه و اینکه دامنه سراسری است — برای انتخاب‌گر «مرور دوره». */
  const [scope, setScope] = useState<{ branches: Branch[]; allBranches: boolean }>({ branches: [], allBranches: false });
  const [report, setReport] = useState<DailyReport | null>(null);
  const [error, setError] = useState<{ message: string; reference: string | null } | null>(null);
  const revealPosting = useCallback((element: HTMLDetailsElement | null) => {
    if (!element || window.location.hash !== "#sales-posting") return;
    element.open = true;
    requestAnimationFrame(() => {
      if (!element.isConnected) return;
      element.querySelector("summary")?.focus({ preventScroll: true });
      element.scrollIntoView({ block: "center" });
    });
  }, []);
  const [unposted, setUnposted] = useState<Unposted>({ state: "loading" });
  /**
   * آیا این کاربر اجازه بستن دوره را دارد؟
   *
   * ⚠️ این یک **راحتی** است، نه دروازه. سرور در لحظه اجرا دوباره
   *    مجوز می‌گیرد.
   */
  const [mayClose, setMayClose] = useState(false);
  const [closed, setClosed] = useState<string | null>(null);
  const [hourly, setHourly] = useState<Hourly>({ state: "loading" });
  /**
   * زبانهٔ انتخاب‌شده **محلی** است، نه در نشانی: داشبورد هیچ وضعیت نشانی‌ای
   * ندارد و انتخاب شاخص یک نمای گذرای همان صفحه است، نه مقصدی برای پیوند.
   * هر سه روند با یک درخواست آمده‌اند؛ تغییر زبانه هیچ درخواستی نمی‌سازد.
   */
  const [metric, setMetric] = useState<Metric>("sales");
  /** دانه‌بندی روند هم محلی است؛ روزانه و ماهانه فقط با انتخاب و یک بار بار می‌شوند. */
  // پیش‌فرض «تا این لحظه» (تصمیم مالک، طرح ۱۰)؛ «هر ساعت» گزینهٔ دوم برای شیفت و شلوغی است.
  const [grain, setGrain] = useState<Grain>("cumulative");
  /** «مقایسهٔ هر سه شاخص» — صریح و محلی؛ پیش‌فرض فقط شاخص انتخاب‌شده. */
  const [compare, setCompare] = useState(false);
  /** خط «دیروز تا همین لحظه» در نمای تجمعی — پیش‌فرض روشن (تصمیم مالک)؛ فقط اگر سرور مقایسه داده باشد. */
  const [yesterday, setYesterday] = useState(true);
  const [trends, setTrends] = useState<Partial<Record<"day" | "month", Trend>>>({});
  /**
   * دانه‌بندی‌هایی که درخواستشان رفته یا رسیده — در ref، نه state: دو کلیک پیش از
   * رندر بعدی دو درخواست نمی‌سازد. Unmount همهٔ درخواست‌های در راه را لغو می‌کند.
   */
  const trendRequested = useRef(new Set<"day" | "month">());
  const trendAbort = useRef<AbortController | null>(null);
  /** نسل هر دانه‌بندی: به‌روزرسانی بالا می‌بردش و پاسخِ خواندنِ پیش از آن نادیده می‌ماند. */
  const trendGen = useRef({ day: 0, month: 0 });

  // ── تازگی ─────────────────────────────────────────────────────────
  const online = useOnline();
  const visible = usePageVisible();
  const [lastOk, setLastOk] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<{ reference: string | null } | null>(null);
  /** هر تلاش (موفق یا ناموفق) زمان‌بندی بعدی را از نو می‌سازد. */
  const [attempts, setAttempts] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const lastAttempt = useRef<number | null>(null);
  const failures = useRef(0);
  /**
   * تنها زنجیرهٔ «امروز» در راه — **بار اول هم**. تا پایان آن، نه دکمه و نه زمان‌سنج زنجیرهٔ دوم را
   * شروع نمی‌کنند (`refreshing` در هر دو روشن است).
   */
  const inflight = useRef<AbortController | null>(null);
  /**
   * نسل زنجیرهٔ «امروز». هر زنجیره (بار اول یا به‌روزرسانی) نسل تازه می‌گیرد و فقط وقتی هنوز تازه‌ترین
   * است چیزی می‌نشاند یا `refreshing`/`inflight` را آزاد می‌کند؛ پاک‌سازی (Unmount، StrictMode در
   * توسعه) نسل را جلو می‌برد، پس پاسخِ دیررسِ زنجیرهٔ رهاشده هرگز نتیجهٔ تازه‌تر را بازنویسی نمی‌کند.
   */
  const todayGen = useRef(0);
  /**
   * بازخوانی بخش‌های زیر «امروز» (هر کدام فقط اگر برای این نقش رندر شده): «مرور دوره» و بعد «همگام‌سازی
   * سایت» — آخرین گام‌های ترتیبی هر به‌روزرسانی، به همین ترتیب.
   */
  const sectionReloads = useRef<{ period: PeriodReload | null; sync: PeriodReload | null; ops: PeriodReload | null; channels: PeriodReload | null }>({ period: null, sync: null, ops: null, channels: null });
  const registerPeriod = useCallback((reload: PeriodReload | null) => { sectionReloads.current.period = reload; }, []);
  const registerSync = useCallback((reload: PeriodReload | null) => { sectionReloads.current.sync = reload; }, []);
  const registerOps = useCallback((reload: PeriodReload | null) => { sectionReloads.current.ops = reload; }, []);
  const registerChannels = useCallback((reload: PeriodReload | null) => { sectionReloads.current.channels = reload; }, []);
  // آخرین مقدارها برای زمان‌سنج و کال‌بک‌هایی که پیش از رندر بعدی اجرا می‌شوند.
  const latest = useRef({ branch, report, grain, access });
  latest.current = { branch, report, grain, access };
  /** نشاندن هر تکه از خواندن «امروز» (بار اول تکه‌تکه، به‌روزرسانی یک‌جا). */
  const applyToday = useCallback((part: Partial<Today>) => {
    if (part.report) setReport(part.report);
    if (part.unposted) setUnposted(part.unposted);
    if (part.mayClose !== undefined) setMayClose(part.mayClose);
    if (part.hourly) setHourly(part.hourly);
  }, []);
  // کنترلر **داخل** افکت ساخته می‌شود: StrictMode افکت را اجرا، پاک و دوباره اجرا
  // می‌کند و ref می‌ماند؛ کنترلرِ ساخته‌شده در `useRef` پس از پاک‌سازی اول لغوشده
  // می‌ماند و هر روند را برای همیشه «در حال بارگذاری» نگه می‌داشت.
  useEffect(() => {
    const c = new AbortController();
    trendAbort.current = c;
    const requested = trendRequested.current;
    return () => { c.abort(); requested.clear(); };
  }, []);
  const tabsId = useId();

  /**
   * ⚠️ زنجیرهٔ بارگذاری با Unmount لغو می‌شود. قفل و خروج داشبورد را
   *    Unmount می‌کنند؛ بی این لغو، زنجیره درخواست بعدی را **پس از قفل**
   *    می‌فرستاد و Reload بعدی آن را وسط راه قطع می‌کرد — همان خطای
   *    WebKit در آزمون قفل/خروج.
   * ⚠️ **Layout، نه useEffect.** پاک‌سازی useEffect پس از commit و در یک Task
   *    جدا اجرا می‌شود؛ صفحهٔ قفل دیده می‌شد، پاسخی که در این فاصله می‌رسید
   *    زنجیره را لغونشده می‌یافت و «auth/can» را پس از قفل می‌فرستاد (CI روی
   *    WebKit پربار). پاک‌سازی Layout در خودِ commit حذف اجرا می‌شود.
   */
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // A document reload does not unmount React. Stop this request chain before
    // a late response starts the next fetch in the departing document (WebKit).
    // A persisted page keeps its requests so a bfcache restore can finish loading.
    const leaving = (event: PageTransitionEvent) => { if (!event.persisted) { controller.abort(); inflight.current?.abort(); } };
    window.addEventListener("pagehide", leaving);
    let gen = 0;
    void (async () => {
      try {
        const { branches, allBranches } = await pos.branches({ signal });
        if (signal.aborted) return;
        setScope({ branches, allBranches });
        const first = branches[0];
        if (!first) {
          setError({ message: "به هیچ شعبه‌ای دسترسی ندارید.", reference: null });
          return;
        }
        setBranch(first);
        // بار اول صاحب زنجیره است، مثل هر به‌روزرسانی: تا تمام شود، دومی شروع نمی‌شود.
        gen = ++todayGen.current;
        inflight.current = controller;
        setRefreshing(true);
        const mine = gen;
        // بار اول تکه‌تکه نشانده می‌شود: کارت‌ها همان لحظه که رسیدند، بقیه پشت سرشان.
        await readToday(first.id, signal, part => {
          if (signal.aborted || todayGen.current !== mine) return;
          applyToday(part);
          if (part.report) {
            const at = Date.now();
            setLastOk(at);
            setNow(at);
            lastAttempt.current = at;
          }
        });
      } catch (err) {
        if (signal.aborted) return;
        setError(err instanceof ApiError
          ? { message: err.message, reference: err.correlationId }
          : { message: "ارتباط با سرور برقرار نشد.", reference: null });
      } finally {
        // فقط اگر هنوز همین زنجیره صاحب است؛ پاک‌سازی نسل را جلو برده و inflight را خودش آزاد کرده.
        if (gen !== 0 && todayGen.current === gen) {
          if (inflight.current === controller) inflight.current = null;
          if (!signal.aborted) setRefreshing(false);
        }
      }
    })();
    return () => {
      window.removeEventListener("pagehide", leaving);
      todayGen.current += 1;
      controller.abort();
      inflight.current?.abort();
      inflight.current = null;
    };
  }, [applyToday]);

  /**
   * روند روزانه/ماهانه برای روزِ کاریِ همان گزارش. مرزها از «امروز» سرور ساخته می‌شوند، نه ساعت
   * مرورگر. بی `report.view` صریح، درخواستی فرستاده نمی‌شود. پاسخی که نسلش کهنه شده نادیده می‌ماند.
   */
  const loadTrend = useCallback((next: "day" | "month", branchId: string, report: DailyReport) => {
    if (trendRequested.current.has(next)) return;
    if (latest.current.access.verdicts.get("report.view") === "deny") {
      setTrends(t => ({ ...t, [next]: { state: "denied" } }));
      return;
    }
    const controller = trendAbort.current;
    if (!controller) return;
    trendRequested.current.add(next);
    const { signal } = controller;
    const gen = trendGen.current[next];
    const current = () => !signal.aborted && trendGen.current[next] === gen;
    setTrends(t => ({ ...t, [next]: { state: "loading" } }));
    pos.dailyTrend(branchId, trendBounds(next, report.businessDate), { signal }).then(
      data => { if (current()) setTrends(t => ({ ...t, [next]: { state: "ready", data } })); },
      err => {
        if (!current()) return;
        // خطا دوباره قابل انتخاب است؛ بی‌دسترسی نه.
        const denied = err instanceof ApiError && err.status === 403;
        if (!denied) trendRequested.current.delete(next);
        setTrends(t => ({ ...t, [next]: denied
          ? { state: "denied" }
          : { state: "error", reference: err instanceof ApiError ? err.correlationId : null } }));
      },
    );
  }, []);

  /**
   * یک به‌روزرسانی کامل: کارت‌ها، روند ساعتی، پیگیری ثبت و مجوز بستن — همه با هم خوانده و یک‌جا
   * نشانده می‌شوند. فقط یکی در راه؛ لغو با Unmount/pagehide. شکستِ خودِ کارت‌ها داده‌های قبلی را
   * نگه می‌دارد؛ شکست بخش‌های دیگر همان حالت خطای آن بخش است (مثل بار اول).
   */
  const refresh = useCallback(async () => {
    const { branch: b } = latest.current;
    if (!b || inflight.current) return;
    const controller = new AbortController();
    inflight.current = controller;
    const gen = ++todayGen.current;
    const { signal } = controller;
    const stale = () => signal.aborted || todayGen.current !== gen;
    lastAttempt.current = Date.now();
    setRefreshing(true);
    try {
      // همان خواندن ترتیبی بار اول، ولی **یک‌جا** نشانده می‌شود: نیمی تازه و نیمی کهنه دیده نمی‌شود.
      const today = await readToday(b.id, signal);
      if (!today || stale()) return;
      applyToday(today);
      const report = today.report;
      // روند روزانه/ماهانه هم کهنه است (و اگر روز کاری عوض شده، مرزهایش هم): نسل تازه، و دانه‌بندیِ
      // دیده‌شده دوباره خوانده می‌شود.
      trendGen.current = { day: trendGen.current.day + 1, month: trendGen.current.month + 1 };
      trendRequested.current.clear();
      setTrends({});
      const g = latest.current.grain;
      if (g === "day" || g === "month") loadTrend(g, b.id, report);
      // «مرور دوره» (با همان انتخاب) و «همگام‌سازی سایت»، آخرین گام‌های ترتیبی همین زنجیره: سرصفحه تا رسیدن
      // هر دو «تازه» نمی‌گوید و شکست هر کدام شکست همین به‌روزرسانی است (ارقام قبلی همان بخش می‌مانند).
      await sectionReloads.current.period?.(signal);
      if (stale()) return;
      await sectionReloads.current.sync?.(signal);
      if (stale()) return;
      await sectionReloads.current.ops?.(signal);
      if (stale()) return;
      await sectionReloads.current.channels?.(signal);
      if (stale()) return;
      const at = Date.now();
      failures.current = 0;
      setFailure(null);
      setLastOk(at);
      setNow(at);
    } catch (err) {
      if (stale()) return;
      failures.current += 1;
      setFailure({ reference: err instanceof ApiError ? err.correlationId : null });
      setNow(Date.now());
    } finally {
      if (todayGen.current === gen) {
        if (inflight.current === controller) inflight.current = null;
        if (!signal.aborted) {
          setRefreshing(false);
          setAttempts(n => n + 1);
        }
      }
    }
  }, [loadTrend, applyToday]);

  // خودکار: فقط دیده‌شده و برخط؛ موعد از آخرین تلاش (با Backoff). پنهان‌شدن زمان‌سنج را برمی‌دارد و
  // دیده‌شدنِ دوباره، اگر موعد گذشته، همان لحظه به‌روز می‌کند.
  const loaded = report !== null;
  // تا زنجیره‌ای (بار اول یا به‌روزرسانی) در راه است زمان‌سنجی مسلح نمی‌شود؛ پایانش دوباره مسلحش می‌کند.
  useEffect(() => {
    if (!loaded || !visible || !online || refreshing) return;
    const timer = window.setTimeout(() => { void refresh(); }, dueIn(Date.now(), lastAttempt.current, failures.current));
    return () => window.clearTimeout(timer);
  }, [loaded, visible, online, refreshing, attempts, refresh]);

  // سنِ داده («۳ دقیقه پیش») فقط وقتی دیده می‌شود جلو می‌رود.
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(tick);
  }, [visible]);

  if (error) {
    return <Solid className="pad"><ResultState kind="error" title={error.message} reference={error.reference}
      description="اتصال را بررسی کنید و صفحه را دوباره بارگذاری کنید." /></Solid>;
  }

  if (!report) {
    return <div className="dashboard">
      <Skeleton variant="text" lines={2} label="در حال بارگذاری…" />
      <div className="kpis"><Skeleton variant="kpi" lines={3} /></div>
    </div>;
  }

  /** فهرست از سرور دوباره خوانده می‌شود، نه از حافظه: اگر بستن نیمه‌کاره مانده باشد، سطر باید بماند. */
  async function reload(): Promise<UnpostedRow[]> {
    const { rows } = await pos.unpostedRevenue();
    setUnposted({ state: "ready", rows });
    return rows;
  }

  /** «بررسی دوباره» پس از خطا — همان درخواست؛ خطای دوباره همان حالت خطا را نگه می‌دارد. */
  function retryUnposted() {
    setUnposted({ state: "loading" });
    void reload().catch(err => setUnposted(unpostedFailure(err)));
  }

  /** روند روزانه/ماهانه با اولین انتخاب (و پس از هر به‌روزرسانی، از نو). */
  function chooseGrain(next: Grain) {
    setGrain(next);
    if ((next !== "day" && next !== "month") || !branch || !report) return;
    loadTrend(next, branch.id, report);
  }

  const sales = parseRial(report.salesAmount);
  const received = parseRial(report.receivedAmount);
  // ⚠️ تفاوت فروش و وجه دریافتیِ امروز «طلب» نیست و صفرشدنش «همه پول رسیده» نیست:
  //    دریافتِ امروز می‌تواند بابت فاکتور دیروز باشد و بازپرداخت از آن کم می‌شود
  //    (ریشه دید دریافتی بیش از فروش رخ می‌دهد). فقط مقایسهٔ خنثی، بی ادعای فاکتوری.
  const diff = parseRial(report.receivedMinusSales);
  const earlier = report.receivedEarlier === undefined ? null : parseRial(report.receivedEarlier);
  const posHref = accessOf(["sale.create"], access.verdicts) === "allow" ? routeUrl("pos") : null;
  const items = unposted.state === "ready" ? attentionItems(unposted.rows, report.businessDate, mayClose, posHref) : [];
  const attention = items.filter(i => i.tone === "attention").length;
  // سود بی `cost.view` نامعلوم است: کارتش می‌ماند (با دلیل)، ولی زبانه‌اش انتخاب نمی‌شود
  // و پنل هرگز روند سود را نمی‌سازد — نه صفر، نه ستون.
  const profitKnown = report.profitAmount !== null && (hourly.state !== "ready" || hourly.data.profitVisible);
  const selected: Metric = metric === "profit" && !profitKnown ? "sales" : metric;
  // «نسبت به همین لحظهٔ دیروز» (طرح ۱۰): اختلاف از SQL (`comparison.delta`)، فقط اگر سرور مقایسه داده
  // باشد (`report.view`). اینجا فقط علامت برای کلمهٔ «بیشتر/کمتر» و قدرمطلق برای نمایش خوانده می‌شود.
  const comparison = hourly.state === "ready" ? hourly.data.comparison : null;
  const salesDelta = comparison ? parseRial(comparison.delta.sales) : null;
  const kpis: KpiTab<Metric>[] = [
    { key: "sales", label: "فروش", icon: "receipt", primary: true,
      value: <Money rial={sales} size="xl" />,
      ...(salesDelta === null ? {} : {
        deltaTone: salesDelta > 0n ? "up" : salesDelta < 0n ? "down" : "flat",
        delta: salesDelta === 0n ? "برابر با همین لحظهٔ دیروز"
          : <><Money rial={salesDelta < 0n ? -salesDelta : salesDelta} size="sm" /> {salesDelta < 0n ? "کمتر" : "بیشتر"} از همین لحظهٔ دیروز</>,
      }),
      note: salesActivityLabel(report.invoiceCount, report.returnCount, report.exchangeCount) },
    { key: "received", label: "وجه دریافتی", icon: "card",
      value: <Money rial={received} size="xl" />,
      note: <>{diff === 0n ? "برابر با فروش امروز"
        : <><Money rial={diff < 0n ? -diff : diff} size="sm" /> {diff < 0n ? "کمتر" : "بیشتر"} از فروش امروز</>}
        {/* تصمیم مالک: چه مقدار از همین دریافتی بابت فاکتورهای روزهای قبل است — عدد از SQL (۱۱۳). */}
        {earlier !== null && earlier !== 0n ? <span className="kpi-split">{earlier > 0n
          ? <>شامل <Money rial={earlier} size="sm" /> بابت فاکتورهای روزهای قبل</>
          : <><Money rial={-earlier} size="sm" /> بازپرداخت بابت فاکتورهای روزهای قبل از آن کم شده</>}</span> : null}</> },
    // سود `null` یعنی این کاربر `cost.view` ندارد — نه اینکه سود صفر بوده.
    // نشان‌دادن «۰» به‌جایش، به صندوق‌دار می‌گفت فروشگاه امروز ضرر کرده.
    { key: "profit", label: "سود", icon: "chart", unavailable: !profitKnown,
      value: report.profitAmount === null ? <span className="kpi-unknown" aria-label="نامعلوم">—</span> : <Money rial={report.profitAmount} size="xl" />,
      state: report.profitAmount === null ? "warning" : "completed",
      note: report.profitAmount === null ? "برای دیدن سود، دسترسی بهای تمام‌شده لازم است" : "پس از بهای تمام‌شده" },
  ];

  // نمودار کوچک هر کارت از همان دادهٔ ساعتی روند (طرح ۱۰). سودِ پنهان نمودار ندارد.
  const hours = hourly.state === "ready" ? hourly.data.hours.map(h =>
    hourly.data.currentHour !== null && h.hour > hourly.data.currentHour ? null : h.cumulative) : [];
  const sparked = kpis.map(k => ({ ...k,
    spark: hours.length && !(k.key === "profit" && !profitKnown)
      ? sparkPath(hours.map(h => h?.[k.key] == null ? null : BigInt(h[k.key]!)), 120, 32) : null }));

  return (
    <div className="dashboard">
      <div className="day-banner"><DashboardRibbon/>
      <PageHeader
        eyebrow="فضای کار فروشگاه"
        title="نمای کلی امروز"
        context={<>
          <span className="nowrap">{formatJalali(report.businessDate, true)}</span> · {branch?.name}
        </>}
        meta={<FreshnessLine state={freshness({ now, lastOk, online, refreshing, failure })} now={now} />}
        actions={<>
          <Button icon={<Icon name="refresh" size="sm" />} busy={refreshing} busyLabel="در حال به‌روزرسانی…"
            disabled={!online} onClick={() => { void refresh(); }}>به‌روزرسانی</Button>
          {/* طرح ۱۰: کنش اصلی صفحه؛ فقط با مجوز صریح فروش. */}
          {posHref ? <a className="btn btn--primary" href={posHref} onClick={e => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); navigate(posHref); }}>
            <Icon name="plus" size="sm" />فروش جدید</a> : null}
        </>}
      />

      </div>
      {/* طرح ۱۰: بخش‌های داشبورد زبانه‌اند؛ هر زبانه همان دروازهٔ مجوز بخش خودش را دارد. */}
      {dashTabs.length > 1 ? <TabList id={dashTabsId} items={dashTabs.map(t => ({ ...t, icon: <Icon name={t.icon} size="sm" /> }))} value={dashTab} onChange={setDashTab} className="subtabs dash-tabs"
        label="بخش‌های داشبورد" hrefFor={key => routeUrl("dashboard", key)} /> : null}
      <DashPanels id={dashTabsId} tabs={dashTabs} value={dashTab}>
      {dashTab === "overview" ? <>
      {/* طرح ۱۰: کارهای پرتکرار پیش از شاخص‌ها — اولین کاری که صبح انجام می‌شود. */}
      <QuickActions access={access} />

      {/*
        یک سطح مات برای «امروز»: سه شاخص در یک نوار با خط جداکننده و روند
        ساعتی زیرش — یک فضای کار، نه چند ویجت (بازبینی بصری ۱).
      */}
      <Solid as="section" className="today" aria-label="امروز در یک نگاه">
      {hourly.state === "denied"
        ? <section className="kpis kpis--band" aria-label="شاخص‌های امروز">
            {kpis.map(k => <Kpi key={k.key} label={k.label} icon={k.icon} emphasis={k.primary ?? false} value={k.value} state={k.state} note={k.note} />)}
          </section>
        : <>
            <KpiTabs items={sparked} value={selected} onChange={setMetric} label="شاخص‌های امروز" panelId={`${tabsId}-panel`} idPrefix={`${tabsId}-tab`} />
            <TrendPanel id={`${tabsId}-panel`} metric={selected} grain={grain} onGrain={chooseGrain}
              compare={compare} onCompare={setCompare} yesterday={yesterday} onYesterday={setYesterday} today={report.businessDate}
              hourly={hourly} trend={grain === "day" || grain === "month" ? trends[grain] : undefined} />
          </>}
      {/* طرح ۱۰: سهم کانال‌ها کنار روند — همان روز و همان دروازهٔ خلاصه روز. */}
      {branch ? <DashboardChannels branchId={branch.id} date={report.businessDate} salesAmount={report.salesAmount} register={registerChannels} /> : null}
      </Solid>

      {/* طرح ۱۰: کارت‌های رسیدگی و آخرین فروش‌ها، هر کدام با همان دروازهٔ مجوز مقصدش. */}
      {branch && accessOf(["report.view"], access.verdicts) === "allow"
        ? <OverviewCards branchId={branch.id} links={{ reports: true, treasury: accessOf(["treasury.manage"], access.verdicts) === "allow" }} /> : null}
      {branch && accessOf(zoneOps("invoices"), access.verdicts) === "allow"
        ? <RecentSales version={lastOk ?? 0} branchId={branch.id} today={report.businessDate} invoicesHref={routeUrl("invoices")} /> : null}

      {/*
        پیگیری ثبت حسابداری فروش — پس از شاخص‌ها و روند، بسته به‌طور پیش‌فرض. خلاصه
        شمار و وضعیت واقعی را می‌گوید (در حال بررسی، خوانده نشد، بی‌دسترسی، پاک، n مورد) —
        خطا هرگز سبز نیست. دکمه‌ها همان SafeAction و همان دروازهٔ سرور‌اند.
      */}
      <Solid as="section" className="pad attention" aria-labelledby="dash-attention">
        {attention > 0 && <p className="posting-warning" role="status">
          {formatCount(items.reduce((n,i) => n + (i.tone === "attention" ? i.row.invoiceCount : 0), 0))} فاکتور نیاز به بررسی ثبت دارد. سود دفتر ممکن است با گزارش فروش فرق کند.
        </p>}
        <details className="attention-disclosure" id="sales-posting" ref={revealPosting}>
          <summary>
            <span className="attention-title" id="dash-attention">پیگیری ثبت حسابداری فروش</span>
            <AttentionSummary unposted={unposted} attention={attention} info={items.length - attention} />
          </summary>
          <p className="attention-scope">ثبت فروش و بهای تمام‌شدهٔ هر دورهٔ فروش (شیفت صندوق یا روز هر کانال) در دفتر حسابداری.
            این بخش وضعیت کلی سایت یا سامانه نیست. دورهٔ امروز از اینجا بسته نمی‌شود.</p>
          {closed ? <p className="attention-done" role="status"><StatusIcon state="completed" />{closed}</p> : null}
          <ul className="tasks" aria-busy={unposted.state === "loading" || undefined}>
            {unposted.state === "loading" ? (
              <Task state="pending" label="در حال بررسی درآمد ثبت‌نشده…" />
            ) : unposted.state === "denied" ? (
              <Task state="unknown" label="درآمد ثبت‌نشده برای این نقش نمایش داده نمی‌شود"
                cause="دیدن آن به دسترسی بهای تمام‌شده نیاز دارد؛ مدیر یا حسابدار آن را پیگیری می‌کند. این به معنای «همه‌چیز مرتب» نیست."
                note="کاری از شما لازم نیست." />
            ) : unposted.state === "error" ? (
              <Task state="failed" label="وضعیت درآمد ثبت‌نشده خوانده نشد"
                cause="ممکن است دوره‌ای منتظر ثبت در دفتر باشد؛ این خطا به معنای «همه‌چیز مرتب» نیست."
                reference={unposted.reference}
                action={<button type="button" className="btn" onClick={retryUnposted}>بررسی دوباره</button>} />
            ) : items.length === 0 ? (
              <Task state="completed" label="همه درآمدها به دفتر رفته‌اند"
                cause="فروش و بهای تمام‌شدهٔ همهٔ دوره‌ها در دفتر حسابداری ثبت شده است." />
            ) : (
              items.map(item => <AttentionTask key={item.key} item={item}
                onClosed={(outcome, channel, date) => {
                  setClosed(outcome === "verified"
                    ? `بررسی شد: دورهٔ ${channel} در ${date} بسته شده است.`
                    : `دورهٔ ${channel} در ${date} بسته شد.`);
                  void reload().catch(() => {});
                }}
                reload={reload} />)
            )}
          </ul>
        </details>
      </Solid>

      </> : dashTab === "sales" ? <>
      {accessOf(["report.view"], access.verdicts) === "allow"
        ? <DashboardPeriod today={report.businessDate} branches={scope.branches} allBranches={scope.allBranches} register={registerPeriod} />
        : null}
      </> : dashTab === "ops" ? <>
      {branch && accessOf(["report.view"], access.verdicts) === "allow"
        ? <DashboardOperations branchId={branch.id} register={registerOps} links={{
            reports: accessOf(["report.view"], access.verdicts) === "allow",
            treasury: accessOf(["treasury.manage"], access.verdicts) === "allow" }} />
        : null}
      </> : <>
      {accessOf(["settings.view"], access.verdicts) === "allow" ? <DashboardSync register={registerSync} /> : null}
      </>}
      </DashPanels>
    </div>
  );
}

/** پنل زبانه‌ها فقط وقتی بیش از یک زبانه هست؛ وگرنه tablist نیست و aria-labelledby نباید به زبانهٔ ناموجود اشاره کند. */
function DashPanels({ id, tabs, value, children }: { id: string; tabs: readonly { key: DashTab; label: string }[]; value: DashTab; children: ReactNode }) {
  return tabs.length > 1
    ? <TabPanels id={id} items={tabs} value={value} className="stack section-stack dashboard-panel">{children}</TabPanels>
    : <div className="stack section-stack dashboard-panel">{children}</div>;
}

/**
 * «داده‌ها از کی‌اند». متن دیدنی هر ۱۵ ثانیه سنش را جلو می‌برد، ولی ناحیهٔ زندهٔ صفحه‌خوان فقط
 * وقتی حرف می‌زند که **حالت** عوض شود (ناموفق، قطع، قدیمی) — نه هر دقیقه.
 */
function FreshnessLine({ state, now }: { state: Freshness; now: number }) {
  if (state.kind === "loading") return null;
  const clock = formatClock(state.at);
  const age = ageText(now, state.at);
  const announce = state.kind === "failed" ? `به‌روزرسانی ناموفق بود؛ داده‌ها از ساعت ${clock} است.`
    : state.kind === "offline" ? `اتصال قطع است؛ داده‌ها از ساعت ${clock} است.`
      : state.kind === "stale" ? `داده‌ها از ساعت ${clock} است و تازه نیست.` : "";
  return <p className="freshness" data-state={state.kind}>
    {state.kind === "refreshing" ? <StatusBadge state="pending" label="در حال به‌روزرسانی" quiet />
      : state.kind === "failed" ? <StatusBadge state="warning" label="به‌روزرسانی ناموفق" />
        : state.kind === "offline" ? <StatusBadge state="offline" />
          : state.kind === "stale" ? <StatusBadge state="warning" label="قدیمی" /> : null}
    <span className="freshness-text">
      {state.kind === "failed" ? <>داده‌ها از ساعت <span className="nowrap">{clock}</span> ({age})؛ دوباره خودکار تلاش می‌شود.</>
        : state.kind === "offline" ? <>داده‌ها از ساعت <span className="nowrap">{clock}</span> ({age})؛ پس از وصل‌شدن به‌روز می‌شود.</>
          : <>به‌روزشده ساعت <span className="nowrap">{clock}</span> · {age}</>}
    </span>
    {state.kind === "failed" && state.reference ? <span className="freshness-ref">کد پیگیری <Ltr>{state.reference}</Ltr></span> : null}
    <span className="sr-only" role="status">{announce}</span>
  </p>;
}

/**
 * کارهای پرتکرار — فقط آنچه این نقش واقعاً می‌تواند (`QUICK_ACTIONS` در
 * رجیستری ناوبری). در حال بررسی: جای‌نگهدار بی‌برچسب، تا نوار نپرد و برچسب
 * ممنوع حتی در DOM نیاید. نرسیدن پاسخ: پنهان + پیام آرام با «بررسی دوباره».
 */
function QuickActions({ access }: { access: NavAccess }) {
  const view = quickActionView(access);
  if (view.visible.length === 0 && view.pending === 0 && !view.degraded) return null;
  return <nav className="quick-actions" aria-label="کارهای پرتکرار" aria-busy={view.pending > 0 || undefined}>
    {view.visible.map(a =>
      <a className="quick-action" key={a.key} href={a.href} onClick={e => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); navigate(a.href); }}>
        <Icon name={a.icon} />
        <span>{a.name}</span>
      </a>)}
    {Array.from({ length: view.pending }, (_, i) => <span key={`p${i}`} className="quick-action quick-action--pending" aria-hidden="true" />)}
    {view.degraded ? <p className="quick-actions-note" role="status">
      <StatusIcon state="unknown" />دسترسی بعضی کارها بررسی نشد.
      <button type="button" className="link" onClick={access.retry}>بررسی دوباره</button>
    </p> : null}
  </nav>;
}

function unpostedFailure(err: unknown): Unposted {
  return err instanceof ApiError && err.status === 403
    ? { state: "denied" }
    : { state: "error", reference: err instanceof ApiError ? err.correlationId : null };
}

/**
 * روند شاخص انتخاب‌شده — پنل مشترکِ سه زبانه، با انتخاب ساعتی/روزانه/ماهانه.
 * هر شاخص و هر دانه‌بندی عنوان، توضیح، حالت خالی و نمودار خودش را دارد؛ متن
 * «فروش» زیر «سود» نمی‌ماند. نمودار همهٔ شاخص‌های معلوم را با هم می‌کشد و خط
 * انتخاب‌شده پررنگ‌تر است. دوره‌های زودتر سمت چپ و جدیدترین سمت راست (طرح ۱۰).
 */
function TrendPanel({ id, metric, grain, onGrain, compare, onCompare, yesterday, onYesterday, today, hourly, trend }: {
  id: string; metric: Metric; grain: Grain; onGrain: (g: Grain) => void;
  compare: boolean; onCompare: (v: boolean) => void; yesterday: boolean; onYesterday: (v: boolean) => void; today: string;
  hourly: Exclude<Hourly, { state: "denied" }>; trend: Trend | undefined;
}) {
  const copy = trendCopy(metric, grain);
  const hourlyGrain = grain === "hour" || grain === "cumulative";
  const what = hourlyGrain ? "روند ساعتی" : grain === "day" ? "روند روزانه" : "روند ماهانه";
  const comparison = hourly.state === "ready" ? hourly.data.comparison : null;
  let body;
  let busy = false;
  let lead: ReactNode;
  // کلید مقایسه: در نمای ساعتی پایین نمودار کنار «نمایش جدول داده» (طرح ۱۰)، در روزانه/ماهانه بالای نمودار.
  const compareControl = grain === "cumulative"
    // خط دیروز فقط وقتی سرور مقایسه داده (`report.view`)؛ صندوق‌دارِ فقط‌امروز کلیدی نمی‌بیند که کار نکند.
    ? comparison ? <label className="trend-compare"><input type="checkbox" checked={yesterday} onChange={e => onYesterday(e.target.checked)} />
        مقایسه با همین ساعت دیروز</label> : null
    : <label className="trend-compare"><input type="checkbox" checked={compare} onChange={e => onCompare(e.target.checked)} />
        مقایسهٔ هر سه شاخص</label>;
  if (hourlyGrain ? hourly.state === "loading" : !trend || trend.state === "loading") {
    busy = true;
    body = <Skeleton variant="chart" lines={1} label={`در حال بارگذاری ${copy.title}…`} />;
  } else if (hourlyGrain ? hourly.state === "error" : trend?.state === "error") {
    body = <ResultState kind="error" title={`${what} خوانده نشد.`}
      reference={trend?.state === "error" ? trend.reference : null}
      description={hourlyGrain ? "کارت‌های بالا معتبرند؛ این بخش را بعداً دوباره ببینید." : "کارت‌های بالا معتبرند؛ دوباره همین گزینه را انتخاب کنید."} />;
  } else if (trend?.state === "denied") {
    body = <ResultState kind="denied" title={`${what} برای این نقش در دسترس نیست.`}
      description="روند روزهای گذشته به دسترسی گزارش نیاز دارد؛ روند ساعتی امروز در دسترس است." />;
  } else {
    const points: TrendPoint[] = grain === "cumulative"
      ? (hourly.state === "ready" ? cumulativePoints(hourly.data.hours, hourly.data.currentHour, comparison) : [])
      : grain === "hour"
        ? (hourly.state === "ready" ? hourPoints(hourly.data.hours, hourly.data.currentHour) : [])
        : trend?.state === "ready" ? bucketPoints(trend.data.buckets, grain) : [];
    const view = trendView(points, metric, grain, compare, yesterday);
    const tick = tickEvery(points.length, hourlyGrain ? 16 : 8);
    // طرح ۱۰: عدد «تا این لحظه» بالای نمودار — آخرین تجمعی رسیدهٔ سرور، که همان عدد کارت است.
    const last = grain === "cumulative" ? [...points].reverse().find(p => !p.pending && p.values[metric] !== null) : undefined;
    lead = last ? <span className="trend-lead"><Money rial={last.values[metric]!} size="lg" /><span className="trend-lead-note">تا این لحظه</span></span> : undefined;
    body = view.kind === "unknown"
      ? <ResultState kind="denied" title={`روند سود برای این نقش در دسترس نیست.`} description="دیدن سود به دسترسی بهای تمام‌شده نیاز دارد." />
      : view.kind === "empty"
        ? <ResultState title={copy.empty[0]} description={copy.empty[1]} />
        : <LineChart title={copy.chart} summary={view.summary} note={view.note} lead={lead} footer={hourlyGrain ? compareControl : undefined}
            xHeader={hourlyGrain ? "ساعت" : grain === "day" ? "روز" : "ماه"}
            points={points.map((p, i) => ({ key: p.key, label: p.label, long: p.long, partial: p.partial, tick: tick(i) }))}
            series={view.series.map(s => ({ key: s.kind ?? s.metric, label: s.label, values: s.values, displays: s.displays, emphasis: !s.kind && s.metric === metric }))} />;
  }
  // نام پنل عنوان خودش است («روند وجه دریافتی ساعتی»)، نه زبانه: ارجاع به زبانه متن کامل
  // آن (برچسب + مبلغ + یادداشت) را نام پنل می‌کرد. پیوند زبانه ↔ پنل با `aria-controls` است.
  const headingId = `${id}-h`;
  return <section className="today-trend" id={id} role="tabpanel" aria-labelledby={headingId} tabIndex={0} aria-busy={busy || undefined}>
    <SectionHeader id={headingId} title={copy.title} description={copy.description}
      actions={<Segmented label="بازهٔ روند" options={GRAINS} value={grain} onChange={onGrain} />} />
    {/* کارت‌های بالا همیشه «امروز»اند. در نمای ساعتی توضیح کارت همین را می‌گوید (طرح ۱۰ ردیف جدا ندارد)؛
        وقتی بازهٔ روند امروز نیست، صریح گفته می‌شود. */}
    {hourlyGrain ? null : <div className="trend-tools">
      <p className="trend-scope">
        کارت‌های بالا: فقط امروز ({formatJalali(today)}) · نمودار: {grain === "day" ? `${formatCount(DAYS)} روز اخیر` : `${formatCount(MONTHS)} ماه شمسی اخیر`}
      </p>
      {compareControl}
    </div>}
    {body}
  </section>;
}

/**
 * خلاصهٔ بستهٔ «پیگیری ثبت حسابداری فروش» — شمار و وضعیت واقعی، هر حالت جدا:
 * در حال بررسی · خوانده نشد (خطا، نه سبز) · بی‌دسترسی (نامعلوم، نه «مرتب») · n مورد · فقط
 * دورهٔ باز امروز · همه ثبت شده. «n مورد» فقط با شمار واقعی همان فهرست.
 */
function AttentionSummary({ unposted, attention, info }: { unposted: Unposted; attention: number; info: number }) {
  if (unposted.state === "loading") return <StatusBadge state="pending" label="در حال بررسی…" />;
  if (unposted.state === "error") return <StatusBadge state="failed" label="وضعیت خوانده نشد" />;
  if (unposted.state === "denied") return <StatusBadge state="unknown" label="برای این نقش نمایش داده نمی‌شود" />;
  if (attention > 0) return <StatusBadge state="attention" label={`${formatCount(attention)} مورد نیازمند بررسی`} />;
  if (info > 0 && unposted.rows.some(r => r.waiting && r.firstDay === r.businessDate)) {
    return <StatusBadge state="pending" label="فروش در مهلت ثبت خودکار است" />;
  }
  if (info > 0) return <StatusBadge state="pending" label="دورهٔ امروز هنوز باز است؛ کاری لازم نیست" />;
  return <StatusBadge state="completed" label="همه ثبت شده‌اند" />;
}

/** یک دورهٔ ثبت‌نشده: چه شده، چرا مهم است، و دکمه/پیوند مجاز یا اینکه کار چه کسی است. */
function PostingDays({ days }: { days: PostingDay[] }) {
  return <section className="posting-preview" aria-label="پیش‌نمایش روزانهٔ سند فروش">
    <strong>پیش‌نمایش روزانهٔ سند فروش</strong>
    <p className="small">همهٔ فاکتورهای این دوره به تاریخ فروش، به تومان. مشاهدهٔ این بخش سند یا دریافت جدیدی ثبت نمی‌کند.</p>
    {days.map(d => {
      const debit = BigInt(d.discount) + BigInt(d.receipts) + BigInt(d.exchanged) + BigInt(d.receivable);
      const credit = BigInt(d.gross) + BigInt(d.tax) + BigInt(d.shipping);
      const review = d.closed || d.existing || d.uncertain || d.costMismatch || debit !== credit;
      const amounts = [
        ["فروش پیش از تخفیف", d.gross], ["تخفیف", d.discount], ["مالیات", d.tax],
        ["ارسال", d.shipping], ["مبلغ فاکتورها", d.payable], ["بهای تمام‌شده", d.cogs],
        ["پرداخت ثبت‌شده روی فروش", d.receipts], ["انتقال از تعویض", d.exchanged],
        ["دریافتنی در زمان فروش", d.receivable], ["وصول جداگانهٔ نسیه", d.allocated],
      ] as const;
      return <details key={d.day} className="posting-day">
        <summary>
          <strong>{formatJalali(d.day)} · {formatCount(d.count)} فاکتور</strong>
          <span>فروش پس از تخفیف <Money rial={BigInt(d.gross)-BigInt(d.discount)} size="sm" /></span>
          <span>بهای فروش <Money rial={d.cogs} size="sm" /></span>
          {review && <StatusBadge state="attention" label="نیاز به بررسی" />}
        </summary>
        <dl>{amounts.map(([name,value]) => <div key={name}>
          <dt>{name}</dt><dd><Money rial={value} size="sm" /></dd>
        </div>)}</dl>
        {debit !== credit && <p>جمع بدهکار و بستانکار فروش برابر نیست. پیش از ثبت، اقلام و تخفیف را بررسی کنید.</p>}
        {!review && <>
          <p>سند فروش · بدهکار بابت پرداخت‌ها، دریافتنی، انتقال تعویض و تخفیف <Money rial={debit} size="sm" /></p>
          <p>بستانکار بابت فروش، ارسال و مالیات <Money rial={credit} size="sm" /></p>
          {BigInt(d.cogs) > 0n && <p>سند بها · بدهکار بهای فروش و بستانکار موجودی کالا، هر طرف <Money rial={d.cogs} size="sm" /></p>}
        </>}
        {d.closed && <p>سال مالی این روز بسته است یا سال باز تعریف نشده است.</p>}
        {d.existing && <p>سند مرتبط از قبل وجود دارد. ثبت دوباره انجام نشود.</p>}
        {d.uncertain && <p>وضعیت یا تاریخ پرداخت نیاز به تطبیق دارد. مبلغ دریافتنی قطعی نیست.</p>}
        {d.costMismatch && <p>بهای تمام‌شده با خروج کالا تطبیق ندارد.</p>}
        {d.returns > 0 && <p>{formatCount(d.returns)} فاکتور دارای مرجوعی است. سند برگشت جداست و دوباره از اصل فروش کم نشده است.</p>}
        {d.allocated !== "0" && <p>وصول نسیه قبلاً ثبت شده و در پرداخت روز فروش منظور نشده است.</p>}
      </details>;
    })}
  </section>;
}

function PendingInvoices({ batch }: { batch: string }) {
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<Awaited<ReturnType<typeof pos.pendingInvoices>> | "failed" | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void pos.pendingInvoices(batch, page, { signal: controller.signal }).then(
      value => { if (!controller.signal.aborted) setResult(value); },
      () => { if (!controller.signal.aborted) setResult("failed"); },
    );
    return () => controller.abort();
  }, [batch, page, retry]);
  function move(next: number) {
    setResult(null);
    setPage(next);
  }
  if (!result) return <p role="status">در حال خواندن فاکتورها…</p>;
  if (result === "failed") return <p role="alert">فاکتورها خوانده نشدند. <button className="btn" type="button"
    onClick={() => { setResult(null); setRetry(n => n + 1); }}>تلاش دوباره</button></p>;
  return <>
    {!!result.days?.length && <PostingDays days={result.days} />}
    {result.invoices.length ? <div className="pending-invoices" tabIndex={0} role="region" aria-label="فاکتورهای منتظر ثبت">
      <table><thead><tr><th>فاکتور</th><th>تاریخ فروش</th><th>مبلغ (تومان)</th></tr></thead>
        <tbody>{result.invoices.map((invoice, index) => <tr key={index}>
          <td><bdi>{invoice.number ?? "بدون شماره"}</bdi></td>
          <td>{formatJalali(invoice.day)}</td>
          <td><Money rial={invoice.amount} size="sm" /></td>
        </tr>)}</tbody>
      </table>
    </div> : <p role="status">در این صفحه فاکتور منتظر ثبت باقی نمانده است.</p>}
    {(page > 0 || result.more) && <div>
      <button type="button" className="btn" disabled={!page} onClick={() => move(page - 1)}>قبلی</button>
      <span aria-live="polite"> صفحهٔ {formatCount(page + 1)} </span>
      <button type="button" className="btn" disabled={!result.more} onClick={() => move(page + 1)}>بعدی</button>
    </div>}
  </>;
}

function AttentionTask({ item, onClosed, reload }: {
  item: AttentionItem;
  onClosed: (outcome: "verified" | "done", channel: string, date: string) => void;
  reload: () => Promise<UnpostedRow[]>;
}) {
  const [expanded, setExpanded] = useState(false);
  const r = item.row;
  const channel = channelLabel(r.channel);
  const date = formatJalali(r.businessDate);
  const action = item.action?.kind === "close" ? <SafeAction
    trigger="بستن دوره"
    title={`بستن دورهٔ ${channel} — ${date}`}
    summary={<dl className="safe-facts">
      <div><dt>فاکتورها</dt><dd>{formatCount(r.invoiceCount)}</dd></div>
      <div><dt>مبلغ قابل ثبت</dt><dd><Money rial={r.payableAmount} /></dd></div>
    </dl>}
    consequence="درآمد و بهای تمام‌شدهٔ این دوره در دفتر ثبت می‌شود و پس از آن فاکتور تازه‌ای به این دوره نمی‌نشیند. اصلاح بعدی فقط با سند معکوس ممکن است."
    confirmLabel="بستن دوره و ثبت در دفتر"
    pendingLabel="در حال بستن…"
    run={async () => {
      // کلید Idempotency فرستاده نمی‌شود: سرور آن را از
      // (شعبه، کانال، تاریخ) می‌سازد و تکرار Replay می‌گیرد.
      await pos.closeChannelDay({ branchId: r.branchId, channel: r.channel, date: r.businessDate });
    }}
    verify={async () => !(await reload()).some(x => x.batchId === r.batchId)}
    onDone={outcome => onClosed(outcome === "verified" ? "verified" : "done", channel, date)}
  /> : item.action?.kind === "link" ? (() => {
    const { href, label } = item.action;
    return <a className="btn" href={href} onClick={e => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); navigate(href); }}>{label}</a>;
  })() : null;
  return <Task state={item.tone === "attention" ? "attention" : "active"} label={item.title} cause={item.cause}
    detail={<Money rial={r.payableAmount} size="sm" />} action={action} note={item.note ?? undefined}
    extra={r.batchId ? <details className="pending-details" onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary>مشاهدهٔ فاکتورهای این دوره</summary>
      {expanded && <PendingInvoices key={r.batchId} batch={r.batchId} />}
    </details> : null}
    info={item.tone === "info"} />;
}

function Task({ state, label, cause, note, action, detail, reference, extra, info = false }: {
  extra?: ReactNode;
  state: "completed" | "warning" | "attention" | "active" | "pending" | "unknown" | "failed";
  label: string;
  /** چرا مهم است / چرا این حالت — جملهٔ دوم زیر عنوان. */
  cause?: string | undefined;
  note?: string | undefined;
  action?: React.ReactNode;
  detail?: React.ReactNode;
  reference?: string | null | undefined;
  info?: boolean;
}) {
  return (
    <li className={`task task--${state}${info ? " task--info" : ""}`}>
      <StatusIcon state={state} />
      <span className="task-label">
        {label}
        {cause ? <span className="task-cause">{cause}</span> : null}
        {reference ? <span className="task-cause">شناسهٔ پیگیری: <Ltr>{reference}</Ltr></span> : null}
      </span>
      {detail ? <span className="task-detail">{detail}</span> : null}
      {/*
        دکمه فقط وقتی ساخته می‌شود که کاری برای انجام باشد؛ وگرنه
        یادداشت می‌گوید چرا نه. «هیچ» بدتر از یک جمله است.
      */}
      {action ? <span className="task-action">{action}</span> : note === undefined ? null : <span className="muted small task-note">{note}</span>}
      {extra}
    </li>
  );
}
