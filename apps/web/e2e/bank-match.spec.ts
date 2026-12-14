import { test, expect } from "./fixtures";

const url = "/?page=treasury&treasury.tab=deposits";
const batch = {id:"new",number:null,status:"draft",matchedWorkflow:true,terminal:"کارت‌خوان",bank:"بانک اصلی",
  from:"2026-09-11",to:"2026-09-12",expected:"100000000",fee:"0",gross:"100000000",
  remaining:"100000000",received:"0",deposits:[]};
const old = {...batch,id:"old",status:"posted",matchedWorkflow:false,number:"S-123",received:null,remaining:"0"};
const today="2026-09-14";

test("bank match records only the confirmed deposit and keeps legacy read-only",async ({page,api})=>{
  const posted:unknown[]=[];
  api.defaults["GET /treasury/deposits"]={today,rows:[old]};
  api.handlers.set("POST /treasury/deposits/prepare",async route=>{
    api.defaults["GET /treasury/deposits"]={today,rows:[batch,old]};
    await route.fulfill({json:{prepared:1,skipped:[]}});
  });
  api.handlers.set("POST /treasury/deposits/new/confirm",async route=>{
    posted.push(route.request().postDataJSON());
    api.defaults["GET /treasury/deposits"]={today,rows:[{...batch,remaining:"20000000",received:"80000000",
      deposits:[{ref:"ABC123",on:today,amount:"80000000"}]},old]};
    await route.fulfill({json:{id:"d1",replayed:false}});
  });
  await page.goto(url);
  await page.getByText(/تسویه‌های بسته‌شده/).click();
  await expect(page.getByText(/ثبت قبلی دفتر/)).toBeVisible();
  await expect(page.getByRole("button",{name:"بررسی و ثبت واریز"})).toHaveCount(0);
  await page.getByRole("button",{name:"محاسبهٔ سررسیدها"}).click();
  await page.getByRole("button",{name:"بررسی و ثبت واریز"}).click();
  const amount=page.getByLabel("مبلغ این واریز");
  await amount.fill("10000001");
  await expect(page.getByText(/حداکثر برابر مانده/)).toBeVisible();
  await amount.fill("۸۰۰۰۰۰۰");
  await page.getByLabel("شماره پیگیری بانک").fill("ABC123");
  const submit=page.getByRole("button",{name:"تأیید و ثبت در بانک"});
  await expect(submit).toBeDisabled();
  await page.getByLabel(/با گردش بانک تطبیق/).check();
  await expect(submit).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await submit.click();
  await expect(page.getByText(/کسری قابل پیگیری/)).toBeVisible();
  await expect(page.getByRole("button",{name:"ثبت واریز بعدی"})).toBeVisible();
  expect(posted).toEqual([{branchId:"b1",remaining:"100000000",amount:"80000000",on:today,reference:"ABC123"}]);
});

test("bank match repeats the same request key after a lost response",async ({page,api})=>{
  const keys:string[]=[];
  api.defaults["GET /treasury/deposits"]={today,rows:[batch]};
  api.handlers.set("POST /treasury/deposits/new/confirm",async route=>{
    keys.push(route.request().headers()["idempotency-key"]!);
    if(keys.length===1) return route.fulfill({status:503,json:{error:{code:"unavailable",message:"پاسخ نامشخص"}}});
    api.defaults["GET /treasury/deposits"]={today,rows:[old]};
    await route.fulfill({json:{id:"d1",replayed:true}});
  });
  await page.goto(url);
  await page.getByRole("button",{name:"بررسی و ثبت واریز"}).click();
  await page.getByRole("button",{name:"کل مانده واریز شده"}).click();
  await page.getByLabel("شماره پیگیری بانک").fill("REF2");
  await page.getByLabel(/با گردش بانک تطبیق/).check();
  const submit=page.getByRole("button",{name:"تأیید و ثبت در بانک"});
  await submit.click();
  await expect(page.getByRole("button",{name:"بازخوانی واریزها"})).toBeVisible();
  await submit.click();
  await expect(page.getByText(/دورهٔ بازی در فهرست نیست/)).toBeVisible();
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0],keys[0]]);
});
