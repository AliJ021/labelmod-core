/**
 * دامنه کاربر — شعبه، انبار و روش‌های پرداخت.
 *
 * چرا یک مسیر جدا و نه غنی‌کردن `/auth/me`: آن Endpoint امروز هیچ
 * Queryای نمی‌زند و فقط نشست را برمی‌گرداند. افزودن شعبه و انبار به
 * آن، دو Join به پرمصرف‌ترین مسیر اضافه می‌کرد برای داده‌ای که فقط
 * صندوق لازم دارد — و معنایش هم فرق دارد: `/auth/me` می‌گوید «نشست
 * چیست»، این می‌گوید «چه چیزی در دسترس است».
 *
 * چرا اصلاً لازم است: بدون این، کلاینت برای ساختن فاکتور باید
 * `branchId` و `warehouseId` را از جایی می‌گرفت — و تنها «جای» موجود،
 * Hardcode کردن UUID از Seed بود.
 */
import type { FastifyInstance } from "fastify";
import { AuthError } from "../auth/service.ts";
import type { Db } from "../db/client.ts";
import { assertBranch, branchesOf } from "../sales/scope.ts";
import { can, ForbiddenError, requireForSession, requireSellerForSession } from "../auth/permission.ts";
import { serializeMoney } from "../lib/money.ts";
import { sql } from "kysely";
import { z } from "zod";

export interface ScopeRouteDeps {
  db: Db;
}

export function registerScopeRoutes(app: FastifyInstance, deps: ScopeRouteDeps): void {
  const { db } = deps;

  const session = (req: { session: unknown }) => {
    const s = req.session as { userId: string } | null;
    if (!s) throw new AuthError("no_session", "وارد نشده‌اید");
    return s;
  };

  /**
   * شعبه‌های کاربر، با انبارهای هرکدام.
   *
   * دامنه از همان `branchesOf` می‌آید که `assertBranch` هم از آن
   * می‌خواند — یعنی این فهرست دقیقاً همان چیزی است که سرور بعداً
   * می‌پذیرد. اگر دو منبع می‌داشتند، کلاینت شعبه‌ای می‌دید که فروش
   * رویش ۴۰۳ می‌گرفت.
   *
   * دسترسی نداشتن به هیچ شعبه‌ای **۴۰۳ نیست**: کاربر معتبر است و
   * پاسخ درست، فهرست خالی است. ۴۰۳ را برای «به این شعبه دسترسی
   * نداری» نگه می‌داریم که یک ادعای مشخص است.
   *
   * `kind` انبار عمداً برمی‌گردد: صندوق باید انبار فروشگاه را از
   * انبار ضایعات جدا کند و تنها راه سالمش همین ستون است، نه یک UUID
   * ثابت در کد.
   */
  app.get("/branches", async (req) => {
    const s = session(req);
    const scope = await branchesOf(db, s.userId);
    if (scope !== "all" && scope.length === 0) return { branches: [], allBranches: false };

    let q = db
      .selectFrom("platform.branch")
      .select(["id", "code", "name"])
      .where("is_active", "=", true);
    if (scope !== "all") q = q.where("id", "in", scope);
    const branches = await q.orderBy("code").execute();

    if (branches.length === 0) return { branches: [], allBranches: scope === "all" };

    const warehouses = await db
      .selectFrom("inventory.warehouse")
      .select(["id", "branch_id", "code", "name", "kind"])
      .where("is_active", "=", true)
      .where(
        "branch_id",
        "in",
        branches.map((b) => b.id),
      )
      .orderBy("code")
      .execute();

    return {
      allBranches: scope === "all",
      branches: branches.map((b) => ({
        id: b.id,
        code: b.code,
        name: b.name,
        warehouses: warehouses
          .filter((w) => w.branch_id === b.id)
          .map((w) => ({ id: w.id, code: w.code, name: w.name, kind: w.kind })),
      })),
    };
  });

  /**
   * روش‌های پرداخت فعال.
   *
   * صندوق باید بداند «نقدی» چه کدی دارد. تنها جای این کد امروز
   * `db/seed/040_reference.sql` است — یعنی بدون این مسیر، کلاینت باید
   * رشته «cash» را در خودش می‌نوشت.
   *
   * `kind` برمی‌گردد چون یک مقدار **اسکیما** است (در CHECK جدول
   * `payment_method`)، نه یک ردیف Seed. کلاینت با `kind === 'cash'`
   * روش نقدی را پیدا می‌کند؛ اگر بیش از یکی بود، از کاربر می‌پرسد.
   *
   * `fee_percent` و `settlement_days` عمداً بیرون نمی‌روند: قرارداد
   * PSP داده داخلی است و کارمزد واقعی **به‌ازای هر پایانه** در
   * `treasury.account` می‌نشیند، نه اینجا. `requires_ref` برمی‌گردد
   * چون ستون واقعی همین جدول است و فرم پرداخت بدون آن نمی‌داند شماره
   * پیگیری بخواهد یا نه.
   */
  /*
   * ⚠️ اسنپ‌پی **به‌ازای شعبه** دیده می‌شود (Batch 2.1). ثبت پرداخت حساب را
   *    با `snappay_account(شعبهٔ فاکتور)` می‌سنجد؛ این مسیر تا امروز همان را
   *    **سراسری** می‌سنجید، پس در شعبهٔ بی‌حساب دکمه دیده می‌شد و پرداخت ۴۲۲
   *    می‌گرفت. حالا خواندن و نوشتن یک معنا دارند:
   *
   *    - با `branchId`: دامنهٔ شعبه سنجیده می‌شود (۴۰۳ بیرون از دامنه) و اسنپ‌پی
   *      فقط وقتی می‌آید که همان شعبه حساب معتبر دارد.
   *    - بی `branchId`: اسنپ‌پی **نمی‌آید** — بی شعبه، «قابل استفاده» قابل
   *      سنجش نیست. مرجوعی منبع اسنپ‌پی را از پرداخت اصلی فاکتور می‌گیرد.
   */
  app.get("/payment-methods", async (req) => {
    const s = session(req);
    const { branchId } = z.object({ branchId: z.string().uuid("شناسه نامعتبر").optional() }).parse(req.query);
    if (branchId !== undefined) await assertBranch(db, s.userId, branchId);
    const rows = await db
      .selectFrom("treasury.payment_method")
      .select(["code", "name", "kind", "requires_ref"])
      .where("is_active", "=", true)
      .where("code", "!=", "shopino")
      .orderBy("code")
      .execute();

    const snappay = branchId === undefined ? false
      : (await sql<{ enabled: boolean }>`SELECT treasury.snappay_account(${branchId}::uuid) IS NOT NULL AS enabled`.execute(db)).rows[0]?.enabled === true;
    const digipay = branchId === undefined ? false
      : (await sql<{ enabled: boolean }>`SELECT treasury.digipay_account(${branchId}::uuid) IS NOT NULL AS enabled`.execute(db)).rows[0]?.enabled === true;
    return {
      methods: rows.filter(m => (m.code !== "snappay" || snappay) && (m.code !== "digipay" || digipay)).map((m) => ({
        code: m.code,
        name: m.name,
        kind: m.kind,
        requiresRef: m.requires_ref,
      })),
    };
  });

  /**
   * دروازهٔ خلاصه روز — **یک تعریف** برای `/reports/daily` و
   * `/reports/daily/hourly`. هر دو همان سه عدد را نشان می‌دهند (یکی جمع روز،
   * دیگری همان جمع به تفکیک ساعت)، پس کسی که کارت را می‌بیند باید روندش را
   * هم ببیند و کسی که نه، هیچ‌کدام را. دو نسخه از این دروازه یعنی روزی یکی
   * عقب بماند: مثلاً روند ساعتی `report.view` بخواهد و صندوق‌دار کارتی را
   * ببیند که جزئیاتش ۴۰۳ است.
   *
   * سود فقط با `cost.view`؛ تصمیمش با سرور است، نه با پارامتر کلاینت.
   */
  async function dailyScope(req: { session: unknown; query: unknown }) {
    const s = session(req) as { userId: string; pinUnlocked: boolean };
    const q = z
      .object({
        branchId: z.string().uuid("شناسه نامعتبر"),
        // بدون تاریخ یعنی «امروز» — و «امروز» را
        // `platform.business_date()` تعریف می‌کند، نه منطقه زمانی سرور.
        // `z.iso.date()` و نه یک Regex: الگوی `\d{4}-\d{2}-\d{2}` به
        // «۲۰۲۶-۱۳-۴۵» هم اجازه عبور می‌داد و آن رشته تا `::date` در SQL
        // می‌رفت. آنجا SQLSTATE 22008 می‌گرفت که هیچ نگاشتی ندارد، پس
        // یک **ورودی نامعتبر کاربر** به‌شکل «خطای داخلی ۵۰۰» گزارش
        // می‌شد — همان الگویی که برای محدودیت نرخ و P0001 دو بار اصلاح
        // شد. این نسخه تقویم واقعی را می‌سنجد، کبیسه هم.
        date: z.iso.date("تاریخ نامعتبر").optional(),
      })
      .parse(req.query);
    await assertBranch(db, s.userId, q.branchId);

    const current = await sql<{ today: string }>`SELECT platform.business_date()::text AS today`.execute(db);
    const today = current.rows[0]!.today;
    const date = q.date ?? today;
    const reports = await can(db, { userId: s.userId, operation: "report.view", viaPin: s.pinUnlocked });
    if (reports.verdict !== "allow") {
      if (date !== today) throw new ForbiddenError(reports, "report.view");
      await requireSellerForSession(db, s);
    }

    const costs = await can(db, {
      userId: s.userId,
      operation: "cost.view",
      viaPin: s.pinUnlocked,
    });
    return { branchId: q.branchId, date, seesCost: costs.verdict === "allow", seesReports: reports.verdict === "allow" };
  }

  /**
   * خلاصه یک روز کاری: فروش، وجه دریافتی، سود.
   *
   * هر سه در SQL حساب می‌شوند (`sales.daily_summary`) — نه اینجا.
   * جمع پول در TypeScript با جمع دیتابیس یکی درنمی‌آید.
   *
   * ── چرا `profitAmount` می‌تواند `null` باشد ──────────────────────
   *
   * سود داده مدیریتی است و `cost.view` را می‌خواهد — که طبق
   * `040_reference.sql` فقط حسابدار و مدیر دارند، نه صندوق‌دار و نه
   * سرپرست.
   *
   * ولی «فروش امروز چقدر بود» و «چقدر پول در کشوست» را صندوق‌دار
   * **باید** ببیند؛ آخر شب با همان‌ها کشو را می‌شمارد. پس کل مسیر
   * برای روز کاری جاری باز می‌ماند و فقط همان یک عدد `null` می‌آید.
   * تاریخ‌های دیگر مجوز `report.view` می‌خواهند.
   *
   * `null` است نه صفر: صفر یک ادعای مالی است («امروز سودی نبود») و
   * «اجازه دیدنش را نداری» ادعای دیگری است.
   */
  app.get("/reports/daily", async (req) => {
    const { branchId, date, seesCost } = await dailyScope(req);

    const row = await sql<{
      business_date: string;
      sales_amount: string;
      received_amount: string;
      profit_amount: string;
      invoice_count: string;
      return_count: string;
      // ⚠️ `business_date::text` — و این «سلیقه» نیست.
      //
      // درایور، ستون `date` را به `Date` جاوااسکریپت تبدیل می‌کند و
      // `JSON.stringify` آن را «۲۰۲۶-۰۹-۰۵T۰۰:۰۰:۰۰.۰۰۰Z» می‌نویسد،
      // نه «۲۰۲۶-۰۹-۰۵». دو اثر داشت و هر دو بی‌صدا بودند: داشبورد
      // یک برچسب زشت نشان می‌داد، و مقایسه «آیا این دوره مالِ امروز
      // است؟» **هیچ‌وقت** برابر نمی‌شد — یعنی دکمه بستن دوره برای
      // دوره امروز هم ظاهر می‌شد، دقیقاً همان چیزی که آن نگهبان
      // برای جلوگیری‌اش هست.
      //
      // `posting-batch.ts` از قبل همین Cast را داشت با همین دلیل.
      received_minus_sales: string;
      received_earlier: string;
      exchanges: string;
    }>`SELECT business_date::text, sales_amount, received_amount,
              profit_amount, invoice_count, return_count, exchanges,
              -- تفاضل دریافتی و فروش هم پول است و در SQL حساب می‌شود، نه در مرورگر.
              (received_amount - sales_amount)::text AS received_minus_sales,
              -- تصمیم مالک (۱۱۳): همان دریافتی، بخشِ بابت فاکتورهای روزهای قبل.
              (SELECT x.earlier_amount::text FROM sales.daily_received_split(${branchId}::uuid, ${date}::date) x) AS received_earlier
         FROM (SELECT ${date}::date AS business_date,coalesce(sum(sales_amount),0) AS sales_amount,
                      coalesce(sum(received_amount),0) AS received_amount,coalesce(sum(profit_amount),0) AS profit_amount,
                      coalesce(sum(invoice_count),0) AS invoice_count,coalesce(sum(return_count),0) AS return_count,
                      coalesce(sum(exchange_count),0) AS exchanges
                 FROM sales.dashboard_channel_activity(${branchId}::uuid,${date}::date)) day`.execute(db);

    const r = row.rows[0];
    if (!r) throw new Error("sales.daily_summary سطری برنگرداند");

    return {
      businessDate: r.business_date,
      exchangeCount: Number(r.exchanges),
      salesAmount: serializeMoney(BigInt(r.sales_amount)),
      receivedAmount: serializeMoney(BigInt(r.received_amount)),
      profitAmount: seesCost ? serializeMoney(BigInt(r.profit_amount)) : null,
      invoiceCount: Number(r.invoice_count),
      returnCount: Number(r.return_count),
      /** دریافتی − فروش امروز، از SQL؛ «طلب» یا «همه رسید» نیست — فقط مقایسهٔ خنثی کارت. */
      receivedMinusSales: serializeMoney(BigInt(r.received_minus_sales)),
      /**
       * بخشی از همان «وجه دریافتی» که بابت فاکتورهای روزهای قبل است (`sales.daily_received_split`، ۱۱۳)؛
       * علامت‌دار (بازپرداخت مرجوعیِ فاکتور قبلی منفی). جمع با بخش همان روز دقیقاً `receivedAmount` است.
       */
      receivedEarlier: serializeMoney(BigInt(r.received_earlier)),
    };
  });

  /**
   * روز قبل تا «همین لحظه» برای مقایسهٔ روند و کارت فروش (مهاجرت ۱۰۹).
   * همهٔ جمع‌ها و اختلاف‌ها در یک کوئری SQL؛ اینجا فقط رشته و `null` چیده می‌شود.
   * اختلاف = خلاصهٔ همان روز (`daily_summary`، یعنی تا اکنون) منهای روز قبل تا مرز.
   */
  async function previousDayComparison(branchId: string, date: string, seesCost: boolean) {
    const rows = await sql<{
      business_date: string;
      cutoff: string;
      last_hour: number | null;
      hour_of_day: number;
      cumulative_sales: string;
      cumulative_received: string;
      cumulative_profit: string;
      total_sales: string;
      total_received: string;
      total_profit: string;
      delta_sales: string;
      delta_received: string;
      delta_profit: string;
    }>`WITH c AS (
         SELECT sales.previous_day_cutoff(${date}::date) AS cut,
                platform.business_day_start(${date}::date - 1) AS start
       ), y AS (
         SELECT u.business_date, u.hour_of_day,
                sum(u.sales_amount)    OVER w AS cumulative_sales,
                sum(u.received_amount) OVER w AS cumulative_received,
                sum(u.profit_amount)   OVER w AS cumulative_profit,
                sum(u.sales_amount)    OVER () AS total_sales,
                sum(u.received_amount) OVER () AS total_received,
                sum(u.profit_amount)   OVER () AS total_profit
           FROM c, sales.daily_summary_hourly_until(${branchId}::uuid, ${date}::date - 1, c.cut) u
         WINDOW w AS (ORDER BY u.hour_of_day ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
       )
       SELECT y.business_date::text,
              to_char(c.cut AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
              CASE WHEN c.cut > c.start THEN platform.business_hour(c.cut - interval '1 microsecond') END AS last_hour,
              y.hour_of_day,
              y.cumulative_sales::text, y.cumulative_received::text, y.cumulative_profit::text,
              y.total_sales::text, y.total_received::text, y.total_profit::text,
              (d.sales_amount - y.total_sales)::text       AS delta_sales,
              (d.received_amount - y.total_received)::text AS delta_received,
              (d.profit_amount - y.total_profit)::text     AS delta_profit
         FROM y CROSS JOIN c
         CROSS JOIN sales.daily_summary(${branchId}::uuid, ${date}::date) d
        ORDER BY y.hour_of_day`.execute(db);
    if (rows.rows.length !== 24) throw new Error("sales.daily_summary_hourly_until باید ۲۴ سطر بدهد");
    const first = rows.rows[0]!;
    const lastHour = first.last_hour === null ? null : Number(first.last_hour);
    const money = (v: string) => serializeMoney(BigInt(v));
    return {
      businessDate: first.business_date,
      cutoff: first.cutoff,
      lastHour,
      total: { sales: money(first.total_sales), received: money(first.total_received), profit: seesCost ? money(first.total_profit) : null },
      delta: { sales: money(first.delta_sales), received: money(first.delta_received), profit: seesCost ? money(first.delta_profit) : null },
      hours: rows.rows.map((r) => {
        const reached = lastHour !== null && Number(r.hour_of_day) <= lastHour;
        return {
          hour: Number(r.hour_of_day),
          cumulative: reached ? {
            sales: money(r.cumulative_sales),
            received: money(r.cumulative_received),
            profit: seesCost ? money(r.cumulative_profit) : null,
          } : null,
        };
      }),
    };
  }

  /**
   * همان خلاصه روز، به تفکیک ساعت کاری (مهاجرت ۰۸۳،
   * `sales.daily_summary_hourly`) — روند زیر سه کارت داشبورد.
   *
   * - **همان دروازه** (`dailyScope`) و همان معنای سه عدد؛ جمع ۲۴ ساعت دقیقاً
   *   همان پاسخ `/reports/daily` است. `db/test/daily-summary-hourly.sql` آن
   *   ثابت را می‌سنجد.
   * - **همیشه ۲۴ ساعت** (۰ تا ۲۳، مرتب)، ساعت بی‌فعالیت صفر؛ از سرور، نه
   *   حدس کلاینت.
   * - سود بی `cost.view` در **همهٔ** ساعت‌ها `null` است و `profitVisible`
   *   صریح `false` — نه صفر، و نه عددی که از جای دیگری قابل بازسازی باشد:
   *   هیچ ستونی از بها (نه `cogs`، نه حاشیه) بیرون نمی‌رود.
   * - پول رشته است (`serializeMoney`)؛ عدد منفی (ساعتِ مرجوعی، فروش زیر بها)
   *   همان‌طور که هست.
   * - `currentHour` ساعت جاری کسب‌وکار برای امروز (روز گذشته `null`) — مرز
   *   «هنوز نیامده» در نمودار، نه صفر.
   * - `comparison` (مهاجرت ۱۰۹، طرح ۱۰): روز قبل **تا همین لحظه**
   *   (`sales.previous_day_cutoff`) — نه کل دیروز و نه تا آخر همین ساعت.
   *   تجمعی هر ساعت، جمع و **اختلاف** هر سه از SQL؛ ساعت‌های پس از مرز `null`.
   *   برای تاریخ گذشته مرز کل روز قبل است. دیدن دیروز `report.view` می‌خواهد —
   *   همان قاعدهٔ `date` دیروز در `dailyScope` — پس صندوق‌دارِ «فقط امروز»
   *   `comparison: null` و `comparisonVisible: false` می‌گیرد، نه راهی به دیروز.
   *   سودش بی `cost.view` همان `null` است.
   */
  app.get("/reports/daily/hourly", async (req) => {
    const { branchId, date, seesCost, seesReports } = await dailyScope(req);
    const rows = await sql<{
      business_date: string;
      hour_of_day: number;
      sales_amount: string;
      received_amount: string;
      profit_amount: string;
      invoice_count: string;
      return_count: string;
      payment_count: string;
      cumulative_sales: string;
      cumulative_received: string;
      cumulative_profit: string;
    }>`SELECT business_date::text, hour_of_day, sales_amount, received_amount,
              profit_amount, invoice_count, return_count, payment_count,
              sum(sales_amount) OVER hours_so_far AS cumulative_sales,
              sum(received_amount) OVER hours_so_far AS cumulative_received,
              sum(profit_amount) OVER hours_so_far AS cumulative_profit
         FROM sales.daily_summary_hourly(${branchId}::uuid, ${date}::date)
       WINDOW hours_so_far AS (ORDER BY hour_of_day ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
        ORDER BY hour_of_day`.execute(db);
    if (rows.rows.length !== 24) throw new Error("sales.daily_summary_hourly باید ۲۴ سطر بدهد");
    // ساعت جاری کسب‌وکار، فقط برای «امروز»: ساعت‌های پس از آن هنوز نیامده‌اند
    // و نمودار نباید آن‌ها را «صفر» نشان دهد. روز گذشته `null` است — همهٔ
    // ساعت‌هایش کامل‌اند. از دیتابیس، نه ساعت مرورگر.
    const now = await sql<{ today: string; hour: number }>`
      SELECT platform.business_date()::text AS today, platform.business_hour() AS hour`.execute(db);
    const currentHour = now.rows[0]!.today === date ? Number(now.rows[0]!.hour) : null;
    const comparison = seesReports ? await previousDayComparison(branchId, date, seesCost) : null;
    return {
      businessDate: date,
      currentHour,
      profitVisible: seesCost,
      comparisonVisible: seesReports,
      comparison,
      hours: rows.rows.map((r) => ({
        hour: Number(r.hour_of_day),
        salesAmount: serializeMoney(BigInt(r.sales_amount)),
        receivedAmount: serializeMoney(BigInt(r.received_amount)),
        profitAmount: seesCost ? serializeMoney(BigInt(r.profit_amount)) : null,
        invoiceCount: Number(r.invoice_count),
        returnCount: Number(r.return_count),
        paymentCount: Number(r.payment_count),
        cumulative: {
          sales: serializeMoney(BigInt(r.cumulative_sales)),
          received: serializeMoney(BigInt(r.cumulative_received)),
          profit: seesCost ? serializeMoney(BigInt(r.cumulative_profit)) : null,
        },
      })),
    };
  });

  /**
   * همان خلاصه روز، به تفکیک کانال فاکتور (مهاجرت ۱۰۸،
   * `sales.daily_summary_by_channel`) — کارت «فروش به تفکیک کانال» داشبورد.
   *
   * - **همان دروازه** (`dailyScope`) و همان معنای سه عدد؛ جمع کانال‌ها دقیقاً
   *   همان `/reports/daily` است (`db/test/daily-summary-channels.sql`).
   * - مرجوعی و بازپرداخت به کانال فاکتور اصلی می‌خورند.
   * - فقط کانال‌های دارای اثر؛ روز خالی آرایهٔ خالی است، نه سطرهای صفر.
   * - سود بی `cost.view` همان `null` است، نه صفر.
   */
  app.get("/reports/daily/channels", async (req) => {
    const { branchId, date, seesCost } = await dailyScope(req);
    const rows = await sql<{
      channel: string;
      sales_amount: string;
      received_amount: string;
      profit_amount: string;
      invoice_count: string;
      return_count: string;
      sales_share: string | null;
      exchange_count: string;
      sales: string; returns:string; difference:string;
    }>`WITH activity AS (
          SELECT channel,sum(net) AS sales_amount,sum(received) AS received_amount,sum(profit) AS profit_amount,
            count(*) FILTER(WHERE kind='sale') AS invoice_count,count(*) FILTER(WHERE kind='return') AS return_count,
            count(*) FILTER(WHERE kind='exchange') AS exchange_count,
            coalesce(sum(net) FILTER(WHERE kind='sale'),0)::text AS sales,
            coalesce(-sum(net) FILTER(WHERE kind='return'),0)::text AS returns,
            coalesce(sum(net) FILTER(WHERE kind='exchange'),0)::text AS difference
          FROM sales.dashboard_events(${branchId}::uuid,${date}::date,${date}::date)
          GROUP BY channel
        ) SELECT *
              , CASE WHEN min(sales_amount) OVER () >= 0 AND sum(sales_amount) OVER () > 0
                     THEN trunc(sales_amount / nullif(sum(sales_amount) OVER (), 0), 4)::text
                     ELSE NULL END AS sales_share
         FROM activity ORDER BY sales_amount DESC,channel`.execute(db);
    return {
      businessDate: date,
      profitVisible: seesCost,
      channels: rows.rows.map((r) => ({
        channel: r.channel,
        salesShare: r.sales_share,
        breakdown: { sales:r.sales,returns:r.returns,difference:r.difference },
        exchangeCount: Number(r.exchange_count),
        salesAmount: serializeMoney(BigInt(r.sales_amount)),
        receivedAmount: serializeMoney(BigInt(r.received_amount)),
        profitAmount: seesCost ? serializeMoney(BigInt(r.profit_amount)) : null,
        invoiceCount: Number(r.invoice_count),
        returnCount: Number(r.return_count),
      })),
    };
  });

  /**
   * روند روزانه و ماهانهٔ داشبورد — همان سه عدد خلاصه روز، جمع‌شده در
   * بازه‌هایی که **کلاینت** مرزشان را می‌دهد (مهاجرت ۰۹۳،
   * `sales.daily_summary_range`).
   *
   * - مرز از کلاینت است، مثل `/reports/compare`: ماه جلالی را مرورگر
   *   می‌فهمد، نه سرور. `bounds` = n+۱ تاریخ صعودی؛ سطل i یعنی
   *   [bounds[i]، bounds[i+1]). جمع پول در SQL است، نه اینجا.
   * - بیش از یک روز یعنی گزارش: `report.view` می‌خواهد (صندوق‌دار فقط
   *   «امروز» را از `/reports/daily` می‌بیند). سود فقط با `cost.view`،
   *   وگرنه `null` در همهٔ سطل‌ها و `profitVisible: false`.
   * - **آینده داده نیست:** سطلی که از امروز جلوتر برود ۴۰۰ (ورودی نامعتبر) است، نه صفر.
   *   سطلِ شامل امروز `partial` است — روز هنوز تمام نشده.
   */
  app.get("/reports/daily/trend", async (req) => {
    const s = session(req) as { userId: string; pinUnlocked: boolean };
    const q = z
      .object({
        branchId: z.string().uuid("شناسه نامعتبر"),
        bounds: z
          .string()
          .transform((v) => v.split(","))
          .pipe(z.array(z.iso.date("تاریخ نامعتبر")).min(2, "دست‌کم یک بازه لازم است").max(33, "حداکثر ۳۲ بازه")),
      })
      .refine((v) => v.bounds.every((d, i) => i === 0 || v.bounds[i - 1]! < d), {
        message: "مرزهای بازه باید صعودی و بی‌تکرار باشند",
      })
      .parse(req.query);
    await assertBranch(db, s.userId, q.branchId);
    await requireForSession(db, s, "report.view");
    const costs = await can(db, { userId: s.userId, operation: "cost.view", viaPin: s.pinUnlocked });
    const seesCost = costs.verdict === "allow";

    const first = q.bounds[0]!;
    const last = q.bounds[q.bounds.length - 1]!;
    const check = await sql<{ today: string; span: number; future: boolean }>`
      SELECT platform.business_date()::text AS today,
             (${last}::date - ${first}::date) AS span,
             (${last}::date > platform.business_date() + 1) AS future`.execute(db);
    const { today, span, future } = check.rows[0]!;
    // همان قالب ۴۰۰ ورودی نامعتبر Zod؛ «امروز» از دیتابیس است، پس این دو
    // سنجش پس از Schema می‌آیند.
    const invalid = (message: string) =>
      new z.ZodError([{ code: "custom", path: ["bounds"], message, input: q.bounds }]);
    if (span > 400) throw invalid("بازهٔ روند حداکثر ۴۰۰ روز است");
    if (future) throw invalid("بازهٔ روند از امروز جلوتر است");

    const rows = await sql<{
      ord: string;
      from_date: string;
      to_date: string;
      sales_amount: string;
      received_amount: string;
      profit_amount: string;
      invoice_count: string;
      return_count: string;
      payment_count: string;
    }>`WITH b AS (
         SELECT d, ord FROM unnest(${q.bounds}::date[]) WITH ORDINALITY AS t(d, ord)
       ),
       k AS (
         SELECT b1.ord, b1.d AS lo, b2.d AS hi FROM b b1 JOIN b b2 ON b2.ord = b1.ord + 1
       )
       SELECT k.ord::text, k.lo::text AS from_date, (k.hi - 1)::text AS to_date,
              coalesce(sum(r.sales_amount), 0)::text    AS sales_amount,
              coalesce(sum(r.received_amount), 0)::text AS received_amount,
              coalesce(sum(r.profit_amount), 0)::text   AS profit_amount,
              coalesce(sum(r.invoice_count), 0)::text   AS invoice_count,
              coalesce(sum(r.return_count), 0)::text    AS return_count,
              coalesce(sum(r.payment_count), 0)::text   AS payment_count
         FROM k
         LEFT JOIN sales.daily_summary_range(${q.branchId}::uuid, ${first}::date, ${last}::date - 1) r
           ON r.business_date >= k.lo AND r.business_date < k.hi
        GROUP BY k.ord, k.lo, k.hi
        ORDER BY k.ord`.execute(db);
    if (rows.rows.length !== q.bounds.length - 1) throw new Error("sales.daily_summary_range سطل کم برگرداند");
    return {
      businessDate: today,
      profitVisible: seesCost,
      buckets: rows.rows.map((r) => ({
        from: r.from_date,
        to: r.to_date,
        partial: r.to_date >= today,
        salesAmount: serializeMoney(BigInt(r.sales_amount)),
        receivedAmount: serializeMoney(BigInt(r.received_amount)),
        profitAmount: seesCost ? serializeMoney(BigInt(r.profit_amount)) : null,
        invoiceCount: Number(r.invoice_count),
        returnCount: Number(r.return_count),
        paymentCount: Number(r.payment_count),
      })),
    };
  });

  /**
   * علت‌های مجاز مرجوعی، با برچسب فارسی.
   *
   * چرا یک مسیر جدا و نه `GET /settings`: آن `settings.view` می‌خواهد
   * و صندوق‌دار **ندارد** (`040_reference.sql` — فقط سرپرست، حسابدار
   * و مدیر). یعنی صفحه مرجوعی از آن راه هیچ‌وقت برچسب‌ها را
   * نمی‌دید.
   *
   * تنها راه دیگر، نوشتن فهرست در کد React بود — که همان چیزی است که
   * `CLAUDE.md` صریح ممنوع کرده: «تصمیم‌های باز داده‌اند، نه کد».
   * علت مرجوعی سوخت موتور پیشنهاد سایز است و مالک باید بتواند با یک
   * `UPDATE` عوضش کند، نه با یک Deploy.
   *
   * دقیقاً همان الگوی `GET /payment-methods`: فقط آنچه فرم لازم دارد
   * (`value` و `label`) بیرون می‌رود — نه خودِ ردیف تنظیم با
   * `permission`، `help` و ردّ حسابرسی‌اش.
   */
  /**
   * فصل‌های مجاز کالا — با تفکیک گرم و سرد.
   *
   * از `catalog.season` می‌آید نه از یک فهرست در کد: افزودن فصل یک
   * `INSERT` در Seed است. متن آزاد بودنِ قبلی یعنی «پاییز»، «پاييز»
   * (با ی عربی) و «Autumn» سه فصل متفاوت شوند و فیلتر انبار هیچ‌کدام
   * را کامل نگیرد.
   */
  app.get("/seasons", async (req) => {
    session(req);
    const r = await db
      .selectFrom("catalog.season")
      .select(["code", "label", "climate", "sort_order"])
      .where("is_active", "=", true)
      .orderBy("sort_order")
      .execute();
    return {
      seasons: r.map((x) => ({
        code: x.code,
        label: x.label,
        climate: x.climate,
      })),
    };
  });

  app.get("/return-reasons", async (req) => {
    session(req);
    const row = await db
      .selectFrom("platform.setting")
      .select(["value", "options"])
      .where("key", "=", "return.reason_codes")
      .executeTakeFirst();
    if (!row) return { reasons: [] };

    // `value` فهرست کدهای **مجاز** است؛ `options` برچسب همه کدهای
    // شناخته‌شده. برچسبی که کدش در `value` نیست نباید نشان داده شود —
    // وگرنه صندوق‌دار علتی را می‌بیند که سرور بعداً ردش می‌کند.
    const allowed = new Set(
      Array.isArray(row.value) ? row.value.map((v) => String(v)) : [],
    );
    const labels = new Map<string, string>();
    if (Array.isArray(row.options)) {
      for (const o of row.options) {
        if (o !== null && typeof o === "object") {
          const rec = o as { value?: unknown; label?: unknown };
          const code = String(rec.value);
          labels.set(code, typeof rec.label === "string" ? rec.label : code);
        }
      }
    }

    return {
      reasons: [...allowed].map((code) => ({
        code,
        label: labels.get(code) ?? code,
      })),
    };
  });
}
