import { panelFont, test, expect, product } from "./fixtures";
import type { Variation } from "../src/lib/catalog";

const variations: Variation[] = ["S", "M", "L"].map((size, i) => ({
  id: `v${i + 1}`, sku: `TR-${size}`, size, color: "مشکی", barcode: `123456789012${i}`,
  status: "active", price: "1234000", priceKind: "regular", priceSince: "2026-09-16T00:00:00Z", locked: false,
}));

test("ویرایش نام ذخیره و با Reload حفظ می‌شود؛ انصراف درخواستی نمی‌فرستد", async ({ page, api }) => {
  let current = { ...product };
  api.handlers.set(`GET /products/${product.id}`, async route => {
    await route.fulfill({ json: { product: current, variations } });
  });
  api.handlers.set(`PATCH /products/${product.id}/name`, async route => {
    const body = route.request().postDataJSON();
    expect(body).toEqual({ nameInternal: "نام اصلاح‌شدهٔ کالا", expectedName: product.nameInternal });
    current = { ...current, nameInternal: body.nameInternal };
    await route.fulfill({ json: { ok: true } });
  });
  api.handlers.set("POST /labels", async route => {
    await route.fulfill({ contentType: "text/html", body: `<html><body>${current.nameInternal}</body></html>` });
  });
  await page.goto(`/?page=catalog&catalog.product=${product.id}&catalog.labels=1`);
  const panel = page.getByRole("region", { name: "موجودی و چاپ بارکد" });
  const queue = page.getByRole("region", { name: "فهرست چاپ گروهی" });
  await expect(panel).toBeVisible();
  await page.getByRole("tab", { name: "تنوع و قیمت" }).click();
  await page.getByRole("checkbox", { name: "انتخاب TR-S", exact: true }).check();
  await page.getByRole("tab", { name: "موجودی و لیبل" }).click();
  await panel.getByRole("button", { name: "افزودن به فهرست چاپ گروهی", exact: true }).click();
  await panel.getByRole("button", { name: "پیش‌نمایش لیبل‌های انتخاب‌شده" }).click();
  await queue.getByRole("button", { name: "پیش‌نمایش ۱ لیبل" }).click();
  await expect(page.locator("iframe")).toHaveCount(2);
  await page.getByRole("button", { name: "ویرایش نام کالا" }).click();
  const form = page.getByRole("form", { name: "ویرایش نام کالا" });
  await expect(form.getByRole("button", { name: "ذخیرهٔ نام" })).toBeDisabled();
  await form.getByLabel("نام کالا", { exact: true }).fill("نام لغوشده");
  await form.getByRole("button", { name: "انصراف از ویرایش" }).click();
  expect(api.calls.filter(c => c.startsWith("PATCH /products/"))).toHaveLength(0);
  await page.getByRole("button", { name: "ویرایش نام کالا" }).click();
  await expect(form.getByLabel("نام کالا", { exact: true })).toHaveValue(product.nameInternal);
  await form.getByLabel("نام کالا", { exact: true }).fill("نام اصلاح‌شدهٔ کالا");
  await form.getByRole("button", { name: "ذخیرهٔ نام" }).click();
  await expect(page.getByRole("heading", { name: "نام اصلاح‌شدهٔ کالا", exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "نام کالا ذخیره شد." })).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(queue).toContainText("نام اصلاح‌شدهٔ کالا");
  await panel.getByRole("button", { name: "پیش‌نمایش لیبل‌های انتخاب‌شده" }).click();
  await expect(panel.locator("iframe").contentFrame().locator("body")).toContainText("نام اصلاح‌شدهٔ کالا");
  await queue.getByRole("button", { name: "پیش‌نمایش ۱ لیبل" }).click();
  await expect(queue.locator("iframe").contentFrame().locator("body")).toContainText("نام اصلاح‌شدهٔ کالا");
  await api.settled();
  await page.reload();
  await expect(page.getByRole("heading", { name: "نام اصلاح‌شدهٔ کالا", exact: true })).toBeVisible();
  expect(api.calls.filter(c => c.startsWith("PATCH /products/"))).toHaveLength(1);
  expect(current.code).toBe(product.code);
});

test("خطای ویرایش نام فرم را نگه می‌دارد و موفقیت کاذب نمی‌دهد", async ({ page, api }) => {
  api.handlers.set(`PATCH /products/${product.id}/name`, async route => {
    await route.fulfill({ status: 409, json: { error: { code: "product_name_changed", message: "نام در این فاصله تغییر کرده است" } } });
  });
  await page.goto(`/?page=catalog&catalog.product=${product.id}`);
  await page.getByRole("button", { name: "ویرایش نام کالا" }).click();
  const form = page.getByRole("form", { name: "ویرایش نام کالا" });
  await form.getByLabel("نام کالا", { exact: true }).fill("نام مورد نظر");
  await form.getByRole("button", { name: "ذخیرهٔ نام" }).click();
  await expect(form.getByRole("alert")).toContainText("نام در این فاصله تغییر کرده است");
  await expect(form.getByLabel("نام کالا", { exact: true })).toHaveValue("نام مورد نظر");
  await expect(page.getByRole("status").filter({ hasText: "نام کالا ذخیره شد." })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: product.nameInternal, exact: true })).toBeVisible();
});

test("انتخاب همهٔ تنوع‌ها، حالت نیمه‌انتخاب و پاک‌کردن همه", async ({ page, api }) => {
  api.handlers.set(`GET /products/${product.id}`, async route => {
    await route.fulfill({ json: { product, variations } });
  });
  await page.goto(`/?page=catalog&catalog.product=${product.id}`);
  const all = page.getByRole("checkbox", { name: "انتخاب همهٔ تنوع‌ها", exact: true });
  await all.check();
  for (const v of variations) await expect(page.getByRole("checkbox", { name: `انتخاب ${v.sku}`, exact: true })).toBeChecked();
  await expect(page.getByRole("button", { name: "ثبت قیمت برای 3 تنوع", exact: true })).toBeVisible();
  await page.getByRole("checkbox", { name: "انتخاب TR-M", exact: true }).uncheck();
  await expect(all).toHaveJSProperty("indeterminate", true);
  await all.check();
  await expect(all).toHaveJSProperty("indeterminate", false);
  await all.uncheck();
  for (const v of variations) await expect(page.getByRole("checkbox", { name: `انتخاب ${v.sku}`, exact: true })).not.toBeChecked();
  expect(api.calls.some(c => c.startsWith("PUT /prices"))).toBe(false);
});

test("product with 30 variations keeps price drafts and scrolls inside the table", async ({ page, api }) => {
  const colors = ["سرمه‌ای", "قهوه‌ای", "مشکی", "موکا", "نباتی"];
  const sizes = ["40", "42", "44", "46", "48", "50"];
  const variations = colors.flatMap((color,c) => sizes.map((size,i) => ({
    id: "v"+(c*6+i), sku: "LM10000-"+String(c*6+i+1).padStart(3,"0"), color, size,
    barcode: String(2000000000000+c*6+i), status:"active", price:"12340000", priceKind:"regular", locked:false,
  })));
  api.defaults["GET /products/"+product.id] = { product:{...product,nameInternal:"شلوار پارچه‌ای مدل فیونا",variationCount:30},variations };
  await page.goto("/?page=catalog&catalog.product="+product.id);
  const list = page.getByRole("region", {name:"فهرست تنوع‌ها"});
  await expect(list.locator("tbody tr")).toHaveCount(30);
  await expect.poll(()=>list.evaluate(e=>e.scrollHeight>e.clientHeight)).toBe(true);
  const checkbox=page.getByRole("checkbox",{name:"انتخاب LM10000-001",exact:true});
  await checkbox.check();
  const field=page.getByRole("textbox",{name:"مبلغ (تومان)"});
  await field.fill("1250000");
  await page.getByRole("tab",{name:"مدیریت کالا"}).click();
  await expect(page.getByRole("button",{name:"بایگانی‌کردن کالا"})).toBeVisible();
  await page.getByRole("tab",{name:"موجودی و لیبل"}).click();
  await expect(page.getByRole("region",{name:"موجودی و چاپ بارکد"})).toBeVisible();
  await page.getByRole("tab",{name:"تنوع و قیمت"}).click();
  await expect(field).toHaveValue(/1.*2.*5/);
  await expect(checkbox).toBeChecked();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test("size groups, removable terms and the panel font", async ({ page, api }, testInfo) => {
  const colors = ["استخوانی", "آبی روشن", "قهوه‌ای شکلاتی", "آبی نفتی", "زغالی", "آجری", "ملانژ", "سفید", "سبز زیتونی", "سرمه‌ای", "کرم", "مشکی"];
  api.defaults["GET /catalog/attribute-terms"] = [...colors.map(label => ({ kind: "color", label })), { kind: "size", label: "آزاد" }];
  let sent: unknown;
  api.handlers.set("POST /products/" + product.id + "/variations/generate", async route => {
    sent = route.request().postDataJSON();
    await route.fulfill({ json: { createdCount: 2, skippedCount: 0 } });
  });
  await page.goto("/?page=catalog&catalog.product=" + product.id);
  await page.getByRole("tab", {name: "مدیریت کالا"}).click();
  await expect(page.getByRole("group", {name: "گروه سایز"}).getByRole("button")).toHaveCount(2);
  const options = page.getByRole("group", {name: "پیشنهادهای سایز", exact: true});
  const option = (name: string) => options.getByRole("button", { name, exact: true });
  await expect(options.getByRole("button")).toHaveCount(8);
  await option("M").click();
  await expect(option("M")).toHaveCount(0);
  await page.getByRole("button", {name: "۳۰ تا ۶۰", exact: true}).click();
  await expect(options.getByRole("button")).toHaveCount(31);
  await expect(option("XL")).toHaveCount(0);
  await expect.poll(() => options.evaluate(group => {
    const bounds = group.getBoundingClientRect();
    return [...group.querySelectorAll("button")].every(button => {
      const box = button.getBoundingClientRect();
      return box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
    }) && document.documentElement.scrollWidth <= innerWidth + 1;
  })).toBe(true);
  await option("60").click();
  await page.getByRole("button", {name: "S تا XXXXXL", exact:true}).click();
  await page.getByRole("button", {name:"حذف سایز M",exact:true}).click();
  await option("M").click();
  const sizeInput = page.getByRole("textbox", {name: "سایز‌ها", exact: true});
  await sizeInput.fill("m");
  await sizeInput.press("Enter");
  await expect(page.getByRole("button", {name:"حذف سایز M",exact:true})).toHaveCount(1);
  const color = page.getByRole("button", {name:"استخوانی",exact:true});
  await color.click();
  await expect(color).toHaveCount(0);
  await page.getByRole("button", {name:"حذف رنگ استخوانی",exact:true}).click();
  await color.click();
  await expect.poll(() => page.evaluate(async font => {
    await document.fonts.ready;
    return [...document.fonts].some(f => f.family === font && f.status === "loaded")
      && getComputedStyle(document.body).fontFamily.startsWith(font);
  }, panelFont)).toBe(true);
  const builder = page.locator("section").filter({has: page.getByRole("heading", {name:/ساخت تنوع/})}).last();
  const [palette, sizes] = await builder.locator(".attr-picker").evaluateAll(nodes => nodes.map(n => {
    const { top, bottom, left, right } = n.getBoundingClientRect();
    return { top, bottom, left, right };
  }));
  if (!palette || !sizes) throw new Error("Missing variation pickers");
  if (page.viewportSize()!.width >= 1440) {
    expect(palette.left).toBeGreaterThan(sizes.right);
    expect(Math.abs(palette.top - sizes.top)).toBeLessThan(2);
  } else if (page.viewportSize()!.width <= 375) {
    expect(sizes.top).toBeGreaterThan(palette.bottom);
  }
  await builder.screenshot({path: testInfo.outputPath("variant-picker.png"), animations: "disabled"});
  await page.getByRole("button", {name:"ساخت ترکیب‌ها",exact:true}).click();
  await expect.poll(() => sent).toEqual({colors:["استخوانی"], sizes:["60", "M"]});
});

test("saved color can be selected again after reopening the product", async ({ page, api }) => {
  const terms: {kind: string; label: string}[] = [];
  api.handlers.set("GET /catalog/attribute-terms", route => route.fulfill({ json: terms }));
  api.handlers.set("POST /catalog/attribute-terms", async route => {
    const term = route.request().postDataJSON();
    expect(term).toEqual({kind: "color", label: "navy"});
    terms.push(term);
    await route.fulfill({json: {ok: true}});
  });
  const manage = page.getByRole("tab", {name:"مدیریت کالا"});
  await page.goto("/?page=catalog&catalog.product=" + product.id);
  await manage.click();
  await page.getByRole("textbox", {name:"رنگ‌ها", exact:true}).fill("navy");
  await page.getByRole("button", {name:"ذخیرهٔ «navy» برای کالاهای بعد"}).click();
  await page.getByRole("button", {name:"حذف رنگ navy"}).click();
  // This suggestion appears only after the post-save read has reached the browser.
  await expect(page.getByRole("button", {name:"navy", exact:true})).toBeVisible();
  await api.settled();
  await page.reload();
  await manage.click();
  await page.getByRole("button", {name:"navy", exact:true}).click();
  await expect(page.getByRole("button", {name:"حذف رنگ navy"})).toBeVisible();
  expect(terms).toHaveLength(1);
});

test("pause and resume one size without changing its siblings", async ({ page, api }) => {
  const rows = variations.map(v => ({ ...v }));
  api.handlers.set(`GET /products/${product.id}`, route => route.fulfill({ json: { product, variations: rows } }));
  api.handlers.set("PATCH /variations/v2/status", async route => {
    const body = route.request().postDataJSON();
    expect(body.expectedStatus).toBe(rows[1]!.status);
    rows[1]!.status = body.status;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto(`/?page=catalog&catalog.product=${product.id}`);
  const control = (label: string) => page.getByRole("button", { name: label, exact: true });
  await control("توقف فروش TR-M").click();
  await expect(control("فعال‌کردن فروش TR-M")).toBeVisible();
  await page.reload();
  await expect(control("توقف فروش TR-S")).toBeVisible();
  await expect(control("توقف فروش TR-L")).toBeVisible();
  await control("فعال‌کردن فروش TR-M").click();
  await expect(control("توقف فروش TR-M")).toBeVisible();
  expect(api.calls.filter(c => c.startsWith("PATCH /variations/"))).toHaveLength(2);
});

test("stock history shows the selected size, change and document inline",async({page,api})=>{
  api.defaults[`GET /products/${product.id}`]={product,variations};
  api.defaults["GET /variations/v1/movements"]={more:false,rows:[
    {qty:"-1.000",kind:"sale",warehouse:"قفسه",occurredAt:"2026-09-16T08:00:00Z",document:"123",returnNumber:null},
    {qty:"10.000",kind:"purchase_receipt",warehouse:"قفسه",occurredAt:"2026-09-15T08:00:00Z",document:"P-8",returnNumber:null}]};
  await page.goto(`/?page=catalog&catalog.product=${product.id}&catalog.labels=1`);
  await page.getByRole("tab",{name:"تنوع و قیمت"}).click();
  const button=page.getByRole("button",{name:"گردش موجودی"}).first();
  await button.click();
  const history=page.getByRole("region",{name:"گردش موجودی"});
  await expect(history).toContainText("مشکی، سایز S کم شد");
  await expect(history).toContainText("فاکتور فروش 123");
  await expect(history).toContainText("رسید خرید P-8");
  await button.click();
  await expect(history).toHaveCount(0);
});

test("a variation keeps actions separate and opens its own price history in place", async ({ page, api }, info) => {
  await page.goto("/?page=catalog&catalog.product=" + product.id);
  const list = page.getByRole("region", { name: "فهرست تنوع‌ها" });
  await expect(list.getByRole("button", { name: "گردش موجودی" })).toBeVisible();
  await expect.poll(() => list.evaluate(region => {
    const controls = [...region.querySelectorAll("tbody button")].map(b => b.getBoundingClientRect());
    return region.scrollWidth <= region.clientWidth + 1 && controls.every((box, i) =>
      controls.slice(i + 1).every(other => Math.max(box.left - other.right, other.left - box.right,
        box.top - other.bottom, other.top - box.bottom) >= 6));
  })).toBe(true);
  await list.getByRole("button", { name: "تاریخچه قیمت" }).click();
  await expect(list.getByText("هنوز قیمتی ثبت نشده.")).toBeVisible();
  await list.getByRole("button", { name: "بستن تاریخچه" }).click();
  await expect(list.getByText("هنوز قیمتی ثبت نشده.")).toHaveCount(0);

  api.defaults["GET /variations/v1/price-history"] = { history: Array.from({ length: 12 }, (_, i) => ({
    amount: "74500000", kind: "regular", byUser: "مدیر فروشگاه",
    validFrom: new Date(Date.UTC(2026, 11 - i, 1)).toISOString(),
    validTo: i ? new Date(Date.UTC(2026, 12 - i, 1)).toISOString() : null,
    reason: "اصلاح قیمت پالتوی یقه انگلیسی چهار دکمه در جشنوارهٔ زمستانی",
  })) };
  await list.getByRole("button", { name: "تاریخچه قیمت" }).click();
  const history = list.locator(".variation-history");
  await expect(history.locator("tbody tr")).toHaveCount(12);
  await expect(history).toContainText("جاری");
  await expect(history).toContainText("7٬450٬000");
  await list.evaluate(region => {
    region.scrollIntoView({ block: "center" });
    const nested = region.querySelector(".variation-history")!;
    region.scrollTop += nested.getBoundingClientRect().top - region.getBoundingClientRect().top;
  });
  if (page.viewportSize()!.width >= 1440) {
    await expect.poll(() => list.evaluate(region => {
      const header = region.querySelector(".variation-history th")!;
      const box = header.getBoundingClientRect();
      return header.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
  }
  if (["chromium-dark-375", "chromium-light-1440"].includes(info.project.name)) {
    await list.screenshot({ path: info.outputPath("history.png"), animations: "disabled" });
  }
  expect(await history.evaluate(el => [el, el.querySelector("table")!].every(
    item => item.scrollWidth <= item.clientWidth + 1,
  ))).toBe(true);
});
