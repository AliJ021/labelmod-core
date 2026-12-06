import { test, expect } from "./fixtures";

test("journal requires eligible accounts, equal sides and an explanation", async ({page,api}) => {
  api.defaults["GET /accounts"] = {accounts: []};
  const choices = [{code:"6201",name:"اجاره",enabled:true},{code:"6202",name:"حقوق",enabled:true}];
  api.handlers.set("GET /manual-journals",async route=>{await route.fulfill({json:{choices,entries:[]}});});
  const submissions: Record<string, unknown>[] = [];
  api.handlers.set("POST /manual-journals",async route=>{
    submissions.push(route.request().postDataJSON());
    if (submissions.length === 1) {
      await route.abort("connectionreset");
      return;
    }
    await route.fulfill({json:{id:"test-entry"}});
  });
  await page.goto("/?page=settings&settings.tab=accounts");
  async function fillAndSubmit() {
    const section=page.getByText("سند دستی حسابداری",{exact:true});
    await section.focus();
    await section.press("Enter");
    await page.getByLabel("حساب سطر 1",{exact:true}).selectOption("6201");
    await page.getByLabel("حساب سطر 2",{exact:true}).selectOption("6202");
    await page.getByLabel("مبلغ سطر 1 (تومان)",{exact:true}).fill("1000");
    const submit=page.getByRole("button",{name:"ثبت سند",exact:true});
    await expect(submit).toBeDisabled();
    await page.getByLabel("مبلغ سطر 2 (تومان)",{exact:true}).fill("1000");
    await expect(submit).toBeDisabled();
    await page.getByLabel("دلیل اصلاح").fill("اصلاح هزینه ثبت شده");
    await submit.click();
  }
  await fillAndSubmit();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.reload();
  await fillAndSubmit();
  await expect(page.getByRole("status").filter({hasText:"سند ثبت شد."})).toBeVisible();
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toEqual(submissions[0]);
  expect(submissions[0]).toMatchObject({legs:[{code:"6201",amount:"10000",side:"debit"},{code:"6202",amount:"10000",side:"credit"}]});
});

test("purchase-order help is reachable and dismissible by keyboard", async ({page, api}) => {
  api.defaults["GET /purchase-orders"] = [];
  await page.goto("/?page=purchasing&purchasing.tab=orders");
  const trigger=page.getByRole("button",{name:"راهنمای سفارش خرید"});
  await trigger.focus();
  await expect(trigger).toHaveAccessibleDescription(/۱۰ جکت/);
  await trigger.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded","false");
});

test("older manual corrections remain accessible", async ({page,api}) => {
  api.defaults["GET /accounts"] = {accounts: []};
  api.handlers.set("GET /manual-journals",async route=>{
    const older = new URL(route.request().url()).searchParams.get("before") === "cursor";
    await route.fulfill({json:{choices:[],next:older?null:"cursor",entries:[
      {id:older?"original":"cursor",number:older?"J-01":"J-101",description:"سند دستی",reversed:false},
    ]}});
  });
  await page.goto("/?page=settings&settings.tab=accounts");
  await page.getByText("سند دستی حسابداری",{exact:true}).click();
  await page.getByRole("button",{name:"اسناد قدیمی‌تر"}).click();
  await expect(page.getByRole("button",{name:"برگشت سند J-01",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"اسناد جدیدتر"}).click();
  await expect(page.getByRole("button",{name:"برگشت سند J-101",exact:true})).toBeVisible();
});
