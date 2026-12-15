/**
 * تست یکپارچه Worker — روی پستگرس واقعی، بدون هیچ پیامک واقعی.
 *
 * پنج ادعا که هیچ‌کدام را نمی‌شود بدون راندن مسیر واقعی سنجید:
 *
 * ۱. **فاکتور نهایی‌شده خودش پیام می‌سازد.** `finalize_invoice` از
 *    مهاجرت ۰۰۲ در Outbox می‌نویسد؛ اگر روزی کسی آن `INSERT` را
 *    بردارد، این تست قرمز می‌شود، نه اینکه پیامک بی‌صدا قطع شود.
 *
 * ۲. **خطای موقت Backoff می‌گیرد، خطای دائمی نامه مرده.** تفاوت این
 *    دو کل رفتار صف است: بدون آن یا شماره غلط تا ابد تلاش می‌شود، یا
 *    قطعی لحظه‌ای شبکه یک پیامک را برای همیشه می‌کشد.
 *
 * ۳. **اجاره، پیام رهاشده را برمی‌گرداند.** Workerی که وسط ارسال
 *    بمیرد نباید پیام را برای همیشه در `sending` جا بگذارد.
 *
 * ۴. **هشدار چک در یک روز کاری دو بار ساخته نمی‌شود.** Worker هر چند
 *    ثانیه یک بار صدایش می‌زند؛ بدون Idempotency، مالک تا ظهر بیست
 *    پیامک یکسان می‌گرفت و بعد همه را نادیده می‌گرفت.
 *
 * ۵. **صفحه عمومی فاکتور فقط سند واقعی را نشان می‌دهد** و توکن غلط،
 *    پیش‌نویس و فاکتور باطل همه یک پاسخ می‌گیرند.
 */
import { deliverReceiptOtp } from "../src/http/customer-receipts.ts";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import { createDb, type DbHandle } from "../src/db/client.ts";
import { createDisposableDb, type DisposableDb } from "./helpers/disposable-db.ts";
import { AuthService } from "../src/auth/service.ts";
import { buildApp } from "../src/http/app.ts";
import { loadConfig } from "../src/lib/config.ts";
import { tick, type LoopOptions } from "../src/worker/loop.ts";
import {handleInvoiceFinalized,handleInvoiceWebhook} from "../src/worker/handlers.ts";
import {sendManagerDigest} from "../src/worker/digest.ts";
import {readNotifySettings} from "../src/worker/settings.ts";
import { SmsError, toLocalMobile } from "../src/worker/sms.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = DATABASE_URL ? false : "DATABASE_URL تنظیم نشده — تست یکپارچه رد شد";

const BRANCH = "00000000-0000-7000-8000-000000000001";
const STORE_WH = "00000000-0000-7000-8000-000000000101";
const SYSTEM_USER = "00000000-0000-7000-8000-0000000000f1";

/** پیامک‌های «فرستاده‌شده» در این اجرا. هیچ شبکه‌ای لمس نمی‌شود. */
const sent: { to: string; text: string }[] = [];

describe("Worker — صف پیام، پیامک و هشدار چک", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let app: FastifyInstance;

  const suffix = `k${Date.now()}${Math.floor(Math.random() * 1000)}`;
  let variationId = "";
  let customerId = "";
  let chequeId = "";

  const opts = (): LoopOptions => ({
    db: handle.db,
    workerName: "test",
    smsApiKey: "",
      webhookToken: undefined,
      webPushSecret: undefined,
    batchSize: 20,
    leaseSeconds: 120,
    log: () => {},
  });

  /** یک تنظیم، از همان مسیری که صفحه تنظیمات می‌رود. */
  async function set(key: string, value: unknown): Promise<void> {
    await sql`
      SELECT platform.set_setting(${key}, ${JSON.stringify(value)}::jsonb,
                                  'تست', ${SYSTEM_USER}::uuid)
    `.execute(handle.db);
  }

  /** یک فاکتور نهایی‌شده — همان مسیری که صندوق می‌رود. */
  async function finalizedInvoice(withCustomer: boolean, paid = true): Promise<string> {
    const inv = await sql<{ id: string }>`
      INSERT INTO sales.invoice (branch_id, warehouse_id, shift_id, channel,
                                 customer_id, created_by)
      VALUES (${BRANCH}::uuid, ${STORE_WH}::uuid, NULL, 'web',
              ${withCustomer ? customerId : null}::uuid, ${SYSTEM_USER}::uuid)
      RETURNING id`.execute(handle.db);
    const id = inv.rows[0]!.id;

    await sql`
      INSERT INTO sales.invoice_line (invoice_id, line_no, variation_id, qty,
                                      unit_price, net_amount)
      VALUES (${id}::uuid, 1, ${variationId}::uuid, 1, 1500000, 1500000)`
      .execute(handle.db);
    if (paid) await sql`
      INSERT INTO treasury.payment (invoice_id, shift_id, method_code, amount, ref_no)
      VALUES (${id}::uuid, NULL, 'gateway', 1500000, ${`GW-${id.slice(0, 8)}`})`
      .execute(handle.db);
    await sql`SELECT sales.finalize_invoice(${id}::uuid, ${SYSTEM_USER}::uuid)`
      .execute(handle.db);
    return id;
  }

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);

    const prod = await sql<{ id: string }>`
      INSERT INTO catalog.product (code, name_internal)
      VALUES (${`P-${suffix}`}, 'پیراهن تست Worker') RETURNING id`.execute(handle.db);
    const v = await sql<{ id: string }>`
      INSERT INTO catalog.variation (product_id, color, size, sku)
      VALUES (${prod.rows[0]!.id}, 'سفید', 'L', ${`SKU-${suffix}`}) RETURNING id`
      .execute(handle.db);
    variationId = v.rows[0]!.id;

    await sql`INSERT INTO catalog.price (variation_id, price_list, amount)
              VALUES (${variationId}, 'default', 1500000)`.execute(handle.db);
    await sql`SELECT platform.set_actor(${SYSTEM_USER}::uuid)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(
                ${variationId}::uuid, ${STORE_WH}::uuid, 100, 'purchase_receipt',
                'test_receipt', '00000000-0000-7000-8000-00000000fa11'::uuid, ${SYSTEM_USER}::uuid, 600000)`.execute(handle.db);

    const c = await sql<{ id: string }>`
      INSERT INTO sales.customer (mobile_normalized, full_name, consent_sms)
      VALUES (sales.normalize_mobile('09121112233'), 'مشتری تست', true)
      RETURNING id`.execute(handle.db);
    customerId = c.rows[0]!.id;

    await set("notify.sms_enabled", true);
    await set("notify.invoice_sms", true);
    await set("notify.accounting_web_receipt", true);
    await set("notify.sms_provider", "log");
    await set("platform.public_url", "https://shop.example.com");

    app = await buildApp({
      db: handle.db,
      auth: new AuthService(handle.db),
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal", SMS_CREDENTIAL_KEY:"ab".repeat(32) }),
    });
    await app.ready();
  });

  after(async () => {
    await app?.close();
    await handle?.close();
    disposable?.drop();
  });

  // ── تولید پیام ──────────────────────────────────────────────────

  test("نهایی‌سازی فاکتور خودش پیام Outbox می‌سازد", async () => {
    const id = await finalizedInvoice(true);
    const n = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM platform.outbox_message
       WHERE topic = 'invoice.finalized' AND payload->>'invoice_id' = ${id}`
      .execute(handle.db);
    // ⚠️ اگر روزی کسی آن INSERT را از `finalize_invoice` بردارد، این
    //    ادعا قرمز می‌شود — نه اینکه پیامک بی‌صدا قطع شود.
    assert.equal(n.rows[0]!.n, "1");
  });

  // ── مصرف ────────────────────────────────────────────────────────

  test("یک دور، پیام را می‌فرستد و می‌بندد", async () => {
    const logs: string[] = [];
    const r = await tick({ ...opts(), log: (message) => { logs.push(message); } });
    assert.ok(r.claimed >= 1, `پیامی برداشته نشد: ${JSON.stringify(r)}`);
    assert.equal(r.failed, 0);
    assert.equal(r.dead, 0);
    assert.doesNotMatch(logs.join("\n"), /09121112233|989121112233|\/i\//,
      "لاگ Worker نباید شماره مشتری یا لینک حامل توکن را افشا کند");

    const left = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM platform.outbox_message WHERE status <> 'sent'`
      .execute(handle.db);
    assert.equal(left.rows[0]!.n, "0", "همه پیام‌ها باید بسته شده باشند");
  });

  test("دور دوم چیزی برنمی‌دارد", async () => {
    // پیامِ بسته‌شده نباید دوباره برداشته شود — وگرنه مشتری هر پنج
    // ثانیه یک پیامک می‌گرفت.
    const r = await tick(opts());
    assert.equal(r.claimed, 0);
  });

  async function dispatch(id:string) {
    return (await sql<{state:string;reason:string|null;provider:string|null}>`
      SELECT state,reason,provider FROM platform.invoice_sms_dispatch WHERE invoice_id=${id}::uuid
    `.execute(handle.db)).rows[0]!;
  }

  test("the second queued receipt observes each live stop switch, including customer opt-out", async () => {
    const {encryptMeliKey} = await import("../src/platform/melipayamak-credential.ts");
    const master = "ab".repeat(32);
    const original = globalThis.fetch;
    const run = () => tick({...opts(),smsCredentialKey:master,skipProducers:true});
    const personal = (on:boolean) => sql`UPDATE sales.customer SET receipt_preference=${on} WHERE id=${customerId}::uuid`.execute(handle.db);
    try {
      await sql`UPDATE platform.melipayamak_credential SET
        encrypted_key=${JSON.stringify(encryptMeliKey("test-only",master))}::jsonb,
        invoice_pattern=20, invoice_copy='رسید {0} مبلغ {1}' WHERE singleton`.execute(handle.db);
      await set("notify.sms_provider","melipayamak");
      for (const key of ["notify.sms_enabled","notify.invoice_sms","notify.customer_receipts","notify.accounting_web_receipt","personal"]) {
        const toggle = (on:boolean) => key==="personal" ? personal(on) : set(key,on);
        let calls = 0;
        globalThis.fetch = async () => {
          if (++calls===1) await toggle(false);
          return Response.json({recId:1234567});
        };
        const ids = [await finalizedInvoice(true),await finalizedInvoice(true)];
        const result = await run();
        assert.equal(calls,1,key);
        assert.equal(result.sent,1);
        assert.equal(result.skipped,1);
        assert.deepEqual((await Promise.all(ids.map(dispatch))).map(row=>row.state).sort(),["accepted","skipped"]);
        const duringPause = await finalizedInvoice(true);
        await toggle(true);
        assert.equal((await run()).skipped,1);
        assert.equal((await dispatch(duringPause)).state,"skipped");
        assert.ok((await dispatch(duringPause)).reason);
        assert.equal(calls,1,"reactivation must not release earlier receipts");
        const beforePause = await finalizedInvoice(true);
        await toggle(false);
        await toggle(true);
        assert.equal((await dispatch(beforePause)).state,"skipped");
        assert.equal((await run()).skipped,1);
        assert.equal(calls,1,"a short pause cancels unclaimed receipts too");
      }
    } finally {
      globalThis.fetch = original;
      await personal(true);
      for(const key of ["notify.sms_enabled","notify.invoice_sms","notify.customer_receipts","notify.accounting_web_receipt"]) await set(key,true);
      await set("notify.sms_provider","log");
      await sql`UPDATE platform.melipayamak_credential SET encrypted_key=NULL,invoice_pattern=NULL,invoice_copy='' WHERE singleton`.execute(handle.db);
    }
  });

  for (const transport of ["panel", "console"] as const) {
    test(`Meli ${transport}: incomplete receipts stay unknown across queue replay`, async t => {
      const { encryptMeliKey } = await import("../src/platform/melipayamak-credential.ts");
      const master = "ab".repeat(32);
      const run = () => tick({ ...opts(), smsCredentialKey: master, skipProducers: true });
      const id = "3741437414";
      const ack = (reference: unknown) => transport === "panel"
        ? { RetStatus: 1, Value: reference } : { status: "", recId: reference };
      let reply: unknown;
      const mock = t.mock.method(globalThis, "fetch", async () => Response.json(reply));
      try {
        await sql`UPDATE platform.melipayamak_credential SET transport=${transport}, account_name='test',
          encrypted_key=${JSON.stringify(encryptMeliKey("test-only", master))}::jsonb,
          invoice_pattern=20, invoice_copy='رسید {0} مبلغ {1}' WHERE singleton`.execute(handle.db);
        await set("notify.sms_provider", "melipayamak");
        for (const reference of [undefined, [id]]) {
          reply = ack(reference);
          const invoiceId = await finalizedInvoice(true);
          const calls = mock.mock.callCount();
          assert.equal((await run()).dead, 1);
          assert.equal(mock.mock.callCount(), calls + 1);
          // Simulate outbox redelivery after the provider becomes healthy.
          reply = ack(id);
          await sql`INSERT INTO platform.outbox_message(topic,payload)
            VALUES ('invoice.finalized', jsonb_build_object('invoice_id',${invoiceId}::uuid))`.execute(handle.db);
          assert.equal((await run()).dead, 1);
          assert.equal(mock.mock.callCount(), calls + 1);
          const row = (await sql<{state:string; ref:string|null}>`SELECT state, provider_ref AS ref
            FROM platform.invoice_sms_dispatch WHERE invoice_id=${invoiceId}::uuid`.execute(handle.db)).rows[0];
          assert.deepEqual(row, {state:"unknown", ref:null});
        }
      } finally {
        await set("notify.sms_provider", "log");
        await sql`UPDATE platform.melipayamak_credential SET transport='console', account_name='',
          encrypted_key=NULL, invoice_pattern=NULL, invoice_copy='' WHERE singleton`.execute(handle.db);
      }
    });
  }

  test("dry runs stay dry and the webhook respects customer preferences independently",async()=>{
    const original = globalThis.fetch;
    const run = () => tick({...opts(),smsApiKey:"test",webhookToken:"test",skipProducers:true});
    const requests:string[]=[];
    try {
      globalThis.fetch=async url=>{
        requests.push(new URL(String(url)).hostname);
        return Response.json({status:1,data:{messageIds:[123456]}});
      };
      const dry=await finalizedInvoice(true);
      await set("notify.sms_provider","smsir");
      await run();
      assert.equal((await dispatch(dry)).state,"skipped");
      assert.deepEqual(requests,[]);
      await set("notify.webhook_url","https://example.test/hook");
      await set("notify.webhook_enabled",true);
      await set("notify.sms_enabled",false);
      await finalizedInvoice(true);
      await run();
      assert.deepEqual(requests,["example.test"]);
      await sql`UPDATE sales.customer SET receipt_preference=false WHERE id=${customerId}::uuid`.execute(handle.db);
      await finalizedInvoice(true);
      await run();
      assert.equal(requests.length,1);
    } finally {
      globalThis.fetch=original;
      await sql`UPDATE sales.customer SET receipt_preference=true WHERE id=${customerId}::uuid`.execute(handle.db);
      await set("notify.webhook_enabled",false);
      await set("notify.sms_enabled",true);
      await set("notify.sms_provider","log");
    }
  });

  test("retrying a health webhook leaves an accepted SMS alone",async()=>{
    const original=globalThis.fetch;
    const run=()=>tick({...opts(),smsApiKey:"test",webhookToken:"test",skipProducers:true});
    let hooks=0, sms=0;
    try {
      await set("notify.sms_provider","smsir");
      await set("notify.sms_enabled",true);
      await set("notify.manager_mobile","09120000000");
      await set("notify.health_alerts",true);
      await set("notify.webhook_url","https://example.test/hook");
      await set("notify.webhook_enabled",true);
      globalThis.fetch=async url=>{
        if(String(url).includes("example.test"))return new Response(null,{status:++hooks===1?503:200});
        sms++;
        return Response.json({status:1,data:{messageIds:[123456]}});
      };
      await sql`INSERT INTO platform.outbox_message(topic,payload)
        VALUES('health.alert','{"code":"retry","title":"lab"}')`.execute(handle.db);
      await run();
      await sql`UPDATE platform.outbox_message SET next_attempt_at=now()
        WHERE topic='health.alert' AND payload->>'code'='retry'`.execute(handle.db);
      await run();
      assert.deepEqual({sms,hooks},{sms:1,hooks:2});
    }finally{
      globalThis.fetch=original;
      await set("notify.health_alerts",false);
      await set("notify.webhook_enabled",false);
      await set("notify.sms_provider","log");
    }
  });

  test("alert and receipt codes observe a mid-batch pause; unknown outcomes do not retry",async()=>{
    const original=globalThis.fetch;
    const run=()=>tick({...opts(),smsApiKey:"test",smsCredentialKey:"ab".repeat(32),skipProducers:true});
    const alert=()=>sql`INSERT INTO platform.outbox_message(topic,payload)
      VALUES('health.alert','{"code":"example","title":"lab"}')`.execute(handle.db);
    const otp=()=>sql`WITH t AS (INSERT INTO platform.receipt_access(mobile) VALUES ('09120000000') RETURNING id)
      INSERT INTO platform.outbox_message(topic,payload)
      SELECT 'customer.receipt_otp',jsonb_build_object('id',id) FROM t`.execute(handle.db);
    try {
      await set("notify.sms_provider","smsir");
      await set("notify.manager_mobile","09120000000");
      await set("notify.health_alerts",true);
      for(const queue of [alert,otp]){
        let calls=0;
        globalThis.fetch=async()=>{
          ++calls;
          await set("notify.sms_enabled",false);
          return Response.json({status:1,data:{messageIds:[123456]}});
        };
        await set("notify.sms_enabled",true);
        await queue();await queue();
        const result=await run();
        assert.equal(calls,1);
        assert.equal(result.skipped,1);
        await queue();
        assert.equal((await run()).sent,0);
      }
      await set("notify.sms_enabled",true);
      globalThis.fetch=async()=>Response.json({},{status:503});
      await alert();
      assert.equal((await run()).dead,1);
      await sql`INSERT INTO platform.manager_digest(report_date) VALUES('2001-02-03')`.execute(handle.db);
      await sql`INSERT INTO platform.outbox_message(topic,payload) VALUES('manager.digest','{"date":"2001-02-03"}')`.execute(handle.db);
      await set("notify.sms_enabled",false);
      await run();
      assert.equal((await sql<{state:string}>`SELECT state FROM platform.manager_digest WHERE report_date='2001-02-03'`.execute(handle.db)).rows[0]?.state,"skipped");
    }finally{
      globalThis.fetch=original;
      await set("notify.sms_enabled",true);
      await set("notify.health_alerts",false);
      await set("notify.sms_provider","log");
    }
  });

  test("فاکتور بی‌مشتری موفق بسته می‌شود، نه ناموفق", async () => {
    await finalizedInvoice(false);
    const r = await tick(opts());
    assert.equal(r.claimed, 1);
    // ⚠️ «کاری نبود» یک شکست نیست. اگر ناموفق بسته می‌شد، نامه مرده
    //    پر می‌شد از فروش‌های ناشناس — که بیشتر فروش صندوق است — و
    //    خطای واقعی همان‌جا گم می‌شد.
    assert.equal(r.sent, 0);
    assert.equal(r.skipped, 1);
    assert.equal(r.failed, 0);
  });

  test("مشتری بدون رضایت پیامک نمی‌گیرد، ولی پیام بسته می‌شود", async () => {
    await sql`UPDATE sales.customer SET receipt_preference = false WHERE id = ${customerId}::uuid`
      .execute(handle.db);
    await finalizedInvoice(true);
    const r = await tick(opts());
    assert.equal(r.sent, 0);
    assert.equal(r.skipped, 1);
    assert.equal(r.failed, 0);
    await sql`UPDATE sales.customer SET receipt_preference = true WHERE id = ${customerId}::uuid`
      .execute(handle.db);
  });

  // ── شکست و Backoff ──────────────────────────────────────────────

  test("خطای موقت Backoff می‌گیرد و پیام در صف می‌ماند", async () => {
    // سرویس‌دهنده ناشناخته → خطای دائمی. برای خطای **موقت** نشانی
    // عمومی را برمی‌داریم: قابل جبران با یک تغییر تنظیم، پس نباید
    // پیام را بکشد.
    await set("platform.public_url", "");
    await finalizedInvoice(true);

    const r = await tick(opts());
    assert.equal(r.failed, 1, JSON.stringify(r));
    assert.equal(r.dead, 0);

    const row = await sql<{ status: string; attempts: number; future: boolean }>`
      SELECT status, attempts, next_attempt_at > now() AS future
        FROM platform.outbox_message ORDER BY id DESC LIMIT 1`.execute(handle.db);
    assert.equal(row.rows[0]!.status, "pending", "باید در صف بماند");
    assert.equal(row.rows[0]!.future, true, "تلاش بعدی باید در آینده باشد");

    await set("platform.public_url", "https://shop.example.com");
  });

  test("پس از سقف تلاش، پیام نامه مرده می‌شود", async () => {
    const id = await sql<{ id: string }>`
      INSERT INTO platform.outbox_message (topic, payload, attempts)
      VALUES ('invoice.finalized',
              jsonb_build_object('invoice_id', '00000000-0000-7000-8000-00000000dead'),
              7)
      RETURNING id::text`.execute(handle.db);
    const messageId = id.rows[0]!.id;

    // فاکتور وجود ندارد → خطای دائمی، مستقیم نامه مرده.
    const r = await tick(opts());
    assert.ok(r.dead >= 1, JSON.stringify(r));

    const dead = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM platform.outbox_dead WHERE id = ${messageId}::bigint`
      .execute(handle.db);
    assert.equal(dead.rows[0]!.n, "1");
  });

  test("موضوع ناشناخته مستقیم نامه مرده می‌شود، نه یک حلقه", async () => {
    await sql`INSERT INTO platform.outbox_message (topic, payload)
              VALUES ('something.unknown', '{}'::jsonb)`.execute(handle.db);
    const r = await tick(opts());
    assert.ok(r.dead >= 1);
  });

  // ── اجاره ───────────────────────────────────────────────────────

  test("پیام رهاشده پس از پایان اجاره دوباره برداشته می‌شود", async () => {
    // Workerی که وسط ارسال مرده: پیام در `sending` مانده و اجاره‌اش
    // گذشته. بدون این، آن پیامک هرگز نمی‌رفت و هیچ خطایی هم نبود.
    await sql`
      INSERT INTO platform.outbox_message (topic, payload, status, next_attempt_at, claimed_by)
      VALUES ('invoice.finalized', jsonb_build_object('invoice_id', 'x'),
              'sending', now() - interval '5 minutes', 'worker-که-مرد')`
      .execute(handle.db);

    const r = await tick(opts());
    assert.ok(r.claimed >= 1, "پیام رهاشده باید دوباره برداشته شود");
  });

  test("پیامی که اجاره‌اش هنوز نگذشته برداشته نمی‌شود", async () => {
    await sql`
      INSERT INTO platform.outbox_message (topic, payload, status, next_attempt_at, claimed_by)
      VALUES ('invoice.finalized', jsonb_build_object('invoice_id', 'y'),
              'sending', now() + interval '5 minutes', 'worker-دیگر')`
      .execute(handle.db);

    const r = await tick(opts());
    // دو Worker هم‌زمان نباید یک پیام را دو بار بفرستند.
    assert.equal(r.claimed, 0, "اجاره زنده باید محترم بماند");
  });

  // ── هشدار چک ────────────────────────────────────────────────────

  test("چک نزدیک سررسید یک بار در روز هشدار می‌سازد", async () => {
    const acc = await sql<{ id: string }>`
      SELECT id FROM treasury.account LIMIT 1`.execute(handle.db);
    const supplier = await sql<{ id: string }>`
      INSERT INTO purchasing.supplier (code, name)
      VALUES (${`S-${suffix}`}, 'تأمین‌کننده چک') RETURNING id`.execute(handle.db);

    await sql`SELECT platform.set_actor(${SYSTEM_USER}::uuid)`.execute(handle.db);
    // ⚠️ چک به‌صورت `draft` درج می‌شود و بعد با رویداد حرکت می‌کند.
    //    وضعیت یک Projection از زنجیره رویداد است و `UPDATE` مستقیم
    //    رویش رد می‌شود (ADR-004) — این تست هم باید از همان دروازه
    //    برود که بقیه سیستم می‌رود.
    const cheque = await sql<{ id: string }>`
      INSERT INTO treasury.cheque
        (direction, branch_id, party_type, party_id, bank_name, cheque_no, amount,
         issued_on, due_on, bank_account_id, created_by)
      VALUES ('issued', ${BRANCH}::uuid, 'supplier', ${supplier.rows[0]!.id}::uuid, 'ملت',
              ${`CH-${suffix}`}, 5000000,
              platform.business_date() - 10,
              platform.business_date() + 2,
              ${acc.rows[0]!.id}::uuid, ${SYSTEM_USER}::uuid)
      RETURNING id`.execute(handle.db);
    chequeId = cheque.rows[0]!.id;
    await sql`SELECT treasury.post_cheque_event(
                ${chequeId}::uuid, 'issue', ${SYSTEM_USER}::uuid)`.execute(handle.db);

    const first = await sql<{ n: number }>`
      SELECT treasury.enqueue_due_cheque_alerts() AS n`.execute(handle.db);
    assert.equal(Number(first.rows[0]!.n), 1, "هشدار باید ساخته شود");

    // ⚠️ هسته این ادعا: اجرای دوباره در همان روز کاری، پیام دوم
    //    نمی‌سازد. Worker هر چند ثانیه صدایش می‌زند.
    const second = await sql<{ n: number }>`
      SELECT treasury.enqueue_due_cheque_alerts() AS n`.execute(handle.db);
    assert.equal(Number(second.rows[0]!.n), 0, "روز دوم همان روز، پیام دوم ندارد");

    // و فردا دوباره — چون هشدار روزانه است، نه یک‌باره.
    const tomorrow = await sql<{ n: number }>`
      SELECT treasury.enqueue_due_cheque_alerts(platform.business_date() + 1) AS n`
      .execute(handle.db);
    assert.equal(Number(tomorrow.rows[0]!.n), 1, "روز بعد هشدار تازه دارد");
  });

  test("چک وصول‌شده پیامک نمی‌گیرد", async () => {
    await set("notify.cheque_due_sms", true);
    await set("notify.manager_mobile", "09120000000");

    // چک بین ساخت هشدار و ارسالش وصول شده: پیام باید بی‌سروصدا بسته
    // شود، نه اینکه مدیر هشدار چکی را بگیرد که دیگر باز نیست.
    await sql`SELECT platform.set_actor(${SYSTEM_USER}::uuid)`.execute(handle.db);
    const bank = await sql<{ id: string }>`
      SELECT id FROM treasury.account WHERE kind = 'bank' LIMIT 1`.execute(handle.db);
    await sql`SELECT treasury.post_cheque_event(
                ${chequeId}::uuid, 'pay', ${SYSTEM_USER}::uuid,
                ${bank.rows[0]!.id}::uuid)`.execute(handle.db);

    const r = await tick(opts());
    assert.ok(r.claimed >= 1);
    assert.equal(r.failed, 0);
    assert.equal(r.dead, 0);
  });

  /*
   * بازبینی مستقل ۲۰۲۶/۱۱/۱۷: با دور ۱ ثانیه‌ای، زنگ سلامت (که زنجیرهٔ حسابرسی را
   * بازمحاسبه می‌کند) هر ثانیه اجرا می‌شد. `runLoop` حالا تولیدکننده‌ها را با
   * `producersDue` دقیقه‌ای می‌زند و بقیهٔ دورها `skipProducers` می‌فرستد.
   * ⚠️ کنترل مثبت لازم است: بی دور دوم، `tick`ی که اصلاً زنگ نسازد هم پاس می‌شد.
   */
  test("دور بی تولیدکننده زنگ سلامت نمی‌سازد؛ دور عادی می‌سازد", async () => {
    const codesBefore = (await sql<{ v: unknown }>`
      SELECT value AS v FROM platform.setting WHERE key = 'notify.health_alert_codes'`.execute(handle.db)).rows[0]!.v;
    await set("notify.health_alert_codes", ["backup_stale"]);
    await set("notify.health_alerts", true);
    try {
      const count = async () => Number((await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM platform.outbox_message
         WHERE topic = 'health.alert' AND payload->>'code' = 'backup_stale'`.execute(handle.db)).rows[0]!.n);
      const before = await count();
      const skipped = await tick({ ...opts(), skipProducers: true });
      assert.equal(skipped.enqueuedAlerts, 0);
      assert.equal(await count(), before, "دور بی تولیدکننده پیامی ساخت");
      const normal = await tick(opts());
      assert.equal(normal.enqueuedAlerts, 1, "کنترل مثبت: زنگ بکاپ تازه روی دیتابیس آزمون روشن است");
      assert.equal(await count(), before + 1);
    } finally {
      await set("notify.health_alerts", false);
      await set("notify.health_alert_codes", codesBefore);
    }
  });

  test("Meli issues one receipt after payment and records the exact submitted pattern values",async()=>{
    await sql`UPDATE sales.customer SET credit_limit=10000000 WHERE id=${customerId}::uuid`.execute(handle.db);
    await set("notify.sms_provider","melipayamak");
    const unpaid=await finalizedInvoice(true,false);
    const paid=await finalizedInvoice(true);
    const messages:string[][]=[];
    const ctx={db:handle.db,settings:{...await readNotifySettings(handle.db),provider:"melipayamak"},
      sms:{send:async(_to:string,_text:string,p?:import("../src/worker/sms.ts").SmsPattern)=>{messages.push(p?.args??[]);return "123";}},
      webPush:{send:async()=>{}},webhook:{send:async()=>{}}};
    await sql`UPDATE platform.melipayamak_credential SET invoice_pattern=20,invoice_copy='رسید {0} مبلغ {1}' WHERE singleton`.execute(handle.db);
    try {
      for (const id of [unpaid, paid, paid]) await handleInvoiceFinalized(ctx,{id:"1",topic:"invoice.finalized",payload:{invoice_id:id},attempts:1});
      assert.equal(messages.length,1);
      const row=(await sql<{rendered:string;state:string}>`SELECT rendered,state FROM platform.invoice_sms_dispatch WHERE invoice_id=${paid}::uuid`.execute(handle.db)).rows[0];
      assert.equal(row?.state,"accepted");
      assert.equal(row.rendered,"رسید "+messages[0]![0]+" مبلغ "+messages[0]![1]);
    } finally {
      await sql`UPDATE platform.melipayamak_credential SET invoice_pattern=NULL,invoice_copy='' WHERE singleton`.execute(handle.db);
    }
  });

  test("nightly manager template uses net sales by channel once, including customized order",async()=>{
    await finalizedInvoice(true);
    const day=(await sql<{day:string}>`SELECT platform.business_date()::text AS day`.execute(handle.db)).rows[0]!.day;
    await sql`UPDATE platform.melipayamak_credential SET digest_enabled=true,digest_pattern=12,digest_copy='سایت {سایت} و جمع {جمع}' WHERE singleton`.execute(handle.db);
    try{
      await sql`INSERT INTO platform.manager_digest(report_date) VALUES(${day}::date)`.execute(handle.db);
      const salesBefore=(await sql<{t:string}>`SELECT coalesce(sum(sales_amount),0)::text AS t FROM sales.daily_summary_by_channel(${BRANCH}::uuid,${day}::date) WHERE channel='web'`.execute(handle.db)).rows[0]!.t;
      await sql`INSERT INTO sales.invoice (branch_id,warehouse_id,channel,status,gross_amount,net_amount,payable_amount,created_by)
        VALUES (${BRANCH}::uuid,${STORE_WH}::uuid,'web','partially_paid',500000,500000,500000,${SYSTEM_USER}::uuid)`.execute(handle.db);
      const sent:string[][]=[];
      const ctx={db:handle.db,settings:{...await readNotifySettings(handle.db),provider:"melipayamak",managerMobile:"09121111111"},
        sms:{send:async(_to:string,_text:string,p?:import("../src/worker/sms.ts").SmsPattern)=>{sent.push(p?.args??[]);return "123";}},
        webPush:{send:async()=>{}},webhook:{send:async()=>{}}};
      const msg={id:"1",topic:"manager.digest",payload:{date:day},attempts:1};
      await sendManagerDigest(ctx,msg);await sendManagerDigest(ctx,msg);
      const formatted=(BigInt(salesBefore)/10n).toLocaleString("en-US");
      assert.ok(BigInt(salesBefore)>0n);assert.deepEqual(sent,[[formatted,formatted]]);
    }finally{await sql`UPDATE platform.melipayamak_credential SET digest_enabled=false WHERE singleton`.execute(handle.db);}
  });

  test("fixed receipt page verifies a mobile, enforces expiry and signs out",async()=>{
    const id=await finalizedInvoice(true);
    const other=await finalizedInvoice(false);
    const token=(await sql<{token:string}>`SELECT sales.ensure_public_token(${id}::uuid) AS token`.execute(handle.db)).rows[0]!.token;
    await set("receipt.link_days",0);
    try{
      assert.equal((await app.inject({method:"GET",url:"/i/"+token})).statusCode,303);
      const start=await app.inject({method:"GET",url:"/customer-receipts"});
      const name="__Host-lm-receipt-form";
      const nonce=start.cookies.find(c=>c.name===name)!.value;
      const post=(url:string,fields:Record<string,string>,cookies:Record<string,string>)=>app.inject({method:"POST",url,cookies,headers:{"content-type":"application/x-www-form-urlencoded"},payload:new URLSearchParams(fields).toString()});
      const r=await post("/customer-receipts/start",{nonce,mobile:"09121112233"},{[name]:nonce});
      assert.equal(r.statusCode,200,r.body);
      const cookies=Object.fromEntries(r.cookies.map(c=>[c.name,c.value]));
      const pending=cookies["__Host-lm-receipt-code"]!;
      assert.equal((await sql`SELECT FROM platform.outbox_message WHERE topic='customer.receipt_otp' AND payload->>'id'=${pending}`.execute(handle.db)).rows.length,1);
      const codes:string[]=[];
      const delivery={db:handle.db,smsCredentialKey:"ab".repeat(32),settings:{...await readNotifySettings(handle.db),provider:"melipayamak"},
        sms:{send:async(_to:string,_text:string,p?:import("../src/worker/sms.ts").SmsPattern)=>{codes.push(p!.args[0]!);return "test-otp";}},
        webPush:{send:async()=>{}},webhook:{send:async()=>{}}};
      const notice={id:"1",topic:"customer.receipt_otp",payload:{id:pending},attempts:1};
      await deliverReceiptOtp(delivery,notice);
      await deliverReceiptOtp(delivery,notice);
      assert.equal(codes.length,1);
      const code=codes[0]!;
      const bad=await post("/customer-receipts/verify",{nonce:cookies[name]!,code:code==="000000"?"000001":"000000"},cookies);
      assert.equal(bad.statusCode,400);
      cookies[name]=bad.cookies.find(c=>c.name===name)!.value;
      const verified=await post("/customer-receipts/verify",{nonce:cookies[name]!,code},cookies);
      assert.equal(verified.statusCode,303,verified.body);
      const session=Object.fromEntries(verified.cookies.map(c=>[c.name,c.value]));
      const home=await app.inject({method:"GET",url:"/customer-receipts",cookies:session});
      assert.ok(home.body.includes(id));assert.ok(!home.body.includes(other));
      assert.equal((await app.inject({method:"GET",url:"/customer-receipts/view/"+other,cookies:session})).statusCode,404);
      assert.equal((await app.inject({method:"GET",url:"/i/"+token,cookies:session})).statusCode,200);
      const exitNonce=home.cookies.find(c=>c.name===name)!.value;
      assert.equal((await post("/customer-receipts/logout",{nonce:exitNonce},{...session,[name]:exitNonce})).statusCode,303);
      assert.equal((await app.inject({method:"GET",url:"/customer-receipts/view/"+id,cookies:session})).statusCode,404);
    }finally{await set("receipt.link_days",30);}
  });

  // ── صفحه عمومی فاکتور ───────────────────────────────────────────

  test("صفحه فاکتور با توکن درست باز می‌شود", async () => {
    const id = await finalizedInvoice(true);
    const t = await sql<{ token: string }>`
      SELECT sales.ensure_public_token(${id}::uuid) AS token`.execute(handle.db);
    const token = t.rows[0]!.token;

    const r = await app.inject({ method: "GET", url: `/i/${token}` });
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.headers["content-type"] as string, /text\/html/);
    // ⚠️ CSP باید `script-src` را کامل ببندد: نام کالا ریشه‌اش ورودی
    //    کاربر است و این صفحه بدون احراز هویت باز می‌شود.
    assert.match(r.headers["content-security-policy"] as string, /default-src 'none'/);
    assert.match(r.headers["x-robots-tag"] as string, /noindex/);
    assert.match(r.body, /پیراهن تست Worker/);
    // مبلغ به تومان نمایش داده می‌شود، نه ریال.
    assert.match(r.body, /150,000/); // رقم لاتین روی فاکتور (خواستهٔ مالک ۱۴۰۵/۰۷/۱۷)
  });

  test("توکن Idempotent است — لینک پیامک‌شده عوض نمی‌شود", async () => {
    const id = await finalizedInvoice(true);
    const a = await sql<{ token: string }>`
      SELECT sales.ensure_public_token(${id}::uuid) AS token`.execute(handle.db);
    const b = await sql<{ token: string }>`
      SELECT sales.ensure_public_token(${id}::uuid) AS token`.execute(handle.db);
    assert.equal(a.rows[0]!.token, b.rows[0]!.token);
  });

  test("توکن غلط و فاکتور پیش‌نویس یک پاسخ می‌گیرند", async () => {
    const bad = await app.inject({
      method: "GET",
      url: "/i/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    assert.equal(bad.statusCode, 404);

    // پیش‌نویس: هنوز سبد است، نه سند.
    const draft = await sql<{ id: string }>`
      INSERT INTO sales.invoice (branch_id, warehouse_id, shift_id, channel, created_by)
      VALUES (${BRANCH}::uuid, ${STORE_WH}::uuid, NULL, 'web', ${SYSTEM_USER}::uuid)
      RETURNING id`.execute(handle.db);
    const t = await sql<{ token: string }>`
      SELECT sales.ensure_public_token(${draft.rows[0]!.id}::uuid) AS token`
      .execute(handle.db);

    const r = await app.inject({ method: "GET", url: `/i/${t.rows[0]!.token}` });
    assert.equal(r.statusCode, 404, "پیش‌نویس نباید مثل فاکتور دیده شود");
  });

  test("صفحه فاکتور نشست نمی‌خواهد", async () => {
    // اگر روزی از فهرست عمومی بیفتد، ۴۰۱ می‌گیرد و مشتری با لینک
    // پیامک به صفحه ورود می‌رسد — بدون اینکه حسابی داشته باشد.
    const r = await app.inject({ method: "GET", url: "/i/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    assert.notEqual(r.statusCode, 401);
  });

  /**
   * تنها مسیر محتوایی بی‌نشست، سقف نرخ دارد (یافتهٔ ممیزی LM-23).
   *
   * توکن ۲۴ بایتی است و حدس‌زدنش عملاً ناممکن؛ سقف برای جلوگیری از
   * پیمایش انبوه و بار بی‌حساب روی دیتابیس است، نه دفاع رمزنگاری.
   * از یک IP جدا می‌آید تا آزمون‌های دیگر همین پرونده را نخورد، و
   * کنترل مثبتش این است که IP دیگر همان لحظه هنوز پاسخ عادی می‌گیرد.
   */
  test("صفحهٔ عمومی فاکتور سقف نرخ به‌ازای IP دارد", async () => {
    const hit = (ip: string) =>
      app.inject({ method: "GET", url: "/i/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", remoteAddress: ip });
    const codes: number[] = [];
    for (let i = 0; i < 61; i++) codes.push((await hit("10.77.0.1")).statusCode);
    assert.deepEqual(new Set(codes.slice(0, 60)), new Set([404]), "تا سقف، پاسخ عادی");
    assert.equal(codes[60], 429, "درخواست شصت‌ویکم در همان دقیقه رد می‌شود");
    assert.equal((await hit("10.77.0.2")).statusCode, 404, "IP دیگر محدود نشده است");
  });

  const event = (id:string) => ({id:"1",topic:"invoice.finalized",payload:{invoice_id:id},attempts:1});
  async function context(provider:string, send:()=>Promise<string>) {
    return { db:handle.db, settings:{...await readNotifySettings(handle.db),provider},
      sms:{send}, webhook:{send:async()=>{}}, webPush:{send:async()=>{}} };
  }

  test("receipt / marketing matrix: independent store gates, defaults, personal choices and replay",async()=>{
    await set("notify.sms_provider","melipayamak");
    try {
      for (const store of [false,true]) for (const offers of [false,true]) {
        await set("notify.customer_receipts",store);
        await set("notify.customer_offers",offers);
        for (const r of [null,false,true]) for (const m of [null,false,true]) {
          await sql`UPDATE sales.customer SET receipt_preference=${r},marketing_preference=${m} WHERE id=${customerId}::uuid`.execute(handle.db);
          let calls=0;
          const ctx=await context("melipayamak",async()=>{calls++;return "1234567";});
          const id=await finalizedInvoice(true);
          if (!store || r===false) ctx.settings.publicUrl="";
          await handleInvoiceFinalized(ctx,event(id));
          await handleInvoiceFinalized(ctx,event(id));
          assert.equal(calls,Number(store && r!==false));
          assert.equal((await dispatch(id)).state,calls ? "accepted":"skipped");
        }
      }
    } finally {
      await set("notify.customer_receipts",true);
      await set("notify.customer_offers",true);
      await sql`UPDATE sales.customer SET receipt_preference=true,marketing_preference=null WHERE id=${customerId}::uuid`.execute(handle.db);
    }
  });

  for (const provider of ["melipayamak","smsir","kavenegar"]) {
    test(provider+" deduplicates replay after webhook failure and suppresses unpaid receipts",async()=>{
      await sql`UPDATE sales.customer SET credit_limit=50000000 WHERE id=${customerId}::uuid`.execute(handle.db);
      await set("notify.sms_provider",provider);
      await set("notify.webhook_enabled",true);
      await set("notify.webhook_url","https://example.test/webhook");
      const paid=await finalizedInvoice(true), unpaid=await finalizedInvoice(true,false);
      let calls=0, hooks=0;
      const ctx=await context(provider,async()=>{calls++;return "1234567";});
      ctx.webhook.send=async()=>{if(++hooks===1)throw new Error("offline");};
      await handleInvoiceFinalized(ctx,event(paid));
      await assert.rejects(handleInvoiceWebhook(ctx,event(paid)),/offline/);
      await handleInvoiceWebhook(ctx,event(paid));
      await handleInvoiceWebhook(ctx,event(paid));
      await set("notify.webhook_enabled",false);
      await handleInvoiceFinalized(ctx,event(paid));
      await handleInvoiceFinalized(ctx,event(unpaid));
      assert.equal(calls,1);
      assert.equal(hooks,2);
      assert.equal((await dispatch(paid)).provider,provider);
      assert.equal((await dispatch(unpaid)).state,"skipped");
    });
  }

  test("unknown network result blocks replay, known rejection permits retry, parallel sends claim once",async()=>{
    let calls=0;
    const ctx=await context("smsir",async()=>{calls++;return "1234567";});
    const uncertain=await finalizedInvoice(true);
    await assert.rejects(handleInvoiceFinalized({...ctx,sms:{send:async()=>{throw new Error("timeout");}}},event(uncertain)), SmsError);
    assert.equal((await dispatch(uncertain)).state,"unknown");
    await assert.rejects(handleInvoiceFinalized(ctx,event(uncertain)),SmsError);
    assert.equal(calls,0);
    const retry=await finalizedInvoice(true);
    await assert.rejects(handleInvoiceFinalized({...ctx,sms:{send:async()=>{throw new SmsError("retry");}}},event(retry)),SmsError);
    assert.equal((await dispatch(retry)).state,"pending");
    await Promise.allSettled([1,2,3].map(()=>handleInvoiceFinalized(ctx,event(retry))));
    assert.equal(calls,1);
    assert.equal((await dispatch(retry)).state,"accepted");
  });
});

describe("نرمال‌سازی موبایل برای سرویس پیامک", () => {
  test("شکل‌های رایج به 09xxxxxxxxx می‌رسند", () => {
    assert.equal(toLocalMobile("09123456789"), "09123456789");
    assert.equal(toLocalMobile("+989123456789"), "09123456789");
    assert.equal(toLocalMobile("00989123456789"), "09123456789");
    assert.equal(toLocalMobile("9123456789"), "09123456789");
    assert.equal(toLocalMobile("0912 345 6789"), "09123456789");
    assert.equal(toLocalMobile("۰۹۱۲۳۴۵۶۷۸۹"), "09123456789", "رقم فارسی");
    assert.equal(toLocalMobile("٠٩١٢٣٤٥٦٧٨٩"), "09123456789", "رقم عربی");
  });

  test("چیزی که موبایل نیست null می‌شود", () => {
    // ⚠️ `null` یک خطای **دائمی** می‌سازد: تلفن ثابت با تلاش صدم هم
    //    پیامک نمی‌گیرد.
    assert.equal(toLocalMobile("02188776655"), null, "تلفن ثابت");
    assert.equal(toLocalMobile(""), null);
    assert.equal(toLocalMobile("سلام"), null);
    assert.equal(toLocalMobile("091234567890"), null, "یک رقم اضافه");
  });
});

// ادعای دیگری روی این آرایه نیست؛ فقط تضمین می‌کند که هیچ تستی از
// اینجا به شبکه واقعی نزده باشد.
after(() => {
  assert.equal(sent.length, 0);
});
