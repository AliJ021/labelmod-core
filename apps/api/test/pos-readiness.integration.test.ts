import { loginWithMfa } from "./helpers/login-with-mfa.ts";
/**
 * تست یکپارچه «آمادگی API صندوق» — روی پستگرس واقعی.
 *
 * ادعای مرکزی این پرونده: **صندوق هیچ شناسه‌ای را حدس نمی‌زند.**
 * شعبه، انبار و روش پرداخت از سرور می‌آیند، تعداد اتمیک عوض می‌شود،
 * و هیچ Retry شبکه‌ای پول یا فاکتور دوم نمی‌سازد.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import { createDb, type DbHandle } from "../src/db/client.ts";
import { createDisposableDb, type DisposableDb } from "./helpers/disposable-db.ts";
import { AuthService } from "../src/auth/service.ts";
import { hashSecret } from "../src/auth/password.ts";
import { buildApp } from "../src/http/app.ts";
import { loadConfig } from "../src/lib/config.ts";
import { normalizeSearchTerm, searchActiveProducts } from "../src/catalog/search.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = DATABASE_URL ? false : "DATABASE_URL تنظیم نشده — تست یکپارچه رد شد";

// شناسه‌ها از **کد کسب‌وکاری** پیدا می‌شوند، نه UUID رونویسی‌شده از
// Seed. اگر روزی `040_reference.sql` شناسه‌ها را عوض کند، تست باید
// همچنان کار کند — وگرنه همان «حدس‌زدن شناسه» را می‌کند که ادعای
// مرکزی این پرونده می‌گوید صندوق نباید بکند.
let BRANCH = "";
let STORE_WH = "";

describe("آمادگی API صندوق", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let app: FastifyInstance;
  let auth: AuthService;

  const suffix = `r${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const PASSWORD = "رمز-آمادگی-صندوق-و-به‌قدر-کافی-بلند";
  const cashier = `pos_cashier_${suffix}`;
  const outsider = `pos_outsider_${suffix}`;
  const supervisor = `pos_sup_${suffix}`;
  const warehouse = `pos_warehouse_${suffix}`;
  const marketing = `pos_marketing_${suffix}`;
  const returnReader = `pos_return_reader_${suffix}`;
  const returnRole = `return_reader_${suffix}`;
  let cashierId = "";
  let outsiderId = "";
  let otherBranchId = "";
  let otherWarehouseId = "";
  let variationId = "";
  const BARCODE = `BC-${suffix}`;

  const sessions = new Map<
    string,
    { cookies: Record<string, string>; headers: Record<string, string> }
  >();
  const clientAddresses = new Map<string, string>();

  async function loginAs(username: string) {
    const cached = sessions.get(username);
    if (cached) return cached;
    // Each synthetic actor is a separate client; login/MFA limits remain enabled.
    // Keep its address stable if login is retried, instead of bypassing per-client limits.
    if (!clientAddresses.has(username)) {
      const index = clientAddresses.size;
      clientAddresses.set(username, `127.10.${Math.floor(index / 254)}.${index % 254 + 1}`);
    }
    const r = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: clientAddresses.get(username)!,
      payload: { username, password: PASSWORD, deviceFingerprint: `fp-${suffix}-${username}` },
    });
    assert.equal(r.statusCode, 200, `ورود ${username} ناموفق: ${r.body}`);
    const out = {
      cookies: {
        labelmod_session: r.cookies.find((c) => c.name === "labelmod_session")?.value ?? "",
        labelmod_csrf: r.cookies.find((c) => c.name === "labelmod_csrf")?.value ?? "",
      },
      headers: {
        "x-csrf-token": r.cookies.find((c) => c.name === "labelmod_csrf")?.value ?? "",
      },
    };
    sessions.set(username, out);
    return out;
  }

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);
    auth = new AuthService(handle.db);

    const seeded = await sql<{ branch_id: string; warehouse_id: string }>`
      SELECT b.id AS branch_id, w.id AS warehouse_id
        FROM platform.branch b
        JOIN inventory.warehouse w ON w.branch_id = b.id AND w.code = 'STORE'
       WHERE b.code = 'MAIN'`.execute(handle.db);
    const seedRow = seeded.rows[0];
    if (!seedRow) throw new Error("شعبه MAIN یا انبار STORE در Seed پیدا نشد");
    BRANCH = seedRow.branch_id;
    STORE_WH = seedRow.warehouse_id;

    // شعبه دوم — تنها راه سنجیدن اینکه فهرست واقعاً فیلتر می‌شود.
    const b = await sql<{ id: string }>`
      INSERT INTO platform.branch (code, name) VALUES (${`B2-${suffix}`}, 'شعبه دوم تست')
      RETURNING id`.execute(handle.db);
    otherBranchId = b.rows[0]!.id;
    const w = await sql<{ id: string }>`
      INSERT INTO inventory.warehouse (branch_id, code, name, kind)
      VALUES (${otherBranchId}, ${`W2-${suffix}`}, 'انبار شعبه دوم', 'store')
      RETURNING id`.execute(handle.db);
    otherWarehouseId = w.rows[0]!.id;

    // انبار غیرفعال در شعبه اول — نباید در پاسخ بیاید.
    await sql`INSERT INTO inventory.warehouse (branch_id, code, name, kind, is_active)
              VALUES (${BRANCH}, ${`WX-${suffix}`}, 'انبار بسته', 'stock', false)`
      .execute(handle.db);

    const hash = await hashSecret(PASSWORD);
    await sql`INSERT INTO identity.role(code,name) VALUES (${returnRole},'فقط مرجوعی تست')`.execute(handle.db);
    await sql`INSERT INTO identity.permission_rule(role_code,operation,allowed)
      VALUES (${returnRole},'return.same_day',true)`.execute(handle.db);
    for (const [username, name, branch, role] of [
      [cashier, "صندوق‌دار آمادگی", BRANCH, "cashier"],
      [outsider, "صندوق‌دار شعبه دوم", otherBranchId, "cashier"],
      [supervisor, "سرپرست آمادگی", BRANCH, "supervisor"],
      [warehouse, "انباردار آمادگی", BRANCH, "warehouse"],
      [marketing, "بازاریاب آمادگی", BRANCH, "marketing"],
      [returnReader, "کاربر فقط مرجوعی", BRANCH, returnRole],
    ] as const) {
      const u = await handle.db
        .insertInto("identity.app_user")
        .values({
          username,
          full_name: name,
          password_hash: hash,
          is_active: true,
          mobile: null,
          pin_hash: null,
          totp_secret: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await handle.db
        .insertInto("identity.user_role")
        .values({ user_id: u.id, role_code: role, branch_id: branch })
        .execute();
      if (username === cashier) cashierId = u.id;
      else if (username === outsider) outsiderId = u.id;
    }

    // کالا، قیمت و موجودی شعبه اول
    const prod = await sql<{ id: string }>`
      INSERT INTO catalog.product (code, name_internal)
      VALUES (${`P-${suffix}`}, 'تی‌شرت آمادگی') RETURNING id`.execute(handle.db);
    const v = await sql<{ id: string }>`
      INSERT INTO catalog.variation (product_id, color, size, sku, barcode)
      VALUES (${prod.rows[0]!.id}, 'مشکی', 'M', ${`SKU-${suffix}`}, ${BARCODE})
      RETURNING id`.execute(handle.db);
    variationId = v.rows[0]!.id;
    await sql`INSERT INTO catalog.price (variation_id, price_list, amount)
              VALUES (${variationId}, 'default', 1000001)`.execute(handle.db);
    await sql`SELECT platform.set_actor(${cashierId}::uuid)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(
                ${variationId}::uuid, ${STORE_WH}::uuid, 100, 'purchase_receipt',
                'test_receipt', '00000000-0000-7000-8000-00000000fa11'::uuid, ${cashierId}::uuid, 400000)`.execute(handle.db);

    app = await buildApp({
      db: handle.db,
      auth,
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal" }),
    });
    await app.ready();

    // یک شیفت باز برای همه تست‌های سبد
    const s = await loginAs(cashier);
    await app.inject({
      method: "POST",
      url: "/shifts",
      ...s,
      payload: { branchId: BRANCH, openingCash: "0" },
    });
  });

  /** سبد تازه با یک قلم — نقطه شروع بیشتر ادعاهای زیر. */
  async function newCart(qty = "1") {
    const s = await loginAs(cashier);
    const inv = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
    });
    assert.equal(inv.statusCode, 201, inv.body);
    const invoiceId = inv.json().id as string;
    const line = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/lines`,
      ...s,
      payload: { barcode: BARCODE, qty },
    });
    assert.equal(line.statusCode, 201, line.body);
    return { s, invoiceId, body: line.json() as { lines: Array<{ id: string }> } };
  }

  after(async () => {
    await app?.close();
    await handle?.close();
    disposable?.drop();
  });

  test("manual SnappPay needs validated configuration and references, and refunds retain the original payment account", async () => {
    const adminName = `ux_admin_${suffix}`;
    const admin = await handle.db.insertInto("identity.app_user").values({username:adminName,full_name:"مدیر آزمون رابط",password_hash:await hashSecret(PASSWORD),is_active:true,mobile:null,pin_hash:null,totp_secret:null}).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({user_id:admin.id,role_code:"admin",branch_id:null}).execute();
    const a=await loginAs(adminName);
    const s=await loginAs(cashier);
    const product=await sql<{id:string}>`INSERT INTO catalog.product(code,name_internal) VALUES (${"SNAPP-"+suffix},'کالای آزمون اسنپ‌پی') RETURNING id`.execute(handle.db);
    const variant=await sql<{id:string}>`INSERT INTO catalog.variation(product_id,sku) VALUES (${product.rows[0]!.id}::uuid,${"SNAPP-"+suffix}) RETURNING id`.execute(handle.db);
    const variantId=variant.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${variantId}::uuid,'default',1000001)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(${variantId}::uuid,${STORE_WH}::uuid,2,'purchase_receipt','test_receipt',${variantId}::uuid,${cashierId}::uuid,400000)`.execute(handle.db);
    const created=await app.inject({method:"POST",url:"/invoices",...s,payload:{branchId:BRANCH,warehouseId:STORE_WH,channel:"pos"}});
    assert.equal(created.statusCode,201,created.body);const invoiceId=created.json().id as string;
    const added=await app.inject({method:"POST",url:`/invoices/${invoiceId}/scan`,...s,payload:{variationId:variantId,qty:"2"}});
    assert.equal(added.statusCode,200,added.body);const body=added.json().invoice as {lines:Array<{id:string}>};
    const config=await app.inject({method:"GET",url:"/snappay/config",...a});
    assert.equal(config.statusCode,200,config.body); assert.equal(config.json().enabled,false);
    assert.equal((await app.inject({method:"PUT",url:"/snappay/config",...s,payload:{accountId:""}})).statusCode,403);
    const accounts=await sql<{id:string}>`SELECT id FROM treasury.account WHERE kind='gateway' AND is_active ORDER BY id`.execute(handle.db);
    const accountId=accounts.rows[0]!.id;
    const invalid=await app.inject({method:"PUT",url:"/snappay/config",...a,payload:{accountId:BRANCH}});
    assert.equal(invalid.statusCode,422,invalid.body);
    const cfg=await app.inject({method:"PUT",url:"/snappay/config",...a,payload:{accountId}});assert.equal(cfg.statusCode,200,cfg.body);
    try {
      const noRef=await app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:{methodCode:"snappay",amount:"1000001"}});
      assert.equal(noRef.statusCode,422,noRef.body);
      const pay=await app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:{methodCode:"snappay",amount:"1000001",refNo:"SNAPP-CONFIRMED-1"}});
      assert.equal(pay.statusCode,201,pay.body);const paymentId=pay.json().paymentId as string;
      const cash=await app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:{methodCode:"cash",amount:"1000001"}});assert.equal(cash.statusCode,201,cash.body);
      const final=await app.inject({method:"POST",url:`/invoices/${invoiceId}/finalize`,...s,payload:{}});assert.equal(final.statusCode,200,final.body);
      const sources=await app.inject({method:"GET",url:`/invoices/${invoiceId}/refund-sources`,...a});
      assert.equal(sources.statusCode,200,sources.body);assert.deepEqual(sources.json().payments,[{id:paymentId,methodCode:"snappay",reference:"SNAPP-CONFIRMED-1",remaining:"1000001"}]);
      // Disabling new receipts must not erase the ability to reverse historical confirmed receipts.
      assert.equal((await app.inject({method:"PUT",url:"/snappay/config",...a,payload:{accountId:""}})).statusCode,200);
      const refund={invoiceId,reasonCode:"quality",reasonNote:"بازپرداخت این قلم به درخواست مشتری از درگاه اصلی انجام شد",refundAmount:"1000001",refundMethod:"snappay",lines:[{invoiceLineId:body.lines[0]!.id,qty:"1"}]};
      const missing=await app.inject({method:"POST",url:"/returns",...a,payload:refund});assert.equal(missing.statusCode,422,missing.body);
      const draft=await app.inject({method:"POST",url:"/returns",...a,payload:{...refund,refundReference:"SNAPP-REFUND-1",refundPaymentId:paymentId}});assert.equal(draft.statusCode,201,draft.body);
      const returned=await app.inject({method:"POST",url:`/returns/${draft.json().id}/post`,...a,payload:{}});assert.equal(returned.statusCode,200,returned.body);
      const recorded=await sql<{account_id:string;ref_no:string;amount:string}>`SELECT account_id,ref_no,amount::text FROM treasury.payment WHERE return_id=${draft.json().id}::uuid`.execute(handle.db);
      assert.deepEqual(recorded.rows,[{account_id:accountId,ref_no:"SNAPP-REFUND-1",amount:"1000001"}]);
      const over=await app.inject({method:"POST",url:"/returns",...a,payload:{...refund,refundReference:"SNAPP-REFUND-2",refundPaymentId:paymentId}});assert.equal(over.statusCode,201,over.body);
      const rejected=await app.inject({method:"POST",url:`/returns/${over.json().id}/post`,...a,payload:{}});assert.notEqual(rejected.statusCode,200,rejected.body);
      assert.match(rejected.body,/اسنپ/);
      const date=await sql<{today:string}>`SELECT platform.business_date(now())::text today`.execute(handle.db);
      const today=date.rows[0]!.today;
      const report=await app.inject({method:"GET",url:`/reports/staff-sales?from=${today}&to=${today}&branchId=${BRANCH}`,...a});
      assert.equal(report.statusCode,200,report.body);
      const row=report.json().rows.find((r:{userId:string})=>r.userId===cashierId);
      assert.equal(row.invoiceCount,"1");assert.equal(row.grossAmount,"2000002");assert.equal(row.returnedAmount,"1000001");assert.equal(row.netSalesAmount,"1000001");
      const snapp=await app.inject({method:"GET",url:`/reports/snappay?from=${today}&to=${today}&branchId=${BRANCH}`,...a});
      assert.equal(snapp.statusCode,200,snapp.body);assert.equal(snapp.json().received,"1000001");assert.equal(snapp.json().refunded,"1000001");assert.equal(snapp.json().net,"0");assert.equal(snapp.json().total,2);
      const receipt=await sql<{n:string}>`SELECT count(*)::text n FROM treasury.payment WHERE invoice_id=${invoiceId}::uuid AND method_code='snappay' AND status IN ('settled','reconciled')`.execute(handle.db);
      assert.equal(receipt.rows[0]!.n,"0","manual recording must not invent settlement");
      const orphan=await sql<{n:string}>`SELECT count(*)::text n FROM (SELECT entry_id FROM ledger.journal_line GROUP BY entry_id HAVING sum(debit)<>sum(credit)) unbalanced`.execute(handle.db);
      assert.equal(orphan.rows[0]!.n,"0");
    } finally { await app.inject({method:"PUT",url:"/snappay/config",...a,payload:{accountId:""}}); }
  });

  test("manual DigiPay needs validated configuration and references, and refunds retain the original payment account", async () => {
    const adminName = `digi_admin_${suffix}`;
    const admin = await handle.db.insertInto("identity.app_user").values({username:adminName,full_name:"مدیر آزمون رابط",password_hash:await hashSecret(PASSWORD),is_active:true,mobile:null,pin_hash:null,totp_secret:null}).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({user_id:admin.id,role_code:"admin",branch_id:null}).execute();
    const a=await loginAs(adminName);
    const s=await loginAs(cashier);
    const product=await sql<{id:string}>`INSERT INTO catalog.product(code,name_internal) VALUES (${"DIGI-"+suffix},'کالای آزمون دیجی‌پی') RETURNING id`.execute(handle.db);
    const variant=await sql<{id:string}>`INSERT INTO catalog.variation(product_id,sku) VALUES (${product.rows[0]!.id}::uuid,${"DIGI-"+suffix}) RETURNING id`.execute(handle.db);
    const variantId=variant.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${variantId}::uuid,'default',1000001)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(${variantId}::uuid,${STORE_WH}::uuid,2,'purchase_receipt','test_receipt',${variantId}::uuid,${cashierId}::uuid,400000)`.execute(handle.db);
    const created=await app.inject({method:"POST",url:"/invoices",...s,payload:{branchId:BRANCH,warehouseId:STORE_WH,channel:"pos"}});
    assert.equal(created.statusCode,201,created.body);const invoiceId=created.json().id as string;
    const added=await app.inject({method:"POST",url:`/invoices/${invoiceId}/scan`,...s,payload:{variationId:variantId,qty:"2"}});
    assert.equal(added.statusCode,200,added.body);const body=added.json().invoice as {lines:Array<{id:string}>};
    const config=await app.inject({method:"GET",url:"/digipay/config",...a});
    assert.equal(config.statusCode,200,config.body); assert.equal(config.json().enabled,false);
    assert.equal((await app.inject({method:"PUT",url:"/digipay/config",...s,payload:{accountId:""}})).statusCode,403);
    const accounts=await sql<{id:string}>`SELECT id FROM treasury.account WHERE kind='gateway' AND is_active ORDER BY id`.execute(handle.db);
    const accountId=accounts.rows[0]!.id;
    const invalid=await app.inject({method:"PUT",url:"/digipay/config",...a,payload:{accountId:BRANCH}});
    assert.equal(invalid.statusCode,422,invalid.body);
    const cfg=await app.inject({method:"PUT",url:"/digipay/config",...a,payload:{accountId}});assert.equal(cfg.statusCode,200,cfg.body);
    try {
      const noRef=await app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:{methodCode:"digipay",amount:"1000001"}});
      assert.equal(noRef.statusCode,422,noRef.body);
      const pay=await app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:{methodCode:"digipay",amount:"1000001",refNo:"DIGI-CONFIRMED-1"}});
      assert.equal(pay.statusCode,201,pay.body);const paymentId=pay.json().paymentId as string;
      const recordedIn = await sql<{account_id:string; kind:string}>`SELECT p.account_id,m.kind FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code WHERE p.id=${paymentId}::uuid`.execute(handle.db);
      assert.deepEqual(recordedIn.rows,[{account_id:accountId,kind:"gateway"}]);
      const cash=await app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:{methodCode:"cash",amount:"1000001"}});assert.equal(cash.statusCode,201,cash.body);
      const final=await app.inject({method:"POST",url:`/invoices/${invoiceId}/finalize`,...s,payload:{}});assert.equal(final.statusCode,200,final.body);
      const sources=await app.inject({method:"GET",url:`/invoices/${invoiceId}/refund-sources`,...a});
      assert.equal(sources.statusCode,200,sources.body);assert.deepEqual(sources.json().payments,[{id:paymentId,methodCode:"digipay",reference:"DIGI-CONFIRMED-1",remaining:"1000001"}]);
      // Disabling new receipts must not erase the ability to reverse historical confirmed receipts.
      assert.equal((await app.inject({method:"PUT",url:"/digipay/config",...a,payload:{accountId:""}})).statusCode,200);
      const refund={invoiceId,reasonCode:"quality",reasonNote:"بازپرداخت این قلم به درخواست مشتری از درگاه اصلی انجام شد",refundAmount:"1000001",refundMethod:"digipay",lines:[{invoiceLineId:body.lines[0]!.id,qty:"1"}]};
      const missing=await app.inject({method:"POST",url:"/returns",...a,payload:refund});assert.equal(missing.statusCode,422,missing.body);
      const draft=await app.inject({method:"POST",url:"/returns",...a,payload:{...refund,refundReference:"DIGI-REFUND-1",refundPaymentId:paymentId}});assert.equal(draft.statusCode,201,draft.body);
      const returned=await app.inject({method:"POST",url:`/returns/${draft.json().id}/post`,...a,payload:{}});assert.equal(returned.statusCode,200,returned.body);
      const recorded=await sql<{account_id:string;ref_no:string;amount:string}>`SELECT account_id,ref_no,amount::text FROM treasury.payment WHERE return_id=${draft.json().id}::uuid`.execute(handle.db);
      assert.deepEqual(recorded.rows,[{account_id:accountId,ref_no:"DIGI-REFUND-1",amount:"1000001"}]);
      const clearing = await sql<{code:string}>`SELECT account_code code FROM ledger.posting_rule WHERE event_type='sale_shift' AND leg='gateway_clearing' AND side='debit' AND is_active`.execute(handle.db);
      const reversal = await sql<{credit:string}>`SELECT coalesce(sum(l.credit),0)::text credit FROM ledger.journal_line l JOIN ledger.journal_entry e ON e.id=l.entry_id WHERE e.ref_id=${draft.json().id}::uuid AND e.ref_type='sale_return' AND l.account_code=${clearing.rows[0]!.code}`.execute(handle.db);
      assert.equal(reversal.rows[0]!.credit,"1000001","Digi refund reverses provider receivable");
      const cashReversal = await sql<{n:number}>`SELECT count(*)::int n FROM ledger.journal_line l JOIN ledger.journal_entry e ON e.id=l.entry_id
        WHERE e.ref_id=${draft.json().id}::uuid AND e.ref_type='sale_return' AND l.account_code IN
          (SELECT account_code FROM ledger.posting_rule WHERE event_type='sale_shift' AND leg='cash' AND is_active)`.execute(handle.db);
      assert.equal(cashReversal.rows[0]!.n,0,"Digi refund must not move cash");
      const over=await app.inject({method:"POST",url:"/returns",...a,payload:{...refund,refundReference:"DIGI-REFUND-2",refundPaymentId:paymentId}});assert.equal(over.statusCode,201,over.body);
      const rejected=await app.inject({method:"POST",url:`/returns/${over.json().id}/post`,...a,payload:{}});assert.notEqual(rejected.statusCode,200,rejected.body);
      assert.match(rejected.body,/دیجی/);
      const receipt=await sql<{n:string}>`SELECT count(*)::text n FROM treasury.payment WHERE invoice_id=${invoiceId}::uuid AND method_code='digipay' AND status IN ('settled','reconciled')`.execute(handle.db);
      assert.equal(receipt.rows[0]!.n,"0","manual recording must not invent settlement");
      const orphan=await sql<{n:string}>`SELECT count(*)::text n FROM (SELECT entry_id FROM ledger.journal_line GROUP BY entry_id HAVING sum(debit)<>sum(credit)) unbalanced`.execute(handle.db);
      assert.equal(orphan.rows[0]!.n,"0");
    } finally { await app.inject({method:"PUT",url:"/digipay/config",...a,payload:{accountId:""}}); }
  });

  test("stock is checked across draft lines before payment without reserving goods", async () => {
    const s = await loginAs(cashier);
    const p = await sql<{id:string}>`INSERT INTO catalog.product(code,name_internal) VALUES (${"ONE-"+suffix},'موجودی یک عدد') RETURNING id`.execute(handle.db);
    const v = await sql<{id:string}>`INSERT INTO catalog.variation(product_id,sku,barcode,color,size) VALUES (${p.rows[0]!.id}::uuid,${"ONE-"+suffix},${"ONE-"+suffix},'مشکی','36') RETURNING id`.execute(handle.db);
    const variation = v.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${variation}::uuid,'default',100000)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(${variation}::uuid,${STORE_WH}::uuid,1,'purchase_receipt','test_receipt',${variation}::uuid,${cashierId}::uuid,40000)`.execute(handle.db);
    const create = async () => {
      const r=await app.inject({method:"POST",url:"/invoices",...s,payload:{branchId:BRANCH,warehouseId:STORE_WH,channel:"pos"}});
      assert.equal(r.statusCode,201,r.body);return r.json().id as string;
    };
    const first=await create();
    const scan=await app.inject({method:"POST",url:`/invoices/${first}/scan`,...s,payload:{variationId:variation}});
    assert.equal(scan.statusCode,200,scan.body);
    assert.equal(scan.json().invoice.lines[0].color,"مشکی");
    assert.equal(scan.json().invoice.lines[0].size,"36");
    const line=scan.json().invoice.lines[0].id;
    for (const [method,url,payload] of [
      ["POST",`/invoices/${first}/scan`,{variationId:variation}],
      ["POST",`/invoices/${first}/lines`,{variationId:variation,qty:"1"}],
      ["PATCH",`/invoices/${first}/lines/${line}`,{qty:"2"}],
    ] as const) {
      const r=await app.inject({method,url,...s,payload});assert.equal(r.statusCode,409,r.body);assert.equal(r.json().error.code,"insufficient_stock");
      assert.match(r.json().error.message,/موجودی یک عدد/);
      assert.ok(!r.json().error.message.includes("ONE-"+suffix),"shortage must identify the product rather than expose its SKU");
      assert.ok(!r.json().error.message.includes("1.000"),"whole stock has no redundant fraction");
    }
    const intact=await app.inject({method:"GET",url:`/invoices/${first}`,...s});
    assert.equal(intact.json().lines[0].qty,"1.000");assert.equal(intact.json().lines.length,1);
    assert.equal(intact.json().lines[0].color,"مشکی");
    assert.equal(intact.json().lines[0].size,"36");
    const other=await create();
    assert.equal((await app.inject({method:"POST",url:`/invoices/${other}/scan`,...s,payload:{variationId:variation}})).statusCode,200,"draft does not reserve stock");
    assert.equal((await app.inject({method:"POST",url:`/invoices/${other}/payments`,...s,payload:{methodCode:"cash",amount:"100000"}})).statusCode,201);
    const final=await app.inject({method:"POST",url:`/invoices/${other}/finalize`,...s,payload:{}});assert.equal(final.statusCode,200,final.body);
    const payment=await app.inject({method:"POST",url:`/invoices/${first}/payments`,...s,payload:{methodCode:"cash",amount:"100000"}});
    assert.equal(payment.statusCode,409,payment.body);assert.equal(payment.json().error.code,"insufficient_stock");
    const counted=await sql<{n:string}>`SELECT count(*)::text n FROM treasury.payment WHERE invoice_id=${first}::uuid`.execute(handle.db);
    assert.equal(counted.rows[0]!.n,"0");
    const provenance=await sql<{finalized_by:string}>`SELECT finalized_by FROM sales.invoice WHERE id=${other}::uuid`.execute(handle.db);
    assert.equal(provenance.rows[0]!.finalized_by,cashierId);
    const print=await app.inject({method:"GET",url:`/invoices/${other}/print`,...s});assert.equal(print.statusCode,200,print.body);assert.match(print.body,/موجودی یک عدد/);
    // نام برند alt لوگوست و زیرش «فروشگاه لیبل مد» (خواستهٔ مالک ۱۴۰۵/۰۷/۲۰)؛ بی لوگو نشان متنی برند.
    assert.match(print.body, /alt="لیبل مد"><\/picture>\s*<div class="shop">فروشگاه لیبل مد<\/div>|class="brand">لیبل مد<\/div>/);
    assert.equal((await app.inject({method:"GET",url:`/invoices/${other}/proforma-print`,...s})).statusCode,409);
    assert.equal((await app.inject({method:"GET",url:`/invoices/${first}/print`,...s})).statusCode,409);
    const list=await app.inject({method:"GET",url:"/invoices?status=draft",...s});assert.equal(list.statusCode,200,list.body);
    assert.ok(list.json().rows.some((r:{id:string;canResume:boolean})=>r.id===first&&r.canResume));
    const stranger=await loginAs(supervisor);
    for(const [method,url,payload] of [["GET",`/invoices/${first}`,undefined],["POST",`/invoices/${first}/scan`,{variationId:variation}],["POST",`/invoices/${first}/finalize`,{}]] as const){
      const r=await app.inject({method,url,...stranger,...(payload?{payload}:{})});assert.equal(r.statusCode,403,r.body);
    }
    const otherBranch=await app.inject({method:"GET",url:`/invoices?branchId=${BRANCH}`,...await loginAs(outsider)});assert.equal(otherBranch.statusCode,403);
  });

  test("product search combines name, Persian digits, size and colour on the same variant",async()=>{
    // Identifiers deliberately contain both sizes: they must not supply a size
    // token for a different colour in a natural-language product query.
    const p=await sql<{id:string}>`INSERT INTO catalog.product(code,name_internal) VALUES (${"SHOE-3638-"+suffix},'کتونی آزمون جستجو') RETURNING id`.execute(handle.db);
    const id=p.rows[0]!.id;
    await sql`INSERT INTO catalog.variation(product_id,sku,color,size) VALUES
      (${id}::uuid,${"SHOE-A-38-"+suffix},'مشکی','36'),(${id}::uuid,${"SHOE-B-36-"+suffix},'آبی','38')`.execute(handle.db);
    for(const query of ['کتونی 36 مشکی','مشكي ۳۶ کتونی','کتونی ٣٨ آبی']) {
      const r=await searchActiveProducts(handle.db,normalizeSearchTerm(query));
      assert.ok(r.products.some(x=>x.id===id),query);
      assert.equal(r.products.find(x=>x.id===id)?.variationCount,2,query);
    }
    for(const query of ['کتونی 38 مشکی','کتونی 36 آبی','کتونی %','کتونی _']) {
      const r=await searchActiveProducts(handle.db,normalizeSearchTerm(query));
      assert.ok(!r.products.some(x=>x.id===id),query);
    }
  });

  test("proforma print is authenticated, branch and owner scoped, and has no sale or stock effects", async () => {
    const s = await loginAs(cashier);
    const created = await app.inject({ method:"POST", url:"/invoices", ...s,
      payload:{ branchId:BRANCH, warehouseId:STORE_WH, channel:"pos" } });
    assert.equal(created.statusCode,201,created.body);
    const id = created.json().id as string;
    const url = `/invoices/${id}/proforma-print`;
    const token = (await sql<{ public_token:string }>`SELECT sales.ensure_public_token(${id}::uuid) AS public_token`.execute(handle.db)).rows[0]!.public_token;
    assert.equal((await app.inject({method:"GET",url:`/i/${token}`})).statusCode,404,"public receipt token cannot expose a draft");
    assert.equal((await app.inject({ method:"GET", url, ...s })).statusCode,409,"empty drafts are not printable");
    const scan = await app.inject({ method:"POST", url:`/invoices/${id}/scan`, ...s, payload:{ variationId } });
    assert.equal(scan.statusCode,200,scan.body);
    assert.equal((await app.inject({ method:"GET", url })).statusCode,401,"no public draft print");
    assert.equal((await app.inject({ method:"GET", url, ...await loginAs(outsider) })).statusCode,403,"branch isolation");
    assert.equal((await app.inject({ method:"GET", url, ...await loginAs(returnReader) })).statusCode,403,"return-only permission cannot print drafts");
    const snapshot = async () => (await sql`
      SELECT to_jsonb(i) AS invoice,
        (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM sales.invoice_line l WHERE l.invoice_id=i.id) AS lines,
        (SELECT count(*) FROM sales.invoice) AS invoice_count,
        (SELECT last_value::text FROM sales.invoice_number_counter) AS invoice_number_counter,
        (SELECT count(*) FROM treasury.payment p WHERE p.invoice_id=i.id) AS payments,
        (SELECT count(*) FROM inventory.stock_movement m WHERE m.ref_id=i.id) AS movements,
        (SELECT count(*) FROM ledger.journal_entry j WHERE j.ref_id=i.id) AS journals,
        (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.variation_id,b.warehouse_id) FROM inventory.stock_balance b) AS balances
      FROM sales.invoice i WHERE i.id=${id}::uuid`.execute(handle.db)).rows;
    const beforePrint = await snapshot();
    for (let n=0;n<2;n++) {
      const printed = await app.inject({ method:"GET", url, ...s });
      assert.equal(printed.statusCode,200,printed.body);
      assert.match(printed.headers["content-type"] as string,/text\/html/);
      assert.equal(printed.headers["cache-control"],"no-store");
      assert.ok(printed.headers["content-security-policy"]);
      assert.match(printed.body,/پیش‌فاکتور/);
      assert.match(printed.body,new RegExp(BigInt(`0x${id.replaceAll("-", "")}`).toString(10)));
      assert.doesNotMatch(printed.body,new RegExp(id));
    }
    assert.deepEqual(await snapshot(),beforePrint,"printing cannot finalize, number, pay, reserve, move stock or post entries");
    // پرداخت ثبت‌شده روی پیش‌نویس: از ۱۴۰۵/۰۷/۲۰ (خواستهٔ مالک) نه پرداخت‌شده و نه مانده روی
    // چاپ می‌آید، پس کل مبلغ هم «مانده» چاپ نمی‌شود؛ قابل پرداخت همان ۱٬۰۰۰٬۰۰۱ ریال است.
    const paid = await app.inject({ method:"POST", url:`/invoices/${id}/payments`, ...s, payload:{ methodCode:"cash", amount:"400000" } });
    assert.equal(paid.statusCode,201,paid.body);
    const afterPay = await app.inject({ method:"GET", url, ...s });
    assert.equal(afterPay.statusCode,200,afterPay.body);
    assert.doesNotMatch(afterPay.body,/پرداخت‌شده|مانده|class="paid"|class="due"/);
    assert.match(afterPay.body,/<tr class="grand"><th>قابل پرداخت<\/th><td class="num">100,000\.1 <small>تومان/);
    assert.doesNotMatch(afterPay.body,/class="settle/);
    assert.equal((await app.inject({ method:"GET",url:`/invoices/${id}/print`,...s })).statusCode,409,"final receipt route still rejects drafts");
    // A different cashier in the same branch cannot inspect this draft by guessing its UUID.
    await sql`UPDATE identity.user_role SET branch_id=${BRANCH}::uuid WHERE user_id=${outsiderId}::uuid AND role_code='cashier'`.execute(handle.db);
    try { assert.equal((await app.inject({method:"GET",url,...await loginAs(outsider)})).statusCode,403,"creator/report scope"); }
    finally { await sql`UPDATE identity.user_role SET branch_id=${otherBranchId}::uuid WHERE user_id=${outsiderId}::uuid AND role_code='cashier'`.execute(handle.db); }
  });

  // ── دامنه: شعبه و انبار ─────────────────────────────────────────

  test("جست‌وجوی نام در صندوق محصول مادر را یک بار برمی‌گرداند و موجودی شعبه را رعایت می‌کند", async () => {
    const s = await loginAs(cashier);
    const v = await handle.db.selectFrom("catalog.variation").select("product_id").where("id","=",variationId).executeTakeFirstOrThrow();
    const extra = await sql<{id:string}>`INSERT INTO catalog.variation(product_id,color,size,sku)
      VALUES(${v.product_id}::uuid,'آبی','L',${"NAME-"+suffix}) RETURNING id`.execute(handle.db);
    const search = await app.inject({method:"GET",url:`/pos/products?q=${encodeURIComponent("تی‌شرت آمادگی")}&warehouseId=${STORE_WH}`,...s});
    assert.equal(search.statusCode,200,search.body);
    assert.deepEqual(search.json().products.map((p:{id:string;variationCount:number})=>[p.id,p.variationCount]),[[v.product_id,2]]);
    const list = await app.inject({method:"GET",url:`/pos/products/${v.product_id}/variations?warehouseId=${STORE_WH}`,...s});
    assert.equal(list.statusCode,200,list.body);
    const rows = list.json().variations;
    // An earlier proforma test can leave a partly paid draft. Compare with physical units minus live claims.
    const expected = await sql<{qty:string}>`SELECT (on_hand-reserved)::numeric(18,3)::text AS qty
      FROM inventory.stock_balance WHERE variation_id=${variationId}::uuid AND warehouse_id=${STORE_WH}::uuid`.execute(handle.db);
    assert.equal(rows.find((r:{id:string})=>r.id===variationId).available,expected.rows[0]!.qty);
    assert.equal(rows.find((r:{id:string})=>r.id===variationId).price,"1000001");
    assert.equal(rows.find((r:{id:string})=>r.id===extra.rows[0]!.id).price,null);
    assert.ok(rows.every((r:Record<string,unknown>)=>!("cost" in r) && !("cost_price" in r)));
    for (const url of [`/pos/products?q=aa&warehouseId=${STORE_WH}`,`/pos/products/${v.product_id}/variations?warehouseId=${STORE_WH}`]) {
      assert.equal((await app.inject({method:"GET",url,...await loginAs(outsider)})).statusCode,403);
      assert.equal((await app.inject({method:"GET",url})).statusCode,401);
    }
    const wildcard=await app.inject({method:"GET",url:`/pos/products?q=%25%25&warehouseId=${STORE_WH}`,...s});
    assert.deepEqual(wildcard.json().products,[]);
  });

  test("انتخاب با شناسه تنوع همان سبد بارکد را می‌سازد؛ پرداخت نقد و کارت و نقد جمع می‌شود", async () => {
    const s=await loginAs(cashier);
    const created=await app.inject({method:"POST",url:"/invoices",...s,payload:{branchId:BRANCH,warehouseId:STORE_WH,channel:"pos"}});
    assert.equal(created.statusCode,201,created.body); const id=created.json().id;
    const line=await app.inject({method:"POST",url:`/invoices/${id}/scan`,...s,
      headers:{...s.headers,"idempotency-key":"name-scan-"+id},payload:{variationId,qty:"1"}});
    assert.equal(line.statusCode,200,line.body);assert.equal(line.json().invoice.payableAmount,"1000001");
    // سربرگ صندوق (طرح ۱۰): نام ثبت‌کننده از همان کاربر سازندهٔ فاکتور، نه از کلاینت.
    const creator=(await handle.db.selectFrom("identity.app_user").select("full_name").where("username","=",cashier).executeTakeFirstOrThrow()).full_name;
    assert.equal(line.json().invoice.createdByName,creator);
    assert.equal((await app.inject({method:"GET",url:`/invoices/${id}`,...s})).json().createdByName,creator);
    let total=0n;
    for(const [index,methodCode,amount] of [[0,"cash","300000"],[1,"card","400000"],[2,"cash","300001"]] as const){
      total+=BigInt(amount);
      const payload={methodCode,amount,...(methodCode==="card"?{refNo:"MIXED-"+suffix}:{})};
      const headers={...s.headers,"idempotency-key":`mixed-${id}-${index}`};
      const paid=await app.inject({method:"POST",url:`/invoices/${id}/payments`,...s,headers,payload});
      assert.equal(paid.statusCode,201,paid.body);assert.equal(paid.json().receivedAmount,total.toString());
      const retry=await app.inject({method:"POST",url:`/invoices/${id}/payments`,...s,headers,payload});
      assert.equal(retry.statusCode,200,retry.body);assert.equal(retry.json().receivedAmount,total.toString());
    }
    const rows=await app.inject({method:"GET",url:`/invoices/${id}/payments`,...s});
    assert.equal(rows.statusCode,200,rows.body);
    assert.equal(rows.json().payments.length,3);
    assert.equal(rows.json().payments.reduce((n:bigint,p:{amount:string})=>n+BigInt(p.amount),0n),1000001n);
    assert.ok(rows.json().payments.every((p:object)=>Object.keys(p).sort().join(",")==="amount,id,name"));
    const stranger=await app.inject({method:"GET",url:`/invoices/${id}/payments`,...await loginAs(supervisor)});
    assert.equal(stranger.statusCode,403,stranger.body);
    const final=await app.inject({method:"POST",url:`/invoices/${id}/finalize`,...s,payload:{}});
    assert.equal(final.statusCode,200,final.body);
    const inv=await app.inject({method:"GET",url:`/invoices/${id}`,...s});
    assert.equal(inv.json().paidAmount,"1000001");assert.equal(inv.json().status,"finalized");
  });

  test("جمع‌های فهرست فاکتور از SQL می‌آید: پیش‌نویس فروش نیست، شمارش تراشه‌ها بی‌وضعیت است و دامنهٔ نقش رعایت می‌شود", async () => {
    const s = await loginAs(cashier);
    const read = async () => {
      const r = await app.inject({ method: "GET", url: `/invoices?status=all&branchId=${BRANCH}`, ...s });
      assert.equal(r.statusCode, 200, r.body);
      return r.json() as { total: number; summary: { count: number; payableAmount: string; receivedAmount: string; remainingAmount: string };
        statusCounts: Record<"all" | "draft" | "finalized" | "cancelled" | "returned", number>;
        rows: Array<{ channel: string; payableAmount: string; receivedAmount: string; remainingAmount: string }> };
    };
    const before = await read();
    // مانده و کانال هر ردیف از SQL (طرح ۱۰): مانده = قابل پرداخت منهای دریافتی، هرگز منفی؛ پول رشته است.
    assert.ok(before.rows.length > 0);
    for (const row of before.rows) {
      assert.match(row.remainingAmount, /^\d+$/);
      const due = BigInt(row.payableAmount) - BigInt(row.receivedAmount);
      assert.equal(BigInt(row.remainingAmount), due > 0n ? due : 0n);
      assert.ok(["pos", "web", "phone", "instagram"].includes(row.channel), row.channel);
    }
    // مستقل از مسیر: همان دامنهٔ صندوق‌دار (فقط فاکتورهای خودش، چون report.view ندارد) مستقیم از جدول.
    const own = (await sql<{ n: string; payable: string }>`SELECT count(*)::text n, coalesce(sum(payable_amount),0)::text payable
      FROM sales.invoice i JOIN identity.app_user u ON u.id=i.created_by
      WHERE u.username=${cashier} AND i.branch_id=${BRANCH}::uuid AND i.status IN ('finalized','paid','partially_returned','returned')`.execute(handle.db)).rows[0]!;
    assert.equal(before.summary.count, Number(own.n));
    assert.equal(before.summary.payableAmount, own.payable);
    assert.ok(before.summary.count > 0, "آزمون قبلی دست‌کم یک فاکتور قطعی ساخته است");
    // پول رشته است و مانده هرگز منفی نیست؛ دریافتی + مانده دست‌کم قابل پرداخت است.
    for (const v of [before.summary.payableAmount, before.summary.receivedAmount, before.summary.remainingAmount]) assert.match(v, /^\d+$/);
    assert.ok(BigInt(before.summary.receivedAmount) + BigInt(before.summary.remainingAmount) >= BigInt(before.summary.payableAmount));
    assert.equal(before.statusCounts.all, before.statusCounts.draft + before.statusCounts.finalized + before.statusCounts.cancelled + before.statusCounts.returned);

    // پیش‌نویس با کالا و مبلغ: شمارش «پیش‌نویس» یکی بالا می‌رود ولی جمع فروش دست نمی‌خورد.
    await cartAs(s);
    const after = await read();
    assert.equal(after.statusCounts.draft, before.statusCounts.draft + 1);
    assert.deepEqual(after.summary, before.summary);

    // فیلتر وضعیت جمع را محدود می‌کند ولی شمارش تراشه‌ها همان می‌ماند.
    const drafts = await app.inject({ method: "GET", url: `/invoices?status=draft&branchId=${BRANCH}`, ...s });
    assert.equal(drafts.statusCode, 200, drafts.body);
    assert.equal(drafts.json().summary.count, 0, "پیش‌نویس هرگز در جمع فروش نیست");
    assert.deepEqual(drafts.json().statusCounts, after.statusCounts);

    // طرح ۱۰: تراشه‌های «تسویه‌شده / مانده‌دار / مرجوعی» افراز فاکتورهای قطعی‌اند و از مانده (SQL) می‌آیند، نه از
    // وضعیت paid که هیچ تابعی نمی‌نشاند. هر تراشه همان ردیف‌هایی را برمی‌گرداند که شمرده؛ مانده‌دار یعنی مانده > ۰.
    const c = after.statusCounts as Record<string, number>;
    assert.equal(c.all, c.draft! + c.cancelled! + c.settled! + c.open! + c.returns!, "تراشه‌های تازه افرازند، نه هم‌پوشان");
    assert.equal(c.finalized! + c.returned!, c.settled! + c.open! + c.returns!, "همان فاکتورهای قطعی، به تفکیکی دیگر");
    assert.ok(c.settled! + c.open! > 0, "آزمون‌های قبلی فاکتور قطعی ساخته‌اند");
    for (const chip of ["settled", "open", "returns"] as const) {
      const r = await app.inject({ method: "GET", url: `/invoices?status=${chip}&branchId=${BRANCH}`, ...s });
      assert.equal(r.statusCode, 200, r.body);
      const body = r.json() as { total: number; rows: Array<{ chip: string; status: string; remainingAmount: string }> };
      assert.equal(body.total, c[chip], `${chip}: شمار تراشه = ردیف‌های همان فیلتر`);
      for (const row of body.rows) {
        assert.equal(row.chip, chip);
        if (chip === "open") assert.ok(BigInt(row.remainingAmount) > 0n, "مانده‌دار یعنی مانده بیش از صفر");
        if (chip === "settled") assert.equal(row.remainingAmount, "0");
        if (chip === "returns") assert.ok(["partially_returned", "returned"].includes(row.status));
        else assert.ok(["finalized", "paid"].includes(row.status));
      }
    }
    // کانال فیلتر سرور است؛ موبایل مشتری فقط پوشیده (۴ رقم اول و آخر) بیرون می‌رود.
    const pos = await app.inject({ method: "GET", url: `/invoices?status=all&channel=pos&branchId=${BRANCH}`, ...s });
    assert.equal(pos.statusCode, 200, pos.body);
    const posBody = pos.json() as { total: number; rows: Array<{ channel: string; customerMobile: string | null }> };
    assert.ok(posBody.rows.every(r => r.channel === "pos"));
    const own2 = (await sql<{ n: string }>`SELECT count(*)::text n FROM sales.invoice i JOIN identity.app_user u ON u.id=i.created_by
      WHERE u.username=${cashier} AND i.branch_id=${BRANCH}::uuid AND i.channel='pos'`.execute(handle.db)).rows[0]!;
    assert.equal(posBody.total, Number(own2.n), "فیلتر کانال در دامنهٔ همان نقش");
    for (const r of [...before.rows, ...posBody.rows] as Array<{ customerMobile?: string | null }>)
      if (r.customerMobile != null) assert.match(r.customerMobile, /^\d{4} \*\*\* \d{4}$/, "موبایل کامل بیرون نمی‌رود");
    assert.equal((await app.inject({ method: "GET", url: `/invoices?channel=fax&branchId=${BRANCH}`, ...s })).statusCode, 400);

    // تصمیم مالک (۲۰۲۶/۱۱/۰۷): day=today یعنی «امروزِ» سرور (platform.business_date)، نه ساعت مرورگر؛ از/تا صریح مقدم است.
    const today = (await sql<{ d: string }>`SELECT platform.business_date()::text d`.execute(handle.db)).rows[0]!.d;
    const t = await app.inject({ method: "GET", url: `/invoices?status=all&day=today&branchId=${BRANCH}`, ...s });
    assert.equal(t.statusCode, 200, t.body);
    const tBody = t.json() as { total: number; businessDate: string; range: { from: string | null; to: string | null } };
    assert.equal(tBody.businessDate, today);
    assert.deepEqual(tBody.range, { from: today, to: today });
    const ownToday = (await sql<{ n: string }>`SELECT count(*)::text n FROM sales.invoice i JOIN identity.app_user u ON u.id=i.created_by
      WHERE u.username=${cashier} AND i.branch_id=${BRANCH}::uuid AND platform.business_date(i.occurred_at)=${today}::date`.execute(handle.db)).rows[0]!;
    assert.equal(tBody.total, Number(ownToday.n), "همان فاکتورهای امروزِ همین دامنه");
    const explicit = await app.inject({ method: "GET", url: `/invoices?status=all&day=today&from=2020-01-01&to=2020-01-02&branchId=${BRANCH}`, ...s });
    assert.deepEqual((explicit.json() as { range: unknown }).range, { from: "2020-01-01", to: "2020-01-02" }, "از/تا صریح بر امروز مقدم است");
    const none = await app.inject({ method: "GET", url: `/invoices?status=all&branchId=${BRANCH}`, ...s });
    assert.deepEqual((none.json() as { range: unknown }).range, { from: null, to: null }, "بی day همهٔ تاریخ‌ها");
    assert.equal((await app.inject({ method: "GET", url: `/invoices?day=tomorrow&branchId=${BRANCH}`, ...s })).statusCode, 400);
  });

  // ── Batch 2.1: صندوق — اسنپ‌پی شعبه‌ای، سقف غیرنقدی، نسیهٔ صریح ──────────

  /** مدیر جدا با IP جدا: شیفت و پول نقدش به شیفت سرپرست (که با واریانس صفر بسته می‌شود) نمی‌خورد. */
  async function checkoutAdmin() {
    const name = `pc_admin_${suffix}`;
    const exists = await sql<{ n: number }>`SELECT count(*)::int n FROM identity.app_user WHERE username=${name}`.execute(handle.db);
    if (exists.rows[0]!.n === 0) {
      const u = await handle.db.insertInto("identity.app_user").values({ username: name, full_name: "مدیر آزمون صندوق", password_hash: await hashSecret(PASSWORD), is_active: true, mobile: null, pin_hash: null, totp_secret: null }).returning("id").executeTakeFirstOrThrow();
      await handle.db.insertInto("identity.user_role").values({ user_id: u.id, role_code: "admin", branch_id: null }).execute();
    }
    const a = await loginAs(name);
    await app.inject({ method: "POST", url: "/shifts", ...a, payload: { branchId: BRANCH, openingCash: "0" } });
    return a;
  }

  async function cartAs(s: Awaited<ReturnType<typeof loginAs>>) {
    const inv = await app.inject({ method: "POST", url: "/invoices", ...s, payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" } });
    assert.equal(inv.statusCode, 201, inv.body);
    const id = inv.json().id as string;
    const line = await app.inject({ method: "POST", url: `/invoices/${id}/lines`, ...s, payload: { barcode: BARCODE, qty: "1" } });
    assert.equal(line.statusCode, 201, line.body);
    return id;
  }

  const countPayments = async (invoiceId: string, method?: string) => Number((await sql<{ n: string }>`
    SELECT count(*)::text n FROM treasury.payment WHERE invoice_id=${invoiceId}::uuid
      AND (${method ?? null}::text IS NULL OR method_code=${method ?? null}::text)`.execute(handle.db)).rows[0]!.n);

  test("اسنپ‌پی فقط در شعبه‌ای دیده می‌شود که حساب معتبر دارد؛ بی شعبه دیده نمی‌شود و شعبهٔ بیرون از دامنه ۴۰۳ است", async () => {
    const a = await checkoutAdmin();
    const c = await loginAs(cashier);
    const o = await loginAs(outsider);
    const codes = async (sess: typeof c, query: string) => {
      const r = await app.inject({ method: "GET", url: `/payment-methods${query}`, ...sess });
      assert.equal(r.statusCode, 200, r.body);
      return (r.json().methods as Array<{ code: string }>).map((m) => m.code);
    };
    assert.ok(!(await codes(c, `?branchId=${BRANCH}`)).includes("snappay"), "پیکربندی‌نشده دیده نمی‌شود");
    const accountId = (await sql<{ id: string }>`SELECT id FROM treasury.account WHERE kind='gateway' AND is_active ORDER BY id`.execute(handle.db)).rows[0]!.id;
    assert.equal((await app.inject({ method: "PUT", url: "/snappay/config", ...a, payload: { accountId } })).statusCode, 200);
    try {
      assert.ok((await codes(c, `?branchId=${BRANCH}`)).includes("snappay"), "شعبهٔ دارای حساب");
      // حساب Seed مال شعبهٔ MAIN است؛ شعبهٔ دوم حساب ندارد — همان چیزی که ثبت پرداخت هم می‌گوید.
      assert.ok(!(await codes(o, `?branchId=${otherBranchId}`)).includes("snappay"), "شعبهٔ بی‌حساب");
      assert.ok(!(await codes(c, "")).includes("snappay"), "بی شعبه قابل سنجش نیست");
      const out = await app.inject({ method: "GET", url: `/payment-methods?branchId=${otherBranchId}`, ...c });
      assert.equal(out.statusCode, 403, out.body);
      const bad = await app.inject({ method: "GET", url: "/payment-methods?branchId=not-a-uuid", ...c });
      assert.equal(bad.statusCode, 400, bad.body);
      // خواندن و نوشتن یک معنا دارند: همان حساب برای فاکتور شعبهٔ دوم ۴۲۲ می‌دهد.
      await app.inject({ method: "POST", url: "/shifts", ...o, payload: { branchId: otherBranchId, openingCash: "0" } });
      const oc = await app.inject({ method: "POST", url: "/invoices", ...o, payload: { branchId: otherBranchId, warehouseId: otherWarehouseId, channel: "pos" } });
      assert.equal(oc.statusCode, 201, oc.body);
      const pay = await app.inject({ method: "POST", url: `/invoices/${oc.json().id}/payments`, ...o, payload: { methodCode: "snappay", amount: "1000", refNo: "X" } });
      assert.equal(pay.statusCode, 422, pay.body);
      assert.equal(pay.json().error.code, "snappay_not_configured");
      assert.equal((await app.inject({ method: "POST", url: `/invoices/${oc.json().id}/cancel`, ...o, payload: {} })).statusCode, 200);
    } finally {
      await app.inject({ method: "PUT", url: "/snappay/config", ...a, payload: { accountId: "" } });
    }
  });

  test("DigiPay فقط در شعبه‌ای دیده می‌شود که حساب معتبر دارد؛ بی شعبه دیده نمی‌شود و شعبهٔ بیرون از دامنه ۴۰۳ است", async () => {
    const a = await checkoutAdmin();
    const c = await loginAs(cashier);
    const o = await loginAs(outsider);
    const codes = async (sess: typeof c, query: string) => {
      const r = await app.inject({ method: "GET", url: `/payment-methods${query}`, ...sess });
      assert.equal(r.statusCode, 200, r.body);
      return (r.json().methods as Array<{ code: string }>).map((m) => m.code);
    };
    assert.ok(!(await codes(c, `?branchId=${BRANCH}`)).includes("digipay"), "پیکربندی‌نشده دیده نمی‌شود");
    const accountId = (await sql<{ id: string }>`SELECT id FROM treasury.account WHERE kind='gateway' AND is_active ORDER BY id`.execute(handle.db)).rows[0]!.id;
    assert.equal((await app.inject({ method: "PUT", url: "/digipay/config", ...a, payload: { accountId } })).statusCode, 200);
    try {
      assert.ok((await codes(c, `?branchId=${BRANCH}`)).includes("digipay"), "شعبهٔ دارای حساب");
      // حساب Seed مال شعبهٔ MAIN است؛ شعبهٔ دوم حساب ندارد — همان چیزی که ثبت پرداخت هم می‌گوید.
      assert.ok(!(await codes(o, `?branchId=${otherBranchId}`)).includes("digipay"), "شعبهٔ بی‌حساب");
      assert.ok(!(await codes(c, "")).includes("digipay"), "بی شعبه قابل سنجش نیست");
      const out = await app.inject({ method: "GET", url: `/payment-methods?branchId=${otherBranchId}`, ...c });
      assert.equal(out.statusCode, 403, out.body);
      const bad = await app.inject({ method: "GET", url: "/payment-methods?branchId=not-a-uuid", ...c });
      assert.equal(bad.statusCode, 400, bad.body);
      // خواندن و نوشتن یک معنا دارند: همان حساب برای فاکتور شعبهٔ دوم ۴۲۲ می‌دهد.
      await app.inject({ method: "POST", url: "/shifts", ...o, payload: { branchId: otherBranchId, openingCash: "0" } });
      const oc = await app.inject({ method: "POST", url: "/invoices", ...o, payload: { branchId: otherBranchId, warehouseId: otherWarehouseId, channel: "pos" } });
      assert.equal(oc.statusCode, 201, oc.body);
      const pay = await app.inject({ method: "POST", url: `/invoices/${oc.json().id}/payments`, ...o, payload: { methodCode: "digipay", amount: "1000", refNo: "X" } });
      assert.equal(pay.statusCode, 422, pay.body);
      assert.equal(pay.json().error.code, "digipay_not_configured");
      assert.equal((await app.inject({ method: "POST", url: `/invoices/${oc.json().id}/cancel`, ...o, payload: {} })).statusCode, 200);
    } finally {
      await app.inject({ method: "PUT", url: "/digipay/config", ...a, payload: { accountId: "" } });
    }
  });

  test("پرداخت غیرنقدی بیش از مانده پیش از ثبت رد می‌شود؛ دقیق و کمتر و ترکیبی مجازند؛ نقد باقی پول می‌دهد", async () => {
    const s = await loginAs(cashier);
    const id = await cartAs(s); // قابل پرداخت ۱٬۰۰۰٬۰۰۱ ریال
    const pay = (key: string, methodCode: string, amount: string) => app.inject({ method: "POST", url: `/invoices/${id}/payments`, ...s,
      headers: { ...s.headers, "idempotency-key": `${key}-${id}` },
      payload: { methodCode, amount, ...(methodCode === "cash" ? {} : { refNo: `REF-${key}` }) } });

    const over = await pay("over", "card", "1000002");
    assert.equal(over.statusCode, 422, over.body);
    assert.equal(over.json().error.code, "non_cash_overpayment");
    assert.equal(await countPayments(id), 0, "ردیفی ثبت نشد");
    // همان کلید پس از رد، باز هم رد می‌شود — رد چیزی در Inbox نمی‌نشاند.
    assert.equal((await pay("over", "card", "1000002")).statusCode, 422);

    const part = await pay("part", "card", "400000");
    assert.equal(part.statusCode, 201, part.body);
    const tooMuch = await pay("transfer-over", "transfer", "600002");
    assert.equal(tooMuch.statusCode, 422, tooMuch.body);
    assert.equal(tooMuch.json().error.code, "non_cash_overpayment");
    const exact = await pay("exact", "transfer", "600001");
    assert.equal(exact.statusCode, 201, exact.body);
    assert.equal(exact.json().receivedAmount, "1000001");

    // مانده صفر است: هیچ غیرنقدی‌ای، ولی Replay همان کلیدِ موفق هنوز Replay است.
    assert.equal((await pay("after", "card", "1")).statusCode, 422);
    const replay = await pay("exact", "transfer", "600001");
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);

    // نقد پس از تسویه مجاز است و در نهایی‌سازی «باقی پول» می‌شود.
    const cash = await pay("cash-change", "cash", "50000");
    assert.equal(cash.statusCode, 201, cash.body);
    const fin = await app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...s, headers: { ...s.headers, "idempotency-key": `fin-${id}` }, payload: {} });
    assert.equal(fin.statusCode, 200, fin.body);
    assert.equal(fin.json().paidAmount, "1000001");
    const change = await sql<{ amount: string }>`SELECT amount::text FROM treasury.payment WHERE invoice_id=${id}::uuid AND direction='out'`.execute(handle.db);
    assert.deepEqual(change.rows, [{ amount: "50000" }]);
    // F-115-02: تسویهٔ قطعی از ستون‌های نهایی‌سازی، در پاسخ، در Replay و در خواندن دوباره یکی است.
    const settled = { payableAmount: "1000001", paidAmount: "1000001", receivedAmount: "1050001", changeAmount: "50000", dueAmount: "0" };
    assert.deepEqual(fin.json().settlement, settled);
    const again = await app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...s, headers: { ...s.headers, "idempotency-key": `fin-${id}` }, payload: {} });
    assert.equal(again.json().replayed, true);
    assert.deepEqual(again.json().settlement, settled);
    assert.deepEqual((await app.inject({ method: "GET", url: `/invoices/${id}`, ...s })).json().settlement, settled);
  });

  test("نسیه روش پرداخت نیست: ردیف نسیه ساخته نمی‌شود، حتی با مجوز", async () => {
    const a = await checkoutAdmin();
    const id = await cartAs(a);
    const r = await app.inject({ method: "POST", url: `/invoices/${id}/payments`, ...a, payload: { methodCode: "credit", amount: "1000001" } });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "credit_not_a_payment");
    assert.equal(await countPayments(id, "credit"), 0);
    const cancelled = await app.inject({ method: "POST", url: `/invoices/${id}/cancel`, ...a, payload: {} });
    assert.equal(cancelled.statusCode, 200, "سبد بی ردیف نسیه بی‌دردسر رها می‌شود");
  });

  test("ثبت نسیه یعنی نهایی‌سازی با مانده: مشتری، مجوز، سقف اعتبار و مسدودی از همان قواعد قبلی", async () => {
    const a = await checkoutAdmin();
    const id = await cartAs(a);
    const fin = (n: string) => app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...a, headers: { ...a.headers, "idempotency-key": `credit-${n}-${id}` }, payload: {} });

    const none = await app.inject({ method: "GET", url: `/invoices/${id}/customer`, ...a });
    assert.equal(none.statusCode, 200, none.body);
    assert.equal(none.json().customer, null);
    const noCustomer = await fin("a");
    assert.equal(noCustomer.statusCode, 422, noCustomer.body);
    assert.equal(noCustomer.json().error.code, "credit_needs_customer");

    const mobile = `0912${String(Date.now()).slice(-7)}`;
    const att = await app.inject({ method: "PATCH", url: `/invoices/${id}/customer`, ...a, payload: { mobile } });
    assert.equal(att.statusCode, 200, att.body);
    const who = await app.inject({ method: "GET", url: `/invoices/${id}/customer`, ...a });
    assert.equal(who.statusCode, 200, who.body);
    const customer = who.json().customer as { id: string; mobile: string; status: string };
    assert.equal(customer.id, att.json().customerId);
    const checkout=await app.inject({method:"GET",url:`/invoices/${id}/customer?checkout=1`,...a});
    assert.equal(checkout.json().customer.spendableCredit,"0");
    assert.equal(customer.mobile, mobile);
    assert.deepEqual(Object.keys(who.json().customer).sort(), ["fullName", "id", "mobile", "status"], "سقف و مانده و یادداشت بیرون نمی‌روند");
    const stranger = await app.inject({ method: "GET", url: `/invoices/${id}/customer`, ...await loginAs(cashier) });
    assert.equal(stranger.statusCode, 403, "مشتری سبد دیگری دیده نمی‌شود");

    const paid = await app.inject({ method: "POST", url: `/invoices/${id}/payments`, ...a, headers: { ...a.headers, "idempotency-key": `credit-cash-${id}` }, payload: { methodCode: "cash", amount: "300000" } });
    assert.equal(paid.statusCode, 201, paid.body);

    // سقف اعتبار پیش‌فرض صفر است: نگهبان SQL همچنان رد می‌کند.
    const overLimit = await fin("b");
    assert.equal(overLimit.statusCode, 409, overLimit.body);
    assert.match(overLimit.json().error.message as string, /سقف اعتبار/);
    await sql`UPDATE sales.customer SET credit_limit=5000000, status='blocked' WHERE id=${customer.id}::uuid`.execute(handle.db);
    const blocked = await fin("c");
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.match(blocked.json().error.message as string, /مسدود/);
    await sql`UPDATE sales.customer SET status='active' WHERE id=${customer.id}::uuid`.execute(handle.db);

    const ok = await fin("d");
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().status, "finalized");
    assert.equal(ok.json().paidAmount, "300000", "مانده نسیه است، نه پول دریافتی");
    assert.deepEqual(ok.json().settlement, { payableAmount: "1000001", paidAmount: "300000", receivedAmount: "300000",
      changeAmount: "0", dueAmount: "700001" }, "بدهی مشتری = قابل پرداخت − پرداخت قطعی");
    assert.equal(await countPayments(id, "credit"), 0, "هیچ ردیف پرداخت نسیه‌ای ساخته نشد");
    assert.equal(await countPayments(id), 1);
  });

  test("کلید «فروش نسیه»: خاموش، هیچ فاکتوری با مانده نهایی نمی‌شود؛ تسویه‌شده، صفر و بدهی قبلی دست نمی‌خورند", async () => {
    const a = await checkoutAdmin();
    const toggle = async (value: boolean, s = a) => app.inject({ method: "PATCH", url: "/settings/sales.credit_enabled", ...s,
      payload: { value, reason: "آزمون کلید فروش نسیه" } });
    const fin = (id: string, n: string) => app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...a,
      headers: { ...a.headers, "idempotency-key": `toggle-${n}-${id}` }, payload: {} });
    const pay = async (id: string, amount: string) => {
      const r = await app.inject({ method: "POST", url: `/invoices/${id}/payments`, ...a, headers: { ...a.headers, "idempotency-key": `toggle-pay-${amount}-${id}` }, payload: { methodCode: "cash", amount } });
      assert.equal(r.statusCode, 201, r.body);
    };
    /** سبد با مشتریِ دارای سقف اعتبار کافی و پرداخت ناقص — یعنی نهایی‌سازی‌اش بدهی تازه می‌سازد. */
    const creditCart = async () => {
      const id = await cartAs(a);
      const att = await app.inject({ method: "PATCH", url: `/invoices/${id}/customer`, ...a, payload: { mobile: `0913${String(Date.now()).slice(-7)}` } });
      assert.equal(att.statusCode, 200, att.body);
      await sql`UPDATE sales.customer SET credit_limit=50000000 WHERE id=${att.json().customerId as string}::uuid`.execute(handle.db);
      await pay(id, "300000");
      return id;
    };
    const status = async (id: string) => (await app.inject({ method: "GET", url: `/invoices/${id}`, ...a })).json() as { status: string; settlement?: { dueAmount: string } };

    // ACL: کلید از همان مسیر تنظیمات با مجوز «settings.security» عوض می‌شود؛ صندوق‌دار نمی‌تواند،
    // و حسابدار هم نه — او «settings.manage» دارد ولی «settings.security» نه (اگر مجوز این کلید
    // اشتباهاً settings.manage بود، همین ادعا قرمز می‌شد).
    const denied = await toggle(false, await loginAs(cashier));
    assert.equal(denied.statusCode, 403, denied.body);
    const acctName = `pc_acct_${suffix}`;
    if ((await sql<{ n: number }>`SELECT count(*)::int n FROM identity.app_user WHERE username=${acctName}`.execute(handle.db)).rows[0]!.n === 0) {
      const u = await handle.db.insertInto("identity.app_user").values({ username: acctName, full_name: "حسابدار آزمون", password_hash: await hashSecret(PASSWORD), is_active: true, mobile: null, pin_hash: null, totp_secret: null }).returning("id").executeTakeFirstOrThrow();
      await handle.db.insertInto("identity.user_role").values({ user_id: u.id, role_code: "accountant", branch_id: null }).execute();
    }
    const accountant = await toggle(false, await loginAs(acctName));
    assert.equal(accountant.statusCode, 403, accountant.body);

    // بدهی قبلی، ساخته‌شده وقتی کلید روشن بود (پیش‌فرض سازگار با رفتار قبلی).
    const old = await creditCart();
    const oldCustomer = (await sql<{ c: string }>`SELECT customer_id::text c FROM sales.invoice WHERE id=${old}::uuid`.execute(handle.db)).rows[0]!.c;
    const oldOk = await fin(old, "old");
    assert.equal(oldOk.statusCode, 200, oldOk.body);
    assert.equal(oldOk.json().settlement.dueAmount, "700001");

    const fresh = await creditCart();
    try {
      assert.equal((await toggle(false)).statusCode, 200);
      const blocked = await fin(fresh, "off");
      assert.equal(blocked.statusCode, 409, blocked.body);
      assert.match(blocked.json().error.message as string, /فروش نسیه در تنظیمات خاموش است/);
      assert.equal((await status(fresh)).status, "draft", "رد شدن نهایی‌سازی چیزی را نیمه‌کاره ثبت نکرد");

      // تسویهٔ کامل: مانده صفر، کلید بی‌اثر.
      const cash = await cartAs(a);
      await pay(cash, "1000001");
      const paid = await fin(cash, "cash");
      assert.equal(paid.statusCode, 200, paid.body);
      assert.equal(paid.json().settlement.dueAmount, "0");

      // تخفیف کامل: قابل پرداخت صفر، بدهی‌ای ساخته نمی‌شود.
      const zero = await cartAs(a);
      const lineId = ((await app.inject({ method: "GET", url: `/invoices/${zero}`, ...a })).json().lines as Array<{ id: string }>)[0]!.id;
      const disc = await app.inject({ method: "PATCH", url: `/invoices/${zero}/lines/${lineId}/discount`, ...a, payload: { discountAmount: "1000001", discountReason: "هدیهٔ کامل آزمون" } });
      assert.equal(disc.statusCode, 200, disc.body);
      const free = await fin(zero, "zero");
      assert.equal(free.statusCode, 200, free.body);
      assert.equal(free.json().settlement.payableAmount, "0");

      // بدهی قبلی دست نخورد.
      const before = await status(old);
      assert.equal(before.status, "finalized");
      assert.equal(before.settlement?.dueAmount, "700001");

      // Replay همان نهایی‌سازیِ قطعی (همان کلید) با کلید خاموش، پاسخ ذخیره‌شده را برمی‌گرداند نه ۴۰۹.
      const replay = await fin(old, "old");
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.json().replayed, true);
      assert.equal(replay.json().settlement.dueAmount, "700001");
      // نهایی‌سازی دوباره با کلید تازه هم به نگهبان نسیه نمی‌رسد: فاکتور قطعی همان پاسخ قطعی را
      // می‌گیرد (۲۰۰، همان شماره و همان مانده)، نه ۴۰۹ «نسیه خاموش».
      const again = await fin(old, "old-new-key");
      assert.equal(again.statusCode, 200, again.body);
      assert.equal(again.json().status, "finalized");
      assert.equal(again.json().number, oldOk.json().number);
      assert.equal(again.json().settlement.dueAmount, "700001");

      // وصول واقعی باقی‌ماندهٔ همان بدهی، با کلید خاموش: دریافت از مشتری به حساب بانکی.
      const bank = (await sql<{ id: string }>`SELECT id::text FROM treasury.account
        WHERE kind='bank' AND is_active AND (branch_id IS NULL OR branch_id=${BRANCH}::uuid) ORDER BY id LIMIT 1`.execute(handle.db)).rows[0]!.id;
      const receipt = await app.inject({ method: "POST", url: "/treasury/transactions", ...a,
        headers: { ...a.headers, "idempotency-key": `toggle-receipt-${old}` },
        payload: { branchId: BRANCH, purpose: "customer_receipt", amount: "700001", toAccountId: bank, partyType: "customer", partyId: oldCustomer } });
      assert.equal(receipt.statusCode, 201, receipt.body);
      const credited = await sql<{ amount: string }>`SELECT coalesce(sum(l.credit-l.debit),0)::text amount FROM ledger.journal_line l
        WHERE l.party_type='customer' AND l.party_id=${oldCustomer}::uuid`.execute(handle.db);
      assert.equal(credited.rows[0]!.amount, "700001", "دریافت بدهی مشتری در دفتر نشست، با کلید خاموش");
    } finally {
      assert.equal((await toggle(true)).statusCode, 200);
    }
    // دوباره روشن: همان سبد با همان قواعد قبلی نهایی می‌شود.
    const again = await fin(fresh, "on");
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().settlement.dueAmount, "700001");
  });

  // ── F-115-01: وضعیت قصد پرداخت با شناسهٔ خودش، نه با جمع دریافتی ─────────────

  const intentUrl = (invoiceId: string, key: string, abandon = false) =>
    `/invoices/${invoiceId}/payment-intents/${key}${abandon ? "/abandon" : ""}`;
  const adminId = async () => (await sql<{ id: string }>`SELECT id FROM identity.app_user WHERE username=${`pc_admin_${suffix}`}`.execute(handle.db)).rows[0]!.id;
  const payWith = (sess: Awaited<ReturnType<typeof loginAs>>, invoiceId: string, key: string, methodCode: string, amount: string, refNo?: string) =>
    app.inject({ method: "POST", url: `/invoices/${invoiceId}/payments`, ...sess, headers: { ...sess.headers, "idempotency-key": key },
      payload: { methodCode, amount, ...(refNo === undefined ? {} : { refNo }) } });

  test("قصد پرداخت با شناسه‌اش شناخته می‌شود: پرداخت دیگری با همان مبلغ و روش آن را «ثبت‌شده» نشان نمی‌دهد", async () => {
    const a = await checkoutAdmin();
    const id = await cartAs(a);
    const keyA = crypto.randomUUID(), keyB = crypto.randomUUID(), keyC = crypto.randomUUID();

    const before = await app.inject({ method: "GET", url: intentUrl(id, keyA), ...a });
    assert.equal(before.statusCode, 200, before.body);
    assert.deepEqual(before.json(), { state: "not_found", terminal: false }, "پیدا نشد ≠ ثبت نشد؛ نهایی نیست");

    // B و C: همان مبلغ، شناسهٔ دیگر — B حتی همان روش. جمع دریافتی دقیقاً به اندازهٔ A بالا می‌رود.
    const b = await payWith(a, id, keyB, "card", "100000", "REF-B");
    assert.equal(b.statusCode, 201, b.body);
    const c = await payWith(a, id, keyC, "transfer", "100000", "REF-C");
    assert.equal(c.statusCode, 201, c.body);
    const collided = await app.inject({ method: "GET", url: intentUrl(id, keyA), ...a });
    assert.deepEqual(collided.json(), { state: "not_found", terminal: false }, "B و C هویت A نیستند");

    // A ثبت می‌شود و پاسخش «گم» می‌شود: بررسی وضعیت دقیقاً A را پیدا می‌کند.
    const lost = await payWith(a, id, keyA, "card", "100000", "REF-A");
    assert.equal(lost.statusCode, 201, lost.body);
    const found = await app.inject({ method: "GET", url: intentUrl(id, keyA), ...a });
    assert.equal(found.statusCode, 200, found.body);
    assert.deepEqual(found.json(), { state: "recorded", terminal: true,
      payment: { id: lost.json().paymentId, methodCode: "card", amount: "100000", refNo: "REF-A", status: "succeeded", shiftId: lost.json().invoice.shiftId } });
    assert.notEqual(found.json().payment.id, b.json().paymentId);
    assert.equal((await app.inject({ method: "GET", url: intentUrl(id, keyB), ...a })).json().payment.id, b.json().paymentId);

    // ارسال دوبارهٔ همان قصد با همان شناسه Replay است؛ یک ردیف می‌ماند.
    const replay = await payWith(a, id, keyA, "card", "100000", "REF-A");
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().paymentId, lost.json().paymentId);
    const rowsA = await sql<{ n: number }>`SELECT count(*)::int n FROM treasury.payment WHERE client_event_id=${keyA}`.execute(handle.db);
    assert.equal(rowsA.rows[0]!.n, 1);

    // مرز دسترسی: بی نشست، شعبهٔ دیگر، سبد کس دیگر، شناسهٔ بدشکل، و فاکتور دیگر.
    assert.equal((await app.inject({ method: "GET", url: intentUrl(id, keyA) })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: intentUrl(id, keyA), ...await loginAs(outsider) })).statusCode, 403);
    const notOwner = await app.inject({ method: "GET", url: intentUrl(id, keyA), ...await loginAs(cashier) });
    assert.equal(notOwner.statusCode, 403, notOwner.body);
    assert.equal(notOwner.json().error.code, "draft_owner_mismatch");
    assert.equal((await app.inject({ method: "GET", url: intentUrl(id, "not-a-key"), ...a })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: `/invoices/not-a-uuid/payment-intents/${keyA}`, ...a })).statusCode, 400);
    const other = await cartAs(a);
    // پرداخت فاکتور دیگر از این مسیر پیدا نمی‌شود؛ فقط گفته می‌شود این شناسه مال درخواست
    // دیگری است — و درست است: ارسالش روی این فاکتور `idempotency_key_reused` می‌گیرد.
    assert.deepEqual((await app.inject({ method: "GET", url: intentUrl(other, keyA), ...a })).json(),
      { state: "key_conflict", terminal: true });
    assert.equal((await payWith(a, other, keyA, "card", "100000", "REF-A")).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: `/invoices/${other}/cancel`, ...a, payload: {} })).statusCode, 200);
  });

  test("پرداختِ در راه دیده نمی‌شود و «ثبت نشد» نیست؛ مهر منتظرش می‌ماند و دروغ نمی‌گوید", async () => {
    const a = await checkoutAdmin();
    const actor = await adminId();
    const id = await cartAs(a);
    const shiftId = (await sql<{ shift_id: string }>`SELECT shift_id FROM sales.invoice WHERE id=${id}::uuid`.execute(handle.db)).rows[0]!.shift_id;

    /** همان دو درجی که `runOnce` + `addPaymentIn` در یک تراکنش می‌زنند، با Commit یا Rollback به اختیار آزمون. */
    async function inFlight(key: string, commit: boolean) {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let inserted!: () => void;
      const ready = new Promise<void>((r) => { inserted = r; });
      const done = handle.db.transaction().execute(async (trx) => {
        await sql`SELECT platform.set_actor(${actor}::uuid)`.execute(trx);
        await trx.insertInto("platform.inbox_message").values({ source: "api.invoice.payment", event_id: key,
          payload: JSON.stringify({ actorId: actor, amount: "200000", invoiceId: id, methodCode: "card", refNo: "REF-F", accountId: null }),
          result_ref: null }).execute();
        const p = await trx.insertInto("treasury.payment").values({ invoice_id: id, return_id: null, shift_id: shiftId,
          method_code: "card", direction: "in", amount: "200000", ref_no: "REF-F", status: "succeeded", settled_at: null,
          fee_amount: "0", note: null, client_event_id: key, account_id: null, settlement_id: null }).returning("id").executeTakeFirstOrThrow();
        await trx.updateTable("platform.inbox_message").set({ result_ref: p.id })
          .where("source", "=", "api.invoice.payment").where("event_id", "=", key).execute();
        inserted();
        await gate;
        if (!commit) throw new Error("rollback");
      }).catch((e: unknown) => { if (commit || !(e instanceof Error) || e.message !== "rollback") throw e; });
      await ready;
      return { release, done };
    }
    /** شرطی، نه خوابِ دلخواه: تا وقتی مهر واقعاً پشت قفل همان کلید منتظر است. */
    async function untilBlocked() {
      for (let i = 0; i < 500; i++) {
        const w = await sql<{ n: number }>`SELECT count(*)::int n FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%inbox_message%'`.execute(handle.db);
        if (w.rows[0]!.n > 0) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("مهر پشت قفل نرسید");
    }

    // ۱) در راه و سرانجام Commit: «پیدا نشد» نهایی نیست و مهر «ثبت شد» می‌گوید، نه «رها شد».
    const keyF = crypto.randomUUID();
    const f = await inFlight(keyF, true);
    assert.deepEqual((await app.inject({ method: "GET", url: intentUrl(id, keyF), ...a })).json(), { state: "not_found", terminal: false });
    const sealF = app.inject({ method: "POST", url: intentUrl(id, keyF, true), ...a, payload: {} });
    await untilBlocked();
    f.release(); await f.done;
    const sealedF = await sealF;
    assert.equal(sealedF.statusCode, 200, sealedF.body);
    assert.equal(sealedF.json().state, "recorded");
    assert.equal(sealedF.json().payment.amount, "200000");

    // ۲) در راه و سرانجام Rollback: مهر می‌نشیند و درخواست دیرِ همان قصد هرگز ثبت نمی‌شود.
    const keyG = crypto.randomUUID();
    const g = await inFlight(keyG, false);
    const sealG = app.inject({ method: "POST", url: intentUrl(id, keyG, true), ...a, payload: {} });
    await untilBlocked();
    g.release(); await g.done;
    assert.deepEqual((await sealG).json(), { state: "abandoned", terminal: true });
    const late = await payWith(a, id, keyG, "card", "200000", "REF-F");
    assert.equal(late.statusCode, 409, late.body);
    assert.equal(late.json().error.code, "idempotency_key_reused");
    const rowsG = await sql<{ n: number }>`SELECT count(*)::int n FROM treasury.payment WHERE client_event_id=${keyG}`.execute(handle.db);
    assert.equal(rowsG.rows[0]!.n, 0);
    // مهر Idempotent است و ردّ حسابرسی دارد؛ مهر روی پرداخت ثبت‌شده آن را «رها» نمی‌کند.
    assert.deepEqual((await app.inject({ method: "POST", url: intentUrl(id, keyG, true), ...a, payload: {} })).json(), { state: "abandoned", terminal: true });
    assert.equal((await app.inject({ method: "POST", url: intentUrl(id, keyF, true), ...a, payload: {} })).json().state, "recorded");
    const audit = await sql<{ n: number }>`SELECT count(*)::int n FROM platform.audit_log WHERE action='payment.intent_abandon' AND entity_id=${id}`.execute(handle.db);
    assert.equal(audit.rows[0]!.n, 1);
    assert.equal((await app.inject({ method: "POST", url: intentUrl(id, keyG, true), ...await loginAs(cashier), payload: {} })).statusCode, 403);

    // ۳) هرگز نرسید: همان شناسه دوباره فرستاده می‌شود و یک ردیف می‌سازد.
    const keyH = crypto.randomUUID();
    assert.deepEqual((await app.inject({ method: "GET", url: intentUrl(id, keyH), ...a })).json(), { state: "not_found", terminal: false });
    const retried = await payWith(a, id, keyH, "cash", "100000");
    assert.equal(retried.statusCode, 201, retried.body);
    assert.equal((await payWith(a, id, keyH, "cash", "100000")).statusCode, 200);
    const rowsH = await sql<{ n: number }>`SELECT count(*)::int n FROM treasury.payment WHERE client_event_id=${keyH}`.execute(handle.db);
    assert.equal(rowsH.rows[0]!.n, 1);

    // ۴) فاکتور که دیگر پیش‌نویس نیست، «ثبت نشد» را اثبات می‌کند.
    const keyI = crypto.randomUUID();
    const cash = await payWith(a, id, crypto.randomUUID(), "cash", "1000000");
    assert.equal(cash.statusCode, 201, cash.body);
    const fin = await app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...a, headers: { ...a.headers, "idempotency-key": crypto.randomUUID() }, payload: {} });
    assert.equal(fin.statusCode, 200, fin.body);
    assert.deepEqual((await app.inject({ method: "GET", url: intentUrl(id, keyI), ...a })).json(),
      { state: "invoice_closed", terminal: true, invoiceStatus: "finalized" });
  });

  test("«ثبت شد» از تسویهٔ قطعی سرور: پرداختی که پس از تصویر کلاینت و پیش از نهایی‌سازی نشست دیده می‌شود", async () => {
    const a = await checkoutAdmin();
    const id = await cartAs(a); // ۱٬۰۰۰٬۰۰۱
    const first = await payWith(a, id, crypto.randomUUID(), "cash", "600000");
    const snapshot = first.json().receivedAmount as string; // تصویر S کلاینت
    assert.equal(snapshot, "600000");
    // تب یا دستگاه دیگر: دو پرداخت دیگر روی همان فاکتور.
    assert.equal((await payWith(a, id, crypto.randomUUID(), "card", "400001", "REF-T")).statusCode, 201);
    assert.equal((await payWith(a, id, crypto.randomUUID(), "cash", "20000")).statusCode, 201);
    const fin = await app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...a, headers: { ...a.headers, "idempotency-key": crypto.randomUUID() }, payload: {} });
    assert.equal(fin.statusCode, 200, fin.body);
    assert.deepEqual(fin.json().settlement, { payableAmount: "1000001", paidAmount: "1000001", receivedAmount: "1020001",
      changeAmount: "20000", dueAmount: "0" }, "نه بدهی ۴۰۰٬۰۰۱ که تصویر S می‌گفت");
    // پیش‌نویس تسویه ندارد؛ `null` با صفر یکی نیست.
    const draft = await cartAs(a);
    assert.equal((await app.inject({ method: "GET", url: `/invoices/${draft}`, ...a })).json().settlement, null);
    assert.equal((await app.inject({ method: "POST", url: `/invoices/${draft}/cancel`, ...a, payload: {} })).statusCode, 200);
  });

  test("GET /branches بدون نشست ۴۰۱ می‌دهد", async () => {
    const r = await app.inject({ method: "GET", url: "/branches" });
    assert.equal(r.statusCode, 401);
  });

  test("GET /branches فقط شعبه خودِ کاربر را می‌دهد", async () => {
    const s = await loginAs(cashier);
    const r = await app.inject({ method: "GET", url: "/branches", ...s });
    assert.equal(r.statusCode, 200, r.body);
    const branches = r.json().branches as Array<{ id: string }>;
    assert.equal(branches.length, 1);
    assert.equal(branches[0]!.id, BRANCH);
  });

  test("کاربر شعبه دوم، شعبه اول را نمی‌بیند", async () => {
    const s = await loginAs(outsider);
    const branches = (await app.inject({ method: "GET", url: "/branches", ...s })).json()
      .branches as Array<{ id: string; warehouses: Array<{ id: string }> }>;
    assert.equal(branches.length, 1);
    assert.equal(branches[0]!.id, otherBranchId);
    assert.deepEqual(
      branches[0]!.warehouses.map((w) => w.id),
      [otherWarehouseId],
    );
  });

  test("انبار غیرفعال در فهرست نمی‌آید و kind برمی‌گردد", async () => {
    const s = await loginAs(cashier);
    const branches = (await app.inject({ method: "GET", url: "/branches", ...s })).json()
      .branches as Array<{ warehouses: Array<{ id: string; kind: string; code: string }> }>;
    const whs = branches[0]!.warehouses;
    assert.ok(whs.length > 0, "شعبه باید دست‌کم یک انبار فعال داشته باشد");
    assert.ok(!whs.some((w) => w.code.startsWith("WX-")), "انبار غیرفعال نباید بیاید");
    assert.ok(
      whs.some((w) => w.id === STORE_WH && w.kind === "store"),
      "انبار فروشگاه باید با kind=store بیاید",
    );
  });

  test("کاربر بدون هیچ نقشی، فهرست خالی می‌گیرد نه ۴۰۳", async () => {
    const roleless = `pos_roleless_${suffix}`;
    const hash = await hashSecret(PASSWORD);
    await handle.db
      .insertInto("identity.app_user")
      .values({
        username: roleless,
        full_name: "کاربر بی‌نقش",
        password_hash: hash,
        is_active: true,
        mobile: null,
        pin_hash: null,
        totp_secret: null,
      })
      .execute();
    const s = await loginAs(roleless);
    const r = await app.inject({ method: "GET", url: "/branches", ...s });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().branches, []);
  });

  // ── روش‌های پرداخت ──────────────────────────────────────────────

  test("GET /payment-methods بدون نشست ۴۰۱ می‌دهد", async () => {
    const r = await app.inject({ method: "GET", url: "/payment-methods" });
    assert.equal(r.statusCode, 401);
  });

  test("روش‌های فعال صندوق برمی‌گردند و وصول شاپینو فقط برای سفارش سایت است", async () => {
    const s = await loginAs(cashier);
    const r = await app.inject({ method: "GET", url: "/payment-methods", ...s });
    assert.equal(r.statusCode, 200, r.body);
    const methods = r.json().methods as Array<{
      code: string;
      name: string;
      kind: string;
      requiresRef: boolean;
    }>;

    const active = await sql<{ code: string }>`
      SELECT code FROM treasury.payment_method WHERE is_active ORDER BY code`.execute(handle.db);
    assert.ok(active.rows.some(m => m.code === "shopino"), "روش وصول بازارگاه باید برای سایت فعال باشد");
    assert.deepEqual(methods.map(m => m.code), active.rows.map(m => m.code).filter(code => code !== "shopino"));

    const cash = methods.filter((m) => m.kind === "cash");
    assert.equal(cash.length, 1, "کلاینت باید بتواند روش نقدی را از kind پیدا کند");
    assert.equal(cash[0]!.requiresRef, false);
    assert.ok(cash[0]!.name.length > 0, "نام فارسی لازم است");

    const card = methods.find((m) => m.kind === "card_reader");
    assert.equal(card?.requiresRef, true, "requiresRef از ستون واقعی جدول می‌آید");
  });

  test("روش غیرفعال نمی‌آید و داده داخلی افشا نمی‌شود", async () => {
    const s = await loginAs(cashier);
    await sql`UPDATE treasury.payment_method SET is_active = false WHERE code = 'points'`
      .execute(handle.db);
    const methods = (await app.inject({ method: "GET", url: "/payment-methods", ...s })).json()
      .methods as Array<Record<string, unknown>>;
    assert.ok(!methods.some((m) => m["code"] === "points"));
    for (const m of methods) {
      assert.deepEqual(Object.keys(m).sort(), ["code", "kind", "name", "requiresRef"]);
    }
    await sql`UPDATE treasury.payment_method SET is_active = true WHERE code = 'points'`
      .execute(handle.db);
  });

  test("شناسه‌های پاسخ واقعاً برای فروش کار می‌کنند", async () => {
    const s = await loginAs(cashier);
    const branches = (await app.inject({ method: "GET", url: "/branches", ...s })).json()
      .branches as Array<{ id: string; warehouses: Array<{ id: string; kind: string }> }>;
    const branch = branches[0]!;
    const wh = branch.warehouses.find((w) => w.kind === "store")!;

    await app.inject({
      method: "POST",
      url: "/shifts",
      ...s,
      payload: { branchId: branch.id, openingCash: "0" },
    });
    const inv = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      payload: { branchId: branch.id, warehouseId: wh.id, channel: "pos" },
    });
    assert.equal(inv.statusCode, 201, inv.body);
    assert.ok(cashierId && outsiderId);
  });

  // ── تغییر تعداد ─────────────────────────────────────────────────

  test("تعداد عوض می‌شود و جمع از سرور می‌آید", async () => {
    const { s, invoiceId, body } = await newCart("1");
    assert.equal(body.lines.length, 1);
    const lineId = body.lines[0]!.id;

    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${lineId}`,
      ...s,
      payload: { qty: "3" },
    });
    assert.equal(r.statusCode, 200, r.body);
    const inv = r.json() as {
      netAmount: string;
      payableAmount: string;
      lines: Array<{ qty: string; netAmount: string; unitPrice: string }>;
    };
    assert.equal(inv.lines[0]!.unitPrice, "1000001", "قیمت Snapshot دست‌نخورده می‌ماند");
    assert.equal(inv.lines[0]!.netAmount, "3000003");
    assert.equal(inv.netAmount, "3000003");
    assert.equal(inv.payableAmount, "3000003");
    assert.equal(typeof inv.netAmount, "string", "پول در JSON رشته است");
  });

  /**
   * تغییر قیمت فهرست — از همان مسیری که مدیر واقعاً می‌رود.
   *
   * ⚠️ `UPDATE catalog.price` مستقیم بود و از مهاجرت ۰۳۲ دیگر ممکن
   *    نیست: تاریخچه قیمت تغییرناپذیر است. این نسخه به واقعیت
   *    نزدیک‌تر هم هست — سطر قبلی بسته و سطر تازه باز می‌شود، دقیقاً
   *    همان چیزی که `currentPrice` باید با آن کنار بیاید.
   */
  async function reprice(amount: string): Promise<void> {
    await handle.db.transaction().execute(async (trx) => {
      await sql`SELECT platform.set_actor(${cashierId}::uuid)`.execute(trx);
      await sql`SELECT catalog.set_price(
        ${variationId}::uuid, ${amount}::platform.money)`.execute(trx);
    });
  }

  test("تغییر تعداد قیمت را دوباره از فهرست نمی‌خواند", async () => {
    const { s, invoiceId, body } = await newCart("1");
    const lineId = body.lines[0]!.id;

    // قیمت فهرست بالا می‌رود؛ فاکتور باز نباید تکان بخورد.
    await reprice("7777777");
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${lineId}`,
      ...s,
      payload: { qty: "2" },
    });
    await reprice("1000001");

    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().lines[0].unitPrice, "1000001");
    assert.equal(r.json().netAmount, "2000002");
  });

  test("تعداد صفر رد می‌شود — حذف مسیر خودش را دارد", async () => {
    const { s, invoiceId, body } = await newCart();
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${body.lines[0]!.id}`,
      ...s,
      payload: { qty: "0" },
    });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, "bad_qty");
  });

  test("تعداد اعشاری در صندوق رد می‌شود", async () => {
    const { s, invoiceId, body } = await newCart();
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${body.lines[0]!.id}`,
      ...s,
      payload: { qty: "1.5" },
    });
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, "rule_violation");
    assert.match(r.json().error.message, /عدد صحیح/);
  });

  test("سطر ناموجود ۴۰۴ می‌دهد", async () => {
    const { s, invoiceId } = await newCart();
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/00000000-0000-7000-8000-0000000009ff`,
      ...s,
      payload: { qty: "2" },
    });
    assert.equal(r.statusCode, 404);
    assert.equal(r.json().error.code, "line_not_found");
  });

  test("کاربر شعبه دیگر نمی‌تواند تعداد را عوض کند", async () => {
    const { invoiceId, body } = await newCart();
    const other = await loginAs(outsider);
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${body.lines[0]!.id}`,
      ...other,
      payload: { qty: "2" },
    });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().error.code, "branch_forbidden");
  });

  test("سطر تخفیف‌دار از این مسیر عوض نمی‌شود", async () => {
    const { s, invoiceId, body } = await newCart("2");
    const lineId = body.lines[0]!.id;
    // تخفیف را مستقیم می‌نشانیم: مسیر HTTPاش مجوز جدا دارد و اینجا
    // موضوع، رفتار تغییر تعداد است نه سقف تخفیف.
    await sql`UPDATE sales.invoice_line
                 SET discount_amount = 1000, net_amount = net_amount - 1000
               WHERE id = ${lineId}`.execute(handle.db);
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${lineId}`,
      ...s,
      payload: { qty: "4" },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, "line_price_adjusted");
  });

  test("سطر با قیمت دستی هم از این مسیر عوض نمی‌شود", async () => {
    const { s, invoiceId, body } = await newCart("2");
    const lineId = body.lines[0]!.id;
    await sql`UPDATE sales.invoice_line SET list_price = 1050000 WHERE id = ${lineId}`
      .execute(handle.db);
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${lineId}`,
      ...s,
      payload: { qty: "4" },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, "line_price_adjusted");
  });

  test("پس از نهایی‌سازی، تعداد دیگر عوض نمی‌شود", async () => {
    const { s, invoiceId, body } = await newCart("1");
    const lineId = body.lines[0]!.id;
    await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      payload: { methodCode: "cash", amount: "1000001" },
    });
    const fin = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/finalize`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `fin-${invoiceId}` },
    });
    assert.equal(fin.statusCode, 200, fin.body);

    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${lineId}`,
      ...s,
      payload: { qty: "5" },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, "invoice_not_draft");
  });

  // ── Idempotency ایجاد فاکتور ────────────────────────────────────

  test("همان کلید و همان Payload، همان فاکتور را برمی‌گرداند", async () => {
    const s = await loginAs(cashier);
    const key = `create-${suffix}-1`;
    const payload = { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" };

    const a = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload,
    });
    const b = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload,
    });

    assert.equal(a.statusCode, 201, a.body);
    assert.equal(b.statusCode, 200, b.body);
    assert.equal(a.json().replayed, false);
    assert.equal(b.json().replayed, true);
    assert.equal(a.json().id, b.json().id, "پیش‌نویس دوم ساخته نشد");

    const n = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.invoice WHERE id = ${a.json().id}`.execute(handle.db);
    assert.equal(n.rows[0]!.n, "1");
  });

  test("همان کلید با Payload متفاوت، Conflict می‌دهد", async () => {
    const s = await loginAs(cashier);
    const key = `create-${suffix}-2`;
    await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
    });
    const clash = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "phone" },
    });
    assert.equal(clash.statusCode, 409, clash.body);
    assert.equal(clash.json().error.code, "idempotency_key_reused");
  });

  test("همان کلید از کاربر دیگر، فاکتور کسی را لو نمی‌دهد", async () => {
    const s = await loginAs(cashier);
    const key = `create-${suffix}-3`;
    await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
    });

    const other = await loginAs(outsider);
    const r = await app.inject({
      method: "POST",
      url: "/invoices",
      ...other,
      headers: { ...other.headers, "idempotency-key": key },
      payload: { branchId: otherBranchId, warehouseId: otherWarehouseId, channel: "pos" },
    });
    // یا Conflict (چون actorId در Payload است) یا ۴۰۳/۴۲۲ — ولی هرگز
    // فاکتور شعبه اول.
    assert.notEqual(r.statusCode, 200);
    assert.notEqual(r.statusCode, 201);
  });

  test("دو درخواست هم‌زمان با یک کلید، دو فاکتور نمی‌سازند", async () => {
    const s = await loginAs(cashier);
    const key = `create-${suffix}-race`;
    const payload = { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" };
    const send = () =>
      app.inject({
        method: "POST",
        url: "/invoices",
        ...s,
        headers: { ...s.headers, "idempotency-key": key },
        payload,
      });

    const [a, b] = await Promise.all([send(), send()]);
    const codes = [a.statusCode, b.statusCode].sort();
    assert.ok(
      codes.every((c) => c === 200 || c === 201 || c === 409),
      `وضعیت‌های غیرمنتظره: ${codes.join(",")}`,
    );
    assert.ok(
      codes.every((c) => c < 500),
      "هیچ‌کدام نباید خطای سرور بدهد",
    );

    // Payload هر دو یکسان است؛ پس ۴۰۹ فقط می‌تواند «هنوز در جریان»
    // باشد. «کلید برای درخواست دیگری استفاده شده» اینجا یعنی مقایسه
    // Payload دو درخواست یکسان را متفاوت دیده — باگ، نه مسابقه.
    for (const r of [a, b]) {
      if (r.statusCode === 409) {
        assert.equal(r.json().error.code, "idempotency_in_flight", `کد غیرمنتظره: ${r.body}`);
      }
    }

    const rows = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM platform.inbox_message
       WHERE source = 'api.invoice.create' AND event_id = ${key}`.execute(handle.db);
    assert.equal(rows.rows[0]!.n, "1", "فقط یک رکورد Inbox");

    const ids = new Set(
      [a, b].filter((r) => r.statusCode < 300).map((r) => r.json().id as string),
    );
    assert.equal(ids.size, 1, "هر دو پاسخ موفق باید همان فاکتور باشند");
  });

  test("بدون کلید، رفتار قبلی دست‌نخورده می‌ماند", async () => {
    const s = await loginAs(cashier);
    const payload = { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" };
    const a = await app.inject({ method: "POST", url: "/invoices", ...s, payload });
    const b = await app.inject({ method: "POST", url: "/invoices", ...s, payload });
    assert.equal(a.statusCode, 201);
    assert.equal(b.statusCode, 201);
    assert.notEqual(a.json().id, b.json().id);
  });

  // ── خلاصه روز ───────────────────────────────────────────────────

  test("خلاصه روز به مجوز نیاز دارد و دسترسی صندوق‌دار فقط روز کاری جاری است", async () => {
    const dates = await sql<{ today: string; yesterday: string; tomorrow: string }>`
      SELECT platform.business_date()::text AS today,
        (platform.business_date()-1)::text AS yesterday,
        (platform.business_date()+1)::text AS tomorrow`.execute(handle.db);
    const { today, yesterday, tomorrow } = dates.rows[0]!;
    for (const date of [undefined, today, yesterday, tomorrow]) {
      const url = `/reports/daily?branchId=${BRANCH}${date ? `&date=${date}` : ""}`;
      const blocked = await app.inject({ method: "GET", url, ...await loginAs(marketing) });
      assert.equal(blocked.statusCode, 403, blocked.body);
      const cash = await app.inject({ method: "GET", url, ...await loginAs(cashier) });
      assert.equal(cash.statusCode, !date || date === today ? 200 : 403, cash.body);
      const report = await app.inject({ method: "GET", url, ...await loginAs(supervisor) });
      assert.equal(report.statusCode, 200, report.body);
      assert.equal(report.json().businessDate, date ?? today);
    }
  });

  test("صندوق‌دار فروش و دریافتی را می‌بیند، ولی سود را نه", async () => {
    // `cost.view` طبق `040_reference.sql` فقط حسابدار و مدیر دارند.
    // ولی «چقدر پول در کشوست» را صندوق‌دار آخر شب لازم دارد، پس کل
    // مسیر ۴۰۳ نمی‌شود.
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: `/reports/daily?branchId=${BRANCH}`,
      ...s,
    });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.equal(typeof body.salesAmount, "string", "پول در JSON رشته است");
    assert.equal(typeof body.receivedAmount, "string");
    assert.equal(body.profitAmount, null, "سود بدون cost.view دیده نمی‌شود");
  });

  test("`businessDate` یک تاریخ است، نه یک timestamp", async () => {
    // درایور ستون `date` را به `Date` جاوااسکریپت تبدیل می‌کند و
    // `JSON.stringify` آن را «…T۰۰:۰۰:۰۰.۰۰۰Z» می‌نویسد. دو اثر
    // بی‌صدا داشت: داشبورد برچسب زشت نشان می‌داد، و مقایسه «آیا این
    // دوره مالِ امروز است؟» هیچ‌وقت برابر نمی‌شد — یعنی دکمه «بستن
    // دوره» برای دوره **امروز** هم ظاهر می‌شد، و بستنش هر فروش بعدیِ
    // همان روز را رد می‌کرد.
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: `/reports/daily?branchId=${BRANCH}`,
      ...s,
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.match(
      r.json().businessDate as string,
      /^\d{4}-\d{2}-\d{2}$/,
      "باید دقیقاً YYYY-MM-DD باشد",
    );
  });

  test("سود `null` است، نه صفر", async () => {
    // صفر یک ادعای مالی است («امروز سودی نبود»)؛ «اجازه نداری» ادعای
    // دیگری است. یکی‌کردنشان یعنی صندوق‌دار فکر کند فروشگاه ضرر کرده.
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: `/reports/daily?branchId=${BRANCH}`,
      ...s,
    });
    assert.notEqual(r.json().profitAmount, "0");
    assert.equal(r.json().profitAmount, null);
  });

  test("خلاصه روز شعبه دیگر ۴۰۳ می‌گیرد", async () => {
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: `/reports/daily?branchId=${otherBranchId}`,
      ...s,
    });
    assert.equal(r.statusCode, 403, r.body);
  });

  test("تاریخ نامعتبر رد می‌شود", async () => {
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: `/reports/daily?branchId=${BRANCH}&date=دیروز`,
      ...s,
    });
    assert.equal(r.statusCode, 400, r.body);
  });

  test("تاریخِ خوش‌شکل ولی ناموجود ۴۰۰ می‌گیرد، نه ۵۰۰", async () => {
    // الگوی `\d{4}-\d{2}-\d{2}` این‌ها را رد نمی‌کرد و رشته تا
    // `::date` در SQL می‌رفت. آنجا SQLSTATE 22008 می‌گرفت که در
    // `errors.ts` نگاشتی ندارد — پس یک **ورودی نامعتبر کاربر** به‌شکل
    // «خطای داخلی» گزارش می‌شد. همان الگویی که پیش‌تر برای محدودیت نرخ
    // و P0001 اصلاح شد: دفاعی که شبیه خرابی سرور باشد، خاموش است.
    const s = await loginAs(cashier);
    for (const date of ["2026-13-45", "2026-02-30", "2026-00-10", "2025-02-29"]) {
      const r = await app.inject({
        method: "GET",
        url: `/reports/daily?branchId=${BRANCH}&date=${date}`,
        ...s,
      });
      assert.equal(r.statusCode, 400, `${date} → ${r.body}`);
      assert.equal(r.json().error.code, "invalid_input", date);
    }
  });

  test("۲۹ فوریه سال کبیسه یک تاریخ معتبر است", async () => {
    // سخت‌گیری نباید به قیمت ردکردن یک روز واقعی تمام شود.
    const s = await loginAs(supervisor);
    const r = await app.inject({
      method: "GET",
      url: `/reports/daily?branchId=${BRANCH}&date=2024-02-29`,
      ...s,
    });
    assert.equal(r.statusCode, 200, r.body);
  });

  test("بدون نشست، خلاصه روز بیرون نمی‌رود", async () => {
    const r = await app.inject({ method: "GET", url: `/reports/daily?branchId=${BRANCH}` });
    assert.equal(r.statusCode, 401);
  });

  test("تخفیف کل روی مانده، حفظ تخفیف قبلی و تکرار درخواست", async () => {
    const { s, invoiceId, body } = await newCart("2");
    const prior = await app.inject({
      method: "PATCH", url: `/invoices/${invoiceId}/lines/${body.lines[0]!.id}/discount`, ...s,
      payload: { discountAmount: "1000", discountReason: "تخفیف قلم" },
    });
    assert.equal(prior.statusCode, 200, prior.body);
    const old = prior.json().lines[0];
    const post = (amount: string) => app.inject({
      method: "PATCH", url: `/invoices/${invoiceId}/cart-discount`, ...s,
      payload: { amount, reason: "تخفیف کل", expected: [
        { id: old.id, net: old.netAmount, discount: old.discountAmount, qty: old.qty },
      ] },
    });
    const denied = await post("1900000");
    assert.ok([403, 428].includes(denied.statusCode), denied.body);
    const applied = await post("9000");
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(applied.json().discountAmount, "10000");
    assert.equal(applied.json().netAmount, "1990002");
    const retry = await post("9000");
    assert.equal(retry.statusCode, 409, retry.body);
    assert.equal(retry.json().error.code, "cart_changed");
  });

  test("تخفیف کل با ریال باقیمانده دقیق روی دو قلم تقسیم می‌شود", async () => {
    const { s, invoiceId } = await newCart("1");
    const added = await app.inject({ method: "POST", url: `/invoices/${invoiceId}/lines`, ...s,
      payload: { barcode: BARCODE, qty: "2" } });
    assert.equal(added.statusCode, 201, added.body);
    const lines = added.json().lines as { id: string; qty: string; netAmount: string; discountAmount: string }[];
    assert.equal(lines.length, 2);
    const result = await app.inject({ method: "PATCH", url: `/invoices/${invoiceId}/cart-discount`, ...s,
      payload: { amount: "10001", expected: lines.map(l => ({id:l.id, qty:l.qty, net:l.netAmount, discount:l.discountAmount})) } });
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json().lines.map((l: {discountAmount:string}) => l.discountAmount), ["3334", "6667"]);
    assert.equal(result.json().discountAmount, "10001");
  });

  // ── تخفیف روی سطر موجود ─────────────────────────────────────────

  test("تخفیف روی سطر موجود، Snapshot قیمت را دست نمی‌زند", async () => {
    // تنها راه دیگر حذف و افزودن دوباره بود — و آن قیمت را از
    // catalog.price دوباره می‌خواند.
    const { s, invoiceId, body } = await newCart("2");
    const lineId = body.lines[0]!.id;

    // قیمت فهرست را عوض می‌کنیم: اگر تخفیف باعث بازقیمت‌گذاری شود،
    // ادعای بعدی می‌شکند.
    await reprice("9999999");

    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${lineId}/discount`,
      ...s,
      payload: { discountAmount: "100000", discountReason: "مشتری قدیمی" },
    });

    await reprice("1000001");

    assert.equal(r.statusCode, 200, r.body);
    const line = (r.json().lines as Array<Record<string, string>>)[0]!;
    assert.equal(line.unitPrice, "1000001", "قیمت لحظه فروش دست‌نخورده");
    assert.equal(line.discountAmount, "100000");
    assert.equal(line.netAmount, "1900002", "۲×۱۰۰۰۰۰۱ منهای تخفیف");
    assert.equal(r.json().netAmount, "1900002", "جمع فاکتور بازساخته شد");
  });

  test("تخفیف بیشتر از مبلغ قلم، همان خطای مسیر افزودن قلم را می‌دهد", async () => {
    // ادعای واقعی این تست «۴۲۲» نیست، «**همان**» است: هر دو مسیر از
    // یک دروازه رد می‌شوند، پس باید یک کد بدهند. اگر روزی از هم جدا
    // شوند، اینجا قرمز می‌شود.
    const { s, invoiceId, body } = await newCart("1");
    const lineId = body.lines[0]!.id;

    const viaPatch = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${lineId}/discount`,
      ...s,
      payload: { discountAmount: "99999999" },
    });
    const viaAdd = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/lines`,
      ...s,
      payload: { barcode: BARCODE, qty: "1", discountAmount: "99999999" },
    });

    assert.equal(viaPatch.statusCode, 422, viaPatch.body);
    assert.equal(viaPatch.json().error.code, "discount_exceeds_line");
    assert.equal(viaAdd.statusCode, viaPatch.statusCode, "دو مسیر، یک کد وضعیت");
    assert.equal(viaAdd.json().error.code, viaPatch.json().error.code, "دو مسیر، یک کد خطا");

    // لایه دوم هم سر جایش است: نگهبان دیتابیس مستقیماً هم رد می‌کند.
    await assert.rejects(
      sql`SELECT sales.set_line_discount(${invoiceId}::uuid, ${lineId}::uuid, 99999999)`.execute(
        handle.db,
      ),
    );
  });

  test("سطری که در این فاکتور نیست رد می‌شود", async () => {
    const { s, invoiceId } = await newCart("1");
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/00000000-0000-7000-8000-0000000009ff/discount`,
      ...s,
      payload: { discountAmount: "1000" },
    });
    assert.equal(r.statusCode, 404, r.body);
    assert.equal(r.json().error.code, "line_not_found");
  });

  test("تخفیف بالای سقف صندوق‌دار، تأیید می‌خواهد نه رد خاموش", async () => {
    // همان نردبان `sale.discount` → `sale.discount_high` که مسیر
    // افزودن قلم دارد — چون هر دو از یک دروازه رد می‌شوند.
    const { s, invoiceId, body } = await newCart("1");
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${body.lines[0]!.id}/discount`,
      ...s,
      payload: { discountAmount: "900000" },
    });
    assert.ok(r.statusCode === 403 || r.statusCode === 428, `کد غیرمنتظره: ${r.body}`);
  });

  test("تخفیف روی فاکتور شعبه دیگر ممکن نیست", async () => {
    const { invoiceId, body } = await newCart("1");
    const other = await loginAs(outsider);
    const r = await app.inject({
      method: "PATCH",
      url: `/invoices/${invoiceId}/lines/${body.lines[0]!.id}/discount`,
      ...other,
      payload: { discountAmount: "1000" },
    });
    assert.equal(r.statusCode, 403, r.body);
  });

  // ── یافتن فاکتور از روی شماره رسید ──────────────────────────────

  test("دامنه شعبه به‌تنهایی اجازه خواندن فاکتور یا اقلام مرجوعی نمی‌دهد", async () => {
    const { invoiceId, s: cash } = await newCart("1");
    const paid = await app.inject({ method: "POST", url: `/invoices/${invoiceId}/payments`, ...cash,
      payload: { methodCode: "cash", amount: "1000001" } });
    assert.equal(paid.statusCode, 201, paid.body);
    const posted = await app.inject({ method: "POST", url: `/invoices/${invoiceId}/finalize`, ...cash });
    assert.equal(posted.statusCode, 200, posted.body);
    const lookup = `/invoices/lookup?number=${encodeURIComponent(posted.json().number as string)}&branchId=${BRANCH}`;
    // «مرجوعی‌های امروز» همان مجوز صفحهٔ مرجوعی را دارد: انباردار و بازاریاب نه، مرجوعی‌خوان بله، و تأییدِ معلق نه.
    const paths = [`/invoices/${invoiceId}`, `/invoices/${invoiceId}/returnable`, lookup, "/returns/today"];
    for (const username of [warehouse, marketing]) {
      const s = await loginAs(username);
      for (const url of [
        ...paths,
        `/invoices/lookup?number=UNKNOWN-${suffix}&branchId=${BRANCH}`,
        "/invoices/00000000-0000-7000-8000-999999999999",
        "/invoices/00000000-0000-7000-8000-999999999999/returnable",
      ]) {
        const r = await app.inject({ method: "GET", url, ...s });
        assert.equal(r.statusCode, 403, `${username}: ${url}: ${r.body}`);
      }
    }
    const allowed = await app.inject({ method: "GET", url: `/invoices/${invoiceId}`, ...await loginAs(cashier) });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.json().id, invoiceId);
    for (const url of paths) {
      const reader = await app.inject({ method: "GET", url, ...await loginAs(returnReader) });
      assert.equal(reader.statusCode, 200, reader.body);
    }
    await sql`UPDATE identity.permission_rule SET needs_approval_from='admin'
      WHERE role_code=${returnRole} AND operation='return.same_day'`.execute(handle.db);
    try {
      for (const url of paths) {
        const pending = await app.inject({ method: "GET", url, ...await loginAs(returnReader) });
        assert.equal(pending.statusCode, 403, pending.body);
      }
    } finally {
      await sql`UPDATE identity.permission_rule SET needs_approval_from=NULL
        WHERE role_code=${returnRole} AND operation='return.same_day'`.execute(handle.db);
    }
  });

  test("فاکتور نهایی‌شده از روی شماره رسید پیدا می‌شود", async () => {
    // مرجوعی از روی رسیدِ دست مشتری شروع می‌شود و روی آن شماره چاپ
    // شده، نه UUID.
    const { s, invoiceId } = await newCart("1");
    await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      payload: { methodCode: "cash", amount: "1000001" },
    });
    const done = await app.inject({ method: "POST", url: `/invoices/${invoiceId}/finalize`, ...s });
    assert.equal(done.statusCode, 200, done.body);
    const number = done.json().number as string;
    assert.ok(number, "شماره تخصیص یافت");

    const found = await app.inject({
      method: "GET",
      url: `/invoices/lookup?number=${encodeURIComponent(number)}&branchId=${BRANCH}`,
      ...s,
    });
    assert.equal(found.statusCode, 200, found.body);
    assert.equal(found.json().id, invoiceId, "همان فاکتور");
    assert.equal(found.json().receivedAmount, "1000001", "دریافتی هم می‌آید");
  });

  test("مسیر lookup را مسیریاب شناسه نمی‌خواند", async () => {
    // این چیزی است که با یک جابه‌جایی بی‌ربط در همین فایل می‌شکند:
    // اگر `/invoices/:id` زودتر ثبت شود، «lookup» یک شناسه نامعتبر
    // حساب می‌شود و ۴۰۰ می‌گیرد نه ۴۰۴.
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: `/invoices/lookup?number=NOPE-${suffix}&branchId=${BRANCH}`,
      ...s,
    });
    assert.equal(r.statusCode, 404, r.body);
    assert.equal(r.json().error.code, "invoice_not_found");
  });

  test("رسید شعبه دیگر پیدا نمی‌شود", async () => {
    // شماره در سطح شعبه یکتاست، نه سراسری. بدون دامنه، صندوق‌دار
    // شعبه A رسید شعبه B را می‌دید.
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: `/invoices/lookup?number=F-1405-000001&branchId=${otherBranchId}`,
      ...s,
    });
    assert.equal(r.statusCode, 403, r.body);
  });

  test("بدون نشست، جست‌وجوی رسید کار نمی‌کند", async () => {
    const r = await app.inject({
      method: "GET",
      url: `/invoices/lookup?number=X&branchId=${BRANCH}`,
    });
    assert.equal(r.statusCode, 401);
  });

  // ── علت‌های مرجوعی ──────────────────────────────────────────────

  test("صندوق‌دار علت‌های مرجوعی را با برچسب فارسی می‌گیرد", async () => {
    // از راه `GET /settings` ممکن نبود: آن `settings.view` می‌خواهد و
    // صندوق‌دار ندارد. تنها راه دیگر نوشتن فهرست در کد بود.
    const s = await loginAs(cashier);
    const r = await app.inject({ method: "GET", url: "/return-reasons", ...s });
    assert.equal(r.statusCode, 200, r.body);

    const reasons = r.json().reasons as Array<{ code: string; label: string }>;
    assert.ok(reasons.length > 0, "فهرست خالی نیست");
    for (const x of reasons) {
      assert.deepEqual(Object.keys(x).sort(), ["code", "label"], "فقط کد و برچسب بیرون می‌رود");
    }

    const small = reasons.find((x) => x.code === "size_small");
    assert.ok(small, "کد نمونه هست");
    assert.equal(small.label, "سایز کوچک بود", "برچسب فارسی، نه خودِ کد");
  });

  test("علتی که در فهرست مجاز نیست بیرون نمی‌رود", async () => {
    // `options` برچسب همه کدهای شناخته‌شده را دارد، ولی `value` فهرست
    // مجازهاست. نشان‌دادن علتی که سرور بعداً ردش می‌کند، بدتر از
    // ندیدنش است.
    const s = await loginAs(cashier);
    const r = await app.inject({ method: "GET", url: "/return-reasons", ...s });
    const codes = (r.json().reasons as Array<{ code: string }>).map((x) => x.code);
    assert.ok(codes.includes("size_small"));
    assert.ok(!codes.includes("late_delivery"), "برچسب دارد ولی مجاز نیست");
  });

  test("بدون نشست، علت‌ها بیرون نمی‌روند", async () => {
    const r = await app.inject({ method: "GET", url: "/return-reasons" });
    assert.equal(r.statusCode, 401, r.body);
  });

  // ── دریافتی روی خودِ فاکتور ──────────────────────────────────────

  test("GET فاکتور، دریافتی تا این لحظه را هم می‌دهد", async () => {
    // بدون این میدان، صندوقی که وسط فروش Reload شده هیچ راهی نداشت
    // بفهمد مشتری قبلاً بخشی از پول را داده — سبد را با «دریافتی
    // صفر» بازمی‌ساخت و همان مبلغ دوباره گرفته می‌شد.
    const { s, invoiceId } = await newCart("2");

    const before = await app.inject({ method: "GET", url: `/invoices/${invoiceId}`, ...s });
    assert.equal(before.statusCode, 200, before.body);
    assert.equal(before.json().receivedAmount, "0");
    assert.equal(typeof before.json().receivedAmount, "string", "پول در JSON رشته است");

    await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      payload: { methodCode: "cash", amount: "700000" },
    });

    const after = await app.inject({ method: "GET", url: `/invoices/${invoiceId}`, ...s });
    assert.equal(after.json().receivedAmount, "700000");
    // `paidAmount` روی پیش‌نویس عمداً صفر می‌ماند — آن ستون را
    // finalize_invoice می‌نویسد. دو عدد، دو معنا.
    assert.equal(after.json().paidAmount, "0", "paidAmount روی پیش‌نویس دست‌نخورده");
  });

  test("دریافتی فاکتور، جمع چند پرداخت است", async () => {
    const { s, invoiceId } = await newCart("2");
    for (const amount of ["300000", "400000"]) {
      await app.inject({
        method: "POST",
        url: `/invoices/${invoiceId}/payments`,
        ...s,
        payload: { methodCode: "cash", amount },
      });
    }
    const r = await app.inject({ method: "GET", url: `/invoices/${invoiceId}`, ...s });
    assert.equal(r.json().receivedAmount, "700000");
  });

  // ── پرداخت Idempotent ───────────────────────────────────────────

  test("Retry پرداخت همان paymentId را Replay می‌کند و پول دوباره ثبت نمی‌شود", async () => {
    const { s, invoiceId } = await newCart("1");
    const key = `pay-${suffix}-${invoiceId}`;
    const payload = { methodCode: "cash", amount: "1000001" };

    const a = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload,
    });
    const b = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload,
    });

    assert.equal(a.statusCode, 201, a.body);
    assert.equal(b.statusCode, 200, b.body);
    assert.equal(a.json().replayed, false);
    assert.equal(b.json().replayed, true);
    assert.equal(a.json().paymentId, b.json().paymentId, "همان paymentId");
    assert.equal(b.json().receivedAmount, "1000001", "پول دوبار شمرده نشد");

    const n = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM treasury.payment WHERE invoice_id = ${invoiceId}::uuid`
      .execute(handle.db);
    assert.equal(n.rows[0]!.n, "1", "فقط یک ردیف پرداخت");
  });

  test("پاسخ پرداخت، نمای فعلی سرور را حمل می‌کند", async () => {
    const { s, invoiceId } = await newCart("2");
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `pay2-${suffix}-${invoiceId}` },
      payload: { methodCode: "cash", amount: "500000" },
    });
    assert.equal(r.statusCode, 201, r.body);
    const out = r.json() as {
      paymentId: string;
      replayed: boolean;
      receivedAmount: string;
      invoice: { payableAmount: string; paidAmount: string };
    };
    assert.ok(out.paymentId);
    assert.equal(out.invoice.payableAmount, "2000002");
    assert.equal(out.receivedAmount, "500000", "دریافتی تا این لحظه");
    assert.equal(out.invoice.paidAmount, "0", "paid_amount را finalize می‌نویسد، نه پرداخت");
    assert.equal(typeof out.receivedAmount, "string");
  });

  test("همان کلید پرداخت با مبلغ متفاوت، Conflict می‌دهد نه پرداخت دوم", async () => {
    const { s, invoiceId } = await newCart("1");
    const key = `pay3-${suffix}-${invoiceId}`;
    await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { methodCode: "cash", amount: "400000" },
    });
    const clash = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { methodCode: "cash", amount: "900000" },
    });
    assert.equal(clash.statusCode, 409, clash.body);
    assert.equal(clash.json().error.code, "idempotency_key_reused");

    const paid = await sql<{ t: string }>`
      SELECT coalesce(sum(amount),0)::text AS t FROM treasury.payment
       WHERE invoice_id = ${invoiceId}::uuid`.execute(handle.db);
    assert.equal(paid.rows[0]!.t, "400000", "مبلغ دوم ثبت نشد");
  });

  test("کلید یکسان روی فاکتور دیگر هم Conflict است، نه پرداخت جابه‌جا", async () => {
    const first = await newCart("1");
    const second = await newCart("1");
    const key = `pay4-${suffix}`;
    await app.inject({
      method: "POST",
      url: `/invoices/${first.invoiceId}/payments`,
      ...first.s,
      headers: { ...first.s.headers, "idempotency-key": key },
      payload: { methodCode: "cash", amount: "100000" },
    });
    const clash = await app.inject({
      method: "POST",
      url: `/invoices/${second.invoiceId}/payments`,
      ...second.s,
      headers: { ...second.s.headers, "idempotency-key": key },
      payload: { methodCode: "cash", amount: "100000" },
    });
    assert.equal(clash.statusCode, 409, clash.body);
    assert.equal(clash.json().error.code, "idempotency_key_reused");
  });

  test("دو پرداخت هم‌زمان با یک کلید، پول را دو بار ثبت نمی‌کنند", async () => {
    const { s, invoiceId } = await newCart("1");
    const key = `pay5-${suffix}-${invoiceId}`;
    const send = () =>
      app.inject({
        method: "POST",
        url: `/invoices/${invoiceId}/payments`,
        ...s,
        headers: { ...s.headers, "idempotency-key": key },
        payload: { methodCode: "cash", amount: "300000" },
      });

    const [a, b] = await Promise.all([send(), send()]);
    assert.ok(a.statusCode < 500 && b.statusCode < 500, "هیچ‌کدام خطای سرور نمی‌دهد");
    for (const r of [a, b]) {
      if (r.statusCode >= 300) {
        // `idempotency_key_reused` عمداً در این فهرست **نیست**: هر دو
        // درخواست Payload یکسان دارند، پس اگر سرور بگوید «کلید برای
        // درخواست دیگری استفاده شده»، یعنی نرمال‌سازی Payload خراب
        // است — یک باگ، نه یک نتیجه مشروعِ مسابقه.
        assert.ok(
          ["idempotency_in_flight", "duplicate_client_event"].includes(
            r.json().error.code as string,
          ),
          `کد غیرمنتظره: ${r.body}`,
        );
      }
    }

    const paid = await sql<{ t: string }>`
      SELECT coalesce(sum(amount),0)::text AS t FROM treasury.payment
       WHERE invoice_id = ${invoiceId}::uuid`.execute(handle.db);
    assert.equal(paid.rows[0]!.t, "300000", "پول دقیقاً یک بار ثبت شد");
  });

  test("پرداخت تکراری با کلید رویدادِ از پیش مصرف‌شده، ۴۰۹ می‌دهد نه ۵۰۰", async () => {
    // کلید یکسان روی دو منبع مختلف: Inbox جلویش را نمی‌گیرد، ولی قید
    // یکتایی treasury.payment می‌گیرد. باید ۴۰۹ باشد، نه خطای سرور.
    const { s, invoiceId } = await newCart("1");
    const key = `pay6-${suffix}`;
    const first = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { methodCode: "cash", amount: "200000" },
    });
    assert.equal(first.statusCode, 201, first.body);

    // ردّ Inbox را پاک می‌کنیم تا فقط قید دیتابیس بماند.
    await sql`DELETE FROM platform.inbox_message
               WHERE source = 'api.invoice.payment' AND event_id = ${key}`.execute(handle.db);

    const again = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { methodCode: "cash", amount: "200000" },
    });
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(again.json().error.code, "duplicate_client_event");
  });

  // ── اسکن با ادغام سمت سرور ──────────────────────────────────────

  test("اسکن دوباره همان بارکد، تعداد همان سطر را بالا می‌برد", async () => {
    const s = await loginAs(cashier);
    const inv = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
    });
    const invoiceId = inv.json().id as string;

    const a = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: BARCODE },
    });
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(a.json().invoice.lines.length, 1);
    assert.equal(a.json().invoice.lines[0].qty, "1.000");

    const b = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: BARCODE },
    });
    assert.equal(b.statusCode, 200, b.body);
    const invB = b.json().invoice as {
      netAmount: string;
      lines: Array<{ id: string; qty: string; netAmount: string }>;
    };
    assert.equal(invB.lines.length, 1, "سطر دوم ساخته نشد");
    assert.equal(invB.lines[0]!.qty, "2.000");
    assert.equal(invB.lines[0]!.id, a.json().invoice.lines[0].id, "همان سطر");
    assert.equal(invB.netAmount, "2000002");
  });

  test("POST /lines هنوز ادغام نمی‌کند — رفتار قبلی نشکست", async () => {
    const { s, invoiceId } = await newCart("1");
    const again = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/lines`,
      ...s,
      payload: { barcode: BARCODE, qty: "1" },
    });
    assert.equal(again.statusCode, 201, again.body);
    assert.equal(again.json().lines.length, 2, "مسیر افزودن قلم باید سطر تازه بسازد");
  });

  test("اسکن با تعداد بیشتر از یک", async () => {
    const s = await loginAs(cashier);
    const invoiceId = (
      await app.inject({
        method: "POST",
        url: "/invoices",
        ...s,
        payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
      })
    ).json().id as string;
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: BARCODE, qty: "3" },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().invoice.lines[0].qty, "3.000");
    assert.equal(r.json().invoice.netAmount, "3000003");
  });

  test("سطری که قیمتش با قیمت‌گذاری امروز یکی نیست، ادغام نمی‌شود", async () => {
    /**
     * ⚠️ این تست تا مهاجرت ۰۳۲ ناهمخوانیِ قیمت را با عوض‌کردن
     *    `catalog.price` می‌ساخت. آن راه دیگر وجود ندارد — و مهم‌تر،
     *    **هرگز واقعی نبود**: قیمت را با `UPDATE` عوض می‌کرد، پس
     *    `valid_from` سطر سرِ جای قدیمش می‌ماند و خوانشِ «در لحظه
     *    occurred_at» مبلغِ تازه را برمی‌گرداند. یعنی تاریخچه بازنویسی
     *    می‌شد.
     *
     *    با تاریخچه تغییرناپذیر، تغییر قیمتِ امروز روی فاکتوری که
     *    دیروز (یا یک ساعت پیش) باز شده اثر ندارد — و این دقیقاً همان
     *    چیزی است که `scanIn` می‌خواست: «ادغام یعنی بازقیمت‌گذاری
     *    بی‌صدای چیزی که مشتری قبلاً دیده».
     *
     *    پس ناهمخوانی از راه واقعی‌اش ساخته می‌شود: **قیمت دستی**.
     *    سرپرست `sale.price_override` دارد؛ صندوق‌دار ندارد.
     */
    // صندوق‌دار سبد را باز می‌کند (شیفت مالِ اوست)، سرپرست فقط سطرِ
    // قیمت‌دستی را می‌زند — همان کاری که در مغازه واقعاً می‌شود.
    const s = await loginAs(cashier);
    const sup = await loginAs(supervisor);
    const opened = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
    });
    assert.equal(opened.statusCode, 201, opened.body);
    const invoiceId = opened.json().id as string;

    // سطر اول با قیمت دستی — زیر قیمت فهرست
    const manual = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/lines`,
      ...sup,
      payload: {
        barcode: BARCODE,
        qty: "1",
        unitPrice: "900000",
        priceOverrideReason: "توافق با مشتری",
      },
    });
    assert.equal(manual.statusCode, 201, manual.body);
    assert.equal(manual.json().lines[0].unitPrice, "900000");

    // اسکن بعدی قیمت فهرست را می‌گیرد، پس نباید داخل سطر دستی برود
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: BARCODE },
    });

    assert.equal(r.statusCode, 200, r.body);
    const lines = r.json().invoice.lines as Array<{ unitPrice: string }>;
    assert.equal(lines.length, 2, "بازقیمت‌گذاری بی‌صدا رخ نداد");
    assert.deepEqual(
      lines.map((l) => l.unitPrice).sort(),
      ["1000001", "900000"],
      "هر سطر قیمت خودش را نگه داشت",
    );
  });

  test("مدیر پیش‌نویس صندوق‌دار را در همان شعبه ویرایش و با دلیل از فهرست حذف می‌کند", async () => {
    const username = `archive_admin_${suffix}`;
    const user = await handle.db.insertInto("identity.app_user").values({username,full_name:"مدیر آزمون",password_hash:await hashSecret(PASSWORD),
      is_active:true,mobile:null,pin_hash:null,totp_secret:null}).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({user_id:user.id,role_code:"admin",branch_id:BRANCH}).execute();
    const admin = await loginAs(username);
    const draft = await newCart();
    const path = `/invoices/${draft.invoiceId}`;
    const request = {method:"POST" as const,url:`${path}/scan`,...admin,headers:{...admin.headers,"idempotency-key":crypto.randomUUID()},payload:{barcode:BARCODE}};
    const first = await app.inject(request);
    const retry = await app.inject(request);
    assert.equal(first.statusCode,200,first.body);
    assert.equal(retry.json().replayed,true);
    assert.equal(Number(retry.json().invoice.lines[0].qty),2);
    const removed = await app.inject({method:"DELETE",url:`${path}/lines/${draft.body.lines[0]!.id}`,...admin});
    assert.equal(removed.statusCode,200,removed.body);
    const archive = {method:"POST" as const,url:`${path}/cancel`,...admin,payload:{reason:"پیش‌نویس تکراری",archive:true}};
    const denied = await app.inject({...archive,...await loginAs(outsider)});
    assert.equal(denied.statusCode,403);
    for (let i=0;i<2;i++) {
      const response=await app.inject(archive);
      assert.equal(response.statusCode,200,response.body);
    }
    const overview = await app.inject({method:"GET",url:`${path}/overview`,...admin});
    assert.equal(overview.json().invoice.status,"cancelled");
    const list = await app.inject({method:"GET",url:"/invoices?status=cancelled",...admin});
    assert.equal(list.statusCode,200,list.body);
    assert.ok(!list.json().rows.some((r:{id:string})=>r.id===draft.invoiceId));
    const recorded = await sql<{n:number}>`SELECT count(*)::int n FROM platform.audit_log
      WHERE action='invoice.archive' AND entity_id=${draft.invoiceId}`.execute(handle.db);
    assert.equal(recorded.rows[0]?.n,1);
  });

  test("سرپرست قیمت سطر دیگران را با مجوز اصلاح می‌کند؛ ادامهٔ فروش همچنان متعلق به مالک است", async () => {
    const {invoiceId,body}=await newCart("1");
    const sup=await loginAs(supervisor);
    const price=await app.inject({method:"PATCH",url:`/invoices/${invoiceId}/lines/${body.lines[0]!.id}/price`,...sup,
      payload:{unitPrice:"950000",priceOverrideReason:"تأیید تخفیف سرپرست"}});
    assert.equal(price.statusCode,200,price.body);
    assert.equal(price.json().lines[0].unitPrice,"950000");
    for(const [url,payload] of [
      [`/invoices/${invoiceId}/scan`,{barcode:BARCODE}],
      [`/invoices/${invoiceId}/payments`,{methodCode:"cash",amount:"1"}],
    ] as const) {
      const denied=await app.inject({method:"POST",url,...sup,payload});
      assert.equal(denied.statusCode,403,denied.body);
      assert.equal(denied.json().error.code,"draft_owner_mismatch");
    }
    const deniedCancel=await app.inject({method:"POST",url:`/invoices/${invoiceId}/cancel`,...sup,payload:{reason:"پیش‌نویس رهاشده"}});
    assert.equal(deniedCancel.statusCode,403,deniedCancel.body);
    const managerName=`draft_manager_${suffix}`;
    const manager=await handle.db.insertInto("identity.app_user").values({username:managerName,full_name:"مدیر آزمون پیش‌نویس",password_hash:await hashSecret(PASSWORD),is_active:true,mobile:null,pin_hash:null,totp_secret:null}).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({user_id:manager.id,role_code:"admin",branch_id:BRANCH}).execute();
    const cancel=await app.inject({method:"POST",url:`/invoices/${invoiceId}/cancel`,...await loginAs(managerName),payload:{reason:"پیش‌نویس رهاشده"}});
    assert.equal(cancel.statusCode,200,cancel.body);
    assert.equal(cancel.json().status,"cancelled");
  });

  test("قلم تازه قیمت زمان افزودن دارد و قلم قبلی قیمت خودش را حفظ می‌کند", async () => {
    // تغییر مالی تأییدشده: قیمت تازه فقط برای واحد تازه، بدون بازقیمت‌گذاری قبلی.
    const { s, invoiceId } = await newCart("1");

    await reprice("2000000");
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: BARCODE },
    });
    await reprice("1000001");

    assert.equal(r.statusCode, 200, r.body);
    const lines = r.json().invoice.lines as Array<{ unitPrice: string; qty: string }>;
    assert.equal(lines.length, 2, "قیمت متفاوت، سطر مستقل می‌سازد");
    assert.deepEqual(lines.map(l => [l.unitPrice, l.qty]), [["1000001", "1.000"], ["2000000", "1.000"]]);
  });

  test("سطر تخفیف‌دار سازگار نیست و ادغام نمی‌شود", async () => {
    const { s, invoiceId, body } = await newCart("1");
    await sql`UPDATE sales.invoice_line
                 SET discount_amount = 1000, net_amount = net_amount - 1000
               WHERE id = ${body.lines[0]!.id}`.execute(handle.db);
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: BARCODE },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().invoice.lines.length, 2);
  });

  test("Retry اسکن با همان کلید، عدد سوم نمی‌سازد", async () => {
    const s = await loginAs(cashier);
    const invoiceId = (
      await app.inject({
        method: "POST",
        url: "/invoices",
        ...s,
        payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
      })
    ).json().id as string;
    const key = `scan-${suffix}-${invoiceId}`;

    const a = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { barcode: BARCODE },
    });
    const b = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { barcode: BARCODE },
    });
    assert.equal(a.json().replayed, false);
    assert.equal(b.json().replayed, true);
    assert.equal(b.json().invoice.lines[0].qty, "1.000", "Retry تعداد را بالا نبرد");

    // ولی اسکن عمدی بعدی، با کلید تازه، شمرده می‌شود.
    const c = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `${key}-2` },
      payload: { barcode: BARCODE },
    });
    assert.equal(c.json().invoice.lines[0].qty, "2.000");
  });

  test("اسکنی که پاسخش گم شود، از GET دیده می‌شود", async () => {
    // قراردادی که صفحه صندوق روی آن حساب می‌کند.
    //
    // اسکن **تنها عمل افزایشی** صندوق است؛ بقیه مطلق‌اند. پس فقط
    // اینجا این حالت ممکن است: سرور اسکن را اعمال می‌کند ولی پاسخ در
    // راه گم می‌شود — همان چیزی که روی اینترنت همراهِ ضعیف می‌افتد.
    //
    // آن‌وقت صندوق‌دار خطا می‌بیند و سبدش هنوز قلم را ندارد. اگر
    // دوباره بکشد، `ScanCounter` نام عمل تازه می‌دهد و کلید
    // Idempotency هم تازه است — یعنی سرور دومی را هم می‌شمارد و
    // **مشتری دو تا حساب می‌شود**. کلید نمی‌تواند نجاتش دهد: کلیدِ
    // ثابت، اسکن دوم عمدی را Replay می‌کرد.
    //
    // تنها راه این است که صندوق‌دار پیش از تصمیم وضعیت واقعی سرور را
    // ببیند. این تست همان را می‌سنجد: اثر اسکن باید از مسیر خواندن
    // فاکتور دیده شود، نه فقط در پاسخی که گم شده.
    const s = await loginAs(cashier);
    const invoiceId = (
      await app.inject({
        method: "POST",
        url: "/invoices",
        ...s,
        payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
      })
    ).json().id as string;

    await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `lost-${suffix}-${invoiceId}` },
      payload: { barcode: BARCODE },
    });

    // پاسخ بالا را عمداً نادیده می‌گیریم — فرض این است که به دست
    // کلاینت نرسیده.
    const seen = await app.inject({ method: "GET", url: `/invoices/${invoiceId}`, ...s });
    assert.equal(seen.statusCode, 200, seen.body);
    assert.equal(seen.json().lines.length, 1, "قلم باید از GET دیده شود");
    assert.equal(seen.json().lines[0].qty, "1.000", "و با تعداد واقعی، نه صفر");
  });

  test("دو اسکن هم‌زمان با کلیدهای متفاوت، هر دو شمرده می‌شوند", async () => {
    const s = await loginAs(cashier);
    const invoiceId = (
      await app.inject({
        method: "POST",
        url: "/invoices",
        ...s,
        payload: { branchId: BRANCH, warehouseId: STORE_WH, channel: "pos" },
      })
    ).json().id as string;

    const scan = (k: string) =>
      app.inject({
        method: "POST",
        url: `/invoices/${invoiceId}/scan`,
        ...s,
        headers: { ...s.headers, "idempotency-key": k },
        payload: { barcode: BARCODE },
      });
    const [a, b] = await Promise.all([scan(`c1-${invoiceId}`), scan(`c2-${invoiceId}`)]);
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);

    const inv = await app.inject({ method: "GET", url: `/invoices/${invoiceId}`, ...s });
    const lines = inv.json().lines as Array<{ qty: string }>;
    const total = lines.reduce((t, l) => t + Number(l.qty), 0);
    assert.equal(total, 2, "هیچ اسکنی گم نشد");
    assert.equal(inv.json().netAmount, String(1000001 * 2));
  });

  test("بارکد ناشناخته ۴۰۴ می‌دهد و سبد دست‌نخورده می‌ماند", async () => {
    const { s, invoiceId } = await newCart("1");
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: "NOPE-000" },
    });
    assert.equal(r.statusCode, 404);
    assert.equal(r.json().error.code, "variation_not_found");
    const inv = await app.inject({ method: "GET", url: `/invoices/${invoiceId}`, ...s });
    assert.equal(inv.json().lines.length, 1);
  });

  test("اسکن روی فاکتور نهایی‌شده رد می‌شود", async () => {
    const { s, invoiceId } = await newCart("1");
    await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/payments`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `payf-${invoiceId}` },
      payload: { methodCode: "cash", amount: "1000001" },
    });
    await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/finalize`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `finf-${invoiceId}` },
    });
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...s,
      payload: { barcode: BARCODE },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, "invoice_not_draft");
  });

  test("کاربر شعبه دیگر نمی‌تواند در این سبد اسکن کند", async () => {
    const { invoiceId } = await newCart("1");
    const other = await loginAs(outsider);
    const r = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/scan`,
      ...other,
      payload: { barcode: BARCODE },
    });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().error.code, "branch_forbidden");
  });

  // ── بستن شیفت ───────────────────────────────────────────────────

  test("بستن شیفت، پیش‌نویس باز را با همان شناسه نگه می‌دارد", async () => {
    const c = await loginAs(cashier);
    const {invoiceId} = await newCart("1"); // یک پیش‌نویس باز می‌گذاریم
    const mine = await app.inject({
      method: "GET",
      url: `/shifts/current?branchId=${BRANCH}`,
      ...c,
    });
    const shiftId = mine.json().id as string;

    const sup = await loginAs(supervisor);
    const statusUrl = `/shifts/${shiftId}/sale-status?branchId=${BRANCH}`;
    const before = await app.inject({method:"GET", url:statusUrl, ...c});
    assert.equal(before.statusCode, 200, before.body);
    assert.deepEqual(before.json(), {salesEnded:false});
    assert.equal((await app.inject({method:"GET", url:statusUrl, ...sup})).statusCode, 404);
    const r = await app.inject({
      method: "POST",
      url: `/shifts/${shiftId}/close`,
      ...sup,
      payload: { countedCash: "0" },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().status, "closed");
    const after = await app.inject({method:"GET", url:statusUrl, ...c});
    assert.equal(after.statusCode, 200);
    assert.deepEqual(after.json(), {salesEnded:true});
    assert.equal(after.headers["cache-control"], "no-store");
    const saved = await handle.db.selectFrom("sales.invoice").select(["status","shift_id"]).where("id","=",invoiceId).executeTakeFirstOrThrow();
    assert.deepEqual(saved,{status:"draft",shift_id:shiftId});
  });

  test("صندوق‌دار مجوز بستن شیفت ندارد", async () => {
    const sup = await loginAs(supervisor);
    await app.inject({
      method: "POST",
      url: "/shifts",
      ...sup,
      payload: { branchId: BRANCH, openingCash: "0" },
    });
    const own = await app.inject({
      method: "GET",
      url: `/shifts/current?branchId=${BRANCH}`,
      ...sup,
    });
    const shiftId = own.json().id as string;

    const c = await loginAs(cashier);
    const r = await app.inject({
      method: "POST",
      url: `/shifts/${shiftId}/close`,
      ...c,
      payload: { countedCash: "0" },
    });
    assert.equal(r.statusCode, 403, r.body);
  });

  test("Retry بستن شیفت همان نتیجه را Replay می‌کند، نه ۴۰۹", async () => {
    const sup = await loginAs(supervisor);
    const shiftId = (
      await app.inject({ method: "GET", url: `/shifts/current?branchId=${BRANCH}`, ...sup })
    ).json().id as string;
    const key = `close-${suffix}-${shiftId}`;

    const a = await app.inject({
      method: "POST",
      url: `/shifts/${shiftId}/close`,
      ...sup,
      headers: { ...sup.headers, "idempotency-key": key },
      payload: { countedCash: "0" },
    });
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(a.json().status, "closed");
    assert.equal(a.json().replayed, false);
    assert.equal(typeof a.json().countedCash, "string", "پول در JSON رشته است");
    assert.equal(a.json().variance, "0");

    const b = await app.inject({
      method: "POST",
      url: `/shifts/${shiftId}/close`,
      ...sup,
      headers: { ...sup.headers, "idempotency-key": key },
      payload: { countedCash: "0" },
    });
    assert.equal(b.statusCode, 200, b.body);
    assert.equal(b.json().replayed, true);
    assert.equal(b.json().id, shiftId);

    // بدون کلید، رفتار قبلی سر جایش است: شیفت بسته دوباره بسته نمی‌شود.
    const c = await app.inject({
      method: "POST",
      url: `/shifts/${shiftId}/close`,
      ...sup,
      payload: { countedCash: "0" },
    });
    assert.equal(c.statusCode, 409, c.body);
    assert.equal(c.json().error.code, "shift_not_open");
  });

  test("همان کلید بستن با مبلغ شمارش متفاوت، Conflict می‌دهد", async () => {
    const sup = await loginAs(supervisor);
    await app.inject({
      method: "POST",
      url: "/shifts",
      ...sup,
      payload: { branchId: BRANCH, openingCash: "100000" },
    });
    const shiftId = (
      await app.inject({ method: "GET", url: `/shifts/current?branchId=${BRANCH}`, ...sup })
    ).json().id as string;
    const key = `close2-${suffix}-${shiftId}`;

    const a = await app.inject({
      method: "POST",
      url: `/shifts/${shiftId}/close`,
      ...sup,
      headers: { ...sup.headers, "idempotency-key": key },
      payload: { countedCash: "100000" },
    });
    assert.equal(a.statusCode, 200, a.body);

    const clash = await app.inject({
      method: "POST",
      url: `/shifts/${shiftId}/close`,
      ...sup,
      headers: { ...sup.headers, "idempotency-key": key },
      payload: { countedCash: "90000" },
    });
    assert.equal(clash.statusCode, 409, clash.body);
    assert.equal(clash.json().error.code, "idempotency_key_reused");
  });

  test("دو باز کردن هم‌زمان شیفت، ۴۰۹ می‌دهد نه ۵۰۰", async () => {
    // `POST /shifts` تنها تغییردهنده وضعیتی است که `Idempotency-Key`
    // نمی‌برد، و لازم هم ندارد: `one_open_shift_per_user` در دیتابیس
    // دو شیفت باز را غیرممکن کرده، پس موجودی اول صندوق هرگز دو بار
    // شمرده نمی‌شود.
    //
    // ولی `shift.open` **اتمیک نیست**: پیش‌بررسی و درج دو گام‌اند. دو
    // درخواست هم‌زمان می‌توانند هر دو از پیش‌بررسی رد شوند و دومی به
    // ایندکس یکتا بخورد. آن ۲۳۵۰۵ نگاشتی نداشت و به شاخه عمومی
    // می‌افتاد — یعنی نگهبانی که **درست کار کرده** به‌شکل «خطای
    // داخلی» گزارش می‌شد.
    //
    // ادعا عمداً روی «کدام نگهبان گرفتش» نیست: هر دو مسیر باید یک
    // پاسخ بدهند. چیزی که هرگز نباید بیاید، ۵۰۰ است.
    const sup = await loginAs(supervisor);
    const [a, b] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/shifts",
        ...sup,
        payload: { branchId: BRANCH, openingCash: "0" },
      }),
      app.inject({
        method: "POST",
        url: "/shifts",
        ...sup,
        payload: { branchId: BRANCH, openingCash: "0" },
      }),
    ]);

    const codes = [a.statusCode, b.statusCode].sort();
    assert.deepEqual(codes, [201, 409], `${a.statusCode}/${b.statusCode}: ${a.body} ${b.body}`);

    const rejected = a.statusCode === 409 ? a : b;
    assert.equal(rejected.json().error.code, "shift_already_open", rejected.body);

    // و واقعاً یک شیفت باز شده، نه دوتا.
    const own = await app.inject({
      method: "GET",
      url: `/shifts/current?branchId=${BRANCH}`,
      ...sup,
    });
    assert.equal(own.statusCode, 200, own.body);
    assert.ok(own.json()?.id, "شیفت باز باید دیده شود");
  });

  test("اجبار مشتری از سیاست صندوق تا پرداخت و نهایی‌سازی؛ سایت و سابقه قطعی مستقل‌اند", async () => {
    const s = await loginAs(cashier);
    const policy = () => app.inject({ method: "GET", url: `/pos/policy?branchId=${BRANCH}`, ...s });
    const setRequired = (value: boolean) => sql`
      SELECT platform.set_setting('pos.require_customer', ${JSON.stringify(value)}::jsonb,
        'آزمون سیاست مشتری', ${cashierId}::uuid)`.execute(handle.db);
    assert.equal((await app.inject({ method: "GET", url: `/pos/policy?branchId=${BRANCH}` })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: `/pos/policy?branchId=${otherBranchId}`, ...s })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: `/pos/policy?branchId=${BRANCH}`, ...await loginAs(warehouse) })).statusCode, 403);
    assert.equal((await policy()).json().requireCustomer, false);
    // آزمون قبلی ممکن است شیفت صندوق‌دار را بسته باشد؛ فقط نبودش را جبران می‌کنیم.
    const shift = await app.inject({ method: "GET", url: `/shifts/current?branchId=${BRANCH}`, ...s });
    if (!shift.json()?.id) {
      const opened = await app.inject({ method: "POST", url: "/shifts", ...s, payload: { branchId: BRANCH, openingCash: "0" } });
      assert.equal(opened.statusCode, 201, opened.body);
    }
    const historical = await newCart();
    const pay = (id: string) => app.inject({ method: "POST", url: `/invoices/${id}/payments`, ...s, payload: { methodCode: "cash", amount: "1000001" } });
    const finalize = (id: string) => app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...s, payload: {} });
    assert.equal((await pay(historical.invoiceId)).statusCode, 201);
    const oldFinal = await finalize(historical.invoiceId);
    assert.equal(oldFinal.statusCode, 200, oldFinal.body);
    const alreadyPaid = await newCart();
    assert.equal((await pay(alreadyPaid.invoiceId)).statusCode, 201);
    const unpaid = await newCart();
    try {
      await setRequired(true);
      const required = await policy();
      assert.equal(required.statusCode, 200, required.body);
      assert.deepEqual(required.json(), { requireCustomer: true, creditEnabled: true, allowFractionalQty: false });
      const denied = await pay(unpaid.invoiceId);
      assert.equal(denied.statusCode, 409, denied.body);
      assert.match(denied.body, /شماره مشتری/);
      const blocked = await finalize(alreadyPaid.invoiceId);
      assert.equal(blocked.statusCode, 409, blocked.body);
      assert.match(blocked.body, /شماره مشتری/);
      // مسیر مستقیم DB و مسیر نسیه هم باید همان سیاست را پیش از هر اثر اجرا کنند.
      await assert.rejects(sql`SELECT sales.finalize_invoice(${unpaid.invoiceId}::uuid, ${cashierId}::uuid)`.execute(handle.db), /شماره مشتری/);
      const effects = await sql<{ payments: number; movements: number; messages: number; status: string }>`
        SELECT (SELECT count(*)::int FROM treasury.payment WHERE invoice_id=${unpaid.invoiceId}::uuid) payments,
          (SELECT count(*)::int FROM inventory.stock_movement WHERE ref_id=${alreadyPaid.invoiceId}::uuid) movements,
          (SELECT count(*)::int FROM platform.outbox_message WHERE topic='invoice.finalized'
             AND payload->>'invoice_id'=${alreadyPaid.invoiceId}) messages,
          (SELECT status FROM sales.invoice WHERE id=${alreadyPaid.invoiceId}::uuid) status`.execute(handle.db);
      assert.deepEqual(effects.rows[0], { payments: 0, movements: 0, messages: 0, status: "draft" });
      // فعال‌کردن سیاست، بازخوانی نهایی‌سازی پیشین را نمی‌شکند.
      const replay = await finalize(historical.invoiceId);
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.json().number, oldFinal.json().number);
      const customer = await sql<{ id: string }>`INSERT INTO sales.customer (mobile_normalized, full_name)
        VALUES ('09129991122','مشتری سیاست صندوق') RETURNING id`.execute(handle.db);
      await sql`UPDATE sales.invoice SET customer_id=${customer.rows[0]!.id}::uuid WHERE id=${alreadyPaid.invoiceId}::uuid`.execute(handle.db);
      const named = await finalize(alreadyPaid.invoiceId);
      assert.equal(named.statusCode, 200, named.body);
      // سفارش سایت با پرداخت خود، مشتری را از این سیاست حضوری نمی‌گیرد.
      const web = await newCart();
      await sql`UPDATE sales.invoice SET channel='web' WHERE id=${web.invoiceId}::uuid`.execute(handle.db);
      const webPayment = await pay(web.invoiceId);
      assert.equal(webPayment.statusCode, 201, webPayment.body);
      const webFinal = await finalize(web.invoiceId);
      assert.equal(webFinal.statusCode, 200, webFinal.body);
      await setRequired(false);
      assert.equal((await policy()).json().requireCustomer, false);
      const optionalPayment = await pay(unpaid.invoiceId);
      assert.equal(optionalPayment.statusCode, 201, optionalPayment.body);
      assert.equal((await finalize(unpaid.invoiceId)).statusCode, 200);
    } finally { await setRequired(false); }
  });
  test("تعلیق مدیر فقط با تصمیم مجاز روی همان درخواست رفع می‌شود و پرداخت و رزرو می‌ماند", async () => {
    const { s, invoiceId } = await newCart();
    const name = `review_admin_${suffix}`;
    const manager = await handle.db.insertInto("identity.app_user").values({
      username:name, full_name:"مدیر رسیدگی", password_hash:await hashSecret(PASSWORD),
      is_active:true, mobile:null, pin_hash:null, totp_secret:null,
    }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({user_id:manager.id,role_code:"admin",branch_id:null}).execute();
    const admin = await loginAs(name);
    const review = (actor: typeof s, payload: Record<string,unknown>) =>
      app.inject({method:"PATCH",url:`/invoices/${invoiceId}/review`,...actor,payload});
    const dashboard = async (actor: typeof s, branch = BRANCH) =>
      (await app.inject({method:"GET",url:`/dashboard/operations?branchId=${branch}`,...actor})).json();
    const pay = (amount: string) => app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,
      payload:{methodCode:"cash",amount}});
    const paid = await pay("600000");
    assert.equal(paid.statusCode,201,paid.body);
    const hold = {hold:true, mode:"manager", reason:"بررسی مانده"};
    const resume = {hold:false,reason:"ادامهٔ فروش"};
    const request = await review(s,hold);
    assert.equal(request.statusCode,200,request.body);
    assert.equal((await review(s,resume)).statusCode,403);
    assert.equal((await review(s,{hold:true,reason:"تعلیق موقت"})).statusCode,409);
    assert.equal((await review(await loginAs(outsider),resume)).statusCode,403);
    assert.equal((await review(admin,resume)).statusCode,409);
    assert.ok((await pay("400001")).statusCode>=400);
    assert.ok((await app.inject({method:"POST",url:`/invoices/${invoiceId}/cancel`,...s,payload:{}})).statusCode>=400);
    assert.equal((await dashboard(s)).managerReviews,undefined);
    assert.equal((await dashboard(admin,otherBranchId)).managerReviews.count,0);
    assert.deepEqual((await dashboard(admin)).managerReviews,{count:1,firstId:invoiceId});
    const overview = await app.inject({method:"GET",url:`/invoices/${invoiceId}/overview`,...admin});
    assert.equal(overview.statusCode,200,overview.body);
    const requestId = overview.json().invoice.managerRequestId as string;
    assert.ok(requestId);
    assert.equal((await review(s,{...resume,requestId})).statusCode,403);
    const assertProtected = async () => {
      const row = await sql<{paid:string; reserved:string}>`
        SELECT (SELECT sum(amount)::text FROM treasury.payment WHERE invoice_id=${invoiceId}::uuid AND status='succeeded') paid,
          (SELECT sum(qty)::text FROM inventory.stock_reservation WHERE source='pos_checkout' AND source_ref=${invoiceId}
            AND released_at IS NULL AND expires_at='infinity') reserved`.execute(handle.db);
      assert.equal(row.rows[0]!.paid,"600000");
      assert.equal(Number(row.rows[0]!.reserved),1);
    };
    await assertProtected();
    const decisions = await Promise.all([review(admin,{...resume,requestId}),review(admin,{...resume,requestId})]);
    assert.deepEqual(decisions.map(d=>d.statusCode).sort(),[200,409]);
    await assertProtected();
    assert.equal((await dashboard(admin)).managerReviews.count,0);
    assert.equal((await review(s,hold)).statusCode,200);
    assert.equal((await review(admin,{...resume,requestId})).statusCode,409);
    const log = await sql<{n:number}>`SELECT count(*)::int n FROM platform.audit_log
      WHERE entity_id=${invoiceId} AND action='invoice.manager_resume'`.execute(handle.db);
    assert.equal(log.rows[0]?.n,1);
    const latest = (await app.inject({method:"GET",url:`/invoices/${invoiceId}/overview`,...admin})).json();
    assert.equal(latest.canDecide,true);
    assert.deepEqual(latest.reviewHistory.map((e:{action:string})=>e.action),
      ["invoice.manager_hold","invoice.manager_resume","invoice.manager_hold"]);
    assert.equal(latest.reviewHistory[1].reason,resume.reason);
    assert.equal(latest.reviewHistory[1].actor,"مدیر رسیدگی");
    const decision = {requestId:latest.invoice.managerRequestId,reason:"بازگرداندن وجه"};
    const reject = await app.inject({method:"POST",url:`/invoices/${invoiceId}/cancel`,...admin,payload:decision});
    assert.equal(reject.statusCode,409,reject.body);
    assert.equal((await dashboard(admin)).managerReviews.count,1);
    await assertProtected();
    const refund = () => app.inject({method:"POST",url:`/invoices/${invoiceId}/refund-draft`,...admin,
      headers:{...admin.headers,"idempotency-key":`refund-review-${invoiceId}`},
      payload:{...decision,confirmed:true,paymentIds:latest.payments.map((p:{id:string})=>p.id)}});
    const result = await refund();
    assert.equal(result.statusCode,200,result.body);
    assert.equal(result.json().invoice.status,"cancelled");
    assert.equal((await refund()).json().replayed,true);
    assert.equal((await dashboard(admin)).managerReviews.count,0);
    const empty = await newCart();
    const url = `/invoices/${empty.invoiceId}`;
    const holdUnpaid = () => app.inject({method:"PATCH",url:url+"/review",...s,payload:hold});
    const expires = async () => (await sql<{timed:boolean}>`SELECT expires_at IS NOT NULL timed
      FROM sales.checkout_hold WHERE invoice_id=${empty.invoiceId}::uuid AND state='active'`.execute(handle.db)).rows[0]?.timed;
    assert.equal((await app.inject({method:"POST",url:url+"/checkout-hold",...s,payload:{}})).statusCode,200);
    assert.equal(await expires(),true);
    assert.equal((await holdUnpaid()).statusCode,200);
    assert.equal(await expires(),false);
    const first = (await app.inject({method:"GET",url:url+"/overview",...admin})).json();
    assert.equal((await app.inject({method:"PATCH",url:url+"/review",...admin,
      payload:{...resume,requestId:first.invoice.managerRequestId}})).statusCode,200);
    assert.equal(await expires(),true);
    assert.equal((await holdUnpaid()).statusCode,200);
    const unpaid = (await app.inject({method:"GET",url:url+"/overview",...admin})).json();
    const cancel = await app.inject({method:"POST",url:url+"/cancel",...admin,
      payload:{requestId:unpaid.invoice.managerRequestId,reason:"انصراف از خرید"}});
    assert.equal(cancel.statusCode,200,cancel.body);
    assert.equal(cancel.json().status,"cancelled");
    assert.equal(await expires(),undefined);
  });

  test("فروش منتسب، تعلیق پیش‌نویس و نام تاریخی رسید در صندوق مشترک", async () => {
    const {s,invoiceId}=await newCart();
    const users=await app.inject({method:"GET",url:`/pos/sellers?branchId=${BRANCH}`,...s});
    assert.equal(users.statusCode,200,users.body);
    const seller=users.json().sellers.find((u:{name:string})=>u.name==="سرپرست آمادگی");
    assert.ok(seller);
    const assign=(sellerId:string)=>app.inject({method:"PATCH",url:`/invoices/${invoiceId}/seller`,...s,payload:{sellerId}});
    assert.equal((await assign(outsiderId)).statusCode,409);
    const assigned=await assign(seller.id);
    assert.equal(assigned.statusCode,200,assigned.body);
    assert.equal(assigned.json().createdBy,cashierId);
    assert.equal(assigned.json().sellerId,seller.id);
    const review=(hold:boolean)=>app.inject({method:"PATCH",url:`/invoices/${invoiceId}/review`,...s,payload:{hold,reason:"بررسی مشتری"}});
    assert.equal((await review(true)).statusCode,200);
    const pay=()=>app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:{methodCode:"cash",amount:"1000001"}});
    assert.ok((await pay()).statusCode>=400);
    assert.equal((await review(false)).statusCode,200);
    const attach=await app.inject({method:"PATCH",url:`/invoices/${invoiceId}/customer`,...s,
      payload:{mobile:"09120000891",fullName:"مریم آزمون",salutation:"ms",requireNameForNew:true}});
    assert.equal(attach.statusCode,200,attach.body);
    const customerId=attach.json().customerId;
    const profile=await sql<{birth:string|null; title:string}>`SELECT birth_date::text AS birth,salutation AS title FROM sales.customer WHERE id=${customerId}::uuid`.execute(handle.db);
    assert.deepEqual(profile.rows[0],{birth:null,title:"ms"});
    const paid=await pay();
    assert.equal(paid.statusCode,201,paid.body);
    const sold=await app.inject({method:"POST",url:`/invoices/${invoiceId}/finalize`,...s,payload:{}});
    assert.equal(sold.statusCode,200,sold.body);
    assert.ok(Number(sold.json().number)>=1405);
    await sql`UPDATE sales.customer SET full_name='نام ویرایش‌شده',salutation='mr' WHERE id=${customerId}::uuid`.execute(handle.db);
    const printed=await app.inject({method:"GET",url:`/invoices/${invoiceId}/print`,...s});
    assert.equal(printed.statusCode,200);
    assert.ok(printed.body.includes("خانم مریم آزمون"));
    assert.ok(!printed.body.includes("نام ویرایش‌شده"));
    for (const [who,expected] of [[cashier,false],[supervisor,true]] as const) {
      const list=await app.inject({method:"GET",url:`/invoices?mine=1&search=${sold.json().number}`,...await loginAs(who)});
      assert.equal(list.statusCode,200,list.body);
      assert.equal(list.json().rows.some((row:{id:string})=>row.id===invoiceId),expected);
    }
  });

});
