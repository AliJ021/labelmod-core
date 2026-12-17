import { test, expect, settings, fontsReady } from "./fixtures";
import type { Locator, Page } from "@playwright/test";

const NARROW_WIDTHS=[320,360,375,390,412] as const;
async function documentWidth(page:Page){
  return page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
}
/** آیا جعبهٔ افقی عنصر کاملاً داخل جعبهٔ ظرفش است؟ ±۱ پیکسل برای گردکردن زیرپیکسلی. */
async function horizontallyInside(item:Locator,container:Locator){
  const [a,b]=[await item.boundingBox(),await container.boundingBox()];
  if(!a||!b) throw new Error("element is not rendered");
  return a.x>=b.x-1&&a.x+a.width<=b.x+b.width+1;
}

test("equal-price exchange links both invoices and shows the funded replacement as settled", async ({ page, api }) => {
  const common = { occurredAt: "2026-11-23T12:00:00Z", payableAmount: "129000000", lines: [], sellerName: "فروشندهٔ آزمون" };
  api.defaults["GET /invoices/original/overview"] = {
    invoice: { ...common, id: "original", number: "501", channel: "instagram", status: "returned" },
    payments: [], remaining: "0", exchangesOnly: true,
    exchanges: [{ id: "replacement", number: "502", source: true, transfer: "129000000" }],
  };
  api.defaults["GET /invoices/replacement/overview"] = {
    invoice: { ...common, id: "replacement", number: "502", channel: "pos", status: "finalized" },
    payments: [], remaining: "0", exchangesOnly: false,
    exchanges: [{ id: "original", number: "501", source: false, transfer: "129000000" }],
  };
  await page.goto("/?page=invoices&invoices.id=original");
  const detail = page.locator(".invoice-detail");
  await expect(detail.getByText("تعویض", { exact: true })).toBeVisible();
  await detail.getByRole("link", { name: "فاکتور جایگزین 502" }).click();
  await expect(detail.getByText("تسویه‌شده", { exact: true })).toBeVisible();
  await expect(detail.getByRole("link", { name: "فاکتور اولیه 501" })).toBeVisible();
  await expect(detail.getByText("پرداختی ثبت نشده است.", { exact: true })).toBeVisible();
});

test("invoice center restores URL filters and browser navigation and prints only posted documents", async ({page,api}) => {
  const row={id:"i1",number:null,status:"draft",branchId:"b1",branchName:"شعبه آزمون",shiftId:"s1",creatorName:"صندوق‌دار آزمون",finalizerName:null,customerName:null,occurredAt:"2026-09-26T08:00:00Z",payableAmount:"1000000",receivedAmount:"0",paymentMethods:"",canResume:false,needsReview:true};
  api.defaults["GET /invoices"]={rows:[row],total:1,pageSize:50};
  api.defaults["GET /invoices/i1/overview"]={invoice:{...row,lines:[]},payments:[]};
  await page.goto("/?page=invoices&invoices.status=draft&invoices.search=نمونه");
  await expect(page.getByRole("heading",{name:"فاکتورها",exact:true})).toBeVisible();
  // طرح ۱۰: پیش‌نویس زبانهٔ خودش است، نه یک تراشهٔ وضعیت.
  await expect(page.getByRole("tab",{name:/^پیش‌نویس‌ها/})).toHaveAttribute("aria-selected","true");
  await expect(page.locator("main").getByRole("searchbox")).toHaveValue("نمونه");
  await expect(page.getByText("نیازمند رسیدگی",{exact:false})).toBeVisible();
  await expect(page.getByRole("link",{name:"چاپ فاکتور",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"جزئیات",exact:true}).click();
  await expect(page).toHaveURL(/invoices.id=i1/);
  await expect(page.getByRole("heading",{name:"فاکتور پیش‌نویس"})).toBeVisible();
  // بازگشت، فهرست را با تأخیر ۲۵۰ms جست‌وجو (useLatestQuery) دوباره می‌خواند. Reloadِ زودتر روی
  // موتور کند (WebKit) همان درخواستِ تازه‌فرستاده را وسط راه قطع می‌کند و WebKit قطعش را خطای
  // صفحه گزارش می‌کند («due to access control checks»). دیدن دکمهٔ ردیف کافی نیست: `Invoices`
  // در نمای جزئیات mount می‌ماند و نخستین رندر پس از بازگشت همان ردیفِ **قبلی** را نشان می‌دهد
  // (ردیف ← در حال دریافت ← ردیف). پس منتظر **پاسخِ** همان درخواست تازه می‌مانیم.
  const refetched = page.waitForResponse(r => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/invoices");
  await page.goBack();await expect(page.getByRole("heading",{name:"فاکتورها",exact:true})).toBeVisible();
  await refetched;
  await expect(page.getByRole("button",{name:"جزئیات",exact:true})).toBeVisible();
  await page.reload();await expect(page.locator("main").getByRole("searchbox")).toHaveValue("نمونه");
  await expect(page.getByRole("button",{name:"جزئیات",exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await fontsReady(page);await page.screenshot({path:test.info().outputPath("invoice-center.png"),fullPage:true});
});

test("invoice totals come from the server for the same filter; drafts are not sales; chips switch status and count without a total", async ({page,api}) => {
  const row={id:"i1",number:"MAIN-1",status:"finalized",branchId:"b1",branchName:"شعبه آزمون",shiftId:"s1",creatorName:"صندوق‌دار آزمون",finalizerName:"صندوق‌دار آزمون",customerName:null,occurredAt:"2026-09-26T08:00:00Z",payableAmount:"29570000",receivedAmount:"27800000",paymentMethods:"نقد",canResume:false,needsReview:false};
  api.defaults["GET /invoices"]={rows:[row],total:1,pageSize:50,
    summary:{count:18,payableAmount:"295700000",receivedAmount:"278000000",remainingAmount:"17700000"},
    statusCounts:{all:22,draft:3,finalized:18,cancelled:0,returned:1}};
  await page.goto("/?page=invoices");
  const totals=page.getByRole("region",{name:"جمع فاکتورهای این فیلتر"});
  await expect(totals).toBeVisible();
  const filters = page.locator(".invoice-filters");
  const box = (await filters.boundingBox())!;
  expect((await totals.boundingBox())!.y - box.y - box.height).toBeGreaterThanOrEqual(10);
  if (page.viewportSize()!.width <= 600) {
    const chips = await filters.locator(".segmented-option span").evaluateAll(nodes =>
      nodes.map(el => el.getBoundingClientRect().width));
    expect(chips.length).toBeGreaterThan(1);
    expect(Math.max(...chips) - Math.min(...chips)).toBeLessThan(2);
  }
  // پول از سرور است و تومان نشان داده می‌شود: ۲۹۵٬۷۰۰٬۰۰۰ ریال = ۲۹٬۵۷۰٬۰۰۰ تومان.
  await expect(totals.getByRole("region",{name:"جمع قابل پرداخت"})).toContainText("29٬570٬000");
  await expect(totals.getByRole("region",{name:"مانده"})).toContainText("1٬770٬000");
  // فهرست با «امروز» باز می‌شود (تصمیم مالک، ۲۰۲۶/۱۱/۰۷)، پس کارت شمار همان «فاکتورهای امروز» است.
  await expect(totals.getByRole("region",{name:"فاکتورهای امروز"})).toContainText("۱۸");
  const chips=page.getByRole("group",{name:"وضعیت",exact:true});
  await expect(chips.getByRole("radio",{name:"همه (۲۲)"})).toBeChecked();
  await expect(chips.getByRole("radio",{name:/پیش‌نویس/})).toHaveCount(0);
  await page.getByRole("tab",{name:"پیش‌نویس‌ها (۳)"}).click();
  await expect.poll(()=>api.calls.filter(c=>c.startsWith("GET /invoices?")).at(-1)).toBe("GET /invoices?status=draft&search=&page=1");
  await expect(page).toHaveURL(/invoices.status=draft/);
  // سروری که جمع نمی‌دهد: هیچ عدد ساختگی، نه صفر.
  api.defaults["GET /invoices"]={rows:[row],total:1,pageSize:50};
  await page.getByRole("button",{name:"تازه‌سازی",exact:true}).click();
  await expect(totals).toHaveCount(0);
  await expect(page.getByRole("tab",{name:"پیش‌نویس‌ها",exact:true})).toHaveAttribute("aria-selected","true");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test("V10 invoice list: settled/open/returns chips and channel are server filters; total row from SQL; masked mobile; new sale only when allowed", async ({page,api}) => {
  const base={branchId:"b1",branchName:"شعبه آزمون",shiftId:"s1",creatorName:"صندوق‌دار آزمون",finalizerName:"صندوق‌دار آزمون",occurredAt:"2026-09-26T08:00:00Z",paymentMethods:"نقد",canResume:false,needsReview:false};
  const open={...base,id:"i1",number:"MAIN-1",status:"finalized",chip:"open",channel:"pos",customerName:"سارا احمدی",customerMobile:"0912 *** 4821",payableAmount:"2000000",receivedAmount:"1500000",remainingAmount:"500000"};
  const settled={...base,id:"i2",number:"MAIN-2",status:"finalized",chip:"settled",channel:"web",customerName:null,customerMobile:null,payableAmount:"1000000",receivedAmount:"1000000",remainingAmount:"0"};
  api.defaults["GET /invoices"]={rows:[open,settled],total:2,pageSize:50,
    summary:{count:2,payableAmount:"3000000",receivedAmount:"2500000",remainingAmount:"500000"},
    statusCounts:{all:4,draft:1,finalized:2,cancelled:1,returned:0,settled:1,open:1,returns:0,exchanged:0}};
  const calls=()=>api.calls.filter(c=>c.startsWith("GET /invoices?"));
  await page.goto("/?page=invoices");
  const chips=page.getByRole("group",{name:"وضعیت",exact:true});
  await expect(chips.getByRole("radio")).toHaveCount(6);
  for (const name of ["همه (۴)","تسویه‌شده (۱)","مانده‌دار (۱)","تعویض (۰)","مرجوعی (۰)","لغوشده (۱)"]) await expect(chips.getByRole("radio",{name,exact:true}),name).toHaveCount(1);
  await expect(chips.getByRole("radio",{name:"همه (۴)",exact:true})).toBeChecked();
  await expect(chips.getByRole("radio",{name:/^قطعی/}),"legacy chip only when the URL carries it").toHaveCount(0);
  // نشان ردیف همان تراشهٔ SQL است: قطعیِ مانده‌دار و قطعیِ تسویه‌شده، نه «قطعی» برای هر دو.
  const rows=page.locator(".invoice-table tbody tr");
  await expect(rows.nth(0)).toContainText("مانده‌دار");
  await expect(rows.nth(1)).toContainText("تسویه‌شده");
  // موبایل فقط پوشیده و جدا از متن فارسی (LTR).
  await expect(rows.nth(0).locator("bdi[dir=ltr]")).toHaveText("0912 *** 4821");
  // ردیف جمع از جمع‌های سرور برای کل فیلتر: ۳٬۰۰۰٬۰۰۰ ریال = ۳۰۰٬۰۰۰ تومان؛ مانده ۵۰٬۰۰۰ تومان.
  const foot=page.locator(".invoice-table tfoot");
  await expect(foot).toContainText("جمع ۲ فاکتور این فیلتر");
  await expect(foot).toContainText("300٬000");
  await expect(foot).toContainText("50٬000");
  await expect(page.locator(".invoice-remaining[data-due]")).toHaveCount(1);
  await chips.getByRole("radio",{name:/^مانده‌دار/}).check();
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=open&search=&page=1&day=today");
  await page.getByRole("combobox",{name:"کانال"}).selectOption("web");
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=open&search=&page=1&channel=web&day=today");
  await expect(page).toHaveURL(/invoices\.channel=web/);
  // «فروش جدید» فقط با sale.create؛ مدیر آزمایشی دارد و پیوند به صندوق است.
  await expect(page.getByRole("link",{name:"فروش جدید",exact:true})).toHaveAttribute("href",/page=pos/);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"no page-level horizontal overflow").toBe(true);
});

test("owner decision: the list opens on the server's today; all dates, search, explicit dates and drafts never get today", async ({page,api}) => {
  api.defaults["GET /invoices"]={rows:[],total:0,pageSize:50,summary:{count:0,payableAmount:"0",receivedAmount:"0",remainingAmount:"0"},statusCounts:{all:0},
    businessDate:"2026-09-16",range:{from:"2026-09-16",to:"2026-09-16"}};
  const calls=()=>api.calls.filter(c=>c.startsWith("GET /invoices?"));
  await page.goto("/?page=invoices");
  const days=page.getByRole("group",{name:"بازهٔ تاریخ"});
  await expect(days.getByRole("button",{name:"امروز",exact:true})).toHaveAttribute("aria-pressed","true");
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=all&search=&page=1&day=today");
  // عنوان از «امروزِ» پاسخ سرور ساخته می‌شود، نه از ساعت مرورگر: ۱۶ سپتامبر ۲۰۲۶ = ۲۵ شهریور ۱۴۰۵.
  await expect(page.getByRole("heading",{name:"فاکتورهای امروز",exact:true})).toBeVisible();
  await expect(page.getByText("۲۵ شهریور ۱۴۰۵",{exact:false})).toBeVisible();
  await days.getByRole("button",{name:"همهٔ تاریخ‌ها",exact:true}).click();
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=all&search=&page=1");
  await expect(page).toHaveURL(/invoices\.day=all/);
  await expect(page.getByRole("heading",{name:"فاکتورهای این فیلتر",exact:true})).toBeVisible();
  await days.getByRole("button",{name:"امروز",exact:true}).click();
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=all&search=&page=1&day=today");
  // جست‌وجو همهٔ تاریخ‌ها را می‌گردد: شمارهٔ فاکتور هفتهٔ پیش نباید خالی برگردد.
  await page.getByPlaceholder("شمارهٔ فاکتور یا نام مشتری").fill("MAIN-9");
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=all&search=MAIN-9&page=1");
  await expect(days.getByRole("button",{name:"امروز",exact:true})).toBeDisabled();
  await page.getByPlaceholder("شمارهٔ فاکتور یا نام مشتری").fill("");
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=all&search=&page=1&day=today");
  // پیش‌نویس‌ها «امروز» نمی‌گیرند: پیش‌نویس رهاشدهٔ دیروز هم باید دیده شود.
  await page.getByRole("tab",{name:/^پیش‌نویس‌ها/}).click();
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=draft&search=&page=1");
  await expect(days).toHaveCount(0);
});

test("an explicit date range in an old link wins over today", async ({page,api}) => {
  const calls=()=>api.calls.filter(c=>c.startsWith("GET /invoices?"));
  await page.goto("/?page=invoices&invoices.from=2026-09-23&invoices.to=2026-09-30");
  await expect.poll(()=>calls().at(-1)).toBe("GET /invoices?status=all&search=&page=1&from=2026-09-23&to=2026-09-30");
  const days=page.getByRole("group",{name:"بازهٔ تاریخ"});
  await expect(days.getByRole("button",{name:"امروز",exact:true})).toHaveAttribute("aria-pressed","false");
  await expect(days.getByRole("button",{name:"همهٔ تاریخ‌ها",exact:true})).toHaveAttribute("aria-pressed","false");
});

test("invoice list without sale.create shows no new-sale action", async ({page,api}) => {
  api.handlers.set("GET /auth/can", async (route, url) => { await route.fulfill({ json: { verdict: url.searchParams.get("operation")==="sale.create" ? "deny" : "allow", approver: null, reason: "" } }); });
  api.defaults["GET /invoices"]={rows:[],total:0,pageSize:50,summary:{count:0,payableAmount:"0",receivedAmount:"0",remainingAmount:"0"},statusCounts:{all:0}};
  await page.goto("/?page=invoices");
  await expect(page.getByRole("heading",{name:"فاکتورها",exact:true})).toBeVisible();
  await expect(page.getByText("فاکتوری با این فیلترها پیدا نشد.")).toBeVisible();
  await expect(page.getByRole("link",{name:"فروش جدید",exact:true})).toHaveCount(0);
});

test("invoice date filters are Jalali-first: ISO stays in the URL and request, incomplete/missing/reversed dates are never sent", async ({page,api}) => {
  const row={id:"i1",number:"MAIN-1",status:"finalized",branchId:"b1",branchName:"شعبه آزمون",shiftId:"s1",creatorName:"صندوق‌دار آزمون",finalizerName:"صندوق‌دار آزمون",customerName:null,occurredAt:"2026-09-26T08:00:00Z",payableAmount:"1000000",receivedAmount:"1000000",paymentMethods:"نقد",canResume:false,needsReview:false};
  api.defaults["GET /invoices"]={rows:[row],total:1,pageSize:50};
  const invoiceCalls=()=>api.calls.filter(c=>c.startsWith("GET /invoices?"));
  await page.goto("/?page=invoices&invoices.status=finalized&invoices.page=2&invoices.from=2026-09-23&invoices.to=2026-09-30");
  await expect(page.getByRole("heading",{name:"فاکتورها",exact:true})).toBeVisible();
  const filters=page.locator(".invoice-filters");
  const from=page.getByLabel("از تاریخ",{exact:true}), to=page.getByLabel("تا تاریخ",{exact:true});
  // جلالی اصلی: بی «(میلادی)»، بی تقویم بومی، مقدار از ISO نشانی ساخته شده.
  await expect(page.getByLabel(/میلادی/)).toHaveCount(0);
  await expect(page.locator('main input[type="date"]')).toHaveCount(0);
  await expect(from).toHaveValue("۱۴۰۵/۰۷/۰۱");
  await expect(to).toHaveValue("۱۴۰۵/۰۷/۰۸");
  await expect(from).toHaveAttribute("type","text");
  // میلادی فقط ثانوی کنار جلالی.
  await expect(filters).toContainText("۱ مهر ۱۴۰۵");
  await expect(filters).toContainText(/23 Sept? 2026/);
  // درخواست همان ISO و بقیهٔ فیلترها دست‌نخورده.
  await expect.poll(()=>invoiceCalls().at(-1)).toBe("GET /invoices?status=finalized&search=&page=2&from=2026-09-23&to=2026-09-30");
  await expect(page.getByRole("group",{name:"وضعیت",exact:true}).getByRole("radio",{name:/^قطعی/})).toBeChecked();

  const before=invoiceCalls().length;
  // نیمه‌تایپ: خطای کنار فیلد، پیام به‌جای فهرست، نشانی و درخواست بی‌تغییر.
  await to.fill("1405/07");
  await expect(filters.getByText("تاریخ را به شکل ۱۴۰۵/۰۶/۱۰ کامل کنید.")).toBeVisible();
  await expect(to).toHaveAttribute("aria-invalid","true");
  await expect(page.getByText("بازهٔ تاریخ کامل نیست.")).toBeVisible();
  await expect(page.getByRole("button",{name:"جزئیات",exact:true})).toHaveCount(0);
  await expect(page).toHaveURL(/invoices\.to=2026-09-30/);
  // ناموجود: ۳۰ اسفند ۱۴۰۴ — گرد نمی‌شود، فرستاده نمی‌شود.
  await from.fill("1404/12/30");
  await expect(filters.getByText("این تاریخ در تقویم جلالی وجود ندارد.")).toBeVisible();
  await expect(page).toHaveURL(/invoices\.from=2026-09-23/);
  expect(invoiceCalls().length,"no request while a date is incomplete or does not exist").toBe(before);

  // رقم فارسی ← ISO در نشانی و درخواست؛ صفحه‌بندی مثل قبل به ۱ برمی‌گردد.
  await from.fill("۱۴۰۵/۰۷/۰۱");
  await to.fill("۱۴۰۵/۰۶/۳۱");
  // معکوس: نشانی آخرین تاریخ کامل را دارد ولی هیچ درخواستی نمی‌رود.
  await expect(filters.getByText("«تا تاریخ» نباید پیش از «از تاریخ» باشد.")).toBeVisible();
  await expect(page).toHaveURL(/invoices\.to=2026-09-22/);
  expect(invoiceCalls().some(c=>c.includes("to=2026-09-22")),"reversed range never reaches the server").toBe(false);
  await to.fill("۱۴۰۵/۰۷/۱۰");
  await expect(page).toHaveURL(/invoices\.to=2026-10-02/);
  await expect(page).not.toHaveURL(/invoices\.page=/);
  await expect.poll(()=>invoiceCalls().at(-1)).toBe("GET /invoices?status=finalized&search=&page=1&from=2026-09-23&to=2026-10-02");
  await expect(page.getByRole("button",{name:"جزئیات",exact:true})).toBeVisible();

  // بارگذاری دوباره: متن جلالی از همان ISO نشانی.
  await page.reload();
  await expect(page.getByLabel("از تاریخ",{exact:true})).toHaveValue("۱۴۰۵/۰۷/۰۱");
  await expect(page.getByLabel("تا تاریخ",{exact:true})).toHaveValue("۱۴۰۵/۰۷/۱۰");
  // بازگشت مرورگر: وضعیت پیشین (بازهٔ معکوس) با همان خطا برمی‌گردد و فرستاده نمی‌شود.
  await page.evaluate(()=>{history.back();});
  await expect(page).toHaveURL(/invoices\.to=2026-09-22/);
  await expect(page.getByLabel("تا تاریخ",{exact:true})).toHaveValue("۱۴۰۵/۰۶/۳۱");
  await expect(filters.getByText("«تا تاریخ» نباید پیش از «از تاریخ» باشد.")).toBeVisible();
  expect(invoiceCalls().some(c=>c.includes("to=2026-09-22"))).toBe(false);
  await page.evaluate(()=>{history.forward();});
  await expect(page).toHaveURL(/invoices\.to=2026-10-02/);
  await expect(page.getByLabel("تا تاریخ",{exact:true})).toHaveValue("۱۴۰۵/۰۷/۱۰");
  await expect(page.getByRole("button",{name:"جزئیات",exact:true})).toBeVisible();

  // پاک‌کردن تاریخ‌ها: هر دو بی‌مرز، بقیهٔ فیلترها سر جایشان.
  await page.getByRole("button",{name:"پاک‌کردن تاریخ‌ها",exact:true}).click();
  await expect(page.getByLabel("از تاریخ",{exact:true})).toHaveValue("");
  await expect(page.getByLabel("تا تاریخ",{exact:true})).toHaveValue("");
  await expect(page).not.toHaveURL(/invoices\.(from|to)=/);
  await expect(page).toHaveURL(/invoices\.status=finalized/);
  await expect.poll(()=>invoiceCalls().at(-1)).toBe("GET /invoices?status=finalized&search=&page=1");
  // پنل باز می‌ماند و تمرکز گم نمی‌شود.
  await expect(page.getByLabel("از تاریخ",{exact:true})).toBeFocused();
  // یک سرِ تنها کافی است.
  await page.getByLabel("از تاریخ",{exact:true}).fill("1405/07/05");
  await expect.poll(()=>invoiceCalls().at(-1)).toBe("GET /invoices?status=finalized&search=&page=1&from=2026-09-27");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"no page-level horizontal overflow").toBe(true);
});

test("invoice Jalali date fields fit every narrow width with an error showing and no native picker",async({page,api})=>{
  api.defaults["GET /invoices"]={rows:[],total:0,pageSize:50};
  // عرض‌های باریک صریح (۳۹۰ و ۴۱۲ در ماتریس پروژه نیستند)، با خطای کنار فیلد که بلندترین حالت است.
  for(const width of NARROW_WIDTHS){
    await page.setViewportSize({width,height:900});
    await page.goto("/?page=invoices&invoices.from=2026-09-23&invoices.to=2026-09-22");
    const panel=page.locator(".invoice-filters");
    const from=page.getByLabel("از تاریخ",{exact:true}), to=page.getByLabel("تا تاریخ",{exact:true});
    await expect(to).toHaveValue("۱۴۰۵/۰۶/۳۱");
    await expect(panel.getByText("«تا تاریخ» نباید پیش از «از تاریخ» باشد.")).toBeVisible();
    await expect(page.locator('main input[type="date"]')).toHaveCount(0);
    await fontsReady(page);
    for(const field of [from,to]) expect(await horizontallyInside(field,panel),`date field inside the filter panel at ${width}px`).toBe(true);
    const size=await documentWidth(page);
    expect(size.client,"viewport width").toBe(width);
    expect(size.scroll,`Invoices must not scroll horizontally at ${width}px`).toBeLessThanOrEqual(size.client);
  }
});

test("feature search only offers permitted destinations; personal PIN stays reachable",async({page,api})=>{
  api.handlers.set("GET /auth/can",async route=>{await route.fulfill({json:{verdict:"deny",approver:null,reason:"آزمون محدودیت"}});});
  await page.goto("/");const field=page.getByRole("searchbox",{name:"پیداکردن بخش یا ابزار"});
  await field.fill("بارکد");await expect(page.getByText("بخشی با این نام پیدا نشد.")).toBeVisible();
  await field.fill("PIN");const link=page.getByRole("link",{name:"ساخت و تغییر PIN",exact:true});await expect(link).toHaveAttribute("href","/?page=settings&settings.tab=pin");
  await link.click();await expect(page).toHaveURL(/settings.tab=pin/);await expect(page.getByRole("heading",{name:/PIN/})).toBeVisible();
});

test("SnappPay configuration preserves a server rejection and its independent report reads authoritative totals",async({page,api})=>{
  api.defaults["GET /snappay/config"]={accountId:"",enabled:false,accounts:[{id:"a1",name:"واسط اسنپ‌پی",bankName:"بانک آزمون"}]};
  let attempts=0;
  api.handlers.set("PUT /snappay/config",async route=>{
    attempts++;if(attempts===1) await route.fulfill({status:422,json:{error:{code:"invalid",message:"حساب بانک غیرفعال شد"}}});
    else await route.fulfill({json:{ok:true}});
  });
  await page.goto("/");await settings(page,"snappay","اسنپ‌پی");
  const account=page.getByRole("combobox",{name:"حساب واسط و بانک تسویه"});await account.selectOption("a1");
  await page.getByRole("button",{name:"ذخیرهٔ تنظیم اسنپ‌پی"}).click();await expect(page.getByRole("alert")).toContainText("بانک غیرفعال");await expect(account).toHaveValue("a1");
  await page.getByRole("button",{name:"ذخیرهٔ تنظیم اسنپ‌پی"}).click();await expect(page.getByRole("status")).toContainText("ذخیره شد");
  api.defaults["GET /reports/snappay"]={rows:[],total:0,received:"1200000",refunded:"200000",net:"1000000"};
  await page.goto("/?page=reports&reports.tab=snappay");await expect(page.getByRole("heading",{name:"گردش اسنپ‌پی"})).toBeVisible();
  await expect(page.getByText("خالص:",{exact:false})).toContainText("100٬000");
  expect(api.calls.filter(c=>c.startsWith("GET /reports/cash-reconciliation"))).toHaveLength(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test("dashboard unposted-period notes wrap instead of widening the page",async({page,api})=>{
  // چیدمان کارت در موبایل و جدول در بالای مرز ۶۴۰ را جداگانه بررسی می‌کنیم.
  test.setTimeout(120_000);
  // هر سه نوع یادداشت دوره، به‌علاوهٔ یک دوره با دکمهٔ بستن. در عرض ۳۲۰ یادداشت شیفت صفحه را به ۳۴۹ می‌رساند.
  const row={branchId:"b1",invoiceCount:12,payableAmount:"12340000",cogsAmount:"9000000"};
  api.defaults["GET /posting-batches/unposted"]={rows:[
    {...row,batchId:"p1",batchKind:"shift",channel:"pos",businessDate:"2026-09-16"},
    {...row,batchId:"p2",batchKind:"channel_day",channel:"web",businessDate:"2026-09-16"},
    {...row,batchId:"p3",batchKind:"channel_day",channel:"web",businessDate:"2026-09-15"},
  ]};
  // «پیگیری ثبت حسابداری فروش» بسته است (بازطراحی مصوب مالک)؛ یادداشت‌ها پس از بازکردن سنجیده می‌شوند.
  const expand=async()=>{await page.locator(".attention-disclosure > summary").click();await expect(page.locator(".attention-disclosure")).toHaveAttribute("open","");};
  await page.goto("/");
  await expand();
  await expect(page.getByText("با بستن شیفت صندوق بسته می‌شود",{exact:true})).toBeVisible();
  await expect(page.getByText("دوره امروز هنوز باز است",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"بستن دوره",exact:true})).toBeVisible();
  await fontsReady(page);
  const size=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
  expect(size.scroll,"Dashboard must not scroll horizontally").toBeLessThanOrEqual(size.client);
  api.handlers.set("GET /auth/can",async route=>{await route.fulfill({json:{verdict:"deny",approver:null,reason:""}});});
  await page.reload();
  await expand();
  await expect(page.getByText("بستن دوره دسترسی حسابدار می‌خواهد",{exact:true})).toBeVisible();
  await fontsReady(page);
  const denied=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
  expect(denied.scroll,"Dashboard must not scroll horizontally without period.close").toBeLessThanOrEqual(denied.client);
  // عرض‌های باریک صریح، مستقل از عرض پروژه؛ هر دو حالت (با و بی period.close) یادداشت‌های متفاوتی دارند.
  for(const verdict of ["deny","allow"] as const){
    api.handlers.set("GET /auth/can",async route=>{await route.fulfill({json:{verdict,approver:null,reason:""}});});
    for(const width of NARROW_WIDTHS){
      await page.setViewportSize({width,height:900});
      await page.goto("/");
      await expand();
      await expect(page.getByText("با بستن شیفت صندوق بسته می‌شود",{exact:true})).toBeVisible();
      await expect(verdict==="allow"?page.getByRole("button",{name:"بستن دوره",exact:true}):page.getByText("بستن دوره دسترسی حسابدار می‌خواهد",{exact:true})).toBeVisible();
      await fontsReady(page);
      const narrow=await documentWidth(page);
      expect(narrow.client,"viewport width").toBe(width);
      expect(narrow.scroll,`Dashboard must not scroll horizontally at ${width}px (${verdict})`).toBeLessThanOrEqual(narrow.client);
    }
  }
});

test("manager report tables keep all basket values readable without widening the page",async({page,api})=>{
  // بارگذاری تازهٔ صفحه در پنج عرض باریک؛ فقط زمان کار بیشتر است، ادعایی کم نشده.
  test.setTimeout(120_000);
  // بی داده جدولی ساخته نمی‌شود؛ سرریز فقط با سطر واقعی دیده می‌شد (scrollWidth ۴۳۵ در عرض ۳۷۵).
  const d="2026-09-10";
  api.defaults["GET /reports/compare"]={rows:[{channel:"pos",invoiceCount:3,netAmount:"3000000",profitAmount:"500000",prevInvoiceCount:2,prevNetAmount:"2000000",prevProfitAmount:"300000",deltaAmount:"1000000",deltaPercent:50,direction:"up"}]};
  // `hourTotal` جزو قرارداد API است (جمع ساعت در SQL)؛ پاسخ ساختگی بی آن، شکل پاسخ واقعی سرور نبود.
  api.defaults["GET /reports/hourly"]={rows:[{businessDate:d,hourOfDay:10,hourTotal:"2000000",channel:"pos",invoiceCount:2,itemQty:"3",netAmount:"2000000"}]};
  api.defaults["GET /reports/basket"]={rows:[{businessDate:d,channel:"pos",invoiceCount:2,knownCustomers:1,anonymousCount:1,itemQty:"3",lineCount:3,netAmount:"2000000",qtyPerInvoice:"1.5"}]};
  api.defaults["GET /reports/customer-basket"]={rows:[{customerId:"c1",fullName:"مشتری آزمایشی با نام بلند",mobile:"09120000000",invoiceCount:2,itemQty:"3",netAmount:"2000000",lastPurchase:d}]};
  await page.goto("/?page=reports&reports.tab=manager");
  await expect(page.getByRole("heading",{name:"خرید هر مشتری"})).toBeVisible();
  await expect(page.getByRole("cell",{name:"مشتری آزمایشی با نام بلند"})).toBeVisible();
  await fontsReady(page);
  const size=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
  expect(size.scroll,"Manager report must not scroll the page horizontally").toBeLessThanOrEqual(size.client);
  const labels=["تاریخ","کانال","فاکتور","مشتری شناخته","بی‌شماره","قلم","میانگین قلم","فروش خالص"];
  for(const width of [...NARROW_WIDTHS,640,641,768]){
    await page.setViewportSize({width,height:900});
    await page.goto("/?page=reports&reports.tab=manager");
    await expect(page.getByRole("heading",{name:"تحلیل سبد"})).toBeVisible();
    await expect(page.getByRole("cell",{name:"مشتری آزمایشی با نام بلند"})).toBeVisible();
    await fontsReady(page);
    const narrow=await documentWidth(page);
    expect(narrow.client,"viewport width").toBe(width);
    expect(narrow.scroll,`Manager report must not scroll the page horizontally at ${width}px`).toBeLessThanOrEqual(narrow.client);

    // ظرف اسکرول خودِ جدول (DataTable): ناحیهٔ فوکوس‌پذیر هم‌نام جدول، درون سطح همان بخش.
    const box=page.getByRole("region",{name:"تحلیل سبد",exact:true}).and(page.locator(".table-scroll"));
    await expect(box).toHaveCount(1);
    const row=box.getByRole("row").nth(1);
    const first=row.getByRole("cell").first(), last=row.getByRole("cell").last();
    const before=await box.evaluate(el=>{const css=getComputedStyle(el);return{overflowX:css.overflowX,direction:css.direction,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth,scrollLeft:el.scrollLeft};});
    expect(before.overflowX,"table container must scroll, not clip").toMatch(/^(auto|scroll)$/);
    expect(before.direction).toBe("rtl");
    expect(before.scrollLeft).toBe(0);
    const cells=row.getByRole("cell");
    await expect(cells).toHaveCount(labels.length);
    await expect(last).toContainText("200٬000");
    if(width<=640){
      expect(before.scrollWidth,`no horizontal swipe needed at ${width}px`).toBeLessThanOrEqual(before.clientWidth+1);
      const fields=await cells.evaluateAll(nodes=>nodes.map(el=>{
        const rect=el.getBoundingClientRect();
        return {
          label:el.getAttribute("data-label"), text:(el as HTMLElement).innerText.trim(),
          top:rect.top, bottom:rect.bottom, clipped:el.scrollWidth>el.clientWidth+1,
          caption:getComputedStyle(el,"::before").content,
        };
      }));
      expect(fields.map(f=>f.label)).toEqual(labels);
      for(const [i,field] of fields.entries()){
        expect(field.text,labels[i]).not.toBe("");
        expect(field.caption).toContain(labels[i]!);
        expect(field.clipped,labels[i]).toBe(false);
        if(i>0) expect(field.top).toBeGreaterThanOrEqual(fields[i-1]!.bottom-1);
        expect(await horizontallyInside(cells.nth(i),box),labels[i]).toBe(true);
      }
      continue;
    }
    await expect(first).toHaveCSS("display","table-cell");
    if(before.scrollWidth<=before.clientWidth){
      expect(await horizontallyInside(first,box)).toBe(true);
      expect(await horizontallyInside(last,box)).toBe(true);
      continue;
    }
    expect(await horizontallyInside(last,box),"far column is out of view before scrolling").toBe(false);
    expect(await horizontallyInside(first,box),"first column is in view before scrolling").toBe(true);

    // RTL-safe: جهت انتهای محتوا از خودِ مرورگر پرسیده می‌شود (منفی در مدل استاندارد RTL، مثبت در مدل قدیمی).
    const moved=await box.evaluate(el=>{
      const max=el.scrollWidth-el.clientWidth;
      el.scrollLeft=-max;
      if(el.scrollLeft===0) el.scrollLeft=max;
      return{max,scrollLeft:el.scrollLeft};
    });
    expect(Math.abs(moved.scrollLeft),"container scrolled to its far end").toBeGreaterThanOrEqual(moved.max-1);
    expect(await horizontallyInside(last,box),`far column reachable after scrolling at ${width}px`).toBe(true);
    await expect(last).toContainText("200");
    expect(await horizontallyInside(first,box),"first column scrolled out of view").toBe(false);
    const after=await documentWidth(page);
    expect(after.scroll,"inner scroll never widens the page").toBeLessThanOrEqual(after.client);
  }
});

/**
 * زمان‌بندی rAF در دست آزمون است، نه در دست مسابقه: فراخوان‌ها نگه داشته و فقط با __rafFlush اجرا می‌شوند.
 * فقط همین یک مسیر در برنامه rAF دارد (app.tsx، switchZone)؛ تعداد اجراشده هم سنجیده می‌شود تا ادعا تهی نباشد.
 */
async function holdAnimationFrames(page:Page){
  await page.addInitScript(()=>{
    const native=window.requestAnimationFrame.bind(window);
    let held:FrameRequestCallback[]|null=null;
    const w=window as unknown as {__rafHold:()=>void;__rafFlush:()=>number};
    w.__rafHold=()=>{held=[];};
    w.__rafFlush=()=>{const queue=held??[];held=null;for(const cb of queue)cb(performance.now());return queue.length;};
    window.requestAnimationFrame=cb=>{if(held){held.push(cb);return 0;}return native(cb);};
  });
}
async function switchToTreasuryWithHeldFrame(page:Page){
  await page.goto("/");
  await expect(page.getByRole("heading",{name:"امروز"})).toBeVisible();
  const nav=page.getByRole("tablist",{name:"بخش‌ها",exact:true});
  const phone=page.viewportSize()!.width<900;
  // گوشی: خزانه در برگهٔ مودال «بیشتر» است و مقصدش پیوند است، نه زبانه.
  if(phone) await page.getByRole("button",{name:"بخش‌های بیشتر",exact:true}).click();
  const target=phone?page.getByRole("dialog",{name:"همهٔ بخش‌ها"}).getByRole("link",{name:"خزانه و چک",exact:true}):nav.getByRole("tab",{name:"خزانه و چک",exact:true});
  await expect(target).toBeVisible();
  await page.evaluate(()=>(window as unknown as {__rafHold:()=>void}).__rafHold());
  await target.click();
  const sub=page.getByRole("tablist",{name:"بخش‌های خزانه",exact:true});
  await expect(sub).toBeVisible();
  return sub;
}
const flushFrames=(page:Page)=>page.evaluate(()=>(window as unknown as {__rafFlush:()=>number}).__rafFlush());

test("zone switch moves focus to the workspace when nothing newer took focus", async ({page}) => {
  await holdAnimationFrames(page);
  await switchToTreasuryWithHeldFrame(page);
  expect(await flushFrames(page)).toBeGreaterThanOrEqual(1);
  await expect(page.locator("main#workspace-content")).toBeFocused();
});

test("a late zone-switch focus never steals a newer sub-tab focus", async ({page}) => {
  await holdAnimationFrames(page);
  const sub=await switchToTreasuryWithHeldFrame(page);
  const tabs=sub.getByRole("tab");
  await sub.locator('[aria-selected="true"]').focus();
  await sub.locator('[aria-selected="true"]').press("End");
  await expect(tabs.last()).toBeFocused();
  expect(await flushFrames(page)).toBeGreaterThanOrEqual(1);
  await expect(tabs.last()).toBeFocused();
  await expect(page.locator("main#workspace-content")).not.toBeFocused();
});

test("Persian action search understands synonyms and keyboard navigation",async({page})=>{
  await page.goto("/");
  const field=page.getByRole("searchbox",{name:"پیداکردن بخش یا ابزار"});
  for(const [text,href] of [["توقف فروش سايز","/?page=catalog"],["غير فعال كردن سايز","/?page=catalog"],["دریافت مانده","/?page=invoices"],
    ["مغایرت بانک","/?page=treasury&treasury.tab=deposits"],["پس دادن به تأمین‌کننده","/?page=purchasing&purchasing.tab=returns"]] as const){
    await field.fill(text);
    await expect(page.locator(".feature-results a").first()).toHaveAttribute("href",href);
  }
  await field.press("ArrowDown");
  await expect(page.locator(".feature-results a").first()).toHaveAttribute("data-active","true");
  await field.press("Enter");
  await expect(page).toHaveURL(/purchasing.tab=returns/);
});

test("feature search separates an incomplete grant from no results and rechecks on retry", async ({page,api}) => {
  await page.goto("/");
  const field = page.getByRole("searchbox", {name:"پیداکردن بخش یا ابزار"});
  const results = page.locator(".feature-results");
  const profit = results.getByRole("link", {name:"سود کالا", exact:true});
  let verdict="unknown";
  api.handlers.set("GET /auth/can", async (route,url) => {
    await route.fulfill({ json: {verdict: url.searchParams.get("operation")==="cost.view" ? verdict : "allow"} });
  });
  await field.fill("سود کالا");
  await expect(results.getByRole("alert")).toBeVisible();
  await expect(profit).toHaveCount(0);
  verdict="allow";
  await results.getByRole("button",{name:"تلاش دوباره"}).click();
  await expect(profit).toBeVisible();
  await field.fill("zzzhiddenzzz");
  await expect(results).toContainText("بخشی با این نام پیدا نشد");
  verdict="deny";
  await field.fill("سود کالا");
  await expect(results).toContainText("بخشی با این نام پیدا نشد");
  await expect(profit).toHaveCount(0);
  await expect(results.getByRole("alert")).toHaveCount(0);
});
