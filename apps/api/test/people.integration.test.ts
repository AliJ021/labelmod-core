import { loginWithMfa } from "./helpers/login-with-mfa.ts";
/**
 * تست یکپارچه مدیریت پرسنل و مشتری — روی پستگرس واقعی.
 *
 * سه ادعا که هر سه، شکستشان بی‌صداست:
 *
 * ۱. **راز از هیچ پاسخی بیرون نمی‌رود.** نه هش رمز، نه هش PIN، نه
 *    راز TOTP. اگر روزی یکی از این‌ها به `select` اضافه شود، هیچ
 *    خطایی نمی‌دهد — فقط در JSON می‌نشیند.
 *
 * ۲. **غیرفعال‌کردن همان لحظه اثر می‌کند.** بدون بستن نشست‌ها، کسی که
 *    اخراج شده تا ۱۲ ساعت دیگر داخل سیستم است.
 *
 * ۳. **کسی نمی‌تواند خودش را بیرون بیندازد.** مدیری که حساب خودش را
 *    غیرفعال کند، دیگر نمی‌تواند برش گرداند و تنها راه، SSH به سرور
 *    است.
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
import { UserService } from "../src/people/user.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = DATABASE_URL ? false : "DATABASE_URL تنظیم نشده — تست یکپارچه رد شد";

const BRANCH = "00000000-0000-7000-8000-000000000001";
const OTHER_BRANCH = "00000000-0000-7000-8000-000000000002";

interface UserJson {
  id: string;
  username: string;
  fullName: string;
  isActive: boolean;
  hasPin: boolean;
  hasTotp: boolean;
  roles: Array<{ roleCode: string; branchId: string | null }>;
  activeSessions: number;
}

describe("پرسنل و مشتری", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let app: FastifyInstance;

  const suffix = `u${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const PASSWORD = "رمز-مدیریت-کاربر-و-به‌قدر-کافی-بلند";
  const admin = `uadm_${suffix}`;
  const cashier = `ucash_${suffix}`;
  const supervisor = `usup_${suffix}`;
  const branchSupervisor = `ubrsup_${suffix}`;
  let adminId = "";

  const sessions = new Map<
    string,
    { cookies: Record<string, string>; headers: Record<string, string> }
  >();

  /**
   * هر کاربر IP خودش را می‌گیرد.
   *
   * محدودیت نرخ ورود ۵ در دقیقه **بر IP** است. بدون این، تست‌هایی که
   * چند کاربر می‌سازند و وارد می‌شوند، به سقف می‌خوردند — و آن یک
   * دفاع واقعی است که نباید برای راحتی تست ضعیف شود.
   */
  function ipFor(name: string): string {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 250;
    return `10.9.${Math.floor(h / 250) + 1}.${(h % 250) + 2}`;
  }

  async function loginAs(username: string, password = PASSWORD) {
    const cached = sessions.get(username);
    if (cached) return cached;
    const r = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: ipFor(username),
      payload: { username, password, deviceFingerprint: `fp-${suffix}-${username}` },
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

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);

    const hash = await hashSecret(PASSWORD);
    for (const [username, name, role] of [
      [admin, "مدیر پرسنل", "admin"],
      [cashier, "صندوق‌دار پرسنل", "cashier"],
      [supervisor, "سرپرست پرسنل", "supervisor"],
      [branchSupervisor, "سرپرست شعبه", "supervisor"],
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
      if (role === "admin") adminId = u.id;
    }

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

  // ── پرسنل ──────────────────────────────────────────────────────

  test("صندوق‌دار فهرست پرسنل را نمی‌بیند", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/users",
      ...(await loginAs(cashier)),
    });
    assert.equal(r.statusCode, 403, r.body);
  });

  test("فهرست پرسنل هیچ رازی برنمی‌گرداند", async () => {
    // **ادعای مرکزی.** اگر روزی `password_hash` به select اضافه شود،
    // هیچ خطایی نمی‌دهد — فقط در JSON می‌نشیند.
    const r = await app.inject({
      method: "GET",
      url: "/users",
      ...(await loginAs(admin)),
    });
    assert.equal(r.statusCode, 200, r.body);
    const raw = r.body;
    for (const secret of ["password_hash", "passwordHash", "pin_hash", "pinHash", "totp"]) {
      assert.equal(raw.includes(secret), false, `«${secret}» نباید در پاسخ باشد`);
    }
    const list = (JSON.parse(raw) as { users: UserJson[] }).users;
    assert.ok(list.length >= 3);
    // ولی «دارد یا ندارد» برمی‌گردد — که یک واقعیت است، نه یک راز.
    assert.equal(typeof list[0]?.hasPin, "boolean");
  });

  test("ساخت کاربر: رمز یک بار برمی‌گردد و با همان می‌شود وارد شد", async () => {
    const s = await loginAs(admin);
    const username = `new_${suffix}`;
    const r = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username,
        fullName: "کاربر تازه",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    assert.equal(r.statusCode, 201, r.body);
    const out = JSON.parse(r.body) as { id: string; password: string };
    assert.ok(out.password.length >= 16, "رمز باید بلند باشد");

    // رمز واقعاً کار می‌کند — یعنی هش درست نوشته شده.
    const login = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: ipFor(username),
      payload: { username, password: out.password, deviceFingerprint: `fp-${username}` },
    });
    assert.equal(login.statusCode, 200, login.body);

    // و از هیچ مسیری دوباره خواندنی نیست.
    const again = await app.inject({ method: "GET", url: `/users/${out.id}`, ...s });
    assert.equal(again.statusCode, 200);
    assert.equal(again.body.includes(out.password), false, "رمز نباید دوباره برگردد");
  });

  test("نام کاربری تکراری و نام کاربری فارسی رد می‌شوند", async () => {
    const s = await loginAs(admin);
    const dup = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username: admin,
        fullName: "تکراری",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    assert.equal(dup.statusCode, 409, dup.body);

    const fa = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username: "علی",
        fullName: "نام فارسی",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    // نام کاربری فارسی یعنی کاربری که نمی‌داند دقیقاً چه تایپ کند.
    assert.equal(fa.statusCode, 400, fa.body);
  });

  test("نقش ناموجود، ۴۲۲ فارسی می‌گیرد نه خطای کلید خارجی", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/users",
      ...(await loginAs(admin)),
      payload: {
        username: `bad_${suffix}`,
        fullName: "نقش غلط",
        roles: [{ roleCode: "wizard", branchId: BRANCH }],
      },
    });
    assert.equal(r.statusCode, 422, r.body);
    assert.match(JSON.parse(r.body).error.message as string, /نقش/);
  });

  test("غیرفعال‌کردن، نشست‌های کاربر را همان لحظه می‌بندد", async () => {
    const s = await loginAs(admin);
    const username = `fired_${suffix}`;
    const created = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username,
        fullName: "کاربر اخراجی",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    const { id, password } = JSON.parse(created.body) as { id: string; password: string };

    const login = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: ipFor(username),
      payload: { username, password, deviceFingerprint: `fp-${username}` },
    });
    assert.equal(login.statusCode, 200);
    const cookie = login.cookies.find((c) => c.name === "labelmod_session")?.value ?? "";

    const before = await app.inject({
      method: "GET",
      url: "/auth/me",
      cookies: { labelmod_session: cookie },
    });
    assert.equal(before.statusCode, 200, "پیش از غیرفعال‌سازی، نشست کار می‌کند");

    const off = await app.inject({
      method: "PATCH",
      url: `/users/${id}`,
      ...s,
      payload: { isActive: false },
    });
    assert.equal(off.statusCode, 200, off.body);

    // **بدون این، کسی که اخراج شده تا ۱۲ ساعت دیگر داخل سیستم است.**
    const after2 = await app.inject({
      method: "GET",
      url: "/auth/me",
      cookies: { labelmod_session: cookie },
    });
    assert.equal(after2.statusCode, 401, "نشست باید همان لحظه بسته شود");
  });

  test("مدیر نمی‌تواند حساب خودش را غیرفعال کند", async () => {
    const r = await app.inject({
      method: "PATCH",
      url: `/users/${adminId}`,
      ...(await loginAs(admin)),
      payload: { isActive: false },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(JSON.parse(r.body).error.code, "self_deactivate");
  });

  test("تغییر رمز، نشست‌های قبلی را می‌بندد", async () => {
    const s = await loginAs(admin);
    const username = `reset_${suffix}`;
    const created = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username,
        fullName: "کاربر رمز",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    const { id, password } = JSON.parse(created.body) as { id: string; password: string };
    const login = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: ipFor(username),
      payload: { username, password, deviceFingerprint: `fp-${username}` },
    });
    const cookie = login.cookies.find((c) => c.name === "labelmod_session")?.value ?? "";

    const reset = await app.inject({
      method: "POST",
      url: `/users/${id}/reset-password`,
      ...s,
      payload: {},
    });
    assert.equal(reset.statusCode, 200, reset.body);
    const fresh = (JSON.parse(reset.body) as { password: string }).password;
    assert.notEqual(fresh, password);

    // اگر دلیل تغییر رمز نشت بوده، نگه‌داشتن نشست‌ها یعنی اصلاح بی‌اثر.
    const old = await app.inject({
      method: "GET",
      url: "/auth/me",
      cookies: { labelmod_session: cookie },
    });
    assert.equal(old.statusCode, 401, "نشست قبلی باید بسته شده باشد");
  });

  test("مدیر می‌تواند رمز دلخواه بگذارد و رمز کوتاه رد می‌شود", async () => {
    const s = await loginAs(admin);
    // سقف نام کاربری ۳۲ کاراکتر است؛ پیشوند بلندِ قبلی همراه Date.now
    // از سقف رد می‌شد و تست پیش از رسیدن به تغییر رمز، کاربر را نمی‌ساخت.
    const username = `cp_${suffix}`;
    const created = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username,
        fullName: "کاربر رمز دلخواه",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const { id } = JSON.parse(created.body) as { id: string };

    const tooShort = await app.inject({
      method: "POST",
      url: `/users/${id}/reset-password`,
      ...s,
      payload: { password: "short" },
    });
    assert.equal(tooShort.statusCode, 400, tooShort.body);

    const chosen = "رمز-دلخواه-امن-برای-کاربر-۱۲۳";
    const reset = await app.inject({
      method: "POST",
      url: `/users/${id}/reset-password`,
      ...s,
      payload: { password: chosen },
    });
    assert.equal(reset.statusCode, 200, reset.body);
    assert.equal((JSON.parse(reset.body) as { password: string }).password, chosen);

    const login = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: ipFor(username),
      payload: { username, password: chosen, deviceFingerprint: `fp-${username}` },
    });
    assert.notEqual(login.statusCode, 401, login.body);
  });

  test("نقش‌ها مطلق‌اند: فهرست تازه جای قبلی می‌نشیند", async () => {
    const s = await loginAs(admin);
    const created = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username: `roles_${suffix}`,
        fullName: "کاربر نقش",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    const { id } = JSON.parse(created.body) as { id: string };

    const put = await app.inject({
      method: "PUT",
      url: `/users/${id}/roles`,
      ...s,
      payload: { roles: [{ roleCode: "warehouse", branchId: BRANCH }] },
    });
    assert.equal(put.statusCode, 200, put.body);
    const after2 = JSON.parse(put.body) as UserJson;
    assert.equal(after2.roles.length, 1, "نقش قبلی برداشته شد، نه اینکه اضافه شود");
    assert.equal(after2.roles[0]?.roleCode, "warehouse");

    // کاربر بدون نقش نمی‌ماند.
    const empty = await app.inject({
      method: "PUT",
      url: `/users/${id}/roles`,
      ...s,
      payload: { roles: [] },
    });
    assert.equal(empty.statusCode, 400, empty.body);
  });

  test("نقش «همه شعبه‌ها» را کسی که دامنه‌اش یک شعبه است نمی‌دهد", async () => {
    // ارتقای دامنه: کاربر شعبه‌ای نباید بتواند کاربری با دسترسی کامل
    // بسازد و از راه او چیزی را ببیند که خودش حق دیدنش را ندارد.
    //
    // کاربر مدیرِ این تست به شعبه بند است، پس `branchId: null` باید
    // رد شود — حتی با داشتن `user.manage`.
    const r = await app.inject({
      method: "POST",
      url: "/users",
      ...(await loginAs(admin)),
      payload: {
        username: `god_${suffix}`,
        fullName: "دسترسی کامل",
        roles: [{ roleCode: "admin", branchId: null }],
      },
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(JSON.parse(r.body).error.code, "scope_escalation");
  });

  test("مدیر شعبه کاربر شعبه دیگر را نمی‌بیند یا تغییر نمی‌دهد", async () => {
    await handle.db
      .insertInto("platform.branch")
      .values({ id: OTHER_BRANCH, code: `other_${suffix}`, name: "شعبه دیگر", is_active: true })
      .execute();
    const foreign = await handle.db
      .insertInto("identity.app_user")
      .values({
        username: `foreign_${suffix}`,
        full_name: "کاربر شعبه دیگر",
        password_hash: await hashSecret(PASSWORD),
        is_active: true,
        mobile: null,
        pin_hash: null,
        totp_secret: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await handle.db
      .insertInto("identity.user_role")
      .values({ user_id: foreign.id, role_code: "cashier", branch_id: OTHER_BRANCH })
      .execute();

    const service = new UserService(handle.db);
    await assert.rejects(service.setRoles({ id: adminId, actorId: adminId,
      roles: [{ roleCode: "admin", branchId: OTHER_BRANCH }] }), { code: "scope_escalation" });
    const s = await loginAs(admin);
    const list = await app.inject({ method: "GET", url: "/users", ...s });
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.body.includes(foreign.id), false, "کاربر بیرون دامنه نباید فهرست شود");

    const attempts = [
      app.inject({ method: "GET", url: `/users/${foreign.id}`, ...s }),
      app.inject({
        method: "PATCH",
        url: `/users/${foreign.id}`,
        ...s,
        payload: { fullName: "دستکاری" },
      }),
      app.inject({
        method: "PUT",
        url: `/users/${foreign.id}/roles`,
        ...s,
        payload: { roles: [{ roleCode: "cashier", branchId: BRANCH }] },
      }),
      app.inject({
        method: "POST",
        url: `/users/${foreign.id}/reset-password`,
        ...s,
        payload: {},
      }),
      app.inject({
        method: "PUT",
        url: `/users/${foreign.id}/pin`,
        ...s,
        payload: { pin: "4271" },
      }),
    ];
    for (const response of await Promise.all(attempts)) {
      assert.equal(response.statusCode, 404, response.body);
    }
  });

  /**
   * برداشتن عامل دوم کاربر دیگر هم مدیریت کاربر است و همان دامنه را دارد.
   *
   * `DELETE /users/:id/2fa` فقط `user.manage` را می‌سنجید، نه شعبهٔ هدف را —
   * برخلاف ویرایش، تغییر رمز، PIN و قطع نشست. مدیرِ یک شعبه می‌توانست عامل
   * دوم مدیر سراسری را بردارد و حساب او را به «فقط رمز» برگرداند.
   *
   * ⚠️ این آزمون پس از آزمون بالا اجرا می‌شود و کاربر شعبهٔ دیگرِ همان را
   *    به کار می‌برد؛ مستقل بودنش را با ساخت کاربر تازه حفظ می‌کند.
   */
  test("مدیر شعبه عامل دوم کاربر شعبهٔ دیگر را برنمی‌دارد", async () => {
    const victim = await handle.db
      .insertInto("identity.app_user")
      .values({
        username: `foreign2fa_${suffix}`,
        full_name: "کاربر عامل‌دار شعبه دیگر",
        password_hash: await hashSecret(PASSWORD),
        is_active: true,
        mobile: null,
        pin_hash: null,
        totp_secret: "JBSWY3DPEHPK3PXP",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await handle.db
      .insertInto("identity.user_role")
      .values({ user_id: victim.id, role_code: "admin", branch_id: OTHER_BRANCH })
      .execute();
    await handle.db
      .insertInto("identity.recovery_code")
      .values({ user_id: victim.id, code_hash: "x".repeat(64) })
      .execute();

    const s = await loginAs(admin);
    const r = await app.inject({ method: "DELETE", url: `/users/${victim.id}/2fa`, ...s });
    assert.equal(r.statusCode, 404, r.body);

    const after = await sql<{ totp: boolean; codes: string }>`
      SELECT (totp_secret IS NOT NULL) AS totp,
             (SELECT count(*)::text FROM identity.recovery_code WHERE user_id = u.id) AS codes
        FROM identity.app_user u WHERE u.id = ${victim.id}::uuid`.execute(handle.db);
    assert.deepEqual(after.rows[0], { totp: true, codes: "1" }, "عامل دوم و کدهای بازیابی دست نخوردند");
    const audit = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM platform.audit_log
       WHERE action = 'auth.totp_disable' AND entity_id = ${victim.id}`.execute(handle.db);
    assert.equal(audit.rows[0]!.n, "0", "هیچ ردّ حسابرسیِ برداشتنی ثبت نشد");
  });

  test("PIN تعیین و برداشته می‌شود، و خودش هرگز برنمی‌گردد", async () => {
    const s = await loginAs(admin);
    const created = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username: `pin_${suffix}`,
        fullName: "کاربر PIN",
        roles: [{ roleCode: "cashier", branchId: BRANCH }],
      },
    });
    const { id } = JSON.parse(created.body) as { id: string };

    const set = await app.inject({
      method: "PUT",
      url: `/users/${id}/pin`,
      ...s,
      payload: { pin: "4271" },
    });
    assert.equal(set.statusCode, 200, set.body);

    const after2 = await app.inject({ method: "GET", url: `/users/${id}`, ...s });
    const u = JSON.parse(after2.body) as UserJson;
    assert.equal(u.hasPin, true, "«دارد» برمی‌گردد");

    // ⚠️ زیررشته‌جویی روی **کل بدنه** برای یک PIN چهاررقمی گاه‌به‌گاه
    //    شکست می‌دهد، و شکستش هیچ ربطی به نشت ندارد: بدنه نام کاربری
    //    را دارد، نام کاربری از `Date.now()` ساخته می‌شود، و هر وقت آن
    //    رشتهٔ رقمی اتفاقاً «4271» را در خودش داشته باشد ادعا قرمز
    //    می‌شود. اثبات شد — با `suffix = u4271…` این تست شکست، بی‌آنکه
    //    چیزی لو رفته باشد.
    //
    //    برای رازِ پرآنتروپی (بالاتر، ۲۴ بایت تصادفی) زیررشته درست است
    //    چون برخورد عملاً ممکن نیست. برای چهار رقم نیست.
    //
    //    تستی که فقط گاهی پاس شود خودش یک نقص است، نه یک مزاحمت.
    const leaks: string[] = [];
    const scan = (node: unknown, path: string): void => {
      if (typeof node === "string" || typeof node === "number") {
        if (String(node) === "4271") leaks.push(path);
      } else if (Array.isArray(node)) {
        node.forEach((v, i) => scan(v, `${path}[${i}]`));
      } else if (node !== null && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (/pin/i.test(k) && k !== "hasPin") leaks.push(`${path}.${k} (کلید)`);
          scan(v, `${path}.${k}`);
        }
      }
    };
    scan(u, "user");
    assert.deepEqual(leaks, [], `خودِ PIN یا کلید PIN در پاسخ: ${leaks.join(", ")}`);

    const clear = await app.inject({
      method: "PUT",
      url: `/users/${id}/pin`,
      ...s,
      payload: { pin: null },
    });
    assert.equal(clear.statusCode, 200, clear.body);
    const gone = await app.inject({ method: "GET", url: `/users/${id}`, ...s });
    assert.equal((JSON.parse(gone.body) as UserJson).hasPin, false);

    // PIN سه‌رقمی رد می‌شود.
    const short = await app.inject({
      method: "PUT",
      url: `/users/${id}/pin`,
      ...s,
      payload: { pin: "123" },
    });
    assert.equal(short.statusCode, 400, short.body);
  });

  // ── مشتری ──────────────────────────────────────────────────────

  test("نقش شعبه‌ای به پرونده سراسری مشتری دسترسی ندارد", async () => {
    const result = await sql<{ id: string }>`INSERT INTO sales.customer (mobile_normalized, full_name)
      VALUES ('09120000000', 'پرونده بدون رابطه شعبه') RETURNING id`.execute(handle.db);
    const id = result.rows[0]!.id;
    const s = await loginAs(branchSupervisor);
    const list = await app.inject({ method: "GET", url: "/customers?q=09120000000", ...s });
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json().customers, [], "پرونده سراسری نباید از جست‌وجو افشا شود");
    for (const request of [
      { method: "GET", url: `/customers/${id}` },
      { method: "GET", url: `/customers/${id}/measures` },
      { method: "GET", url: `/customers/${id}/fitting` },
      { method: "POST", url: "/customers", payload: { mobile: "09120000000" } },
      { method: "PATCH", url: `/customers/${id}`, payload: { internalNote: "نباید نوشته شود" } },
      { method: "PUT", url: `/customers/${id}/measures`, payload: { values: { height: 180 } } },
    ] as const) {
      const r = await app.inject({ ...request, ...s });
      assert.equal(r.statusCode, 403, r.body);
    }
    const unchanged = await handle.db.selectFrom("sales.customer").select("internal_note")
      .where("id", "=", id).executeTakeFirstOrThrow();
    assert.equal(unchanged.internal_note, null);
  });

  test("customer paging respects filters and excludes the lookahead row", async () => {
    const s = await loginAs(supervisor);
    for (const suffix of ["11", "12", "13"]) {
      const insert = await app.inject({ method: "POST", url: "/customers", ...s,
        payload: {mobile: "090000002" + suffix, fullName: "آزمونصفحات " + suffix} });
      assert.equal(insert.statusCode, 201, insert.body);
    }
    const readPage = (page: number) => app.inject({method:"GET", ...s,
      url: "/customers?q=" + encodeURIComponent("آزمونصفحات") + "&limit=2&page=" + page});
    const first = (await readPage(1)).json();
    const last = (await readPage(2)).json();
    assert.equal(first.hasMore, true);
    assert.equal(first.customers.length, 2);
    assert.equal(last.hasMore, false);
    assert.equal(last.customers.length, 1);
    assert.equal(new Set([...first.customers, ...last.customers].map(row => row.id)).size, 3);
    assert.equal((await readPage(0)).statusCode, 400);
  });

  test("شماره تکراری، مشتری دوم نمی‌سازد", async () => {
    // **ادعای مرکزی مشتری.** اگر جدا بود، مشتری‌ای که یک بار آنلاین و
    // یک بار حضوری خرید کند دو حساب داشت و مانده‌اش بین آن دو گم
    // می‌شد.
    const s = await loginAs(supervisor);
    const first = await app.inject({
      method: "POST",
      url: "/customers",
      ...s,
      payload: { mobile: "09121234567", fullName: "مشتری تست" },
    });
    assert.equal(first.statusCode, 201, first.body);
    const a = JSON.parse(first.body) as { id: string; created: boolean; mobile: string };
    assert.equal(a.created, true);

    // همان شماره با شکل دیگر — نرمال‌سازی در دیتابیس.
    const second = await app.inject({
      method: "POST",
      url: "/customers",
      ...s,
      payload: { mobile: "+989121234567" },
    });
    assert.equal(second.statusCode, 200, second.body);
    const b = JSON.parse(second.body) as { id: string; created: boolean };
    assert.equal(b.created, false, "پیدا شد، ساخته نشد");
    assert.equal(b.id, a.id, "همان مشتری");
  });

  test("نام موجود با یک تایپ عجله‌ای بازنویسی نمی‌شود", async () => {
    const s = await loginAs(supervisor);
    const again = await app.inject({
      method: "POST",
      url: "/customers",
      ...s,
      payload: { mobile: "09121234567", fullName: "اسم اشتباه" },
    });
    assert.equal(again.statusCode, 200);
    assert.equal(
      (JSON.parse(again.body) as { fullName: string }).fullName,
      "مشتری تست",
      "نام قبلی سر جایش می‌ماند؛ ویرایش مسیر خودش را دارد",
    );
  });

  test("جست‌وجو سمت سرور است و با شماره و نام کار می‌کند", async () => {
    const s = await loginAs(supervisor);
    for (const q of ["0912123", "مشتری تست"]) {
      const r = await app.inject({
        method: "GET",
        url: `/customers?q=${encodeURIComponent(q)}`,
        ...s,
      });
      assert.equal(r.statusCode, 200, r.body);
      const rows = (JSON.parse(r.body) as { customers: Array<{ mobile: string }> }).customers;
      assert.ok(
        rows.some((c) => c.mobile.includes("9121234567")),
        `جست‌وجوی «${q}» باید مشتری را پیدا کند`,
      );
    }
  });

  test("Register surname matches show contact data and both default customer preferences", async () => {
    const staff=await loginAs(supervisor);
    const response=await app.inject({method:"GET",url:"/pos/customer-matches?"+new URLSearchParams({branchId:BRANCH,name:"مشتری تست"}),...staff});
    assert.equal(response.statusCode,200,response.body);
    assert.ok(response.json().customers.length>0);
    assert.deepEqual(Object.keys(response.json().customers[0]).sort(),["mobile","name"]);
    const profile=await app.inject({method:"GET",url:"/customers?q=09121234567",...staff});
    const person=profile.json().customers[0];
    assert.equal(person.consentSms,true);
    assert.equal(person.consentMarketing,true);
  });
  test("سقف اعتبار و رضایت، ردّ حسابرسی می‌گذارند", async () => {
    const s = await loginAs(supervisor);
    const list = await app.inject({ method: "GET", url: "/customers?q=0912123", ...s });
    const id = (JSON.parse(list.body) as { customers: Array<{ id: string }> }).customers[0]!.id;

    const patch = await app.inject({
      method: "PATCH",
      url: `/customers/${id}`,
      ...s,
      payload: { creditLimit: "5000000", consentSms: true, consentMarketing: false },
    });
    assert.equal(patch.statusCode, 200, patch.body);
    const c = JSON.parse(patch.body) as {
      creditLimit: string;
      consentSms: boolean;
      consentMarketing: boolean;
    };
    assert.equal(c.creditLimit, "5000000", "پول در JSON رشته است");
    assert.equal(c.consentSms, true);
    assert.equal(c.consentMarketing, false, "رضایت پیامک و تبلیغات جدا هستند");

    const audit = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM platform.audit_log
       WHERE action = 'customer.update' AND entity_id = ${id}
    `.execute(handle.db);
    assert.equal(Number(audit.rows[0]!.n), 1, "تغییر سقف اعتبار ردّ حسابرسی دارد");
  });


  test("A store-wide messaging pause preserves individual choices when resumed", async () => {
    const staff=await loginAs(supervisor), owner=await loginAs(admin);
    const profile=async()=> (await app.inject({method:"GET",url:"/customers?q=09121234567",...staff})).json().customers[0];
    const person=await profile();
    const enabled=await app.inject({method:"PATCH",url:"/customers/"+person.id,...staff,payload:{consentMarketing:true}});
    assert.equal(enabled.statusCode,200,enabled.body);
    const setting=(value:boolean)=>app.inject({method:"PATCH",url:"/settings/notify.customer_offers",...owner,
      payload:{value,reason:"آزمون تنظیم پیامک فروشگاه"}});
    assert.equal((await setting(false)).statusCode,200);
    try {
      const paused=await profile();
      assert.equal(paused.consentMarketing,false);
      assert.equal(paused.marketingPreference,true);
      assert.equal(paused.consentSms,true);
      const edit=await app.inject({method:"PATCH",url:"/customers/"+person.id,...staff,payload:{consentMarketing:false}});
      assert.equal(edit.statusCode,200,edit.body);
      const log = await sql`SELECT a.before->'consentMarketing' AS previous, a.after->'consentMarketing' AS current
          FROM platform.audit_log a WHERE a.entity_id=${person.id} AND a.action='customer.update'
          ORDER BY id DESC LIMIT 1`.execute(handle.db);
      assert.deepEqual(log.rows[0],{previous:true,current:false});
      assert.equal(paused.storeOffersEnabled,false);
      assert.equal(paused.storeReceiptsEnabled,true);
    } finally {
      assert.equal((await setting(true)).statusCode,200);
    }
    assert.equal((await profile()).consentMarketing,false);
  });

  test("انباردار پرونده مشتری را نمی‌بیند", async () => {
    const s = await loginAs(admin);
    const created = await app.inject({
      method: "POST",
      url: "/users",
      ...s,
      payload: {
        username: `wh_${suffix}`,
        fullName: "انباردار",
        roles: [{ roleCode: "warehouse", branchId: BRANCH }],
      },
    });
    const { password } = JSON.parse(created.body) as { password: string };
    const login = await loginWithMfa(app, {
      method: "POST",
      url: "/auth/login",
      remoteAddress: ipFor(`wh_${suffix}`),
      payload: {
        username: `wh_${suffix}`,
        password,
        deviceFingerprint: `fp-wh-${suffix}`,
      },
    });
    const cookie = login.cookies.find((c) => c.name === "labelmod_session")?.value ?? "";
    const r = await app.inject({
      method: "GET",
      url: "/customers",
      cookies: { labelmod_session: cookie },
    });
    assert.equal(r.statusCode, 403, r.body);
  });

  // ═══════════════════════════════════════════════════════════════════
  // شناسنامه مشتری
  // ═══════════════════════════════════════════════════════════════════

  const customerId = async (sess: Awaited<ReturnType<typeof loginAs>>) => {
    const list = await app.inject({ method: "GET", url: "/customers?q=0912123", ...sess });
    return (JSON.parse(list.body) as { customers: Array<{ id: string }> }).customers[0]!.id;
  };

  test("نشانی و کد پستی روی پرونده می‌نشینند — کد پستی نرمال‌شده", async () => {
    const s = await loginAs(supervisor);
    const id = await customerId(s);
    const r = await app.inject({
      method: "PATCH",
      url: `/customers/${id}`,
      ...s,
      // رقم فارسی با خط تیره — همان چیزی که صفحه‌کلید فارسی می‌فرستد.
      payload: {
        address: "تهران، خیابان نمونه، پلاک ۱",
        postalCode: "۱۲۳۴۵-۶۷۸۹۰",
        city: "تهران",
        province: "تهران",
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const c = JSON.parse(r.body) as { postalCode: string; city: string; address: string };
    assert.equal(c.postalCode, "1234567890", "کد پستی باید در دیتابیس نرمال شود");
    assert.equal(c.city, "تهران");
    assert.match(c.address, /پلاک/);
  });

  test("کد پستی نُه‌رقمی ۴۲۲ می‌گیرد، نه اینکه نصفه ذخیره شود", async () => {
    // کد پستی نصفه یعنی برچسب پستی غلط چاپ شود و بسته برنگردد —
    // بدتر از خالی بودنش.
    const s = await loginAs(supervisor);
    const id = await customerId(s);
    const r = await app.inject({
      method: "PATCH",
      url: `/customers/${id}`,
      ...s,
      payload: { postalCode: "123456789" },
    });
    assert.equal(r.statusCode, 422, r.body);

    // و مقدار قبلی دست‌نخورده مانده.
    const after = await app.inject({ method: "GET", url: `/customers/${id}`, ...s });
    const c = (JSON.parse(after.body) as { customer: { postalCode: string } }).customer;
    assert.equal(c.postalCode, "1234567890", "ردِ اعتبارسنجی نباید مقدار قبلی را پاک کند");
  });

  test("کد پستی خالی یعنی پاک کردن، نه خطا", async () => {
    const s = await loginAs(supervisor);
    const id = await customerId(s);
    const r = await app.inject({
      method: "PATCH", url: `/customers/${id}`, ...s, payload: { postalCode: null },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((JSON.parse(r.body) as { postalCode: string | null }).postalCode, null);
  });

  test("کلیدهای اندازه از دیتابیس می‌آیند، با برچسب و بازه", async () => {
    const s = await loginAs(supervisor);
    const r = await app.inject({ method: "GET", url: "/measure-keys", ...s });
    assert.equal(r.statusCode, 200, r.body);
    const keys = (JSON.parse(r.body) as {
      keys: Array<{ key: string; label: string; minValue: string; groupKey: string }>;
    }).keys;
    assert.ok(keys.length >= 13, `انتظار دست‌کم ۱۳ کلید، واقعی ${keys.length}`);
    // سه گروهی که مالک نام برد: پا، پایین‌تنه، بالاتنه.
    const groups = new Set(keys.map((k) => k.groupKey));
    for (const g of ["foot", "lower", "upper"]) {
      assert.ok(groups.has(g), `گروه «${g}» باید باشد`);
    }
    const height = keys.find((k) => k.key === "height");
    assert.ok(height, "کلید قد باید باشد");
    assert.equal(height.label, "قد", "برچسب فارسی از دیتابیس می‌آید، نه از React");
  });

  test("اندازه‌ها ثبت و کامل جایگزین می‌شوند", async () => {
    const s = await loginAs(supervisor);
    const id = await customerId(s);

    const put = await app.inject({
      method: "PUT",
      url: `/customers/${id}/measures`,
      ...s,
      payload: { values: { height: 178, chest: 102, inseam: 81, shoe_size: 43 } },
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(
      (JSON.parse(put.body) as { measures: unknown[] }).measures.length, 4);

    // جایگزینی کامل، نه ادغام: فرمی که یک اندازه را پاک می‌کند باید
    // واقعاً پاکش کند.
    const again = await app.inject({
      method: "PUT", url: `/customers/${id}/measures`, ...s,
      payload: { values: { height: 180 } },
    });
    assert.equal(again.statusCode, 200, again.body);
    const m = (JSON.parse(again.body) as { measures: Array<{ key: string; valueCm: string }> })
      .measures;
    assert.equal(m.length, 1, "اندازه‌های قبلی باید رفته باشند");
    assert.equal(m[0]!.key, "height");
  });

  test("اندازه بیرون بازه ۴۰۹ می‌گیرد و پیامش فارسی است", async () => {
    // نگهبان دیتابیس ۴۰۹ می‌دهد نه ۵۰۰ — دفاعی که شبیه خرابی سرور
    // گزارش شود، در عمل خاموش است.
    const s = await loginAs(supervisor);
    const id = await customerId(s);
    const r = await app.inject({
      method: "PUT", url: `/customers/${id}/measures`, ...s,
      payload: { values: { height: 17 } },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.body, /بازه مجاز/, "پیام باید فارسی و برای کاربر باشد");
  });

  test("کلید اندازه تعریف‌نشده رد می‌شود", async () => {
    const s = await loginAs(supervisor);
    const id = await customerId(s);
    const r = await app.inject({
      method: "PUT", url: `/customers/${id}/measures`, ...s,
      payload: { values: { wrist: 18 } },
    });
    assert.equal(r.statusCode, 409, r.body);
  });

  test("اندازه پشت همان دروازه پرونده مشتری است", async () => {
    // صندوق‌دار `customer.manage` ندارد — پس نه پرونده می‌بیند و نه
    // اندازه. اگر روزی این دو دروازه از هم جدا شوند، همین‌جا قرمز
    // می‌شود و آن یک تصمیم آگاهانه خواهد بود، نه یک لغزش.
    const s = await loginAs(cashier);
    for (const url of ["/measure-keys", "/customers"]) {
      const r = await app.inject({ method: "GET", url, ...s });
      assert.equal(r.statusCode, 403, `${url}: ${r.body}`);
    }
  });

  test("سرپرست شعبه دیگر نه پرونده را می‌بیند و نه تغییر می‌دهد", async () => {
    const ownerSession = await loginAs(supervisor);
    const id = await customerId(ownerSession);
    const branch = await sql<{ id: string }>`
      INSERT INTO platform.branch (code, name)
      VALUES (${`OTHER-${suffix}`}, 'شعبه دیگر') RETURNING id
    `.execute(handle.db);
    const outsider = `uother_${suffix}`;
    const user = await handle.db.insertInto("identity.app_user").values({
      username: outsider,
      full_name: "سرپرست شعبه دیگر",
      password_hash: await hashSecret(PASSWORD),
      is_active: true,
      mobile: null,
      pin_hash: null,
      totp_secret: null,
    }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({
      user_id: user.id,
      role_code: "supervisor",
      branch_id: branch.rows[0]!.id,
    }).execute();
    const outsiderSession = await loginAs(outsider);
    const warehouse = await sql<{ id: string }>`
      INSERT INTO inventory.warehouse (branch_id, code, name, kind)
      VALUES (${branch.rows[0]!.id}::uuid, ${`OTHER-WH-${suffix}`}, 'انبار شعبه دیگر', 'store') RETURNING id
    `.execute(handle.db);
    const draft = await app.inject({ method: "POST", url: "/invoices", ...outsiderSession,
      payload: { branchId: branch.rows[0]!.id, warehouseId: warehouse.rows[0]!.id,
        channel: "phone", customerId: id } });
    assert.equal(draft.statusCode, 201, draft.body);
    const linked = await app.inject({ method: "PATCH", url: `/invoices/${draft.json().id}/customer`,
      ...outsiderSession, payload: { mobile: "09121234567" } });
    assert.equal(linked.statusCode, 200, linked.body);
    const grant = await sql<{ n: string }>`SELECT count(*)::text AS n
      FROM sales.customer_branch WHERE customer_id = ${id}::uuid
        AND branch_id = ${branch.rows[0]!.id}::uuid`.execute(handle.db);
    assert.equal(grant.rows[0]!.n, "0", "اتصال فاکتور نباید مجوز پرونده بسازد");

    const search = await app.inject({
      method: "GET", url: "/customers?q=0912123", ...outsiderSession,
    });
    assert.equal(search.statusCode, 200, search.body);
    assert.deepEqual(
      (JSON.parse(search.body) as { customers: unknown[] }).customers,
      [],
      "جست‌وجو نباید شناسه یا نشانی مشتری شعبه دیگر را فاش کند",
    );

    const rediscover = await app.inject({
      method: "POST",
      url: "/customers",
      ...outsiderSession,
      payload: { mobile: "09121234567", fullName: "نام مهاجم" },
    });
    assert.equal(rediscover.statusCode, 403, rediscover.body);

    for (const request of [
      { method: "GET", url: `/customers/${id}` },
      { method: "GET", url: `/customers/${id}/measures` },
      { method: "PATCH", url: `/customers/${id}`, payload: { address: "نشانی مهاجم" } },
      { method: "PUT", url: `/customers/${id}/measures`, payload: { values: { height: 190 } } },
    ] as const) {
      const response = await app.inject({ ...request, ...outsiderSession });
      assert.equal(response.statusCode, 403, `${request.method} ${request.url}: ${response.body}`);
    }

    const after = await app.inject({ method: "GET", url: `/customers/${id}`, ...ownerSession });
    assert.equal(after.statusCode, 200, after.body);
    assert.notEqual(
      (JSON.parse(after.body) as { customer: { address: string | null } }).customer.address,
      "نشانی مهاجم",
      "درخواست ردشده نباید پرونده را تغییر دهد",
    );
  });

  test("پیشنهاد سایز — کالای بدون اندازه حذف نمی‌شود", async () => {
    const s = await loginAs(supervisor);
    const id = await customerId(s);
    await app.inject({
      method: "PUT", url: `/customers/${id}/measures`, ...s,
      payload: { values: { chest: 100, waist: 84 } },
    });

    // ⚠️ تست باید داده‌اش را خودش بسازد.
    //
    // بدون موجودی، فهرست قانوناً خالی است و ادعای «حذف نمی‌شود»
    // روی هیچ اجرا می‌شد — یک تست که خودش را گول می‌زند. پس دو
    // تنوع ساخته می‌شود: یکی با اندازه، یکی **بدون**؛ و هر دو با
    // موجودی، از راه رسید خرید که تنها مسیر ورود کالاست.
    await sql`
      DO $fit$
      DECLARE v_wh uuid; v_sup uuid; v_p uuid; v_a uuid; v_b uuid;
              v_r uuid; v_u uuid; v_br uuid;
      BEGIN
        SELECT id INTO v_wh FROM inventory.warehouse
         WHERE kind = 'store' LIMIT 1;
        SELECT id INTO v_u FROM identity.app_user WHERE username = 'system';
        PERFORM platform.set_actor(v_u, NULL, NULL);

        INSERT INTO purchasing.supplier (code, name)
        VALUES ('S-FITAPI', 'تأمین تست تناسب')
        ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name
        RETURNING id INTO v_sup;

        INSERT INTO catalog.product (code, name_internal)
        VALUES ('P-FITAPI', 'پیراهن تست تناسب') RETURNING id INTO v_p;
        INSERT INTO catalog.variation (product_id, color, size, sku)
        VALUES (v_p, 'سفید', 'M', 'FITAPI-M') RETURNING id INTO v_a;
        INSERT INTO catalog.variation (product_id, color, size, sku)
        VALUES (v_p, 'سفید', 'S', 'FITAPI-S') RETURNING id INTO v_b;

        -- فقط یکی اندازه دارد. دیگری عمداً ندارد.
        INSERT INTO catalog.variation_measure (variation_id, key, value_cm)
        VALUES (v_a, 'chest', 100), (v_a, 'waist', 84);

        SELECT branch_id INTO v_br FROM inventory.warehouse WHERE id = v_wh;
        INSERT INTO purchasing.receipt (number, branch_id, supplier_id, warehouse_id, occurred_at)
        VALUES (platform.next_document_no(v_br, 'purchase', 1405::smallint),
                v_br, v_sup, v_wh, now())
        RETURNING id INTO v_r;
        INSERT INTO purchasing.receipt_line (receipt_id, variation_id, qty, unit_price, line_amount)
        VALUES (v_r, v_a, 3, 300000, 900000), (v_r, v_b, 3, 300000, 900000);
        PERFORM purchasing.post_receipt(v_r, v_u);
      END $fit$;
    `.execute(handle.db);

    const r = await app.inject({ method: "GET", url: `/customers/${id}/fitting`, ...s });
    assert.equal(r.statusCode, 200, r.body);
    const rows = (JSON.parse(r.body) as {
      variations: Array<{ sku: string; matchScore: number | null; matchedKeys: number }>;
    }).variations;

    // ⚠️ ادعای مرکزی: کالاهای بدون اندازه هم می‌آیند، با
    // `matchScore: null`. اگر حذف می‌شدند، فروشگاه نصف ویترینش را
    // نشان نمی‌داد چون انباردار هنوز اندازه‌ها را وارد نکرده.
    assert.ok(rows.length > 0, "فهرست نباید خالی باشد");
    assert.ok(
      rows.some((x) => x.matchScore === null),
      "کالای بدون اندازه باید با matchScore=null بیاید، نه حذف شود",
    );

    // و NULLها آخر می‌نشینند، نه اول.
    const firstNull = rows.findIndex((x) => x.matchScore === null);
    const lastScored = rows.map((x) => x.matchScore !== null).lastIndexOf(true);
    if (firstNull >= 0 && lastScored >= 0) {
      assert.ok(firstNull > lastScored, "کالای بی‌اندازه باید آخر فهرست باشد");
    }
  });

  test("پیشنهاد سایز پشت همان دروازه پرونده مشتری است", async () => {
    const s = await loginAs(cashier);
    const r = await app.inject({
      method: "GET",
      url: "/customers/00000000-0000-7000-8000-000000000001/fitting",
      ...s,
    });
    assert.equal(r.statusCode, 403, r.body);
  });

  test("F3: مانده مشتری بدهی و اعتبار را خالص می‌کند", async () => {
    const s = await loginAs(admin);
    const customer = (await sql<{ id: string }>`INSERT INTO sales.customer(full_name)
      VALUES('Balance regression') RETURNING id`.execute(handle.db)).rows[0]!.id;
    await sql`INSERT INTO sales.customer_branch(customer_id,branch_id) VALUES(${customer}::uuid,${BRANCH}::uuid)`.execute(handle.db);
    await sql`SELECT ledger.post_entry('sale_shift',${BRANCH}::uuid,platform.business_date(),'Receivable regression',
      jsonb_build_array(jsonb_build_object('leg','receivable','amount',180000,'party_type','customer','party_id',${customer}::text),
        jsonb_build_object('leg','sales','amount',180000)),'test',${customer}::uuid,${adminId}::uuid)`.execute(handle.db);
    await sql`SELECT ledger.post_entry('loyalty_grant',${BRANCH}::uuid,platform.business_date(),'Credit regression',
      jsonb_build_array(jsonb_build_object('leg','expense','amount',180000),
        jsonb_build_object('leg','liability','amount',180000,'party_type','customer','party_id',${customer}::text)),
      'test',${customer}::uuid,${adminId}::uuid)`.execute(handle.db);
    const response = await app.inject({ method: "GET", url: "/customers?q=Balance%20regression", ...s });
    assert.equal(response.statusCode, 200, response.body);
    const row = response.json().customers.find((x: { id: string }) => x.id === customer);
    assert.ok(row);
    assert.equal(row.balance, "0", "۱۸۰۰۰۰ بدهی و ۱۸۰۰۰۰ اعتبار باید صفر باشد، نه ۳۶۰۰۰۰");
  });
  test("طرح ۱۰ — طلب و اعتبار هر مشتری جدا، با تعریف کارت داشبورد؛ جمع فهرست از SQL؛ سند شعبهٔ دیگر بیرون", async () => {
    const s = await loginAs(admin);
    const tag = `Ledger split ${suffix}`;
    const mk = async (name: string) => {
      const id = (await sql<{ id: string }>`INSERT INTO sales.customer(full_name) VALUES(${name}) RETURNING id`.execute(handle.db)).rows[0]!.id;
      await sql`INSERT INTO sales.customer_branch(customer_id,branch_id) VALUES(${id}::uuid,${BRANCH}::uuid)`.execute(handle.db);
      return id;
    };
    const owes = await mk(`${tag} A`);
    const credit = await mk(`${tag} B`);
    const receivable = (party: string, amount: number, branch: string) => sql`SELECT ledger.post_entry('sale_shift',${branch}::uuid,platform.business_date(),'Ledger split',
      jsonb_build_array(jsonb_build_object('leg','receivable','amount',${amount}::numeric,'party_type','customer','party_id',${party}::text),
        jsonb_build_object('leg','sales','amount',${amount}::numeric)),'test',${party}::uuid,${adminId}::uuid)`.execute(handle.db);
    await receivable(owes, 500000, BRANCH);
    await sql`SELECT ledger.post_entry('loyalty_grant',${BRANCH}::uuid,platform.business_date(),'Ledger split credit',
      jsonb_build_array(jsonb_build_object('leg','expense','amount',120000),
        jsonb_build_object('leg','liability','amount',120000,'party_type','customer','party_id',${credit}::text)),
      'test',${credit}::uuid,${adminId}::uuid)`.execute(handle.db);
    // سند همین مشتری در شعبهٔ دیگر — بیرون از دامنهٔ مدیر شعبه‌ای (مدیر این آزمون فقط شعبهٔ اصلی را دارد).
    // شعبهٔ تازه شمارندهٔ سند ندارد؛ همان الگوی dashboard-operations. دادهٔ مرجع با نقش مالک.
    const owner = createDb(disposable!.ownerUrl, 1);
    try {
      const other = (await sql<{ id: string }>`INSERT INTO platform.branch (code, name) VALUES (${`LS-${suffix}`.slice(0, 20)}, 'شعبهٔ بیرون از دامنه') RETURNING id`.execute(owner.db)).rows[0]!.id;
      await sql`INSERT INTO platform.document_counter (branch_id, doc_type, fiscal_year, prefix)
        SELECT ${other}::uuid, doc_type, fiscal_year, prefix FROM platform.document_counter WHERE branch_id = ${BRANCH}::uuid`.execute(owner.db);
      await receivable(owes, 70000, other);
    } finally {
      await owner.close();
    }

    // سند پیش‌نویس و موقت ثبت نشده‌اند: نه در طلب، نه در «مانده» پرونده (اصلاح یافتهٔ WP4 دستهٔ ۶).
    for (const status of ["draft", "temporary"]) {
      await sql`SELECT ledger.post_entry('sale_shift',${BRANCH}::uuid,platform.business_date(),'Ledger split draft',
        jsonb_build_array(jsonb_build_object('leg','receivable','amount',40000::numeric,'party_type','customer','party_id',${owes}::text),
          jsonb_build_object('leg','sales','amount',40000::numeric)),'test',${owes}::uuid,${adminId}::uuid,${status})`.execute(handle.db);
    }

    const r = await app.inject({ method: "GET", url: `/customers?q=${encodeURIComponent(tag)}`, ...s });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json() as { customers: { id: string; balance: string; ledgerOwed: string; ledgerCredit: string }[]; totals: { owed: string; credit: string; unposted: string } };
    const a = body.customers.find((x) => x.id === owes)!;
    const b = body.customers.find((x) => x.id === credit)!;
    assert.deepEqual([a.ledgerOwed, a.ledgerCredit], ["500000", "0"], "طلب، بی سند شعبهٔ دیگر");
    assert.deepEqual([b.ledgerOwed, b.ledgerCredit], ["0", "120000"], "اعتبار جدا، نه طلب منفی");
    assert.deepEqual(body.totals, { owed: "500000", credit: "120000", unposted: "0" }, "جمع همین فهرست، با هم جمع نمی‌شوند");
    // همان تعریف کارت «طلب/اعتبار مشتریان» داشبورد: خالص سند confirmed/final همین شعبه.
    const dash = await sql<{ party_id: string; net: string }>`
      SELECT l.party_id::text, sum(l.debit - l.credit)::text AS net
        FROM ledger.journal_line l JOIN ledger.journal_entry e ON e.id = l.entry_id
       WHERE l.party_type = 'customer' AND e.branch_id = ${BRANCH}::uuid AND e.status IN ('confirmed', 'final')
         AND l.party_id = ANY(${[owes, credit]}::uuid[])
       GROUP BY l.party_id`.execute(handle.db);
    const net = Object.fromEntries(dash.rows.map((x) => [x.party_id, BigInt(x.net)]));
    assert.equal(BigInt(a.ledgerOwed) - BigInt(a.ledgerCredit), net[owes]);
    assert.equal(BigInt(b.ledgerOwed) - BigInt(b.ledgerCredit), net[credit]);
    // «مانده» همان خالص است — یک تعریف، در فهرست و در پرونده.
    assert.deepEqual([a.balance, b.balance], ["500000", "-120000"], "پیش‌نویس و موقت در مانده نیستند");
    const file = await app.inject({ method: "GET", url: `/customers/${owes}`, ...s });
    assert.equal(file.statusCode, 200, file.body);
    assert.equal(file.json().customer.balance, "500000");
    const drafts = await sql<{ n: string }>`SELECT count(*)::text n FROM ledger.journal_entry WHERE ref_id = ${owes}::uuid AND status IN ('draft','temporary')`.execute(handle.db);
    assert.equal(drafts.rows[0]!.n, "2", "سندهای پیش‌نویس واقعاً ساخته شدند (کنترل مثبت)");
    // فهرست خالی: جمع صفر، نه خطا.
    const none = await app.inject({ method: "GET", url: `/customers?q=${encodeURIComponent(`هیچ ${suffix}`)}`, ...s });
    assert.deepEqual(none.json().totals, { owed: "0", credit: "0", unposted: "0" });

    // تصمیم مالک — اثر ثبت‌نشده (۱۱۲): نسیهٔ فاکتور دورهٔ باز در «طلب» ثبت‌شده نیست و ستون جدای خودش را دارد.
    await sql.raw(`DO $fx$
    DECLARE u uuid := '${adminId}'; br uuid := '${BRANCH}'; wh uuid := '00000000-0000-7000-8000-000000000101';
            cu uuid := '${owes}'; pr uuid; va uuid; sh uuid; inv uuid;
    BEGIN
      PERFORM platform.set_actor(u);
      UPDATE sales.customer SET credit_limit = 1000000 WHERE id = cu;
      INSERT INTO catalog.product (code, name_internal) VALUES ('${`UNP-${suffix}`.slice(0, 24)}', 'کالای نسیهٔ آزمون') RETURNING id INTO pr;
      INSERT INTO catalog.variation (product_id, color, size, sku) VALUES (pr, 'مشکی', 'M', '${`UNP-${suffix}`.slice(0, 30)}') RETURNING id INTO va;
      PERFORM inventory.apply_movement(va, wh, 5, 'opening', NULL, NULL, u, 100000);
      INSERT INTO sales.cash_shift (branch_id, user_id, opening_cash) VALUES (br, u, 0) RETURNING id INTO sh;
      INSERT INTO sales.invoice (branch_id, warehouse_id, shift_id, customer_id, created_by) VALUES (br, wh, sh, cu, u) RETURNING id INTO inv;
      INSERT INTO sales.invoice_line (invoice_id, line_no, variation_id, qty, unit_price, net_amount) VALUES (inv, 1, va, 1, 300000, 300000);
      PERFORM sales.refresh_invoice_totals(inv);
      PERFORM sales.finalize_invoice(inv, u);
    END $fx$`).execute(handle.db);
    const withUnposted = (await app.inject({ method: "GET", url: `/customers?q=${encodeURIComponent(tag)}`, ...s })).json() as {
      customers: { id: string; ledgerOwed: string; ledgerUnposted: string }[]; totals: { owed: string; credit: string; unposted: string } };
    const a2 = withUnposted.customers.find((x) => x.id === owes)!;
    assert.deepEqual([a2.ledgerOwed, a2.ledgerUnposted], ["500000", "300000"], "طلب ثبت‌شده دست‌نخورده؛ نسیهٔ باز جدا");
    assert.equal(withUnposted.customers.find((x) => x.id === credit)!.ledgerUnposted, "0");
    assert.deepEqual(withUnposted.totals, { owed: "500000", credit: "120000", unposted: "300000" });
    const preview = await sql<{ amount: string }>`SELECT coalesce(sum(amount), 0)::text AS amount FROM sales.unposted_receivable() WHERE branch_id = ${BRANCH}::uuid`.execute(handle.db);
    const ops = await app.inject({ method: "GET", url: `/dashboard/operations?branchId=${BRANCH}`, ...s });
    assert.equal(ops.statusCode, 200, ops.body);
    assert.equal(ops.json().receivables.unposted.amount, preview.rows[0]!.amount, "کارت شعبه همان تابع است");
  });
});
