import { test, expect, openZone, fontsReady, type MockApi } from "./fixtures";
import type { Page } from "@playwright/test";

const invoice = { id: "i1", number: "F-TEST-1", branchId: "b1", warehouseId: "w1", shiftId: "s1", customerId: null,
  channel: "pos", status: "finalized", grossAmount: "2000000", discountAmount: "0", netAmount: "2000000", taxAmount: "0",
  shippingAmount: "0", payableAmount: "2000000", paidAmount: "2000000", receivedAmount: "2000000", occurredAt: "2026-10-02T08:00:00Z",
  lines: [{ id: "l1", lineNo: 1, variationId: "v1", productName: "پیراهن آزمایشی", sku: "TEST-M", qty: "2", unitPrice: "1000000",
    netAmount: "2000000", discountAmount: "0", taxAmount: "0" }] };
function fixture(api: MockApi) {
  api.defaults["GET /payment-methods"] = { methods: [{ code: "cash", name: "نقد", kind: "cash", requiresRef: false }] };
  api.defaults["GET /return-reasons"] = { reasons: [{ code: "changed_mind", label: "تغییر نظر" }] };
  api.defaults["GET /invoices/lookup"] = invoice;
  api.defaults["GET /invoices/i1"] = invoice;
  api.defaults["GET /invoices/i1/refund-sources"] = { payments: [] };
  api.defaults["GET /shifts/open"] = [{ id: "s1", userName: "صندوق آزمایشی", openedAt: "2026-10-02T08:00:00Z" }];
  api.defaults["GET /invoices/i1/returnable"] = { invoiceId: "i1", invoiceStatus: "finalized", late: false,
    lines: [{ invoiceLineId: "l1", variationId: "v1", soldQty: "2", returnedQty: "0", remainingQty: "2",
      unitPrice: "1000000", netAmount: "2000000", returnedNetAmount: "0", taxAmount: "0", returnedTaxAmount: "0" }] };
  api.defaults["POST /invoices/i1/return-account"] = { returnedValue: "1000000", outstanding: "0", funds: "1000000", maxRefund: "1000000", suggestedRefund: "1000000", refundAmount: "1000000", debtApplied: "0", customerCredit: "0", problem: null };
  api.defaults["GET /exchanges/variation/v1"] = { id: "v1", name: "پیراهن آزمایشی", sku: "TEST-M" };
  api.defaults["POST /exchanges/quote"] = { token: "a".repeat(64), returnedValue: "1000000", replacementValue: "1000000",
    debt: "0", funds: "2000000", debtApplied: "0", transferAmount: "1000000", fundedTransfer: "1000000", collectAmount: "0", refundAmount: "0", policy: "carry_debt" };
}
async function choose(page: Page) {
  await page.goto("/"); await openZone(page, "مرجوعی و تعویض");
  await page.getByLabel("شماره فاکتور", { exact: true }).fill("F-TEST-1");
  await page.getByRole("button", { name: "پیدا کن", exact: true }).click();
  await page.getByRole("button", { name: "اضافه کردن پیراهن آزمایشی", exact: true }).click();
  await page.getByRole("combobox", { name: "علت مرجوعی", exact: true }).selectOption("changed_mind");
}

test("mixed refund keeps the original split and allows a justified change",async({page,api})=>{
  fixture(api);
  const basis="b".repeat(64);
  const card="11111111-1111-4111-8111-111111111111",cash="22222222-2222-4222-8222-222222222222";
  api.defaults["GET /payment-methods"]={methods:[{code:"cash",name:"نقد",kind:"cash",requiresRef:false},
    {code:"card",name:"کارت‌خوان",kind:"card_reader",requiresRef:true}]};
  api.defaults["GET /invoices/i1/refund-sources"]={receivedMethods:["cash","card"],payments:[]};
  api.defaults["POST /invoices/i1/return-account"]={...(api.defaults["POST /invoices/i1/return-account"] as object),
    splitPlan:{basis,mixed:true,canChange:true,legs:[{method:"card",sourceId:card,originalReference:"bank-in",amount:"600000",remaining:"1200000"},
      {method:"cash",sourceId:cash,originalReference:null,amount:"400000",remaining:"800000"}]}};
  let submitted:unknown;
  api.handlers.set("POST /returns/commit",async route=>{
    submitted=route.request().postDataJSON();await route.fulfill({json:{status:"posted",number:"R-MIX"}});
  });
  await choose(page);
  const group=page.getByRole("group",{name:"ترکیب بازپرداخت"});
  await expect(group).toContainText("طبق پرداخت مشتری");
  await group.getByRole("button",{name:"تغییر ترکیب"}).click();
  const first=group.getByLabel("سهم کارت‌خوان (تومان)");
  const second=group.getByLabel("سهم نقد (تومان)");
  const digits=(s:string)=>s.replace(/[۰-۹]/g,c=>String("۰۱۲۳۴۵۶۷۸۹".indexOf(c))).replace(/\D/g,"");
  expect(digits(await first.inputValue())).toBe("60000");
  expect(digits(await second.inputValue())).toBe("40000");
  await first.fill("70000"); await second.fill("30000");
  await group.getByLabel("پیگیری برگشت کارت‌خوان").fill("bank-out");
  const review=page.getByRole("button",{name:"۱. بررسی مرجوعی",exact:true});
  await expect(review).toBeDisabled();
  await group.getByLabel("دلیل تغییر ترکیب").fill("درخواست مشتری");
  await review.click();
  await page.getByRole("button",{name:"اقلام و مبلغ را تأیید می‌کنم؛ ثبت مرجوعی",exact:true}).click();
  await expect.poll(()=>submitted).toMatchObject({splitRefund:{basis,reason:"درخواست مشتری",legs:[
    {method:"card",sourceId:card,amount:"700000",reference:"bank-out"},{method:"cash",sourceId:cash,amount:"300000"}]}});
});

test("manual DigiPay refund selects only its original receipt and sends confirmed reference", async ({ page, api }) => {
  fixture(api);
  api.defaults["GET /invoices/i1/refund-sources"] = { payments: [
    { id: "snap1", methodCode: "snappay", reference: "SNAP-ORIGINAL", remaining: "1000000" },
    { id: "digi1", methodCode: "digipay", reference: "DIGI-ORIGINAL", remaining: "1000000" },
  ] };
  let posts = 0;
  api.handlers.set("POST /returns/commit", async route => {
    posts++;
    expect(route.request().postDataJSON()).toMatchObject({ refundMethod: "digipay", refundPaymentId: "digi1", refundReference: "DIGI-REFUND", confirmed: true });
    await route.fulfill({ json: { status: "posted", number: "R-DIGI-1" } });
  });
  await choose(page);
  await page.getByRole("button", { name: "دیجی‌پی — برگشت تأییدشده", exact: true }).click();
  const original = page.getByRole("combobox", { name: "پرداخت اصلی دیجی‌پی", exact: true });
  await expect(original.locator("option")).toHaveCount(2);
  await expect(original).not.toContainText("SNAP-ORIGINAL");
  await original.selectOption("digi1");
  await expect(page.getByRole("button", { name: "۱. بررسی مرجوعی", exact: true })).toBeDisabled();
  await page.getByLabel("شماره پیگیری برگشت تأییدشده", { exact: true }).fill("DIGI-REFUND");
  await page.getByRole("button", { name: "۱. بررسی مرجوعی", exact: true }).click();
  await page.getByRole("button", { name: "اقلام و مبلغ را تأیید می‌کنم؛ ثبت مرجوعی", exact: true }).click();
  await expect.poll(() => posts).toBe(1);
  await expect(page.getByRole("status")).toContainText("عملیات R-DIGI-1 ثبت شد.");
});

test("partial return has two-stage confirmation and persists lost-response identity across reload", async ({ page, api }, testInfo) => {
  fixture(api);
  let key = "", posts = 0;
  api.handlers.set("POST /returns/commit", async route => {
    posts++; key = route.request().headers()["idempotency-key"]!;
    expect(route.request().postDataJSON()).toMatchObject({ confirmed: true, lines: [{ invoiceLineId: "l1", qty: "1" }] });
    api.defaults[`GET /returns/status/${key}`] = { status: "posted", number: "R-TEST-1" };
    await route.fulfill({ status: 502, json: { error: { code: "response_lost", message: "پاسخ آزمایشی قطع شد" } } });
  });
  await choose(page);
  await page.getByRole("button", { name: "۱. بررسی مرجوعی", exact: true }).click();
  expect(posts).toBe(0);
  await fontsReady(page); await page.screenshot({ path: testInfo.outputPath("return-confirm-synthetic.png"), fullPage: true });
  await page.getByRole("button", { name: "اقلام و مبلغ را تأیید می‌کنم؛ ثبت مرجوعی", exact: true }).click();
  await expect.poll(() => posts).toBe(1);
  await page.reload();
  await expect(page.getByRole("region", { name: "بازیابی عملیات مالی" })).toBeVisible();
  await page.getByRole("button", { name: "بررسی وضعیت", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("عملیات R-TEST-1 ثبت شد.");
  expect(posts).toBe(1);
});

test("exchange separately quotes settlement before explicit final confirmation", async ({ page, api }, testInfo) => {
  fixture(api);
  let posts = 0;
  api.handlers.set("POST /exchanges", async route => {
    posts++; expect(route.request().postDataJSON()).toMatchObject({ token: "a".repeat(64), confirmed: true,
      replacements: [{ variationId: "v1", qty: "1", retainLineId:"l1" }] });
    await route.fulfill({ json: { status: "posted", number: "E-TEST-1" } });
  });
  await choose(page);
  await page.getByRole("tab", { name: "تعویض", exact: true }).click();
  await expect(page.getByRole("button", { name: "۱. بررسی مرجوعی", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /اصلاح همان کالا نزد مشتری/ }).click();
  await page.getByLabel("دلیل تخفیف یا تغییر قیمت قلم 1").fill("اصلاح قیمت مورد توافق");
  await page.getByRole("button", { name: "۱. محاسبه و بررسی تسویه", exact: true }).click();
  await page.getByRole("button", { name: "۲. بررسی نهایی تعویض", exact: true }).click();
  expect(posts).toBe(0);
  await fontsReady(page); await page.screenshot({ path: testInfo.outputPath("exchange-confirm-synthetic.png"), fullPage: true });
  await page.getByRole("button", { name: "اقلام و تسویه را تأیید می‌کنم؛ ثبت تعویض", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("عملیات E-TEST-1 ثبت شد.");
  expect(posts).toBe(1);
});

for (const provider of ["snappay", "digipay"]) {
  test(`same-price size exchange has no settlement fields after ${provider} payment`, async ({ page, api }) => {
    fixture(api);
    api.defaults["GET /invoices/i1/refund-sources"] = {
      receivedMethods: [provider], payments: [{ id: "p1", methodCode: provider, reference: "sale-1", remaining: "1000000" }],
    };
    api.defaults["GET /pos/products"] = { exactVariationId: "v2", products: [] };
    api.defaults["GET /exchanges/variation/v2"] = { id: "v2", name: "پیراهن آزمایشی", sku: "TEST-L" };
    let submitted: Record<string, unknown> | undefined;
    api.handlers.set("POST /exchanges", async route => {
      submitted = route.request().postDataJSON();
      await route.fulfill({ json: { status: "posted", number: invoice.number } });
    });
    await choose(page);
    await page.getByRole("tab", { name: "تعویض", exact: true }).click();
    const search = page.getByRole("region", { name: "افزودن کالا" }).getByRole("searchbox");
    await search.fill("TEST-L");
    await search.press("Enter");
    await page.getByRole("button", { name: "۱. محاسبه و بررسی تسویه" }).click();
    await page.getByRole("button", { name: "۲. بررسی نهایی تعویض" }).click();
    await page.getByRole("button", { name: "اقلام و تسویه را تأیید می‌کنم؛ ثبت تعویض" }).click();
    await expect(page.getByRole("status")).toContainText(invoice.number);
    expect(submitted?.replacements).toEqual([{ variationId: "v2", qty: "1" }]);
    for (const field of ["refundMethod", "refundReference", "refundPaymentId", "splitRefund", "collectMethod", "collectReference"]) {
      expect(submitted).not.toHaveProperty(field);
    }
  });
}

for (const direction of ["collect", "refund"] as const) {
  test(`provider exchange sends only the ${direction} side of a nonzero difference`, async ({ page, api }) => {
    fixture(api);
    const payment = { id: "p1", methodCode: "digipay", reference: "sale-1", remaining: "1000000" };
    api.defaults["GET /invoices/i1/refund-sources"] = { receivedMethods: ["digipay"], payments: [payment] };
    api.defaults["POST /exchanges/quote"] = { ...(api.defaults["POST /exchanges/quote"] as object),
      collectAmount: direction === "collect" ? "200000" : "0", refundAmount: direction === "refund" ? "200000" : "0" };
    api.defaults["GET /pos/products"] = { exactVariationId: "v1", products: [] };
    let submitted: Record<string, unknown> | undefined;
    api.handlers.set("POST /exchanges", async route => {
      submitted = route.request().postDataJSON();
      await route.fulfill({ json: { status: "posted", number: invoice.number } });
    });
    await choose(page);
    await page.getByRole("tab", { name: "تعویض", exact: true }).click();
    const search = page.getByRole("region", { name: "افزودن کالا" }).getByRole("searchbox");
    await search.fill("TEST-M");
    await search.press("Enter");
    await page.getByRole("button", { name: "۱. محاسبه و بررسی تسویه" }).click();
    const review = page.getByRole("button", { name: "۲. بررسی نهایی تعویض" });
    if (direction === "refund") {
      await expect(review).toBeDisabled();
      await page.getByLabel("پیگیری برگشت تأییدشده", { exact: true }).fill("REAL-RETURN");
    }
    await review.click();
    await page.getByRole("button", { name: "اقلام و تسویه را تأیید می‌کنم؛ ثبت تعویض" }).click();
    await expect(page.getByRole("status")).toContainText(invoice.number);
    if (direction === "collect") {
      expect(submitted?.collectMethod).toBe("cash");
      for (const field of ["refundMethod", "refundPaymentId", "refundReference"]) expect(submitted).not.toHaveProperty(field);
    } else {
      expect(submitted).toMatchObject({ refundMethod: "digipay", refundPaymentId: payment.id, refundReference: "REAL-RETURN" });
      expect(submitted).not.toHaveProperty("collectMethod");
    }
  });
}

test("discounted replacement carries its reason from preview to posting", async ({ page, api }) => {
  fixture(api);
  api.defaults["GET /pos/products"] = { exactVariationId: "v1", products: [] };
  let posted: unknown;
  api.handlers.set("POST /exchanges", async route => {
    posted = route.request().postDataJSON();
    await route.fulfill({ json: { status: "posted", number: "E-DISCOUNT" } });
  });
  await choose(page);
  await page.getByRole("tab", { name: "تعویض", exact: true }).click();
  const search = page.getByRole("region", { name: "افزودن کالا" }).getByRole("searchbox");
  await search.fill("TEST-M");
  await search.press("Enter");
  const amount = page.getByLabel("تخفیف کل سطر (تومان)");
  const reason = page.getByLabel("دلیل تخفیف یا تغییر قیمت قلم 1");
  await expect(amount).toBeVisible();
  await expect(reason).toHaveCount(0);
  await amount.fill("۵۰۰۰");
  const preview = page.getByRole("button", { name: "۱. محاسبه و بررسی تسویه" });
  await expect(preview).toBeDisabled();
  await reason.fill("تخفیف مشتری");
  const quoted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/exchanges/quote"));
  await preview.click();
  expect((await quoted).postDataJSON().replacements[0]).toMatchObject({ discountAmount: "50000", adjustmentReason: "تخفیف مشتری" });
  const review = page.getByRole("button", { name: "۲. بررسی نهایی تعویض" });
  await expect(review).toBeVisible();
  await reason.fill("تخفیف توافق‌شده");
  await expect(review).toHaveCount(0);
  await preview.click();
  await review.click();
  await page.getByRole("button", { name: "اقلام و تسویه را تأیید می‌کنم؛ ثبت تعویض" }).click();
  await expect.poll(() => posted).toMatchObject({ replacements: [{ discountAmount: "50000", adjustmentReason: "تخفیف توافق‌شده" }] });
});

for (const enabled of [false, true]) test(`exchange replacement fractional policy=${enabled}, Persian exact input`, async ({ page, api }) => {
  fixture(api);
  api.defaults["GET /pos/policy"] = { requireCustomer: false, allowFractionalQty: enabled };
  const requests: unknown[] = [];
  api.handlers.set("POST /exchanges/quote", async route => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ json: api.defaults["POST /exchanges/quote"] });
  });
  await choose(page);
  await page.getByRole("tab", { name: "تعویض", exact: true }).click();
  await page.getByRole("button", { name: /اصلاح همان کالا نزد مشتری/ }).click();
  await page.getByLabel("دلیل تخفیف یا تغییر قیمت قلم 1").fill("اصلاح قیمت مورد توافق");
  await page.getByLabel("تعداد جایگزین 1").fill("۰٫۱۲۵");
  const button = page.getByRole("button", { name: "۱. محاسبه و بررسی تسویه", exact: true });
  if (!enabled) { await expect(button).toBeDisabled(); expect(requests).toEqual([]); }
  else {
    await button.click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0]).toMatchObject({ replacements: [{ variationId: "v1", qty: "0.125" }] });
  }
});

test("phone results are explicit choices with pagination; not-found recovery never reposts", async ({ page, api }) => {
  fixture(api);
  api.handlers.set("GET /invoices/by-phone", async (route, url) => {
    expect(url.searchParams.get("phone")).toBe("۰۹۱۲۰۰۰۰۰۰۰");
    await route.fulfill({ json: { invoices: [{ id: "i1", number: "F-TEST-1", payableAmount: "2000000" }], next: "next-1" } });
  });
  await page.goto("/"); await openZone(page, "مرجوعی و تعویض");
  await page.getByLabel("جست‌وجو با", { exact: true }).selectOption("phone");
  await page.getByLabel("شماره همراه", { exact: true }).fill("۰۹۱۲۰۰۰۰۰۰۰");
  await page.getByRole("button", { name: "پیدا کن", exact: true }).click();
  await expect(page.getByRole("button", { name: "صفحه بعد", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /F-TEST-1/ }).click();
  await expect(page.getByRole("button", { name: "اضافه کردن پیراهن آزمایشی", exact: true })).toBeVisible();
  const key = "11111111-1111-4111-8111-111111111111";
  await page.evaluate(k => localStorage.setItem("labelmod.return-operation.22222222-2222-4222-8222-222222222222", JSON.stringify({
    key: k, kind: "exchanges", userId: "22222222-2222-4222-8222-222222222222" })), key);
  api.defaults[`GET /exchanges/status/${key}`] = { status: "not_found" };
  await page.reload();
  await page.getByRole("button", { name: "بررسی وضعیت", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("نتیجه هنوز معلوم نیست");
  await expect(page.getByRole("button", { name: "پیدا کن", exact: true })).toBeDisabled();
  expect(api.calls.filter(c => c === "POST /exchanges")).toHaveLength(0);
});

for (const kind of ["returns", "exchanges"] as const) {
  test(`${kind}: lost before server survives reload and explicitly retries identical key and body`, async ({ page, api }, testInfo) => {
    fixture(api);
    const requests: Array<{ key: string; body: string | null }> = [];
    api.handlers.set(`POST /${kind === "returns" ? "returns/commit" : kind}`, async route => {
      requests.push({ key: route.request().headers()["idempotency-key"]!, body: route.request().postData() });
      api.defaults[`GET /${kind}/status/${requests[0]!.key}`] = { status: "not_found" };
      if (requests.length === 1) await route.fulfill({ status: 502, json: { error: { code: "before_server", message: "درخواست به سرور نرسید" } } });
      else await route.fulfill({ json: { status: "posted", number: "RECOVERED-1" } });
    });
    await choose(page);
    if (kind === "returns") {
      await page.getByRole("button", { name: "۱. بررسی مرجوعی", exact: true }).click();
      await page.getByRole("button", { name: "اقلام و مبلغ را تأیید می‌کنم؛ ثبت مرجوعی", exact: true }).click();
    } else {
      await page.getByRole("tab", { name: "تعویض", exact: true }).click();
      await page.getByRole("button", { name: /اصلاح همان کالا نزد مشتری/ }).click();
      await page.getByLabel("دلیل تخفیف یا تغییر قیمت قلم 1").fill("اصلاح قیمت مورد توافق");
      await page.getByRole("button", { name: "۱. محاسبه و بررسی تسویه", exact: true }).click();
      await page.getByRole("button", { name: "۲. بررسی نهایی تعویض", exact: true }).click();
      await page.getByRole("button", { name: "اقلام و تسویه را تأیید می‌کنم؛ ثبت تعویض", exact: true }).click();
    }
    await expect.poll(() => requests.length).toBe(1);
    await page.reload();
    await page.getByRole("button", { name: "بررسی وضعیت", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("نتیجه هنوز معلوم نیست");
    expect(requests).toHaveLength(1);
    await page.getByRole("button", { name: "ارسال دوباره همان عملیات", exact: true }).click();
    await fontsReady(page); await page.screenshot({ path: testInfo.outputPath(`${kind}-retry-synthetic.png`), fullPage: true });
    expect(requests).toHaveLength(1);
    await page.getByRole("button", { name: "همان درخواست را با همان شناسه ارسال کن", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("عملیات RECOVERED-1 ثبت شد.");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
  });
}

for (const hasOriginal of [false,true]) test(`original receipt number opens replacement items for another return (original goods remaining: ${hasOriginal})`, async ({page,api}) => {
  fixture(api);
  const receiptSources = [...(hasOriginal ? [{id:"i1",items:"پیراهن آزمایشی"}] : []),{id:"i2",items:"جکت جایگزین · آبی · XL"}];
  const before = api.defaults["GET /invoices/i1/returnable"] as {lines: Record<string,unknown>[]};
  api.defaults["GET /invoices/i1/returnable"] = {...before,lines:hasOriginal ? before.lines : [],receiptSources};
  api.defaults["GET /invoices/i2"] = {...invoice,id:"i2",lines:[{...invoice.lines[0],id:"l2",productName:"جکت جایگزین"}]};
  api.defaults["GET /invoices/i2/returnable"] = {...before,invoiceId:"i2",lines:[{...before.lines[0],invoiceLineId:"l2"}],receiptSources};
  api.defaults["GET /invoices/i2/refund-sources"] = { payments:[] };
  api.defaults["POST /invoices/i2/return-account"] = api.defaults["POST /invoices/i1/return-account"];
  await page.goto("/"); await openZone(page,"مرجوعی و تعویض");
  await page.getByLabel("شماره فاکتور",{exact:true}).fill(invoice.number);
  await page.getByRole("button",{name:"پیدا کن",exact:true}).click();
  if (hasOriginal) await page.getByRole("combobox",{name:"اقلام خرید یا تعویض برای این عملیات"}).selectOption("i2");
  const quote = page.waitForRequest(r=>r.url().includes("/invoices/i2/return-account") && r.method()==="POST");
  await page.getByRole("button",{name:"اضافه کردن جکت جایگزین",exact:true}).click();
  expect((await quote).postDataJSON().lines[0]).toEqual({invoiceLineId:"l2",qty:"1"});
  await expect(page.getByRole("button",{name:"اضافه کردن پیراهن آزمایشی",exact:true})).toHaveCount(0);
});

test("pending exchange remains accessible after the original is returned",async({page,api})=>{
  fixture(api);
  let open=false;
  api.handlers.set("GET /open-exchanges",async route=>{await route.fulfill({json:{cases:open?[{
    id:"case1",version:1,number:invoice.number,invoiceId:"i1",original:"پالتو",warehouseId:"w1",
    openedAt:invoice.occurredAt,customer:"مشتری تست",credit:"1000000",items:[]
  }]:[]}});});
  api.handlers.set("POST /open-exchanges",async route=>{
    const body=route.request().postDataJSON();
    expect(body).toMatchObject({action:"open",invoiceId:"i1",confirmed:true,lines:[{invoiceLineId:"l1",qty:"1"}]});
    open=true;
    await route.fulfill({json:{id:"case1"}});
  });
  await choose(page);
  await page.getByRole("tab",{name:"تعویض",exact:true}).click();
  await page.getByText("تعویض در چند نوبت",{exact:false}).click();
  await page.getByRole("button",{name:"ثبت برگشت و باز نگه داشتن تعویض"}).click();
  await page.getByRole("button",{name:"کالا را تحویل گرفتم؛ ثبت برگشت"}).click();
  await expect(page.getByText("هنوز کالایی نزد مشتری نیست.")).toBeVisible();
  const refund=page.getByRole("button",{name:"بازپرداخت کامل و بستن تعویض",exact:true});
  await expect(refund).toBeVisible();
  await expect(page.getByText("برگشت به فروشگاه",{exact:false})).toContainText("پالتو");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
  let closes=0;
  api.handlers.set("POST /open-exchanges",async route=>{
    const key=route.request().headers()["idempotency-key"];
    expect(route.request().postDataJSON()).toMatchObject({action:"close",id:"case1",version:1,difference:"-1000000",method:"transfer",reference:"128119"});
    closes++;
    open=false;
    api.defaults[`GET /open-exchanges/status/${key}`]={id:"case1"};
    await route.fulfill({status:503,json:{error:{message:"نتیجه نامعلوم",code:"timeout"}}});
  });
  await page.getByLabel("روش بازپرداخت انجام‌شده").selectOption("transfer");
  await expect(refund).toBeDisabled();
  await page.getByLabel("شماره پیگیری").fill("   ");
  await expect(refund).toBeDisabled();
  await page.getByLabel("شماره پیگیری").fill("123");
  await page.getByLabel("روش بازپرداخت انجام‌شده").selectOption("cash");
  await expect(page.getByLabel("شماره پیگیری")).toHaveCount(0);
  await page.getByLabel("روش بازپرداخت انجام‌شده").selectOption("card");
  await expect(page.getByLabel("شماره پیگیری")).toHaveValue("");
  await expect(refund).toBeDisabled();
  await page.getByLabel("روش بازپرداخت انجام‌شده").selectOption("transfer");
  await page.getByLabel("شماره پیگیری").fill("128119");
  await refund.click();
  await page.getByRole("button",{name:"مبلغ را پس دادم؛ ثبت تسویه"}).click();
  await page.getByRole("dialog").getByRole("button",{name:/بررسی وضعیت/}).click();
  await expect(page.getByText(/تعویض فاکتور .* تسویه شد/)).toBeVisible();
  expect(closes).toBe(1);
});

test("invoice starts exchange with a single eligible line and no write",async({page,api},info)=>{
  fixture(api);
  const unit = {...invoice.lines[0]!,qty:"1",netAmount:"1000000"};
  const items=[unit,{...unit,id:"l2",lineNo:2,variationId:"v2",sku:"TEST-XL"}];
  api.defaults["GET /invoices/i1/overview"]={invoice:{...invoice,lines:items,sellerName:"فروشندهٔ نمونه",createdByName:"صندوق‌دار نمونه"},remaining:"0",received:"2000000",
    payments:[{id:"p1",amount:"2000000",status:"succeeded",direction:"in",kind:"cash",name:"نقد",settlement_id:null,settled_at:null,fee_amount:"0"}],
    variants:[{id:"l1",size:"M",color:"مشکی"},{id:"l2",size:"XL",color:"سفید"}],exchangeLines:[{id:"l1",owner:"i1",qty:"1"}]};
  await page.goto("/?page=invoices&invoices.id=i1");
  const action=page.locator(".exchange-line");
  await expect(action).toHaveCount(1);
  await expect(action).toHaveAccessibleName(/TEST-M/);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  const mobile = page.viewportSize()!.width < 700;
  await page.screenshot({path:info.outputPath("invoice.png"),fullPage:!mobile});
  if (mobile) {
    await page.locator(".invoice-operations").scrollIntoViewIfNeeded();
    const hold = page.getByRole("button",{name:"تعلیق برای بررسی"});
    await expect(hold).toBeInViewport({ratio:1});
    await expect.poll(() => hold.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2));
    })).toBe(true);
    await page.screenshot({path:info.outputPath("invoice-operations.png")});
  }
  await action.click();
  await expect(page.getByRole("button",{name:"کم کردن پیراهن آزمایشی",exact:true})).toBeEnabled();
  await page.getByRole("button",{name:"بستن فرم",exact:true}).click();
  expect(api.calls.some(c=>c.startsWith("POST /exchanges/")&&!c.startsWith("POST /exchanges/quote"))).toBe(false);
});

test("invoice layout separates the back link, cards and review controls", async ({page, api}) => {
  fixture(api);
  api.defaults["GET /invoices/i1/overview"] = {invoice, payments:[], remaining:"0", received:"2000000"};
  await page.goto("/?page=invoices&invoices.id=i1");
  const field = page.getByLabel("دلیل عملیات", {exact:true});
  await expect(field).toBeVisible();
  await fontsReady(page);
  const detail = page.locator(".invoice-detail");
  // Measure the resting layout, not the header's entrance transform.
  await detail.locator(".invoice-detail-head").evaluate(async header => {
    await Promise.allSettled(header.getAnimations().map(animation => animation.finished));
  });
  const cards = await detail.locator(":scope > .solid, :scope > .invoice-back").evaluateAll(nodes =>
    nodes.map(el => { const {top, bottom} = el.getBoundingClientRect(); return {top, bottom}; }));
  expect(cards.length).toBeGreaterThanOrEqual(5);
  for (const [i, card] of cards.entries()) {
    if (i) expect.soft(card.top - cards[i-1]!.bottom, "gap before card " + i).toBeGreaterThanOrEqual(12);
  }
  const input = (await field.boundingBox())!;
  const hold = (await page.getByRole("button",{name:"تعلیق برای بررسی"}).boundingBox())!;
  const width = (await detail.boundingBox())!.width;
  if (width >= 700) {
    expect.soft(input.width).toBeLessThanOrEqual(440);
    expect.soft(hold.width).toBeLessThanOrEqual(240);
    expect.soft(Math.abs(input.y - hold.y)).toBeLessThan(5);
    expect(input.x - hold.x - hold.width).toBeGreaterThanOrEqual(8);
  } else {
    expect(hold.y - input.y - input.height).toBeGreaterThanOrEqual(8);
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test("archiving a draft never borrows or changes the review reason", async ({page,api}) => {
  api.defaults["GET /invoices/i1/overview"] = {invoice:{...invoice,status:"draft"}, payments:[],canManage:true};
  await page.goto("/?page=invoices&invoices.id=i1");
  const hold = page.getByLabel("دلیل عملیات",{exact:true});
  await hold.fill("بررسی شیفت");
  const toggle = page.getByRole("button",{name:"حذف از فهرست",exact:true});
  await toggle.click();
  const archive = page.getByLabel("دلیل حذف از فهرست");
  await expect(archive).toHaveValue("");
  await expect(page.getByRole("button",{name:"تأیید حذف از فهرست"})).toBeDisabled();
  await archive.fill("تکراری");
  await expect(hold).toHaveValue("بررسی شیفت");
  await toggle.click();
  await toggle.click();
  await expect(archive).toHaveValue("");
  expect(api.calls.filter(c=>c.startsWith("POST /invoices/"))).toEqual([]);
});
