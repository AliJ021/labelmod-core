import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "pg";
import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import { createDb, type DbHandle } from "../src/db/client.ts";
import { createDisposableDb, type DisposableDb } from "./helpers/disposable-db.ts";
import { loginWithMfa } from "./helpers/login-with-mfa.ts";
import { AuthService } from "../src/auth/service.ts";
import { hashSecret } from "../src/auth/password.ts";
import { buildApp } from "../src/http/app.ts";
import { loadConfig } from "../src/lib/config.ts";
import { InvoiceService } from "../src/sales/invoice.ts";

const BRANCH = "00000000-0000-7000-8000-000000000001";
const WH = "00000000-0000-7000-8000-000000000101";
describe("بازیابی پیش‌نویس پرداخت‌شده", { skip: !process.env.DATABASE_URL }, () => {
  let disposable: DisposableDb;
  let handle: DbHandle;
  let app: FastifyInstance;
  let variationId: string;
  let actorId: string;
  let shiftId: string;
  let admin: { cookies: Record<string, string>; headers: Record<string, string> };
  let cashier: typeof admin;
  const password = "draft-refund-test-password-only";
  before(async () => {
    const created = createDisposableDb(process.env.DATABASE_URL!);
    assert.ok(created, "دیتابیس واقعی آزمون باید ساخته شود");
    disposable = created;
    handle = createDb(disposable.url, 8);
    app = await buildApp({ db: handle.db, auth: new AuthService(handle.db),
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal" }) });
    await app.ready();
    for (const role of ["admin", "cashier"]) {
      const username = `refund_${role}_${randomUUID().slice(0, 8)}`;
      const u = await sql<{ id: string }>`INSERT INTO identity.app_user(username,full_name,password_hash)
        VALUES (${username},'کاربر آزمون برگشت',${await hashSecret(password)}) RETURNING id`.execute(handle.db);
      await sql`INSERT INTO identity.user_role(user_id,role_code,branch_id)
        VALUES (${u.rows[0]!.id}::uuid,${role},${BRANCH}::uuid)`.execute(handle.db);
      const r = await loginWithMfa(app, { method: "POST", url: "/auth/login",
        payload: { username, password, deviceFingerprint: username } });
      assert.equal(r.statusCode, 200, r.body);
      const cookies = Object.fromEntries(r.cookies.map((c) => [c.name, c.value]));
      const session = { cookies, headers: { "x-csrf-token": cookies.labelmod_csrf! } };
      if (role === "admin") { admin = session; actorId = u.rows[0]!.id; } else cashier = session;
    }
    const p = await sql<{ id: string }>`INSERT INTO catalog.product(code,name_internal)
      VALUES ('draft-refund-product','کالای بدون موجودی آزمون') RETURNING id`.execute(handle.db);
    const v = await sql<{ id: string }>`INSERT INTO catalog.variation(product_id,color,size,sku)
      VALUES (${p.rows[0]!.id}::uuid,'آبی','M','draft-refund-sku') RETURNING id`.execute(handle.db);
    variationId = v.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${variationId}::uuid,'default',200000)`.execute(handle.db);
    const shift = await app.inject({ method: "POST", url: "/shifts", ...admin, payload: { branchId: BRANCH, openingCash: "0" } });
    assert.equal(shift.statusCode, 201, shift.body); shiftId = shift.json().id;
  });
  after(async () => { await app?.close(); await handle?.close(); disposable?.drop(); });

  async function draft(methodCode = "cash", refNo?: string, legacy = false, session = admin, drawer = shiftId, amount = "200000") {
    // ورود قلم و دریافت وجه اکنون کسری شناخته‌شده را زود رد می‌کنند.
    // موجودی واقعی آزمون را پیش از فروش فراهم می‌کنیم؛ کسریِ بعد از دریافت
    // در آزمون مربوط، مانند فروش هم‌زمان صندوق دیگر، جدا ایجاد می‌شود.
    const balance = await sql<{qty:string}>`SELECT coalesce((SELECT on_hand FROM inventory.stock_balance
      WHERE variation_id=${variationId}::uuid AND warehouse_id=${WH}::uuid),0)::text qty`.execute(handle.db);
    if (Number(balance.rows[0]!.qty) < 1) await handle.db.transaction().execute(async trx => {
      await sql`SELECT platform.set_actor(${actorId}::uuid)`.execute(trx);
      await sql`SELECT inventory.apply_movement(${variationId}::uuid,${WH}::uuid,1,'opening',NULL,NULL,${actorId}::uuid,100000)`.execute(trx);
    });
    const d = await app.inject({ method: "POST", url: "/invoices", ...session,
      payload: { branchId: BRANCH, warehouseId: WH, shiftId:drawer, channel: "pos" } });
    assert.equal(d.statusCode, 201, d.body);
    const id = d.json().id as string;
    const line = await app.inject({ method: "POST", url: `/invoices/${id}/lines`, ...session, payload: { variationId, qty: "1" } });
    assert.equal(line.statusCode, 201, line.body);
    if (legacy) {
      // Paid before checkout reservations were introduced. No hold exists to protect this draft.
      const paid = await sql<{id:string}>`INSERT INTO treasury.payment(invoice_id,shift_id,method_code,amount)
        VALUES (${id}::uuid,${shiftId}::uuid,'cash',200000) RETURNING id`.execute(handle.db);
      return {id,paymentId:paid.rows[0]!.id};
    }
    const pay = await app.inject({ method: "POST", url: `/invoices/${id}/payments`, ...session,
      payload: { methodCode, amount, ...(refNo ? { refNo } : {}) } });
    assert.equal(pay.statusCode, 201, pay.body);
    return { id, paymentId: pay.json().paymentId as string };
  }
  function refund(d: { id: string; paymentId: string }, key = randomUUID(), extra = {}, session = admin) {
    return app.inject({ method: "POST", url: `/invoices/${d.id}/refund-draft`, ...session,
      headers: { ...session.headers, "idempotency-key": key },
      payload: { reason: "برگشت وجه آزمایشی", confirmed: true, paymentIds: [d.paymentId], ...extra } });
  }
  test("بازپرداخت خود صندوق‌دار بدون تیک اضافه، تغییر مجوز، سقف دقیق و جلوگیری از ثبت دوم", async () => {
    const shift = await app.inject({method:"POST",url:"/shifts",...cashier,payload:{branchId:BRANCH,openingCash:"0"}});
    assert.equal(shift.statusCode,201,shift.body);
    const drawer = shift.json().id as string;
    const d = await draft("cash",undefined,false,cashier,drawer);
    const preview = () => app.inject({method:"GET",url:`/invoices/${d.id}/draft-payments`,...cashier});
    const save = async (allowed:boolean,maxAmount:string|null) => {
      const result = await app.inject({method:"PUT",url:"/permission-rules/cashier/sale.refund_draft",...admin,
        payload:{allowed,maxAmount,maxPercent:null,needsApprovalFrom:null,reason:"آزمایش محدودیت برگشت"}});
      assert.equal(result.statusCode,200,result.body);
    };
    const info = await preview();
    assert.equal(info.statusCode,200,info.body);
    assert.equal(info.json().originalOnly,true);
    const submit = (key = randomUUID()) => refund(d,key,{confirmed:undefined},cashier);
    assert.equal((await refund(d,randomUUID(),{payoutMethod:"transfer",refundReference:"test"},cashier)).statusCode,403);
    try {
      await save(false,null);
      assert.equal((await preview()).statusCode,403);
      assert.equal((await submit()).statusCode,403);
      await save(true,"199999");
      assert.equal((await preview()).statusCode,403);
      assert.equal((await submit()).statusCode,403);
      assert.equal(await new InvoiceService(handle.db).paidSoFar(d.id),200000n);
      await save(true,"200000");
      const key = randomUUID();
      const results = await Promise.all([submit(key),submit(key)]);
      assert.deepEqual(results.map(r=>r.statusCode),[200,200]);
      assert.deepEqual(results.map(r=>r.json().replayed).sort(),[false,true]);
      assert.equal((await submit()).statusCode,409);
      const audit = await sql<{n:number}>`SELECT count(*)::int n FROM platform.audit_log
        WHERE entity_id=${d.paymentId} AND action='payment.reverse_draft'`.execute(handle.db);
      assert.equal(audit.rows[0]?.n,1);
    } finally { await save(true,null); }
    const bank = await draft("transfer","SOURCE-CR",false,cashier,drawer,"120000");
    const post = () => refund(bank,randomUUID(),{confirmed:undefined,refundReference:"BACK-CR"},cashier);
    assert.equal((await refund(bank,randomUUID(),{confirmed:undefined},cashier)).json().error.code,"refund_reference_required");
    const hold = await app.inject({method:"PATCH",url:`/invoices/${bank.id}/review`,...cashier,
      payload:{hold:true,mode:"manager",reason:"نیاز به بررسی"}});
    assert.equal(hold.statusCode,200,hold.body);
    assert.equal((await post()).statusCode,409);
    const before = await app.inject({method:"GET",url:`/invoices/${bank.id}/overview`,...admin});
    const resume = await app.inject({method:"PATCH",url:`/invoices/${bank.id}/review`,...admin,
      payload:{hold:false,requestId:before.json().invoice.managerRequestId,reason:"اجازه مدیر"}});
    assert.equal(resume.statusCode,200,resume.body);
    const done = await post();
    assert.equal(done.statusCode,200,done.body);
    const mixed = await draft("cash",undefined,false,cashier,drawer,"80000");
    const more = await app.inject({method:"POST",url:`/invoices/${mixed.id}/payments`,...cashier,
      payload:{methodCode:"transfer",amount:"120000",refNo:"MIX-IN"}});
    assert.equal(more.statusCode,201,more.body);
    const reverse = () => refund(mixed,randomUUID(),{confirmed:undefined,refundReference:"MIX-OUT",
      paymentIds:[mixed.paymentId,more.json().paymentId]},cashier);
    try {
      await save(true,"150000");
      assert.equal((await reverse()).statusCode,403);
      assert.equal(await new InvoiceService(handle.db).paidSoFar(mixed.id),200000n);
    } finally { await save(true,null); }
    const reversed = await reverse();
    assert.equal(reversed.statusCode,200,reversed.body);
    const after = await sql<{cash:string; stock:number; reserved:number}>`
      SELECT sales.shift_expected_cash(${drawer}::uuid)::text cash, on_hand::int stock, reserved::int reserved
      FROM inventory.stock_balance WHERE variation_id=${variationId}::uuid AND warehouse_id=${WH}::uuid`.execute(handle.db);
    assert.deepEqual(after.rows[0],{cash:"0",stock:1,reserved:0});
  });

  test("پرداخت، آخرین کالا را تا برگشت صریح برای خریدار نگه می‌دارد", async () => {
    const d = await draft();
    await assert.rejects(handle.db.transaction().execute(async trx => {
      await sql`SELECT platform.set_actor(${actorId}::uuid)`.execute(trx);
      await sql`SELECT inventory.apply_movement(${variationId}::uuid,${WH}::uuid,-1,'sale','test_doc',${randomUUID()}::uuid,${actorId}::uuid,NULL)`.execute(trx);
    }), /موجودی قابل‌فروش کافی نیست/);
    const stock = async () => (await sql<{qty:number; reserved:number}>`SELECT on_hand::int qty,reserved::int reserved
      FROM inventory.stock_balance WHERE variation_id=${variationId}::uuid AND warehouse_id=${WH}::uuid`.execute(handle.db)).rows[0];
    assert.deepEqual(await stock(),{qty:1,reserved:1});
    const result = await refund(d);
    assert.equal(result.statusCode,200,result.body);
    assert.deepEqual(await stock(),{qty:1,reserved:0});
  });
  test("کمبود موجودی پیش‌نویس قدیمی، برگشت صریح و replay بدون اثر دوم؛ سند تغییر نمی‌کند", async () => {
    const d = await draft("cash",undefined,true);
    await handle.db.transaction().execute(async trx => {
      await sql`SELECT platform.set_actor(${actorId}::uuid)`.execute(trx);
      await sql`SELECT inventory.apply_movement(${variationId}::uuid,${WH}::uuid,-1,'sale','test_doc',${randomUUID()}::uuid,${actorId}::uuid,NULL)`.execute(trx);
    });
    const before = await sql<{ n: string }>`SELECT count(*)::text n FROM ledger.journal_entry`.execute(handle.db);
    const finalized = await app.inject({ method: "POST", url: `/invoices/${d.id}/finalize`, ...admin, payload: {} });
    assert.equal(finalized.statusCode, 409, finalized.body);
    const cancel = await app.inject({ method: "POST", url: `/invoices/${d.id}/cancel`, ...admin, payload: {} });
    assert.equal(cancel.json().error.code, "invoice_has_payment");
    const key = randomUUID();
    const out = await refund(d, key); assert.equal(out.statusCode, 200, out.body);
    assert.equal(out.json().invoice.status, "cancelled");
    const again = await refund(d, key); assert.equal(again.statusCode, 200, again.body); assert.equal(again.json().replayed, true);
    const data = await sql<{ status: string; audits: string; paid: string }>`SELECT p.status,
      (SELECT count(*)::text FROM platform.audit_log WHERE entity_id=${d.paymentId} AND action='payment.reverse_draft') audits,
      (SELECT count(*)::text FROM treasury.payment WHERE invoice_id=${d.id}::uuid) paid
      FROM treasury.payment p WHERE p.id=${d.paymentId}::uuid`.execute(handle.db);
    assert.equal(data.rows[0]!.status, "reversed"); assert.equal(data.rows[0]!.audits, "1"); assert.equal(data.rows[0]!.paid, "1");
    assert.equal((await new InvoiceService(handle.db).paidSoFar(d.id)), 0n);
    const after = await sql<{ n: string }>`SELECT count(*)::text n FROM ledger.journal_entry`.execute(handle.db);
    assert.equal(after.rows[0]!.n, before.rows[0]!.n);
    const late = await app.inject({ method: "POST", url: `/invoices/${d.id}/payments`, ...admin, payload: { methodCode: "cash", amount: "1" } });
    assert.equal(late.statusCode, 409, late.body);
    await assert.rejects(sql`INSERT INTO treasury.payment(invoice_id,method_code,amount) VALUES (${d.id}::uuid,'cash',1)`.execute(handle.db), /پیش‌نویس/);
  });
  test("مجوز، دلیل و فهرست پرداخت اجباری‌اند و رد صریح پذیرفته نمی‌شود", async () => {
    const d = await draft();
    assert.equal((await refund(d, randomUUID(), {}, cashier)).statusCode, 403);
    assert.equal((await refund(d, randomUUID(), { confirmed: false })).statusCode, 400);
    assert.equal((await refund(d, randomUUID(), { reason: "" })).statusCode, 400);
    const stale = await refund(d, randomUUID(), { paymentIds: [randomUUID()] });
    assert.equal(stale.json().error.code, "payments_changed");
    assert.equal(await new InvoiceService(handle.db).paidSoFar(d.id), 200000n);
    assert.equal((await refund(d)).statusCode, 200);
  });
  test("پرداخت نامشخص، در انتظار یا تسویه‌شده fail-closed باقی می‌ماند", async () => {
    for (const status of ["unknown", "pending", "settled", "reconciled"]) {
      const d = await draft();
      await sql`UPDATE treasury.payment SET status=${status} WHERE id=${d.paymentId}::uuid`.execute(handle.db);
      const out = await refund(d);
      assert.equal(out.statusCode, 409, out.body); assert.equal(out.json().error.code, "payment_review_required");
      const cancel = await app.inject({ method: "POST", url: `/invoices/${d.id}/cancel`, ...admin, payload: {} });
      assert.equal(cancel.statusCode, 409, cancel.body);
      // داده آزمون مستقل به موفق برمی‌گردد؛ هیچ PSP واقعی در این آزمون نیست.
      await sql`UPDATE treasury.payment SET status='succeeded' WHERE id=${d.paymentId}::uuid`.execute(handle.db);
      assert.equal((await refund(d)).statusCode, 200);
    }
  });
  test("برگشت بانکی بدون شماره پیگیری تأیید نمی‌شود", async () => {
    const m = await sql<{ code: string }>`SELECT code FROM treasury.payment_method WHERE kind='transfer' LIMIT 1`.execute(handle.db);
    const d = await draft(m.rows[0]!.code, "original-ref");
    const noRef = await refund(d); assert.equal(noRef.json().error.code, "refund_reference_required");
    assert.equal((await refund(d, randomUUID(), { refundReference: "manual-bank-return-123" })).statusCode, 200);
  });
  test("بازپرداخت دریافت بانکی تطبیق‌شده به همان روش با پیگیری و حفظ سند اصلی", async () => {
    const d = await draft("transfer","bank-in");
    await sql`UPDATE treasury.payment SET status='reconciled' WHERE id=${d.paymentId}::uuid`.execute(handle.db);
    assert.equal((await refund(d)).json().error.code, "refund_reference_required");
    const result = await refund(d, randomUUID(), { refundReference: "bank-out" });
    assert.equal(result.statusCode, 200, result.body);
    const row = await sql<{status:string;method_code:string;ref_no:string}>`
      SELECT src.status,p.method_code,p.ref_no FROM treasury.payment p
      JOIN treasury.payment src ON p.draft_refund_of=src.id WHERE src.id=${d.paymentId}::uuid`.execute(handle.db);
    assert.deepEqual(row.rows,[{status:"reconciled",method_code:"transfer",ref_no:"bank-out"}]);
  });
  test("سقف مبلغ مجوز برگشت از پرداخت‌های قفل‌شده سنجیده می‌شود", async () => {
    const d = await draft();
    await sql`UPDATE identity.permission_rule SET max_amount=1000 WHERE role_code='admin' AND operation='invoice.cancel'`.execute(handle.db);
    try {
      const out = await refund(d); assert.equal(out.statusCode,403,out.body);
      assert.equal(await new InvoiceService(handle.db).paidSoFar(d.id),200000n);
    } finally {
      await sql`UPDATE identity.permission_rule SET max_amount=NULL WHERE role_code='admin' AND operation='invoice.cancel'`.execute(handle.db);
    }
    assert.equal((await refund(d)).statusCode,200);
  });
  test("دو برگشت هم‌زمان فقط یک اثر دارند", async () => {
    const d = await draft();
    const results = await Promise.all([refund(d), refund(d)]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    const audit = await sql<{ n: string }>`SELECT count(*)::text n FROM platform.audit_log
      WHERE entity_id=${d.paymentId} AND action='payment.reverse_draft'`.execute(handle.db);
    assert.equal(audit.rows[0]!.n, "1");
  });
  test("رقابت پرداخت تازه با برگشت؛ نه پرداخت گم می‌شود نه به فاکتور لغوشده اضافه می‌شود", async () => {
    const d = await draft();
    const [back, pay] = await Promise.all([refund(d), app.inject({ method: "POST", url: `/invoices/${d.id}/payments`, ...admin,
      payload: { methodCode: "cash", amount: "1" } })]);
    assert.ok((back.statusCode === 200 && pay.statusCode === 409) || (back.statusCode === 409 && pay.statusCode === 201), `${back.body} / ${pay.body}`);
    if (pay.statusCode === 201) {
      const out = await refund(d, randomUUID(), { paymentIds: [d.paymentId, pay.json().paymentId] });
      assert.equal(out.statusCode, 200, out.body);
    }
  });
  test("پس از برگشت همه پیش‌نویس‌ها شیفت با مانده و مغایرت صفر بسته می‌شود", async () => {
    const closed = await app.inject({ method: "POST", url: `/shifts/${shiftId}/close`, ...admin, payload: { countedCash: "0" } });
    assert.equal(closed.statusCode, 200, closed.body); assert.equal(closed.json().variance, "0");
    const check = await sql<{ n: string }>`SELECT count(*)::text n FROM platform.audit_check`.execute(handle.db);
    assert.equal(check.rows[0]!.n, "0");
  });
  test("دریافت کارت‌به‌کارت و برگشت نقدی یک بار از کشو و دفتر ثبت می‌شود", async () => {
    const opened = await app.inject({method:"POST",url:"/shifts",...admin,payload:{branchId:BRANCH,openingCash:"200000",openingNote:"تنخواه نقد برای بازپرداخت"}});
    assert.equal(opened.statusCode,201,opened.body); shiftId=opened.json().id;
    const d = await draft("transfer","bank-ref");
    const before = await sql<{cash:string}>`SELECT sales.shift_expected_cash(${shiftId}::uuid)::text cash`.execute(handle.db);
    const key = randomUUID();
    for (let i=0; i<2; i++) {
      const response = await refund(d,key,{payoutMethod:"cash"});
      assert.equal(response.statusCode,200,response.body);
    }
    const result = await sql<{cash:string; count:number; debit:string;credit:string}>`
      SELECT sales.shift_expected_cash(${shiftId}::uuid)::text cash, count(DISTINCT p.id)::int count,
        sum(l.debit)::text debit, sum(l.credit)::text credit FROM treasury.payment p
      JOIN ledger.journal_entry e ON e.ref_id=p.id AND e.ref_type='draft_payout'
      JOIN ledger.journal_line l ON l.entry_id=e.id WHERE p.draft_refund_of=${d.paymentId}::uuid`.execute(handle.db);
    assert.equal(BigInt(before.rows[0]!.cash)-BigInt(result.rows[0]!.cash),200000n);
    assert.equal(result.rows[0]!.count,1);
    assert.equal(result.rows[0]!.debit,"200000"); assert.equal(result.rows[0]!.credit,"200000");
    const closed = await app.inject({method:"POST",url:`/shifts/${shiftId}/close`,...admin,payload:{countedCash:"0"}});
    assert.equal(closed.statusCode,200,closed.body); assert.equal(closed.json().variance,"0");
  });
  test("رقابت نهایی‌سازی با برگشت؛ فقط یکی موفق و کالا با پرداخت سازگار است", async () => {
    const opened = await app.inject({ method: "POST", url: "/shifts", ...admin, payload: { branchId: BRANCH, openingCash: "0" } });
    assert.equal(opened.statusCode, 201, opened.body); shiftId = opened.json().id;
    await handle.db.transaction().execute(async trx => {
      await sql`SELECT platform.set_actor(${actorId}::uuid)`.execute(trx);
      const balance = await sql<{qty:string}>`SELECT on_hand::text qty FROM inventory.stock_balance
        WHERE variation_id=${variationId}::uuid AND warehouse_id=${WH}::uuid`.execute(trx);
      await sql`SELECT inventory.apply_movement(${variationId}::uuid,${WH}::uuid,${2-Number(balance.rows[0]?.qty??0)},'opening',NULL,NULL,${actorId}::uuid,100000)`.execute(trx);
    });
    const d = await draft();
    const [back, finish] = await Promise.all([refund(d), app.inject({ method: "POST", url: `/invoices/${d.id}/finalize`, ...admin, payload: {} })]);
    assert.deepEqual([back.statusCode, finish.statusCode].sort(), [200,409]);
    const sold = finish.statusCode === 200;
    const state = await sql<{ status: string; qty: string }>`SELECT p.status, b.on_hand::text qty
      FROM treasury.payment p CROSS JOIN inventory.stock_balance b
      WHERE p.id=${d.paymentId}::uuid AND b.variation_id=${variationId}::uuid AND b.warehouse_id=${WH}::uuid`.execute(handle.db);
    assert.equal(state.rows[0]!.status, sold ? "succeeded" : "reversed");
    assert.equal(Number(state.rows[0]!.qty), sold ? 1 : 2);
    const closed = await app.inject({ method: "POST", url: `/shifts/${shiftId}/close`, ...admin, payload: { countedCash: sold ? "200000" : "0" } });
    assert.equal(closed.statusCode,200,closed.body); assert.equal(closed.json().variance,"0");
  });

  /**
   * پیش‌چک نسیهٔ نهایی‌سازی وضعیت را **زیر قفل فاکتور** می‌خواند، نه پیش از آن
   * (CI main، run 36663641135: برگشتی که میان دو خواندنِ بی‌قفل Commit شد، بازنده
   * را ۴۲۲ «نسیه بی مشتری» کرد به‌جای ۴۰۹).
   *
   * قطعی، بی sleep: اتصال مالک سطر فاکتور را قفل نگه می‌دارد، آزمون تا وقتی
   * نهایی‌سازی **واقعاً** منتظر همان قفل است صبر می‌کند (`pg_stat_activity`)، و
   * تغییر وضعیت را پیش از آزادکردن قفل Commit می‌کند. پس هر خواندنی که پیش از
   * قفل انجام شده باشد، کهنه است و این آزمون می‌بیندش.
   */
  test("پیش‌چک نسیهٔ نهایی‌سازی وضعیت را زیر قفل فاکتور می‌خواند، نه پیش از آن", async () => {
    // شیفت قبلی با شمارش غیرصفر بسته شده؛ مهاجرت ۱۲۰ اختلاف را فقط با دلیل می‌پذیرد.
    const opened = await app.inject({ method: "POST", url: "/shifts", ...admin, payload: { branchId: BRANCH, openingCash: "0", openingNote: "آزمون: کشوی تازه، مستقل از شمارش شیفت قبل" } });
    assert.equal(opened.statusCode, 201, opened.body); shiftId = opened.json().id;
    const gate = new Client({ connectionString: disposable.ownerUrl });
    await gate.connect();
    const finalize = (id: string) => app.inject({ method: "POST", url: `/invoices/${id}/finalize`, ...admin, payload: {} });
    /** نهایی‌سازی واقعاً پشت قفل مانده؟ همان سنجش آزمون‌های رقابت دیگر. */
    async function waitingOnLock(): Promise<boolean> {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        await gate.query("SELECT pg_stat_clear_snapshot()");
        const r = await gate.query<{ waiting: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock') waiting`);
        if (r.rows[0]!.waiting) return true;
        await pause(20);
      }
      return false;
    }
    async function underLock(id: string, change: () => Promise<void>) {
      await gate.query("BEGIN");
      try {
        await gate.query("SELECT id FROM sales.invoice WHERE id=$1 FOR UPDATE", [id]);
        const pending = finalize(id);
        assert.ok(await waitingOnLock(), "نهایی‌سازی باید پیش از هر خواندن تصمیم منتظر قفل فاکتور بماند");
        await change();
        await gate.query("COMMIT");
        return await pending;
      } catch (err) { await gate.query("ROLLBACK"); throw err; }
    }
    const stock = async () => Number((await sql<{ q: string }>`SELECT on_hand::text q FROM inventory.stock_balance
      WHERE variation_id=${variationId}::uuid AND warehouse_id=${WH}::uuid`.execute(handle.db)).rows[0]!.q);
    try {
      // ۱) پرداخت پشت قفل از دست رفت و فاکتور پیش‌نویس ماند: تصمیم نسیه باید همین
      //    وضعیت تازه را ببیند — نسیهٔ واقعی بی مشتری، ۴۲۲. با خواندنِ پیش از قفل
      //    پرداخت کامل دیده می‌شد و خطا از نگهبان دیتابیس (۴۰۹) می‌آمد.
      const credit = await draft();
      const outCredit = await underLock(credit.id, async () => {
        await gate.query("SELECT platform.set_actor($1::uuid)", [actorId]);
        await gate.query("UPDATE treasury.payment SET status='reversed' WHERE id=$1", [credit.paymentId]);
      });
      assert.equal(outCredit.statusCode, 422, outCredit.body);
      assert.equal(outCredit.json().error.code, "credit_needs_customer");
      const cancelled = await app.inject({ method: "POST", url: `/invoices/${credit.id}/cancel`, ...admin, payload: {} });
      assert.equal(cancelled.statusCode, 200, cancelled.body);

      // ۲) همان تصویر پایانی برگشت پیش‌نویس (پرداخت برگشت‌خورده، فاکتور باطل)
      //    پشت قفل: بازنده تعارض ۴۰۹ می‌گیرد، هرگز «نسیه بی مشتری».
      const refunded = await draft();
      const before = await stock();
      const outRefunded = await underLock(refunded.id, async () => {
        await gate.query("SELECT platform.set_actor($1::uuid)", [actorId]);
        await gate.query("UPDATE treasury.payment SET status='reversed' WHERE id=$1", [refunded.paymentId]);
        await gate.query("UPDATE sales.invoice SET status='cancelled' WHERE id=$1", [refunded.id]);
      });
      assert.equal(outRefunded.statusCode, 409, outRefunded.body);
      assert.notEqual(outRefunded.json().error.code, "credit_needs_customer");
      const state = await sql<{ inv: string; pay: string; moves: string }>`SELECT i.status inv,
        (SELECT status FROM treasury.payment WHERE id=${refunded.paymentId}::uuid) pay,
        (SELECT count(*)::text FROM inventory.stock_movement WHERE ref_id=${refunded.id}::uuid) moves
        FROM sales.invoice i WHERE i.id=${refunded.id}::uuid`.execute(handle.db);
      assert.deepEqual(state.rows[0], { inv: "cancelled", pay: "reversed", moves: "0" });
      assert.equal(await stock(), before, "کالا از انبار خارج نشد");
    } finally {
      await gate.end();
    }
    const closed = await app.inject({ method: "POST", url: `/shifts/${shiftId}/close`, ...admin, payload: { countedCash: "0" } });
    assert.equal(closed.statusCode, 200, closed.body); assert.equal(closed.json().variance, "0");
  });

});
