/**
 * WP4 دستهٔ ۶ — فهرست مشتریان مثل طرح ۱۰.
 *
 * ستون‌ها: مشتری (موبایل پوشیده زیر نام)، از، ماندهٔ دفتر (طلب)، اعتبار نزد ما، پیامک بازاریابی، و سطر جمع.
 * طلب و اعتبار از سرور و جدا؛ صفر «—»؛ ستون نیامده «نامعلوم»، نه صفر؛ جمع از پاسخ سرور، نه جمع مرورگر.
 * «اثر ثبت‌نشدهٔ امروز» V10 تعریف مالی تازه است و تا تصمیم مالک ساخته نمی‌شود.
 */
import { test, expect, customer } from "./fixtures";
import type { Customer } from "../src/lib/people";

const row = (id: string, over: Partial<Customer>): Customer => ({ ...customer, id, ...over });
const ROWS: Customer[] = [
  row("c1", { fullName: "سارا احمدی", mobile: "09121234821", createdAt: "2025-01-21T08:00:00Z", consentMarketing: true, ledgerOwed: "21500000", ledgerCredit: "0", ledgerUnposted: "-10000000" }),
  row("c2", { fullName: "علی رضایی", mobile: "09351237777", createdAt: "2025-06-08T08:00:00Z", consentMarketing: false, ledgerOwed: "0", ledgerCredit: "3200000", ledgerUnposted: "0" }),
  row("c3", { fullName: "مریم توکلی", mobile: "09121235566", createdAt: "2025-11-28T08:00:00Z", consentMarketing: true, ledgerOwed: "0", ledgerCredit: "0", ledgerUnposted: "17700000", status: "blocked" }),
];

test.describe("فهرست مشتریان (طرح ۱۰)", () => {
  test("receivable and credit apart from the server, masked mobile, total row from the server", async ({ page, api }) => {
    // جمع عمداً با جمع ردیف‌ها فرق دارد: صفحه باید عدد سرور را نشان دهد، نه جمع خودش را.
    api.defaults["GET /customers"] = { customers: ROWS, totals: { owed: "99900000", credit: "3200000", unposted: "7700000" } };
    await page.goto("/?page=customers");
    const table = page.getByRole("table", { name: "فهرست مشتریان؛ مبلغ‌ها به تومان" });
    await expect(table).toBeVisible();
    expect((await table.locator("thead th").allInnerTexts()).map(h => h.trim()))
      .toEqual(["مشتری", "از", "ماندهٔ دفتر (طلب)", "اعتبار نزد ما", "ثبت‌نشده (موقت)", "پیامک بازاریابی", "کنش‌ها"]);
    const cells = (name: string) => table.locator("tbody tr").filter({ hasText: name }).locator("td");

    const sara = cells("سارا احمدی");
    await expect(sara.nth(0)).toContainText("0912 *** 4821");
    await expect(sara.nth(0)).not.toContainText("09121234821");
    await expect(sara.nth(2)).toContainText("2٬150٬000");
    await expect(sara.nth(3)).toHaveText("—");
    await expect(sara.nth(4)).toContainText("−1٬000٬000");
    await expect(sara.nth(5)).toContainText("روشن");

    const ali = cells("علی رضایی");
    await expect(ali.nth(2)).toHaveText("—");
    await expect(ali.nth(3)).toContainText("320٬000");
    await expect(ali.nth(3)).not.toContainText("−");
    await expect(ali.nth(4)).toHaveText("—");
    await expect(ali.nth(5)).toContainText("خاموش");

    await expect(cells("مریم توکلی").nth(0)).toContainText("مسدود");
    await expect(cells("مریم توکلی").nth(4)).toContainText("+");
    await expect(cells("مریم توکلی").nth(4)).toContainText("1٬770٬000");

    const foot = table.locator("tfoot tr");
    await expect(foot).toContainText("جمع");
    await expect(foot).toContainText("9٬990٬000");
    await expect(foot).toContainText("320٬000");
    await expect(foot).toContainText("770٬000");
    // یادداشت درست: دریافت نسیهٔ قبلی از خزانه در «وجه دریافتی» داشبورد نیست (اصلاح ۲۰۲۶/۱۱/۰۷).
    await expect(page.getByText("در «وجه دریافتی» داشبورد نیست", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });

  test("an older response without ledger columns or totals shows unknown, never zero", async ({ page, api }) => {
    api.defaults["GET /customers"] = { customers: [customer] };
    await page.goto("/?page=customers");
    const table = page.getByRole("table", { name: "فهرست مشتریان؛ مبلغ‌ها به تومان" });
    const tds = table.locator("tbody tr").first().locator("td");
    await expect(tds.nth(2)).toContainText("نامعلوم");
    await expect(tds.nth(3)).toContainText("نامعلوم");
    await expect(tds.nth(4)).toContainText("نامعلوم");
    await expect(table.locator("tfoot")).toHaveCount(0);
  });

  test("the row action still opens the customer file", async ({ page, api }) => {
    api.defaults["GET /customers"] = { customers: ROWS, totals: { owed: "21500000", credit: "3200000" } };
    api.defaults["GET /customers/c1"] = { customer: ROWS[0], invoices: Array.from({ length: 15 }, (_, i) => ({
      id: "invoice-" + i, number: String(2500 + i), occurredAt: "2026-09-10T12:00:00Z", channel: "instagram",
      netAmount: "235000000", paidAmount: "235000000", status: i ? "finalized" : "partially_returned",
    })) };
    // پرونده اندازه‌های مشتری را هم می‌خواند؛ پاسخ ماک شده تا آزمون پیش از رسیدنشان تمام نشود.
    api.defaults["GET /measure-keys"] = { keys: [] };
    api.defaults["GET /customers/c1/measures"] = { measures: [] };
    await page.goto("/?page=customers");
    await page.getByRole("table", { name: "فهرست مشتریان؛ مبلغ‌ها به تومان" }).locator("tbody tr").first().getByRole("button", { name: "پرونده" }).click();
    await expect(page.getByRole("heading", { name: /سارا احمدی/ }).last()).toBeVisible();
    await expect.poll(() => api.calls).toContain("GET /customers/c1/measures");
    expect(api.calls).toContain("GET /customers/c1");
    const history = page.locator(".record-grid");
    await expect(history.locator("tbody tr")).toHaveCount(15);
    await expect(history.locator("tr").last()).toContainText("قطعی");
    await expect(history).toContainText("مرجوعی جزئی");
    await expect(history.locator("tr").last()).toContainText("اینستاگرام");
    expect(await history.evaluate(el => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
  });

  test("the third card shows the unposted effect from the server; an older response without it shows no third card", async ({ page, api }) => {
    const { opsBody } = await import("./fixtures");
    api.defaults["GET /dashboard/operations"] = opsBody({ receivables: { state: "ready", owed: { count: 4, amount: "55500000" },
      credit: { count: 1, amount: "3200000" }, unposted: { count: 2, amount: "7700000" } } });
    await page.goto("/?page=customers");
    const row = page.getByRole("region", { name: "طلب و اعتبار مشتریان" });
    await expect(row.getByRole("region", { name: "اثر ثبت‌نشده" })).toContainText("770٬000");
    await expect(row.getByRole("region", { name: "اثر ثبت‌نشده" })).toContainText("پس از بستن دوره به طلب می‌رود");
    api.defaults["GET /dashboard/operations"] = opsBody({ receivables: { state: "ready", owed: { count: 4, amount: "55500000" }, credit: { count: 1, amount: "3200000" } } });
    await page.reload();
    await expect(row.getByRole("region", { name: "طلب از مشتریان" })).toBeVisible();
    await expect(row.getByRole("region", { name: "اثر ثبت‌نشده" })).toHaveCount(0);
  });

  test("no credit sales: the unposted column and card hide only when the server confirms zero", async ({ page, api }) => {
    const { opsBody } = await import("./fixtures");
    const zero = ROWS.map((r) => ({ ...r, ledgerUnposted: "0" }));
    api.defaults["GET /customers"] = { customers: zero, totals: { owed: "21500000", credit: "3200000", unposted: "0" } };
    api.defaults["GET /dashboard/operations"] = opsBody({ receivables: { state: "ready", owed: { count: 1, amount: "21500000" },
      credit: { count: 1, amount: "3200000" }, unposted: { count: 0, amount: "0" } } });
    await page.goto("/?page=customers");
    const table = page.getByRole("table", { name: "فهرست مشتریان؛ مبلغ‌ها به تومان" });
    await expect(table.locator("tbody tr").first()).toBeVisible();
    expect((await table.locator("thead th").allInnerTexts()).map(h => h.trim())).not.toContain("ثبت‌نشده (موقت)");
    await expect(page.getByRole("region", { name: "طلب از مشتریان" })).toBeVisible();
    await expect(page.getByRole("region", { name: "اثر ثبت‌نشده" })).toHaveCount(0);

    // مثبت و منفی جمع را صفر می‌کنند: ستون می‌ماند، چون ردیف‌ها صفر نیستند.
    api.defaults["GET /customers"] = { customers: [{ ...zero[0]!, ledgerUnposted: "500000" }, { ...zero[1]!, ledgerUnposted: "-500000" }],
      totals: { owed: "21500000", credit: "3200000", unposted: "0" } };
    await page.reload();
    await expect(table.locator("tbody tr").first()).toBeVisible();
    expect((await table.locator("thead th").allInnerTexts()).map(h => h.trim())).toContain("ثبت‌نشده (موقت)");

    // ردیف بی‌مقدار (پاسخ قدیمی‌تر): ستون می‌ماند و «نامعلوم» نشان می‌دهد، نه صفر.
    api.defaults["GET /customers"] = { customers: [{ ...zero[0]!, ledgerUnposted: undefined }], totals: { owed: "21500000", credit: "3200000", unposted: "0" } };
    await page.reload();
    await expect(table.locator("tbody tr").first().locator("td").nth(4)).toContainText("نامعلوم");
  });
});

test("عنوان مشتری شمارش کل و فیلتر سمت سرور دارد",async ({page,api})=>{
  const seen:string[]=[];
  api.handlers.set("GET /customers",async(route,url)=>{
    seen.push(url.searchParams.get("title") ?? "all");
    await route.fulfill({json:{customers:[],titleCounts:{mr:22,ms:13,unknown:4},totals:{owed:"0",credit:"0",unposted:"0"}}});
  });
  await page.goto("/?page=customers");
  const filter=page.getByRole("combobox",{name:"عنوان مشتری",exact:true});
  await expect(filter.locator('option[value="ms"]')).toContainText("13");
  await filter.selectOption("ms");
  await expect.poll(()=>seen.at(-1)).toBe("ms");
});

test("customer page two retains its filters and resets on a new search", async ({page, api}) => {
  const people = Array.from({length: 51}, (_, i) => ({...customer, id: "c" + i, fullName: "پوشاک مشتری " + (i + 1)}));
  api.handlers.set("GET /customers", async (route, url) => {
    const next = url.searchParams.get("page") === "2";
    const filtered = url.searchParams.get("q") === "جدید";
    const customers = filtered ? [{...customer, fullName: "مشتری جدید"}] : next ? people.slice(50) : people.slice(0, 50);
    await route.fulfill({ json: { customers, hasMore: !filtered && !next,
      totals: { owed: next ? "4300000" : "5300000", credit: "0" } } });
  });
  await page.goto("/?page=customers");
  await page.getByLabel("عنوان مشتری").selectOption("ms");
  const table = page.getByRole("table", { name: /فهرست مشتریان/ });
  await expect(table.locator("tbody tr")).toHaveCount(50);
  const bottom = page.getByRole("navigation", { name: "صفحه‌بندی مشتریان پایین فهرست" });
  await bottom.getByRole("button", { name: "صفحهٔ بعد" }).click();
  await expect(table.getByText("پوشاک مشتری 51")).toBeVisible();
  expect(api.calls.some(c => c.includes("/customers?") && c.includes("title=ms") && c.includes("page=2"))).toBe(true);
  await expect(table.locator("tfoot")).toContainText("430٬000");
  await expect(bottom.getByRole("button", { name: "صفحهٔ بعد" })).toBeDisabled();
  const search = page.getByRole("search", { name: "جست‌وجوی مشتری" }).getByRole("searchbox");
  await search.fill("جدید");
  await search.press("Enter");
  await expect(table.getByText("مشتری جدید", {exact:true})).toBeVisible();
  await expect(bottom).toHaveCount(0);
  expect(api.calls.filter(c => c.includes("/customers?")).at(-1)).not.toContain("page=2");
});
