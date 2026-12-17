/**
 * نظام طراحی — پوسته، ناوبری مجوزدار، داشبورد مرجع، عمل مالی ایمن و UI Kit.
 *
 * تصویرها **مرجع** بازبینی انسانی‌اند، نه مقایسهٔ پیکسلی: پایهٔ پیکسلی پیش
 * از تأیید جهت بصری معنایی ندارد (docs/DESIGN_SYSTEM.md، «رگرسیون بصری»).
 * همه با اندازهٔ واقعی نمایشگر گرفته می‌شوند، نه fullPage.
 */
import { test, expect, fontsReady, hourlyDay } from "./fixtures";
import type { Page, Route } from "@playwright/test";

const ZONE_LABELS = ["داشبورد", "صندوق", "فاکتورها", "مرجوعی و تعویض", "سفارش‌های سایت", "کالا و قیمت", "انبار و خرید", "خزانه و چک", "پیگیری مشتریان · CRM", "مشتریان", "برداشت و پاداش", "گزارش‌ها", "تنظیمات"];
const GROUPS = ["کار روزانه", "کالا و انبار", "مالی و گزارش", "اشخاص", "سامانه"];

async function noOverflow(page: Page, what: string) {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(size.scroll, `${what} must not scroll horizontally`).toBeLessThanOrEqual(size.client);
}
async function reference(page: Page, name: string) {
  await fontsReady(page);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}
const compact = (page: Page) => page.viewportSize()!.width < 900;

test("app shell renders one taxonomy: grouped sidebar or bottom bar plus grouped sheet", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "نمای کلی امروز", exact: true })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "ناوبری اصلی" });
  const list = nav.getByRole("tablist", { name: "بخش‌ها", exact: true });
  // مقصد مجوزدار فقط پس از پاسخ «allow» ساخته می‌شود؛ مدیر آزمایشی همه را دارد.
  await expect(list.getByRole("tab", { includeHidden: true })).toHaveCount(ZONE_LABELS.length);
  for (const label of ZONE_LABELS) await expect(list.getByRole("tab", { name: label, exact: true, includeHidden: true })).toHaveCount(1);
  if (!compact(page)) {
    for (const label of ZONE_LABELS) await expect(list.getByRole("tab", { name: label, exact: true })).toBeVisible();
    for (const group of GROUPS) await expect(nav.getByText(group, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "بخش‌های بیشتر" })).toBeHidden();
  } else {
    // تصمیم مالک (بازبینی بصری ۱): چهار مقصد + «بیشتر»؛ گزارش‌ها در برگه است.
    expect(await list.getByRole("tab").allInnerTexts()).toEqual(["داشبورد", "صندوق", "فاکتورها", "کالا و قیمت"]);
    for (const group of GROUPS) await expect(nav.getByText(group, { exact: true })).toBeHidden();
    const more = page.getByRole("button", { name: "بخش‌های بیشتر", exact: true });
    for (const target of [...await list.getByRole("tab").all(), more]) {
      const box = (await target.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44); expect(box.width).toBeGreaterThanOrEqual(44);
    }
    await reference(page, "shell-bottom-bar");
    await more.click();
    // برگهٔ «بیشتر» مودال است (F-110-04): dialog با نام، مقصدها پیوند با aria-current.
    const sheet = page.getByRole("dialog", { name: "همهٔ بخش‌ها" });
    await expect(sheet).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    for (const label of ZONE_LABELS) await expect(sheet.getByRole("link", { name: label, exact: true })).toBeVisible();
    for (const group of GROUPS) await expect(sheet.getByRole("heading", { name: group, exact: true })).toBeVisible();
    await expect(sheet.getByRole("link", { name: "داشبورد", exact: true })).toHaveAttribute("aria-current", "page");
    // هندسه پس از پایان واقعی انیمیشن ورود (transform)، نه پس از زمان دلخواه.
    await sheet.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)).then(() => undefined));
    const box = (await sheet.boundingBox())!, viewport = page.viewportSize()!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
    // ردیف فشرده، نه کارت: روی گوشی یک ستون؛ روی تبلت حداکثر دو ستون.
    // اشاره‌گر از روی ردیف‌ها کنار می‌رود تا حالت hover با «پرشدن کارت» اشتباه نشود.
    await page.mouse.move(1, 1);
    const measure = () => sheet.getByRole("link").evaluateAll(links => links.map(t => {
      const r = t.getBoundingClientRect(), css = getComputedStyle(t);
      return { x: Math.round(r.x), w: Math.round(r.width), h: r.height, bg: css.backgroundColor, selected: t.getAttribute("aria-current") === "page" };
    }));
    // گذار رنگ hover کوتاه است؛ منتظر پایانش می‌مانیم، نه یک زمان دلخواه.
    await expect.poll(async () => (await measure()).filter(r => !r.selected).every(r => r.bg === "rgba(0, 0, 0, 0)"),
      { message: "unselected rows carry no card fill" }).toBe(true);
    const rows = await measure();
    expect(rows).toHaveLength(ZONE_LABELS.length);
    const columns = new Set(rows.map(r => r.x)).size;
    expect(columns, "More sheet columns").toBeLessThanOrEqual(viewport.width < 560 ? 1 : 2);
    for (const row of rows) {
      expect(row.h, "compact destination row").toBeLessThanOrEqual(52);
      expect(row.h, "destination row stays a touch target").toBeGreaterThanOrEqual(44);
    }
    await noOverflow(page, "open navigation sheet");
    await reference(page, "shell-more-sheet");
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(page.getByRole("button", { name: "بخش‌های بیشتر", exact: true })).toBeFocused();
    await expect(list.getByRole("tab", { name: "تنظیمات", exact: true })).toBeHidden();
  }
  for (const tab of await list.getByRole("tab").all()) {
    expect(await tab.locator("svg").count(), "each destination has its functional icon").toBe(1);
    expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await noOverflow(page, "shell");
  await reference(page, "shell");
});

test("page content always ends above the phone bottom bar, which stays legible", async ({ page }) => {
  // نوار پایین فقط زیر ۹۰۰ پیکسل است؛ پروژهٔ دسکتاپ همین را در نمایشگر گوشی می‌سنجد، نه Skip.
  if (!compact(page)) await page.setViewportSize({ width: 390, height: 844 });
  // فاصلهٔ پایان محتوا تا لبهٔ نوار، پس از رفتن به ته صفحه. قلم و چیدمان ممکن است
  // پس از نمایش پنل هنوز جا بیفتند، پس اندازه‌گیری تا پایدارشدن تکرار می‌شود.
  const clearance = async (what: string) => {
    await expect.poll(() => page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      return document.querySelector(".workspace-nav")!.getBoundingClientRect().top
        - document.querySelector("main#workspace-content")!.getBoundingClientRect().bottom;
    }), { message: `${what}: last content ends at least 8px above the bottom bar` }).toBeGreaterThanOrEqual(8);
  };
  await page.goto("/");
  await expect(page.getByRole("figure", { name: "فروش تجمعی امروز (تومان)" })).toBeVisible();
  await clearance("dashboard");
  const alpha = await page.locator(".workspace-nav").evaluate(el => {
    const m = getComputedStyle(el).backgroundColor.match(/rgba?\(([^)]+)\)|color\(srgb ([^)]+)\)/);
    const parts = (m?.[1] ?? m?.[2] ?? "").split(/[ ,/]+/).filter(Boolean).map(Number);
    return parts.length >= 4 ? parts[3]! : 1;
  });
  expect(alpha, "bottom bar surface is clear enough that content does not compete through it").toBeGreaterThanOrEqual(0.85);
  await page.goto("/dev/ui-kit");
  const tabs = page.getByRole("tablist", { name: "بخش‌های UI Kit" });
  for (const name of ["عدد و متن", "جدول و نمودار", "حالت‌ها"]) {
    await tabs.getByRole("tab", { name, exact: true }).click();
    await expect(page.getByRole("tabpanel", { name })).toBeVisible();
    await clearance(`UI kit ${name}`);
  }
});

test("phone header is one compact row; search is a trigger that expands in place", async ({ page }) => {
  // سربرگ فشرده فقط زیر ۵۶۰ پیکسل است؛ پروژهٔ پهن‌تر همین را در نمایشگر گوشی می‌سنجد.
  if (page.viewportSize()!.width >= 560) await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "نمای کلی امروز", exact: true })).toBeVisible();
  const header = page.locator(".workspace-header");
  expect((await header.boundingBox())!.height, "shell chrome stays one touch-row tall").toBeLessThanOrEqual(64);
  const search = page.getByRole("searchbox", { name: "پیداکردن بخش یا ابزار" });
  const idle = (await search.boundingBox())!;
  expect(idle.width).toBeGreaterThanOrEqual(44); expect(idle.height).toBeGreaterThanOrEqual(44);
  expect(idle.width, "search is a compact trigger at rest").toBeLessThanOrEqual(48);
  await search.click();
  await expect.poll(async () => (await search.boundingBox())!.width, { message: "search expands across the header" }).toBeGreaterThan(page.viewportSize()!.width * 0.6);
  await search.fill("بارکد");
  await page.locator("main#workspace-content").focus();
  expect((await search.boundingBox())!.width, "a query in progress keeps the field open").toBeGreaterThan(page.viewportSize()!.width * 0.6);
  await search.fill("");
  await page.locator("main#workspace-content").focus();
  await expect.poll(async () => (await search.boundingBox())!.width).toBeLessThanOrEqual(48);
  await noOverflow(page, "phone header");
});

test("UI kit category tabs scroll in place with logical RTL edge cues and keep the active tab visible", async ({ page }) => {
  // ردیف فقط در عرض باریک سرریز می‌کند؛ پروژهٔ پهن همین را در نمایشگر گوشی می‌سنجد، نه Skip.
  if (page.viewportSize()!.width >= 560) await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/dev/ui-kit");
  const tabs = page.getByRole("tablist", { name: "بخش‌های UI Kit" });
  await expect(tabs).toBeVisible();
  const state = () => tabs.evaluate(el => ({ overflow: el.scrollWidth > el.clientWidth + 1, start: el.hasAttribute("data-more-start"), end: el.hasAttribute("data-more-end"), wrap: getComputedStyle(el).flexWrap }));
  const placement = (name: string) => tabs.evaluate((el, label) => {
    const tab = [...el.querySelectorAll("[role=tab]")].find(t => t.textContent === label)!.getBoundingClientRect();
    const view = el.getBoundingClientRect();
    return { inside: tab.left >= view.left - 1 && tab.right <= view.right + 1, offset: Math.round((tab.left + tab.right) / 2 - (view.left + view.right) / 2) };
  }, name);
  const labels = await tabs.getByRole("tab").allInnerTexts();
  const first = labels[0]!, middle = labels[Math.floor(labels.length / 2)]!, last = labels.at(-1)!;
  const initial = await state();
  expect(initial.wrap, "one row, never a wrapped tab cloud").toBe("nowrap");
  expect(initial.overflow, "375px is narrow enough to overflow").toBe(true);
  // آغاز منطقی (سمت راست در RTL): چیزی پیش از نخستین زبانه پنهان نیست.
  expect(initial.start, "nothing hidden before the first tab").toBe(false);
  expect(initial.end, "hidden tabs past the logical end are cued").toBe(true);
  expect((await placement(first)).inside).toBe(true);
  expect((await placement(last)).inside, "last tab starts hidden past the edge").toBe(false);
  // میانه: زبانه وسط می‌نشیند و هر دو لبه نشانه دارند.
  await tabs.getByRole("tab", { name: middle, exact: true }).click();
  await expect.poll(async () => Math.abs((await placement(middle)).offset), { message: "middle tab centred" }).toBeLessThanOrEqual(2);
  await expect.poll(state).toMatchObject({ start: true, end: true });
  // پایان منطقی: آخرین زبانه کامل دیده می‌شود؛ فقط نشانهٔ آغاز می‌ماند.
  await tabs.getByRole("tab", { name: last, exact: true }).click();
  await expect.poll(async () => (await placement(last)).inside, { message: "active tab scrolled into view" }).toBe(true);
  await expect.poll(state).toMatchObject({ start: true, end: false });
  // برگشت به آغاز، از راه کیبورد RTL: Home و فعال‌سازی.
  await tabs.getByRole("tab", { name: last, exact: true }).press("Home");
  await expect(tabs.getByRole("tab", { name: first, exact: true })).toBeFocused();
  await expect.poll(async () => (await placement(first)).inside).toBe(true);
  await page.keyboard.press("Enter");
  await expect.poll(state).toMatchObject({ start: false, end: true });
  // محوشدگی سمت درست: در RTL آغاز راست است، پس نشانهٔ پایان محو چپ است.
  expect(await tabs.evaluate(el => getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage)).toContain("to right");
  await noOverflow(page, "UI kit tabs");
});

test("the same tab strip in LTR cues its logical edges on the other side", async ({ page }) => {
  // تنها ردیف LTR آزمایشی؛ ثابت می‌کند نشانه‌ها منطقی‌اند نه فرضِ RTL.
  if (page.viewportSize()!.width >= 560) await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/dev/ui-kit");
  const tabs = page.getByRole("tablist", { name: "بخش‌های UI Kit" });
  await expect(tabs).toBeVisible();
  await tabs.evaluate(el => { el.setAttribute("dir", "ltr"); el.scrollLeft = 0; el.dispatchEvent(new Event("scroll")); });
  const state = () => tabs.evaluate(el => ({ start: el.hasAttribute("data-more-start"), end: el.hasAttribute("data-more-end"), mask: getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage }));
  await expect.poll(state).toMatchObject({ start: false, end: true });
  // LTR: پایان سمت راست است، پس محوشدگی از راست (گرادیان به سمت چپ).
  expect((await state()).mask).toContain("to left");
  await tabs.evaluate(el => { el.scrollLeft = el.scrollWidth; el.dispatchEvent(new Event("scroll")); });
  await expect.poll(state).toMatchObject({ start: true, end: false });
  expect((await state()).mask).toContain("to right");
  await tabs.evaluate(el => { el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2; el.dispatchEvent(new Event("scroll")); });
  await expect.poll(state).toMatchObject({ start: true, end: true });
  await noOverflow(page, "LTR tab strip");
});

test("navigation hides server-denied destinations but keeps the open section and personal settings", async ({ page, api }) => {
  const denied = new Set(["treasury.manage", "customer.manage", "report.view"]);
  api.handlers.set("GET /auth/can", async (route: Route, url: URL) => {
    const verdict = denied.has(url.searchParams.get("operation") ?? "") ? "deny" : "allow";
    await route.fulfill({ json: { verdict, approver: null, reason: "" } });
  });
  await page.goto("/");
  const list = page.getByRole("tablist", { name: "بخش‌ها", exact: true });
  // پاسخ‌ها رسیده‌اند (مقصد مجاز ساخته شد)؛ نبودِ ردشده‌ها دیگر به‌خاطر «در حال بررسی» نیست.
  await expect(list.getByRole("tab", { name: "صندوق", includeHidden: true })).toHaveCount(1);
  await expect(list.locator(".tab-pending")).toHaveCount(0);
  await expect(list.getByRole("tab", { name: "خزانه و چک", includeHidden: true })).toHaveCount(0);
  await expect(list.getByRole("tab", { name: "مشتریان", exact:true, includeHidden: true })).toHaveCount(0);
  await expect(list.getByRole("tab", { name: "گزارش‌ها", includeHidden: true })).toHaveCount(0);
  // PIN و ورود دومرحله‌ای شخصی در تنظیمات‌اند؛ داشبورد امروز برای همه باز است.
  await expect(list.getByRole("tab", { name: "تنظیمات", includeHidden: true })).toHaveCount(1);
  await expect(list.getByRole("tab", { name: "داشبورد", includeHidden: true })).toHaveCount(1);
  // سرور دروازه است: نشانی مستقیم هنوز بخش را باز می‌کند و زبانه‌اش دیده می‌شود.
  const beforeTreasury = api.calls.length;
  await page.goto("/?page=treasury");
  await expect(list.getByRole("tab", { name: "خزانه و چک", includeHidden: true })).toHaveAttribute("aria-selected", "true");
  // بخش خزانه خودش داده می‌خواند؛ WebKit درخواستی را که ناوبری بعدی وسط راه قطع کند
  // «خطای مرورگر» گزارش می‌دهد. پیش از ترک صفحه، بارگذاری خزانه تمام می‌شود.
  // زنجیرهٔ خزانه پس از پاسخ همهٔ پرسش‌های مجوز ناوبری شروع می‌شود و ترتیبی است؛ «networkidle» به‌تنهایی
  // می‌تواند در فاصلهٔ میان آخرین پاسخ مجوز و شروع زنجیره برقرار شود (WebKit زیر بار CI، PR198). پس حلقهٔ
  // آخر زنجیره (تأمین‌کنندگان) دیده می‌شود و بعد آرامش شبکه.
  await expect.poll(() => api.calls.slice(beforeTreasury).includes("GET /suppliers"), { message: "treasury load chain reached its last request" }).toBe(true);
  await api.settled();
  // سرور روند ساعتی را نداد (۴۰۳): نمودار ساخته نمی‌شود — نه صفر، نه خطا — و کارت‌ها
  // زبانه نمی‌شوند، چون پنلی برای نشان‌دادن نیست.
  api.handlers.set("GET /reports/daily/hourly", async route => { await route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "اجازه ندارید" } } }); });
  await page.goto("/");
  await expect(page.getByRole("region", { name: "پیگیری ثبت حسابداری فروش" })).toBeVisible();
  await expect(page.getByRole("region", { name: "فروش", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "روند فروش ساعتی" })).toHaveCount(0);
  await expect(page.getByRole("tablist", { name: "شاخص‌های امروز" })).toHaveCount(0);
});

test("slash and Ctrl+K focus global search, never while typing", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "نمای کلی امروز", exact: true })).toBeVisible();
  const search = page.getByRole("searchbox", { name: "پیداکردن بخش یا ابزار" });
  await page.locator("main#workspace-content").focus();
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await search.fill("کالا/قیمت");
  await expect(search).toHaveValue("کالا/قیمت");
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await page.locator("main#workspace-content").focus();
  await page.keyboard.press("Control+k");
  await expect(search).toBeFocused();
});

const unpostedRow = { branchId: "b1", invoiceCount: 12, payableAmount: "12340000", cogsAmount: "9000000" };

test("dashboard reference: Jalali date, human channel labels, three labelled KPIs and real hourly data", async ({ page, api }) => {
  api.defaults["GET /posting-batches/unposted"] = { rows: [
    { ...unpostedRow, batchId: "p1", batchKind: "shift", channel: "pos", businessDate: "2026-09-16" },
    { ...unpostedRow, batchId: "p2", batchKind: "channel_day", channel: "web", businessDate: "2026-09-15" },
  ] };
  // سرور کانال‌ها را در SQL جمع می‌کند (۵٬۰۰۰٬۰۰۰ صندوق + ۱٬۵۰۰٬۰۰۰ سایت در ساعت ۱۸).
  api.defaults["GET /reports/daily/hourly"] = hourlyDay({
    11: { salesAmount: "2000000", receivedAmount: "2000000", profitAmount: "800000", invoiceCount: 2, paymentCount: 2 },
    18: { salesAmount: "6500000", receivedAmount: "6500000", profitAmount: "2600000", invoiceCount: 5, paymentCount: 5 },
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "نمای کلی امروز", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByText("۲۵ شهریور ۱۴۰۵", { exact: false }).first()).toBeVisible();
  for (const label of ["فروش", "وجه دریافتی", "سود"]) await expect(page.getByRole("tab", { name: label, exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "فروش", exact: true })).toContainText("1٬234٬000");
  // پیگیری ثبت حسابداری فروش بسته است و شمار واقعی را در خلاصه می‌گوید.
  await expect(page.locator(".attention-disclosure > summary")).toContainText("۱ مورد نیازمند بررسی");
  await page.locator(".attention-disclosure > summary").click();
  await expect(page.getByText("۱۲ فاکتور سایت در ۲۴ شهریور ۱۴۰۵ هنوز به دفتر نرفته")).toBeVisible();
  await expect(page.getByText("۱۲ فاکتور صندوق در ۲۵ شهریور ۱۴۰۵ هنوز به دفتر نرفته")).toBeVisible();
  expect(await page.locator("main").innerText(), "raw channel codes never reach the user").not.toMatch(/\b(pos|web)\b/);
  // پیش‌فرض طرح ۱۰: «تا این لحظه» — تجمعی سرور؛ ۲٬۰۰۰٬۰۰۰ + ۶٬۵۰۰٬۰۰۰ ریال = ۸۵۰٬۰۰۰ تومان = کارت.
  const chart = page.getByRole("figure", { name: "فروش تجمعی امروز (تومان)" });
  await expect(chart).toBeVisible();
  await expect(chart).toContainText("تا این لحظه: 850٬000 تومان");
  // خط دیروز از `comparison` سرور: ۹٬۰۰۰٬۰۰۰ ریال تا همین لحظهٔ دیروز.
  await expect(chart).toContainText("همین لحظهٔ دیروز: 900٬000 تومان");
  await expect(chart.getByRole("row", { includeHidden: true })).toHaveCount(16);
  // «هر ساعت» همچنان گزینهٔ دوم است و همان دادهٔ ساعتی را جدا نشان می‌دهد.
  await page.locator(".today [role=tabpanel]").getByRole("radio", { name: "هر ساعت", exact: true }).check();
  const perHour = page.getByRole("figure", { name: "فروش هر ساعت (تومان)" });
  // ۶٬۵۰۰٬۰۰۰ ریال = ۶۵۰٬۰۰۰ تومان.
  await expect(perHour).toContainText("بیشترین فروش: ساعت ۱۸ با 650٬000 تومان");
  await expect(perHour.getByRole("row", { includeHidden: true })).toHaveCount(16);
  await expect(page.locator("main .glass")).toHaveCount(0);
  await noOverflow(page, "dashboard");
  await reference(page, "dashboard");
});

async function openClose(page: Page) {
  await page.goto("/");
  await page.locator(".attention-disclosure > summary").click();
  await page.getByRole("button", { name: "بستن دوره", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /بستن دورهٔ سایت/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("1٬234٬000");
  await expect(dialog).toContainText("فقط با سند معکوس");
  return dialog;
}

test("safe financial action: confirmation, locked pending state and a verified success", async ({ page, api }) => {
  let rows = [{ ...unpostedRow, batchId: "p2", batchKind: "channel_day", channel: "web", businessDate: "2026-09-15" }];
  api.handlers.set("GET /posting-batches/unposted", async route => { await route.fulfill({ json: { rows } }); });
  let pending: Route | undefined;
  const posts: unknown[] = [];
  api.handlers.set("POST /posting-batches/close-channel-day", async route => { posts.push(route.request().postDataJSON()); pending = route; });
  const dialog = await openClose(page);
  expect(posts, "opening the confirmation never posts").toHaveLength(0);
  await reference(page, "safe-action-confirm");
  await dialog.getByRole("button", { name: "بستن دوره و ثبت در دفتر" }).click();
  await expect.poll(() => !!pending).toBe(true);
  await expect(dialog.getByRole("button", { name: "در حال بستن…" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "انصراف" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog, "a pending financial action cannot be dismissed").toBeVisible();
  rows = [];
  await pending!.fulfill({ json: { batchId: "p2", saleEntry: "e1", cogsEntry: "e2", replayed: false } });
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "بسته شد" })).toContainText("دورهٔ سایت در ۲۴ شهریور ۱۴۰۵ بسته شد.");
  expect(posts).toEqual([{ branchId: "b1", channel: "web", date: "2026-09-15" }]);
  await expect(page.getByText("همه درآمدها به دفتر رفته‌اند")).toBeVisible();
});

test("unknown financial result offers status verification, never a blind resend", async ({ page, api }) => {
  const row = { ...unpostedRow, batchId: "p2", batchKind: "channel_day", channel: "web", businessDate: "2026-09-15" };
  api.defaults["GET /posting-batches/unposted"] = { rows: [row] };
  let posts = 0;
  api.handlers.set("POST /posting-batches/close-channel-day", async route => { posts++; await route.abort("connectionreset"); });
  const dialog = await openClose(page);
  await dialog.getByRole("button", { name: "بستن دوره و ثبت در دفتر" }).click();
  await expect(dialog.getByRole("alert")).toContainText("نتیجه نامعلوم");
  await expect(dialog.getByRole("button", { name: "بستن دوره و ثبت در دفتر" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "بررسی وضعیت" })).toBeVisible();
  await reference(page, "safe-action-unknown");
  // بستن پنجره وضعیت را نامعلوم نگه می‌دارد؛ دکمهٔ سطر دیگر «اجرا» نیست.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "نتیجه نامعلوم؛ بررسی وضعیت" })).toBeVisible();
  await expect(page.getByRole("button", { name: "بستن دوره", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "نتیجه نامعلوم؛ بررسی وضعیت" }).click();
  await dialog.getByRole("button", { name: "بررسی وضعیت" }).click();
  // سرور می‌گوید دوره هنوز باز است: حالا تأیید با وضعیت معلوم مجاز است.
  await expect(dialog.getByRole("status")).toContainText("انجام نشده");
  await expect(dialog.getByRole("button", { name: "بستن دوره و ثبت در دفتر" })).toBeEnabled();
  expect(posts, "verification never re-sends the action").toBe(1);
});

test("UI kit shows every primitive section in both themes without overflow and honours reduced motion", async ({ page }) => {
  await page.goto("/dev/ui-kit");
  await expect(page.getByRole("heading", { name: "UI Kit لیبل مد", level: 1 })).toBeVisible();
  const sections = page.getByRole("tablist", { name: "بخش‌های UI Kit" });
  const names = await sections.getByRole("tab").allInnerTexts();
  expect(names.length).toBe(9);
  for (const name of names) {
    await sections.getByRole("tab", { name, exact: true }).click();
    await expect(page.getByRole("tabpanel", { name })).toBeVisible();
    await noOverflow(page, `UI kit ${name}`);
  }
  await sections.getByRole("tab", { name: "پایه", exact: true }).click();
  await reference(page, "ui-kit-foundation");
  await sections.getByRole("tab", { name: "عدد و متن", exact: true }).click();
  await reference(page, "ui-kit-numbers");
  await sections.getByRole("tab", { name: "جدول و نمودار", exact: true }).click();
  await expect(page.getByRole("region", { name: "فاکتورهای نمونه" })).toBeVisible();
  await reference(page, "ui-kit-data");
  await sections.getByRole("tab", { name: "لایه‌ها و عمل مالی", exact: true }).click();
  const opener = page.getByRole("button", { name: "باز کردن Dialog" });
  await opener.click();
  await expect(page.getByRole("dialog", { name: "تغییر شعبهٔ پیش‌فرض" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(opener, "dialog returns focus to its opener").toBeFocused();
  const sheetOpener = page.getByRole("button", { name: "باز کردن Sheet", exact: true });
  await sheetOpener.click();
  const sampleSheet = page.getByRole("dialog", { name: "فیلترهای فاکتور" });
  await expect(sampleSheet).toBeVisible();
  await sampleSheet.getByRole("button", { name: "بستن", exact: true }).click();
  await expect(sheetOpener, "sheet returns focus to its opener").toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await sections.getByRole("tab", { name: "حرکت و جلوه", exact: true }).click();
  await expect(page.locator(".kit-motion.m-rise").first()).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("button", { name: "پخش دوباره" }).click();
  await expect(page.locator(".kit-motion.m-rise").first()).not.toHaveCSS("animation-name", "none");
  // تم مخالف همان صفحه: هر دو تم در هر پروژه دیده می‌شوند.
  await sections.getByRole("tab", { name: "پایه", exact: true }).click();
  const scheme = test.info().project.use.colorScheme;
  await page.getByRole("radio", { name: scheme === "dark" ? "روشن" : "تیره", exact: true }).check({ force: true });
  await expect(page.locator("html")).toHaveAttribute("data-theme", scheme === "dark" ? "light" : "dark");
  await noOverflow(page, "UI kit opposite theme");
  await reference(page, "ui-kit-opposite-theme");
});

test("reference screens: login, settings and reports keep the new shell without overflow", async ({ page, api }) => {
  for (const [url, heading, name] of [
    ["/?page=settings", "بخش تنظیمات", "settings"],
    ["/?page=reports", "گزارش‌ها", "reports"],
  ] as const) {
    await page.goto(url);
    await expect(page.locator(".settings-nav, [role=tablist][aria-label='" + heading + "']").first()).toBeVisible();
    // Capture the loaded report, not just its shell, before navigating to login.
    if (name === "reports") await expect(page.getByText("در این بازه فروشی ثبت نشده است.", { exact: true })).toBeVisible();
    await noOverflow(page, name);
    await reference(page, name);
  }
  api.handlers.set("GET /auth/me", async route => { await route.fulfill({ status: 401, json: { error: { code: "no_session", message: "وارد نشده‌اید" } } }); });
  await page.goto("/");
  await expect(page.getByLabel("نام کاربری", { exact: true })).toBeVisible();
  await noOverflow(page, "login");
  await reference(page, "login");
});
