import { loginWithMfa } from "./helpers/login-with-mfa.ts";
/**
 * تست یکپارچه رسید خرید — روی پستگرس واقعی.
 *
 * ادعای مرکزی: **محموله‌ای که انباردار با اسکنر می‌شمارد، با یک «ثبت»
 * هم به انبار می‌رود و هم به دفتر — و تا آن لحظه هیچ اثری ندارد.**
 *
 * سه مرزی که بی‌آن‌ها این مسیر خطرناک است و اینجا صریح سنجیده می‌شوند:
 *
 *   • پیش‌نویس تا ثبت **شماره نمی‌گیرد** و موجودی را تکان نمی‌دهد
 *   • رسید ثبت‌شده تغییر نمی‌کند — نه سطر، نه هزینه، نه سرآیند
 *   • هزینه حمل روی بهای تمام‌شده می‌نشیند، و جمعش با کل هزینه یکی است
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "pg";
import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import { createDb, type DbHandle } from "../src/db/client.ts";
import { createDisposableDb, type DisposableDb } from "./helpers/disposable-db.ts";
import { AuthService } from "../src/auth/service.ts";
import { hashSecret } from "../src/auth/password.ts";
import { buildApp } from "../src/http/app.ts";
import { loadConfig } from "../src/lib/config.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = DATABASE_URL ? false : "DATABASE_URL تنظیم نشده — تست یکپارچه رد شد";

const BRANCH = "00000000-0000-7000-8000-000000000001";
const STORE_WH = "00000000-0000-7000-8000-000000000101";

interface ReceiptBody {
  id: string;
  number: string | null;
  status: string;
  goodsAmount: string;
  chargesAmount: string;
  taxAmount: string;
  supplierPayable: string;
  thirdPartyPayable: string;
  lines: {
    id: string;
    qty: string;
    unitPrice: string;
    lineAmount: string;
    chargeAlloc: string;
    landedUnitCost: string;
  }[];
  charges: { id: string; amount: string }[];
}

describe("رسید خرید", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let app: FastifyInstance;

  const suffix = `p${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const PASSWORD = "رمز-خرید-و-به‌قدر-کافی-بلند";
  const keeper = `pkeeper_${suffix}`;   // انباردار
  const cashier = `pcashier_${suffix}`; // صندوق‌دار — نباید بتواند
  const manager = `pmanager_${suffix}`; // مدیر

  let supplierId = "";
  let variationA = "";
  let variationB = "";
  let barcodeA = "";
  let productId = "";

  const sessions = new Map<
    string,
    { cookies: Record<string, string>; headers: Record<string, string> }
  >();

  async function loginAs(username: string) {
    const cached = sessions.get(username);
    if (cached) return cached;
    const r = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      payload: { username, password: PASSWORD, deviceFingerprint: `fp-${suffix}-${username}` },
    });
    assert.equal(r.statusCode, 200, `ورود ${username} ناموفق: ${r.body}`);
    const csrf = r.cookies.find((c) => c.name === "labelmod_csrf")?.value ?? "";
    const out = {
      cookies: {
        labelmod_session: r.cookies.find((c) => c.name === "labelmod_session")?.value ?? "",
        labelmod_csrf: csrf,
      },
      headers: { "x-csrf-token": csrf },
    };
    sessions.set(username, out);
    return out;
  }

  /** یک پیش‌نویس تازه با تأمین‌کننده و انبار پیش‌فرض. */
  async function newDraft(user: string): Promise<ReceiptBody> {
    const s = await loginAs(user);
    const r = await app.inject({
      method: "POST",
      url: "/receipts",
      ...s,
      payload: { branchId: BRANCH, warehouseId: STORE_WH, supplierId },
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as ReceiptBody;
  }

  async function onHand(variationId: string): Promise<number> {
    const r = await sql<{ on_hand: string }>`
      SELECT coalesce(on_hand, 0) AS on_hand FROM inventory.stock_balance
       WHERE variation_id = ${variationId}::uuid AND warehouse_id = ${STORE_WH}::uuid`
      .execute(handle.db);
    return Number(r.rows[0]?.on_hand ?? 0);
  }

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);

    const hash = await hashSecret(PASSWORD);
    for (const [username, name, role] of [
      [keeper, "انباردار خرید", "warehouse"],
      [cashier, "صندوق‌دار خرید", "cashier"],
      [manager, "مدیر خرید", "admin"],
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
        .values({ user_id: u.id, role_code: role, branch_id: BRANCH })
        .execute();
    }

    const sup = await handle.db
      .insertInto("purchasing.supplier")
      .values({
        code: `S-${suffix}`,
        name: "تأمین‌کننده تست",
        mobile: null,
        phone: null,
        address: null,
        national_id: null,
        is_active: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    supplierId = sup.id;

    const product = await handle.db
      .insertInto("catalog.product")
      .values({
        code: `P-${suffix}`,
        name_internal: "پیراهن تست خرید",
        name_web: null,
        tax_rate_code: "standard",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    productId = product.id;

    barcodeA = "2000000000015";
    const a = await handle.db
      .insertInto("catalog.variation")
      .values({
        product_id: product.id,
        sku: `SKU-${suffix}-A`,
        barcode: barcodeA,
        color: "مشکی",
        size: "L",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    variationA = a.id;

    const b = await handle.db
      .insertInto("catalog.variation")
      .values({
        product_id: product.id,
        sku: `SKU-${suffix}-B`,
        barcode: "2000000000022",
        color: "سفید",
        size: "M",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    variationB = b.id;

    app = await buildApp({
      db: handle.db,
      auth: new AuthService(handle.db),
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal" }),
    });
    await app.ready();
  });

  after(async () => {
    await app?.close();
    await handle?.close();
    disposable?.drop();
  });

  // ── مجوز ───────────────────────────────────────────────────────────

  test("صندوق‌دار رسید خرید نمی‌سازد", async () => {
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "POST",
      url: "/receipts",
      ...s,
      payload: { branchId: BRANCH, warehouseId: STORE_WH, supplierId },
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, "deny");
    // فهرست برگشت از خرید همان مجوز را می‌خواهد.
    const list = await app.inject({ method: "GET", url: "/purchase-returns", ...s });
    assert.equal(list.statusCode, 403, list.body);
  });

  test("انباردار تأمین‌کننده تازه نمی‌سازد — تفصیلی، کار حسابداری است", async () => {
    const s = await loginAs(keeper);
    const r = await app.inject({
      method: "POST",
      url: "/suppliers",
      ...s,
      payload: { code: `S2-${suffix}`, name: "تأمین‌کننده دوم" },
    });
    assert.equal(r.statusCode, 403, r.body);

    // ولی فهرست را می‌بیند — بدون آن نمی‌تواند رسید بزند.
    const list = await app.inject({ method: "GET", url: "/suppliers", ...s });
    assert.equal(list.statusCode, 200, list.body);
    assert.ok((list.json() as unknown[]).length >= 1);
  });

  test("مدیر تأمین‌کننده می‌سازد و تفصیلی می‌گیرد", async () => {
    const s = await loginAs(manager);
    const r = await app.inject({
      method: "POST",
      url: "/suppliers",
      ...s,
      payload: { code: `S3-${suffix}`, name: "تأمین‌کننده سوم", mobile: "09120000000" },
    });
    assert.equal(r.statusCode, 201, r.body);
    // بدون شماره تفصیلی، گردش حساب این تأمین‌کننده از دفتر ساختنی نیست.
    assert.ok(Number(r.json().tafsiliNo) > 0, "شماره تفصیلی نگرفت");

    // ساخت طرف حساب بدهی، ردّ حسابرسی دارد — مثل مشتری. بی آن «چه کسی این
    // تأمین‌کننده را ساخت» از دفتر حسابرسی جواب نداشت.
    const audit = await sql<{ actor: string; code: string; name: string }>`
      SELECT u.username AS actor, a.after->>'code' AS code, a.after->>'name' AS name
        FROM platform.audit_log a JOIN identity.app_user u ON u.id = a.actor_id
       WHERE a.action = 'supplier.create' AND a.entity_id = ${r.json().id as string}`.execute(handle.db);
    assert.equal(audit.rows.length, 1, "ساخت تأمین‌کننده یک ردّ حسابرسی دارد");
    assert.deepEqual(audit.rows[0], { actor: manager, code: `S3-${suffix}`, name: "تأمین‌کننده سوم" });
  });

  // ── پیش‌نویس ───────────────────────────────────────────────────────

  test("پیش‌نویس شماره نمی‌گیرد و موجودی را تکان نمی‌دهد", async () => {
    const before = await onHand(variationA);
    const draft = await newDraft(keeper);

    assert.equal(draft.number, null, "پیش‌نویس نباید شماره بگیرد");
    assert.equal(draft.status, "draft");
    assert.equal(await onHand(variationA), before, "پیش‌نویس نباید موجودی را عوض کند");
  });

  test("قلم با بارکد اضافه می‌شود؛ همان قیمت روی یک سطر جمع می‌شود", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);

    for (const _ of [1, 2]) {
      const r = await app.inject({
        method: "POST",
        url: `/receipts/${draft.id}/lines`,
        ...s,
        payload: { barcode: barcodeA, qty: "3", unitPrice: "1000000" },
      });
      assert.equal(r.statusCode, 201, r.body);
    }

    const after = (await app.inject({
      method: "GET",
      url: `/receipts/${draft.id}`,
      ...s,
    })).json() as ReceiptBody;

    assert.equal(after.lines.length, 1, "دو بار همان کالا با همان قیمت = یک سطر");
    assert.equal(after.lines[0]?.qty, "6.000");
    assert.equal(after.goodsAmount, "6000000");
  });

  // ── جست‌وجو و افزودن گروهی ───────────────────────────────────────

  test("جست‌وجوی رسید: نام، کد و بارکد دقیق؛ صندوق‌دار نه", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const search = (q: string, sess = s) => app.inject({ method: "GET", url: `/receipts/${draft.id}/products?q=${encodeURIComponent(q)}`, ...sess });
    for (const q of ["پیراهن تست", "پيراهن تست", `P-${suffix}`]) {
      const r = await search(q);
      assert.equal(r.statusCode, 200, r.body);
      assert.ok((r.json() as { products: { id: string }[] }).products.some((p) => p.id === productId), q);
    }
    const byBarcode = (await search(barcodeA)).json() as { products: { id: string; variationCount: number }[]; exactVariationId: string | null };
    assert.equal(byBarcode.products[0]?.id, productId, "کالای بارکد دقیق اول فهرست");
    assert.equal(byBarcode.products[0]?.variationCount, 2);
    assert.equal(byBarcode.exactVariationId, variationA);
    const vars = await app.inject({ method: "GET", url: `/receipts/${draft.id}/products/${productId}/variations`, ...s });
    assert.equal(vars.statusCode, 200, vars.body);
    assert.deepEqual((vars.json() as { variations: { id: string }[] }).variations.map((v) => v.id).sort(), [variationA, variationB].sort());
    const c = await loginAs(cashier);
    assert.equal((await search("پیراهن", c)).statusCode, 403);

    // شناسهٔ دقیق که با نام کالای دیگری هم جور است: کالای دقیق اول فهرست و صریح.
    const term = `EXACT-${suffix}`.slice(0, 24);
    const mk = async (code: string, name: string, sku: string) => {
      const p = await handle.db.insertInto("catalog.product").values({ code, name_internal: name, name_web: null, tax_rate_code: "standard" }).returning("id").executeTakeFirstOrThrow();
      await handle.db.insertInto("catalog.variation").values({ product_id: p.id, sku, color: "آبی", size: "M", status: "active" }).execute();
      return p.id;
    };
    const decoy = await mk(`D-${suffix}`.slice(0, 24), `آ ${term} کالای دیگر`, `D-${suffix}-1`); // الفبایی جلوتر
    const exactId = await mk(term, "کالای دقیق", term);
    const both = (await search(term)).json() as { products: { id: string }[]; exactProductId: string | null };
    assert.deepEqual(both.products.map((p) => p.id).slice(0, 2), [exactId, decoy], "کالای دقیق اول، حتی وقتی با نام هم پیدا شده");
    assert.equal(both.exactProductId, exactId);
  });

  test("افزودن گروهی: همه یا هیچ، ادغام با سطر هم‌قیمت، Idempotency", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const bulk = (lines: unknown[], key?: string) => app.inject({
      method: "POST", url: `/receipts/${draft.id}/lines/bulk`, ...s,
      headers: { ...s.headers, ...(key ? { "idempotency-key": key } : {}) },
      payload: { lines },
    });
    const read = async () => (await app.inject({ method: "GET", url: `/receipts/${draft.id}`, ...s })).json() as ReceiptBody;

    const first = await bulk([
      { variationId: variationA, qty: "2", unitPrice: "1000000" },
      { variationId: variationB, qty: "3.5", unitPrice: "1000000" },
    ], `bulk-${suffix}`);
    assert.equal(first.statusCode, 201, first.body);
    assert.equal((first.json() as ReceiptBody).lines.length, 2);
    assert.equal((first.json() as ReceiptBody).goodsAmount, "5500000", "جمع در SQL: ۲ + ۳٫۵ قلم × ۱٬۰۰۰٬۰۰۰");

    // همان کلید = Replay، نه قلم دوباره.
    const replay = await bulk([
      { variationId: variationA, qty: "2", unitPrice: "1000000" },
      { variationId: variationB, qty: "3.5", unitPrice: "1000000" },
    ], `bulk-${suffix}`);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal((await read()).goodsAmount, "5500000");

    // همان قیمت روی سطر موجود جمع می‌شود؛ قیمت دیگر سطر تازه.
    assert.equal((await bulk([{ variationId: variationA, qty: "1", unitPrice: "1000000" }])).statusCode, 201);
    assert.equal((await bulk([{ variationId: variationA, qty: "1", unitPrice: "1200000" }])).statusCode, 201);
    const after = await read();
    assert.equal(after.lines.length, 3);
    assert.deepEqual(after.lines.map((l) => `${l.qty}@${l.unitPrice}`).sort(), ["1.000@1200000", "3.000@1000000", "3.500@1000000"]);

    // همه یا هیچ: یک قلم ناموجود، هیچ قلمی از این درخواست نمی‌نشیند.
    const partial = await bulk([
      { variationId: variationB, qty: "5", unitPrice: "1000000" },
      { variationId: "00000000-0000-7000-8000-00000000dead", qty: "1", unitPrice: "1000000" },
    ]);
    assert.equal(partial.statusCode, 404, partial.body);
    assert.equal((await read()).goodsAmount, after.goodsAmount, "نیمی از گروه ننشست");

    // تکرار یک تنوع در یک درخواست، تعداد صفر، و مبلغ اعشاری ۴۰۰ هستند.
    for (const lines of [
      [{ variationId: variationA, qty: "1", unitPrice: "1000000" }, { variationId: variationA, qty: "2", unitPrice: "1000000" }],
      [{ variationId: variationA, qty: "0", unitPrice: "1000000" }],
      [{ variationId: variationA, qty: "1", unitPrice: "1000.5" }],
      [],
    ]) assert.equal((await bulk(lines)).statusCode, 400, JSON.stringify(lines));

    // شکست **درون** تراکنش (قلم دوم سرریز مبلغ سطر): قلم اول هم نمی‌نشیند.
    const overflow = await bulk([
      { variationId: variationB, qty: "1", unitPrice: "1000000" },
      { variationId: variationA, qty: "99999999999", unitPrice: "999999999999999" },
    ]);
    assert.notEqual(overflow.statusCode, 201, overflow.body);
    const afterOverflow = await read();
    assert.equal(afterOverflow.goodsAmount, after.goodsAmount, "قلم اولِ گروهِ شکست‌خورده هم برگشت");
    assert.equal(afterOverflow.lines.length, after.lines.length);

    const c = await loginAs(cashier);
    const denied = await app.inject({ method: "POST", url: `/receipts/${draft.id}/lines/bulk`, ...c,
      payload: { lines: [{ variationId: variationA, qty: "1", unitPrice: "1000000" }] } });
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal((await read()).goodsAmount, after.goodsAmount);
  });

  test("بازپخش گروه پس از بایگانی همان نتیجه را می‌دهد؛ کلید تازه رد می‌شود", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const request = (key: string) => app.inject({ method: "POST", url: `/receipts/${draft.id}/lines/bulk`, ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { lines: [{ variationId: variationA, qty: "2", unitPrice: "1000000" }] } });
    const first = await request(`archive-replay-${suffix}`);
    assert.equal(first.statusCode, 201, first.body);
    await handle.db.updateTable("catalog.variation").set({ status: "archived" }).where("id", "=", variationA).execute();
    try {
      const replay = await request(`archive-replay-${suffix}`);
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.json().replayed, true);
      assert.deepEqual(replay.json().lines, first.json().lines);
      const fresh = await request(`archive-new-${suffix}`);
      assert.equal(fresh.statusCode, 409, fresh.body);
      assert.equal(fresh.json().error.code, "variation_archived");
      const read = await app.inject({ method: "GET", url: `/receipts/${draft.id}`, ...s });
      assert.equal(read.json().goodsAmount, "2000000");
    } finally {
      await handle.db.updateTable("catalog.variation").set({ status: "active" }).where("id", "=", variationA).execute();
    }
  });

  test("بایگانی هم‌زمان پیش از درج گروه برنده می‌شود؛ هیچ قلم یا Inbox باقی نمی‌ماند", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const gate = new Client({ connectionString: disposable!.ownerUrl });
    const key = `archive-race-${suffix}`;
    let pending: Promise<Awaited<ReturnType<typeof app.inject>>> | undefined;
    await gate.connect();
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT id FROM purchasing.receipt WHERE id=$1 FOR UPDATE", [draft.id]);
      await gate.query("UPDATE catalog.variation SET status='archived' WHERE id=$1", [variationB]);
      pending = app.inject({ method: "POST", url: `/receipts/${draft.id}/lines/bulk`, ...s,
        headers: { ...s.headers, "idempotency-key": key }, payload: { lines: [
          { variationId: variationA, qty: "1", unitPrice: "1000000" },
          { variationId: variationB, qty: "1", unitPrice: "1000000" },
        ] } });
      // inject تنبل است؛ درخواست را پیش از مشاهدهٔ قفل راه می‌اندازیم.
      const response = Promise.resolve(pending);
      let blocked = false;
      for (const deadline = Date.now() + 10000; Date.now() < deadline;) {
        await gate.query("SELECT pg_stat_clear_snapshot()");
        const r = await gate.query<{ blocked: boolean }>(`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`);
        if (r.rows[0]!.blocked) { blocked = true; break; }
        await pause(20);
      }
      assert.equal(blocked, true, "درخواست واقعاً به قفل نشست بایگانی رسید");
      await gate.query("COMMIT");
      const result = await response;
      assert.equal(result.statusCode, 409, result.body);
      assert.equal(result.json().error.code, "variation_archived");
      const read = await app.inject({ method: "GET", url: `/receipts/${draft.id}`, ...s });
      assert.equal(read.json().lines.length, 0);
      const inbox = await handle.db.selectFrom("platform.inbox_message").select("event_id")
        .where("source", "=", "api.receipt.line.bulk").where("event_id", "=", key).execute();
      assert.equal(inbox.length, 0);
    } finally {
      await gate.query("ROLLBACK");
      await pending;
      await gate.query("UPDATE catalog.variation SET status='active' WHERE id=$1", [variationB]);
      await gate.end();
    }
  });

  test("افزودن گروهی به رسید ثبت‌شده رد می‌شود و چیزی نمی‌نشیند", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const one = await app.inject({ method: "POST", url: `/receipts/${draft.id}/lines`, ...s, payload: { variationId: variationA, qty: "1", unitPrice: "1000000" } });
    assert.equal(one.statusCode, 201, one.body);
    const posted = await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });
    assert.equal(posted.statusCode, 200, posted.body);
    const r = await app.inject({ method: "POST", url: `/receipts/${draft.id}/lines/bulk`, ...s,
      payload: { lines: [{ variationId: variationB, qty: "1", unitPrice: "1000000" }] } });
    assert.equal(r.statusCode, 409, r.body);
    const after = (await app.inject({ method: "GET", url: `/receipts/${draft.id}`, ...s })).json() as ReceiptBody;
    assert.equal(after.lines.length, 1);
  });

  test("همان کالا با قیمت متفاوت، سطر جدا می‌گیرد", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);

    for (const price of ["1000000", "1200000"]) {
      const r = await app.inject({
        method: "POST",
        url: `/receipts/${draft.id}/lines`,
        ...s,
        payload: { variationId: variationA, qty: "2", unitPrice: price },
      });
      assert.equal(r.statusCode, 201, r.body);
    }

    const after = (await app.inject({
      method: "GET",
      url: `/receipts/${draft.id}`,
      ...s,
    })).json() as ReceiptBody;

    // دو نرخ روی یک فاکتور، دو سطر واقعی‌اند. ادغامشان یعنی یکی از دو
    // نرخ پاک شود و بهای تمام‌شده هیچ‌کدام نباشد.
    assert.equal(after.lines.length, 2);
    assert.equal(after.goodsAmount, "4400000");
    const posted = await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });
    assert.equal(posted.statusCode, 409, posted.body);
    assert.match(posted.json().error.message, /نرخ.*متفاوت/);
    const unchanged = await sql<{status:string; number:string|null; movements:string; entries:string}>`
      SELECT status,number,
        (SELECT count(*)::text FROM inventory.stock_movement WHERE ref_id=${draft.id}::uuid) AS movements,
        (SELECT count(*)::text FROM ledger.journal_entry WHERE ref_id=${draft.id}::uuid) AS entries
      FROM purchasing.receipt WHERE id=${draft.id}::uuid`.execute(handle.db);
    assert.deepEqual(unchanged.rows[0], { status: "draft", number: null, movements: "0", entries: "0" });
  });

  test("هزینه تخصیص‌یافته نباید برای یک SKU چند بهای متفاوت و وابسته به ترتیب بسازد", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    // درج مستقیم دو سطر، تا ادغامِ رابط نتواند نگهبان SQL را از آزمون پنهان کند.
    await sql`INSERT INTO purchasing.receipt_line(receipt_id,variation_id,qty,unit_price,line_amount)
      VALUES(${draft.id}::uuid,${variationA}::uuid,1,1000000,1000000),
            (${draft.id}::uuid,${variationA}::uuid,1,1000000,1000000)`.execute(handle.db);
    const charge = await app.inject({ method: "POST", url: `/receipts/${draft.id}/charges`, ...s,
      payload: { chargeType: "حمل", amount: "1", allocation: "by_qty", paidFrom: "payable", payeeType: "supplier" } });
    assert.equal(charge.statusCode, 201, charge.body);
    const before = await onHand(variationA);
    const posted = await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });
    assert.equal(posted.statusCode, 409, posted.body);
    assert.match(posted.json().error.message, /نرخ.*متفاوت/);
    assert.equal(await onHand(variationA), before);
    const entries = await sql<{n:string}>`SELECT count(*)::text AS n FROM ledger.journal_entry WHERE ref_id=${draft.id}::uuid`.execute(handle.db);
    assert.equal(entries.rows[0]!.n, "0");
  });

  test("چند سطر یک SKU با نرخ و بهای یکسان همچنان قابل ثبت است", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    await sql`INSERT INTO purchasing.receipt_line(receipt_id,variation_id,qty,unit_price,line_amount)
      VALUES(${draft.id}::uuid,${variationA}::uuid,1,1000000,1000000),
            (${draft.id}::uuid,${variationA}::uuid,2,1000000,2000000)`.execute(handle.db);
    const before = await onHand(variationA);
    const posted = await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });
    assert.equal(posted.statusCode, 200, posted.body);
    assert.equal(await onHand(variationA), before + 3);
    assert.equal(posted.json().status, "posted");
  });

  test("تعداد اعشاری درست حساب می‌شود — محاسبه در SQL است، نه bigint", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);

    const r = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "2.5", unitPrice: "1000001" },
    });
    assert.equal(r.statusCode, 201, r.body);

    // 2.5 × 1٬000٬001 = 2٬500٬002.5 → round → 2٬500٬003
    // با تقسیم صحیح bigint، ۲٬۵۰۰٬۰۰۲ درمی‌آمد و با جمع دیتابیس
    // نمی‌خواند.
    assert.equal((r.json() as ReceiptBody).goodsAmount, "2500003");
  });

  test("Idempotency-Key تکراری، قلم دوم نمی‌سازد", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const key = `line-${suffix}-${Math.random()}`;

    const first = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { variationId: variationA, qty: "4", unitPrice: "900000" },
    });
    const second = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      headers: { ...s.headers, "idempotency-key": key },
      payload: { variationId: variationA, qty: "4", unitPrice: "900000" },
    });

    assert.equal(first.statusCode, 201, first.body);
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().replayed, true);

    const body = second.json() as ReceiptBody;
    assert.equal(body.lines.length, 1);
    assert.equal(body.lines[0]?.qty, "4.000", "Retry نباید تعداد را دو برابر کند");
  });

  // ── ثبت ────────────────────────────────────────────────────────────

  test("ثبت: شماره، موجودی، سند — و هزینه حمل روی بهای تمام‌شده", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const beforeA = await onHand(variationA);
    const beforeB = await onHand(variationB);

    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "10", unitPrice: "1000000" },
    });
    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationB, qty: "10", unitPrice: "1000000" },
    });

    const charge = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/charges`,
      ...s,
      payload: {
        chargeType: "حمل",
        amount: "2000000",
        allocation: "by_value",
        paidFrom: "payable",
        payeeType: "other",
        payeeName: "باربری",
      },
    });
    assert.equal(charge.statusCode, 201, charge.body);

    // فهرست رسیدها (طرح ۱۰): جمع تعداد و هزینهٔ جانبی از SQL، و نوع و روش هر هزینه.
    const listed = await app.inject({ method: "GET", url: "/receipts?status=draft&limit=200", ...s });
    assert.equal(listed.statusCode, 200, listed.body);
    const row = (listed.json() as Array<{ id: string; totalQty: string; chargesAmount: string; charges: unknown; lineCount: number }>)
      .find((r) => r.id === draft.id);
    assert.ok(row, "رسید در فهرست است");
    assert.deepEqual({ lineCount: row.lineCount, totalQty: Number(row.totalQty), chargesAmount: row.chargesAmount, charges: row.charges },
      { lineCount: 2, totalQty: 20, chargesAmount: "2000000", charges: [{ chargeType: "حمل", allocation: "by_value" }] });

    const posted = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/post`,
      ...s,
    });
    assert.equal(posted.statusCode, 200, posted.body);

    const body = posted.json() as ReceiptBody;
    assert.match(body.number ?? "", /^P-\d{4}-\d{6}$/, `شماره نگرفت: ${body.number}`);
    assert.equal(body.status, "posted");

    assert.equal(await onHand(variationA), beforeA + 10);
    assert.equal(await onHand(variationB), beforeB + 10);

    // هزینه ۲٬۰۰۰٬۰۰۰ روی دو سطر هم‌مبلغ → یک میلیون هرکدام →
    // بهای هر واحد ۱٬۱۰۰٬۰۰۰.
    for (const line of body.lines) {
      assert.equal(line.chargeAlloc, "1000000");
      assert.equal(line.landedUnitCost, "1100000");
    }

    // جمع تخصیص باید **دقیقاً** برابر کل هزینه باشد — وگرنه دفتر و
    // انبار از هم جدا می‌افتند.
    const allocated = body.lines.reduce((a, l) => a + BigInt(l.chargeAlloc), 0n);
    assert.equal(allocated, 2000000n);

    // هزینه بر عهده شخص ثالث است، پس بدهی تأمین‌کننده فقط بهای کالاست.
    assert.equal(body.supplierPayable, "20000000");
    assert.equal(body.thirdPartyPayable, "2000000");

    // سند حسابداری باید متوازن باشد — و به همین رسید بچسبد.
    const entry = await sql<{ n: string; diff: string }>`
      SELECT count(*) AS n,
             coalesce(sum(l.debit) - sum(l.credit), 0) AS diff
        FROM ledger.journal_entry e
        JOIN ledger.journal_line l ON l.entry_id = e.id
       WHERE e.ref_type = 'purchase_receipt' AND e.ref_id = ${draft.id}::uuid`
      .execute(handle.db);
    assert.ok(Number(entry.rows[0]?.n) > 0, "سندی برای این رسید ساخته نشد");
    assert.equal(entry.rows[0]?.diff, "0", "سند نامتوازن");
  });

  test("رسید ثبت‌شده تغییر نمی‌کند", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "1", unitPrice: "500000" },
    });
    const posted = (await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/post`,
      ...s,
    })).json() as ReceiptBody;
    assert.equal(posted.status, "posted");

    const addLine = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationB, qty: "1", unitPrice: "500000" },
    });
    assert.equal(addLine.statusCode, 409, addLine.body);
    assert.equal(addLine.json().error.code, "receipt_posted");

    const patchHead = await app.inject({
      method: "PATCH",
      url: `/receipts/${draft.id}`,
      ...s,
      payload: { taxAmount: "1" },
    });
    assert.equal(patchHead.statusCode, 409, patchHead.body);

    const removeLine = await app.inject({
      method: "DELETE",
      url: `/receipts/${draft.id}/lines/${posted.lines[0]?.id}`,
      ...s,
    });
    assert.equal(removeLine.statusCode, 409, removeLine.body);
  });

  test("ثبت دوباره با همان کلید، محموله را دو بار وارد نمی‌کند", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "7", unitPrice: "800000" },
    });

    const before = await onHand(variationA);
    const key = `post-${suffix}-${Math.random()}`;
    const headers = { ...s.headers, "idempotency-key": key };

    const first = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/post`,
      ...s,
      headers,
    });
    const second = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/post`,
      ...s,
      headers,
    });

    assert.equal(first.statusCode, 200, first.body);
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().replayed, true);
    assert.equal(await onHand(variationA), before + 7, "Replay نباید دوباره وارد کند");
  });

  test("رسید بدون قلم ثبت نمی‌شود", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const r = await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "empty_receipt");
  });

  test("ابطال پیش‌نویس؛ شماره‌ای مصرف نمی‌شود", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);

    const cancelled = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/cancel`,
      ...s,
    });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal((cancelled.json() as ReceiptBody).status, "cancelled");
    assert.equal((cancelled.json() as ReceiptBody).number, null);

    const posted = await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });
    assert.notEqual(posted.statusCode, 200, "رسید باطل‌شده نباید ثبت شود");
  });

  test("هزینه از خزانه بدون حساب پرداخت‌کننده رد می‌شود", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const r = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/charges`,
      ...s,
      payload: { chargeType: "ترخیص", amount: "100000", paidFrom: "treasury" },
    });
    assert.equal(r.statusCode, 400, r.body);
  });

  test("هزینه «بدون تخصیص» به بهای کالا نمی‌رود", async () => {
    // رگرسیون مهاجرت ۰۲۶: تا پیش از آن، این هزینه تمامش روی آخرین
    // قلم می‌نشست — گزینه‌ای که می‌گفت «به بها نرو» همه‌اش را روی یک
    // قلم دلخواه می‌گذاشت و هیچ خطایی هم نمی‌داد.
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);

    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "2", unitPrice: "1000000" },
    });
    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationB, qty: "2", unitPrice: "1000000" },
    });

    const charge = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/charges`,
      ...s,
      payload: {
        chargeType: "بسته‌بندی",
        amount: "600000",
        allocation: "none",
        paidFrom: "payable",
        payeeType: "other",
        expenseAccountCode: "6103",
      },
    });
    assert.equal(charge.statusCode, 201, charge.body);

    const posted = (await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/post`,
      ...s,
    })).json() as ReceiptBody;
    assert.equal(posted.status, "posted");

    for (const line of posted.lines) {
      assert.equal(line.chargeAlloc, "0", "هیچ سطری نباید سهمی از این هزینه بگیرد");
      assert.equal(line.landedUnitCost, "1000000", "بهای واحد نباید بالا برود");
    }

    const expense = await sql<{ debit: string }>`
      SELECT coalesce(sum(l.debit), 0) AS debit
        FROM ledger.journal_entry e
        JOIN ledger.journal_line l ON l.entry_id = e.id
       WHERE e.ref_type = 'purchase_receipt' AND e.ref_id = ${draft.id}::uuid
         AND l.account_code = '6103'`.execute(handle.db);
    assert.equal(expense.rows[0]?.debit, "600000", "هزینه باید روی سرفصل خودش بنشیند");
  });

  test("سرفصل هزینه روی تخصیصِ واردشونده به بها رد می‌شود", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const r = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/charges`,
      ...s,
      payload: {
        chargeType: "حمل",
        amount: "1000",
        allocation: "by_value",
        expenseAccountCode: "6103",
      },
    });
    // انتخابی که اثر ندارد نباید بی‌صدا پذیرفته شود.
    assert.equal(r.statusCode, 400, r.body);
  });

  test("سرفصل غیرهزینه برای هزینه بدون تخصیص رد می‌شود", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const r = await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/charges`,
      ...s,
      payload: {
        chargeType: "بسته‌بندی",
        amount: "1000",
        allocation: "none",
        expenseAccountCode: "1101",
      },
    });

    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, "expense_account_invalid");
  });

  // ── برگشت از خرید ─────────────────────────────────────────────────

  test("برگشت از خرید: بدهی به بهای فاکتور، انبار به بهای دفتری", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);

    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "10", unitPrice: "1000000" },
    });
    // حمل ۲٬۰۰۰٬۰۰۰ روی یک سطر → سهم هر واحد ۲۰۰٬۰۰۰،
    // بهای دفتری هر واحد ۱٬۲۰۰٬۰۰۰.
    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/charges`,
      ...s,
      payload: {
        chargeType: "حمل",
        amount: "2000000",
        allocation: "by_value",
        paidFrom: "payable",
        payeeType: "other",
      },
    });
    await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });

    const before = await onHand(variationA);

    const view = (await app.inject({
      method: "GET",
      url: `/receipts/${draft.id}/returnable`,
      ...s,
    })).json() as {
      lines: { receiptLineId: string; remainingQty: string; landedUnitCost: string }[];
    };
    const sources = await app.inject({method:"GET",url:`/purchase-returns/sources?branchId=${BRANCH}&search=${encodeURIComponent("پیراهن تست خرید")}`,...s});
    assert.equal(sources.statusCode,200,sources.body);
    assert.ok(sources.json().rows.some((row:{id:string;remaining:string})=>row.id===draft.id && row.remaining==="10.000"));
    const timeline = await app.inject({method:"GET",url:`/variations/${variationA}/movements`,...await loginAs(manager)});
    assert.equal(timeline.statusCode,200,timeline.body);
    assert.ok(timeline.json().rows.some((row:{kind:string;qty:string;document:string})=>row.kind==="purchase_receipt" && Number(row.qty)===10 && row.document));
    assert.equal(view.lines[0]?.remainingQty, "10.000");
    assert.equal(view.lines[0]?.landedUnitCost, "1200000", "بهای دفتری شامل حمل است");

    // پیش‌نمایش (مهاجرت ۱۱۵): همان پنج عدد ثبت، از SQL؛ هیچ اثری ندارد.
    const lineId = view.lines[0]?.receiptLineId;
    const previewOf = (lines: unknown) => app.inject({ method: "POST", url: `/receipts/${draft.id}/return-preview`, ...s, payload: { lines } });
    const preview = await previewOf([{ receiptLineId: lineId, qty: "2" }]);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(await onHand(variationA), before, "پیش‌نمایش موجودی را دست نمی‌زند");
    const over = await previewOf([{ receiptLineId: lineId, qty: "11" }]);
    assert.equal(over.statusCode, 409, over.body);
    assert.match(over.json().error.message, /بیشتر از آنچه رسید شده/);
    assert.equal((await previewOf([{ receiptLineId: lineId, qty: "1" }, { receiptLineId: lineId, qty: "1" }])).statusCode, 409);
    assert.equal((await previewOf([])).statusCode, 400);

    const posted = await app.inject({
      method: "POST",
      url: "/purchase-returns",
      ...s,
      headers: { ...s.headers, "idempotency-key": `purchase-return-value-${suffix}` },
      payload: {
        receiptId: draft.id,
        reasonCode: "quality",
        lines: [{ receiptLineId: view.lines[0]?.receiptLineId, qty: "2" }],
      },
    });
    assert.equal(posted.statusCode, 201, posted.body);

    const body = posted.json() as {
      number: string | null;
      status: string;
      goodsAmount: string;
      costAmount: string;
      chargeLoss: string;
    };
    assert.match(body.number ?? "", /^PR-\d{4}-\d{6}$/, `شماره نگرفت: ${body.number}`);
    assert.equal(body.status, "posted");
    // این سه عدد قلب موضوع‌اند: بدهی به بهای فاکتور، انبار به بهای
    // دفتری، و تفاوتشان حملی که برنمی‌گردد.
    assert.equal(body.goodsAmount, "2000000");
    assert.equal(body.costAmount, "2400000");
    assert.equal(body.chargeLoss, "400000");
    assert.deepEqual(preview.json(), { goodsAmount: "2000000", costAmount: "2400000", taxAmount: "0", chargeLoss: "400000", payableReduction: "2000000" },
      "پیش‌نمایش همان عدد ثبت است");
    assert.equal((posted.json() as { payableReduction: string }).payableReduction, preview.json().payableReduction, "کاهش بدهی برگهٔ ثبت‌شده = پیش‌نمایش");

    // فهرست برگه‌ها (طرح ۱۰): همان مبلغ‌های ثبت‌شده، نه محاسبهٔ تازه.
    const listed = await app.inject({ method: "GET", url: "/purchase-returns?limit=200", ...s });
    assert.equal(listed.statusCode, 200, listed.body);
    const item = (listed.json() as { returns: Array<Record<string, unknown>> }).returns.find((r) => r.number === body.number);
    assert.ok(item, "برگه در فهرست است");
    assert.deepEqual(
      { goods: item.goodsAmount, cost: item.costAmount, loss: item.chargeLoss, qty: Number(item.totalQty), lines: item.lineCount, status: item.status },
      { goods: "2000000", cost: "2400000", loss: "400000", qty: 2, lines: 1, status: "posted" });
    assert.equal(item.receiptNumber, (await app.inject({ method: "GET", url: `/receipts/${draft.id}`, ...s })).json().number);
    assert.match(String(item.firstItem), /\S/);

    assert.equal(await onHand(variationA), before - 2);

    const entry = await sql<{ payable: string; inventory: string; loss: string; diff: string }>`
      SELECT coalesce(sum(l.debit)  FILTER (WHERE l.account_code = '2101'), 0) AS payable,
             coalesce(sum(l.credit) FILTER (WHERE l.account_code = '1301'), 0) AS inventory,
             coalesce(sum(l.debit)  FILTER (WHERE l.account_code = '5102'), 0) AS loss,
             coalesce(sum(l.debit) - sum(l.credit), 0) AS diff
        FROM ledger.journal_entry e
        JOIN ledger.journal_line l ON l.entry_id = e.id
       WHERE e.ref_type = 'purchase_return'`
      .execute(handle.db);
    assert.equal(entry.rows[0]?.payable, "2000000");
    assert.equal(entry.rows[0]?.inventory, "2400000");
    assert.equal(entry.rows[0]?.loss, "400000");
    assert.equal(entry.rows[0]?.diff, "0", "سند نامتوازن");
  });

  test("یافتن رسید از روی شماره، سمت سرور", async () => {
    // فیلتر روی فهرست کافی نبود: فهرست سقف دارد و رسید سه ماه پیش در
    // آن نیست.
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "1", unitPrice: "100000" },
    });
    const posted = (await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/post`,
      ...s,
    })).json() as ReceiptBody;

    const found = await app.inject({
      method: "GET",
      url: `/receipts/lookup?number=${encodeURIComponent(posted.number ?? "")}&branchId=${BRANCH}`,
      ...s,
    });
    assert.equal(found.statusCode, 200, found.body);
    assert.equal((found.json() as ReceiptBody).id, draft.id);

    const missing = await app.inject({
      method: "GET",
      url: `/receipts/lookup?number=P-0000-000000&branchId=${BRANCH}`,
      ...s,
    });
    assert.equal(missing.statusCode, 404, missing.body);
  });

  test("بیشتر از باقی‌مانده برنمی‌گردد", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    await app.inject({
      method: "POST",
      url: `/receipts/${draft.id}/lines`,
      ...s,
      payload: { variationId: variationB, qty: "3", unitPrice: "1000000" },
    });
    await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });

    const view = (await app.inject({
      method: "GET",
      url: `/receipts/${draft.id}/returnable`,
      ...s,
    })).json() as { lines: { receiptLineId: string }[] };

    const r = await app.inject({
      method: "POST",
      url: "/purchase-returns",
      ...s,
      headers: { ...s.headers, "idempotency-key": `purchase-return-excess-${suffix}` },
      payload: {
        receiptId: draft.id,
        reasonCode: "quality",
        lines: [{ receiptLineId: view.lines[0]?.receiptLineId, qty: "4" }],
      },
    });
    assert.notEqual(r.statusCode, 201, "۴ عدد از ۳ عدد رسیدشده نباید برگردد");
  });

  test("رسید ثبت‌نشده برگشت ندارد", async () => {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const r = await app.inject({
      method: "GET",
      url: `/receipts/${draft.id}/returnable`,
      ...s,
    });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "receipt_not_posted");
  });

  test("قلمی از رسید دیگر، برگشت نمی‌خورد", async () => {
    // بدون این بررسی، یک شناسه از رسید دیگر می‌توانست بهای آن رسید را
    // برگرداند در حالی که بدهی این تأمین‌کننده کم می‌شد.
    const s = await loginAs(keeper);

    const a = await newDraft(keeper);
    await app.inject({
      method: "POST",
      url: `/receipts/${a.id}/lines`,
      ...s,
      payload: { variationId: variationA, qty: "2", unitPrice: "500000" },
    });
    await app.inject({ method: "POST", url: `/receipts/${a.id}/post`, ...s });

    const b = await newDraft(keeper);
    await app.inject({
      method: "POST",
      url: `/receipts/${b.id}/lines`,
      ...s,
      payload: { variationId: variationB, qty: "2", unitPrice: "500000" },
    });
    await app.inject({ method: "POST", url: `/receipts/${b.id}/post`, ...s });

    const viewB = (await app.inject({
      method: "GET",
      url: `/receipts/${b.id}/returnable`,
      ...s,
    })).json() as { lines: { receiptLineId: string }[] };

    const r = await app.inject({
      method: "POST",
      url: "/purchase-returns",
      ...s,
      headers: { ...s.headers, "idempotency-key": `purchase-return-foreign-line-${suffix}` },
      payload: {
        receiptId: a.id,
        reasonCode: "quality",
        lines: [{ receiptLineId: viewB.lines[0]?.receiptLineId, qty: "1" }],
      },
    });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "line_not_in_receipt");
  });

  test("فهرست حساب‌های پرداخت، صندوق فروشگاه را نشان نمی‌دهد", async () => {
    const s = await loginAs(keeper);
    const r = await app.inject({ method: "GET", url: "/purchasing/pay-accounts", ...s });
    assert.equal(r.statusCode, 200, r.body);
    const kinds = (r.json() as { kind: string }[]).map((a) => a.kind);
    // دیتابیس هم ردش می‌کند؛ ولی گزینه‌ای که سرور ردش می‌کند، تله است.
    assert.ok(!kinds.includes("cash_box"), "صندوق فروشگاه نباید در فهرست باشد");
    assert.ok(kinds.length > 0, "فهرست نباید خالی باشد");
  });

  test("حساب پرداخت شعبه دیگر نه افشا می‌شود و نه روی رسید پذیرفته", async () => {
    const otherBranch = await handle.db
      .insertInto("platform.branch")
      .values({ code: `OTHER-${suffix}`, name: "شعبه دیگر", is_active: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    const foreignAccount = await handle.db
      .insertInto("treasury.account")
      .values({
        code: `FOREIGN-${suffix}`,
        name: "بانک شعبه دیگر",
        kind: "bank",
        branch_id: otherBranch.id,
        ledger_account_code: "1102",
        is_active: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const s = await loginAs(keeper);
    const listed = await app.inject({ method: "GET", url: "/purchasing/pay-accounts", ...s });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.ok(
      !(listed.json() as { id: string }[]).some((account) => account.id === foreignAccount.id),
      "حساب شعبه دیگر نباید افشا شود",
    );

    const receipt = await newDraft(keeper);
    const added = await app.inject({
      method: "POST",
      url: `/receipts/${receipt.id}/charges`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `foreign-account-${suffix}` },
      payload: {
        chargeType: "حمل",
        amount: "1000",
        paidFrom: "treasury",
        paidAccountId: foreignAccount.id,
      },
    });
    assert.equal(added.statusCode, 403, added.body);
    assert.equal(added.json().error.code, "pay_account_forbidden");
  });

  async function retryReceipt() {
    const s = await loginAs(keeper);
    const draft = await newDraft(keeper);
    const line = await app.inject({ method: "POST", url: `/receipts/${draft.id}/lines`, ...s,
      payload: { variationId: variationB, qty: "6", unitPrice: "1000000" } });
    assert.equal(line.statusCode, 201, line.body);
    const posted = await app.inject({ method: "POST", url: `/receipts/${draft.id}/post`, ...s });
    assert.equal(posted.statusCode, 200, posted.body);
    const receipt = posted.json() as ReceiptBody;
    const payload = { receiptId: receipt.id, reasonCode: "quality",
      lines: [{ receiptLineId: receipt.lines[0]!.id, qty: "2" }] };
    const effects = async () => (await sql<{
      documents: number; movements: number; entries: number; inboxes: number; returned: string;
    }>`SELECT
      (SELECT count(*)::int FROM purchasing.purchase_return WHERE receipt_id=${receipt.id}::uuid) documents,
      (SELECT count(*)::int FROM inventory.stock_movement WHERE kind='purchase_return'
        AND ref_id IN (SELECT id FROM purchasing.purchase_return WHERE receipt_id=${receipt.id}::uuid)) movements,
      (SELECT count(*)::int FROM ledger.journal_entry WHERE ref_type='purchase_return'
        AND ref_id IN (SELECT id FROM purchasing.purchase_return WHERE receipt_id=${receipt.id}::uuid)) entries,
      (SELECT count(*)::int FROM platform.inbox_message WHERE source='api.purchase-return.create'
        AND payload->>'receiptId'=${receipt.id}) inboxes,
      (SELECT returned_qty::text FROM purchasing.receipt_line WHERE id=${receipt.lines[0]!.id}::uuid) returned`
      .execute(handle.db)).rows[0]!;
    const send = (key?: string, body = payload, actor = s) => app.inject({ method: "POST", url: "/purchase-returns",
      ...actor, headers: { ...actor.headers, ...(key === undefined ? {} : { "idempotency-key": key }) }, payload: body });
    return { payload, effects, send };
  }

  test("مرجوعی خرید بدون کلید تکرار، پیش از هر اثر مالی رد می‌شود", async () => {
    const { effects, send } = await retryReceipt();
    const before = await effects();
    const stock = await onHand(variationB);
    for (const key of [undefined, "", "   "]) {
      const response = await send(key);
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json().error.code, "idempotency_required");
      assert.deepEqual(await effects(), before);
      assert.equal(await onHand(variationB), stock);
    }
  });

  test("تکرار هم‌زمان و پس از برگشت کامل فقط همان سند را بازمی‌گرداند", async () => {
    const { payload, effects, send } = await retryReceipt();
    const stock = await onHand(variationB);
    const key = `return-retry-${suffix}`;
    const pair = await Promise.all([send(key), send(key)]);
    assert.deepEqual(pair.map(r => r.statusCode).sort(), [200, 201]);
    assert.equal(pair[0].json().id, pair[1].json().id);
    const replay = await send(key);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().id, pair[0].json().id);
    assert.deepEqual(await effects(), { documents: 1, movements: 1, entries: 1, inboxes: 1, returned: "2.000" });
    assert.equal(await onHand(variationB), stock - 2);
    const changed = await send(key, { ...payload, lines: [{ ...payload.lines[0]!, qty: "1" }] });
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(changed.json().error.code, "idempotency_key_reused");
    const otherActor = await send(key, payload, await loginAs(manager));
    assert.equal(otherActor.statusCode, 409, otherActor.body);
    assert.equal(otherActor.json().error.code, "idempotency_key_reused");
    const remainder = await send(`${key}-next`, { ...payload, lines: [{ ...payload.lines[0]!, qty: "4" }] });
    assert.equal(remainder.statusCode, 201, remainder.body);
    assert.notEqual(remainder.json().id, replay.json().id);
    const afterFullReturn = await send(key);
    assert.equal(afterFullReturn.statusCode, 200, afterFullReturn.body);
    assert.equal(afterFullReturn.json().id, replay.json().id);
    assert.deepEqual(await effects(), { documents: 2, movements: 2, entries: 2, inboxes: 2, returned: "6.000" });
    assert.equal(await onHand(variationB), stock - 6);
  });

  test("خطای مرجوعی خرید Inbox و سند نمی‌گذارد و همان کلید قابل تلاش دوباره است", async () => {
    const { payload, effects, send } = await retryReceipt();
    const before = await effects();
    const stock = await onHand(variationB);
    const key = `return-rollback-${suffix}`;
    const failed = await send(key, { ...payload, lines: [{ ...payload.lines[0]!, qty: "7" }] });
    assert.equal(failed.statusCode, 409, failed.body);
    assert.equal(failed.json().error.code, "rule_violation");
    assert.deepEqual(await effects(), before);
    assert.equal(await onHand(variationB), stock);
    const retry = await send(key);
    assert.equal(retry.statusCode, 201, retry.body);
    assert.deepEqual(await effects(), { documents: 1, movements: 1, entries: 1, inboxes: 1, returned: "2.000" });
    assert.equal(await onHand(variationB), stock - 2);
  });
});
