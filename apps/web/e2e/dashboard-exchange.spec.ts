import { test, expect, dailyBody, fontsReady } from "./fixtures";

test("1548 shows one exchange under the original receipt and only the difference @self-viewport", async ({ page, api }, testInfo) => {
  api.defaults["GET /reports/daily"] = dailyBody({ businessDate: "2026-11-30", salesAmount: "23400000",
    receivedAmount: "23400000", profitAmount: "22400000", invoiceCount: 1, returnCount: 1, exchangeCount: 1, exchangeReturnCount: 1 });
  api.defaults["GET /reports/daily/channels"] = { businessDate: "2026-11-30", channels: [
    { channel: "web", salesShare: "1", salesAmount: "23400000", invoiceCount: 0, returnCount: 0, exchangeCount: 1 },
  ] };
  api.defaults["GET /dashboard/recent-sales"] = { rows: [{ id: "replacement", number: "1548", channel: "web",
    status: "exchanged", occurredAt: "2026-11-30T02:33:00Z", payableAmount: "23400000", remainingAmount: "0",
    paymentMethods: "کارت‌خوان", customerName: "مشتری نمونه", creatorName: "مدیر فروشگاه" }] };
  for (const width of [1440, 375, 320]) {
    await page.setViewportSize({ width, height: 960 });
    await page.goto("/");
    await fontsReady(page);
    const sales = page.getByRole("region", { name: "آخرین فروش‌ها" });
    const row = sales.getByRole("row").filter({hasText:"1548"});
    await expect(row).toContainText("2٬340٬000");
    await expect(row).toContainText("تعویض");
    await expect(sales).not.toContainText("بدون شماره");
    await expect(page.getByRole("tab", {name:"فروش",exact:true})).toContainText("۱ تعویض");
    await expect(page.getByRole("region", {name:"فروش به تفکیک کانال"})).toContainText("۱ تعویض");
    await row.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    const amount = await row.getByRole("cell").nth(1).boundingBox();
    expect(amount!.x).toBeGreaterThanOrEqual(0);
    expect(amount!.x + amount!.width).toBeLessThanOrEqual(width + 1);
    await sales.screenshot({path:testInfo.outputPath(`recent-${width}.png`)});
  }
});
