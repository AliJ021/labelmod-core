import { test, expect } from "./fixtures";

const occurredAt = "2026-09-26T08:00:00Z";
const invoice = {id:"i1",number:"501",channel:"pos",branchId:"b1",customerId:"c1",
  occurredAt,status:"finalized",payableAmount:"4000000",lines:[]};
const choices = {
  invoices:[{id:"i1",number:"501",occurredAt,due:"4000000"},{id:"i2",number:"502",occurredAt,due:"3000000"}],
  receipts:[{id:"r1",number:"R01",occurredAt,account:"بانک",amount:"6000000",available:"5000000"}],
};

test.beforeEach(({api})=>{
  api.defaults["GET /invoices/i1/overview"] = {invoice,payments:[],canSettle:true,remaining:"4000000"};
  api.defaults["GET /treasury/accounts"] = {accounts:[{id:"bank",name:"بانک",kind:"bank",branchId:"b1"}]};
  api.defaults["GET /treasury/customer-receipts"] = choices;
});

test("credit receipt can settle from invoice without a new financial transaction",async ({page,api})=>{
  const posted:unknown[]=[];
  api.handlers.set("POST /treasury/customer-receipts/r1/allocate",async route=>{
    posted.push(route.request().postDataJSON());
    api.defaults["GET /invoices/i1/overview"]={invoice,payments:[],remaining:"0",canSettle:true,
      linkedReceipts:[{number:"R01",amount:"4000000",at:occurredAt}]};
    await route.fulfill({json:{id:"r1",replayed:false}});
  });
  await page.goto("/?page=invoices&invoices.id=i1");
  await page.getByRole("button",{name:"تسویه فاکتور"}).click();
  await page.getByLabel("منبع تسویه").selectOption("r1");
  await expect(page.getByText(/فاکتور 502/)).toHaveCount(0);
  await page.getByRole("button",{name:"تا سقف مانده"}).click();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByRole("button",{name:/اتصال رسید قبلی/}).click();
  await expect(page.getByText(/پول دوباره ثبت نشد/)).toBeVisible();
  await expect(page.getByText("R01")).toBeVisible();
  await expect(page.getByRole("button",{name:"تسویه فاکتور"})).toHaveCount(0);
  expect(api.calls).not.toContain("POST /treasury/transactions");
  expect(posted).toEqual([{branchId:"b1",customerId:"c1",available:"5000000",
    allocations:[{invoiceId:"i1",expectedDue:"4000000",amount:"4000000"}]}]);
});

test("credit receipt posts one confirmed amount across two sales in treasury",async ({page,api})=>{
  api.defaults["GET /customers"]={customers:[{id:"c1",fullName:"مشتری آزمایشی"}]};
  const posted:unknown[]=[];
  api.handlers.set("POST /treasury/transactions",async route=>{
    posted.push(route.request().postDataJSON());
    await route.fulfill({status:201,json:{id:"new",replayed:false}});
  });
  await page.goto("/?page=treasury&treasury.tab=cash&treasury.purpose=customer_receipt");
  await page.getByLabel("نام یا شماره مشتری").fill("آزمایشی");
  await page.getByRole("button",{name:"مشتری آزمایشی"}).click();
  await page.getByLabel("منبع تسویه").selectOption("new");
  await page.getByLabel("واریز به حساب").selectOption("bank");
  await page.getByLabel("مبلغ دریافتی").fill("۵۰۰۰۰۰");
  await page.getByLabel("سهم فاکتور 501").fill("400000");
  await page.getByLabel("سهم فاکتور 502").fill("200000");
  const submit=page.getByRole("button",{name:"ثبت دریافت جدید"});
  await expect(submit).toBeDisabled();
  await page.getByLabel("سهم فاکتور 502").fill("100000");
  await expect(submit).toBeDisabled();
  await page.getByLabel(/این پول را قبلاً ثبت نکرده/).check();
  await submit.click();
  await expect(page.getByText(/دریافت جدید ثبت شد/)).toBeVisible();
  expect(posted).toEqual([{branchId:"b1",partyId:"c1",partyType:"customer",purpose:"customer_receipt",
    amount:"5000000",toAccountId:"bank",allocations:[
      {invoiceId:"i1",expectedDue:"4000000",amount:"4000000"},
      {invoiceId:"i2",expectedDue:"3000000",amount:"1000000"},
    ]}]);
});
