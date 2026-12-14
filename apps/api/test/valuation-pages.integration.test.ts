import { loginWithMfa } from "./helpers/login-with-mfa.ts";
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

const DATABASE_URL = process.env.DATABASE_URL;
const skip = DATABASE_URL ? false : "DATABASE_URL تنظیم نشده — تست یکپارچه رد شد";
const BRANCH = "00000000-0000-7000-8000-000000000001";

describe("Inventory valuation pages", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let owner: DbHandle;
  let app: FastifyInstance;
  let wh = "";

  const suffix = `vp${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const PASSWORD = "رمز-گزارش-ارزش-موجودی-بلند";
  const admin = `vpadm_${suffix}`;

  let auth: { cookies: Record<string, string>; headers: Record<string, string> };

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);
    owner = createDb(disposable.ownerUrl, 2);
    const u = await handle.db.insertInto("identity.app_user").values({ username: admin, full_name: "مدیر", password_hash: await hashSecret(PASSWORD),
      is_active: true, mobile: null, pin_hash: null, totp_secret: null }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({ user_id: u.id, role_code: "admin", branch_id: BRANCH }).execute();

    // انبار فروش تازه و جدا تا شمارها فقط همین سناریو باشند.
    wh = (await sql<{ id: string }>`INSERT INTO inventory.warehouse (branch_id, code, name, kind)
      VALUES (${BRANCH}::uuid, ${"VP-" + suffix}, 'انبار ارزش', 'stock') RETURNING id::text`.execute(owner.db)).rows[0]!.id;
    app = await buildApp({ db: handle.db, auth: new AuthService(handle.db),
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal" }) });
    await app.ready();
    await seed(1, 8);
    const r = await loginWithMfa(app, { method: "POST", url: "/auth/login",
      payload: { username: admin, password: PASSWORD, deviceFingerprint: `fp-${suffix}` } });
    assert.equal(r.statusCode, 200, r.body);
    const c = (k: string) => r.cookies.find((x) => x.name === k)?.value ?? "";
    auth = { cookies: { labelmod_session: c("labelmod_session"), labelmod_csrf: c("labelmod_csrf") }, headers: { "x-csrf-token": c("labelmod_csrf") } };
  });

  after(async () => {
    await app?.close();
    await handle?.close();
    await owner?.close();
    disposable?.drop();
  });

  async function seed(start: number, end: number) {
    await sql`WITH product AS (
      INSERT INTO catalog.product (code, name_internal) VALUES ('VP-' || ${start}::text, 'پلیور زمستانی ۲') RETURNING id
    ), variants AS (
      INSERT INTO catalog.variation(product_id, color, size, sku, barcode, status)
      SELECT id, 'color-' || i, 'XL', 'S-' || i, '971000' || i,
        CASE WHEN i = 3 THEN 'paused' ELSE 'active' END
      FROM product, generate_series(${start}::int, ${end}::int) i RETURNING id, sku
    )
    INSERT INTO inventory.stock_balance(warehouse_id, variation_id, on_hand, reserved, total_value)
    SELECT ${wh}::uuid, id, CASE sku WHEN 'S-1' THEN 0 WHEN 'S-2' THEN -1 WHEN 'S-4' THEN 10.25 ELSE 2 END,
        CASE WHEN sku='S-4' THEN 1.125 ELSE 0 END,
        CASE sku WHEN 'S-1' THEN 0 WHEN 'S-2' THEN -20 WHEN 'S-4' THEN 102 ELSE 20 END
    FROM variants`.execute(owner.db);
  }

  const get = (params: string) => app.inject({ method: "GET", ...auth,
    url: "/reports/inventory-valuation?warehouseId=" + wh + "&" + params });
  const read = async (params: string) => {
    const response = await get(params);
    assert.equal(response.statusCode, 200, response.body.slice(0, 250));
    return response.json();
  };

  test("stable numeric pages, all-match exact totals, filters, full CSV and empty pages", async () => {
    const query = "pageSize=2&sort=qtyDesc";
    const first = await read(query);
    assert.equal(first.total, 7);
    assert.deepEqual(first.totals, {onHand:"19.250", reserved:"1.125", available:"17.125", value:"182"});
    const ids: string[] = [];
    for (let page = 1; page <= 4; page++) {
      const result = await read(query + "&page=" + page);
      assert.deepEqual(result.totals, first.totals);
      ids.push(...result.rows.map((r: {sku:string}) => r.sku));
    }
    assert.equal(ids.length, 7);
    assert.equal(new Set(ids).size, 7);
    assert.equal(ids[0], "S-4");
    assert.equal(ids.at(-1), "S-2");
    const past = await read(query + "&page=5");
    assert.deepEqual(past.rows, []);
    assert.deepEqual(past.totals, first.totals);
    for (const [state, sku] of [["zero","S-1"],["negative","S-2"],["paused","S-3"],["reserved","S-4"]]) {
      const result = await read(query + "&state=" + state);
      assert.equal(result.total, 1);
      assert.equal(result.rows[0].sku, sku);
    }
    for (const search of ["971000۴", "s-4"]) assert.equal((await read(query + "&search=" + search)).total, 1);
    for (const search of ["پلیور زمستانی 2", "vp-1"]) assert.equal((await read(query + "&search=" + encodeURIComponent(search))).total, 7);
    assert.equal((await read(query + "&search=%25")).total, 0);
    assert.equal((await read("page=1&sort=valueDesc")).rows[0].sku, "S-4");
    assert.equal((await read("page=1&sort=availableDesc")).rows[0].sku, "S-4");
    assert.equal((await read("page=1&sort=availableAsc")).rows[0].available, "0.000");
    assert.equal((await read("page=1&sort=qtyAsc")).rows[0].sku, "S-2");
    const csv = await get("format=csv&page=3&pageSize=2&search=vp-1&sort=valueAsc");
    assert.equal(csv.statusCode, 200);
    const lines = csv.body.trim().split("\r\n").slice(1);
    assert.equal(lines.length, 7);
    assert.ok(lines[0]?.includes("S-2") && lines.at(-1)?.includes("S-4"));
    assert.equal((await get(query + "&format=csv&state=paused")).body.trim().split("\r\n").length, 2);
    for (const p of ["page=0","pageSize=201","sort=bad","state=bad"]) assert.equal((await get(p)).statusCode, 400);
  });

  if (process.env.VALUATION_BENCH === "1") test("large synthetic balances", async () => {
    let next = 9;
    for (const size of [5000, 10000, 50000]) {
      await seed(next, size + 1);
      next = size + 2;
      for (const params of ["sort=name", "sort=valueDesc&page=" + size/50, "search=9710004"]) {
        const times = [];
        for (let trial = 0; trial < 3; trial++) {
          const start = performance.now();
          const result = await read("pageSize=50&" + params);
          times.push(Math.round(performance.now()-start));
          if (!params.startsWith("search")) {
            assert.equal(result.total, size);
            assert.equal(result.totals.value, String(182 + 20 * (size - 7)));
          }
          assert.equal(result.rows.length, 50);
        }
        console.log("valuation", size, params, times);
      }
      const start = performance.now();
      const csv = await get("format=csv&pageSize=50&page=2");
      assert.equal(csv.body.trim().split("\r\n").length, size + 1);
      console.log("valuation", size, "csv", Math.round(performance.now()-start));
    }
  });
});
