/**
 * پرونده مشتری.
 *
 * تا امروز مشتری فقط از یک مسیر ساخته می‌شد: سفارش سایت، با موبایل
 * (`web-order.ts`). یعنی مشتری حضوری اصلاً وارد سیستم نمی‌شد و
 * «دریافتنی از فلانی» هیچ نامی نداشت.
 *
 * ── موبایل کلید تطبیق است، نه کلید اصلی ──────────────────────────
 *
 * `mobile_normalized` را **دیتابیس** می‌سازد (`sales.normalize_mobile`)
 * تا «۰۹۱۲…»، «+۹۸۹۱۲…» و «۹۱۲…» یک نفر شوند. نرمال‌سازی در
 * TypeScript یعنی روزی دو تعریف داشته باشیم و همان روز مشتری دو حساب
 * پیدا کند — و مانده‌اش بین دو حساب گم شود.
 *
 * ── مشتری حذف نمی‌شود ────────────────────────────────────────────
 *
 * فاکتور پارسال به همین سطر ارجاع می‌دهد. `status` دارد و
 * `merged_into` برای وقتی دو حساب یکی می‌شوند.
 *
 * تنظیم سراسری و انتخاب فردی برای رسید و پیشنهادها جداگانه بررسی می‌شوند.
 */
import { sql } from "kysely";
import type { Db } from "../db/client.ts";
import { parseMoney, serializeMoney } from "../lib/money.ts";
import { setActor } from "../lib/idempotency.ts";

export class CustomerError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(code: string, message: string, statusCode = 409) {
    super(message);
    this.name = "CustomerError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** یک کلید اندازه، با فراداده‌ای که فرم از آن ساخته می‌شود. */
export interface MeasureKey {
  key: string;
  label: string;
  unit: string;
  minValue: string;
  maxValue: string;
  groupKey: string;
  sortOrder: number;
}

/** اندازه ثبت‌شده یک مشتری. */
export interface CustomerMeasure {
  key: string;
  valueCm: string;
}

export type CustomerBranchScope = readonly string[] | "all";

/** یک کالای پیشنهادی، با امتیاز تناسب. */
export interface FittingVariation {
  variationId: string;
  sku: string;
  productName: string;
  color: string;
  size: string;
  season: string | null;
  onHand: string;
  /** ۰ تا ۱. `null` یعنی اندازه مشترکی نبود — با «نمی‌خورد» یکی نیست. */
  matchScore: number | null;
  /** حکم بر چند پایه استوار است. */
  matchedKeys: number;
}

export interface Customer {
  id: string;
  mobile: string;
  fullName: string | null;
  salutation: "mr" | "ms" | null;
  birthDate: string | null;
  email: string | null;
  status: string;
  creditLimit: string;
  dueDays: number;
  receiptPreference?: boolean;
  receiptInherited: boolean;
  marketingInherited: boolean;
  storeReceiptsEnabled: boolean;
  storeOffersEnabled: boolean;
  marketingPreference?: boolean;
  consentSms: boolean;
  consentMarketing: boolean;
  /** نشانی متن آزاد است — نشانی ایرانی قالب ثابت ندارد. */
  address: string | null;
  /** ده رقم، نرمال‌شده در دیتابیس. `null` یعنی نداریم، نه «خالی». */
  postalCode: string | null;
  city: string | null;
  province: string | null;
  tags: string[];
  internalNote: string | null;
  createdAt: string;
  /**
   * جمع فروش از فاکتور، و مانده (خالص) از **دفتر** — فقط سند `confirmed`/`final`، همان `ledgerOwed − ledgerCredit`.
   */
  invoiceCount: number;
  totalPurchased: string;
  balance: string;
  /**
   * طرح ۱۰ — ماندهٔ دفتر مشتری با **همان** تعریف کارت «طلب/اعتبار مشتریان» داشبورد (`/dashboard/operations`):
   * خالص سطرهای `party_type = 'customer'` فقط از سند `confirmed`/`final` و در دامنهٔ شعبه. خالص مثبت «طلب
   * ما» است و منفی «اعتبار مشتری نزد ما»؛ یکی از این دو همیشه صفر است و با هم جمع نمی‌شوند.
   */
  ledgerOwed: string;
  ledgerCredit: string;
  /**
   * تصمیم مالک (۲۰۲۶/۱۱/۰۷) — اثر ثبت‌نشده: پیش‌نمایش سطر طلبی که بستن دوره‌های بازِ همین مشتری به
   * دفتر می‌زند (`sales.unposted_receivable`، مهاجرت ۱۱۲). موقت؛ با طلب و اعتبار ثبت‌شده جمع نمی‌شود.
   */
  ledgerUnposted: string;
}

/** جمع همان ستون‌ها برای همان مشتریانی که فهرست برگردانده — در SQL. */
export interface CustomerLedgerTotals {
  owed: string;
  credit: string;
  unposted: string;
}

interface Row {
  id: string;
  mobile_normalized: string;
  full_name: string | null;
  salutation: "mr" | "ms" | null;
  birth_iso: string | null;
  email: string | null;
  status: string;
  credit_limit: string;
  due_days: number;
  receipt_preference: boolean | null;
  marketing_preference: boolean | null;
  receipt_enabled: boolean;
  store_receipts_enabled: boolean;
  store_offers_enabled: boolean;
  address: string | null;
  postal_code: string | null;
  city: string | null;
  province: string | null;
  offers_enabled: boolean;
  tags: string[] | null;
  internal_note: string | null;
  created_at: Date;
  invoice_count: string;
  total_purchased: string;
  balance: string;
  ledger_owed: string;
  ledger_credit: string;
  ledger_unposted: string;
}

function toJson(r: Row): Customer {
  return {
    id: r.id,
    mobile: r.mobile_normalized,
    fullName: r.full_name,
    birthDate: r.birth_iso, salutation: r.salutation,
    email: r.email,
    status: r.status,
    creditLimit: serializeMoney(parseMoney(r.credit_limit)),
    dueDays: Number(r.due_days),
    receiptPreference: r.receipt_preference ?? true,
    receiptInherited: r.receipt_preference === null,
    marketingInherited: r.marketing_preference === null,
    storeReceiptsEnabled: r.store_receipts_enabled,
    storeOffersEnabled: r.store_offers_enabled,
    marketingPreference: r.marketing_preference ?? true,
    consentSms: r.receipt_enabled,
    consentMarketing: r.offers_enabled,
    address: r.address,
    postalCode: r.postal_code,
    city: r.city,
    province: r.province,
    tags: r.tags ?? [],
    internalNote: r.internal_note,
    createdAt: r.created_at.toISOString(),
    invoiceCount: Number(r.invoice_count),
    totalPurchased: serializeMoney(parseMoney(r.total_purchased)),
    balance: serializeMoney(parseMoney(r.balance)),
    ledgerOwed: serializeMoney(parseMoney(r.ledger_owed)),
    ledgerCredit: serializeMoney(parseMoney(r.ledger_credit)),
    ledgerUnposted: serializeMoney(parseMoney(r.ledger_unposted)),
  };
}

/**
 * جمع خرید و مانده — هر دو از منبع خودشان.
 *
 * خرید از فاکتور می‌آید و مانده از **دفتر** (`party_tafsili`). یک
 * ستون «مانده» روی خودِ مشتری یعنی دو مرجع برای یک عدد، و روزی یکی
 * از دیگری عقب می‌ماند — همان دلیلی که «چقدرش رسیده» هم یک نما است
 * نه یک ستون.
 */
/** خالص دفتر یک مشتری (`c.id`) از سند ثبت‌شده در دامنهٔ شعبه — یک تعریف برای ستون‌ها و جمع. */
const ledgerNet = (branches: CustomerBranchScope) => sql`
  coalesce((SELECT sum(l.debit - l.credit)
              FROM ledger.journal_line l
              JOIN ledger.journal_entry e ON e.id = l.entry_id
             WHERE l.party_type = 'customer' AND l.party_id = c.id
               AND e.status IN ('confirmed', 'final')
               AND (${branches === "all"} OR e.branch_id = ANY(${branches === "all" ? [] : branches}::uuid[]))), 0)`;

/** اثر ثبت‌نشدهٔ یک مشتری (`c.id`) در دامنهٔ شعبه — مهاجرت ۱۱۲، همان فرمول post_batch. */
const ledgerUnposted = (branches: CustomerBranchScope) => sql`
  coalesce((SELECT sum(u.amount) FROM sales.unposted_receivable() u
             WHERE u.customer_id = c.id
               AND (${branches === "all"} OR u.branch_id = ANY(${branches === "all" ? [] : branches}::uuid[]))), 0)`;

const receiptPreference = sql<boolean>`(platform.setting_bool('notify.customer_receipts',true) AND coalesce(c.receipt_preference,true))`;
const marketingPreference = sql<boolean>`(platform.setting_bool('notify.customer_offers',true) AND coalesce(c.marketing_preference,true))`;
const selectCustomer = (branches: CustomerBranchScope) => sql`
  SELECT c.*, platform.setting_bool('notify.customer_receipts',true) AS store_receipts_enabled,
    platform.setting_bool('notify.customer_offers',true) AS store_offers_enabled, ${receiptPreference} AS receipt_enabled, ${marketingPreference} AS offers_enabled, c.birth_date::text AS birth_iso,
         ${ledgerUnposted(branches)}::text AS ledger_unposted,
         greatest(${ledgerNet(branches)}, 0)::text AS ledger_owed,
         greatest(-${ledgerNet(branches)}, 0)::text AS ledger_credit,
         purchases.invoice_count::text AS invoice_count,
         purchases.net::text AS total_purchased,
         -- یک تعریف با ستون‌های طلب/اعتبار و کارت داشبورد: فقط سند confirmed/final. تا این اصلاح، سند
         -- draft/temporary هم در «مانده» می‌نشست و پرونده عددی متفاوت با تراز آزمایشی نشان می‌داد.
         ${ledgerNet(branches)}::text AS balance
    FROM sales.customer c
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE e.id IS NULL) AS invoice_count,
             coalesce(sum(i.net_amount - coalesce(refunds.net, 0)), 0) AS net
        FROM sales.invoice i
        LEFT JOIN sales.exchange e ON e.replacement_invoice_id = i.id
        LEFT JOIN LATERAL (SELECT sum(r.net_amount) AS net FROM sales.sale_return r
                            WHERE r.invoice_id = i.id AND r.status = 'posted') refunds ON true
       WHERE i.customer_id = c.id
         AND (${branches === "all"} OR i.branch_id = ANY(${branches === "all" ? [] : branches}::uuid[]))
         AND i.status IN ('finalized','paid','partially_returned','returned')
    ) purchases
`;

function customerSearchPredicate(term: string, branches: CustomerBranchScope) {
    const branchFilter = branches === "all"
      ? sql``
      : sql`AND (
          EXISTS (SELECT 1 FROM sales.customer_branch cb
                   WHERE cb.customer_id = c.id
                     AND cb.branch_id = ANY(${branches}::uuid[]))
        )`;
    return sql`c.status <> 'merged' ${branchFilter} AND
      (${term}='' OR c.mobile_normalized LIKE ${`%${term}%`} OR c.full_name ILIKE ${`%${term}%`}
       OR sales.normalize_mobile(${term}) = c.mobile_normalized)`;
}

function audiencePredicate(audience = "all") {
  if (audience === "marketing") return marketingPreference;
  if (audience === "receipt") return receiptPreference;
  if (audience === "no_marketing") return sql`NOT ${marketingPreference}`;
  return sql`true`;
}

export class CustomerService {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /**
   * جست‌وجو — **سمت سرور**، نه فیلتر روی فهرست.
   *
   * فهرست سقف دارد و مشتری‌ای که دو سال پیش خرید کرده در آن نمی‌آید؛
   * همان درسی که `GET /receipts/lookup` داد.
   */
  async search(input: {
    title?: string | undefined;
    audience?: string | undefined;
    q?: string | undefined;
    limit: number | null;
    offset?: number;
    branches: CustomerBranchScope;
  }): Promise<Customer[]> {
    const rows = await sql<Row>`
      ${selectCustomer(input.branches)}
      WHERE ${customerSearchPredicate((input.q ?? "").trim(), input.branches)} AND ${audiencePredicate(input.audience)}
      AND (${input.title ?? "all"}='all' OR coalesce(c.salutation,'unknown')=${input.title ?? "all"})
      ORDER BY c.created_at DESC, c.id
      ${input.limit === null ? sql`` : sql`LIMIT ${input.limit} OFFSET ${input.offset ?? 0}`}
    `.execute(this.#db);
    return rows.rows.map(toJson);
  }

  async registerMatches(name: string, branches: CustomerBranchScope) {
    const rows = await sql<{ name: string; mobile: string }>`
      SELECT c.full_name AS name, c.mobile_normalized AS mobile FROM sales.customer c
      WHERE c.status <> 'merged' AND c.mobile_normalized IS NOT NULL
        AND strpos(translate(lower(c.full_name),'يك','یک'), translate(lower(${name}::text),'يك','یک')) > 0
        AND (${branches === "all"} OR EXISTS (SELECT FROM sales.customer_branch cb
          WHERE cb.customer_id=c.id AND cb.branch_id=ANY(${branches === "all" ? [] : branches}::uuid[])))
      ORDER BY c.full_name,c.id LIMIT 12`.execute(this.#db);
    return rows.rows;
  }

  async titleCounts(term: string, branches: CustomerBranchScope, audience?: string) {
    const result = await sql<{mr: number; ms: number; unknown: number}>`
      SELECT count(*) FILTER (WHERE c.salutation='mr')::int AS mr,
        count(*) FILTER (WHERE c.salutation='ms')::int AS ms,
        count(*) FILTER (WHERE c.salutation IS NULL)::int AS unknown FROM sales.customer c
        WHERE ${customerSearchPredicate(term.trim(), branches)} AND ${audiencePredicate(audience)}`.execute(this.#db);
    return result.rows[0]!;
  }

  /** جمع «طلب» و «اعتبار» همین مشتریان، با همان `ledgerNet` ستون‌ها و در SQL. */
  async ledgerTotals(ids: readonly string[], branches: CustomerBranchScope): Promise<CustomerLedgerTotals> {
    if (ids.length === 0) return { owed: "0", credit: "0", unposted: "0" };
    const r = await sql<{ owed: string; credit: string; unposted: string }>`
      SELECT coalesce(sum(greatest(x.net, 0)), 0)::text AS owed, coalesce(sum(greatest(-x.net, 0)), 0)::text AS credit,
             coalesce(sum(x.unposted), 0)::text AS unposted
        FROM (SELECT ${ledgerNet(branches)} AS net, ${ledgerUnposted(branches)} AS unposted
                FROM sales.customer c WHERE c.id = ANY(${[...ids]}::uuid[])) x
    `.execute(this.#db);
    return { owed: r.rows[0]!.owed, credit: r.rows[0]!.credit, unposted: r.rows[0]!.unposted };
  }

  /**
   * پرونده برای شعبه‌ای قابل دسترس است که مشتری در آن ساخته شده یا
   * رابطه صریح شعبه دارد. ساخت فاکتور مجوز پرونده ایجاد نمی‌کند. مشتری بی‌شعبه فقط برای نقش‌های
   * سراسری قابل دسترس می‌ماند.
   */
  async isAccessible(id: string, branches: CustomerBranchScope): Promise<boolean> {
    if (branches === "all") return true;
    const r = await sql<{ allowed: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM sales.customer_branch cb
         WHERE cb.customer_id = ${id}::uuid
           AND cb.branch_id = ANY(${branches}::uuid[])
      ) AS allowed
    `.execute(this.#db);
    return r.rows[0]?.allowed ?? false;
  }

  /**
   * کلیدهای اندازه — با برچسب، واحد و بازه.
   *
   * فرم شناسنامه از همین ساخته می‌شود. اگر لازم شد فهرست کلیدها در
   * React نوشته شود، یعنی یک ستون در `sales.measure_key` کم است.
   */
  async measureKeys(): Promise<MeasureKey[]> {
    const r = await sql<{
      key: string; label: string; unit: string;
      min_value: string; max_value: string;
      group_key: string; sort_order: number;
    }>`SELECT key, label, unit, min_value::text, max_value::text,
              group_key, sort_order
         FROM sales.measure_key WHERE is_active
        ORDER BY sort_order, key`.execute(this.#db);
    return r.rows.map((x) => ({
      key: x.key,
      label: x.label,
      unit: x.unit,
      minValue: x.min_value,
      maxValue: x.max_value,
      groupKey: x.group_key,
      sortOrder: Number(x.sort_order),
    }));
  }

  async measuresOf(customerId: string): Promise<CustomerMeasure[]> {
    const r = await sql<{ key: string; value_cm: string }>`
      SELECT m.key, m.value_cm::text
        FROM sales.customer_measure m
        JOIN sales.measure_key k ON k.key = m.key
       WHERE m.customer_id = ${customerId}::uuid
       ORDER BY k.sort_order, m.key
    `.execute(this.#db);
    return r.rows.map((x) => ({ key: x.key, valueCm: x.value_cm }));
  }

  /**
   * جایگزینی کامل اندازه‌ها.
   *
   * اعتبارسنجی بازه در **دیتابیس** است، نه در Zod: بازه از
   * `sales.measure_key` می‌آید و مالک می‌تواند عوضش کند. دو نسخه از
   * یک قاعده یعنی آن که در psql دور زده می‌شود همان است که اهمیت
   * دارد.
   */
  async setMeasures(input: {
    id: string;
    values: Record<string, number>;
    actorId: string;
  }): Promise<CustomerMeasure[]> {
    await this.#db.transaction().execute(async (trx) => {
      await setActor(trx, input.actorId);
      await sql`
        SELECT sales.set_customer_measures(
          ${input.id}::uuid, ${JSON.stringify(input.values)}::jsonb, ${input.actorId}::uuid)
      `.execute(trx);
    });
    return await this.measuresOf(input.id);
  }

  async fitting(
    customerId: string,
    q: { warehouseId?: string | undefined; minScore?: number | undefined; limit: number },
    allowedBranches: readonly string[] | "all",
  ): Promise<FittingVariation[]> {
    const r = await sql<{
      variation_id: string; sku: string; product_name: string;
      color: string; size: string; season: string | null;
      on_hand: string; match_score: string | null; matched_keys: number | null;
    }>`SELECT variation_id, sku, product_name, color, size, season,
              on_hand::text, match_score::text, matched_keys
         FROM catalog.fitting_variations(
           ${customerId}::uuid, ${q.warehouseId ?? null}::uuid,
           ${q.minScore ?? null}::numeric, ${q.limit}::int,
           ${allowedBranches === "all" ? null : allowedBranches}::uuid[])`
      .execute(this.#db);
    return r.rows.map((x) => ({
      variationId: x.variation_id,
      sku: x.sku,
      productName: x.product_name,
      color: x.color,
      size: x.size,
      season: x.season,
      // تعداد رشته می‌ماند: `platform.qty` اعشار دارد.
      onHand: x.on_hand,
      // امتیاز یک نسبت است نه پول — ولی `null` باید `null` بماند.
      matchScore: x.match_score === null ? null : Number(x.match_score),
      matchedKeys: Number(x.matched_keys ?? 0),
    }));
  }

  async byId(id: string, branches: CustomerBranchScope = "all"): Promise<Customer | null> {
    const r = await sql<Row>`${selectCustomer(branches)} WHERE c.id = ${id}::uuid`.execute(this.#db);
    const row = r.rows[0];
    return row === undefined ? null : toJson(row);
  }

  /**
   * ساخت یا یافتن با موبایل.
   *
   * همان رفتار `web-order.ts`: شماره تکراری یک مشتری تازه نمی‌سازد.
   * اگر جدا بود، مشتری‌ای که یک بار آنلاین و یک بار حضوری خرید کند
   * دو حساب داشت و مانده‌اش بین آن دو گم می‌شد.
   */
  async upsert(input: {
    mobile: string;
    fullName?: string | undefined;
    email?: string | undefined;
    consentSms?: boolean | undefined;
    consentMarketing?: boolean | undefined;
    actorId: string;
    branches: CustomerBranchScope;
  }): Promise<{ id: string; created: boolean }> {
    return await this.#db.transaction().execute(async (trx) => {
      await setActor(trx, input.actorId);

      // نرمال‌سازی در **دیتابیس**، نه اینجا.
      const norm = await sql<{ m: string | null }>`
        SELECT sales.normalize_mobile(${input.mobile}) AS m
      `.execute(trx);
      const mobile = norm.rows[0]?.m;
      if (!mobile) {
        throw new CustomerError("bad_mobile", "شماره موبایل معتبر نیست", 422);
      }

      const existing = await trx
        .selectFrom("sales.customer")
        .select(["id", "full_name"])
        .where("mobile_normalized", "=", mobile)
        .executeTakeFirst();

      if (existing) {
        if (input.branches !== "all") {
          const access = await sql<{ allowed: boolean }>`
            SELECT EXISTS (
              SELECT 1 FROM sales.customer_branch cb
               WHERE cb.customer_id = ${existing.id}::uuid
                 AND cb.branch_id = ANY(${input.branches}::uuid[])
            ) AS allowed
          `.execute(trx);
          if (!(access.rows[0]?.allowed ?? false)) {
            throw new CustomerError(
              "customer_branch_forbidden",
              "به پرونده این مشتری دسترسی ندارید",
              403,
            );
          }
        }
        // نام تازه فقط وقتی می‌نشیند که قبلاً نامی نبوده. بازنویسی
        // نام یک مشتری قدیمی با نامی که صندوق‌دار عجله‌ای تایپ کرده،
        // پرونده را خراب می‌کند — ویرایش مسیر خودش را دارد.
        if (existing.full_name === null && input.fullName !== undefined) {
          await trx
            .updateTable("sales.customer")
            .set({ full_name: input.fullName })
            .where("id", "=", existing.id)
            .execute();
        }
        return { id: existing.id, created: false };
      }

      const c = await trx
        .insertInto("sales.customer")
        .values({
          mobile_normalized: mobile,
          full_name: input.fullName ?? null,
          email: input.email ?? null,
          receipt_preference: input.consentSms ?? null,
          marketing_preference: input.consentMarketing ?? null,
          consent_sms: input.consentSms ?? false,
          consent_marketing: input.consentMarketing ?? false,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      if (input.branches !== "all" && input.branches.length > 0) {
        await sql`
          INSERT INTO sales.customer_branch (customer_id, branch_id)
          SELECT ${c.id}::uuid, unnest(${input.branches}::uuid[])
          ON CONFLICT DO NOTHING
        `.execute(trx);
      }

      await sql`
        SELECT platform.audit('customer.create', 'customer', ${c.id}::text,
          ${JSON.stringify({ mobile, consentSms:input.consentSms ?? null, consentMarketing:input.consentMarketing ?? null })}::jsonb, ${input.actorId}::uuid)
      `.execute(trx);

      return { id: c.id, created: true };
    });
  }

  async update(input: {
    id: string;
    fullName?: string | null | undefined;
    salutation?: "mr" | "ms" | null | undefined;
    birthDate?: string | null | undefined;
    email?: string | null | undefined;
    status?: string | undefined;
    creditLimit?: bigint | undefined;
    dueDays?: number | undefined;
    consentSms?: boolean | undefined;
    consentMarketing?: boolean | undefined;
    internalNote?: string | null | undefined;
    address?: string | null | undefined;
    /** خام از کاربر — نرمال‌سازی در دیتابیس انجام می‌شود، نه اینجا. */
    postalCode?: string | null | undefined;
    city?: string | null | undefined;
    province?: string | null | undefined;
    actorId: string;
  }): Promise<void> {
    await this.#db.transaction().execute(async (trx) => {
      await setActor(trx, input.actorId);
      const before = await trx.selectFrom("sales.customer")
        .select(["credit_limit", "receipt_preference", "marketing_preference", "status"])
        .where("id", "=", input.id).forUpdate().executeTakeFirst();
      if (!before) throw new CustomerError("customer_not_found", "مشتری یافت نشد", 404);
      // ⚠️ کد پستی **پیش از درج** نرمال می‌شود و اگر ده رقم نبود رد
      // می‌شود — نه اینکه نصفه بنشیند. کد پستی نصفه یعنی برچسب پستی
      // غلط چاپ شود و بسته برنگردد؛ بدتر از خالی بودنش.
      let postal: string | null | undefined = input.postalCode;
      if (typeof input.postalCode === "string" && input.postalCode.trim() !== "") {
        const n = await sql<{ p: string | null }>`
          SELECT sales.normalize_postal_code(${input.postalCode}) AS p
        `.execute(trx);
        postal = n.rows[0]?.p ?? null;
        if (postal === null) {
          throw new CustomerError("bad_postal_code", "کد پستی باید ده رقم باشد", 422);
        }
      } else if (input.postalCode !== undefined) {
        postal = null;
      }

      await trx
        .updateTable("sales.customer")
        .set({
          ...(input.salutation === undefined ? {} : {salutation:input.salutation}),
          ...(input.birthDate === undefined ? {} : {birth_date:sql<string | null>`${input.birthDate}::date`}),
          ...(input.fullName === undefined ? {} : { full_name: input.fullName }),
          ...(input.email === undefined ? {} : { email: input.email }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.creditLimit === undefined
            ? {}
            : { credit_limit: serializeMoney(input.creditLimit) }),
          ...(input.dueDays === undefined ? {} : { due_days: input.dueDays }),
          ...(input.consentSms === undefined ? {} : { consent_sms: input.consentSms, receipt_preference:input.consentSms }),
          ...(input.consentMarketing === undefined
            ? {}
            : { consent_marketing: input.consentMarketing, marketing_preference:input.consentMarketing }),
          ...(input.internalNote === undefined ? {} : { internal_note: input.internalNote }),
          ...(input.address === undefined ? {} : { address: input.address }),
          ...(postal === undefined ? {} : { postal_code: postal }),
          ...(input.city === undefined ? {} : { city: input.city }),
          ...(input.province === undefined ? {} : { province: input.province }),
        })
        .where("id", "=", input.id)
        .execute();

      // سقف اعتبار و رضایت، هر دو تصمیم‌اند و ردّ حسابرسی می‌خواهند:
      // اولی پول است، دومی یک الزام قانونی.
      await sql`
        SELECT platform.audit('customer.update', 'customer', ${input.id}::text,
          ${JSON.stringify({
            creditLimit:
              input.creditLimit === undefined ? null : serializeMoney(input.creditLimit),
            consentSms: input.consentSms ?? before.receipt_preference,
            consentMarketing: input.consentMarketing ?? before.marketing_preference,
            status: input.status ?? null,
          })}::jsonb,
          ${input.actorId}::uuid, NULL,
          ${JSON.stringify({
            creditLimit: before.credit_limit,
            consentSms: before.receipt_preference,
            consentMarketing: before.marketing_preference,
            status: before.status,
          })}::jsonb)
      `.execute(trx);
    });
  }

  /** فاکتورهای یک مشتری — تازه‌ترین اول. */
  async invoices(id: string, limit: number, branches: CustomerBranchScope = "all"): Promise<
    Array<{
      id: string;
      number: string | null;
      channel: string;
      status: string;
      netAmount: string;
      paidAmount: string;
      occurredAt: string;
    }>
  > {
    const r = await sql<{
      id: string;
      number: string | null;
      channel: string;
      status: string;
      net_amount: string;
      paid_amount: string;
      occurred_at: Date;
    }>`
      SELECT i.id, sales.invoice_display_number(i.id) AS number, channel, status,
             (CASE WHEN f.payable IS NULL THEN i.net_amount ELSE
               (SELECT sum(mi.net_amount-coalesce((SELECT sum(r.net_amount) FROM sales.sale_return r WHERE r.invoice_id=mi.id AND r.status='posted'),0))
                FROM sales.receipt_members(i.id) m JOIN sales.invoice mi ON mi.id=m.id) END)::text AS net_amount,
             coalesce(f.received,i.paid_amount+sales.receipt_allocated(i.id))::text AS paid_amount, occurred_at
        FROM sales.invoice i LEFT JOIN LATERAL sales.exchanged_receipt_totals(i.id) f ON true
       WHERE sales.exchange_receipt_root(i.id)=i.id AND customer_id = ${id}::uuid AND status <> 'draft'
         ${branches === "all" ? sql`` : sql`AND branch_id = ANY(${branches}::uuid[])`}
       ORDER BY occurred_at DESC
       LIMIT ${limit}
    `.execute(this.#db);

    return r.rows.map((x) => ({
      id: x.id,
      number: x.number,
      channel: x.channel,
      status: x.status,
      netAmount: serializeMoney(parseMoney(x.net_amount)),
      paidAmount: serializeMoney(parseMoney(x.paid_amount)),
      occurredAt: x.occurred_at.toISOString(),
    }));
  }
}
