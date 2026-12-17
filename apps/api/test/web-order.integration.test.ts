import { loginWithMfa } from "./helpers/login-with-mfa.ts";
/**
 * تست یکپارچه سفارش سایت — روی پستگرس واقعی.
 *
 * چهار ادعا که هیچ‌کدام را نمی‌شود بدون راندن مسیر واقعی سنجید:
 *
 * ۱. **کلید API یک راه دور زدن نیست.** بدون کلید ۴۰۱، با کلید باطل
 *    ۴۰۱، و با کوکیِ صندوق‌دار روی همین مسیر ۴۰۳ — چون نقش سایت را
 *    ندارد. مجوز از `permission_rule` می‌آید، نه از نوع احراز هویت.
 *
 * ۲. **دو Webhook یک فاکتور می‌سازد.** ووکامرس Retry می‌کند و باید
 *    بکند؛ کلید Idempotency از **شماره سفارش** ساخته می‌شود، نه از
 *    هدر. اگر روزی کسی هدر کلاینت را بپذیرد، همان لحظه فاکتور دوم
 *    ساخته می‌شود و کسی هم نمی‌فهمد.
 *
 * ۳. **قیمت سایت روی فاکتور می‌نشیند، نه قیمت فهرست.** مشتری همان را
 *    پرداخت کرده. سطر باید `listPrice` هم داشته باشد تا تفاوت در
 *    گزارش دیده شود.
 *
 * ۴. **سفارش سایت درآمدش را همان لحظه به دفتر نمی‌برد.** فاکتور نهایی
 *    می‌شود و کالا از انبار خارج، ولی سند درآمد کار بستن شبانه دوره
 *    کانال است (ADR-003). اگر روزی این دو یکی شوند، این ادعا قرمز
 *    می‌شود.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import {reconcileWooSnapshot} from "../src/operations/woo-reconciliation.ts";
import { createDb, type DbHandle } from "../src/db/client.ts";
import { createDisposableDb, type DisposableDb } from "./helpers/disposable-db.ts";
import { AuthService } from "../src/auth/service.ts";
import { hashSecret } from "../src/auth/password.ts";
import { hashApiKey, newApiKey } from "../src/auth/api-key.ts";
import { buildApp } from "../src/http/app.ts";
import { loadConfig } from "../src/lib/config.ts";
import { InvoiceService } from "../src/sales/invoice.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = DATABASE_URL ? false : "DATABASE_URL تنظیم نشده — تست یکپارچه رد شد";

const BRANCH = "00000000-0000-7000-8000-000000000001";
const STORE_WH = "00000000-0000-7000-8000-000000000101";
const SYSTEM_USER = "00000000-0000-7000-8000-0000000000f1";

interface OrderResponse {
  invoiceId: string;
  number: string | null;
  status: string;
  payableAmount: string;
  replayed: boolean;
}

describe("سفارش سایت (ووکامرس)", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let app: FastifyInstance;

  const suffix = `w${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const PASSWORD = "رمز-سفارش-سایت-و-به‌قدر-کافی-بلند";
  const cashier = `wcash_${suffix}`;

  const key = newApiKey();
  const deadKey = newApiKey();
  let webUserId = "";
  let sku = "";
  let sku2 = "";

  const auth = () => ({ headers: { authorization: `Bearer ${key}` } });

  async function order(payload: Record<string, unknown>, url = "/web/orders") {
    return await app.inject({
      method: "POST",
      url,
      ...auth(),
      payload,
    });
  }

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);

    // کاربر پشتی سایت — همان چیزی که `cli/create-api-client.ts`
    // می‌سازد: بدون رمز، بدون PIN، غیرفعال. کلید تنها راه اوست.
    const webUser = await handle.db
      .insertInto("identity.app_user")
      .values({
        username: `api:site:${suffix}`,
        full_name: "سایت لیبل مد",
        password_hash: null,
        pin_hash: null,
        mobile: null,
        totp_secret: null,
        is_active: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    webUserId = webUser.id;

    await handle.db
      .insertInto("identity.user_role")
      .values({ user_id: webUserId, role_code: "web", branch_id: BRANCH })
      .execute();

    await handle.db
      .insertInto("identity.api_client")
      .values({
        name: "سایت لیبل مد",
        user_id: webUserId,
        key_hash: hashApiKey(key),
        created_by: SYSTEM_USER,
        note: null,
        last_used_at: null,
      })
      .execute();

    // کلید باطل‌شده — برای ادعای «باطل یعنی باطل».
    await handle.db
      .insertInto("identity.api_client")
      .values({
        name: "کلید باطل",
        user_id: webUserId,
        key_hash: hashApiKey(deadKey),
        is_active: false,
        created_by: SYSTEM_USER,
        note: null,
        last_used_at: null,
      })
      .execute();

    // یک صندوق‌دار عادی — تا ثابت شود دروازه، نقش است نه نوع احراز هویت.
    const hash = await hashSecret(PASSWORD);
    const u = await handle.db
      .insertInto("identity.app_user")
      .values({
        username: cashier,
        full_name: "صندوق‌دار سایت",
        password_hash: hash,
        pin_hash: null,
        mobile: null,
        totp_secret: null,
        is_active: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await handle.db
      .insertInto("identity.user_role")
      .values({ user_id: u.id, role_code: "cashier", branch_id: BRANCH })
      .execute();

    const prod = await sql<{ id: string }>`
      INSERT INTO catalog.product (code, name_internal)
      VALUES (${`P-${suffix}`}, 'شومیز تست سایت') RETURNING id`.execute(handle.db);
    const productId = prod.rows[0]!.id;

    for (const [color, size, tag] of [
      ["آبی", "M", "a"],
      ["آبی", "L", "b"],
    ] as const) {
      const code = `SKU-${suffix}-${tag}`;
      const v = await sql<{ id: string }>`
        INSERT INTO catalog.variation (product_id, color, size, sku)
        VALUES (${productId}, ${color}, ${size}, ${code}) RETURNING id`.execute(handle.db);
      const id = v.rows[0]!.id;
      if (tag === "a") sku = code;
      else sku2 = code;

      await sql`INSERT INTO catalog.price (variation_id, price_list, amount)
                VALUES (${id}, 'default', 2000000)`.execute(handle.db);
      await sql`SELECT platform.set_actor(${SYSTEM_USER}::uuid)`.execute(handle.db);
      await sql`SELECT inventory.apply_movement(
                  ${id}::uuid, ${STORE_WH}::uuid, 10, 'purchase_receipt',
                  'test_receipt', '00000000-0000-7000-8000-00000000fa11'::uuid, ${SYSTEM_USER}::uuid, 800000)`.execute(handle.db);
    }

    app = await buildApp({
      db: handle.db,
      auth: new AuthService(handle.db),
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal", WEB_PUSH_SECRET: undefined }),
    });
    await app.ready();
  });

  after(async () => {
    await app?.close();
    await handle?.close();
    disposable?.drop();
  });

  test("رزرو پرداخت در محل، لغو و خروج پس از تحویل با پرداخت واقعی اتمی و تکرارپذیر است", async () => {
    const code = `COD-${suffix}`;
    const product = await sql<{ id: string }>`INSERT INTO catalog.product(code,name_internal)
      VALUES(${code},'کالای آزمون رزرو سایت') RETURNING id`.execute(handle.db);
    const variation = await sql<{ id: string }>`INSERT INTO catalog.variation(product_id,sku,color,size)
      VALUES(${product.rows[0]!.id}::uuid,${code},'رزرو','M') RETURNING id`.execute(handle.db);
    const variationId = variation.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES(${variationId}::uuid,'default',2000000)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(${variationId}::uuid,${STORE_WH}::uuid,3,'opening',
      NULL,NULL,${SYSTEM_USER}::uuid,800000)`.execute(handle.db);
    const base = { branchId: BRANCH, warehouseId: STORE_WH, externalId: `cod-${suffix}` };
    const payload = { ...base, lines: [{ sku: code, qty: "2" }] };
    const reserve = (p = payload) => order(p, "/web/order-reservations");
    const release = (p = base) => order(p, "/web/order-reservations/release");
    const balance = async () => (await sql<{ on_hand: string; reserved: string }>`SELECT on_hand::text,reserved::text
      FROM inventory.stock_balance WHERE variation_id=${variationId}::uuid AND warehouse_id=${STORE_WH}::uuid`.execute(handle.db)).rows[0]!;
    const before = await sql`SELECT (SELECT count(*) FROM sales.invoice) invoices,
      (SELECT count(*) FROM treasury.payment) payments,(SELECT count(*) FROM inventory.stock_movement) movements`.execute(handle.db);
    assert.equal((await app.inject({ method: "POST", url: "/web/order-reservations", payload })).statusCode, 401);
    const concurrent = await Promise.all([reserve(), reserve()]);
    assert.deepEqual(concurrent.map(r => r.statusCode).sort(), [200,201]);
    assert.deepEqual(await balance(), { on_hand: "3.000", reserved: "2.000" });
    // ACK اثبات شمول است، نه فقط ۲۰۱: واترمارکِ پس از رزرو، و همان واترمارک در خوراک.
    const rev = async () => (await sql<{ v: string }>`SELECT row_version::text v FROM inventory.stock_balance
      WHERE variation_id=${variationId}::uuid AND warehouse_id=${STORE_WH}::uuid`.execute(handle.db)).rows[0]!.v;
    const reservedRev = await rev();
    for (const r of concurrent) {
      assert.deepEqual(r.json().stock, [{ sku: code, variationId, stockRev: reservedRev }], r.body);
    }
    const feed = await app.inject({ method: "GET", url: `/web/stock?warehouseId=${STORE_WH}&limit=5000`, ...auth() });
    assert.equal(feed.statusCode, 200, feed.body);
    const fed = (feed.json().items as Array<{ variationId: string; available: string; stockRev: string; active: boolean }>).find(i => i.variationId === variationId);
    assert.deepEqual(fed && { available: fed.available, stockRev: fed.stockRev, active: fed.active }, { available: "1", stockRev: reservedRev, active: true });
    const after = await sql`SELECT (SELECT count(*) FROM sales.invoice) invoices,
      (SELECT count(*) FROM treasury.payment) payments,(SELECT count(*) FROM inventory.stock_movement) movements`.execute(handle.db);
    assert.deepEqual(after.rows,before.rows,"رزرو سند مالی، دریافت وجه یا خروج فیزیکی ندارد");
    const shortage = await reserve({ ...payload, externalId: `cod-short-${suffix}` });
    assert.equal(shortage.statusCode,409,shortage.body);
    const changed = await reserve({ ...payload, lines: [{ sku: code, qty: "1" }] });
    assert.equal(changed.statusCode,409,changed.body);
    const forbidden = await reserve({ ...payload, branchId: "00000000-0000-7000-8000-000000000999" });
    assert.equal(forbidden.statusCode,403,forbidden.body);
    await assert.rejects(sql`SELECT inventory.apply_movement(${variationId}::uuid,${STORE_WH}::uuid,-2,'sale',
      'test',${variationId}::uuid,${SYSTEM_USER}::uuid)`.execute(handle.db), /رزرو/);
    const paid = { ...base, lines: [{ sku: code, qty: "2", unitPrice: "2000000" }],
      paymentMethod: "gateway", paymentRef: `cod-ref-${suffix}`, paidAmount: "4000000" };
    const early = await order(paid);
    assert.equal(early.statusCode,409,early.body);
    await sql`INSERT INTO sales.customer(mobile_normalized,full_name,credit_limit)
      VALUES('09123456701','مشتری دارای اعتبار آزمون رزرو',90000000)`.execute(handle.db);
    for (const amount of ["0","1000000"]) {
      const unpaid = await order({ ...paid, customerMobile: "09123456701", codDelivered: true, paidAmount: amount });
      assert.equal(unpaid.statusCode,409,unpaid.body);
      assert.equal(unpaid.json().error.code,"cod_payment_required",unpaid.body);
    }
    assert.deepEqual(await balance(), { on_hand: "3.000", reserved: "2.000" },"شکست پرداخت رزرو را آزاد نمی‌کند");
    const finalized = await order({ ...paid, codDelivered: true });
    assert.equal(finalized.statusCode,201,finalized.body);
    assert.deepEqual(finalized.json().stock, [{ sku: code, variationId, stockRev: await rev() }], finalized.body);
    assert.ok(BigInt(await rev()) > BigInt(reservedRev), "مصرف رزرو واترمارک را جلو برد");
    assert.equal((await order({ ...paid, codDelivered: true })).statusCode,200);
    assert.deepEqual(await balance(), { on_hand: "1.000", reserved: "0.000" });
    assert.equal((await reserve()).json().status,"consumed");
    assert.equal((await release()).json().status,"consumed");
    const cancelled = { ...base, externalId: `cod-cancel-${suffix}` };
    assert.equal((await reserve({ ...cancelled, lines: [{ sku: code, qty: "1" }] })).statusCode,201);
    assert.equal((await release(cancelled)).json().status,"released");
    assert.equal((await reserve({ ...cancelled, lines: [{ sku: code, qty: "1" }] })).json().status,"released");
    assert.equal((await order({ ...paid, ...cancelled, codDelivered: true })).statusCode,409);
    const firstCancel = { ...base, externalId: `cod-cancel-first-${suffix}` };
    assert.equal((await release(firstCancel)).json().status,"released");
    assert.equal((await reserve({ ...firstCancel, lines: [{ sku: code, qty: "1" }] })).json().status,"released");
    assert.deepEqual(await balance(), { on_hand: "1.000", reserved: "0.000" });
    // دو سفارش متفاوت بر سر آخرین کالا: فقط یکی رزرو می‌شود.
    const race = await Promise.all(["a","b"].map(tag => reserve({ ...payload,
      externalId: `cod-race-${tag}-${suffix}`, lines: [{ sku: code, qty: "1" }] })));
    assert.deepEqual(race.map(r => r.statusCode).sort(),[201,409]);
    assert.deepEqual(await balance(), { on_hand: "1.000", reserved: "1.000" });
    for (const tag of ["a","b"]) await release({ ...base, externalId: `cod-race-${tag}-${suffix}` });

    // تحویل و لغو هم‌زمان یا به یک فروش می‌رسند یا به لغو؛ نه آزادسازی دوباره.
    const competing = { ...base, externalId: `cod-final-race-${suffix}` };
    await reserve({ ...competing, lines: [{ sku: code, qty: "1" }] });
    const [sold,cancel] = await Promise.all([
      order({ ...paid,...competing, paymentRef:`cod-race-ref-${suffix}`,
        lines: [{ sku: code,qty: "1",unitPrice: "2000000" }],paidAmount: "2000000",codDelivered:true }),
      release(competing),
    ]);
    assert.ok([201,409].includes(sold.statusCode),sold.body);
    assert.equal(cancel.statusCode,201 === sold.statusCode ? 200 : 201,cancel.body);
    assert.deepEqual(await balance(), { on_hand: sold.statusCode===201 ? "0.000" : "1.000",reserved:"0.000" });

    // تخفیف صددرصدی از قاعدهٔ دریافت وجه معاف است؛ دریافت صفر ساخته نمی‌شود.
    await sql`SELECT inventory.apply_movement(${variationId}::uuid,${STORE_WH}::uuid,1,'opening',NULL,NULL,${SYSTEM_USER}::uuid,800000)`.execute(handle.db);
    const free = { ...base,externalId:`cod-free-${suffix}` };
    await reserve({ ...free,lines:[{sku:code,qty:"1"}] });
    assert.equal((await order({ ...paid, ...free }, "/web/delivered-orders")).statusCode, 422);
    const zero = await order({ ...paid,...free,codDelivered:true,paidAmount:"0",
      lines:[{sku:code,qty:"1",unitPrice:"2000000",discountAmount:"2000000"}] },"/web/delivered-orders");
    assert.equal(zero.statusCode,201,zero.body);
    const payments = await handle.db.selectFrom("treasury.payment").select("id")
      .where("invoice_id","=",zero.json().invoiceId).execute();
    assert.equal(payments.length,0);

    // غیرفعال‌شدن محصول مادر نباید با فعال‌ماندن تنوع دور زده شود.
    await sql`UPDATE catalog.product SET status='archived' WHERE id=${product.rows[0]!.id}::uuid`.execute(handle.db);
    const archived = await reserve({ ...payload,externalId:`cod-archived-${suffix}`,lines:[{sku:code,qty:"1"}] });
    assert.equal(archived.statusCode,409,archived.body);
    assert.equal((await reserve({ ...free,lines:[{sku:code,qty:"1"}] })).json().status,"consumed");
  });

  test("قیمت دستی سفارش با لغو همان سفارش و رزرو سفارش دیگر وارونگی قفل ندارد", { timeout: 15000 }, async () => {
    for (const action of ["release","reserve"] as const) {
      const code = `COD-LOCK-${action}-${suffix}`;
      const p = await sql<{ id: string }>`INSERT INTO catalog.product(code,name_internal)
        VALUES(${code},'آزمون ترتیب قفل سفارش') RETURNING id`.execute(handle.db);
      const v = await sql<{ id: string }>`INSERT INTO catalog.variation(product_id,sku,color,size)
        VALUES(${p.rows[0]!.id}::uuid,${code},'آبی','M') RETURNING id`.execute(handle.db);
      const variationId = v.rows[0]!.id;
      await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES(${variationId}::uuid,'default',2000000)`.execute(handle.db);
      await sql`SELECT inventory.apply_movement(${variationId}::uuid,${STORE_WH}::uuid,3,'opening',NULL,NULL,${SYSTEM_USER}::uuid,800000)`.execute(handle.db);
      const base = { branchId:BRANCH,warehouseId:STORE_WH,externalId:code };
      const reservation = { ...base,lines:[{sku:code,qty:"1"}] };
      const held = await order(reservation,"/web/order-reservations");
      assert.equal(held.statusCode,201,held.body);
      const original = InvoiceService.prototype.addLineIn;
      let competing: ReturnType<typeof order> | undefined;
      InvoiceService.prototype.addLineIn = async function (...args) {
        await original.apply(this,args);
        if (args[1].variationId!==variationId) return;
        // تغییر قیمت اینجا حسابرسی شده است؛ درخواست دوم حتماً پشت قفل می‌ایستد.
        competing = action==="release" ? order(base,"/web/order-reservations/release")
          : order({ ...reservation,externalId:`other-${code}` },"/web/order-reservations");
        let blocked = false;
        for (let attempt=0;attempt<80;attempt++) {
          const waiting = await sql<{ waiting: boolean }>`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
              AND query LIKE '%inventory.web_order_reserve%' AND wait_event_type='Lock'
          ) AS waiting`.execute(handle.db);
          if (waiting.rows[0]!.waiting) { blocked=true; break; }
          await new Promise(resolve => setTimeout(resolve,25));
        }
        assert.equal(blocked,true,"درخواست رقیب باید پیش از ادامهٔ خروج پشت قفل قرار بگیرد");
      };
      try {
        const sold = await order({ ...base,codDelivered:true,
          lines:[{sku:code,qty:"1",unitPrice:"1800000"}],paymentMethod:"gateway",paidAmount:"1800000",paymentRef:code });
        assert.equal(sold.statusCode,201,sold.body);
        assert.ok(competing);
        const result = await competing;
        assert.equal(result.statusCode,action==="release" ? 200 : 201,result.body);
        assert.equal(result.json().status,action==="release" ? "consumed" : "reserved");
        const balance = await sql<{ on_hand:string;reserved:string }>`SELECT on_hand::text,reserved::text
          FROM inventory.stock_balance WHERE variation_id=${variationId}::uuid AND warehouse_id=${STORE_WH}::uuid`.execute(handle.db);
        assert.deepEqual(balance.rows[0],{on_hand:"2.000",reserved:action==="release" ? "0.000" : "1.000"});
      } finally {
        InvoiceService.prototype.addLineIn=original;
      }
    }
  });

  // ── احراز هویت ──────────────────────────────────────────────────

  test("Woo credentials require a full global manager and reuse the branch key", async () => {
    const username = "woo-keys-" + suffix;
    const user = await handle.db.insertInto("identity.app_user").values({ username, full_name: "مدیر کلید",
      password_hash: await hashSecret(PASSWORD), pin_hash: null, mobile: null, totp_secret: null, is_active: true })
      .returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({ user_id: user.id, role_code: "admin", branch_id: BRANCH }).execute();
    const logged = await loginWithMfa(app, { method: "POST", url: "/auth/login", remoteAddress: "127.0.0.13", payload: { username, password: PASSWORD } });
    const cookies = Object.fromEntries(logged.cookies.map(c => [c.name, c.value]));
    const ask = (kind: string) => app.inject({ method: "POST", url: "/settings/woocommerce/credentials", cookies,
      headers: { "x-csrf-token": cookies.labelmod_csrf! }, payload: { kind, password: PASSWORD } });
    assert.equal((await ask("api")).statusCode, 403);
    const prior = await handle.db.selectFrom("platform.setting").select("value").where("key", "=", "web.stock_warehouse").executeTakeFirstOrThrow();
    const dir = await mkdtemp(join(tmpdir(), "woo-keys-"));
    const previousFile = process.env.WOO_SIGNING_KEY_FILE;
    process.env.WOO_SIGNING_KEY_FILE = join(dir, "sign");
    try {
      await handle.db.updateTable("identity.user_role").set({ branch_id: null }).where("user_id", "=", user.id).execute();
      await sql`SELECT platform.set_setting('web.stock_warehouse','"STORE"'::jsonb,'credential test',${SYSTEM_USER}::uuid)`.execute(handle.db);
      const first = await ask("api");
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(first.headers["cache-control"], "no-store");
      const second = await ask("api");
      assert.equal(first.json().key, second.json().key);
      const verify = await app.inject({ method: "GET", url: `/web/connection?branchId=${BRANCH}&warehouseId=${STORE_WH}`,
        headers: { authorization: "Bearer " + first.json().key } });
      assert.equal(verify.statusCode, 200, verify.body);
      const signing = await ask("push");
      assert.equal(signing.statusCode, 200, signing.body);
      assert.match(signing.json().key, /^[0-9a-f]{64}$/);
    } finally {
      if (previousFile) process.env.WOO_SIGNING_KEY_FILE = previousFile; else delete process.env.WOO_SIGNING_KEY_FILE;
      await rm(dir, { recursive: true, force: true });
      await sql`SELECT platform.set_setting('web.stock_warehouse',${JSON.stringify(prior.value)}::jsonb,'restore credential test scope',${SYSTEM_USER}::uuid)`.execute(handle.db);
    }
  });

  test("Woo diagnostics resolves warehouse codes and enforces the resolved branch", async () => {
    const username = `woo-admin-${suffix}`;
    const user = await handle.db.insertInto("identity.app_user").values({ username,
      full_name: "مدیر آزمون اتصال", password_hash: await hashSecret(PASSWORD), pin_hash: null,
      mobile: null, totp_secret: null, is_active: true }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({ user_id: user.id, role_code: "admin", branch_id: BRANCH }).execute();
    const logged = await loginWithMfa(app, { method: "POST", url: "/auth/login", payload: { username, password: PASSWORD } });
    assert.equal(logged.statusCode, 200, logged.body);
    const cookies = Object.fromEntries(logged.cookies.map(c => [c.name, c.value]));
    const human = { cookies, headers: { "x-csrf-token": cookies.labelmod_csrf! } };
    const check = () => app.inject({ method: "POST", url: "/settings/woocommerce/test", ...human, payload: {} });
    const prior = await handle.db.selectFrom("platform.setting").select("value")
      .where("key", "=", "web.stock_warehouse").executeTakeFirstOrThrow();
    const setWarehouse = (value: unknown) => sql`SELECT platform.set_setting('web.stock_warehouse',
      ${JSON.stringify(value)}::jsonb, 'Woo diagnostic warehouse regression', ${SYSTEM_USER}::uuid)`.execute(handle.db);
    try {
      await setWarehouse("STORE");
      const config = await app.inject({ method: "GET", url: "/settings/woocommerce", ...human });
      assert.equal(config.statusCode, 200, config.body);
      assert.equal(config.json().warehouseCode, "STORE");
      assert.equal(config.json().warehouseId, STORE_WH);
      // Reaching signing validation proves local resolution passed; no external request is made.
      const resolved = await check();
      assert.equal(resolved.statusCode, 200, resolved.body);
      assert.equal(resolved.json().code, "missing_secret");
      const stored = await handle.db.selectFrom("platform.setting").select("value")
        .where("key", "=", "web.stock_warehouse").executeTakeFirstOrThrow();
      assert.equal(stored.value, "STORE", "diagnostics must preserve the worker's code setting");

      await setWarehouse(`MISSING-${suffix}`);
      const missing = await check();
      assert.equal(missing.statusCode, 200, missing.body);
      assert.equal(missing.json().code, "warehouse");
      assert.equal(missing.json().remote, null);

      const other = await sql<{ id: string }>`INSERT INTO platform.branch(code,name)
        VALUES(${`WOO-${suffix}`}, 'شعبه دیگر آزمون') RETURNING id`.execute(handle.db);
      const foreignCode = `FOREIGN-${suffix}`;
      await sql`INSERT INTO inventory.warehouse(branch_id,code,name,kind)
        VALUES(${other.rows[0]!.id}::uuid, ${foreignCode}, 'انبار شعبه دیگر', 'store')`.execute(handle.db);
      await setWarehouse(foreignCode);
      const forbidden = await check();
      assert.equal(forbidden.statusCode, 403, forbidden.body);
      assert.equal(forbidden.json().error.code, "branch_forbidden");
    } finally {
      await setWarehouse(prior.value);
    }
  });

  test("تست اتصال همان کلید و دامنه را می‌سنجد و در تکرار اثر مالی ندارد", async () => {
    const url = `/web/connection?branchId=${BRANCH}&warehouseId=${STORE_WH}&sku=${encodeURIComponent(sku)}`;
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${deadKey}` } })).statusCode, 401);
    const before = await sql`SELECT (SELECT count(*) FROM sales.invoice) invoices,
      (SELECT count(*) FROM inventory.stock_movement) movements,
      (SELECT count(*) FROM platform.inbox_message) inbox`.execute(handle.db);
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({ method: "GET", url, ...auth() });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().auth, "api_key");
      assert.equal(r.json().mapping.skuFound, true);
      assert.equal(r.json().mapping.active, true);
      assert.equal(r.headers["cache-control"], "no-store");
    }
    const after = await sql`SELECT (SELECT count(*) FROM sales.invoice) invoices,
      (SELECT count(*) FROM inventory.stock_movement) movements,
      (SELECT count(*) FROM platform.inbox_message) inbox`.execute(handle.db);
    assert.deepEqual(after.rows, before.rows);
    const mismatch = await app.inject({ method: "GET", url: `${url}&variationId=00000000-0000-7000-8000-000000000999`, ...auth() });
    assert.equal(mismatch.statusCode, 200);
    assert.equal(mismatch.json().mapping.matchesVariation, false);
    const forbidden = await app.inject({ method: "GET", url: `/web/connection?branchId=00000000-0000-7000-8000-000000000999&warehouseId=${STORE_WH}`, ...auth() });
    assert.equal(forbidden.statusCode, 403, forbidden.body);
    const settings = await app.inject({ method: "GET", url: "/settings/woocommerce", ...auth() });
    assert.equal(settings.statusCode, 403, settings.body);
  });

  test("بدون کلید، ۴۰۱", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/web/orders",
      payload: { branchId: BRANCH, warehouseId: STORE_WH },
    });
    assert.equal(r.statusCode, 401, r.body);
  });

  test("کلید باطل‌شده، ۴۰۱", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/web/orders",
      headers: { authorization: `Bearer ${deadKey}` },
      payload: { branchId: BRANCH, warehouseId: STORE_WH },
    });
    assert.equal(r.statusCode, 401, r.body);
    const b = JSON.parse(r.body) as { error: { code: string } };
    assert.equal(b.error.code, "bad_api_key");
  });

  test("کلید ناشناخته و کلید باطل یک پاسخ می‌گیرند", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/web/orders",
      headers: { authorization: "Bearer lmk_something-that-was-never-issued" },
      payload: { branchId: BRANCH, warehouseId: STORE_WH },
    });
    assert.equal(r.statusCode, 401, r.body);
    const b = JSON.parse(r.body) as { error: { message: string } };
    assert.match(b.error.message, /نامعتبر یا باطل/, "پیام نباید بگوید کدام‌یک");
  });

  test("کلید API نیازی به توکن CSRF ندارد", async () => {
    // اگر روزی CSRF روی این مسیر اعمال شود، همین‌جا ۴۰۳ می‌گیرد.
    // هدر Authorization را هیچ مرورگری خودکار نمی‌فرستد؛ اعمالش فقط
    // سایت را از کار می‌انداخت.
    const r = await order({
      branchId: BRANCH,
      warehouseId: STORE_WH,
      externalId: `csrf-${suffix}`,
      lines: [{ sku, qty: "1", unitPrice: "2000000" }],
      paymentMethod: "gateway",
      paymentRef: `ref-csrf-${suffix}`,
      paidAmount: "2000000",
    });
    assert.equal(r.statusCode, 201, r.body);
  });

  // ── مجوز ────────────────────────────────────────────────────────

  test("صندوق‌دار با کوکی خودش هم این مسیر را ندارد", async () => {
    const login = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      payload: { username: cashier, password: PASSWORD, deviceFingerprint: `fp-${suffix}` },
    });
    assert.equal(login.statusCode, 200, login.body);
    const csrf = login.cookies.find((c) => c.name === "labelmod_csrf")?.value ?? "";

    const r = await app.inject({
      method: "POST",
      url: "/web/orders",
      cookies: {
        labelmod_session:
          login.cookies.find((c) => c.name === "labelmod_session")?.value ?? "",
        labelmod_csrf: csrf,
      },
      headers: { "x-csrf-token": csrf },
      payload: {
        branchId: BRANCH,
        warehouseId: STORE_WH,
        externalId: `cashier-${suffix}`,
        lines: [{ sku, qty: "1", unitPrice: "1500000" }],
        paymentMethod: "gateway",
        paymentRef: `ref-c-${suffix}`,
        paidAmount: "1500000",
      },
    });
    // صندوق‌دار `sale.price_override` ندارد — و سفارش سایت بدون قیمت
    // معنا ندارد. دروازه، نقش است نه نوع احراز هویت.
    assert.equal(r.statusCode, 403, r.body);
    const b = JSON.parse(r.body) as { error: { code: string } };
    assert.equal(b.error.code, "deny");
  });

  // ── ثبت سفارش ───────────────────────────────────────────────────

  test("سفارش سایت با قیمت کمپین ثبت می‌شود و همان قیمت می‌نشیند", async () => {
    const r = await order({
      branchId: BRANCH,
      warehouseId: STORE_WH,
      externalId: `wc-${suffix}-1`,
      customerMobile: "۰۹۱۲۳۴۵۶۷۸۹",
      customerName: "مشتری سایت",
      customerProfile:{city:"کرمان",address:"آزمایشی",postalCode:"7612345678",province:"کرمان",
        guides:[{sku,height:180,weight:80,size:"L"}]},
      lines: [
        { sku, qty: "2", unitPrice: "1500000" },
        { sku: sku2, qty: "1", unitPrice: "2000000" },
      ],
      shippingAmount: "300000",
      paymentMethod: "gateway",
      paymentRef: `ref-${suffix}-1`,
      paidAmount: "5300000",
    });
    assert.equal(r.statusCode, 201, r.body);
    const body = JSON.parse(r.body) as OrderResponse;
    assert.equal(body.status, "finalized");
    assert.ok(body.number, "فاکتور نهایی شماره می‌گیرد");
    const profile=await sql`SELECT c.address,c.city,c.postal_code,p.height_cm,p.weight_kg,p.recommendations
      FROM sales.customer c JOIN sales.web_customer_profile p ON p.customer_id=c.id WHERE p.invoice_id=${body.invoiceId}::uuid`.execute(handle.db);
    assert.deepEqual(profile.rows,[{address:"آزمایشی",city:"کرمان",postal_code:"7612345678",height_cm:"180.0",weight_kg:"80.0",recommendations:[{sku,size:"L"}]}]);
    const backfill={externalId:`wc-${suffix}-1`,customerMobile:"+989123456789",customerProfile:{city:"شهر دیگر",address:"آدرس دیگر"}};
    const updated=await order(backfill,"/web/customer-profile");
    assert.equal(updated.statusCode,200,updated.body);
    assert.equal((await order({...backfill,customerMobile:"09120009999"},"/web/customer-profile")).statusCode,409);
    const saved=await sql`SELECT c.address FROM sales.customer c JOIN sales.invoice i ON i.customer_id=c.id
      JOIN sales.customer_branch cb ON cb.customer_id=c.id AND cb.branch_id=i.branch_id WHERE i.id=${body.invoiceId}::uuid`.execute(handle.db);
    assert.deepEqual(saved.rows,[{address:"آزمایشی"}]);
    // ۲×۱٬۵۰۰٬۰۰۰ + ۲٬۰۰۰٬۰۰۰ + ۳۰۰٬۰۰۰ کرایه
    assert.equal(body.payableAmount, "5300000");

    const line = await sql<{ unit_price: string; list_price: string | null; reason: string | null }>`
      SELECT l.unit_price, l.list_price, l.price_override_reason AS reason
        FROM sales.invoice_line l
        JOIN catalog.variation v ON v.id = l.variation_id
       WHERE l.invoice_id = ${body.invoiceId}::uuid AND v.sku = ${sku}`.execute(handle.db);
    assert.equal(line.rows[0]!.unit_price, "1500000", "قیمت سایت روی سطر نشست");
    assert.equal(line.rows[0]!.list_price, "2000000", "قیمت فهرست هم ثبت شد");
    assert.equal(line.rows[0]!.reason, "قیمت سایت");

    // قیمت برابر فهرست، بازنویسی نیست — سطر دوم باید تمیز بماند.
    const clean = await sql<{ list_price: string | null }>`
      SELECT l.list_price
        FROM sales.invoice_line l
        JOIN catalog.variation v ON v.id = l.variation_id
       WHERE l.invoice_id = ${body.invoiceId}::uuid AND v.sku = ${sku2}`.execute(handle.db);
    assert.equal(clean.rows[0]!.list_price, null);
  });

  test("موبایل سایت و موبایل صندوق یک مشتری می‌سازند", async () => {
    // «۰۹۱۲…» فارسی از سفارش قبلی و «+98912…» از این یکی — یک سطر.
    const r = await order({
      branchId: BRANCH,
      warehouseId: STORE_WH,
      externalId: `wc-${suffix}-mobile`,
      customerMobile: "+989123456789",
      lines: [{ sku, qty: "1", unitPrice: "2000000" }],
      paymentMethod: "gateway",
      paymentRef: `ref-${suffix}-m`,
      paidAmount: "2000000",
    });
    assert.equal(r.statusCode, 201, r.body);

    const c = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.customer
       WHERE mobile_normalized = sales.normalize_mobile('09123456789')`.execute(handle.db);
    assert.equal(c.rows[0]!.n, "1", "یک مشتری، نه دو تا");
  });

  test("تلفن قلابی سفارش سایت، مشتری مشترک نمی‌سازد", async () => {
    // ⚠️ رگرسیون یک باگ اثبات‌شده. `sales.normalize_mobile` نرمال‌ساز
    //    است نه اعتبارسنج: هر چیزی بی‌رقم به رشته **خالی** تبدیل
    //    می‌شود، نه NULL — و رشته خالی NULL نیست، پس قید یکتایی رویش
    //    اعمال می‌شود.
    //
    //    نتیجه: پنج سفارش با تلفن قلابیِ **متفاوت** («-»، «abc»،
    //    «N/A»، «   .»، «ندارد») همه به **یک** پرونده با
    //    `mobile_normalized = ''` می‌چسبیدند، با نام هرکسی که اول
    //    آمده بود. سابقه خرید و مانده چند نفر بی‌ربط زیر یک پرونده.
    // ⚠️ SKU **اختصاصی** این ادعا، نه SKU مشترک: پنج فروش روی کالای
    //    مشترک، عددِ «موجودی در دسترس» را برای ادعای بعدی عوض می‌کرد و
    //    آن را قرمز می‌کرد. تستی که به ترتیب اجرا یا به باقی‌ماندهٔ
    //    تستِ دیگر وابسته باشد، خودش یک نقص است (بند ۷۲ الحاقیه).
    const junkSku = `SKU-${suffix}-junk`;
    const jv = await sql<{ id: string }>`
      INSERT INTO catalog.variation (product_id, color, size, sku)
      SELECT p.id, 'سبز', 'XL', ${junkSku} FROM catalog.product p
       WHERE p.code = ${`P-${suffix}`} RETURNING id`.execute(handle.db);
    const jid = jv.rows[0]!.id;
    await sql`INSERT INTO catalog.price (variation_id, price_list, amount)
              VALUES (${jid}, 'default', 1000000)`.execute(handle.db);
    await sql`SELECT platform.set_actor(${SYSTEM_USER}::uuid)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(
                ${jid}::uuid, ${STORE_WH}::uuid, 20, 'purchase_receipt',
                'test_receipt', '00000000-0000-7000-8000-00000000fa11'::uuid, ${SYSTEM_USER}::uuid, 500000)`.execute(handle.db);

    const junk = ["-", "abc", "N/A", "   .", "ندارد"];
    for (const [i, phone] of junk.entries()) {
      const r = await order({
        branchId: BRANCH,
        warehouseId: STORE_WH,
        externalId: `wc-${suffix}-junk-${i}`,
        customerMobile: phone,
        customerName: `مشتری ${phone}`,
        lines: [{ sku: junkSku, qty: "1", unitPrice: "1000000" }],
        paymentMethod: "gateway",
        paymentRef: `ref-${suffix}-j${i}`,
        paidAmount: "1000000",
      });
      // سفارش باید **ثبت شود** — تلفن بی‌معنا نباید سفارش سایت را
      // بشکند. قاعده حاکم افزونه: ارسال نباید Checkout را خراب کند.
      assert.equal(r.statusCode, 201, `تلفن «${phone}»: ${r.body}`);
    }

    const empty = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.customer
       WHERE mobile_normalized = ''`.execute(handle.db);
    assert.equal(empty.rows[0]!.n, "0",
      "هیچ مشتری‌ای با موبایل خالی ساخته نشود — آن پرونده مشترک می‌شد");

    // و آن فاکتورها باید **ناشناس** باشند، نه چسبیده به یک پرونده.
    // شناسه سفارش سایت روی **پرداخت** می‌نشیند، نه روی فاکتور.
    const anon = await sql<{ n: string }>`
      SELECT count(*)::text AS n
        FROM sales.invoice i
        JOIN treasury.payment p ON p.invoice_id = i.id
       WHERE p.client_event_id LIKE ${`woo:wc-${suffix}-junk-%`}
         AND i.customer_id IS NULL`
      .execute(handle.db);
    assert.equal(anon.rows[0]!.n, String(junk.length),
      "هر پنج فاکتور باید بدون مشتری بمانند");
  });

  test("Shopino pays for the customer once and remains due until a bank statement", async () => {
    const variant = await handle.db.selectFrom("catalog.variation").select("id").where("sku", "=", sku2).executeTakeFirstOrThrow();
    await sql`SELECT inventory.apply_movement(${variant.id}::uuid,${STORE_WH}::uuid,3,'opening',NULL,NULL,${SYSTEM_USER}::uuid,800000)`.execute(handle.db);
    const bankGateway = () => sql<{ id: string }>`SELECT treasury.payment_terminal(${BRANCH}::uuid,'gateway') AS id`.execute(handle.db);
    const gatewayBefore = (await bankGateway()).rows[0]!.id;
    assert.ok(gatewayBefore);
    let clearing = "";
    for (const externalId of ["9029", "9030"]) {
      const payload = { branchId: BRANCH, warehouseId: STORE_WH, externalId,
        lines: [{ sku: sku2, qty: "1", unitPrice: "93000000" }], paymentMethod: "gateway", paidAmount: "93000000" };
      const rejected = await order(payload);
      assert.equal(rejected.json().error.code, "ref_required", rejected.body);
      const corrected = { ...payload, paymentMethod: "shopino" };
      const responses = await Promise.all([order(corrected), order(corrected)]);
      assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 201], responses.map(r => r.body).join("\n"));
      const id = responses[0]!.json<OrderResponse>().invoiceId;
      assert.equal(responses[1]!.json<OrderResponse>().invoiceId, id);
      assert.equal((await order(corrected)).json<OrderResponse>().invoiceId, id, "retry after losing the first ACK");
      assert.equal((await order({ ...payload, paymentRef: "other-evidence" })).statusCode, 409);
      const result = await sql<{ id: string; amount: string; method: string; reference: string | null; movement: string; qty: string; pending: boolean }>`
        SELECT a.id,p.amount::text,p.method_code AS method,p.ref_no AS reference,
          (SELECT count(*) FROM inventory.stock_movement WHERE ref_type='invoice' AND ref_id=i.id)::text AS movement,
          (SELECT sum(qty) FROM inventory.stock_movement WHERE ref_type='invoice' AND ref_id=i.id)::text AS qty,
          (a.marketplace_method='shopino' AND a.branch_id=i.branch_id AND a.settlement_account_id IS NULL
           AND p.settlement_id IS NULL AND p.status='succeeded' AND a.ledger_account_code='1104'
           AND p.amount=i.payable_amount) AS pending
        FROM treasury.payment p JOIN sales.invoice i ON i.id=p.invoice_id JOIN treasury.account a ON a.id=p.account_id
        WHERE i.id=${id}::uuid AND p.client_event_id=${"woo:" + externalId}`.execute(handle.db);
      assert.equal(result.rows.length, 1);
      const row = result.rows[0]!;
      if (clearing) assert.equal(row.id, clearing);
      clearing = row.id;
      assert.equal(row.amount, "93000000");
      assert.equal(row.method, "shopino");
      assert.equal(row.reference, null);
      assert.equal(row.movement, "1");
      assert.equal(Number(row.qty), -1);
      assert.equal(row.pending, true);
    }
    assert.equal((await bankGateway()).rows[0]!.id, gatewayBefore);
    const generic = { branchId: BRANCH, warehouseId: STORE_WH, externalId: "preexisting-with-ack-lost",
      lines: [{ sku: sku2, qty: "1", unitPrice: "2000000" }], paidAmount: "2000000" };
    const recorded = await order({ ...generic, paymentMethod: "gateway", paymentRef: "actual-bank-ref" });
    assert.equal(recorded.statusCode, 201, recorded.body);
    assert.equal((await order({ ...generic, paymentMethod: "shopino" })).statusCode, 409);
    const underpaid = await order({ ...generic, externalId: "underpaid-shopino", paymentMethod: "shopino", paidAmount: "0" });
    assert.equal(underpaid.json().error.code, "shopino_amount_mismatch", underpaid.body);
    assert.equal(await handle.db.selectFrom("platform.inbox_message").select("event_id")
      .where("event_id", "=", "woo-order:underpaid-shopino").executeTakeFirst(), undefined);
    const bank = await handle.db.selectFrom("treasury.account").select("id").where("kind", "=", "bank")
      .where("branch_id", "=", BRANCH).executeTakeFirstOrThrow();
    const payout = async (actual: string | null, statementFee = "0") => handle.db.transaction().execute(async trx => {
      const s = await sql<{ id: string }>`INSERT INTO treasury.settlement
        (source_account_id,bank_account_id,branch_id,period_from,period_to,bank_reported_amount,fee_amount,created_by)
        VALUES (${clearing}::uuid,${bank.id}::uuid,${BRANCH}::uuid,platform.business_date(),platform.business_date(),
          ${actual}::numeric,${statementFee}::numeric,${SYSTEM_USER}::uuid) RETURNING id`.execute(trx);
      const id = s.rows[0]!.id;
      await sql`SELECT treasury.post_settlement(${id}::uuid,${SYSTEM_USER}::uuid)`.execute(trx);
      return sql<{ gross: string; net: string; fee: string }>`SELECT gross_amount::text AS gross,
        net_amount::text AS net,fee_amount::text AS fee FROM treasury.settlement WHERE id=${id}::uuid`.execute(trx);
    });
    await assert.rejects(payout(null), /مبلغ واریز واقعی/);
    await assert.rejects(payout("93000000"), /کارمزد صورت‌حساب/);
    assert.deepEqual((await payout("184000000", "2000000")).rows[0], { gross: "186000000", net: "184000000", fee: "2000000" });
    const refund = await handle.db.transaction().execute(async trx => {
      const created = await sql<{ id: string }>`INSERT INTO sales.sale_return
        (branch_id,invoice_id,warehouse_id,reason_code,refund_amount,refund_method,created_by)
        SELECT ${BRANCH}::uuid,p.invoice_id,${STORE_WH}::uuid,'web_refund',p.amount,'shopino',${SYSTEM_USER}::uuid
          FROM treasury.payment p WHERE p.client_event_id='woo:9029' RETURNING id`.execute(trx);
      const id = created.rows[0]!.id;
      await sql`INSERT INTO sales.sale_return_line(return_id,invoice_line_id,qty,restock,unit_price,net_amount,unit_cost,cogs_amount)
        SELECT ${id}::uuid,l.id,1,true,0,0,0,0 FROM sales.invoice_line l JOIN treasury.payment p ON p.invoice_id=l.invoice_id
        WHERE p.client_event_id='woo:9029'`.execute(trx);
      await sql`SELECT sales.post_return(${id}::uuid,${SYSTEM_USER}::uuid)`.execute(trx);
      return sql<{ account: string; amount: string; origin: string }>`SELECT p.account_id AS account,p.amount::text,
        incoming.client_event_id AS origin FROM treasury.payment p JOIN treasury.payment incoming ON incoming.id=p.refund_origin_id
        WHERE p.return_id=${id}::uuid AND p.direction='out' AND p.settlement_id IS NULL`.execute(trx);
    });
    assert.deepEqual(refund.rows, [{ account: clearing, amount: "93000000", origin: "woo:9029" }]);
  });

  test("Webhook تکراری فاکتور دوم نمی‌سازد", async () => {
    const payload = {
      branchId: BRANCH,
      warehouseId: STORE_WH,
      externalId: `wc-${suffix}-dup`,
      lines: [{ sku, qty: "1", unitPrice: "1800000" }],
      paymentMethod: "gateway",
      paymentRef: `ref-${suffix}-dup`,
      paidAmount: "1800000",
    };

    const first = JSON.parse((await order(payload)).body) as OrderResponse;
    const second = await order(payload);

    assert.equal(second.statusCode, 200, second.body);
    const body = JSON.parse(second.body) as OrderResponse;
    assert.equal(body.replayed, true);
    assert.equal(body.invoiceId, first.invoiceId, "همان فاکتور، نه یکی تازه");
    const proof = (externalId: string) => app.inject({ method: "GET", url: "/web/order-stock-proof",
      ...auth(), query: { externalId, branchId: BRANCH, warehouseId: STORE_WH, invoiceId: first.invoiceId } });
    const verified = await proof(payload.externalId);
    assert.equal(verified.statusCode, 200, verified.body);
    assert.equal(verified.json().lines.length, 1);
    assert.equal(verified.json().lines[0].sku, sku);
    assert.equal(verified.json().lines[0].lineNo, 1);
    assert.equal(Number(verified.json().lines[0].qty), 1);
    assert.deepEqual((await proof("mismatched-order")).json().lines, []);

    const n = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.invoice WHERE id = ${first.invoiceId}::uuid`
      .execute(handle.db);
    assert.equal(n.rows[0]!.n, "1");
  });

  test("کالای ناشناخته سفارش را رد می‌کند و چیزی جا نمی‌گذارد", async () => {
    const before = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.invoice`.execute(handle.db);

    const r = await order({
      branchId: BRANCH,
      warehouseId: STORE_WH,
      externalId: `wc-${suffix}-ghost`,
      lines: [{ sku: `SKU-${suffix}-ghost`, qty: "1", unitPrice: "1000000" }],
      paymentMethod: "gateway",
      paymentRef: `ref-${suffix}-g`,
      paidAmount: "1000000",
    });
    assert.equal(r.statusCode, 422, r.body);

    // ⚠️ هسته این ادعا: **پیش‌نویس نیمه‌کاره جا نماند.** همه‌چیز در یک
    //    تراکنش است؛ اگر روزی جدا شود، اینجا یک فاکتور اضافه می‌ماند
    //    که درآمدش هرگز به دفتر نمی‌رود و کسی دنبالش نمی‌گردد.
    const after_ = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.invoice`.execute(handle.db);
    assert.equal(after_.rows[0]!.n, before.rows[0]!.n, "هیچ فاکتوری جا نماند");
  });

  test("درآمد سفارش سایت همان لحظه به دفتر نمی‌رود", async () => {
    // ADR-003: سند درآمد و COGS کار بستن شبانه دوره کانال است. کالا
    // ولی همان لحظه از انبار خارج شده.
    const unposted = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.unposted_revenue`.execute(handle.db);
    assert.notEqual(unposted.rows[0]!.n, "0", "دوره سایت هنوز باز است");
  });

  // ── خوراک موجودی ────────────────────────────────────────────────

  test("خوراک موجودی عدد در دسترس را می‌دهد", async () => {
    const r = await app.inject({
      method: "GET",
      url: `/web/stock?warehouseId=${STORE_WH}`,
      ...auth(),
    });
    assert.equal(r.statusCode, 200, r.body);
    const body = JSON.parse(r.body) as {
      cursor: string | null;
      items: { sku: string; available: string }[];
    };
    const row = body.items.find((i) => i.sku === sku);
    assert.ok(row, "کالای تست در خوراک هست");
    // ۱۰ اولیه منهای ۱ (CSRF) و ۲ و ۱ (موبایل) و ۱ (تکراری) = ۵
    assert.equal(row.available, "5");
    assert.ok(body.cursor, "مکان‌نما برای درخواست بعدی برمی‌گردد");
  });

  test("stock lookup returns only the selected variation and warehouse", async () => {
    const { id } = await handle.db.selectFrom("catalog.variation").select("id").where("sku", "=", sku2).executeTakeFirstOrThrow();
    for (const [target, expected] of [[id, [id]], ["00000000-0000-7000-8000-ffffffffffff", []]] as const) {
      const response = await app.inject({ method: "GET", url: `/web/stock?warehouseId=${STORE_WH}&variationId=${target}&limit=1`, ...auth() });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().warehouseId, STORE_WH);
      assert.deepEqual(response.json().items.map((item: {variationId: string}) => item.variationId), expected);
    }
  });

  test("کالای غیرفعال «صفر» است، نه غایب", async () => {
    await sql`UPDATE catalog.variation SET status = 'archived' WHERE sku = ${sku2}`.execute(
      handle.db,
    );
    const r = await app.inject({
      method: "GET",
      url: `/web/stock?warehouseId=${STORE_WH}`,
      ...auth(),
    });
    const body = JSON.parse(r.body) as { items: { sku: string; available: string }[] };
    const row = body.items.find((i) => i.sku === sku2);
    // ⚠️ اگر از خوراک حذف شود، سایت عدد قبلی‌اش را نگه می‌دارد و
    //    می‌فروشد. «صفر» تنها چیزی است که جلوی فروشِ کالای بایگانی را
    //    می‌گیرد.
    assert.ok(row, "کالای بایگانی از خوراک حذف نمی‌شود");
    assert.equal(row.available, "0");
    await sql`UPDATE catalog.variation SET status = 'active' WHERE sku = ${sku2}`.execute(
      handle.db,
    );
  });
  test("F16: سفارش وب مالیات فعال را در سطر و مبلغ قابل پرداخت حفظ می‌کند", async () => {
    await sql`SELECT platform.set_setting('tax.enabled','true'::jsonb,'Tax regression',${SYSTEM_USER}::uuid)`.execute(handle.db);
    await sql`SELECT platform.set_setting('tax.default_rate','10'::jsonb,'Tax regression',${SYSTEM_USER}::uuid)`.execute(handle.db);
    try {
      const wrong={branchId:BRANCH,warehouseId:STORE_WH,externalId:`tax-diff-${suffix}`,lines:[{sku,qty:"1",unitPrice:"2000000"}],paymentMethod:"gateway",paidAmount:"2200000",siteTotals:{tax:"150000",total:"2200000"}};
      const count=async()=>(await sql`SELECT (SELECT count(*) FROM sales.invoice) AS invoices,(SELECT count(*) FROM treasury.payment) AS payments,(SELECT count(*) FROM inventory.stock_movement) AS movements`.execute(handle.db)).rows[0];
      const before=await count();
      for(let attempt=0;attempt<2;attempt++){const failed=await order(wrong);assert.equal(failed.statusCode,422,failed.body);assert.equal(failed.json().error.code,"woo_totals_mismatch");}
      assert.deepEqual(await count(),before);
      const response = await order({ branchId: BRANCH, warehouseId: STORE_WH, externalId: `tax-${suffix}`,siteTotals:{tax:"200000",total:"2200000"},
        lines: [{ sku, qty: "1", unitPrice: "2000000" }], paymentMethod: "gateway", paymentRef: `tax-${suffix}`, paidAmount: "2200000" });
      assert.equal(response.statusCode, 201, response.body);
      assert.equal(response.json().payableAmount, "2200000");
      const row = await handle.db.selectFrom("sales.invoice_line").select("tax_amount")
        .where("invoice_id", "=", response.json().invoiceId).executeTakeFirstOrThrow();
      assert.equal(row.tax_amount, "200000");
      const actor=(await sql<{actor:string}>`SELECT payload->>'actorId' AS actor FROM platform.inbox_message WHERE source='api.web.order' AND event_id=${"woo-order:tax-"+suffix}`.execute(handle.db)).rows[0]!.actor;
      const snapshot=[{id:"tax-"+suffix,date_paid:"2026-11-01",status:"cancelled",total:"2200000",total_tax:"5000",fee_lines:[{total:"1000",total_tax:"0"}]},
        {id:"missed-"+suffix,date_paid:"2026-11-01",status:"processing",total:"200",total_tax:"0"}];
      const beforeReview=await count();
      const findings=await handle.db.transaction().setAccessMode("read only").execute(tx=>reconcileWooSnapshot(tx,actor,snapshot,"rial"));
      assert.deepEqual(findings.find(r=>r.orderId===snapshot[0]!.id)?.issues,["fee_review","cancelled_after_posting","tax_mismatch"]);
      assert.deepEqual(findings.find(r=>r.orderId===snapshot[1]!.id)?.issues,["paid_missing"]);
      assert.deepEqual(await count(),beforeReview);
    } finally {
      await sql`SELECT platform.set_setting('tax.enabled','false'::jsonb,'Restore test setting',${SYSTEM_USER}::uuid)`.execute(handle.db);
    }
  });

  test("مجوز قیمت سفارش سایت و Snapshot قلم از یک خواندن استفاده می‌کنند", async () => {
    const variation = await handle.db.selectFrom("catalog.variation").select("id").where("sku", "=", sku).executeTakeFirstOrThrow();
    const original = InvoiceService.prototype.currentPrice;
    let reads = 0;
    const reprice = (amount: number) => handle.db.transaction().execute(async trx => {
      await sql`SELECT platform.set_actor(${SYSTEM_USER}::uuid)`.execute(trx);
      await sql`SELECT catalog.set_price(${variation.id}::uuid,${amount}::numeric)`.execute(trx);
    });
    InvoiceService.prototype.currentPrice = async function (...args) {
      const captured = await original.apply(this, args);
      if (args[0] === variation.id && ++reads === 1) await reprice(4000000);
      return captured;
    };
    try {
      const response = await order({ branchId: BRANCH, warehouseId: STORE_WH, externalId: `snapshot-${suffix}`,
        lines: [{ sku, qty: "1", unitPrice: "1800000" }], shippingAmount: "0", paymentMethod: "gateway",
        paidAmount: "1800000", paymentRef: `snapshot-ref-${suffix}` });
      assert.equal(response.statusCode, 201, response.body);
      assert.equal(reads, 1);
      const line = await handle.db.selectFrom("sales.invoice_line").select(["unit_price", "list_price"])
        .where("invoice_id", "=", response.json<OrderResponse>().invoiceId).executeTakeFirstOrThrow();
      assert.deepEqual(line, { unit_price: "1800000", list_price: "2000000" });
    } finally {
      InvoiceService.prototype.currentPrice = original;
      await reprice(2000000);
    }
  });

  test("Web exchange posts once under its original receipt from one register session", async t => {
    async function staff(tag: string, role = "admin") {
      const username = tag + suffix;
      const user = await handle.db.insertInto("identity.app_user").values({
        username, full_name: tag, password_hash: await hashSecret(PASSWORD), pin_hash: null,
        mobile: null, totp_secret: null, is_active: true,
      }).returning("id").executeTakeFirstOrThrow();
      await handle.db.insertInto("identity.user_role").values({user_id:user.id,role_code:role,branch_id:BRANCH}).execute();
      const logged = await loginWithMfa(app, {method:"POST",url:"/auth/login",remoteAddress:tag==="exchangeA"?"127.0.1.1":"127.0.1.2",payload:{username,password:PASSWORD}});
      assert.equal(logged.statusCode,200,logged.body);
      const cookies = Object.fromEntries(logged.cookies.map(c=>[c.name,c.value]));
      return {cookies,headers:{"x-csrf-token":cookies.labelmod_csrf!}};
    }
    const operator=await staff("exchangeA");
    const configured=await app.inject({method:"PATCH",url:"/settings/exchange.debt_policy",...operator,
      payload:{value:"debt_first",reason:"آزمون تعویض سایت"}});
    assert.equal(configured.statusCode,200,configured.body);
    const opened=await app.inject({method:"POST",url:"/shifts",...operator,payload:{branchId:BRANCH,openingCash:"0"}});
    assert.equal(opened.statusCode,201,opened.body);
    const customer = await app.inject({method:"POST",url:"/customers",...operator,
      payload:{mobile:"09120007799",fullName:"Exchange fixture"}});
    assert.equal(customer.statusCode,201,customer.body);
    const sale=await order({branchId:BRANCH,warehouseId:STORE_WH,externalId:"exchange-"+suffix,
      customerMobile:"09120007799",customerName:"Exchange fixture",
      lines:[{sku,qty:"1",unitPrice:"1600000"}],shippingAmount:"0",paymentMethod:"gateway",
      paidAmount:"1600000",paymentRef:"ex-"+suffix});
    assert.equal(sale.statusCode,201,sale.body);
    const {invoiceId,number}=sale.json<OrderResponse>();
    const line=await handle.db.selectFrom("sales.invoice_line").select("id").where("invoice_id","=",invoiceId).executeTakeFirstOrThrow();
    const replacement=await handle.db.selectFrom("catalog.variation").select("id").where("sku","=",sku2).executeTakeFirstOrThrow();
    const body={invoiceId,warehouseId:STORE_WH,returnWarehouseId:STORE_WH,reasonCode:"size_small",
      lines:[{invoiceLineId:line.id,qty:"1"}],replacements:[{variationId:replacement.id,qty:"1"}]};
    const preview=await app.inject({method:"POST",url:"/exchanges/quote",...operator,payload:body});
    assert.equal(preview.statusCode,200,preview.body);

    assert.equal(preview.json().collectAmount,"400000");
    const payload={...body,confirmed:true,collectMethod:"cash",token:preview.json().token};
    const day = (await sql<{day:string}>`SELECT platform.business_date()::text AS day`.execute(handle.db)).rows[0]!.day;
    const reportQuery = `branchId=${BRANCH}&date=${day}`;
    type ChannelActivity = {breakdown:{sales:string;returns:string;difference:string};channel:string; salesAmount:string; invoiceCount:number; returnCount:number; exchangeCount:number};
    const readChannels = async () => {
      const response = await app.inject({method:"GET",url:`/reports/daily/channels?${reportQuery}`,...operator});
      assert.equal(response.statusCode,200,response.body);
      const {channels}=response.json<{channels:ChannelActivity[]}>();
      for(const row of channels){
        const {sales,returns,difference}=row.breakdown;
        assert.equal(BigInt(sales)-BigInt(returns)+BigInt(difference),BigInt(row.salesAmount));
      }
      return channels;
    };
    const buyer = await handle.db.selectFrom("sales.invoice").select("customer_id")
      .where("id", "=", invoiceId).executeTakeFirstOrThrow();
    async function readExchangeReports() {
      const current = `from=${day}&to=${day}&branchId=${BRANCH}`;
      const comparison = `${current}&prevFrom=2020-01-01&prevTo=2020-01-01`;
      const get = async (path: string) => {
        const response = await app.inject({ method: "GET", url: path, ...operator });
        assert.equal(response.statusCode, 200, response.body);
        return response;
      };
      type SalesRow = { channel: string; invoiceCount: number; netAmount: string };
      const [sales, hourly, compare, basket, period, customerBasket, profile, creators, finalizers] = await Promise.all([
        get(`/reports/sales?${current}`), get(`/reports/hourly?${current}`),
        get(`/reports/compare?${comparison}`), get(`/reports/basket?${current}`),
        get(`/reports/dashboard/period?${comparison}`), get(`/reports/customer-basket?${current}&limit=500`),
        get(`/customers/${buyer.customer_id}`), get(`/reports/staff-sales?${current}&basis=creator`),
        get(`/reports/staff-sales?${current}&basis=finalizer`),
      ]);
      const webTotals = [sales, hourly, compare, basket].map(response => {
        const web = response.json<{ rows: SalesRow[] }>().rows.filter(row => row.channel === "web");
        return { count: web.reduce((n, r) => n + r.invoiceCount, 0),
          net: web.reduce((n, r) => n + BigInt(r.netAmount), 0n) };
      });
      const { totals } = period.json<{current: {totals: {salesAmount:string; invoiceCount:number; averageInvoice:string|null}}}>().current;
      const customer = customerBasket.json().rows.find((row: { customerId: string }) => row.customerId === buyer.customer_id);
      assert.ok(customer);
      const staffTotals = [creators, finalizers].map(response => {
        const rows: { invoiceCount: string; returnedAmount: string; netSalesAmount: string }[] = response.json().rows;
        return {
          count: rows.reduce((n,r) => n + Number(r.invoiceCount), 0),
          net: rows.reduce((n,r) => n + BigInt(r.netSalesAmount), 0n),
          returned: rows.reduce((n,r) => n + BigInt(r.returnedAmount), 0n),
        };
      });
      return { webTotals, totals, customer, profile: profile.json().customer, staffTotals };
    }
    const beforeReports = await readExchangeReports();
    const beforeChannels = await readChannels();
    const key=crypto.randomUUID();
    const post=()=>app.inject({method:"POST",url:"/exchanges",...operator,headers:{...operator.headers,"idempotency-key":key},payload});
    const results=await Promise.all([post(),post()]);
    for (const r of results) assert.equal(r.statusCode,200,r.body);
    assert.equal(results[0]!.json().id,results[1]!.json().id);
    const exchanges=await sql<{number:string;collect:string}>`SELECT sales.invoice_display_number(replacement_invoice_id) AS number,
      collect_amount::text AS collect FROM sales.exchange WHERE receipt_root_id=${invoiceId}::uuid`.execute(handle.db);
    assert.deepEqual(exchanges.rows,[{number,collect:"400000"}]);
    const draft = await app.inject({method:"POST",url:"/invoices",...operator,payload:{branchId:BRANCH,warehouseId:STORE_WH}});
    assert.equal(draft.statusCode,201,draft.body);
    const recent = await app.inject({method:"GET",url:`/dashboard/recent-sales?${reportQuery}`,...operator});
    assert.equal(recent.statusCode,200,recent.body);
    const visible = recent.json().rows as { id:string; number:string; channel:string; status:string; payableAmount:string }[];
    assert.ok(visible.every(row => row.id!==draft.json().id && row.status!=="draft" && row.number));
    const replacementEvent = visible.filter(row => row.id===results[0]!.json().replacementInvoiceId);
    assert.equal(replacementEvent.length,1);
    assert.equal(replacementEvent[0]!.number,number);
    assert.equal(replacementEvent[0]!.channel,"web");
    assert.equal(replacementEvent[0]!.status,"exchanged");
    assert.equal(replacementEvent[0]!.payableAmount,"400000");
    const afterReports = await readExchangeReports();
    afterReports.webTotals.forEach((value, i) => {
      assert.equal(value.net - beforeReports.webTotals[i]!.net, 400000n);
      assert.equal(value.count, beforeReports.webTotals[i]!.count);
    });
    assert.equal(BigInt(afterReports.totals.salesAmount) - BigInt(beforeReports.totals.salesAmount), 400000n);
    assert.equal(afterReports.totals.invoiceCount, beforeReports.totals.invoiceCount);
    assert.equal(afterReports.totals.averageInvoice, beforeReports.totals.averageInvoice);
    assert.equal(afterReports.customer.invoiceCount, beforeReports.customer.invoiceCount);
    assert.equal(afterReports.customer.itemQty, beforeReports.customer.itemQty);
    assert.equal(BigInt(afterReports.customer.netAmount) - BigInt(beforeReports.customer.netAmount), 400000n);
    assert.equal(afterReports.profile.invoiceCount, beforeReports.profile.invoiceCount);
    assert.equal(BigInt(afterReports.profile.totalPurchased) - BigInt(beforeReports.profile.totalPurchased), 400000n);
    for (const [index, staff] of afterReports.staffTotals.entries()) {
      const before = beforeReports.staffTotals[index]!;
      assert.equal(staff.count, before.count);
      assert.equal(staff.returned, before.returned);
      assert.equal(staff.net - before.net, 400000n);
    }
    const channels = await readChannels();
    const web = channels.find(c => c.channel==="web")!;
    const originalWeb = beforeChannels.find(c => c.channel==="web")!;
    assert.equal(web.exchangeCount, originalWeb.exchangeCount + 1);
    assert.equal(web.invoiceCount, originalWeb.invoiceCount);
    assert.equal(web.returnCount, originalWeb.returnCount);
    assert.equal(BigInt(web.salesAmount) - BigInt(originalWeb.salesAmount), 400000n);
    assert.deepEqual(channels.find(c => c.channel==="pos"),beforeChannels.find(c => c.channel==="pos"));
    const daily = await app.inject({method:"GET",url:`/reports/daily?${reportQuery}`,...operator});
    assert.equal(daily.statusCode,200,daily.body);
    assert.equal(daily.json().exchangeCount,1);
    assert.equal(channels.reduce((sum,c)=>sum+BigInt(c.salesAmount),0n),BigInt(daily.json().salesAmount));
    const numberedReplacement=await sql`SELECT number FROM sales.invoice_number
      WHERE invoice_id=${results[0]!.json().replacementInvoiceId}::uuid`.execute(handle.db);
    assert.equal(numberedReplacement.rows.length,0);
    assert.equal(results[0]!.json().number,number);
    await t.test("a replacement issued in store is returnable at the register under the web receipt number", async () => {
      const clerk = await staff("returnClerk", "supervisor");
      const shift = await app.inject({method:"POST", url:"/shifts", ...clerk, payload:{branchId:BRANCH, openingCash:"2000000"}});
      assert.equal(shift.statusCode, 201, shift.body);
      const receipt = await app.inject({method:"GET", url:`/invoices/lookup?number=${number}&branchId=${BRANCH}`, ...clerk});
      assert.equal(receipt.statusCode, 200, receipt.body);
      assert.equal(receipt.json().id, invoiceId);
      const getRemaining = (id:string) => app.inject({method:"GET", url:`/invoices/${id}/returnable`, ...clerk});
      const root = await getRemaining(invoiceId);
      assert.equal(root.statusCode, 200, root.body);
      const replacementId = results[0]!.json().replacementInvoiceId;
      assert.deepEqual(root.json().receiptSources.map((source:{id:string}) => source.id), [replacementId]);
      const available = await getRemaining(replacementId);
      assert.equal(available.statusCode, 200, available.body);
      const refund = {
        invoiceId:replacementId, reasonCode:"changed_mind", reasonNote:"مشتری تمام وجه را نقدی دریافت کرد", refundAmount:"2000000", refundMethod:"cash",
        shiftId:shift.json().id, confirmed:true, lines:[{invoiceLineId:available.json().lines[0].invoiceLineId, qty:"1"}],
      };
      const submit = (payload:typeof refund, intent:string) => app.inject({method:"POST", url:"/returns/commit", ...clerk,
        headers:{...clerk.headers, "idempotency-key":intent}, payload});
      const original = await submit({...refund, invoiceId, lines:[{invoiceLineId:line.id, qty:"1"}]}, crypto.randomUUID());
      assert.equal(original.statusCode, 403, original.body);
      const intent = crypto.randomUUID();
      const returned = await submit(refund, intent);
      assert.equal(returned.statusCode, 200, returned.body);
      assert.equal(returned.json().status, "posted");
      const replay = await submit(refund, intent);
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.json().id, returned.json().id);
      const refundedReports = await readExchangeReports();
      assert.equal(refundedReports.profile.invoiceCount, afterReports.profile.invoiceCount);
      assert.equal(BigInt(afterReports.profile.totalPurchased)-BigInt(refundedReports.profile.totalPurchased),2000000n);
      assert.equal(BigInt(afterReports.customer.netAmount)-BigInt(refundedReports.customer.netAmount),2000000n);
      assert.equal(refundedReports.customer.itemQty,"0.000");
      for (const [index, totals] of refundedReports.staffTotals.entries()) {
        assert.equal(totals.count,afterReports.staffTotals[index]!.count);
        assert.equal(totals.returned-afterReports.staffTotals[index]!.returned,2000000n);
      }
      const after = await getRemaining(invoiceId);
      assert.deepEqual(after.json().receiptSources, []);
    });
    await t.test("receipt handoff requires a release, grants once and withdraws safely", async()=>{
      const receiver=await staff("printStation");
      const call=async(url:string,body:Record<string,unknown>,actor=operator)=>{
        const response=await app.inject({method:"POST",url,...actor,payload:body});
        assert.equal(response.statusCode,200,response.body);
        return response.json();
      };
      const base="/receipt-station/"+BRANCH;
      const jobs="/receipt-print/jobs/";
      const id=crypto.randomUUID();
      assert.equal((await call(jobs+id,{invoiceId})).state,"unavailable");
      assert.equal((await call(base+"/next",{},receiver)).job,null);
      assert.equal((await call(jobs+id,{invoiceId})).state,"offered");
      assert.equal((await call(base+"/next",{},receiver)).job.id,id);
      const step=(action:string)=>call(base+"/jobs/"+id,{action},receiver);
      assert.equal((await step("ready")).state,"ready");
      assert.equal((await step("start")).granted,false);
      assert.equal((await call(jobs+id+"/decision",{action:"release"})).state,"released");
      const attempts=await Promise.all([step("start"),step("start")]);
      assert.equal(attempts.filter(a=>a.granted).length,1);
      assert.equal((await call(jobs+id+"/decision",{action:"withdraw"})).state,"printing");
      assert.equal((await step("done")).state,"done");
      assert.equal((await call(jobs+id,{invoiceId})).state,"done");
      const abandoned=crypto.randomUUID();
      await call(jobs+abandoned,{invoiceId});
      await call(base+"/next",{},receiver);
      await call(base+"/jobs/"+abandoned,{action:"ready"},receiver);
      await call(jobs+abandoned+"/decision",{action:"release"});
      assert.equal((await call(jobs+abandoned+"/decision",{action:"withdraw"})).state,"unavailable");
      assert.equal((await call(base+"/jobs/"+abandoned,{action:"start"},receiver)).granted,false);
    });

  });

  test("F23: Woo partial refunds preserve stock, shipping, ledger and replay identity", async () => {
    const reviewerName = `reviewer-${suffix}`;
    const reviewer = await handle.db.insertInto("identity.app_user").values({ username: reviewerName,
      full_name: "حسابدار آزمون", password_hash: await hashSecret(PASSWORD), pin_hash: null,
      mobile: null, totp_secret: null, is_active: true }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({ user_id: reviewer.id, role_code: "accountant", branch_id: BRANCH }).execute();
    const logged = await loginWithMfa(app, { method: "POST", url: "/auth/login", payload: { username: reviewerName, password: PASSWORD } });
    assert.equal(logged.statusCode, 200, logged.body);
    const cookies = Object.fromEntries(logged.cookies.map((c) => [c.name,c.value]));
    const human = { cookies, headers: { "x-csrf-token": cookies.labelmod_csrf! } };
    const decide = (id: string, decision = "approved", reason = "مدارک بازپرداخت و کالای برگشتی بررسی شد") => app.inject({
      method: "POST", url: `/web-refund-requests/${id}/decision`, ...human, payload: { decision, reason },
    });
    const externalId = `refund-${suffix}`;
    const created = await order({ branchId: BRANCH, warehouseId: STORE_WH, externalId,
      customerMobile: "09129998877", customerName: "Refund regression",
      lines: [{ sku, qty: "2", unitPrice: "2000000" }], shippingAmount: "100000",
      paymentMethod: "gateway", paidAmount: "4100000", paymentRef: `refund-ref-${suffix}` });
    assert.equal(created.statusCode, 201, created.body);
    const invoiceId = created.json<OrderResponse>().invoiceId;
    const call = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/web/refunds", ...auth(), payload });
    const payload = { orderId: externalId, refundId: `r1-${suffix}`, amount: "2050000",
      shippingAmount: "50000", lines: [{ lineNo: 1, qty: "1", restock: true }] };
    for (const change of [{ amount: "1000000000000000000" }, { shippingAmount: "1000000000000000000" },
      { lines: [{ lineNo: 1, qty: "100000000000", restock: true }] }]) {
      const oversized = await call({ ...payload, ...change });
      assert.equal(oversized.statusCode, 400, oversized.body);
    }
    const bad = await call({ ...payload, refundId: `bad-${suffix}`, amount: "100" });
    assert.equal(bad.statusCode, 201, bad.body);
    assert.equal(bad.json().status, "pending");
    const invalidDecision = await decide(bad.json().requestId);
    assert.equal(invalidDecision.statusCode, 422, invalidDecision.body);
    assert.equal(invalidDecision.json().error.code, "refund_amount_mismatch");
    const absent = await handle.db.selectFrom("sales.sale_return").select("id").where("invoice_id", "=", invoiceId).execute();
    assert.equal(absent.length, 0, "a mismatch rolls back stock, payment and journal together");
    const calls = await Promise.all([call(payload), call(payload)]);
    assert.deepEqual(calls.map((r) => r.statusCode).sort(), [200, 201]);
    assert.equal(calls[0]!.json().requestId, calls[1]!.json().requestId);
    assert.equal(calls[0]!.json().status, "pending");
    const pending = await handle.db.selectFrom("sales.sale_return").select("id").where("invoice_id", "=", invoiceId).execute();
    assert.equal(pending.length, 0, "تا تصمیم انسانی حتی پیش‌نویس برگ مالی ساخته نمی‌شود");
    const requestId = calls[0]!.json().requestId as string;
    const machineDecision = await app.inject({ method: "POST", url: `/web-refund-requests/${requestId}/decision`, ...auth(),
      payload: { decision: "approved", reason: "forged approval" } });
    assert.equal(machineDecision.statusCode, 403, machineDecision.body);
    // مجوز عمومی سرپرست جای تصمیم مستقل درخواست سایت را نمی‌گیرد.
    const returnedLine = await handle.db.selectFrom("sales.invoice_line").select("id")
      .where("invoice_id", "=", invoiceId).executeTakeFirstOrThrow();
    await sql`UPDATE identity.user_role SET role_code='supervisor' WHERE user_id=${reviewer.id}::uuid`.execute(handle.db);
    try {
      assert.equal((await decide(requestId)).statusCode, 403);
      for (const manualId of [invoiceId, invoiceId.toUpperCase()]) {
        const manual = await app.inject({ method: "POST", url: "/returns", ...human,
          payload: { invoiceId: manualId, reasonCode: "size_small", refundAmount: "0",
            lines: [{ invoiceLineId: returnedLine.id, qty: "1" }] } });
        assert.equal(manual.statusCode, 403, manual.body);
      }
      // پیش‌نویس باقی‌مانده از نسخهٔ قبلی نیز راه ثبت مستقل ندارد.
      const legacy = await sql<{id:string}>`INSERT INTO sales.sale_return
        (branch_id,invoice_id,warehouse_id,reason_code,refund_amount,created_by)
        VALUES(${BRANCH}::uuid,${invoiceId}::uuid,${STORE_WH}::uuid,'size_small',0,${reviewer.id}::uuid) RETURNING id`.execute(handle.db);
      const legacyId = legacy.rows[0]!.id;
      const post = await app.inject({ method: "POST", url: `/returns/${legacyId}/post`, ...human,
        headers: { ...human.headers, "idempotency-key": `legacy-web-return-${suffix}` }, payload: {} });
      assert.equal(post.statusCode, 403, post.body);
      const unchanged = await sql<{status:string; movements:string; entries:string}>`SELECT status,
        (SELECT count(*)::text FROM inventory.stock_movement WHERE ref_id=${legacyId}::uuid) AS movements,
        (SELECT count(*)::text FROM ledger.journal_entry WHERE ref_id=${legacyId}::uuid) AS entries
        FROM sales.sale_return WHERE id=${legacyId}::uuid`.execute(handle.db);
      assert.deepEqual(unchanged.rows[0], { status: "draft", movements: "0", entries: "0" });
      // این فقط fixture بی‌اثر در دیتابیس یک‌بارمصرف است.
      await sql`DELETE FROM sales.sale_return WHERE id=${legacyId}::uuid`.execute(handle.db);
    } finally {
      await sql`UPDATE identity.user_role SET role_code='accountant' WHERE user_id=${reviewer.id}::uuid`.execute(handle.db);
    }
    const ledgerBefore = await sql<{ n: string }>`SELECT count(*)::text AS n FROM treasury.payment WHERE invoice_id=${invoiceId}::uuid AND direction='out'`.execute(handle.db);
    assert.equal(ledgerBefore.rows[0]!.n, "0");
    const listed = await app.inject({ method: "GET", url: `/web-refund-requests?branchId=${BRANCH}`, ...human });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.ok(listed.json().items.some((item: { id: string }) => item.id === requestId));
    const approved = await Promise.all([decide(requestId), decide(requestId)]);
    for (const result of approved) assert.equal(result.statusCode, 200, result.body);
    assert.equal(approved[0]!.json().status, "posted");
    assert.equal(approved[0]!.json().returnId, approved[1]!.json().returnId, "دو تأیید هم‌زمان فقط یک برگ ایجاد می‌کنند");
    assert.equal((await decide(requestId, "rejected")).statusCode, 409);
    // شبیه‌سازی پیام معیوب قدیمی؛ رد انسانی نباید به تبدیل مبلغ آن وابسته باشد.
    await sql`UPDATE identity.approval_request SET context=jsonb_set(context,'{amount}','"1000000000000000000"')
      WHERE id=${bad.json().requestId}::uuid`.execute(handle.db);
    const rejected = await decide(bad.json().requestId, "rejected", "مبلغ اعلام‌شده نادرست است");
    assert.equal(rejected.statusCode, 200, rejected.body);
    assert.equal(rejected.json().status, "rejected");
    assert.equal((await decide(bad.json().requestId)).statusCode, 409);
    const rejectedReplay = await decide(bad.json().requestId, "rejected", "مبلغ اعلام‌شده نادرست است");
    assert.equal(rejectedReplay.statusCode, 200, rejectedReplay.body);
    // دادهٔ قدیمی با نمایش نامعتبر هم نه تأیید می‌شود و نه جلوی رد را می‌گیرد.
    const malformed = await call({ ...payload, refundId: `malformed-${suffix}` });
    assert.equal(malformed.statusCode, 201, malformed.body);
    for (const amount of ["0x10", "not-money"]) {
      await sql`UPDATE identity.approval_request SET context=jsonb_set(context,'{amount}',${JSON.stringify(amount)}::jsonb)
        WHERE id=${malformed.json().requestId}::uuid`.execute(handle.db);
      const invalid = await decide(malformed.json().requestId);
      assert.equal(invalid.statusCode, 400, invalid.body);
      const state = await sql<{status:string}>`SELECT status FROM identity.approval_request
        WHERE id=${malformed.json().requestId}::uuid`.execute(handle.db);
      assert.equal(state.rows[0]!.status, "pending");
    }
    assert.equal((await decide(malformed.json().requestId, "rejected", "دادهٔ قدیمی نامعتبر است")).statusCode, 200);
    assert.equal((await decide(malformed.json().requestId)).statusCode, 409);
    const afterRejected = await sql<{ returns: string; entries: string; movements: string }>`
      SELECT (SELECT count(*) FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid)::text AS returns,
        (SELECT count(*) FROM ledger.journal_entry WHERE ref_type='sale_return'
          AND ref_id IN (SELECT id FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid))::text AS entries,
        (SELECT count(*) FROM inventory.stock_movement WHERE ref_type='sale_return'
          AND ref_id IN (SELECT id FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid))::text AS movements
    `.execute(handle.db);
    assert.deepEqual(afterRejected.rows[0], { returns: "1", entries: "1", movements: "1" });
    const changed = await call({ ...payload, amount: "2050010" });
    assert.equal(changed.statusCode, 409, changed.body);
    const second = await call({ ...payload, refundId: `r2-${suffix}`, lines: [{ lineNo: 1, qty: "1", restock: false }] });
    assert.equal(second.statusCode, 201, second.body);
    // حتی کلید API پشتیبانی‌شده با نقش حسابدار مجاز به تصمیم انسانی نیست.
    const privilegedKey = newApiKey();
    await sql`INSERT INTO identity.api_client(name,user_id,key_hash,created_by)
      VALUES('overprivileged test',${reviewer.id}::uuid,${hashApiKey(privilegedKey)},${SYSTEM_USER}::uuid)`.execute(handle.db);
    const privileged = { authorization: `Bearer ${privilegedKey}` };
    const denied = await app.inject({ method: "POST", url: `/web-refund-requests/${second.json().requestId}/decision`, headers: privileged,
      payload: { decision: "approved", reason: "forged accountant" } });
    assert.equal(denied.statusCode, 403, denied.body);
    const lineId = await handle.db.selectFrom("sales.invoice_line").select("id").where("invoice_id", "=", invoiceId).executeTakeFirstOrThrow();
    const alternate = await app.inject({ method: "POST", url: "/returns", headers: privileged,
      payload: { invoiceId, reasonCode: "web_refund", refundAmount: "0", lines: [{ invoiceLineId: lineId.id, qty: "1" }] } });
    assert.equal(alternate.statusCode, 403, alternate.body);
    await sql`UPDATE identity.permission_rule SET allowed=false WHERE role_code='accountant' AND operation='web.refund.review'`.execute(handle.db);
    try { assert.equal((await decide(second.json().requestId)).statusCode, 403); }
    finally { await sql`UPDATE identity.permission_rule SET allowed=true WHERE role_code='accountant' AND operation='web.refund.review'`.execute(handle.db); }
    await sql`UPDATE identity.session SET pin_unlocked=true WHERE user_id=${reviewer.id}::uuid`.execute(handle.db);
    try { assert.equal((await decide(second.json().requestId)).statusCode, 403); }
    finally { await sql`UPDATE identity.session SET pin_unlocked=false WHERE user_id=${reviewer.id}::uuid`.execute(handle.db); }
    // نشست کامل otp شکل مشترک ورود پیامکی و کد بازیابی در PR93 است.
    await sql`UPDATE identity.session SET auth_method='otp' WHERE user_id=${reviewer.id}::uuid`.execute(handle.db);
    const secondApproved = await decide(second.json().requestId);
    assert.equal(secondApproved.statusCode, 200, secondApproved.body);
    const rows = await sql<{ count: string; paid: string; shipping: string; stock: string; cash: string }>`
      SELECT count(*)::text AS count,sum(r.refund_amount)::text AS paid,sum(r.shipping_amount)::text AS shipping,
       (SELECT coalesce(sum(m.qty),0)::text FROM inventory.stock_movement m
         WHERE m.ref_type='sale_return' AND m.ref_id IN (SELECT id FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid)) AS stock,
       (SELECT coalesce(sum(l.credit),0)::text FROM ledger.journal_line l JOIN ledger.journal_entry e ON e.id=l.entry_id
         WHERE e.ref_id IN (SELECT id FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid) AND l.account_code='1101') AS cash
      FROM sales.sale_return r WHERE r.invoice_id=${invoiceId}::uuid
    `.execute(handle.db);
    assert.equal(rows.rows[0]!.count, "2");
    assert.equal(BigInt(rows.rows[0]!.paid), 4100000n);
    assert.equal(BigInt(rows.rows[0]!.shipping), 100000n);
    assert.equal(Number(rows.rows[0]!.stock), 1, "the non-restocked unit never comes back into stock");
    assert.equal(BigInt(rows.rows[0]!.cash), 0n, "gateway returns never debit the cash drawer");
    const stockState = await handle.db.selectFrom("sales.invoice").select("status").where("id", "=", invoiceId).executeTakeFirstOrThrow();
    assert.equal(stockState.status, "returned");
    const replay = await call(payload);
    assert.equal(replay.statusCode, 200, replay.body);

    const other = newApiKey();
    const otherUser = await sql<{ id: string }>`INSERT INTO identity.app_user(username,full_name,is_active)
      VALUES(${`other-site-${suffix}`},'Other site',false) RETURNING id`.execute(handle.db);
    const otherId = otherUser.rows[0]!.id;
    await sql`INSERT INTO identity.user_role(user_id,role_code,branch_id) VALUES(${otherId}::uuid,'web',${BRANCH}::uuid)`.execute(handle.db);
    await sql`INSERT INTO identity.api_client(name,user_id,key_hash,created_by)
      VALUES('Other site',${otherId}::uuid,${hashApiKey(other)},${SYSTEM_USER}::uuid)`.execute(handle.db);
    const stolen = await app.inject({ method: "POST", url: "/web/refunds", headers: { authorization: `Bearer ${other}` }, payload });
    assert.equal(stolen.statusCode, 404, "same branch is insufficient to return another site's order");
    const unauthenticated = await app.inject({ method: "POST", url: "/web/refunds", payload });
    assert.equal(unauthenticated.statusCode, 401);
    await sql`UPDATE identity.permission_rule SET allowed=false WHERE role_code='web' AND operation='web.refund'`.execute(handle.db);
    try { assert.equal((await call(payload)).statusCode, 403, "revocation also denies replay"); }
    finally { await sql`UPDATE identity.permission_rule SET allowed=true WHERE role_code='web' AND operation='web.refund'`.execute(handle.db); }
  });

  // پیش از F100: آن آزمون در پایان دورهٔ کانال امروز را می‌بندد و پس از آن سفارش سایتِ امروز
  // عمداً رد می‌شود («دوره ثبت این فاکتور قبلاً بسته شده است»).
  test("F101: partial explicit discount on an indivisible multi-unit net is exact under duplicate delivery, retry and unit returns", async (t) => {
    // کوپن ووکامرس روی ۳ عدد: خالص ۴٬۴۹۹٬۹۹۹ بر ۳ بخش‌پذیر نیست. افزونه قیمت اصلی واقعی
    // و تخفیف صریح ۱ ریال را می‌فرستد؛ Core باید دقیقاً همان پول دریافتی را ثبت کند، موجودی را
    // یک بار کم کند، و سه مرجوعی تک‌عددی جمعاً نه کمتر و نه بیشتر از همان خالص پس بدهند.
    const sku = `PARTIAL-${suffix}`;
    const product = await sql<{ id: string }>`INSERT INTO catalog.product(code,name_internal)
      VALUES(${`PPARTIAL-${suffix}`},'کالای تخفیف جزئی آزمون') RETURNING id`.execute(handle.db);
    const variation = await sql<{ id: string }>`INSERT INTO catalog.variation(product_id,color,size,sku)
      VALUES(${product.rows[0]!.id}::uuid,${sku},'M',${sku}) RETURNING id`.execute(handle.db);
    const variationId = variation.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES(${variationId}::uuid,'default',1500000)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(${variationId}::uuid,${STORE_WH}::uuid,5,'purchase_receipt','test_receipt',
      '00000000-0000-7000-8000-00000000fa13'::uuid,${SYSTEM_USER}::uuid,900000)`.execute(handle.db);
    const onHand = async () => Number((await sql<{ on_hand: string }>`SELECT on_hand::text FROM inventory.stock_balance
      WHERE variation_id=${variationId}::uuid AND warehouse_id=${STORE_WH}::uuid`.execute(handle.db)).rows[0]!.on_hand);

    const GROSS = 4500000n, DISCOUNT = 1n, NET = GROSS - DISCOUNT;
    const externalId = `partial-${suffix}`;
    const payload = { branchId: BRANCH, warehouseId: STORE_WH, externalId, shippingAmount: "0",
      paymentMethod: "gateway", paidAmount: NET.toString(), paymentRef: `partial-ref-${suffix}`,
      lines: [{ sku, qty: "3", unitPrice: "1500000", discountAmount: DISCOUNT.toString() }] };

    // Drop the TCP connection after the real Core handler commits, before the
    // caller receives any headers. Two workers then retry the same frozen order.
    let committedStatus = 0;
    let committedTiming = "";
    const relay = createServer(async (req, res) => {
      try {
        const bytes: Buffer[] = [];
        for await (const chunk of req) bytes.push(Buffer.from(chunk));
        const upstream = await order(JSON.parse(Buffer.concat(bytes).toString()), "/web/discounted-orders");
        committedStatus = upstream.statusCode;
        committedTiming = String(upstream.headers["server-timing"]);
      } finally {
        res.destroy();
      }
    });
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve));
    try {
      const address = relay.address();
      assert.ok(address && typeof address !== "string");
      await assert.rejects(fetch(`http://127.0.0.1:${address.port}`, {
        method: "POST", body: JSON.stringify(payload),
      }), /fetch failed/);
      assert.equal(committedStatus, 201);
      t.diagnostic(`Discounted sale, local API milliseconds: ${committedTiming}`);
      assert.deepEqual(committedTiming.split(", ").map(metric => metric.split(";")[0]),
        ["lmc", "access", "inbox", "stocklock", "draft", "lines", "settle", "finalize", "commit", "ack"]);
      assert.ok(committedTiming.split(", ").every(metric => /^\w+;dur=\d+(?:\.\d+)?$/.test(metric)));
      assert.equal(await onHand(), 2);
    } finally {
      await new Promise<void>(resolve => relay.close(() => resolve()));
    }
    const both = await Promise.all([order(payload, "/web/discounted-orders"), order(payload, "/web/discounted-orders")]);
    assert.deepEqual(both.map((r) => r.statusCode), [200, 200], both.map((r) => r.body).join(" | "));
    const invoiceId = both[0]!.json<OrderResponse>().invoiceId;
    assert.equal(both[1]!.json<OrderResponse>().invoiceId, invoiceId);
    for (const r of both) {
      assert.equal(r.json<OrderResponse>().payableAmount, NET.toString());
      assert.match(String(r.headers["server-timing"]), /replay;dur=/);
    }
    const counts = await sql<{ invoices: number; payments: number; movements: number }>`SELECT
      (SELECT count(DISTINCT invoice_id)::int FROM sales.invoice_line WHERE variation_id=${variationId}::uuid) AS invoices,
      (SELECT count(*)::int FROM treasury.payment WHERE invoice_id=${invoiceId}::uuid) AS payments,
      (SELECT count(*)::int FROM inventory.stock_movement WHERE ref_type='invoice' AND variation_id=${variationId}::uuid) AS movements`.execute(handle.db);
    assert.deepEqual(counts.rows[0], { invoices: 1, payments: 1, movements: 1 });
    // پاسخ گم‌شده: افزونه همان snapshot را دوباره می‌فرستد.
    const retried = await order(payload, "/web/discounted-orders");
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(retried.json<OrderResponse>().invoiceId, invoiceId);

    const inv = await sql<{ gross: string; discount: string; net: string; payable: string; paid: string; payments: string; moved: string }>`
      SELECT gross_amount::text AS gross, discount_amount::text AS discount, net_amount::text AS net,
        payable_amount::text AS payable, paid_amount::text AS paid,
        (SELECT coalesce(sum(amount),0)::text FROM treasury.payment WHERE invoice_id=i.id AND direction='in') AS payments,
        (SELECT coalesce(sum(qty),0)::text FROM inventory.stock_movement WHERE ref_type='invoice' AND ref_id=i.id) AS moved
      FROM sales.invoice i WHERE id=${invoiceId}::uuid`.execute(handle.db);
    const row = inv.rows[0]!;
    assert.equal(BigInt(row.gross), GROSS); assert.equal(BigInt(row.discount), DISCOUNT);
    assert.equal(BigInt(row.net), NET); assert.equal(BigInt(row.payable), NET);
    assert.equal(BigInt(row.payments), NET, "پول دریافتی دقیقاً همان خالص است، نه گردشده");
    assert.equal(Number(row.moved), -3, "سه فروش هم‌زمان و تکرار، موجودی را فقط یک بار کم می‌کنند");
    assert.equal(await onHand(), 2);

    // بازبین انسانی مستقل — مرجوعی سایت بدون تصمیم انسان ثبت نمی‌شود.
    const reviewerName = `partial-reviewer-${suffix}`;
    const reviewer = await handle.db.insertInto("identity.app_user").values({ username: reviewerName, full_name: "بازبین تخفیف جزئی",
      password_hash: await hashSecret(PASSWORD), pin_hash: null, mobile: null, totp_secret: null, is_active: true }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({ user_id: reviewer.id, role_code: "accountant", branch_id: BRANCH }).execute();
    const logged = await loginWithMfa(app, { method: "POST", url: "/auth/login", payload: { username: reviewerName, password: PASSWORD } });
    assert.equal(logged.statusCode, 200, logged.body);
    const cookies = Object.fromEntries(logged.cookies.map(c => [c.name, c.value]));
    const decide = (id: string) => app.inject({ method: "POST", url: `/web-refund-requests/${id}/decision`, cookies,
      headers: { "x-csrf-token": cookies.labelmod_csrf! }, payload: { decision: "approved", reason: "مرجوعی تک‌عددی سفارش با کوپن" } });
    const request = (refundId: string, amount: bigint) => app.inject({ method: "POST", url: "/web/refunds", ...auth(),
      payload: { orderId: externalId, refundId, amount: amount.toString(), shippingAmount: "0", lines: [{ lineNo: 1, qty: "1", restock: true }] } });
    const returns = () => handle.db.selectFrom("sales.sale_return").select(["id", "refund_amount"]).where("invoice_id", "=", invoiceId).execute();

    // سهم تجمعی واحد kام: round(N·k/3) − round(N·(k−1)/3) با گرد نیمه‌به‌بالا — جمعش دقیقاً N است.
    const cum = (k: bigint) => (2n * NET * k + 3n) / 6n;
    const share = (k: bigint) => cum(k) - cum(k - 1n);
    assert.equal(share(1n) + share(2n) + share(3n), NET);

    // هر دو جهت را نگهبان دیتابیس (`post_return`) رد می‌کند، هرکدام با دلیل خودش: بیش از ارزش
    // کالا پس داده نمی‌شود، و فروش ناشناس کسری بازپرداخت را به اعتبار مشتری تبدیل نمی‌کند.
    // هر دو اتمیک: بی برگ، بی حرکت انبار، بی پرداخت.
    for (const [tag, amount, reason] of [
      ["over", share(1n) + 1n, /بیش از ارزش کالای مرجوعی/],
      ["under", share(1n) - 1n, /فروش ناشناس اعتبار مشتری نمی‌پذیرد/],
    ] as const) {
      const created = await request(`partial-${tag}-${suffix}`, amount);
      assert.equal(created.statusCode, 201, created.body);
      const refused = await decide(created.json().requestId as string);
      assert.equal(refused.statusCode, 409, `${tag}: ${refused.body}`);
      assert.equal(refused.json().error.code, "rule_violation");
      assert.match(refused.json().error.message as string, reason);
      assert.equal((await returns()).length, 0, `${tag}: هیچ برگی ثبت نشد`);
      assert.equal(await onHand(), 2, `${tag}: موجودی دست نخورد`);
    }

    for (const k of [1n, 2n, 3n]) {
      const created = await request(`partial-unit-${k}-${suffix}`, share(k));
      assert.equal(created.statusCode, 201, created.body);
      const approved = await decide(created.json().requestId as string);
      assert.equal(approved.statusCode, 200, `unit ${k}: ${approved.body}`);
      assert.equal(approved.json().status, "posted");
    }
    const posted = await returns();
    assert.equal(posted.length, 3);
    assert.equal(posted.reduce((sum, r) => sum + BigInt(r.refund_amount), 0n), NET,
      "سه مرجوعی تک‌عددی جمعاً دقیقاً خالص دریافتی را پس می‌دهند");
    // بازپرداخت درگاه در سند خودِ برگ مرجوعی است، نه ردیف خزانه (مثل F23)؛ هر سند متوازن است
    // و کشوی نقد هرگز بستانکار نمی‌شود.
    const ledger = await sql<{ entries: string; unbalanced: string; cash: string }>`
      SELECT count(DISTINCT e.id)::text AS entries,
        (SELECT count(*)::text FROM (SELECT l2.entry_id FROM ledger.journal_line l2
           JOIN ledger.journal_entry e2 ON e2.id=l2.entry_id
           WHERE e2.ref_id IN (SELECT id FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid)
           GROUP BY l2.entry_id HAVING sum(l2.debit)<>sum(l2.credit)) u) AS unbalanced,
        coalesce(sum(l.credit) FILTER (WHERE l.account_code='1101'),0)::text AS cash
      FROM ledger.journal_entry e JOIN ledger.journal_line l ON l.entry_id=e.id
      WHERE e.ref_id IN (SELECT id FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid)`.execute(handle.db);
    assert.ok(Number(ledger.rows[0]!.entries) >= 3, "هر برگ مرجوعی سند دارد");
    assert.equal(ledger.rows[0]!.unbalanced, "0");
    assert.equal(BigInt(ledger.rows[0]!.cash), 0n, "مرجوعی درگاه کشوی نقد را بستانکار نمی‌کند");
    assert.equal(await onHand(), 5);
    const status = await handle.db.selectFrom("sales.invoice").select("status").where("id", "=", invoiceId).executeTakeFirstOrThrow();
    assert.equal(status.status, "returned");
    // واحد چهارمی برای برگشت نیست.
    const extra = await request(`partial-extra-${suffix}`, 1n);
    assert.equal(extra.statusCode, 201, extra.body);
    assert.ok((await decide(extra.json().requestId as string)).statusCode >= 400);
    assert.equal((await returns()).length, 3);
  });

  test("F100: explicit full discount preserves stock, posting, replay and zero-money human-reviewed return", async () => {
    // موجودی مستقل از ترتیب آزمون‌های قبلی؛ همان سناریوی ۵ عدد به ۴ عدد.
    const sku = `FREE-${suffix}`, sku2 = `FREE-MIXED-${suffix}`;
    const product = await sql<{ id: string }>`INSERT INTO catalog.product(code,name_internal)
      VALUES(${`PFREE-${suffix}`},'کالای تخفیف کامل آزمون') RETURNING id`.execute(handle.db);
    for (const code of [sku, sku2]) {
      const variation = await sql<{ id: string }>`INSERT INTO catalog.variation(product_id,color,size,sku)
        VALUES(${product.rows[0]!.id}::uuid,${code},'M',${code}) RETURNING id`.execute(handle.db);
      const id = variation.rows[0]!.id;
      await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES(${id}::uuid,'default',2000000)`.execute(handle.db);
      await sql`SELECT inventory.apply_movement(${id}::uuid,${STORE_WH}::uuid,5,'purchase_receipt','test_receipt',
        '00000000-0000-7000-8000-00000000fa12'::uuid,${SYSTEM_USER}::uuid,800000)`.execute(handle.db);
    }
    const capability = await app.inject({ method: "GET", url: `/web/connection?branchId=${BRANCH}&warehouseId=${STORE_WH}`, ...auth() });
    assert.equal(capability.json().features.explicitLineDiscount, true);
    assert.equal((await app.inject({ method: "POST", url: "/web/discounted-orders", payload: {} })).statusCode, 401);
    const base = { branchId: BRANCH, warehouseId: STORE_WH, shippingAmount: "0", paymentMethod: "gateway", paidAmount: "0" };
    const freeLine = { sku, qty: "1", unitPrice: "2000000", discountAmount: "2000000" };
    const externalId = `free-${suffix}`;
    const free = { ...base, externalId, lines: [freeLine] };
    const created = await order(free, "/web/discounted-orders");
    assert.equal(created.statusCode, 201, created.body);
    const invoiceId = created.json<OrderResponse>().invoiceId;
    const replay = await order(free);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json<OrderResponse>().invoiceId, invoiceId);
    const state = await sql<{ gross: string; discount: string; net: string; paid: string; cogs: string; payments: string; stock: string; batch: string }>`
      SELECT gross_amount::text AS gross,discount_amount::text AS discount,net_amount::text AS net,
        paid_amount::text AS paid,cogs_amount::text AS cogs,posting_batch_id AS batch,
        (SELECT count(*)::text FROM treasury.payment WHERE invoice_id=i.id) AS payments,
        (SELECT sum(qty)::text FROM inventory.stock_movement WHERE ref_type='invoice' AND ref_id=i.id) AS stock
      FROM sales.invoice i WHERE id=${invoiceId}::uuid`.execute(handle.db);
    const row = state.rows[0]!;
    assert.equal(BigInt(row.gross), 2000000n); assert.equal(BigInt(row.discount), 2000000n);
    assert.equal(BigInt(row.net), 0n); assert.equal(BigInt(row.paid), 0n);
    assert.equal(BigInt(row.cogs), 800000n); assert.equal(row.payments, "0"); assert.equal(Number(row.stock), -1);
    const balance = await sql<{ on_hand: string }>`SELECT b.on_hand::text FROM inventory.stock_balance b
      JOIN catalog.variation v ON v.id=b.variation_id WHERE v.sku=${sku} AND b.warehouse_id=${STORE_WH}::uuid`.execute(handle.db);
    assert.equal(Number(balance.rows[0]!.on_hand), 4, "فروش و تکرار آن موجودی ۵ را فقط یک بار به ۴ می‌رساند");
    const changedDiscount = await order({ ...free, lines: [{ ...freeLine, discountAmount: "1999999" }] });
    assert.equal(changedDiscount.statusCode, 409, changedDiscount.body);
    const invoicesBefore = await handle.db.selectFrom("sales.invoice").select(({ fn }) => fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    for (const [tag, line] of [
      ["zero", { ...freeLine, unitPrice: "0", discountAmount: "0" }],
      ["negative", { ...freeLine, unitPrice: "-1" }],
      ["excess", { ...freeLine, discountAmount: "2000001" }],
    ] as const) {
      const rejected = await order({ ...free, externalId: `${tag}-${suffix}`, lines: [line] });
      assert.ok([400, 422].includes(rejected.statusCode), rejected.body);
      const inbox = await handle.db.selectFrom("platform.inbox_message").select("event_id")
        .where("source", "=", "api.web.order").where("event_id", "=", `woo-order:${tag}-${suffix}`).execute();
      assert.equal(inbox.length, 0, "رد درخواست هیچ عملیات نیمه‌کاره نمی‌گذارد");
    }
    assert.deepEqual(await handle.db.selectFrom("sales.invoice").select(({ fn }) => fn.countAll<string>().as("n")).executeTakeFirstOrThrow(), invoicesBefore);
    const discountRules = await sql<{ operation: string; allowed: boolean }>`SELECT operation,allowed FROM identity.permission_rule
      WHERE role_code='web' AND operation IN ('sale.discount','sale.discount_high')`.execute(handle.db);
    await sql`UPDATE identity.permission_rule SET allowed=false WHERE role_code='web'
      AND operation IN ('sale.discount','sale.discount_high')`.execute(handle.db);
    try {
      const denied = await order({ ...free, externalId: `no-discount-permission-${suffix}` }, "/web/discounted-orders");
      assert.equal(denied.statusCode, 403, denied.body);
    } finally {
      for (const rule of discountRules.rows) await sql`UPDATE identity.permission_rule SET allowed=${rule.allowed}
        WHERE role_code='web' AND operation=${rule.operation}`.execute(handle.db);
    }
    const mixed = await order({ ...base, externalId: `mixed-free-${suffix}`, paidAmount: "2000000", paymentRef: `mixed-${suffix}`,
      lines: [freeLine, { sku: sku2, qty: "1", unitPrice: "2000000" }] });
    assert.equal(mixed.statusCode, 201, mixed.body);
    assert.equal(mixed.json<OrderResponse>().payableAmount, "2000000");
    const legacy = { ...base, externalId: `legacy-discount-${suffix}`, paidAmount: "2000000", paymentRef: `legacy-${suffix}`,
      lines: [{ sku: sku2, qty: "1", unitPrice: "2000000" }] };
    assert.equal((await order(legacy)).statusCode, 201);
    assert.equal((await order(legacy)).statusCode, 200, "نبود فیلد تخفیف اثرانگشت قدیمی را نگه می‌دارد");
    assert.equal((await order({ ...legacy, lines: [{ ...legacy.lines[0], discountAmount: "0" }] })).statusCode, 409,
      "تخفیف ارسال‌شده عضو اثرانگشت است، حتی صفر");

    // دوره پس از آخرین سفارش بسته می‌شود؛ نگهبان دورهٔ بسته دور زده نمی‌شود.
    const posted = await sql<{ sale_entry: string; cogs_entry: string }>`SELECT * FROM sales.post_batch(${row.batch}::uuid,${SYSTEM_USER}::uuid)`.execute(handle.db);
    assert.ok(posted.rows[0]!.sale_entry); assert.ok(posted.rows[0]!.cogs_entry);
    for (const id of [posted.rows[0]!.sale_entry, posted.rows[0]!.cogs_entry]) {
      const balanced = await sql<{ diff: string }>`SELECT (sum(debit)-sum(credit))::text AS diff FROM ledger.journal_line WHERE entry_id=${id}::uuid`.execute(handle.db);
      assert.equal(BigInt(balanced.rows[0]!.diff), 0n);
    }

    const refund = { orderId: externalId, refundId: `free-return-${suffix}`, amount: "0", shippingAmount: "0",
      lines: [{ lineNo: 1, qty: "1", restock: true }] };
    const requested = await app.inject({ method: "POST", url: "/web/refunds", ...auth(), payload: refund });
    assert.equal(requested.statusCode, 201, requested.body);
    const requestId = requested.json().requestId as string;
    assert.equal(requested.json().status, "pending");
    const autoDecision = await app.inject({ method: "POST", url: `/web-refund-requests/${requestId}/decision`, ...auth(),
      payload: { decision: "approved", reason: "درخواست سایت" } });
    assert.equal(autoDecision.statusCode, 403);
    assert.equal((await handle.db.selectFrom("sales.sale_return").select("id").where("invoice_id", "=", invoiceId).execute()).length, 0);
    const reviewerName = `free-reviewer-${suffix}`;
    const reviewer = await handle.db.insertInto("identity.app_user").values({ username: reviewerName, full_name: "بازبین مرجوعی رایگان",
      password_hash: await hashSecret(PASSWORD), pin_hash: null, mobile: null, totp_secret: null, is_active: true }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({ user_id: reviewer.id, role_code: "accountant", branch_id: BRANCH }).execute();
    const logged = await loginWithMfa(app, { method: "POST", url: "/auth/login", payload: { username: reviewerName, password: PASSWORD } });
    assert.equal(logged.statusCode, 200, logged.body);
    const cookies = Object.fromEntries(logged.cookies.map(c => [c.name, c.value]));
    const decide = (id: string) => app.inject({ method: "POST", url: `/web-refund-requests/${id}/decision`, cookies,
      headers: { "x-csrf-token": cookies.labelmod_csrf! }, payload: { decision: "approved", reason: "بازگشت کالای رایگان تأیید شد؛ بدون پرداخت وجه" } });
    const falseCash = await app.inject({ method: "POST", url: "/web/refunds", ...auth(), payload: { ...refund, refundId: `false-cash-${suffix}`, amount: "1" } });
    assert.equal(falseCash.statusCode, 201, falseCash.body);
    const refused = await decide(falseCash.json().requestId);
    assert.ok(refused.statusCode >= 400, refused.body);
    assert.equal((await handle.db.selectFrom("sales.sale_return").select("id").where("invoice_id", "=", invoiceId).execute()).length, 0);
    const approved = await decide(requestId);
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal((await decide(requestId)).statusCode, 200, "تکرار تصمیم فقط بازپخش است");
    const returned = await sql<{ count: string; cash: string; stock: string; amount: string }>`SELECT count(*)::text AS count,
      coalesce(sum(refund_amount),0)::text AS amount,
      (SELECT count(*)::text FROM treasury.payment WHERE invoice_id=${invoiceId}::uuid) AS cash,
      (SELECT coalesce(sum(qty),0)::text FROM inventory.stock_movement WHERE ref_type='sale_return'
        AND ref_id IN (SELECT id FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid)) AS stock
      FROM sales.sale_return WHERE invoice_id=${invoiceId}::uuid`.execute(handle.db);
    assert.equal(returned.rows[0]!.count, "1"); assert.equal(returned.rows[0]!.cash, "0");
    assert.equal(BigInt(returned.rows[0]!.amount), 0n); assert.equal(Number(returned.rows[0]!.stock), 1);
    assert.equal((await app.inject({ method: "POST", url: "/web/refunds", ...auth(), payload: refund })).statusCode, 200);
    // برگشت بی‌اثر مالی و بدون ورود کالا هنوز نیازمند تصمیم طراحی جداگانه است؛ سند صفر جعل نمی‌شود.
    const noRestock = await app.inject({ method: "POST", url: "/web/refunds", ...auth(), payload: {
      ...refund, orderId: `mixed-free-${suffix}`, refundId: `no-restock-free-${suffix}`, lines: [{ lineNo: 1, qty: "1", restock: false }],
    } });
    assert.equal(noRestock.statusCode, 201, noRestock.body);
    const noEffect = await decide(noRestock.json().requestId);
    assert.ok(noEffect.statusCode >= 400, noEffect.body);
    assert.equal((await handle.db.selectFrom("sales.sale_return").select("id").where("invoice_id", "=", mixed.json<OrderResponse>().invoiceId).execute()).length, 0);
  });



});
