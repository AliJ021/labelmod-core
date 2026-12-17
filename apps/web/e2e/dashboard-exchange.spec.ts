import { test, expect, dailyBody, hourlyDay, fontsReady } from "./fixtures";

test("1548 shows one exchange under the original receipt and only the difference @self-viewport", async ({ page, api }, testInfo) => {
  api.defaults["GET /reports/daily"] = dailyBody({ businessDate: "2026-11-30", salesAmount: "23400000",
    receivedAmount: "23400000", profitAmount: "22400000", invoiceCount: 0, returnCount: 0, exchangeCount: 1 });
  api.defaults["GET /reports/daily/hourly"] = hourlyDay({
    11: { salesAmount: "23400000", receivedAmount:"23400000", profitAmount:"22400000" },
  }, true, "2026-11-30");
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
    if (width <= 375) {
      expect(await sales.locator(".scroll-x").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(row.getByRole("cell").last()).toHaveAttribute("data-label", "مانده");
    }
    const amount = await row.getByRole("cell").nth(1).boundingBox();
    expect(amount!.x).toBeGreaterThanOrEqual(0);
    expect(amount!.x + amount!.width).toBeLessThanOrEqual(width + 1);
    await sales.screenshot({path:testInfo.outputPath(`recent-${width}.png`)});
  }
});

test("negative channel expands independently; a zero exchange remains inspectable",async({page,api},info)=>{
  const day = "2026-11-30";
  api.defaults["GET /reports/daily"]=dailyBody({
    salesAmount:"20000000",businessDate:day,receivedAmount:"20000000",profitAmount:"0",
    invoiceCount:2,returnCount:1,exchangeCount:2,
  });
  api.defaults["GET /reports/daily/hourly"]=hourlyDay({
    10:{salesAmount:"80000000",receivedAmount:"80000000",invoiceCount:1},
    12:{salesAmount:"30000000",receivedAmount:"30000000",invoiceCount:1},
    14:{salesAmount:"-100000000",receivedAmount:"-100000000",returnCount:1},
    17:{salesAmount:"10000000",receivedAmount:"10000000"},
  },true,day);
  api.defaults["GET /reports/daily/channels"]={businessDate:day,channels:[
    {channel:"pos",salesAmount:"30000000",invoiceCount:1,returnCount:0,exchangeCount:0,
      breakdown:{sales:"30000000",returns:"0",difference:"0"}},
    {channel:"instagram",salesAmount:"0",invoiceCount:0,returnCount:0,exchangeCount:1,
      breakdown:{sales:"0",returns:"0",difference:"0"}},
    {channel:"web",salesAmount:"-10000000",invoiceCount:1,returnCount:1,exchangeCount:1,
      breakdown:{sales:"80000000",returns:"100000000",difference:"10000000"}},
  ]};
  await page.goto("/");
  const buttons=page.locator(".channel-detail button");
  await expect(buttons).toHaveCount(3);
  await expect(buttons.nth(0)).toHaveAttribute("aria-expanded","false");
  await expect(buttons.nth(2)).toHaveAttribute("aria-expanded","true");
  await expect(buttons.nth(1)).toHaveAttribute("aria-expanded","false");
  await fontsReady(page);
  await page.screenshot({path:info.outputPath("dashboard.png")});
  await buttons.nth(1).click();
  await expect(page.locator(".channel-breakdown")).toHaveCount(2);
  const web = page.locator(".channel-breakdown").last();
  for (const amount of ["8٬000٬000","10٬000٬000","1٬000٬000"]) await expect(web).toContainText(amount);
  await buttons.last().press("Enter");
  await expect(buttons.last()).toHaveAttribute("aria-expanded","false");
  await expect(buttons.nth(1)).toHaveAttribute("aria-expanded","true");
  await buttons.first().click();
  await expect(buttons.first()).toHaveAttribute("aria-expanded","true");
});

test("decorative ribbon settles, respects reduced motion and never intercepts input",async ({page})=>{
  await page.goto("/");
  const ribbon=page.locator(".day-banner .ribbon-light");
  await expect(ribbon).toHaveAttribute("aria-hidden","true");
  await expect(ribbon).toHaveCSS("pointer-events","none");
  await expect(ribbon).toHaveAttribute("data-fabric",/^(live|off)$/);
  if(await ribbon.getAttribute("data-fabric")==="live") {
    await expect(ribbon).toHaveAttribute("data-motion","still");
    expect(await ribbon.evaluate(canvas=>[(canvas as HTMLCanvasElement).width,(canvas as HTMLCanvasElement).height])).toEqual([480,80]);
  }
  await page.emulateMedia({reducedMotion:"reduce"});
  await expect(ribbon).toHaveCSS("animation-name","none");
  await expect(page.locator(".day-banner")).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
