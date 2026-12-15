import { test, expect, opsBody, type MockApi } from "./fixtures";
import type { Page } from "@playwright/test";

const id = "33333333-3333-4333-8333-333333333333";
const shift = "44444444-4444-4444-8444-444444444444";
const draft = { id, number: null, branchId: "b1", warehouseId: "w1", shiftId: shift,
  createdBy: "22222222-2222-4222-8222-222222222222", customerId: null, status: "draft", channel: "pos",
  grossAmount: "200000", discountAmount: "0", netAmount: "200000", taxAmount: "0", shippingAmount: "0",
  payableAmount: "200000", paidAmount: "0", receivedAmount: "0", recipientId: null, gift: null,
  occurredAt: "2026-10-10T08:00:00Z", lines: [{ id: "l1", lineNo: 1,
    variationId: "66666666-6666-4666-8666-666666666666", productName: "شلوار کتان", sku: "NAVY-M",
    qty: "2", unitPrice: "100000", netAmount: "200000", discountAmount: "0", listPrice: null,
    priceOverrideReason: null, discountReason: null }] };
async function open(page: Page, api: MockApi, saleCutoffAt?: string) {
  api.defaults["GET /payment-methods"] = { methods: [{ code: "card", name: "کارت‌خوان", kind: "card_reader", requiresRef: true }] };
  api.defaults["GET /shifts/current"] = { id: shift, userId: draft.createdBy, branchId: "b1", status: "open", openingCash: "0", saleCutoffAt };
  api.defaults["GET /gift-options"] = { options: [] };
  api.defaults[`GET /invoices/${id}`] = draft;
  api.defaults[`GET /invoices/${id}/customer`] = { customer: null };
  api.defaults[`GET /invoices/${id}/payments`] = { payments: [] };
  await page.addInitScript(([invoiceId, shiftId]) => localStorage.setItem("labelmod_open_cart", JSON.stringify({invoiceId, shiftId})), [id, shift]);
  await page.goto("/?page=pos&pos.branch=b1&pos.warehouse=w1");
  await expect(page.locator(".lines li")).toContainText("شلوار کتان");
}

for (const manager of [false,true]) {
  test(`draft review from sale tools: ${manager ? "manager" : "temporary"}`,async ({page,api}) => {
    await open(page,api);
    const phone = page.getByRole("textbox",{name:/^موبایل مشتری/});
    await phone.fill("0912");
    const calls: unknown[] = [];
    api.handlers.set(`PATCH /invoices/${id}/review`,async route => {
      calls.push(route.request().postDataJSON());
      await route.fulfill({json:{held:true}});
    });
    await page.getByRole("button",{name:"ابزارهای فروش",exact:true}).click();
    if (manager) {
      await page.getByRole("button",{name:"انتظار برای تصمیم مدیر",exact:true}).click();
      const dialog=page.getByRole("dialog",{name:"انتظار برای تصمیم مدیر"});
      const send=dialog.getByRole("button",{name:"ارسال برای مدیر"});
      await expect(send).toBeDisabled();
      await dialog.getByLabel("دلیل ارجاع").fill("  بررسی کارت A12  ");
      await send.click();
      await expect(page.locator(".pos-alert").filter({hasText:/برای مدیر فرستاده شد/})).toBeVisible();
      expect(calls).toEqual([{hold:true,mode:"manager",reason:"بررسی کارت A12"}]);
    } else {
      await page.getByRole("button",{name:"تعلیق پیش‌نویس و فروش جدید",exact:true}).click();
      await expect(page.locator(".pos-alert").filter({hasText:/پیش‌نویس معلق شد/})).toBeVisible();
      expect(calls).toEqual([{hold:true,mode:"temporary",reason:"تعلیق در صندوق"}]);
    }
    await expect(page.locator(".lines li")).toHaveCount(0);
    await expect(phone).toHaveValue("");
  });
}

test("a failed manager request keeps the cart and the entered reason", async ({page,api}) => {
  await open(page,api);
  api.handlers.set(`PATCH /invoices/${id}/review`,async route=>{
    await route.fulfill({status:409,json:{error:{code:"review_changed",message:"وضعیت بررسی تغییر کرده است."}}});
  });
  await page.getByRole("button",{name:"ابزارهای فروش",exact:true}).click();
  await page.getByRole("button",{name:"انتظار برای تصمیم مدیر",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"انتظار برای تصمیم مدیر"});
  await dialog.getByLabel("دلیل ارجاع").fill("تعیین تکلیف");
  await dialog.getByRole("button",{name:"ارسال برای مدیر"}).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByLabel("دلیل ارجاع")).toHaveValue("تعیین تکلیف");
  await dialog.getByRole("button",{name:"انصراف"}).click();
  await expect(page.locator(".lines li")).toContainText("شلوار کتان");
});

test("manager queue opens the selected invoice and only the reviewer can release it",async ({page,api}) => {
  const requestId="77777777-7777-4777-8777-777777777777";
  const invoice={...draft,managerRequestId:requestId,reviewReason:"تغییر روش دریافت"};
  const overview=`GET /invoices/${id}/overview`;
  api.defaults[overview]={invoice,payments:[],canManage:true,canDecide:true};
  api.defaults["GET /dashboard/operations"]={...opsBody(),managerReviews:{count:1,firstId:id}};
  const decisions: unknown[]=[];
  api.handlers.set(`PATCH /invoices/${id}/review`,async route=>{
    decisions.push(route.request().postDataJSON());
    api.defaults[overview]={invoice:draft,payments:[],canManage:true,
      reviewHistory:[{id:"123",actor:"مدیر",reason:"تأیید مدیر",action:"invoice.manager_resume",at:"2026-09-16T05:00:00.000Z"}]};
    await route.fulfill({json:{held:false}});
  });
  await page.goto("/?page=dashboard&dashboard.tab=ops");
  await page.getByRole("link",{name:"بررسی قدیمی‌ترین درخواست"}).click();
  await expect(page.getByText(/تغییر روش دریافت/)).toBeVisible();
  await expect(page.getByRole("button",{name:/ادامه در صندوق/})).toHaveCount(0);
  await page.getByLabel("دلیل عملیات").fill("تأیید مدیر");
  await page.getByRole("button",{name:"اجازهٔ ادامهٔ فروش"}).click();
  await expect(page.getByText(/تغییر روش دریافت/)).toHaveCount(0);
  expect(decisions).toEqual([{hold:false,requestId,reason:"تأیید مدیر"}]);
  await page.getByText("سابقهٔ تعلیق و تصمیم‌ها").click();
  await expect(page.getByRole("listitem").filter({hasText:"تأیید مدیر"})).toContainText("اجازهٔ ادامهٔ فروش");
  api.defaults[overview]={invoice,payments:[],canManage:false,canDecide:false};
  await page.reload();
  await expect(page.getByText(/تغییر روش دریافت/)).toBeVisible();
  await expect(page.getByRole("button",{name:/ادامه در صندوق|اجازهٔ ادامه|رفع تعلیق|لغو پیش‌نویس|حذف از فهرست/})).toHaveCount(0);
});

test("cashier workspace keeps an always-open customer panel above search and an independent cart without overflow", async ({page, api}, info) => {
  await open(page, api);
  // مشتری اختیاری هم جمع‌شونده نیست: بی هیچ کلیکی دیده می‌شود و پیش از جست‌وجو می‌نشیند.
  const panel = page.locator(".pos-customer-panel");
  await expect(panel).toHaveCount(1);
  await expect(panel.locator("summary, details")).toHaveCount(0);
  await expect(page.getByRole("region", {name:"مشتری",exact:true})).toBeVisible();
  await expect(panel.getByRole("textbox", {name: /^موبایل مشتری/})).toBeVisible();
  const customer = (await panel.boundingBox())!;
  const product = (await page.getByRole("region", {name: "افزودن کالا"}).boundingBox())!;
  expect(customer.y + customer.height).toBeLessThanOrEqual(product.y);
  await expect(page.getByRole("region", {name:"سبد خرید", exact:true}).getByRole("region",{name:"مشتری",exact:true})).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.POS_FLOW_EVIDENCE) await page.screenshot({path: `${process.env.POS_FLOW_EVIDENCE}-${info.project.name}.png`, fullPage: true});
});

test("secondary sale tools disclose by keyboard without mutating the draft and close after an action", async ({page, api}) => {
  await open(page, api);
  const toggle = page.getByRole("button", {name:"ابزارهای فروش",exact:true});
  const discard = page.getByRole("button", {name: "رها کردن سبد", exact: true});
  await expect(discard).toBeHidden();
  await expect(page.getByRole("button", {name: "چاپ پیش‌فاکتور", exact: true})).toBeVisible();
  const writes = () => api.calls.filter(call => /^(POST|PATCH|DELETE) \/(invoices|shifts)/.test(call));
  const before = writes();
  await toggle.focus(); await page.keyboard.press("Enter");
  await expect(discard).toBeVisible();
  await expect(page.getByRole("button", {name: "تعلیق پیش‌نویس و فروش جدید", exact: true})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await discard.focus(); await page.keyboard.press("Escape");
  await expect(discard).toBeHidden(); await expect(toggle).toBeFocused();
  await toggle.click(); await page.getByRole("button", {name: "بستن شیفت", exact: true}).click();
  await expect(discard).toBeHidden();
  await expect(page.getByRole("heading", {name: "بستن شیفت", exact: true})).toBeVisible();
  expect(writes()).toEqual(before);
});

test("the editable unit price is distinct from the total for a quantity of two", async ({page, api}) => {
  await open(page, api);
  const edit = page.getByRole("button", {name: "ویرایش قیمت شلوار کتان", exact: true});
  await expect(edit).toContainText("قیمت واحد"); await expect(edit).toContainText("10٬000");
  await expect(page.locator(".line-total")).toContainText("20٬000");
  await expect(page.locator(".line-total")).not.toHaveRole("button");
  const size = (await edit.boundingBox())!; expect(size.height).toBeGreaterThanOrEqual(44);
  await edit.focus(); await page.keyboard.press("Enter");
  await expect(page.getByLabel(/قیمت واحد/)).toHaveValue("10,000");
  await expect(page.getByLabel(/قیمت واحد/)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(edit).toHaveAttribute("aria-expanded", "false");
});

test("a till left open at Tehran midnight preserves the draft and shows the next opening screen", async ({page, api}) => {
  const cutoff = new Date("2026-11-24T20:30:00Z");
  await page.clock.install({time:new Date(cutoff.getTime()-120_000)});
  await open(page,api,cutoff.toISOString());
  api.handlers.set("GET /shifts/current",route=>route.fulfill({contentType:"application/json",body:"null"}));
  const writes = () => api.calls.filter(call=>/^(POST|PATCH|DELETE) \/(invoices|shifts)/.test(call));
  const before = writes();
  await page.clock.fastForward(121_000);
  await expect(page.getByRole("heading",{name:"شیفت باز نیست"})).toBeVisible();
  expect(writes()).toEqual(before);
});
