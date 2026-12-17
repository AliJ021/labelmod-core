/**
 * WP4 انبار و خرید — فهرست رسیدهای خرید مثل طرح ۱۰.
 *
 * ستون‌ها: رسید (انبار زیرش)، تاریخ، تأمین‌کننده (شمارهٔ فاکتور)، اقلام (جمع تعداد سرور)، کالا،
 * هزینهٔ جانبی (جمع سرور و نوع و روش هر هزینه)، وضعیت؛ باز کردن با دکمهٔ هر ردیف.
 * بی هزینه «—»؛ پاسخ قدیمی‌تر بی جمع تعداد «قلم» و بی جمع هزینه «نامعلوم»، هرگز صفر.
 */
import { test, expect } from "./fixtures";

const base = { warehouseName: "انبار مرکزی", supplierInvoiceNo: "8831", lineCount: 3 };
const ROWS = [
  { ...base, id: "r1", number: "RC-1405-0112", status: "posted", supplierName: "تولیدی نخ‌آرا", occurredAt: "2026-10-25T08:00:00Z",
    goodsAmount: "31800000", totalQty: "12.000", chargesAmount: "2400000", charges: [{ chargeType: "حمل", allocation: "by_value" }] },
  { ...base, id: "r2", number: "RC-1405-0113", status: "posted", supplierName: "کفش رهنورد", occurredAt: "2026-10-28T08:00:00Z", supplierInvoiceNo: "210",
    goodsAmount: "78400000", totalQty: "7.000", chargesAmount: "600000", charges: [{ chargeType: "بیمه", allocation: "none" }] },
  { ...base, id: "r3", number: null, status: "draft", supplierName: "پوشاک آریا", occurredAt: "2026-10-29T08:00:00Z", supplierInvoiceNo: "550",
    goodsAmount: "82200000", totalQty: "6.000", chargesAmount: "0", charges: [] },
];

test.describe("فهرست رسیدهای خرید (طرح ۱۰)", () => {
  test("quantity and side costs from the server, no-cost dash, open from the row", async ({ page, api }) => {
    api.defaults["GET /receipts"] = ROWS;
    await page.goto("/?page=purchasing&purchasing.tab=receipts");
    const table = page.getByRole("table", { name: "رسیدهای خرید؛ مبلغ‌ها به تومان" });
    await expect(table).toBeVisible();
    expect((await table.locator("thead th").allInnerTexts()).map(h => h.trim()))
      .toEqual(["رسید", "تاریخ", "تأمین‌کننده", "اقلام", "کالا", "هزینهٔ جانبی", "وضعیت", "کنش‌ها"]);
    const cells = (text: string) => table.locator("tbody tr").filter({ hasText: text }).locator("td");

    const first = cells("RC-1405-0112");
    await expect(first.nth(0)).toContainText("انبار مرکزی");
    await expect(first.nth(2)).toContainText("فاکتور 8831");
    await expect(first.nth(3)).toHaveText(/12 عدد$/);
    await expect(first.nth(4)).toContainText("3٬180٬000");
    await expect(first.nth(5)).toContainText("240٬000");
    await expect(first.nth(5)).toContainText("حمل · سرشکن به نسبت مبلغ");
    await expect(cells("RC-1405-0113").nth(5)).toContainText("بیمه · هزینهٔ دوره (بدون تخصیص)");

    const draft = cells("پوشاک آریا");
    await expect(draft.nth(0)).toContainText("پس از ثبت");
    await expect(draft.nth(2)).toContainText("فاکتور 550 (پیش‌نویس)");
    await expect(draft.nth(5)).toHaveText(/—$/);
    await expect(draft.nth(6)).toContainText("پیش‌نویس");

    api.defaults["GET /receipts/r3"] = { ...ROWS[2], branchId: "b1", warehouseId: "w1", supplierId: "s1", postedAt: null, note: null, taxAmount: "0",
      supplierPayable: "0", thirdPartyPayable: "0", lines: [], charges: [] };
    await table.getByRole("button", { name: "باز کن پیش‌نویس" }).click();
    await expect.poll(() => api.calls).toContain("GET /receipts/r3");
    const toggle = table.getByRole("button", { name: "باز کن پیش‌نویس" });
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const detail = toggle.locator("xpath=ancestor::tr[1]/following-sibling::tr[1]");
    await expect(detail).toHaveClass("ui-table-detail");
    await expect(detail.locator("section").first()).toBeVisible();
    api.defaults["GET /receipts/r1"] = { ...api.defaults["GET /receipts/r3"] as object, ...ROWS[0], lines: [], charges: [] };
    const firstToggle = table.getByRole("button", { name: "باز کن RC-1405-0112" });
    await firstToggle.click();
    await expect(firstToggle.locator("xpath=ancestor::tr[1]/following-sibling::tr[1]")).toHaveClass("ui-table-detail");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(table.locator(".ui-table-detail")).toHaveCount(1);
    await firstToggle.click();
    await expect(table.locator(".ui-table-detail")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });

  test("an older response without totals shows lines and unknown cost, never zero", async ({ page, api }) => {
    api.defaults["GET /receipts"] = [{ ...base, id: "r9", number: "RC-1405-0001", status: "posted", supplierName: "تأمین‌کنندهٔ قدیمی",
      occurredAt: "2026-10-25T08:00:00Z", goodsAmount: "1000000" }];
    await page.goto("/?page=purchasing&purchasing.tab=receipts");
    const row = page.getByRole("table", { name: "رسیدهای خرید؛ مبلغ‌ها به تومان" }).locator("tbody tr").first().locator("td");
    await expect(row.nth(3)).toHaveText(/3 قلم$/);
    await expect(row.nth(5)).toContainText("نامعلوم");
  });
});

test("۱۲۳ سند با تاریخ یکسان، جست‌وجو در کل فهرست و بازگشت به صفحه اول",async({page})=>{
  const rows=Array.from({length:123},(_,i)=>({...ROWS[0],id:String(i),number:"RC-"+(1000+i)}));
  await page.route("**/api/receipts?*",route=>{
    const params=new URL(route.request().url()).searchParams;
    const start=Number(params.get("offset"));
    const found=rows.filter(r=>r.number.includes(params.get("search")??""));
    return route.fulfill({json:found.slice(start,start+50).map(r=>({...r,matchCount:found.length}))});
  });
  await page.goto("/?page=purchasing&purchasing.tab=receipts");
  const table=page.getByRole("table",{name:/رسیدهای خرید/});
  await expect(table.locator("tbody tr")).toHaveCount(50);
  const next=page.getByRole("button",{name:"صفحهٔ بعد",exact:true});
  await next.click();
  await expect(table.getByText("RC-1050",{exact:true})).toBeVisible();
  await next.click();
  await expect(table.locator("tbody tr")).toHaveCount(23);
  await expect(next).toBeDisabled();
  const search=page.getByRole("searchbox",{name:"جست‌وجوی اسناد انبار"});
  await search.fill("۱۰۰۱");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table.getByText("RC-1001",{exact:true})).toBeVisible();
  await search.clear();
  await expect(table.getByText("RC-1000",{exact:true})).toBeVisible();
});

for (const [tab, endpoint] of [
  ["receipts", "receipts"], ["orders", "purchase-orders"], ["returns", "purchase-returns"],
  ["transfer", "transfers"], ["count", "stock-counts"],
] as const) {
  test(`warehouse boundaries and document identity · ${tab}`, async ({page, api}) => {
    api.defaults["GET /return-reasons"] = { reasons: [{code:"quality", label:"ایراد کیفی"}] };
    const timestamp = "2026-09-16T08:00:00Z";
    const docs = Array.from({length:123}, (_, i) => ({
      ...ROWS[0], id: String(i), number: "QA-" + (1000+i), status: tab==="orders" ? "closed" : "posted",
      occurredAt: timestamp, startedAt: timestamp, createdAt: timestamp, diffCount:0, costAmount:"10000", chargeLoss:"0",
      totalQty:"1", orderedQty:"1", fulfilledQty:"1", overQty:"0", remainingQty:"0", orderedAmount:"10000",
      fromWarehouseName:"مبدأ", toWarehouseName:"مقصد",
    }));
    await page.route(`**/api/${endpoint}?*`, route => {
      const params = new URL(route.request().url()).searchParams;
      const start = Number(params.get("offset"));
      const n = Number(params.get("search"));
      expect(params.get("limit")).toBe("50");
      const part = docs.slice(0,n).slice(start,start+50).map(row=>({...row,matchCount:n}));
      const json = tab==="transfer" ? {transfers:part} : tab==="returns" ? {returns:part} : part;
      return route.fulfill({json});
    });
    await page.goto(`/?page=purchasing&purchasing.tab=${tab}`);
    const search = page.getByRole("searchbox", {name:"جست‌وجوی اسناد انبار"});
    const next = page.getByRole("button", {name:"صفحهٔ بعد",exact:true});
    for (const n of [0,1,49,50,51,123]) {
      await search.fill(String(n));
      const cells = page.getByText(/^QA-\d{4}$/);
      const seen: string[] = [];
      for (let start=0; start<n; start+=50) {
        if (start>0) await next.click();
        await expect(cells.first()).toHaveText(docs[start]!.number);
        await expect(cells).toHaveCount(Math.min(n-start,50));
        seen.push(...await cells.allTextContents());
      }
      if (!n) await expect(page.locator(".wh-pages [role=status]")).toContainText("پیدا نشد");
      expect(seen).toEqual(docs.slice(0,n).map(doc=>doc.number));
      if (n>50) await expect(next).toBeDisabled();
      else await expect(next).toHaveCount(0);
    }
  });
}

test("empty inventory count has one explanation and aligned controls",async({page})=>{
  await page.goto("/?page=purchasing&purchasing.tab=count");
  await expect(page.getByText("هنوز انبارگردانی‌ای ثبت نشده.")).toBeVisible();
  await expect(page.locator(".wh-pages [role=status]")).toHaveCount(0);
  const warehouse = (await page.getByLabel("کدام انبار شمرده می‌شود").boundingBox())!;
  const start = (await page.getByRole("button",{name:"برگه شمارش تازه"}).boundingBox())!;
  if (page.viewportSize()!.width >= 1024) {
    expect(warehouse.width).toBeLessThanOrEqual(400);
    expect(Math.abs(warehouse.y + warehouse.height - start.y - start.height)).toBeLessThan(3);
  } else if (page.viewportSize()!.width < 700) {
    expect(start.y - warehouse.y - warehouse.height).toBeGreaterThanOrEqual(10);
  }
});
