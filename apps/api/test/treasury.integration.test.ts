import { loginWithMfa } from "./helpers/login-with-mfa.ts";
/**
 * تست یکپارچه خزانه و چک — روی پستگرس واقعی.
 *
 * دو حوزه‌ای که تابع دیتابیس و تست SQL کامل داشتند و **هیچ مسیر API**.
 *
 * ادعای مرکزی و مالی: **پول نقدی که از کشو رد می‌شود، در شمارش پایان
 * شیفت دیده می‌شود.** بدون این، هر هزینه صندوق یک مغایرت کاذب می‌سازد
 * که هیچ‌کس نمی‌تواند توضیحش بدهد — و صندوق‌دار متهم می‌شود.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "kysely";
import pg from "pg";
import { readFile } from "node:fs/promises";
import { financialProof, compareProof } from "../src/operations/restore-checks.ts";
import type { FastifyInstance } from "fastify";
import { createDb, type DbHandle } from "../src/db/client.ts";
import { createDisposableDb, type DisposableDb } from "./helpers/disposable-db.ts";
import { AuthService } from "../src/auth/service.ts";
import { hashSecret } from "../src/auth/password.ts";
import { buildApp } from "../src/http/app.ts";
import { ChequeService } from "../src/treasury/cheque.ts";
import { TreasuryService } from "../src/treasury/transaction.ts";
import { runOnce } from "../src/lib/idempotency.ts";
import { loadConfig } from "../src/lib/config.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = DATABASE_URL ? false : "DATABASE_URL تنظیم نشده — تست یکپارچه رد شد";

const BRANCH = "00000000-0000-7000-8000-000000000001";

type Jar = { cookies: Record<string, string>; headers: Record<string, string> };

interface AccountOut {
  id: string;
  code: string;
  name: string;
  kind: string;
}

describe("خزانه و چک", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let app: FastifyInstance;
  let auth: AuthService;

  const suffix = `tr${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const PASSWORD = "رمز-خزانه-و-به‌قدر-کافی-بلند";
  const admin = `tadmin_${suffix}`;
  const cashier = `tcash_${suffix}`;
  const ids: Record<string, string> = {};
  let cashBox: AccountOut;
  let bank: AccountOut;
  let supplierId = "";
  let customerId = "";

  const jars = new Map<string, Jar>();

  async function loginAs(username: string): Promise<Jar> {
    const cached = jars.get(username);
    if (cached) return cached;
    const r = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: `10.9.0.${(jars.size % 250) + 1}`,
      payload: {
        username,
        password: PASSWORD,
        deviceFingerprint: `fp-${suffix}-${username}`,
      },
    });
    assert.equal(r.statusCode, 200, `ورود ${username} ناموفق: ${r.body}`);
    const csrf = r.cookies.find((c) => c.name === "labelmod_csrf")?.value ?? "";
    const jar: Jar = {
      cookies: {
        labelmod_session:
          r.cookies.find((c) => c.name === "labelmod_session")?.value ?? "",
        labelmod_csrf: csrf,
      },
      headers: { "x-csrf-token": csrf },
    };
    jars.set(username, jar);
    return jar;
  }

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);
    auth = new AuthService(handle.db);

    const hash = await hashSecret(PASSWORD);
    for (const [username, name, role] of [
      [admin, "مدیر خزانه", "admin"],
      [cashier, "صندوق‌دار خزانه", "cashier"],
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
      ids[role] = u.id;
    }

    const sup = await sql<{ id: string }>`
      INSERT INTO purchasing.supplier (code, name)
      VALUES (${`S-${suffix}`.slice(0, 20)}, 'تأمین‌کننده خزانه') RETURNING id`
      .execute(handle.db);
    supplierId = sup.rows[0]!.id;

    const cust = await sql<{ id: string }>`
      INSERT INTO sales.customer (full_name, mobile_normalized)
      VALUES ('مشتری چک', ${`0912${(Date.now() % 10000000).toString().padStart(7, "0")}`})
      RETURNING id`
      .execute(handle.db);
    customerId = cust.rows[0]!.id;

    app = await buildApp({
      db: handle.db,
      auth,
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal" }),
    });
    await app.ready();

    const a = await loginAs(admin);
    const accounts = (
      await app.inject({ method: "GET", url: "/treasury/accounts", ...a })
    ).json().accounts as AccountOut[];
    cashBox = accounts.find((x) => x.kind === "cash_box")!;
    bank = accounts.find((x) => x.kind === "bank")!;
    assert.ok(cashBox, "seed باید یک حساب صندوق داشته باشد");
    assert.ok(bank, "seed باید یک حساب بانک داشته باشد");
  });

  after(async () => {
    await app?.close();
    await handle?.close();
    disposable?.drop();
  });

  /** شیفت باز برای صندوق‌دار — و برمی‌گرداند شناسه‌اش را. */
  async function openShift(jar: Jar): Promise<string> {
    // ⚠️ پاسخ **خودِ شیفت** است، نه `{ shift: … }` — و برای «شیفتی
    //    نیست» بدنه‌اش `null` می‌آید، نه ۴۰۴.
    const cur = await app.inject({
      method: "GET",
      url: `/shifts/current?branchId=${BRANCH}`,
      ...jar,
    });
    if (cur.statusCode === 200) {
      const body = cur.json() as { id?: string } | null;
      if (body !== null && typeof body.id === "string") return body.id;
    }
    const r = await app.inject({
      method: "POST",
      url: "/shifts",
      ...jar,
      payload: { branchId: BRANCH, openingCash: "0" },
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  }

  // ── دروازه کشو — ادعای مالی مرکزی ────────────────────────────────────

  test("هزینه نقدی بدون شیفت باز ثبت نمی‌شود", async () => {
    const a = await loginAs(admin);
    const r = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "5000000",
        fromAccountId: cashBox.id,
        expenseAccountCode: "6102",
        note: "کرایه پیک",
      },
    });
    assert.equal(r.statusCode, 422, `انتظار ۴۲۲ بود: ${r.body}`);
    assert.equal(r.json().error.code, "no_open_shift");
  });

  test("هزینه نقدی با شیفت باز، shift_id می‌گیرد — و در شمارش دیده می‌شود", async () => {
    const c = await loginAs(cashier);
    const shiftId = await openShift(c);
    const a = await loginAs(admin);

    const r = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "3000000",
        fromAccountId: cashBox.id,
        expenseAccountCode: "6102",
        note: "کرایه پیک",
      },
    });
    assert.equal(r.statusCode, 201, r.body);

    // ⚠️ مرکزی‌ترین ادعای این تست: `shift_id` خودکار از شیفت باز
    //    گرفته شد، بدون اینکه کلاینت بفرستد.
    const row = await sql<{ shift_id: string | null; status: string }>`
      SELECT shift_id, status FROM treasury.transaction WHERE id = ${r.json().id}::uuid`
      .execute(handle.db);
    assert.equal(row.rows[0]!.shift_id, shiftId, "شیفت باز خودکار چسبید");
    assert.equal(row.rows[0]!.status, "posted", "و همان لحظه به دفتر رفت");

    // و از فهرست همان شیفت دیده می‌شود — چیزی که صفحه بستن شیفت
    // لازم دارد تا مغایرت توضیح‌دادنی باشد
    const list = await app.inject({
      method: "GET",
      url: `/treasury/transactions?shiftId=${shiftId}`,
      ...a,
    });
    assert.equal(list.statusCode, 200, list.body);
    const rows = list.json().transactions as Array<{ amount: string; purpose: string }>;
    assert.ok(
      rows.some((x) => x.amount === "3000000" && x.purpose === "expense"),
      "هزینه در فهرست شیفت دیده می‌شود",
    );
  });

  test("شیفتِ اشتباه رد می‌شود، نه اینکه بی‌صدا جایگزین شود", async () => {
    const c = await loginAs(cashier);
    await openShift(c);
    const a = await loginAs(admin);

    const r = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "1000000",
        fromAccountId: cashBox.id,
        expenseAccountCode: "6102",
        shiftId: "00000000-0000-7000-8000-0000000000ee",
      },
    });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "wrong_shift");
  });

  test("حرکت بانکی شیفت نمی‌خواهد — و اگر بفرستی رد می‌شود", async () => {
    const a = await loginAs(admin);
    const c = await loginAs(cashier);
    const shiftId = await openShift(c);

    const ok = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "supplier_payment",
        amount: "20000000",
        fromAccountId: bank.id,
        partyType: "supplier",
        partyId: supplierId,
        note: "تسویه فاکتور",
      },
    });
    assert.equal(ok.statusCode, 201, ok.body);
    const row = await sql<{ shift_id: string | null }>`
      SELECT shift_id FROM treasury.transaction WHERE id = ${ok.json().id}::uuid`
      .execute(handle.db);
    assert.equal(row.rows[0]!.shift_id, null, "پول از کشو رد نشده، پس شیفت ندارد");

    const bad = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "supplier_payment",
        amount: "1000000",
        fromAccountId: bank.id,
        partyType: "supplier",
        partyId: supplierId,
        shiftId,
      },
    });
    assert.equal(bad.statusCode, 422, bad.body);
    assert.equal(bad.json().error.code, "shift_not_applicable");
  });

  test("دو کشوی باز یعنی ابهام — سیستم حدس نمی‌زند", async () => {
    const a = await loginAs(admin);
    const c = await loginAs(cashier);
    await openShift(c);
    // مدیر هم شیفت خودش را باز می‌کند → دو کشوی باز در یک شعبه
    const second = await app.inject({
      method: "POST",
      url: "/shifts",
      ...a,
      payload: { branchId: BRANCH, openingCash: "0" },
    });
    assert.equal(second.statusCode, 201, second.body);

    const r = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "1000000",
        fromAccountId: cashBox.id,
        expenseAccountCode: "6102",
      },
    });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "ambiguous_shift");

    // ولی با شیفت صریح، می‌گذرد
    const explicit = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "1000000",
        fromAccountId: cashBox.id,
        expenseAccountCode: "6102",
        shiftId: second.json().id,
      },
    });
    assert.equal(explicit.statusCode, 201, explicit.body);

    // و شیفت مدیر بسته می‌شود تا تست‌های بعدی یک کشوی باز ببینند
    await app.inject({
      method: "POST",
      url: `/shifts/${second.json().id}/close`,
      ...a,
      payload: { countedCash: "0" },
    });
  });

  // ── سند حسابداری ─────────────────────────────────────────────────────

  test("هر حرکت نقد یک سند متوازن می‌زند", async () => {
    const a = await loginAs(admin);
    const c = await loginAs(cashier);
    await openShift(c);

    const r = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "transfer",
        amount: "10000000",
        fromAccountId: cashBox.id,
        toAccountId: bank.id,
        note: "واریز فروش روز به بانک",
      },
    });
    assert.equal(r.statusCode, 201, r.body);

    const check = await sql<{ n: string; balanced: string }>`
      SELECT count(*) AS n,
             count(*) FILTER (WHERE d = c) AS balanced
        FROM (SELECT jl.entry_id, sum(jl.debit) d, sum(jl.credit) c
                FROM ledger.journal_line jl
               WHERE jl.entry_id = (SELECT entry_id FROM treasury.transaction
                                     WHERE id = ${r.json().id}::uuid)
               GROUP BY jl.entry_id) x`.execute(handle.db);
    assert.equal(check.rows[0]!.n, "1", "دقیقاً یک سند");
    assert.equal(check.rows[0]!.balanced, "1", "و متوازن است");
  });

  // ── مجوز ─────────────────────────────────────────────────────────────

  test("صندوق‌دار پول خزانه را جابه‌جا نمی‌کند و چک نمی‌بیند", async () => {
    const c = await loginAs(cashier);

    const move = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...c,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "1",
        fromAccountId: cashBox.id,
        expenseAccountCode: "6102",
      },
    });
    assert.equal(move.statusCode, 403, `انتظار ۴۰۳ بود: ${move.body}`);

    const list = await app.inject({ method: "GET", url: "/cheques", ...c });
    assert.equal(list.statusCode, 403, `انتظار ۴۰۳ بود: ${list.body}`);
  });

  // ── چک ───────────────────────────────────────────────────────────────

  test("تاریخ تقویمی نامعتبر چک ۴۰۰ می‌گیرد و برگه‌ای نمی‌سازد", async () => {
    const a = await loginAs(admin);
    const response = await app.inject({ method: "POST", url: "/cheques", ...a,
      payload: { direction: "received", branchId: BRANCH, chequeNo: "INVALID-DATE", bankName: "Test",
        amount: "100", issuedOn: "2026-02-30", dueOn: "2026-03-01", partyType: "customer", partyId: customerId } });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal((await sql<{ n: number }>`SELECT count(*)::int n FROM treasury.cheque WHERE cheque_no='INVALID-DATE'`.execute(handle.db)).rows[0]!.n, 0);
  });

  test("چرخه کامل چک دریافتی: ثبت → دریافت → واگذاری → وصول", async () => {
    const a = await loginAs(admin);

    const made = await app.inject({
      method: "POST",
      url: "/cheques",
      ...a,
      payload: {
        direction: "received",
        branchId: BRANCH,
        chequeNo: `${Date.now() % 1000000}`,
        bankName: "ملت",
        amount: "50000000",
        issuedOn: "2026-06-01",
        dueOn: "2026-08-01",
        partyType: "customer",
        partyId: customerId,
        drawerName: "علی رضایی",
      },
    });
    assert.equal(made.statusCode, 201, made.body);
    const chequeId = made.json().id as string;

    // برگه تازه هیچ اثر مالی ندارد
    const draft = await app.inject({ method: "GET", url: `/cheques/${chequeId}`, ...a });
    assert.equal(draft.json().cheque.status, "draft");
    assert.equal(draft.json().cheque.issuedOn, "2026-06-01", "DATE must not shift with server timezone");
    assert.equal(draft.json().cheque.dueOn, "2026-08-01");
    assert.equal((draft.json().events as unknown[]).length, 0, "هنوز رویدادی نیست");

    for (const [action, extra] of [
      ["receive", {}],
      ["deposit", { accountId: bank.id }],
      ["clear", { accountId: bank.id }],
    ] as const) {
      const r = await app.inject({
        method: "POST",
        url: `/cheques/${chequeId}/events`,
        ...a,
        payload: { action, ...extra },
      });
      assert.equal(r.statusCode, 200, `${action} ناموفق: ${r.body}`);
    }

    const done = await app.inject({ method: "GET", url: `/cheques/${chequeId}`, ...a });
    assert.equal(done.json().cheque.status, "cleared");
    const events = done.json().events as Array<{ action: string; entryId: string | null }>;
    assert.deepEqual(
      events.map((e) => e.action),
      ["receive", "deposit", "clear"],
      "زنجیره رویداد به ترتیب",
    );
    // `receive` و `clear` سند می‌زنند؛ `deposit` فقط جابه‌جایی داخلی است
    assert.ok(
      events.filter((e) => e.entryId !== null).length >= 2,
      "دست‌کم دو رویداد سند زده‌اند",
    );
  });

  test("گذار نامجاز رد می‌شود — با پیام فارسی، نه ۵۰۰", async () => {
    const a = await loginAs(admin);
    const made = await app.inject({
      method: "POST",
      url: "/cheques",
      ...a,
      payload: {
        direction: "received",
        branchId: BRANCH,
        chequeNo: `${(Date.now() % 1000000) + 1}`,
        bankName: "صادرات",
        amount: "1000000",
        issuedOn: "2026-06-01",
        dueOn: "2026-09-01",
        partyType: "customer",
        partyId: customerId,
      },
    });
    const id = made.json().id as string;

    // draft → clear بدون receive و deposit
    const r = await app.inject({
      method: "POST",
      url: `/cheques/${id}/events`,
      ...a,
      payload: { action: "clear", accountId: bank.id },
    });
    assert.equal(r.statusCode, 409, `انتظار ۴۰۹ بود، نه ۵۰۰: ${r.body}`);
    assert.match(r.json().error.message, /مجاز نیست/);
  });

  test("چک برگشتی به بدهی عادی منتقل می‌شود", async () => {
    const a = await loginAs(admin);
    const made = await app.inject({
      method: "POST",
      url: "/cheques",
      ...a,
      payload: {
        direction: "received",
        branchId: BRANCH,
        chequeNo: `${(Date.now() % 1000000) + 2}`,
        bankName: "پاسارگاد",
        amount: "7000000",
        issuedOn: "2026-06-01",
        dueOn: "2026-07-01",
        partyType: "customer",
        partyId: customerId,
      },
    });
    const id = made.json().id as string;

    for (const [action, extra] of [
      ["receive", {}],
      ["deposit", { accountId: bank.id }],
      ["bounce", {}],
      ["settle", {}],
    ] as const) {
      const r = await app.inject({
        method: "POST",
        url: `/cheques/${id}/events`,
        ...a,
        payload: { action, ...extra },
      });
      assert.equal(r.statusCode, 200, `${action} ناموفق: ${r.body}`);
    }

    const done = await app.inject({ method: "GET", url: `/cheques/${id}`, ...a });
    assert.equal(done.json().cheque.status, "settled");
  });

  test("سررسیدها از دیتابیس می‌آیند، نه از مرورگر", async () => {
    const a = await loginAs(admin);
    const made = await app.inject({
      method: "POST",
      url: "/cheques",
      ...a,
      payload: {
        direction: "received",
        branchId: BRANCH,
        chequeNo: `${(Date.now() % 1000000) + 3}`,
        bankName: "سامان",
        amount: "2000000",
        issuedOn: "2020-01-01",
        dueOn: "2020-02-01",
        partyType: "customer",
        partyId: customerId,
      },
    });
    await app.inject({
      method: "POST",
      url: `/cheques/${made.json().id}/events`,
      ...a,
      payload: { action: "receive" },
    });

    const r = await app.inject({ method: "GET", url: "/cheques/due", ...a });
    assert.equal(r.statusCode, 200, r.body);
    const due = r.json().due as Array<{ id: string; urgency: string }>;
    const found = due.find((x) => x.id === made.json().id);
    assert.ok(found, "چک سررسیدشده باید در فهرست باشد");
    assert.equal(found.urgency, "overdue", "و دیتابیس آن را سررسیدشده می‌داند");

    // طرح ۱۰: روز تا سررسید از همان نما، و جمع‌ها از SQL برابر جمع همان سطرها (فهرست زیر سقف است).
    const rows = r.json().due as Array<{ id: string; direction: string; amount: string; daysLeft: number }>;
    const viewDays = await sql<{ d: number }>`SELECT days_left AS d FROM treasury.cheque_due WHERE id = ${made.json().id}::uuid`.execute(handle.db);
    assert.equal(rows.find((x) => x.id === made.json().id)?.daysLeft, viewDays.rows[0]!.d);
    assert.ok(viewDays.rows[0]!.d < 0, "سررسید ۲۰۲۰ منفی است");
    assert.ok(rows.length < 500, "فهرست بریده نشده، پس جمع سطرها مرجع مستقل است");
    const sum = (dir: (d: string) => boolean) => rows.filter((x) => dir(x.direction)).reduce((a, x) => a + BigInt(x.amount), 0n);
    const totals = r.json().totals as { received: string; receivedCount: number; issued: string; issuedCount: number; net: string };
    assert.equal(totals.received, sum((d) => d === "received").toString());
    assert.equal(totals.issued, sum((d) => d !== "received").toString());
    assert.equal(totals.receivedCount, rows.filter((x) => x.direction === "received").length);
    assert.equal(totals.issuedCount, rows.filter((x) => x.direction !== "received").length);
    assert.equal(BigInt(totals.net), BigInt(totals.received) - BigInt(totals.issued));
    // دامنهٔ شعبه همان `due()`: بی شعبه صفر، شعبهٔ بی‌ربط صفر، شعبهٔ خودش شامل همین چک.
    const service = new ChequeService(handle.db);
    assert.deepEqual(await service.dueTotals([]), { received: "0", receivedCount: 0, issued: "0", issuedCount: 0, net: "0" });
    assert.equal((await service.dueTotals(["00000000-0000-7000-8000-00000000dead"])).receivedCount, 0);
    const own = await service.dueTotals([BRANCH]);
    assert.ok(BigInt(own.received) >= 2000000n && own.receivedCount >= 1, "چک همین شعبه شمرده شد");

    // فهرست چک‌ها (طرح ۱۰) همان `urgency` نمای سررسید را دارد، نه حساب دوم با تاریخ مرورگر.
    const list = await app.inject({ method: "GET", url: "/cheques", ...a });
    const row = (list.json().cheques as Array<{ id: string; urgency: string | null }>).find((x) => x.id === made.json().id);
    assert.equal(row?.urgency, found.urgency);
    const view = new Map((await sql<{ id: string; urgency: string }>`SELECT id, urgency FROM treasury.cheque_due`.execute(handle.db))
      .rows.map((d) => [d.id, d.urgency]));
    for (const c of list.json().cheques as Array<{ id: string; urgency: string | null }>) {
      assert.equal(c.urgency, view.get(c.id) ?? null, "هر سطر دقیقاً همان urgency نما را دارد؛ بیرون از نما null");
    }
  });

  // ── اعتبارسنجی ───────────────────────────────────────────────────────

  test("شکل حساب‌ها اجبار می‌شود — پیش از رسیدن به دیتابیس", async () => {
    const a = await loginAs(admin);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["انتقال به یک حساب", { purpose: "transfer", fromAccountId: bank.id, toAccountId: bank.id }],
      ["هزینه با حساب مقصد", { purpose: "expense", toAccountId: bank.id, expenseAccountCode: "6102" }],
      ["هزینه بدون سرفصل", { purpose: "expense", fromAccountId: bank.id }],
      ["پرداخت بدون شخص", { purpose: "supplier_payment", fromAccountId: bank.id }],
      ["دریافت با حساب مبدأ", { purpose: "customer_receipt", fromAccountId: bank.id, partyId: customerId }],
    ];
    for (const [label, extra] of cases) {
      const r = await app.inject({
        method: "POST",
        url: "/treasury/transactions",
        ...a,
        payload: { branchId: BRANCH, amount: "1000", ...extra },
      });
      assert.equal(r.statusCode, 400, `«${label}» باید ۴۰۰ بگیرد: ${r.body}`);
    }
  });

  test("سرفصل هزینه نامعتبر پیام فارسی می‌دهد، نه ۵۰۰", async () => {
    const a = await loginAs(admin);
    const c = await loginAs(cashier);
    await openShift(c);

    // ⚠️ نسخه اول این مسیر، کد ناموجود را به نقض کلید خارجی می‌سپرد و
    //    کاربر ۵۰۰ می‌گرفت — یعنی دفاعی که کار کرده بود، شبیه خرابی
    //    سرور گزارش می‌شد.
    const missing = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "1000",
        fromAccountId: cashBox.id,
        expenseAccountCode: "9999",
      },
    });
    assert.equal(missing.statusCode, 422, `انتظار ۴۲۲ بود: ${missing.body}`);
    assert.match(missing.json().error.message, /کدینگ حساب/);

    // حساب گروه هم رد می‌شود، و پیامش می‌گوید چرا
    const group = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "expense",
        amount: "1000",
        fromAccountId: cashBox.id,
        expenseAccountCode: "62",
      },
    });
    assert.equal(group.statusCode, 422, group.body);
    assert.match(group.json().error.message, /حساب گروه/);

    // و حساب خزانه ناموجود
    const noAcc = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "supplier_payment",
        amount: "1000",
        fromAccountId: "00000000-0000-7000-8000-0000000000cc",
        partyType: "supplier",
        partyId: supplierId,
      },
    });
    assert.equal(noAcc.statusCode, 404, noAcc.body);
  });

  test("پول در JSON رشته است — عدد رد می‌شود", async () => {
    const a = await loginAs(admin);
    for (const amount of [1000000, "-1", "1.5", "۱۰۰۰", ""]) {
      const r = await app.inject({
        method: "POST",
        url: "/treasury/transactions",
        ...a,
        payload: {
          branchId: BRANCH,
          purpose: "supplier_payment",
          amount,
          fromAccountId: bank.id,
          partyType: "supplier",
          partyId: supplierId,
        },
      });
      assert.equal(r.statusCode, 400, `«${String(amount)}» نباید پذیرفته شود: ${r.body}`);
    }
  });

  test("همان کلید Idempotency، دو بار = یک تراکنش", async () => {
    const a = await loginAs(admin);
    const key = `tr-idem-${suffix}`;
    const payload = {
      branchId: BRANCH,
      purpose: "supplier_payment",
      amount: "4000000",
      fromAccountId: bank.id,
      partyType: "supplier",
      partyId: supplierId,
    };

    const first = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      headers: { ...a.headers, "idempotency-key": key },
      payload,
    });
    assert.equal(first.statusCode, 201, first.body);

    const second = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      headers: { ...a.headers, "idempotency-key": key },
      payload,
    });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().replayed, true);
    assert.equal(second.json().id, first.json().id);

    const n = await sql<{ n: string }>`
      SELECT count(*) AS n FROM treasury.transaction
       WHERE amount = 4000000 AND purpose = 'supplier_payment'`.execute(handle.db);
    assert.equal(n.rows[0]!.n, "1", "فقط یک تراکنش ساخته شد");
  });

  /**
   * یافتهٔ ممیزی LM-04 — اثر مالی و سطر Inbox باید **با هم** Commit شوند.
   *
   * آزمون بالا فقط مسیر سالم را می‌سنجد و با نسخهٔ قبلی هم سبز بود: آنجا
   * اثر در تراکنش جدایی Commit می‌شد و فقط خرابیِ **میان دو Commit** فرقش
   * را نشان می‌داد. اینجا همان خرابی تزریق می‌شود: `run` اثر را می‌گذارد
   * و بعد خطا می‌دهد، دقیقاً جایی که فرایند می‌توانست بمیرد.
   *
   * ⚠️ بند آخر **کنترل** است و حذف نمی‌شود: همان تزریق را با نسخهٔ
   *    جداتراکنش (`createAndPost`) می‌راند و ادعا می‌کند سند **می‌ماند**.
   *    بی آن، تزریقی که هیچ‌چیز را نمی‌گرفت هم این تست را سبز می‌کرد.
   */
  test("خرابی پس از اثر و پیش از Commit سطر Inbox: نه سند می‌ماند، نه کلید می‌سوزد", async () => {
    const treasury = new TreasuryService(handle.db);
    const chequeSvc = new ChequeService(handle.db);
    const boom = new Error("خرابی تزریق‌شده پس از اثر");
    const count = async (amount: string): Promise<string> =>
      (await sql<{ n: string }>`SELECT count(*)::text AS n FROM treasury.transaction
         WHERE amount = ${amount}::numeric`.execute(handle.db)).rows[0]!.n;
    const inbox = async (source: string, key: string): Promise<string> =>
      (await sql<{ n: string }>`SELECT count(*)::text AS n FROM platform.inbox_message
         WHERE source = ${source} AND event_id = ${key}`.execute(handle.db)).rows[0]!.n;
    const input = (amount: bigint) => ({
      branchId: BRANCH,
      purpose: "supplier_payment" as const,
      amount,
      fromAccountId: bank.id,
      partyType: "supplier" as const,
      partyId: supplierId,
      actorId: ids.admin!,
    });

    // ── حرکت خزانه ───────────────────────────────────────────────
    const key = `tr-crash-${suffix}`;
    const source = "api.treasury.transaction";
    await assert.rejects(
      runOnce<string>(handle.db, {
        key, source, payload: { probe: key },
        run: async (trx) => {
          await treasury.createAndPostIn(trx, input(4_100_001n));
          throw boom;
        },
        replay: async (ref) => ref,
      }),
      /خرابی تزریق‌شده/,
    );
    assert.equal(await count("4100001"), "0", "سند خزانه با سطر Inbox برگشت");
    assert.equal(await inbox(source, key), "0", "کلید نسوخت");

    // تلاش مجدد با **همان** کلید: یک تراکنش، نه صفر و نه دو.
    const retry = await runOnce<string>(handle.db, {
      key, source, payload: { probe: key },
      run: async (trx) => {
        const id = await treasury.createAndPostIn(trx, input(4_100_001n));
        return { value: id, ref: id };
      },
      replay: async (ref) => ref,
    });
    assert.equal(retry.replayed, false);
    assert.equal(await count("4100001"), "1", "تلاش مجدد دقیقاً یک تراکنش ساخت");
    const again = await runOnce<string>(handle.db, {
      key, source, payload: { probe: key },
      run: async () => { throw new Error("نباید دوباره اجرا شود"); },
      replay: async (ref) => ref,
    });
    assert.equal(again.replayed, true);
    assert.equal(again.value, retry.value);

    // ── ساخت چک ─────────────────────────────────────────────────
    const chequeNo = `CR${suffix}`.slice(0, 20);
    const chequeKey = `chq-crash-${suffix}`;
    await assert.rejects(
      runOnce<string>(handle.db, {
        key: chequeKey, source: "api.cheque.create", payload: { probe: chequeKey },
        run: async (trx) => {
          await chequeSvc.createIn(trx, {
            direction: "received", branchId: BRANCH, chequeNo, bankName: "بانک آزمون خرابی",
            amount: 7_700_001n, issuedOn: "2026-06-01", dueOn: "2026-09-01",
            partyType: "customer", partyId: customerId, actorId: ids.admin!,
          });
          throw boom;
        },
        replay: async (ref) => ref,
      }),
      /خرابی تزریق‌شده/,
    );
    const cheques = await sql<{ n: string }>`SELECT count(*)::text AS n FROM treasury.cheque
      WHERE cheque_no = ${chequeNo}`.execute(handle.db);
    assert.equal(cheques.rows[0]!.n, "0", "چک با سطر Inbox برگشت");

    // ── کنترل: نسخهٔ جداتراکنش همین تزریق را **رد نمی‌کند** ──────────
    const controlKey = `tr-control-${suffix}`;
    await assert.rejects(
      runOnce<string>(handle.db, {
        key: controlKey, source, payload: { probe: controlKey },
        run: async () => {
          await treasury.createAndPost(input(4_100_002n));
          throw boom;
        },
        replay: async (ref) => ref,
      }),
      /خرابی تزریق‌شده/,
    );
    assert.equal(await count("4100002"), "1",
      "کنترل: اثرِ جداتراکنش می‌ماند — همان شکافی که مسیر HTTP دیگر ندارد");
    assert.equal(await inbox(source, controlKey), "0");
  });

  test("دو بار «وصول شد» روی یک چک، دو سند نمی‌زند", async () => {
    const a = await loginAs(admin);
    const made = await app.inject({
      method: "POST",
      url: "/cheques",
      ...a,
      payload: {
        direction: "received",
        branchId: BRANCH,
        chequeNo: `${(Date.now() % 1000000) + 4}`,
        bankName: "تجارت",
        amount: "9000000",
        issuedOn: "2026-06-01",
        dueOn: "2026-07-15",
        partyType: "customer",
        partyId: customerId,
      },
    });
    const id = made.json().id as string;
    await app.inject({
      method: "POST",
      url: `/cheques/${id}/events`,
      ...a,
      payload: { action: "receive" },
    });
    await app.inject({
      method: "POST",
      url: `/cheques/${id}/events`,
      ...a,
      payload: { action: "deposit", accountId: bank.id },
    });

    const first = await app.inject({
      method: "POST",
      url: `/cheques/${id}/events`,
      ...a,
      payload: { action: "clear", accountId: bank.id },
    });
    assert.equal(first.statusCode, 200, first.body);

    // بدون هدر — کلید از (چک، عمل) ساخته می‌شود
    const again = await app.inject({
      method: "POST",
      url: `/cheques/${id}/events`,
      ...a,
      payload: { action: "clear", accountId: bank.id },
    });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().replayed, true, "بار دوم Replay است، نه سند دوم");

    const n = await sql<{ n: string }>`
      SELECT count(*) AS n FROM treasury.cheque_event
       WHERE cheque_id = ${id}::uuid AND action = 'clear'`.execute(handle.db);
    assert.equal(n.rows[0]!.n, "1", "فقط یک رویداد وصول");
  });

  // ── دامنه شعبه ───────────────────────────────────────────────────────

  test("حساب شعبه دیگر نه فهرست می‌شود و نه در تراکنش پذیرفته می‌شود", async () => {
    const a = await loginAs(admin);
    const other = await sql<{ id: string }>`
      INSERT INTO platform.branch (code, name)
      VALUES (${`B-${suffix}`.slice(0, 12)}, 'شعبه دوم') RETURNING id`
      .execute(handle.db);

    const foreign = await sql<{ id: string }>`
      INSERT INTO treasury.account
        (code, name, kind, branch_id, ledger_account_code)
      VALUES (${`BANK-${suffix}`.slice(0, 30)}, 'بانک شعبه دوم', 'bank',
              ${other.rows[0]!.id}::uuid, '1102')
      RETURNING id`.execute(handle.db);

    const listed = await app.inject({ method: "GET", url: "/treasury/accounts", ...a });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.ok(
      !(listed.json().accounts as AccountOut[]).some((x) => x.id === foreign.rows[0]!.id),
      "شناسه حساب شعبه دیگر نباید افشا شود",
    );

    const r = await app.inject({
      method: "POST",
      url: "/treasury/transactions",
      ...a,
      payload: {
        branchId: BRANCH,
        purpose: "supplier_payment",
        amount: "1000",
        fromAccountId: foreign.rows[0]!.id,
        partyType: "supplier",
        partyId: supplierId,
      },
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, "account_branch_mismatch");

    await assert.rejects(
      sql`INSERT INTO treasury.transaction
            (branch_id, purpose, from_account_id, party_type, party_id, amount, created_by)
          VALUES (${BRANCH}::uuid, 'supplier_payment', ${foreign.rows[0]!.id}::uuid,
                  'supplier', ${supplierId}::uuid, 1000, ${ids.admin}::uuid)`
        .execute(handle.db),
      { code: "23514", constraint: "transaction_account_branch" },
      "پایگاه داده نیز درج مستقیم با حساب شعبه دیگر را رد می‌کند",
    );
    await sql`INSERT INTO treasury.transaction
      (branch_id, purpose, from_account_id, party_type, party_id, amount, created_by)
      VALUES (${other.rows[0]!.id}::uuid, 'supplier_payment', ${foreign.rows[0]!.id}::uuid,
        'supplier', ${supplierId}::uuid, 1000, ${ids.admin}::uuid)`.execute(handle.db);
    await assert.rejects(sql`UPDATE treasury.account SET branch_id = ${BRANCH}::uuid
      WHERE id = ${foreign.rows[0]!.id}::uuid`.execute(handle.db),
      { code: "23514", constraint: "used_transaction_account_branch" });
  });

  test("ماندهٔ دفتری خزانه: همان تعریف تراز آزمایشی، به‌ازای سرفصل، در دامنهٔ شعبه؛ بی report.view بسته", async () => {
    const a = await loginAs(admin);
    const r = await app.inject({ method: "GET", url: "/treasury/balances", ...a });
    assert.equal(r.statusCode, 200, r.body);
    const balances = r.json().balances as { code: string; accountName: string; kinds: string[]; treasuryAccounts: string; balance: string; lastEntry: string | null }[];
    const cashCode = (await sql<{ c: string }>`SELECT ledger_account_code c FROM treasury.account WHERE id=${cashBox.id}::uuid`.execute(handle.db)).rows[0]!.c;
    assert.ok(balances.some(b => b.code === cashCode), "سرفصل صندوق در فهرست است");
    for (const b of balances) {
      assert.match(b.balance, /^-?\d+$/, "پول رشتهٔ ریال صحیح است");
      // مستقل از مسیر: جمع خطوط اسناد ثبت‌شدهٔ همین شعبه، مستقیم از جدول.
      const direct = (await sql<{ v: string }>`SELECT coalesce(sum(l.debit-l.credit),0)::text v FROM ledger.journal_line l
        JOIN ledger.journal_entry e ON e.id=l.entry_id WHERE l.account_code=${b.code}
          AND e.status IN ('confirmed','final') AND e.branch_id=${BRANCH}::uuid`.execute(handle.db)).rows[0]!.v;
      assert.equal(b.balance, direct, `${b.code}: مانده با دفتر برابر است`);
    }
    // صندوق‌دار treasury.manage یا report.view ندارد: عدد دفتر برایش بسته است.
    const c = await app.inject({ method: "GET", url: "/treasury/balances", ...await loginAs(cashier) });
    assert.equal(c.statusCode, 403, c.body);
    assert.equal((await app.inject({ method: "GET", url: "/treasury/balances" })).statusCode, 401);
  });
  test("طرح ۱۰ — کشوها و حرکت‌های نقد امروز: انتظار نقد کشوی باز همان فرمول بستن؛ علامت از دید کشو؛ دامنه و مجوز", async () => {
    const a = await loginAs(admin);
    const c = await loginAs(cashier);
    const shiftId = await openShift(c);
    // ورود و خروج غیرفروشی کشو، و یک حرکت بانکی که نباید در «نقد» بیاید.
    for (const payload of [
      { branchId: BRANCH, purpose: "capital", amount: "400000", toAccountId: cashBox.id, note: "پول خرد" },
      { branchId: BRANCH, purpose: "expense", amount: "180000", fromAccountId: cashBox.id, expenseAccountCode: "6102", note: "کرایهٔ پیک ارسال" },
      { branchId: BRANCH, purpose: "supplier_payment", amount: "900000", fromAccountId: bank.id, partyType: "supplier", partyId: supplierId },
    ]) {
      const r = await app.inject({ method: "POST", url: "/treasury/transactions", ...a, payload });
      assert.equal(r.statusCode, 201, r.body);
    }

    const r = await app.inject({ method: "GET", url: `/treasury/drawers?branchId=${BRANCH}`, ...a });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json() as {
      businessDate: string; shiftsVisible: boolean;
      shifts: { id: string; status: string; userName: string; openingCash: string; expectedCash: string | null; countedCash: string | null; variance: string | null }[] | null;
      moves: { purpose: string; drawerName: string | null; createdByName: string | null; counterpartCode: string | null; counterpartName: string | null; drawerAmount: string; note: string | null }[];
    };
    const today = await sql<{ d: string }>`SELECT platform.business_date()::text AS d`.execute(handle.db);
    assert.equal(body.businessDate, today.rows[0]!.d, "«امروز» از سرور");
    assert.equal(body.shiftsVisible, true);

    // انتظار نقد کشوی باز = همان تابع ۱۱۰ (که db/test/shift-expected-cash.sql با close_shift برابرش می‌کند).
    const shift = body.shifts!.find((x) => x.id === shiftId);
    assert.ok(shift, "کشوی باز در فهرست است");
    const live = await sql<{ e: string }>`SELECT sales.shift_expected_cash(${shiftId}::uuid)::text AS e`.execute(handle.db);
    assert.equal(shift.expectedCash, live.rows[0]!.e);
    assert.equal(shift.status, "open");
    assert.equal(shift.userName, "صندوق‌دار خزانه");
    assert.deepEqual([shift.countedCash, shift.variance], [null, null], "پیش از شمارش، شمرده و مغایرت null است نه صفر");

    // حرکت‌ها: فقط کشو، علامت از دید کشو، طرف حساب از SQL.
    const capital = body.moves.find((m) => m.purpose === "capital" && m.note === "پول خرد");
    const expense = body.moves.find((m) => m.purpose === "expense" && m.note === "کرایهٔ پیک ارسال");
    assert.equal(capital?.drawerAmount, "400000");
    assert.equal(expense?.drawerAmount, "-180000");
    assert.equal(expense?.counterpartCode, "6102");
    assert.equal(expense?.counterpartName, "هزینه حمل و ارسال");
    assert.equal(expense?.drawerName, "صندوق‌دار خزانه", "کشو از شیفت می‌آید، نه از کاربر عامل");
    assert.equal(expense?.createdByName, "مدیر خزانه");
    assert.ok(!body.moves.some((m) => m.purpose === "supplier_payment"), "حرکت بانکی نقد کشو نیست");
    const own = await sql<{ n: string }>`
      SELECT coalesce(sum(CASE WHEN fa.kind = 'cash_box' THEN -t.amount ELSE t.amount END), 0)::text AS n
        FROM treasury.transaction t
        LEFT JOIN treasury.account fa ON fa.id = t.from_account_id
        LEFT JOIN treasury.account ta ON ta.id = t.to_account_id
       WHERE t.shift_id = ${shiftId}::uuid AND t.status = 'posted'`.execute(handle.db);
    const listed = body.moves.filter((m) => m.drawerName === "صندوق‌دار خزانه").reduce((x, m) => x + BigInt(m.drawerAmount), 0n);
    assert.equal(listed.toString(), own.rows[0]!.n, "جمع حرکت‌های فهرست = جمع حرکت‌های همان شیفت در دیتابیس");

    // دامنه و مجوز: صندوق‌دار treasury.manage ندارد؛ شعبهٔ بیرون از دامنه ۴۰۳؛ بی نشست ۴۰۱؛ بی شعبه ۴۰۰.
    assert.equal((await app.inject({ method: "GET", url: `/treasury/drawers?branchId=${BRANCH}`, ...c })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: `/treasury/drawers?branchId=${BRANCH}` })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/treasury/drawers", ...a })).statusCode, 400);
    const other = await sql<{ id: string }>`INSERT INTO platform.branch (code, name) VALUES (${`DR-${suffix}`.slice(0, 20)}, 'شعبهٔ بیرون') RETURNING id`.execute(handle.db);
    assert.equal((await app.inject({ method: "GET", url: `/treasury/drawers?branchId=${other.rows[0]!.id}`, ...a })).statusCode, 403);

    // treasury.manage بی report.view: حرکت‌ها آری، کشوها و انتظار نقد نه (null، نه فهرست خالی).
    const role = `tronly_${suffix}`.slice(0, 30);
    await sql`INSERT INTO identity.role (code, name) VALUES (${role}, 'فقط خزانه')`.execute(handle.db);
    await sql`INSERT INTO identity.permission_rule (role_code, operation, allowed) VALUES (${role}, 'treasury.manage', true), (${role}, 'report.view', false)`.execute(handle.db);
    const u = await sql<{ id: string }>`
      INSERT INTO identity.app_user (username, full_name, password_hash, is_active)
      VALUES (${`tronly_${suffix}`}, 'خزانه‌دار بی گزارش', ${await hashSecret(PASSWORD)}, true) RETURNING id`.execute(handle.db);
    await sql`INSERT INTO identity.user_role (user_id, role_code, branch_id) VALUES (${u.rows[0]!.id}::uuid, ${role}, ${BRANCH}::uuid)`.execute(handle.db);
    const t = await app.inject({ method: "GET", url: `/treasury/drawers?branchId=${BRANCH}`, ...await loginAs(`tronly_${suffix}`) });
    assert.equal(t.statusCode, 200, t.body);
    assert.equal(t.json().shiftsVisible, false);
    assert.equal(t.json().shifts, null);
    assert.ok((t.json().moves as unknown[]).length >= 2);
  });

  /**
   * دامنهٔ شعبه روی **خودِ چک**، نه فقط روی فهرست.
   *
   * `GET /cheques` و `GET /cheques/:id` دامنه را می‌سنجیدند، ولی
   * `POST /cheques/:id/events` فقط مجوز `cheque.manage` را می‌خواست: کاربر
   * شعبهٔ «الف» با دانستن شناسه می‌توانست چک شعبهٔ «ب» را دریافت، وصول یا
   * برگشت بزند — یعنی سند مالی در شعبه‌ای که دامنه‌اش را ندارد.
   *
   * پاسخ ۴۰۴ است، نه ۴۰۳: همان پاسخی که `GET /cheques/:id` می‌دهد، تا وجود
   * چک شعبهٔ دیگر هم افشا نشود.
   */
  test("رویداد چک شعبهٔ دیگر رد می‌شود و هیچ سندی نمی‌زند", async () => {
    const a = await loginAs(admin);
    const other = (await sql<{ id: string }>`
      INSERT INTO platform.branch (code, name)
      VALUES (${`C-${suffix}`.slice(0, 12)}, 'شعبه چک دیگر') RETURNING id`.execute(handle.db)).rows[0]!.id;
    // شمارنده‌های سند شعبهٔ دوم: بی آن‌ها رویداد با «شمارنده تعریف نشده» رد می‌شد
    // و این آزمون به دلیلِ **اشتباه** سبز می‌ماند.
    await sql`INSERT INTO platform.document_counter (branch_id, doc_type, fiscal_year, prefix)
      SELECT ${other}::uuid, doc_type, fiscal_year, 'X' || prefix
        FROM platform.document_counter WHERE branch_id = ${BRANCH}::uuid`.execute(handle.db);
    const foreign = (await sql<{ id: string }>`
      INSERT INTO treasury.cheque
        (direction, branch_id, cheque_no, bank_name, amount, issued_on, due_on, party_type, party_id, created_by)
      VALUES ('received', ${other}::uuid, ${`F${suffix}`.slice(0, 20)}, 'بانک شعبه دیگر', 9900000,
              '2026-06-01', '2026-09-01', 'customer', ${customerId}::uuid, ${ids.admin}::uuid)
      RETURNING id`.execute(handle.db)).rows[0]!.id;

    const seen = await app.inject({ method: "GET", url: `/cheques/${foreign}`, ...a });
    assert.equal(seen.statusCode, 404, seen.body);

    const r = await app.inject({
      method: "POST", url: `/cheques/${foreign}/events`, ...a,
      payload: { action: "receive" },
    });
    assert.equal(r.statusCode, 404, r.body);
    assert.equal(r.json().error.code, "cheque_not_found");

    const after = await sql<{ status: string; events: string }>`
      SELECT c.status, (SELECT count(*)::text FROM treasury.cheque_event e WHERE e.cheque_id = c.id) AS events
        FROM treasury.cheque c WHERE c.id = ${foreign}::uuid`.execute(handle.db);
    assert.deepEqual(after.rows[0], { status: "draft", events: "0" }, "چک شعبهٔ دیگر دست نخورد");

    // کنترل مثبت: همان رویداد روی چک شعبهٔ **خودش** کار می‌کند — وگرنه
    // نگهبانی که همه‌چیز را رد کند هم این آزمون را سبز می‌کرد.
    const own = await app.inject({
      method: "POST", url: "/cheques", ...a,
      payload: {
        direction: "received", branchId: BRANCH, chequeNo: `O${suffix}`.slice(0, 20), bankName: "بانک خودی",
        amount: "9900000", issuedOn: "2026-06-01", dueOn: "2026-09-01",
        partyType: "customer", partyId: customerId,
      },
    });
    assert.equal(own.statusCode, 201, own.body);
    const ok = await app.inject({
      method: "POST", url: `/cheques/${own.json().id}/events`, ...a,
      payload: { action: "receive" },
    });
    assert.equal(ok.statusCode, 200, ok.body);
  });

  /**
   * `GET /cheques/:id` چک را در «۵۰۰ چکِ اول فهرست» جست‌وجو می‌کرد. پروندهٔ
   * چکی که سررسیدش پس از ۵۰۰ چک دیگر بود، با «چک یافت نشد» رد می‌شد — در
   * حالی که وجود داشت و در دامنهٔ کاربر بود.
   *
   * ⚠️ این آزمون آخر پرونده است: ۵۰۰ برگهٔ پیش‌نویسش نباید ادعای سررسیدِ
   *    آزمون‌های دیگر را عوض کند.
   */
  test("تطبیق دو واریز واقعی، بدون تکرار تسویهٔ قدیمی یا پرداخت هم‌زمان", async () => {
    const a=await loginAs(admin);
    const shift=await openShift(a);
    const wh="00000000-0000-7000-8000-000000000101";
    const terminal="00000000-0000-7000-8000-000000000203";
    const legacy = await handle.db.transaction().execute(async trx=>{
      await sql`SELECT platform.set_actor(${ids.admin}::uuid)`.execute(trx);
      const v=(await sql<{id:string}>`WITH p AS (INSERT INTO catalog.product(code,name_internal)
          VALUES (${"D"+suffix},'آزمون واریز') RETURNING id)
        INSERT INTO catalog.variation(product_id,sku,color,size) SELECT id,${"D"+suffix},'آبی','L' FROM p RETURNING id`.execute(trx)).rows[0]!.id;
      await sql`SELECT inventory.apply_movement(${v}::uuid,${wh}::uuid,2,'opening',NULL,NULL,${ids.admin}::uuid,1000000)`.execute(trx);
      for(const day of ["2026-09-10","2026-09-11"]){
        const id=(await sql<{id:string}>`INSERT INTO sales.invoice(branch_id,warehouse_id,shift_id,customer_id,channel,created_by)
          VALUES(${BRANCH}::uuid,${wh}::uuid,${shift}::uuid,${customerId}::uuid,'pos',${ids.admin}::uuid) RETURNING id`.execute(trx)).rows[0]!.id;
        await sql`INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,net_amount)
          VALUES(${id}::uuid,1,${v}::uuid,1,100000000,100000000)`.execute(trx);
        await sql`INSERT INTO treasury.payment(invoice_id,shift_id,method_code,amount,occurred_at)
          VALUES(${id}::uuid,${shift}::uuid,'card',100000000,platform.business_day_start(${day}::date))`.execute(trx);
        await sql`SELECT sales.finalize_invoice(${id}::uuid,${ids.admin}::uuid)`.execute(trx);
      }
      const old=(await sql<{id:string}>`INSERT INTO treasury.settlement(branch_id,source_account_id,bank_account_id,period_from,period_to,created_by)
        VALUES(${BRANCH}::uuid,${terminal}::uuid,${bank.id}::uuid,'2026-09-10','2026-09-10',${ids.admin}::uuid) RETURNING id`.execute(trx)).rows[0]!.id;
      await sql`SELECT treasury.post_settlement(${old}::uuid,${ids.admin}::uuid)`.execute(trx);
      return old;
    });
    const post = (url:string,payload:object,key=crypto.randomUUID(),jar=a) => app.inject({
      method:"POST",url,remoteAddress:"10.9.2.50",...jar,headers:{...jar.headers,"idempotency-key":key},payload});
    const snapshot = async () => (await sql<{balance:string;entries:number;payments:number;moves:number;old:unknown;drawer:unknown}>`
      SELECT (SELECT coalesce(sum(debit-credit),0)::text FROM ledger.journal_line WHERE account_code='1102') balance,
        (SELECT count(*)::int FROM ledger.journal_entry) entries,(SELECT count(*)::int FROM treasury.payment) payments,
        (SELECT count(*)::int FROM inventory.stock_movement) moves,
        (SELECT to_jsonb(s) FROM treasury.settlement s WHERE id=${legacy}::uuid) old,
        (SELECT to_jsonb(c) FROM sales.cash_shift c WHERE id=${shift}::uuid) drawer`.execute(handle.db)).rows[0]!;
    const manual = (refNo:string)=>post("/treasury/transactions",{purpose:"transfer",branchId:BRANCH,
      fromAccountId:"00000000-0000-7000-8000-000000000205",toAccountId:bank.id,amount:"250000",refNo});
    const receive=(refNo:string)=>post("/treasury/transactions",{
      branchId:BRANCH,partyType:"customer",partyId:customerId,purpose:"customer_receipt",
      toAccountId:bank.id,amount:"80000000",refNo,
    });
    const paid=await receive("D-٤۵۶");
    assert.equal(paid.statusCode,201,paid.body);
    const prior=await manual("P-۱۲۳");
    assert.equal(prior.statusCode,201,prior.body);
    const before=await snapshot();
    const url="/treasury/deposits";
    const prepare=()=>post(url+"/prepare",{branchId:BRANCH});
    const listing=async()=>{
      const response=await app.inject({method:"GET",url:url+"?branchId="+BRANCH,...a});
      assert.equal(response.statusCode,200,response.body);
      return response.json().rows as {id:string;remaining:string;status:string;deposits:unknown[]}[];
    };
    const made=await Promise.all([prepare(),prepare()]);
    assert.deepEqual(made.map(r=>r.json().prepared).sort(),[0,1],made.map(r=>r.body).join(" "));
    assert.deepEqual(await snapshot(),before);
    const rows=await listing();
    const batch=rows.find(r=>r.status==="draft")!;
    assert.equal(batch.remaining,"100000000");
    const payload={branchId:BRANCH,remaining:batch.remaining,amount:"80000000",on:"2026-09-14",reference:"ABC-۱۲۳"};
    const confirm=url+"/"+batch.id+"/confirm";
    assert.equal((await post(url+"/"+legacy+"/confirm",payload)).statusCode,409);
    assert.equal((await post(confirm,payload,crypto.randomUUID(),await loginAs(cashier))).statusCode,403);
    assert.equal((await post(confirm,{...payload,reference:"p123"})).statusCode,409);
    assert.equal((await post(confirm,{...payload,reference:"d456"})).statusCode,409);
    assert.equal((await manual("d456")).statusCode,409);
    assert.equal((await receive("p123")).statusCode,409);
    assert.equal((await post(confirm,{...payload,amount:"100000001"})).statusCode,409);
    assert.equal((await post(confirm,{...payload,on:"2026-08-01"})).statusCode,409);
    assert.deepEqual(await snapshot(),before);
    const key=crypto.randomUUID();
    const trials=await Promise.all([post(confirm,payload,key),post(confirm,payload,key)]);
    assert.deepEqual(trials.map(r=>r.json().replayed).sort(),[false,true],trials.map(r=>r.body).join(" "));
    const partial={...before,entries:before.entries+1,balance:String(BigInt(before.balance)+80000000n)};
    assert.equal((await manual("abc123")).statusCode,409);
    assert.equal((await receive("ABC-۱۲۳")).statusCode,409);
    assert.deepEqual(await snapshot(),partial);
    assert.equal((await listing()).find(r=>r.id===batch.id)!.remaining,"20000000");
    const rest={...payload,remaining:"20000000",amount:"20000000",reference:"abc123"};
    assert.equal((await post(confirm,rest)).statusCode,409);
    assert.equal((await post(confirm,{...payload,reference:"STALE",amount:"1"})).statusCode,409);
    assert.deepEqual(await snapshot(),partial);
    const race=await Promise.all(["B2","B3"].map(reference=>post(confirm,{...rest,reference})));
    assert.deepEqual(race.map(r=>r.statusCode).sort(),[200,409],race.map(r=>r.body).join(" "));
    assert.equal((await prepare()).json().prepared,0);
    const done=(await listing()).find(r=>r.id===batch.id)!;
    assert.equal(done.remaining,"0");
    assert.equal(done.status,"posted");
    assert.equal(done.deposits.length,2);
    assert.deepEqual(await snapshot(),{...before,entries:before.entries+2,balance:String(BigInt(before.balance)+100000000n)});
    // Distinct requests through two screens must never book the same bank event twice.
    const competing=await Promise.all([manual("R-۱۲۳"),receive("r123")]);
    assert.deepEqual(competing.map(r=>r.statusCode).sort(),[201,409],competing.map(r=>r.body).join(" "));
    const final=await snapshot();
    assert.equal(final.entries,before.entries+3);
    const winner=competing[0].statusCode===201?250000n:80000000n;
    assert.equal(BigInt(final.balance),BigInt(before.balance)+100000000n+winner);
  });

  test("پروندهٔ چک به جایگاهش در فهرست وابسته نیست", async () => {
    const a = await loginAs(admin);
    const late = await app.inject({
      method: "POST", url: "/cheques", ...a,
      payload: {
        direction: "received", branchId: BRANCH, chequeNo: `L${suffix}`.slice(0, 20), bankName: "بانک دیررس",
        amount: "1230000", issuedOn: "2026-06-01", dueOn: "2031-01-01",
        partyType: "customer", partyId: customerId,
      },
    });
    assert.equal(late.statusCode, 201, late.body);
    await sql`
      INSERT INTO treasury.cheque
        (direction, branch_id, cheque_no, bank_name, amount, issued_on, due_on, party_type, party_id, created_by)
      SELECT 'received', ${BRANCH}::uuid, 'BULK' || g::text, ${`انبوه ${suffix}`}, 1000,
             '2026-01-01', '2026-02-01', 'customer', ${customerId}::uuid, ${ids.admin}::uuid
        FROM generate_series(1, 500) g`.execute(handle.db);

    const r = await app.inject({ method: "GET", url: `/cheques/${late.json().id}`, ...a });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().cheque.id, late.json().id);
    assert.equal(r.json().cheque.amount, "1230000");
  });

  test("تطبیق دریافت قبلی، ماندهٔ چند فاکتور و دریافت تازه فقط یک بار", async () => {
    const a = await loginAs(admin);
    const shift = await openShift(a);
    const wh = "00000000-0000-7000-8000-000000000101";
    await sql`UPDATE sales.customer SET credit_limit=50000000 WHERE id=${customerId}::uuid`.execute(handle.db);
    const v = (await sql<{id:string}>`WITH p AS (INSERT INTO catalog.product(code,name_internal)
      VALUES (${suffix},'کالای نسیه') RETURNING id)
      INSERT INTO catalog.variation(product_id,sku,color,size) SELECT id,${suffix},'سبز','M' FROM p RETURNING id`.execute(handle.db)).rows[0]!.id;
    const credit = async () => handle.db.transaction().execute(async trx => {
      await sql`SELECT platform.set_actor(${ids.admin}::uuid)`.execute(trx);
      await sql`SELECT inventory.apply_movement(${v}::uuid,${wh}::uuid,1,'opening',NULL,NULL,${ids.admin}::uuid,1000000)`.execute(trx);
      const id = (await sql<{id:string}>`INSERT INTO sales.invoice(branch_id,warehouse_id,shift_id,customer_id,channel,created_by)
        VALUES(${BRANCH}::uuid,${wh}::uuid,${shift}::uuid,${customerId}::uuid,'pos',${ids.admin}::uuid) RETURNING id`.execute(trx)).rows[0]!.id;
      await sql`INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,net_amount)
        VALUES(${id}::uuid,1,${v}::uuid,1,4000000,4000000)`.execute(trx);
      await sql`SELECT sales.finalize_invoice(${id}::uuid,${ids.admin}::uuid)`.execute(trx);
      return id;
    });
    const first = await credit(), second = await credit();
    const post = (url:string,payload:object,key=crypto.randomUUID(),session=a) =>
      app.inject({method:"POST",url,...session,remoteAddress:"10.9.1.50",headers:{...session.headers,"idempotency-key":key},payload});
    const tx = "/treasury/transactions";
    const base = {branchId:BRANCH,partyType:"customer",partyId:customerId,purpose:"customer_receipt",toAccountId:bank.id};
    const old = await post(tx,{...base,amount:"6000000",refNo:"۱۲۳۴۵۶"});
    assert.equal(old.statusCode,201,old.body);
    const url = `/treasury/customer-receipts/${old.json().id}/allocate`;
    const detail = async (id:string) => {
      const row = await app.inject({method:"GET",url:`/invoices/${id}/overview`,...a});
      assert.equal(row.statusCode,200,row.body);
      return row.json().remaining;
    };
    const snapshot = async () => (await sql<{tx:string;payments:string;entries:string;moves:string;drawer:unknown;balances:unknown}>`SELECT
      (SELECT count(*) FROM treasury.transaction) tx, (SELECT count(*) FROM treasury.payment) payments,
      (SELECT count(*) FROM ledger.journal_entry) entries,(SELECT count(*) FROM inventory.stock_movement) moves,
      (SELECT jsonb_object_agg(account_code,balance) FROM
        (SELECT account_code,sum(debit-credit) balance FROM ledger.journal_line GROUP BY account_code) b) balances,
      (SELECT to_jsonb(s) FROM sales.cash_shift s WHERE id=${shift}::uuid) drawer`.execute(handle.db)).rows[0];
    const before = await snapshot();
    const body = {branchId:BRANCH,customerId,available:"6000000",allocations:[
      {invoiceId:first,expectedDue:"4000000",amount:"4000000"},{invoiceId:second,expectedDue:"4000000",amount:"1000000"}]};
    assert.equal((await post(url,body,crypto.randomUUID(),await loginAs(cashier))).statusCode,403);
    assert.equal((await post(url,{...body,customerId:crypto.randomUUID()})).statusCode,409);
    assert.equal((await post(url,{...body,allocations:body.allocations.map(item=>({...item,amount:"4000000"}))})).statusCode,409);
    assert.equal(await detail(first),"4000000");
    for (const refNo of ["123456","١٢٣-٤٥٦","۱۲۳۴۵۶"]) {
      const duplicate=await post(tx,{...base,refNo,amount:"6000000",allocations:[
        {invoiceId:first,expectedDue:"4000000",amount:"4000000"},
        {invoiceId:second,expectedDue:"4000000",amount:"2000000"},
      ]});
      assert.equal(duplicate.statusCode,409,duplicate.body);
      assert.match(duplicate.body,/ماندهٔ قابل تخصیص ۶٬۰۰۰٬۰۰۰ ریال/);
      assert.equal(await detail(first),"4000000");
      assert.deepEqual(await snapshot(),before);
    }
    const proof=async(legacy=false)=>{
      const client=new pg.Client({connectionString:disposable!.ownerUrl});
      await client.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        return await financialProof(client,legacy);
      } finally { await client.end(); }
    };
    const unallocated=await proof();
    assert.equal(unallocated.version,2);
    const oldManifest=await proof(true);
    const key = crypto.randomUUID();
    const results = await Promise.all([post(url,body,key),post(url,body,key)]);
    assert.deepEqual(results.map(r=>r.statusCode),[200,200],results.map(r=>r.body).join(" "));
    assert.deepEqual(results.map(r=>r.json().replayed).sort(),[false,true]);
    assert.equal((await post(url,body)).statusCode,409);
    assert.equal(await detail(first),"0");
    assert.equal(await detail(second),"3000000");
    const options = await app.inject({method:"GET",url:`/treasury/customer-receipts?branchId=${BRANCH}&customerId=${customerId}`,...a});
    assert.equal(options.statusCode,200,options.body);
    assert.equal(options.json().receipts.find((r:{id:string})=>r.id===old.json().id).available,"1000000");
    const pending = {...body,available:"1000000",allocations:[{invoiceId:second,expectedDue:"3000000",amount:"1000000"}]};
    const race = await Promise.all([post(url,pending),post(url,pending)]);
    assert.deepEqual(race.map(r=>r.statusCode).sort(),[200,409]);
    assert.deepEqual(await snapshot(),before);
    const allocated=await proof();
    compareProof(oldManifest,await proof(true));
    assert.equal(allocated.ledger,unallocated.ledger);
    assert.notEqual(allocated.accounts,unallocated.accounts);
    assert.throws(()=>compareProof(unallocated,allocated),/حساب/);
    await handle.db.transaction().execute(async trx=>{
      await sql`SELECT platform.set_actor(${ids.admin}::uuid)`.execute(trx);
      await sql`SELECT platform.set_setting(key,'true'::jsonb,'test',platform.current_actor())
        FROM platform.setting WHERE key IN ('notify.invoice_sms','notify.sms_enabled')`.execute(trx);
      for (const id of [first,second]) {
        const blocked=id===first ? null : "فاکتور کامل تسویه نشده است";
        const decision=await sql`SELECT platform.receipt_sms_block(i) sms,platform.receipt_sms_block(i,true) hook
          FROM sales.invoice i WHERE id=${id}::uuid`.execute(trx);
        assert.deepEqual(decision.rows,[{sms:blocked,hook:blocked}]);
      }
    });
    const fresh = {...base,amount:"2000000",refNo:"fresh",allocations:[{invoiceId:second,expectedDue:"2000000",amount:"2000000"}]};
    assert.equal((await post(tx,{...fresh,amount:"1000000"})).statusCode,409);
    assert.equal((await post(tx,{...fresh,allocations:pending.allocations})).statusCode,409);
    assert.equal((await post(tx,{...fresh,refNo:"123456"})).statusCode,409);
    assert.equal((await post(tx,{...fresh,allocations:[{...fresh.allocations[0],amount:"abc"}]})).statusCode,400);
    assert.deepEqual(await snapshot(),before);
    const freshKey = crypto.randomUUID();
    const created = await post(tx,fresh,freshKey);
    assert.equal(created.statusCode,201,created.body);
    const after = await snapshot();
    assert.equal(Number(after!.tx),Number(before!.tx)+1);
    assert.equal(Number(after!.entries),Number(before!.entries)+1);
    assert.equal(after!.payments,before!.payments);
    assert.equal(after!.moves,before!.moves);
    assert.deepEqual(after!.drawer,before!.drawer);
    assert.equal((await post(tx,fresh,freshKey)).json().replayed,true);
    assert.equal((await post(tx,fresh)).statusCode,409);
    assert.deepEqual(await snapshot(),after);
    assert.equal(await detail(second),"0");
    const list = await app.inject({method:"GET",url:"/invoices?status=settled",...a});
    assert.equal(list.statusCode,200,list.body);
    for (const id of [first,second]) {
      const row = list.json().rows.find((x:{id:string})=>x.id===id);
      assert.equal(row.remainingAmount,"0");
      assert.equal(row.receivedAmount,"4000000");
    }
    const preview = await sql<{outstanding:string;max_refund:string}>`SELECT trim_scale(outstanding)::text outstanding,trim_scale(max_refund)::text max_refund
      FROM sales.return_account_preview(${first}::uuid,
        (SELECT jsonb_agg(jsonb_build_object('invoiceLineId',id,'qty',1)) FROM sales.invoice_line WHERE invoice_id=${first}::uuid),NULL)`.execute(handle.db);
    assert.deepEqual(preview.rows[0],{outstanding:"0",max_refund:"4000000"});
  });

  test("ارتقای سبد با بیعانه، آخرین کالا را بدون جابه‌جایی فیزیکی نگه می‌دارد", async () => {
    const migration = await readFile(new URL("../../../db/migrations/162_checkout_reconciliation.sql", import.meta.url), "utf8");
    // Run the actual data step twice against pre-hold drafts, rolling everything back.
    const backfill = migration.match(/LOCK TABLE sales\.invoice[^;]+;\s*INSERT INTO sales\.checkout_hold[^;]+;/)?.[0];
    assert.ok(backfill);
    const client = new pg.Client({connectionString:disposable!.ownerUrl});
    await client.connect();
    try {
      await client.query("BEGIN");
      const actor = ids.admin;
      await client.query("SELECT platform.set_actor($1)",[actor]);
      const wh = "00000000-0000-7000-8000-000000000101";
      const sku = (await client.query(`WITH p AS (INSERT INTO catalog.product(code,name_internal)
        VALUES ($1,'سبد قدیمی') RETURNING id)
        INSERT INTO catalog.variation(product_id,sku,color,size) SELECT id,$1,'سبز','M' FROM p RETURNING id`,
        ["L"+suffix])).rows[0].id;
      await client.query("SELECT inventory.apply_movement($1,$2,1,'opening',NULL,NULL,$3,700000)",[sku,wh,actor]);
      const cart = async () => {
        const id = (await client.query(`INSERT INTO sales.invoice(branch_id,warehouse_id,channel,created_by)
          VALUES($1,$2,'pos',$3) RETURNING id`,[BRANCH,wh,actor])).rows[0].id;
        await client.query(`INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,net_amount)
          VALUES($1,1,$2,1,1000000,1000000)`,[id,sku]);
        return id;
      };
      const paid = await cart(), rival = await cart();
      await client.query("INSERT INTO treasury.payment(invoice_id,method_code,amount) VALUES($1,'cash',600000)",[paid]);
      await client.query(backfill);
      await client.query(backfill);
      await client.query("SELECT sales.expire_checkout_holds()");
      const holds = await client.query(`SELECT h.invoice_id,h.state,h.expires_at,b.on_hand::int,b.reserved::int
        FROM sales.checkout_hold h JOIN inventory.stock_balance b ON b.variation_id=$1
        WHERE h.invoice_id IN ($2,$3)`,[sku,paid,rival]);
      assert.deepEqual(holds.rows,[{invoice_id:paid,state:"active",expires_at:null,on_hand:1,reserved:1}]);
      await assert.rejects(client.query("SELECT sales.prepare_checkout($1,'pay')",[rival]),/موجودی قابل فروش کافی نیست/);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });
});
