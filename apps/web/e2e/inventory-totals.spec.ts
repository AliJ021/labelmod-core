import { panelFont, test, expect } from "./fixtures";
import { REPORT_DATA } from "./report-data";

const stock = [
  { warehouseId: "w1", warehouseName: "قفسه", variationId: "v1", sku: "JACKET-M", productName: "جکت", color: "زرشکی", size: "M",
    onHand: "12.750", reserved: "2.500", available: "10.250", totalValue: "12000001", unitCost: "941177" },
  { warehouseId: "w2", warehouseName: "معیوب", variationId: "v1", sku: "JACKET-M", productName: "جکت", color: "زرشکی", size: "M",
    onHand: "4.250", reserved: "0.000", available: "0.000", totalValue: "3999999", unitCost: "941176" },
];

test("all four inventory totals follow the warehouse; unavailable stock stays out of sellable", async ({page, api}, info) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.defaults["GET /branches"] = {allBranches: true, branches: [{id: "b1", name: "شعبه", code: "B", warehouses: [
    { id: "w1", name:"قفسه", code:"S", kind:"store" }, { id: "w2", name: "معیوب", code: "D", kind: "defective" }
  ]}]};
  api.handlers.set("GET /reports/inventory-valuation", (route, url) => route.fulfill({
    json: {rows: stock.filter(row => !url.searchParams.has("warehouseId") || url.searchParams.get("warehouseId") === row.warehouseId)}
  }));
  await page.goto("/?page=reports&reports.tab=stock");
  const section = page.locator(".stock-valuation");
  const mobile = page.viewportSize()!.width <= 640;
  const summary = section.locator(mobile ? ".stock-mobile-totals" : "tfoot");
  const digits = summary.locator(".money-digits");
  await expect(summary).toBeVisible();
  await expect(digits).toHaveText(["17", "2٫5", "10٫25", "1٬600٬000"]);
  await expect(digits.first()).toHaveCSS("font-family", new RegExp("^" + panelFont));
  const widths = await digits.first().evaluate(async el => {
    await document.fonts.ready;
    const run = document.createElement("span");
    run.className = el.className;
    run.style.display = "inline-block";
    el.after(run);
    const widths = [..."0123456789۰۱۲۳۴۵۶۷۸۹"].map(d => {
      run.textContent = d.repeat(6);
      return run.getBoundingClientRect().width;
    });
    run.remove();
    return widths;
  });
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(0.5);
  await (mobile ? summary : section).screenshot({path: info.outputPath("stock-totals.png")});
  await page.getByLabel("انبار", {exact: true}).selectOption("w2");
  await expect(digits).toHaveText(["4٫25", "0", "0", "399٬999٫9"]);
  await expect(section.locator("tbody > tr")).toHaveCount(1);
});

test("a denied valuation never claims zero or offers an export", async ({page, api}) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.handlers.set("GET /reports/inventory-valuation", route => route.fulfill({status:403, json:{error:{code:"forbidden",message:"مجوز مشاهده بها لازم است."}}}));
  await page.goto("/?page=reports&reports.tab=stock");
  await expect(page.getByText("مجوز مشاهده بها لازم است.").first()).toBeVisible();
  await expect(page.locator(".stock-valuation, .csv-link")).toHaveCount(0);
});

test("an empty warehouse is distinguishable from a failed read and stale totals", async ({page, api}) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.defaults["GET /branches"] = {allBranches: true, branches: [{id:"b1", name:"شعبه", code:"B", warehouses:[
    { id:"w1", name:"قفسه", code:"S", kind:"store" }, { id:"w2", name:"خالی", code:"E", kind:"stock" },
  ]}]};
  let release: () => void = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  api.handlers.set("GET /reports/inventory-valuation", async (route, url) => {
    const empty = url.searchParams.get("warehouseId") === "w2";
    if (empty) await wait;
    await route.fulfill({ json:{rows: empty ? [] : stock.slice(0,1)} });
  });
  await page.goto("/?page=reports&reports.tab=stock");
  await expect(page.locator(".stock-valuation")).toBeVisible();
  await page.getByLabel("انبار", {exact:true}).selectOption("w2");
  try {
    await expect(page.locator(".stock-valuation, .csv-link")).toHaveCount(0);
    await expect(page.getByText(/در این محدوده همگی صفر هستند/)).toHaveCount(0);
  } finally { release(); }
  await expect(page.getByText(/در این محدوده همگی صفر هستند/)).toBeVisible();
});

test("changing branch scopes both saleable quantity and the download", async ({page, api}) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.defaults["GET /branches"] = {allBranches: true, branches: stock.map((row, i) => ({
    id: "b" + i, name: "شعبه " + i, code: "B" + i,
    warehouses: [{id: row.warehouseId, name: row.warehouseName, code: "W" + i, kind: "store"}],
  }))};
  api.handlers.set("GET /reports/inventory-valuation", (route, url) => {
    const branch = url.searchParams.get("branchId");
    return route.fulfill({ json: {rows: stock.filter((_, i) => !branch || branch === "b" + i)} });
  });
  await page.goto("/?page=reports&reports.tab=stock");
  const section = page.locator(".stock-valuation");
  await expect(section.locator("tbody tr")).toHaveCount(2);
  await page.getByLabel("شعبه", {exact: true}).selectOption("b1");
  await expect(section.locator("tbody tr")).toHaveCount(1);
  await expect(section.locator("tbody")).toContainText(stock[1]!.warehouseName);
  await expect(page.getByLabel("انبار", {exact: true}).locator("option[value=w1]")).toHaveCount(0);
  await expect(page.locator("a.csv-link").first()).toHaveAttribute("href", /branchId=b1/);
  await page.getByLabel("شعبه", {exact: true}).selectOption("");
  await expect(section.locator("tbody tr")).toHaveCount(2);
  await expect(page.locator("a.csv-link").first()).not.toHaveAttribute("href", /branchId=/);
});
