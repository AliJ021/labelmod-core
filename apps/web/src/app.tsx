const Invoices = lazy(() => import("./screens/Invoices.tsx").then(m => ({ default: m.Invoices })));
/** پوسته: ناوبری شیشه‌ای، محتوای مالی مات و دسترس‌پذیر. */
import { VisibleExcel } from "./components/ExcelExport.tsx";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { GlassFilters, Solid } from "./components/Glass.tsx";
import { TabPanels, useTabsId } from "./components/Tabs.tsx";
import { HeaderTools } from "./components/HeaderTools.tsx";
import { Icon } from "./components/Icon.tsx";
import { Dialog } from "./components/ui/Dialog.tsx";
import { PasswordDialog } from "./components/PasswordDialog.tsx";
const Dashboard = lazy(() => import("./screens/Dashboard.tsx").then(m => ({ default: m.Dashboard })));
import { Login, LockScreen, ReauthPanel } from "./screens/Login.tsx";
const Pos = lazy(() => import("./screens/Pos.tsx").then(m => ({ default: m.Pos })));
const Catalog = lazy(() => import("./screens/Catalog.tsx").then(m => ({ default: m.Catalog })));
const Crm = lazy(() => import("./screens/Crm.tsx").then(m => ({ default: m.Crm })));
const Customers = lazy(() => import("./screens/Customers.tsx").then(m => ({ default: m.Customers })));
const Reports = lazy(() => import("./screens/Reports.tsx").then(m => ({ default: m.Reports })));
const Treasury = lazy(() => import("./screens/Treasury.tsx").then(m => ({ default: m.Treasury })));
const Warehouse = lazy(() => import("./screens/Warehouse.tsx").then(m => ({ default: m.Warehouse })));
const Returns = lazy(() => import("./screens/Returns.tsx").then(m => ({ default: m.Returns })));
const SiteOrders = lazy(() => import("./screens/SiteOrders.tsx").then(m => ({ default: m.SiteOrders })));
const InstagramOrders = lazy(() => import("./screens/InstagramOrders.tsx").then(m => ({ default: m.InstagramOrders })));
const Settings = lazy(() => import("./screens/Settings.tsx").then(m => ({ default: m.Settings })));
const Personnel = lazy(() => import("./screens/Personnel.tsx").then(m => ({ default: m.Personnel })));
import { TwoFactor } from "./screens/TwoFactor.tsx";
import {
  authView,
  forgetLock,
  readLockedUser,
  rememberLock,
  session,
  type Me,
} from "./lib/session.ts";
import {
  getTheme,
  setTheme,
  type Theme,
} from "./lib/theme.ts";

import { NAV_ITEMS, ZONES, pendingZones, routeUrl, type Zone, visibleZones, zoneHeader } from "./lib/navigation.ts";
import { PageHeader } from "./components/ui/PageHeader.tsx";
import { navigate, usePathname, useUrlTab } from "./lib/use-url-state.ts";
import { useMediaQuery } from "./lib/use-media-query.ts";
import { useNavAccess } from "./lib/use-nav-access.ts";
import { SectionBoundary } from "./components/SectionBoundary.tsx";
import { Backdrop } from "./components/shell/Backdrop.tsx";
import { ShellHeader } from "./components/shell/ShellHeader.tsx";
import { ShellNav } from "./components/shell/ShellNav.tsx";
import { ShellBrand, ShellBranch, ShellTrail, ShellUser } from "./components/shell/ShellIdentity.tsx";
import { ToastProvider } from "./components/ui/Toast.tsx";

/**
 * UI Kit فقط در توسعه و در Build صریحِ آزمون/پیش‌نمایش (`VITE_LMC_UI_KIT=1`).
 * در Build تولیدی این شاخه ثابتِ `false` است و import پویا از Bundle حذف
 * می‌شود؛ CI همین را روی dist می‌سنجد. داخل پوستهٔ واردشده رندر می‌شود،
 * پس بدون نشست دیده نمی‌شود.
 */
const UI_KIT_ENABLED = import.meta.env.DEV || import.meta.env.VITE_LMC_UI_KIT === "1";
const UiKit = UI_KIT_ENABLED ? lazy(() => import("./screens/dev/UiKit.tsx").then(m => ({ default: m.UiKit }))) : null;

export function App() {
  const tabsId = useTabsId();
  const [navCollapsed, setNavCollapsed] = useState(() => {
    try { return localStorage.getItem("labelmod.nav-collapsed") === "1"; } catch { return false; }
  });
  // طرح ۱۰: صندوق جای سبد و تسویه را لازم دارد، پس آنجا منو پیش‌فرض باریک (فقط آیکون) است؛
  // ترجیح صندوق جدا ذخیره می‌شود تا باز/بستن منو در صندوق بقیهٔ صفحه‌ها را عوض نکند.
  const [posRail, setPosRail] = useState(() => {
    try { return localStorage.getItem("labelmod.nav-collapsed.pos") !== "0"; } catch { return true; }
  });
  const [homeVisit, setHomeVisit] = useState(0);
  const [zone] = useUrlTab("page", ZONES, "dashboard");
  const railed = zone === "pos" ? posRail : navCollapsed;
  const toggleNav = () => {
    const [set, key] = zone === "pos" ? [setPosRail, "labelmod.nav-collapsed.pos"] as const : [setNavCollapsed, "labelmod.nav-collapsed"] as const;
    set(previous => {
      const next = !previous;
      try { localStorage.setItem(key, next ? "1" : "0"); } catch { /* session still usable */ }
      return next;
    });
  };
  const pathname = usePathname();
  const [more, setMore] = useState(false);
  /** دکمه‌ای که برگهٔ بخش‌ها را باز کرد (☰ سربرگ یا «بیشتر» نوار پایین)؛ بستن فوکوس را به همان برمی‌گرداند. */
  const moreOpener = useRef<HTMLElement | null>(null);
  const openMore = (open: boolean, from?: HTMLElement) => { if (open) moreOpener.current = from ?? null; setMore(open); };
  const [keyboard, setKeyboard] = useState(false);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => setKeyboard(viewport.scale === 1 && viewport.height < window.innerHeight * .75);
    viewport.addEventListener("resize", update); update();
    return () => viewport.removeEventListener("resize", update);
  }, []);
  const compact = useMediaQuery("(max-width: 899px)");
  const [theme, setThemeState] = useState<Theme>("system");
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [confirmLogoutAll, setConfirmLogoutAll] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);

  const [me, setMe] = useState<Me | null>(null);
  // بی نشست کامل (ورود، قفل، ثبت اجباری عامل دوم) هیچ پرسش مجوزی فرستاده نمی‌شود:
  // درخواستی پس از قفل همان چیزی است که داشبورد هم از آن پرهیز می‌کند.
  const access = useNavAccess(me && !me.enrollmentRequired ? `${me.id}:${me.elevated}` : null);
  const [loaded, setLoaded] = useState(false);
  const [lockedUser, setLockedUser] = useState<string | null>(null);
  const [upgrading, setUpgrading] = useState(false);

  // ترجیح‌ها فقط در مرورگر خوانده می‌شوند، پس بعد از Mount.
  useEffect(() => {
    setThemeState(getTheme());
    setLockedUser(readLockedUser());
  }, []);

  /**
   * «کی هستم؟» از سرور.
   *
   * پاسخ تهی یعنی یا وارد نشده یا قفل — سرور این دو را از هم جدا
   * نمی‌کند (دلیلش در `lib/session.ts`). یادداشت محلیِ قفل تصمیم
   * می‌گیرد کدام صفحه دیده شود، و نشستِ زنده همیشه بر آن می‌چربد.
   */
  const refresh = useCallback(async () => {
    try {
      const who = await session.me();
      setMe(who);
      if (who) {
        setLoginNotice(null);
        forgetLock();
        setLockedUser(null);
      }
    } catch {
      // سرور در دسترس نیست. نشست را معتبر فرض نمی‌کنیم — فرم ورود
      // بی‌ضررترین حالت است.
      setMe(null);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function lockScreen() {
    if (!me || sessionBusy) return;
    const name = me.fullName;
    setSessionBusy(true); setSessionError(null);
    try {
      const result = await session.lock();
      if (result?.locked !== true) throw new Error("lock not confirmed");
      rememberLock(name);
      setLockedUser(name);
      setMe(null);
    } catch { setSessionError("قفل‌شدن نشست در سرور تأیید نشد. دوباره قفل را بزنید و تا تأیید، دستگاه را ترک نکنید."); }
    finally { setSessionBusy(false); }
  }

  async function signOut(scope: "current" | "all" = "current") {
    if (sessionBusy) return;
    setSessionBusy(true); setSessionError(null);
    try {
      if (scope === "all") {
        const result = await session.logoutEverywhere();
        if (!Number.isSafeInteger(result?.revoked) || result.revoked < 1) throw new Error("revocation not confirmed");
        setConfirmLogoutAll(false);
      } else {
        const result = await session.logout();
        if (result?.ok !== true) throw new Error("logout not confirmed");
      }
      setMore(false);
      forgetLock();
      setLockedUser(null);
      setMe(null);
      toDashboardAfterSessionEnd();
    } catch {
      setSessionError(scope === "all"
        ? "خروج از همهٔ دستگاه‌ها تأیید نشد. اتصال را بررسی کنید و دوباره تلاش کنید."
        : "خروج در سرور تأیید نشد. دوباره خروج را بزنید و تا تأیید، دستگاه را ترک نکنید.");
    } finally { setSessionBusy(false); }
  }

  /**
   * پس از بسته‌شدن نشست (خروج، تغییر رمز) پوسته همین حالا Unmount می‌شود و
   * پیش‌نویسی برای نگه‌داشتن نمانده؛ پس نگهبان ترک صفحه دور زده می‌شود
   * (`force`). همان کار `setZone("dashboard")`: فقط `page` حذف می‌شود.
   */
  function toDashboardAfterSessionEnd() {
    const url = new URL(window.location.href);
    url.searchParams.delete("page");
    navigate(url.href, false, true);
  }

  /** از صفحه قفل به فرم ورود — شیفت عوض شده. */
  function switchUser() {
    forgetLock();
    setLockedUser(null);
    setMe(null);
  }

  const view = authView({ loaded, me, lockedUser });

  if (view === "loading") {
    return (
      <>
        <GlassFilters />
        <Backdrop variant="auth" />
        <div className="auth-wrap">
          <p className="muted">در حال بررسی نشست…</p>
        </div>
      </>
    );
  }

  if (view === "ready" && upgrading) {
    return (
      <>
        <GlassFilters />
        <Backdrop variant="auth" />
        <ReauthPanel
          onDone={() => {
            setUpgrading(false);
            void refresh();
          }}
          onCancel={() => setUpgrading(false)}
        />
      </>
    );
  }

  if (view !== "ready") {
    return (
      <>
        <GlassFilters />
        <Backdrop variant="auth" />
        {view === "locked" && lockedUser !== null ? (
          <LockScreen
            fullName={lockedUser}
            onUnlocked={() => void refresh()}
            onSwitchUser={switchUser}
          />
        ) : (
          <>
            {loginNotice ? <p className="session-notice solid" role="status">{loginNotice}</p> : null}
            <Login onDone={() => void refresh()} />
          </>
        )}
      </>
    );
  }

  // نشست راه‌اندازی هیچ بخش دیگری را باز نمی‌کند. این نمای مستقل
  // تضمین می‌کند کاربر بدون عبور از مسیرهای مسدودشده بتواند عامل دوم
  // را ثبت کند.
  if (me?.enrollmentRequired) {
    return (
      <>
        <GlassFilters />
        <Backdrop variant="auth" />
        <main className="auth-wrap">
          <Solid className="pad auth-card">
            <h1 className="auth-title">راه‌اندازی احراز هویت دومرحله‌ای</h1>
            <p className="muted">برای دسترسی به حساب، ابتدا یک عامل دوم ثبت کنید.</p>
            <TwoFactor onEnrolled={() => void refresh()} />
            {sessionError && <p className="auth-error" role="alert">{sessionError}</p>}
            <button type="button" className="btn" onClick={() => void signOut()}>خروج</button>
          </Solid>
        </main>
      </>
    );
  }

  function switchZone(next: Zone) {
    // فوکوسِ زمان‌بندی‌شده فقط وقتی به محتوا می‌رود که کسی در این فاصله فوکوس تازه‌ای نگذاشته باشد:
    // frame دیرهنگام نباید فوکوسی را که کاربر روی زیرزبانه یا کنترل دیگری برده، پس بگیرد.
    const origin = document.activeElement;
    // از /dev/ui-kit برگشت به مسیر ریشه؛ بقیهٔ وضعیت نشانی همان useUrlTab است.
    if (!navigate(routeUrl(next), false, false, next === zone)) return;
    if (next === zone) setHomeVisit(visit => visit + 1);
    setMore(false);
    requestAnimationFrame(() => {
      const now = document.activeElement;
      if (now === origin || now === null || now === document.body) {
        document.getElementById("workspace-content")?.focus({preventScroll:true});
      }
    });
  }

  function requestLogout(scope: "current" | "all") {
    if (sessionBusy) return;
    if (scope === "current") return void signOut();
    setSessionError(null);
    setConfirmLogoutAll(true);
  }

  function cancelLogoutAll() {
    setConfirmLogoutAll(false);
    setSessionError(null);
  }

  function cycleTheme() {
    const next: Theme =
      theme === "system" ? "light" : theme === "light" ? "dark" : "system";
    setTheme(next);
    setThemeState(next);
  }


  const navItems = visibleZones(access.verdicts, zone);
  const pendingItems = pendingZones(access, zone);
  const uiKit = UiKit !== null && pathname === "/dev/ui-kit";
  const zoneHead = uiKit ? null : zoneHeader(zone);
  const trailItem = uiKit ? undefined : NAV_ITEMS.find(z => z.key === zone);

  return (
    <ToastProvider>
      <GlassFilters />
      <Backdrop variant="workspace" />

      {/* صندوق در گوشی (تصمیم مالک): نوار پایین پنهان است تا سبد و تسویه جا داشته باشند؛ منو از ☰ در دسترس است. */}
      <div className={`app workspace${railed ? " workspace--collapsed" : ""}${more ? " workspace--more" : ""}${keyboard ? " workspace--keyboard" : ""}${compact && zone === "pos" && !uiKit ? " workspace--pos-phone" : ""}`}>
        <a className="skip-content" href="#workspace-content">رفتن به محتوا</a>
        {!confirmLogoutAll && sessionError && <p className="solid pos-alert" role="alert">{sessionError}</p>}
        <ShellHeader searchKey={`${me?.id}:${me?.elevated}`}
          menu={compact && me ? <button type="button" className="icon-button shell-menu" aria-label="بازکردن منو" title="منو"
            aria-haspopup="dialog" aria-expanded={more} aria-controls="more-sheet" onClick={e => openMore(true, e.currentTarget)}><Icon name="menu" /></button> : null}
          trail={trailItem ? <ShellTrail group={trailItem.group} label={trailItem.label} /> : null} tools={me ? <HeaderTools theme={theme} onTheme={cycleTheme} onLock={() => void lockScreen()} /> : null} />

        <ShellNav top={<><ShellBrand />{me ? <ShellBranch key={me.id} /> : null}</>} bottom={me ? <ShellUser me={me} onPassword={() => setPasswordOpen(true)} onReauth={() => setUpgrading(true)} onLogout={requestLogout} /> : null} collapsed={railed} onToggle={toggleNav} id={tabsId} items={navItems} pending={pendingItems} access={access.state} onRetry={access.retry} zone={zone} onZone={switchZone} compact={compact} more={more} onMore={openMore} opener={() => moreOpener.current} />
        <main id="workspace-content" tabIndex={-1}>
        {uiKit && UiKit ? <SectionBoundary key="ui-kit"><Suspense fallback={<p className="solid pad" role="status">در حال بارگذاری UI Kit…</p>}><UiKit /></Suspense></SectionBoundary> : null}
        <SectionBoundary key={`${me?.id}:${zone}:${homeVisit}`}>
        {/* Suspense داخل پنل است، نه دور همهٔ پنل‌ها: هنگام بارگذاری یک بخش،
            هر tabpanel باید بماند تا aria-controls هیچ زبانه‌ای به شناسهٔ ناموجود اشاره نکند. */}
        <TabPanels id={tabsId} items={ZONES} value={uiKit ? null : zone} className="zone-panel"
          accessibleNameFor={item => item.key === "instagram-orders" ? "سوابق سفارش‌های قدیمی اینستاگرام" : undefined}>
        {zoneHead ? <PageHeader eyebrow={zoneHead.eyebrow} title={zoneHead.title} context={zoneHead.context} /> : null}
        <Suspense fallback={<p className="solid pad" role="status">در حال بارگذاری بخش…</p>}>
          {zone === "dashboard" ? (
            <Dashboard access={access} />
          ) : zone === "pos" ? (
            <Pos key={me?.id} actorId={me?.id ?? ""} />
          ) : zone === "invoices" ? (
            <Invoices access={access} />
          ) : zone === "returns" ? (
            <Returns />
          ) : zone === "site-orders" ? (
            <SiteOrders />
          ) : zone === "instagram-orders" ? (
            <InstagramOrders key={me?.id} actorId={me?.id ?? ""} access={access} />
          ) : zone === "catalog" ? (
            <Catalog />
          ) : zone === "purchasing" ? (
            <Warehouse />
          ) : zone === "treasury" ? (
            <Treasury access={access} />
          ) : zone === "reports" ? (
            <Reports />
          ) : zone === "crm" ? (
            <Crm />
          ) : zone === "customers" ? (
            <Customers />
          ) : zone === "personnel" ? (
            <Personnel access={access} currentUserId={me?.id ?? ""} />
          ) : (
            <Settings access={access} currentUserId={me?.id ?? ""} onOwnPassword={() => setPasswordOpen(true)} />
          )}
        </Suspense>
        </TabPanels>
        </SectionBoundary>
          {me && <VisibleExcel zone={zone} title={trailItem?.label ?? "گزارش فروشگاه"} />}
        </main>

        {confirmLogoutAll && me && <Dialog open size="sm" tone="destructive" title="خروج از همهٔ دستگاه‌ها"
          dismissible={!sessionBusy} initialFocus={dialog => dialog.querySelector("[data-cancel]")}
          onClose={cancelLogoutAll}
          description="در این دستگاه و همهٔ دستگاه‌های دیگر از حساب خود خارج می‌شوید. وضعیت شیفت صندوق تغییر نمی‌کند."
          footer={<>
            <button type="button" className="btn" data-cancel="" disabled={sessionBusy}
              onClick={cancelLogoutAll}>انصراف</button>
            <button type="button" className="btn btn--danger" disabled={sessionBusy} onClick={() => void signOut("all")}>
              {sessionBusy ? "در حال خروج…" : "تأیید خروج"}
            </button>
          </>}>
          <p>پیش از خروج، فاکتورها و تغییرات ذخیره‌نشده را در همهٔ دستگاه‌ها ذخیره کنید.</p>
          {sessionError && <p className="auth-error" role="alert">{sessionError}</p>}
        </Dialog>}
        {passwordOpen && me ? <PasswordDialog name={me.fullName} own onCancel={() => setPasswordOpen(false)} onApply={async (password, currentPassword) => {
          await session.changePassword(currentPassword, password);
          setPasswordOpen(false);
          forgetLock();
          setLockedUser(null);
          setMe(null);
          toDashboardAfterSessionEnd();
          setLoginNotice("رمز شما تغییر کرد و همهٔ نشست‌ها بسته شدند. با رمز تازه وارد شوید.");
        }} /> : null}
      </div>
    </ToastProvider>
  );
}
