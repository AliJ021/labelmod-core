import { test, expect, opsBody } from "./fixtures";
import { REPORT_DATA } from "./report-data";

const row = { warehouseId: "w1", warehouseName: "قفسه", variationId: "v1", sku: "COAT-M", productName: "پالتو",
  color: "شتری", size: "M", onHand: "1.000", reserved: "0.000", available: "0.000" };

test("zero threshold links to the same branch and distinguishes empty from fully reserved", async ({ page, api }) => {
  Object.assign(api.defaults, REPORT_DATA);
  api.defaults["GET /dashboard/operations"] = opsBody({ lowStock: {
    state: "ready", threshold: "0.000", total: 2, breakdown: { empty: 1, held: 1, negative: 0, low: 0 }, warehouses: [{ id: "w1", name: "قفسه", count: 2 }],
  } });
  api.defaults["GET /reports/low-stock"] = { threshold: "0", total: 2, page: 1, pageSize: 2000, pages: 1, truncated: false, rows: [
    { ...row, productId: "p1", reserved: "1.000", availabilityReason: "تمام موجودی رزرو شده" },
    { ...row, productId: "p1", variationId: "v2", sku: "COAT-L", size: "L", onHand: "0.000", availabilityReason: "موجودی فیزیکی صفر است" },
  ] };
  await page.goto("/?page=dashboard");
  const card = page.getByRole("article", { name: "۲ ردیف کمبود موجودی" });
  await expect(card).toContainText("موجودی قابل‌فروش صفر است");
  await expect(card).toContainText("۱ ردیف با موجودی فیزیکی صفر · ۱ ردیف با رزرو کامل");
  await expect(card).not.toContainText(/کمتر از|منفی/);
  await card.getByRole("link").click();
  const table = page.getByRole("table", { name: "کمبود موجودی" });
  await expect(table).toContainText("تمام موجودی رزرو شده");
  await expect(table).toContainText("موجودی فیزیکی صفر است");
  expect(api.calls).toContain("GET /reports/low-stock?branchId=b1");
  await table.getByRole("button", { name: /COAT-L/ }).click();
  const dialog = page.getByRole("dialog", { name: "مشخصات تنوع" });
  await expect(dialog).toContainText("موجودی فیزیکی صفر است");
  await expect(dialog).not.toContainText("رزرو شده");
  await expect(dialog.getByText("L", { exact: true })).toBeVisible();
  await expect(dialog.locator(".money-digits")).toHaveText(["0", "0", "0"]);
});

test("same SKU in two locations shows the selected reason without any write or extra lookup", async ({ page, api }) => {
  Object.assign(api.defaults, REPORT_DATA);
  const paused = { ...row, totalValue: "120000", unitCost: "120000", availabilityReason: "فروش این تنوع متوقف است" };
  api.defaults["GET /reports/inventory-valuation"] = { rows: [
    paused, { ...paused, warehouseId: "w2", warehouseName: "پشتیبان", reserved: "1.000",
      availabilityReason: "فروش این تنوع متوقف است · تمام موجودی رزرو شده" },
  ] };
  await page.goto("/?page=reports&reports.tab=stock");
  const button = page.getByRole("button", { name: "مشخصات COAT-M در پشتیبان" });
  await expect(button).toBeVisible();
  const before = api.calls.length;
  await button.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "مشخصات تنوع" });
  await expect(dialog).toContainText("پشتیبان");
  await expect(dialog).toContainText("شتری");
  await expect(dialog).toContainText("فروش این تنوع متوقف است · تمام موجودی رزرو شده");
  await expect(dialog.locator(".money-digits")).toHaveText(["1", "1", "0"]);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
  await page.getByRole("button", { name: "مشخصات COAT-M در قفسه" }).click();
  await expect(dialog).toContainText("قفسه");
  await expect(dialog).not.toContainText("تمام موجودی رزرو شده");
  await expect(dialog.locator(".money-digits")).toHaveText(["1", "0", "0"]);
  expect(api.calls.slice(before).filter(call => !call.startsWith("GET ") || call.includes("/reports/"))).toEqual([]);
});
