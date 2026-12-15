import { settings,openZone } from "./fixtures";
import { test, expect } from "./fixtures";

test("MelliPayamak settings rotate, preserve and explicitly clear a write-only key", async ({ page, api }) => {
  api.defaults["GET /settings"] = { groups: [{ key: "notify", title: "اعلان‌ها", subtitle: null, settings: [] }] };
  let state = { accountName: "پنل قدیمی", hasKey: true, revision: 2, storageReady: true, canEdit: true };
  api.handlers.set("GET /settings/melipayamak-credential", async route => { await route.fulfill({ json: state }); });
  const submissions: Record<string, unknown>[] = [];
  api.handlers.set("PUT /settings/melipayamak-credential", async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    submissions.push(body);
    state = { ...state, accountName: String(body.accountName), revision: state.revision + 1, hasKey: !body.clearKey };
    await route.fulfill({ json: state });
  });
  await page.goto("/"); await settings(page, "sms", "پیامک و اعلان‌ها");
  await page.getByRole("button",{name:"اتصال",exact:true}).click();
  const key = page.getByLabel("کلید API جدید ملی‌پیامک", { exact: true });
  const account = page.getByLabel("نام حساب / نام کاربری پنل (اختیاری)", { exact: true });
  const save = page.getByRole("button", { name: "ذخیرهٔ اتصال ملی‌پیامک", exact: true });
  await expect(key).toHaveAttribute("type", "password"); await expect(key).toHaveValue("");
  await account.fill("پنل جدید"); await key.fill("test-key-no-real-secret"); await save.click();
  await expect(key).toHaveValue("");
  expect(submissions[0]).toMatchObject({ revision: 2, accountName: "پنل جدید", apiKey: "test-key-no-real-secret", clearKey: false });
  await account.fill("نام بدون تعویض کلید"); await save.click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1]).not.toHaveProperty("apiKey");
  await page.getByRole("checkbox", { name: /حذف کلید ذخیره‌شده/ }).check(); await page.getByRole("button",{name:"تأیید حذف کلید"}).click();
  await expect(page.getByText("هنوز کلیدی ذخیره نشده است.", { exact: true })).toBeVisible();
  expect(submissions[2]).toMatchObject({ clearKey: true });
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("test-key-no-real-secret");
});

test("MelliPayamak settings show concurrent-update failure without claiming success", async ({ page, api }) => {
  api.defaults["GET /settings"] = { groups: [{ key: "notify", title: "اعلان‌ها", subtitle: null, settings: [] }] };
  api.defaults["GET /settings/melipayamak-credential"] = { accountName: "", hasKey: false, revision: 0, storageReady: true, canEdit: true };
  api.handlers.set("PUT /settings/melipayamak-credential", async route => {
    await route.fulfill({ status: 409, json: { error: { code: "credential_conflict", message: "تنظیم اتصال هم‌زمان تغییر کرده؛ صفحه را تازه کنید" } } });
  });
  await page.goto("/"); await settings(page, "sms", "پیامک و اعلان‌ها");
  await page.getByRole("button",{name:"اتصال",exact:true}).click();
  await page.getByLabel("کلید API جدید ملی‌پیامک", { exact: true }).fill("test-new-key");
  await page.getByRole("button", { name: "ذخیرهٔ اتصال ملی‌پیامک", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("هم‌زمان تغییر کرده");
  await expect(page.getByRole("alert")).toBeInViewport();
  api.defaults["GET /settings/melipayamak-credential"]={accountName:"lab",hasKey:true,revision:1,storageReady:true,canEdit:true};
  await page.getByRole("button",{name:/دریافت نسخهٔ تازه/}).click();
  await expect(page.getByText(/پیش‌نویس شما حفظ شد/)).toBeVisible();
  await expect(page.getByLabel(/نام حساب \//)).toHaveValue("lab");
  await expect(page.getByLabel("کلید API جدید ملی‌پیامک",{exact:true})).toHaveValue("test-new-key");
  await expect(page.getByText("تنظیم اتصال ذخیره شد.", { exact: false })).toHaveCount(0);
  let asked=false;
  page.once("dialog", async dialog=>{asked=dialog.type()==="confirm";await dialog.dismiss();});
  await openZone(page,"داشبورد");
  expect(asked).toBe(true);
  await expect(page.getByLabel("کلید API جدید ملی‌پیامک",{exact:true})).toHaveValue("test-new-key");
});

test("MelliPayamak settings respect permission and missing secure storage", async ({ page, api }) => {
  api.defaults["GET /settings"] = { groups: [{ key: "notify", title: "اعلان‌ها", subtitle: null, settings: [] }] };
  api.defaults["GET /settings/melipayamak-credential"] = { accountName: "", hasKey: false, revision: 0, storageReady: false, canEdit: false };
  await page.goto("/"); await settings(page, "sms", "پیامک و اعلان‌ها");
  await page.getByRole("button",{name:"اتصال",exact:true}).click();
  await expect(page.getByLabel("کلید API جدید ملی‌پیامک", { exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "ذخیرهٔ اتصال ملی‌پیامک", exact: true })).toBeDisabled();
  expect(api.calls.filter(c => c.startsWith("PUT /settings/melipayamak-credential"))).toHaveLength(0);
});

test("keyboard and touch expose pattern instructions and the report follows the owner's order",async({page,api})=>{
  api.defaults["GET /settings"]={groups:[{key:"notify",title:"اعلان‌ها",subtitle:null,settings:[]}]};
  api.defaults["GET /settings/melipayamak-credential"]={accountName:"",hasKey:false,revision:1,storageReady:true,canEdit:true,
    digestCopy:"فروش {حضوری}"};
  await page.goto("/");await settings(page,"sms","پیامک و اعلان‌ها");
  await page.getByRole("button",{name:"ورود",exact:true}).click();
  const help=page.getByRole("button",{name:"راهنمای الگوی خدماتی"});
  await help.focus();
  await expect(page.getByRole("tooltip")).toBeVisible();
  await help.press("Escape");await expect(page.getByRole("tooltip")).toHaveCount(0);
  await help.click();await expect(page.getByRole("tooltip")).toBeVisible();
  await page.getByRole("button",{name:"گزارش و هشدار",exact:true}).click();
  await page.getByLabel("متن و ترتیب عددها").fill("جمع {جمع} و سایت {سایت}");
  await expect(page.getByText("جمع ۱٬۵۰۰٬۰۰۰ و سایت ۴۰۰٬۰۰۰")).toBeVisible();
  await expect(page.getByText("جمع {0} و سایت {1}")).toBeVisible();
});

test("SMS settings isolate drafts, support local digits, show masked history and invalidate stale feedback",async({page,api})=>{
  api.defaults["GET /settings"]={groups:[{key:"notify",title:"اعلان‌ها",subtitle:null,settings:[]}]};
  const cred={accountName:"lab",hasKey:true,revision:1,storageReady:true,canEdit:true,
    digestCopy:"جمع {جمع}",history:[], receipts:[{id:"id",number:"42",provider:"melipayamak",tail:"1234",
      at:"2026-01-01T12:00:00Z",state:"accepted",reference:"456123"}]};
  api.defaults["GET /settings/melipayamak-credential"]={...cred,routing:{provider:"melipayamak",enabled:true}};
  api.defaults["POST /settings/melipayamak-credit"]={credit:0};
  const submitted:Record<string,unknown>[]=[];
  api.handlers.set("PUT /settings/melipayamak-credential",async route=>{
    const body=route.request().postDataJSON();
    submitted.push(body);
    await route.fulfill({json:{...cred,...body,revision:2}});
  });
  await page.goto("/");await settings(page,"sms","پیامک و اعلان‌ها");
  await page.getByRole("button",{name:"استعلام اعتبار ملی‌پیامک"}).click();
  await expect(page.getByText(/اعتبار حساب صفر/)).toBeInViewport();
  const part=(name:RegExp)=>page.locator(".sms-nav").getByRole("button",{name});
  await part(/اتصال/).click();
  await page.getByRole("button",{name:/تست اتصال/}).click();
  await expect(page.getByText(/اعتبار حساب صفر/)).toBeVisible();
  const key=page.getByLabel("کلید API جدید ملی‌پیامک",{exact:true});
  await key.fill("test-preserved");
  await expect(page.getByText(/اعتبار حساب صفر/)).toHaveCount(0);
  const remove=page.getByRole("checkbox",{name:/حذف کلید/});
  await remove.check();await remove.uncheck();
  await expect(key).toHaveValue("test-preserved");
  await part(/ورود/).click();
  const code=page.getByLabel(/شناسهٔ پترن ورود/);
  await code.fill("۰");
  const save=page.getByRole("button",{name:/ذخیرهٔ الگوهای/});
  await expect(save).toBeDisabled();
  await code.fill("١٢۳");await expect(code).toHaveValue("123");
  await page.getByLabel(/رونوشت متن/).fill("کد {0}");
  await save.click();await expect(page.getByText(/این قسمت ذخیره شد/)).toBeVisible();
  expect(submitted[0]).toMatchObject({otpPattern:123,otpCopy:"کد {0}"});
  expect(submitted[0]).not.toHaveProperty("apiKey");
  await code.fill("12");await expect(page.getByText(/این قسمت ذخیره شد/)).toHaveCount(0);
  await part(/تاریخچه/).click();
  await expect(page.getByText(/•••••••1234/)).toBeVisible();
  await part(/اتصال/).click();
  await expect(key).toHaveValue("test-preserved");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
});

test("saving cheque and health switches updates pattern labels without a reload",async({page,api})=>{
  const rows=["cheque_due_sms","health_alerts"].map(key=>({
    key:"notify."+key,label:key,kind:"bool",value:false,canEdit:true,isEditable:true,
    requiresApproval:false,help:null,updatedBy:null,updatedAt:"2026-01-01T00:00:00Z",
  }));
  api.defaults["GET /settings"]={groups:[{key:"notify",title:"اعلان‌ها",subtitle:null,settings:rows}]};
  api.defaults["GET /settings/melipayamak-credential"]={
    accountName:"",hasKey:false,revision:0,storageReady:true,canEdit:true,digestCopy:"جمع {جمع}",
  };
  await page.goto("/");
  await settings(page,"sms","پیامک و اعلان‌ها");
  await page.getByRole("button",{name:"گزارش و هشدار",exact:true}).click();
  for(const item of rows){
    api.handlers.set("PATCH /settings/"+item.key,async route=>{
      await route.fulfill({json:{...item,value:route.request().postDataJSON().value}});
    });
    const row=page.locator('[data-setting="'+item.key+'"]');
    await row.locator("label.switch").click();
    await row.getByRole("button",{name:/ذخیره/}).click();
    await expect(row.getByRole("status").filter({hasText:"ذخیره شد"})).toBeVisible();
  }
  await expect(page.getByLabel(/هشدار چک · فعال/)).toBeVisible();
  await expect(page.getByLabel(/هشدار سامانه · فعال/)).toBeVisible();
});
