import type { Page } from "@playwright/test";
import {test,expect,customer,settings,type MockApi} from "./fixtures";
function setup(api:MockApi){
 const user={...customer,id:"c1",fullName:"مشتری آزمایشی",consentMarketing:false,consentSms:false,receiptPreference:true,marketingPreference:true};
 api.defaults["GET /customers"]={customers:[user]};
 api.defaults["GET /customers/c1"]={customer:user,invoices:[]};
 api.defaults["GET /measure-keys"]={keys:[]};
 api.defaults["GET /customers/c1/measures"]={measures:[]};
 return user;
}
const file=(page:Page)=>page.getByRole("table",{name:"فهرست مشتریان؛ مبلغ‌ها به تومان"}).locator("tbody tr").first().getByRole("button",{name:"پرونده"});
test("paused store: list, individual state and single-field PATCH",async({page,api})=>{
 const u=setup(api);const writes:unknown[]=[];
 api.handlers.set("PATCH /customers/c1",async route=>{
 const body=route.request().postDataJSON();writes.push(body);
 if("consentSms" in body)u.receiptPreference=body.consentSms;
 if("consentMarketing" in body)u.marketingPreference=body.consentMarketing;
 await route.fulfill({json:u});
 });
 await page.goto("/?page=customers");
 await expect(page.locator("tbody tr").first()).toContainText("خاموش");await file(page).click();
 const r=page.getByRole("checkbox",{name:/پیامک فاکتور/}),m=page.getByRole("checkbox",{name:/پیامک تبلیغاتی/});
 await expect(r).toBeChecked();await expect(m).toBeChecked();
 await expect(page.getByText(/در تنظیمات فروشگاه برای همه خاموش است/)).toHaveCount(2);
 await m.click();await expect(m).not.toBeChecked();await expect(r).toBeChecked();await expect(r).toBeEnabled();
 await r.click();await expect(r).not.toBeChecked();await expect(m).not.toBeChecked();await expect(r).toBeEnabled();
 expect(writes).toEqual([{consentMarketing:false},{consentSms:false}]);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
test("empty marketing audience with existing customers",async({page,api})=>{
 setup(api);await page.goto("/?page=customers");await expect(file(page)).toBeVisible();
 api.defaults["GET /customers"]={customers:[]};
 await page.getByLabel("دریافت پیامک").selectOption("marketing");
 await expect.poll(()=>api.calls.some(c=>c.includes("audience=marketing"))).toBe(true);
 await expect(page.getByText("مشتری‌ای با این فیلترها پیدا نشد.")).toBeVisible();
 setup(api);
 await page.getByRole("button",{name:"پاک کردن فیلترها"}).click();
 await expect(file(page)).toBeVisible();
});
test("failed save keeps original preference and shows error",async({page,api})=>{
 const user=setup(api);
 api.handlers.set("PATCH /customers/c1",async route=>{await route.fulfill({status:403,json:{error:{message:"خطای آزمایش",code:"forbidden"}}})});
 await page.goto("/?page=customers");await file(page).click();
 const m=page.getByRole("checkbox",{name:/پیامک تبلیغاتی/});await m.click();
 await expect(page.getByRole("alert").filter({hasText:"خطای آزمایش"})).toBeVisible();
 await expect(m).toBeChecked();await expect(m).toBeEnabled();
 const retry=page.getByRole("button",{name:"تلاش دوباره"});
 await expect(retry).toBeInViewport({ratio:1});
 await expect.poll(()=>retry.evaluate(button=>{
   const rect=button.getBoundingClientRect();
   return button.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
 })).toBe(true);
 api.handlers.set("PATCH /customers/c1",async route=>{
   user.marketingPreference=false;
   await route.fulfill({json:user});
 });
 await retry.click();
 await expect(m).not.toBeChecked();
 await expect(retry).toHaveCount(0);
});

test("routing label after saving global preference and after reload",async({page,api})=>{
 const row=(key:string,label:string)=>({key:"notify.customer_"+key,label,value:true,kind:"bool",description:label,help:null,unit:null,requiresApproval:false,isEditable:true,canEdit:true,permission:"settings.manage",updatedAt:"2026-01-01T00:00:00Z",updatedBy:null});
 const r=row("receipts","دریافت رسید خرید برای مشتریان"),m=row("offers","دریافت پیشنهادها برای مشتریان");
 api.defaults["GET /settings"]={groups:[{key:"notify",title:"اعلان‌ها",subtitle:null,settings:[r,m]}]};
 const routing={enabled:true,provider:"melipayamak",sender:"1000",invoiceEnabled:true,customerReceiptsEnabled:true,hasPublicUrl:true,chequeEnabled:false};
 api.defaults["GET /settings/melipayamak-credential"]={accountName:"lab",hasKey:true,revision:1,storageReady:true,canEdit:true,routing};
 for(const item of [r,m])api.handlers.set("PATCH /settings/"+item.key,async route=>{
 item.value=route.request().postDataJSON().value;
 routing.customerReceiptsEnabled=r.value;
 await route.fulfill({json:item});
 });
 await page.goto("/");await settings(page,"sms","پیامک و اعلان‌ها");
 const status=page.getByText(/^رسید خرید ·/);
 await expect(status).toContainText("طبق تنظیم پرونده");
 await status.click();
 const first=page.locator('[data-setting="'+r.key+'"]');
 await first.locator("label.switch").click();
 await page.locator(".sms-nav").getByRole("button",{name:"اتصال"}).click();
 await page.locator(".sms-nav").getByRole("button",{name:/مشتریان.*ذخیره‌نشده/}).click();
 await expect(first.getByRole("switch")).not.toBeChecked();
 await first.getByRole("button",{name:"بازگردانی"}).click();
 await expect(first.getByRole("switch")).toBeChecked();
 for(const item of [r,m]){
 const box=page.locator('[data-setting="'+item.key+'"]');
 const control=box.getByRole("switch");await box.locator("label.switch").click();
 await box.getByRole("button",{name:/ذخیره/}).click();
 await expect(box.getByRole("status").filter({hasText:"ذخیره شد"})).toBeVisible();
 await expect(control).not.toBeChecked();
 expect(item.value).toBe(false);
 }
 await page.getByRole("button",{name:"نمای کلی",exact:true}).click();
 await expect(status).toContainText("دریافت رسید برای همه خاموش است");
 await page.reload();await expect(status).toContainText("دریافت رسید برای همه خاموش است");
});


test("invoice shows why SMS was skipped, distinguishes acceptance from delivery",async({page,api})=>{
  const invoice={id:"test",number:"501",channel:"pos",status:"paid",occurredAt:"2026-11-23T12:00:00Z",payableAmount:"129000000",lines:[]};
  const key="GET /invoices/test/overview";
  api.defaults[key]={invoice,payments:[],smsReceipt:{state:"skipped",reason:"ارسال پیامک فروشگاه خاموش است"}};
  await page.goto("/?page=invoices&invoices.id=test");
  const receipt=page.getByRole("region",{name:"وضعیت پیامک رسید"});
  await expect(receipt).toContainText("ارسال نشد");
  await expect(receipt).toContainText("علت در زمان بررسی ارسال");
  await expect(receipt).toContainText("ارسال پیامک فروشگاه خاموش است");
  api.defaults[key]={invoice,payments:[],smsReceipt:{state:"accepted",provider:"melipayamak",reference:"456123"}};
  await page.reload();
  await expect(receipt).toContainText("پذیرفته‌شده");
  await expect(receipt).toContainText("456123");
  await expect(receipt).toContainText("تحویل به گوشی هنوز تأیید نشده است");
});
