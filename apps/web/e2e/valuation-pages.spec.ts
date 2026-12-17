import { test, expect } from "./fixtures";
import { REPORT_DATA } from "./report-data";

test("valuation scroll, kardex, paging, filters and full workbook", async ({ page, api }, info) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.defaults["GET /reports/stock-movements"] = { rows: [] };
  const path = "GET /reports/inventory-valuation";
  const requests: URLSearchParams[] = [];
  const count = 103;
  api.handlers.set(path, (route, url) => {
    const p = url.searchParams;
    requests.push(p);
    if (p.get("format") === "csv") return route.fulfill({ contentType: "text/csv", body:
      "کد,موجودی\r\n" + Array.from({length: count}, (_, i) => "VP-" + (i + 1) + ",2").join("\r\n") });
    const offset = (Number(p.get("page")) - 1) * Number(p.get("pageSize"));
    const rows = Array.from({length: Math.min(count - offset, Number(p.get("pageSize")))}, (_, i) => ({
      sku: "VP-" + (offset+i+1), productName: "پلیور زمستانی " + (offset+i+1), variationId: String(i+offset),
      warehouseId: "w", warehouseName: "قفسه", size: "M", color: "زرشکی",
      onHand: "2.000", reserved: "1.000", available: "1.000", unitCost: "1000", totalValue: "2000",
    }));
    return route.fulfill({ json: { rows, total: count, totals: { onHand: "206.000", reserved: "103.000", available: "103.000", value: "206000" } } });
  });
  await page.goto("/?page=reports&reports.tab=stock");
  const section = page.locator(".stock-valuation");
  const box = section.locator(":scope > .table-scroll");
  const rows = box.locator("tbody > tr");
  const summary = section.locator(page.viewportSize()!.width > 640 ? "tfoot" : ".stock-mobile-totals");
  await expect(rows).toHaveCount(20);
  expect(requests[0]?.get("pageSize")).toBe("50");
  await expect(summary.locator(".money-digits")).toHaveText(["206", "103", "103", "20٬600"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await box.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(rows).toHaveCount(40);
  await expect(summary.locator(".money-digits").first()).toHaveText("206");
  const button = rows.nth(21).getByRole("button", { name: /کاردکس/ });
  await button.evaluate(el => el.scrollIntoView({block:"center"}));
  const top = await box.evaluate(el => el.scrollTop);
  await button.click();
  await expect(box.locator(".ui-table-detail")).toBeVisible();
  await button.click();
  await expect(box.locator(".ui-table-detail")).toHaveCount(0);
  expect(Math.abs(await box.evaluate(el => el.scrollTop) - top)).toBeLessThan(3);
  expect(requests.length).toBe(1);
  const pager = section.getByRole("navigation");
  await pager.getByText("بعدی").click();
  await expect(rows.first()).toContainText("VP-51");
  await expect(summary.locator(".money-digits").first()).toHaveText("206");
  expect(await box.evaluate(el => el.scrollTop)).toBe(0);
  await page.getByLabel("وضعیت موجودی").selectOption("reserved");
  await expect(rows.first()).toContainText("VP-1");
  await page.getByLabel("مرتب‌سازی موجودی").selectOption("qtyAsc");
  await page.getByLabel("جست‌وجوی کالا").fill("پلیور");
  await expect(rows).toHaveCount(20);
  await pager.getByText("آخر").click();
  await expect(rows).toHaveCount(3);
  await expect(rows.last()).toContainText("VP-103");
  const download = page.waitForEvent("download");
  await page.getByRole("button", {name:"اکسل همهٔ نتایج"}).first().click();
  const file = await download;
  await file.saveAs(info.outputPath("stock.xlsx"));
  expect(file.suggestedFilename()).toMatch(/\.xlsx$/);
  const exported = requests.at(-1)!;
  expect(exported.get("format")).toBe("csv");
  expect(exported.get("search")).toBe("پلیور");
  expect(exported.get("state")).toBe("reserved");
  expect(exported.get("sort")).toBe("qtyAsc");
  expect(exported.has("page") || exported.has("pageSize")).toBe(false);
});

test("partial pages without totals cannot be mistaken for full results", async ({page, api}) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.defaults["GET /reports/inventory-valuation"] = { total: 103, rows: [] };
  await page.goto("/?page=reports&reports.tab=stock");
  await expect(page.getByText("پاسخ گزارش موجودی کامل نیست.")).toBeVisible();
  await expect(page.locator(".stock-valuation, .csv-link, [data-full-xlsx]")).toHaveCount(0);
});

test("a full account ledger keeps debit, credit and balance in view on a phone", async ({ page, api }) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.defaults["GET /reports/account-ledger"] = { rows: Array.from({ length: 20 }, (_, i) => ({
    entryDate: "2026-09-10", entryNumber: String(2800 + i), description: "ثبت خرید پوشاک و هزینه باربری",
    partyName: "تولیدی پوشاک زمستانه تهران شعبه بازار بزرگ", debit: "230000000", credit: "0", running: String(230000000 * (i + 1)),
  })) };
  await page.goto("/?page=reports&reports.tab=ledger");
  await page.getByLabel("کد حساب").first().fill("1101");
  await page.getByRole("button", { name: "نمایش", exact: true }).click();
  const ledger = page.getByRole("table", { name: "گردش حساب 1101" });
  await expect(ledger.locator("tbody tr")).toHaveCount(20);
  await expect(ledger.locator('td[data-label="مانده"]').last()).toContainText("460٬000٬000");
  if (page.viewportSize()!.width <= 640) {
    expect(await ledger.evaluate(el => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
  }
});
