/**
 * پیوستگی نقد میان دو شیفت (مهاجرت ۱۲۰، تصمیم مالک ۲۰۲۶/۱۱/۱۵): اختلاف رد نمی‌شود، با دلیل
 * پذیرفته می‌شود.
 *
 * فرم از الگوهای نظام طراحی است (`Field`، `Note`، `SafeAction`) نه کلاس‌های قدیمی ورود.
 * صندوق‌دار کور می‌شمارد: سرور عدد مورد انتظار را نمی‌گوید و صفحه هم نشانش نمی‌دهد. وقتی سرور
 * `opening_cash_mismatch` می‌دهد، کادر دلیل ظاهر می‌شود و بی دلیل دکمه بسته است؛ درخواست دوم
 * همان مبلغ را به‌علاوهٔ دلیل می‌فرستد.
 */
import { test, expect } from "./fixtures";

const shift = "44444444-4444-4444-8444-444444444444";
const actor = "22222222-2222-4222-8222-222222222222";

test("موجودی اول ناهم‌خوان: کادر دلیل، و بی دلیل باز نمی‌شود", async ({ page, api }) => {
  api.defaults["GET /payment-methods"] = { methods: [{ code: "cash", name: "نقد", kind: "cash", requiresRef: false }] };
  api.defaults["GET /gift-options"] = { wraps: [], colors: [], flowers: [] };
  api.defaults["GET /pos/products"] = { products: [], exactVariationId: null };
  api.defaults["GET /shifts/current"] = null;
  const bodies: Array<Record<string, unknown>> = [];
  api.handlers.set("POST /shifts", async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    bodies.push(body);
    if (body.openingNote === undefined) {
      await route.fulfill({ status: 422, json: { error: { code: "opening_cash_mismatch",
        message: "موجودی اول شیفت با شمارش پایان شیفت قبل نمی‌خواند. دوباره بشمارید، یا اگر درست است دلیل اختلاف را بنویسید.",
        correlationId: "req-1" } } });
      return;
    }
    await route.fulfill({ status: 201, json: { id: shift, userId: actor, branchId: "b1", status: "open", openingCash: body.openingCash,
      openedAt: "2026-11-15T07:00:00Z", closedAt: null, countedCash: null, expectedCash: null, variance: null,
      openingExpected: "50000000", openingVariance: "-30000000", openingNote: body.openingNote } });
  });

  await page.goto("/?page=pos&pos.branch=b1&pos.warehouse=w1");
  await expect(page.getByRole("heading", { name: "شیفت باز نیست" })).toBeVisible();
  const reason = page.getByLabel("دلیل اختلاف");
  await expect(reason, "پیش از پاسخ سرور، کادر دلیل نیست").toHaveCount(0);

  await page.getByLabel("موجودی اولیه (تومان)").fill("2000000");
  await page.getByRole("button", { name: "باز کردن شیفت" }).click();

  // اختلاف حالت فرم است، نه خطا: یادداشت هشدار و کادر دلیل، بی نوار خطا.
  const note = page.locator(".page-note[data-tone=warn]");
  await expect(note).toContainText("با شمارش پایان شیفت قبل نمی‌خواند");
  await expect(note, "عدد مورد انتظار نشان داده نمی‌شود (شمارش کور)").not.toContainText("5,000,000");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(reason).toBeVisible();
  const submit = page.getByRole("button", { name: "باز کردن با ثبت اختلاف" });
  await expect(submit, "بی دلیل بسته است").toBeDisabled();
  await reason.fill("شمارش آخر شب اشتباه بود");
  await expect(submit).toBeEnabled();

  // اثر دفتری دارد، پس از الگوی «عمل مالی ایمن» می‌گذرد: خلاصه، پیامد، تأیید.
  await submit.click();
  const dialog = page.getByRole("dialog", { name: "باز کردن شیفت با ثبت اختلاف" });
  await expect(dialog).toContainText("شمارش آخر شب اشتباه بود");
  await expect(dialog).toContainText("مغایرت صندوق");
  // تصمیم مالک (۲۰۲۶/۱۱/۱۵): تا صفحهٔ سند دستی/معکوس ساخته نشده، راه اصلاح حسابدار است، نه ابزاری که نیست.
  await expect(dialog).toContainText("اصلاحش با حسابدار است");
  await expect(dialog).not.toContainText("سند معکوس");
  expect(bodies, "پیش از تأیید هیچ درخواست دومی نرفته").toHaveLength(1);
  await dialog.getByRole("button", { name: "باز کردن شیفت" }).click();

  await expect(page.getByRole("heading", { name: "شیفت باز نیست" })).toHaveCount(0);
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toEqual({ branchId: "b1", openingCash: "20000000" });
  expect(bodies[1]).toEqual({ branchId: "b1", openingCash: "20000000", openingNote: "شمارش آخر شب اشتباه بود" });
  await api.settled();
});

const pageUrl = "/?page=pos&pos.branch=b1&pos.warehouse=w1";
const newShift = { id:"55555555-5555-4555-8555-555555555555", userId:actor, branchId:"b1", status:"open", openingCash:"0" };

test("close the drawer then reopen it once after a lost response", async ({ page, api }) => {
  let current: typeof newShift | null = {...newShift, id:shift};
  api.defaults["GET /gift-options"] = { options:[] };
  api.defaults["GET /payment-methods"] = { methods:[] };
  api.handlers.set("GET /shifts/current", route => route.fulfill({ json:current }));
  api.handlers.set(`POST /shifts/${shift}/close`, async route => {
    current = null;
    await route.fulfill({json:{id:shift, status:"closed", variance:"0"}});
  });
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  api.handlers.set("POST /shifts", async route => {
    current = newShift;
    await wait;
    await route.abort("connectionreset");
  });
  await page.goto(pageUrl);
  await page.getByRole("button", {name:"ابزارهای فروش", exact:true}).click();
  await page.getByRole("button", {name:"بستن شیفت", exact:true}).click();
  await page.getByLabel("پول شمرده‌شده در کشو (تومان)").fill("0");
  await page.getByRole("button", {name:"بستن و شمارش", exact:true}).click();
  await page.getByRole("button", {name:"باز کردن شیفت",exact:true}).click();
  try { await expect(page.getByRole("button",{name:"در حال باز کردن شیفت…"})).toBeDisabled(); }
  finally { release(); }
  await expect(page.getByRole("region", {name:"سبد خرید",exact:true})).toBeVisible();
  expect(api.calls.filter(c=>c === "POST /shifts")).toHaveLength(1);
});

test("old offline scan stays intact until its shift is confirmed closed", async ({page, api}) => {
  const key = "99999999-9999-4999-8999-999999999999";
  const scan = {actorId:actor, shiftId:shift, invoiceId:"33333333-3333-4333-8333-333333333333", key, body:{qty:"1",barcode:"ABC1"}};
  const storageKey = "labelmod_pending_scan_v1:" + actor;
  await page.addInitScript(({storageKey, scan})=>localStorage.setItem(storageKey,JSON.stringify(scan)), {storageKey,scan});
  api.defaults["GET /shifts/current"] = null;
  api.defaults["GET /payment-methods"] = {methods:[]};
  let checked = 0;
  api.handlers.set(`GET /shifts/${shift}/sale-status`, async route => {
    if (++checked === 1) return route.abort("connectionreset");
    return route.fulfill({json:{salesEnded:true}});
  });
  await page.goto(pageUrl);
  const open = page.getByRole("button", {name:"باز کردن شیفت",exact:true});
  await expect(open).toBeDisabled();
  const review = page.getByRole("button", {name:"بررسی اسکن شیفت قبلی",exact:true});
  await review.click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(open).toBeDisabled();
  expect(await page.evaluate(k=>JSON.parse(localStorage.getItem(k)!),storageKey)).toEqual(scan);
  await review.click();
  await expect(open).toBeEnabled();
  const stored = await page.evaluate(({storageKey, archived})=>[localStorage.getItem(storageKey),JSON.parse(localStorage.getItem(archived)!)],
    {storageKey,archived:`labelmod_closed_scans_v1:${actor}:${shift}:${key}`});
  expect(stored).toEqual([null,[scan]]);
  expect(api.calls.filter(c=>c.startsWith("POST "))).toHaveLength(0);
});

test("failed shift lookup offers a read-only retry before opening", async ({page, api}) => {
  api.defaults["GET /payment-methods"] = {methods:[]};
  let reads = 0;
  api.handlers.set("GET /shifts/current", route => ++reads === 1 ? route.abort("connectionreset") : route.fulfill({json:null}));
  await page.goto(pageUrl);
  await expect(page.getByRole("button",{name:"باز کردن شیفت",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"بررسی وضعیت شیفت",exact:true}).click();
  await expect(page.getByRole("button",{name:"باز کردن شیفت",exact:true})).toBeEnabled();
  expect(api.calls.filter(c=>c === "POST /shifts")).toHaveLength(0);
});

test.describe("touch checkout", () => {
  test.use({ hasTouch: true });
  test("resume after another device closes the shift before midnight", async ({page, api}) => {
    api.defaults["GET /gift-options"] = { options:[] };
    api.defaults["GET /payment-methods"] = { methods:[] };
    let current: typeof newShift | null = {...newShift, id:shift};
    api.handlers.set("GET /shifts/current", route => route.fulfill({ json:current }));
    api.handlers.set("POST /shifts", async route => {
      current = newShift;
      await route.fulfill({status:201, json:current});
    });
    await page.goto(pageUrl);
    const cart = page.getByRole("region", {name:"سبد خرید",exact:true});
    await expect(cart).toBeVisible();
    current = null;
    const refreshed = page.waitForResponse(r => new URL(r.url()).pathname === "/api/shifts/current");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(await (await refreshed).json()).toBeNull();
    const open = page.getByRole("button", {name:"باز کردن شیفت",exact:true});
    await expect(open).toBeEnabled();
    await open.tap();
    await expect(cart).toBeVisible();
    expect(api.calls.filter(c=>c === "POST /shifts")).toHaveLength(1);
  });
});
