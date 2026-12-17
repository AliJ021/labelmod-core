/**
 * مسیرهای پرسنل و مشتری.
 *
 * ── چرا یک فایل برای دو موجودیت ──────────────────────────────────
 *
 * هر دو «آدم»اند و هر دو یک قاعده مشترک دارند که اگر جدا نوشته شوند
 * دیر یا زود از هم جدا می‌افتد: **حذف نمی‌شوند.** فاکتور پارسال هم به
 * `created_by` ارجاع می‌دهد هم به `customer_id`. غیرفعال‌کردن یک
 * وضعیت است، نه یک `DELETE`.
 *
 * ── مجوز ─────────────────────────────────────────────────────────
 *
 *   user.manage       ساخت و ویرایش پرسنل، نقش، رمز، PIN — فقط مدیر
 *   customer.manage   پرونده مشتری — مدیر، سرپرست، بازاریاب
 *
 * جدا هستند چون کارهای متفاوتی‌اند: بازاریاب باید پرونده مشتری را
 * ببیند و رضایت پیامکش را عوض کند، ولی هرگز نباید بتواند کاربر بسازد.
 *
 * هر دو در `auth.pin_forbidden_operations` هم می‌روند: نشستی که با PIN
 * باز شده نباید بتواند کاربر بسازد یا سقف اعتبار مشتری را بالا ببرد.
 *
 * ── رمز، یک بار و تمام ───────────────────────────────────────────
 *
 * `POST /users` و `POST /users/:id/reset-password` متن خام رمز را
 * **فقط در همان پاسخ** برمی‌گردانند. هیچ مسیری برای خواندن دوباره‌اش
 * نیست و هیچ‌جا ذخیره نمی‌شود.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { requireHumanSession } from "../auth/human-session.ts";
import { AuthError, type ResolvedSession } from "../auth/service.ts";
import { can, requireForSession } from "../auth/permission.ts";
import type { Db } from "../db/client.ts";
import { parseMoney } from "../lib/money.ts";
import { assertBranch, branchesOf, ScopeError } from "../sales/scope.ts";
import { UserError, type UserService } from "../people/user.ts";
import { CustomerError, type CustomerService } from "../people/customer.ts";

const uuid = z.string().uuid("شناسه نامعتبر");
const moneyString = z
  .string()
  .regex(/^\d+$/, "مبلغ باید رقم صحیح باشد (ریال، بدون اعشار)");

/**
 * نقش‌ها همیشه **فهرست کامل**اند، نه تفاضلی.
 *
 * `branchId` تهی یعنی «همه شعبه‌ها» — همان معنایی که
 * `identity.user_role.branch_id IS NULL` دارد و `branchesOf` می‌خواند.
 */
const roleAssignment = z.object({
  roleCode: z.string().min(1).max(32),
  branchId: uuid.nullable().default(null),
});

const createUserBody = z.object({
  username: z
    .string()
    .trim()
    .min(3, "نام کاربری حداقل ۳ کاراکتر")
    .max(32)
    // فاصله و حرف فارسی در نام کاربری یعنی کاربری که نمی‌تواند وارد
    // شود چون نمی‌داند دقیقاً چه تایپ کند.
    .regex(/^[a-z0-9._-]+$/, "نام کاربری فقط حروف کوچک انگلیسی، رقم، نقطه، خط تیره"),
  fullName: z.string().trim().min(2).max(120),
  mobile: z.string().trim().max(20).optional(),
  roles: z.array(roleAssignment).min(1, "حداقل یک نقش لازم است"),
});

const updateUserBody = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  mobile: z.string().trim().max(20).nullable().optional(),
  isActive: z.boolean().optional(),
});

const resetPasswordBody = z.object({
  password: z.string().min(12, "رمز عبور حداقل ۱۲ کاراکتر").max(256).optional(),
});

/**
 * PIN — چهار تا شش رقم، یا `null` برای برداشتن.
 *
 * طولش اینجا محدود می‌شود ولی **امنیتش از اینجا نمی‌آید**: چهار رقم
 * ۱۰٬۰۰۰ حالت دارد و هیچ الگوریتمی نجاتش نمی‌دهد. دفاع واقعی در
 * `docs/SECURITY.md` بند ۱ است — دستگاه ثبت‌شده، ورود کامل پیشین،
 * قفل پس از ۵ تلاش، و ممنوع‌بودن عملیات حساس.
 */
const pinBody = z.object({
  pin: z
    .string()
    .regex(/^\d{4,6}$/, "PIN باید ۴ تا ۶ رقم باشد")
    .nullable(),
});

const upsertCustomerBody = z.object({
  mobile: z.string().trim().min(8).max(20),
  fullName: z.string().trim().max(120).optional(),
  email: z.email("ایمیل نامعتبر").optional(),
  consentSms: z.boolean().optional(),
  consentMarketing: z.boolean().optional(),
});

const updateCustomerBody = z.object({
  salutation:z.enum(["mr","ms"]).nullable().optional(),
  birthDate:z.iso.date().refine(d => d <= new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Tehran"}),"تاریخ تولد در آینده است").nullable().optional(),
  fullName: z.string().trim().max(120).nullable().optional(),
  email: z.email("ایمیل نامعتبر").nullable().optional(),
  status: z.enum(["active", "blocked"]).optional(),
  creditLimit: moneyString.optional(),
  dueDays: z.number().int().min(0).max(365).optional(),
  consentSms: z.boolean().optional(),
  consentMarketing: z.boolean().optional(),
  internalNote: z.string().max(1000).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  // ⚠️ کد پستی اینجا فقط طول می‌گیرد، نه قالب: نرمال‌سازی و سنجش ده
  // رقم در `sales.normalize_postal_code` است. اگر Zod هم می‌سنجید، دو
  // تعریف داشتیم و آن که در psql دور زده می‌شود همان است که اهمیت
  // دارد — همان قاعده تنظیمات.
  postalCode: z.string().trim().max(20).nullable().optional(),
  city: z.string().trim().max(60).nullable().optional(),
  province: z.string().trim().max(60).nullable().optional(),
});

/**
 * اندازه‌های بدن — نگاشت کلید به عدد.
 *
 * مقدار `number` است نه رشته، و این با قاعده «پول رشته است» تعارضی
 * ندارد: اندازه پول نیست. `numeric(6,1)` است و در محدوده‌ای که
 * `number` جاوااسکریپت دقیق نگهش می‌دارد.
 *
 * بازه‌ها اینجا **سنجیده نمی‌شوند** — از `sales.measure_key` می‌آیند و
 * مالک می‌تواند عوضشان کند.
 */
const measuresBody = z.object({
  values: z.record(
    z.string().min(1).max(40),
    z.number().finite().min(0).max(10000),
  ),
});

export interface PeopleRouteDeps {
  db: Db;
  users: UserService;
  customers: CustomerService;
}

export function registerPeopleRoutes(app: FastifyInstance, deps: PeopleRouteDeps): void {
  const { db, users, customers } = deps;

  const session = (req: { session: unknown }) => {
    const s = req.session as
      | ResolvedSession
      | null;
    if (!s) throw new AuthError("no_session", "وارد نشده‌اید");
    return s;
  };

  /**
   * نقشی که به شعبه‌ای بند است، فقط از کسی که خودش آن شعبه را دارد.
   *
   * بدون این، کاربری با دامنه یک شعبه می‌توانست کاربر تازه‌ای برای
   * شعبه دیگر بسازد و از راه او داده‌ای را ببیند که خودش حق دیدنش را
   * ندارد. `branchId` تهی («همه شعبه‌ها») فقط از کسی که خودش دامنه
   * کامل دارد.
   */
  async function assertRolesInScope(
    userId: string,
    roles: Array<{ branchId: string | null }>,
  ): Promise<void> {
    for (const r of roles) {
      if (r.branchId === null) {
        // «همه شعبه‌ها» یعنی دامنه کامل. سنجشش با یک شعبه بی‌معناست،
        // پس دامنه خودِ دهنده خوانده می‌شود.
        const scope = await branchesOf(db, userId);
        if (scope !== "all") {
          throw new UserError(
            "scope_escalation",
            "نقش بدون شعبه (دسترسی همه شعبه‌ها) را فقط کسی می‌دهد که خودش این دامنه را دارد.",
            403,
          );
        }
        continue;
      }
      await assertBranch(db, userId, r.branchId);
    }
  }

  /**
   * مجوز عملیاتی به‌تنهایی کافی نیست: نقش شعبه‌ای فقط پرونده‌ای را
   * می‌بیند که در یکی از شعبه‌هایش ساخته شده یا فاکتور دارد.
   */
  async function assertCustomerInScope(userId: string, customerId: string) {
    const scope = await branchesOf(db, userId);
    if (!(await customers.isAccessible(customerId, scope))) {
      throw new ScopeError("به پرونده این مشتری دسترسی ندارید");
    }
    return scope;
  }

  // ── پرسنل ────────────────────────────────────────────────────────

  app.get("/users", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "user.manage");
    const q = z
      .object({ includeInactive: z.coerce.boolean().default(false) })
      .parse(req.query);
    return { users: await users.list(q.includeInactive, s.userId) };
  });

  app.get("/users/:id", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await requireForSession(db, s, "user.manage");
    const u = await users.byId(id, s.userId);
    if (!u) throw new UserError("user_not_found", "کاربر یافت نشد", 404);
    return u;
  });

  app.get("/roles", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "user.manage");
    const rows = await db
      .selectFrom("identity.role")
      .select(["code", "name"])
      .orderBy("code")
      .execute();
    return { roles: rows.map((r) => ({ code: r.code, name: r.name })) };
  });

  app.post("/users", async (req, reply) => {
    const s = session(req);
    const body = createUserBody.parse(req.body);
    await requireForSession(db, s, "user.manage");
    await assertRolesInScope(s.userId, body.roles);

    const out = await users.create({
      username: body.username,
      fullName: body.fullName,
      roles: body.roles,
      actorId: s.userId,
      ...(body.mobile === undefined ? {} : { mobile: body.mobile }),
    });

    // ⚠️ تنها جایی که متن خام رمز دیده می‌شود. هیچ‌جا ذخیره نشده و
    //    هیچ مسیری برای خواندن دوباره‌اش نیست.
    return reply.code(201).send({
      id: out.id,
      password: out.password,
      note: "این رمز فقط همین یک بار نشان داده می‌شود. آن را به کاربر بدهید و ذخیره‌اش نکنید.",
    });
  });

  app.patch("/users/:id", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = updateUserBody.parse(req.body);
    await requireForSession(db, s, "user.manage");

    await users.update({
      id,
      actorId: s.userId,
      ...(body.fullName === undefined ? {} : { fullName: body.fullName }),
      ...(body.mobile === undefined ? {} : { mobile: body.mobile }),
      ...(body.isActive === undefined ? {} : { isActive: body.isActive }),
    });
    return await users.byId(id, s.userId);
  });

  app.put("/users/:id/roles", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ roles: z.array(roleAssignment).min(1) }).parse(req.body);
    await requireForSession(db, s, "user.manage");
    await assertRolesInScope(s.userId, body.roles);

    await users.setRoles({ id, roles: body.roles, actorId: s.userId });
    return await users.byId(id, s.userId);
  });

  app.post("/users/:id/reset-password", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = resetPasswordBody.parse(req.body ?? {});
    await requireForSession(db, s, "user.manage");

    const password = await users.resetPassword(id, s.userId, body.password);
    return {
      password,
      note: "این رمز فقط همین یک بار نشان داده می‌شود. همه نشست‌های این کاربر بسته شد.",
    };
  });

  app.put("/users/:id/pin", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = pinBody.parse(req.body);
    await requireForSession(db, s, "user.manage");

    await users.setPin(id, body.pin, s.userId);
    return { ok: true, hasPin: body.pin !== null };
  });

  // ── مشتری ────────────────────────────────────────────────────────

  app.get("/pos/customer-matches", {config:{rateLimit:{max:120,timeWindow:"1 minute"}}}, async req => {
    const s = session(req);
    const {name,branchId} = z.object({name:z.string().trim().min(2).max(64),branchId:uuid}).parse(req.query);
    await requireForSession(db,s,"sale.create");
    await assertBranch(db,s.userId,branchId);
    const scope = await branchesOf(db,s.userId);
    return {customers:await customers.registerMatches(name, scope === "all" ? "all" : [branchId])};
  });

  app.get("/customers/export", async req => {
    const s = session(req);
    await requireForSession(db, s, "customer.manage");
    const filters = z.object({ q:z.string().trim().max(64).default(""),
      title:z.enum(["all","mr","ms","unknown"]).default("all"),
      audience:z.enum(["all","receipt","marketing","no_marketing"]).default("all") }).parse(req.query);
    return { customers: await customers.search({ ...filters, limit:null, branches:await branchesOf(db,s.userId) }) };
  });

  app.get("/customers", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "customer.manage");
    const q = z
      .object({
        audience: z.enum(["all","receipt","marketing","no_marketing"]).optional(),
        title: z.enum(["all","mr","ms","unknown"]).optional(),
        q: z.string().trim().max(64).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        page: z.coerce.number().int().min(1).max(1_000_000).default(1),
      })
      .parse(req.query);
    const branches = await branchesOf(db, s.userId);
    const result = await customers.search({
      limit: q.limit + 1, offset: (q.page - 1) * q.limit, title: q.title, audience: q.audience,
      branches,
      ...(q.q === undefined ? {} : { q: q.q }),
    });
    // طرح ۱۰: سطر جمع همین فهرست، از SQL و با همان تعریف ستون‌ها.
    const list = result.slice(0, q.limit);
    return {
      customers: list, hasMore: result.length > q.limit,
      titleCounts: await customers.titleCounts(q.q ?? "", branches, q.audience),
      totals: await customers.ledgerTotals(list.map((c) => c.id), branches),
    };
  });

  app.get("/customers/:id", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await requireForSession(db, s, "customer.manage");
    const branches = await assertCustomerInScope(s.userId, id);
    const c = await customers.byId(id, branches);
    if (!c) throw new CustomerError("customer_not_found", "مشتری یافت نشد", 404);
    const guide=await sql`SELECT p.height_cm::text height,p.weight_kg::text weight,p.recommendations,
      sales.invoice_display_number(i.id) AS number FROM sales.web_customer_profile p JOIN sales.invoice i ON i.id=p.invoice_id
      WHERE p.customer_id=${id}::uuid AND i.status NOT IN ('cancelled','draft')
        AND (${branches==="all"} OR i.branch_id=ANY(${branches==="all"?[]:branches}::uuid[]))
      ORDER BY i.occurred_at DESC,i.id DESC LIMIT 1`.execute(db);
    const balance=await sql<{amount:string}>`SELECT coalesce(sales.spendable_credit(${id}::uuid,NULL,${branches==="all"?null:branches}::uuid[]),0)::text amount`.execute(db);
    const canReserve=!s.pinUnlocked && !("apiClientId" in s) && (await can(db,{userId:s.userId,operation:"web.orders.view",viaPin:false})).verdict==="allow"
      && (await can(db,{userId:s.userId,operation:"sale.create",viaPin:false})).verdict==="allow";
    return { customer: {...c,canReserve,guide:guide.rows[0],spendableCredit:balance.rows[0]!.amount}, invoices: await customers.invoices(id, 50, branches) };
  });

  app.post("/customers/:id/web-credit",async req=>{
    const s=session(req);
    const {id}=z.object({id:uuid}).parse(req.params);
    await requireHumanSession(db,s);
    await requireForSession(db,s,"customer.manage");
    await requireForSession(db,s,"web.orders.view");
    await requireForSession(db,s,"sale.create");
    const branches=await assertCustomerInScope(s.userId,id);
    const money=z.string().regex(/^[1-9][0-9]{0,16}$/);
    const body=z.discriminatedUnion("action",[
      z.object({action:z.literal("list")}),
      z.object({action:z.literal("reserve"),branchId:uuid,externalId:z.string().regex(/^[1-9][0-9]{0,18}$/),
        amount:money,total:money,transferRef:z.string().trim().max(100).optional()}),
      z.object({action:z.literal("cancel"),branchId:uuid,reservationId:uuid})
    ]).parse(req.body);
    return db.transaction().execute(async trx=>{
      await sql`SELECT FROM sales.customer WHERE id=${id}::uuid FOR UPDATE`.execute(trx);
      if(body.action!=="list"){
        await assertBranch(trx,s.userId,body.branchId);
        const belongs=await sql`SELECT FROM sales.customer_branch WHERE customer_id=${id}::uuid AND branch_id=${body.branchId}::uuid`.execute(trx);
        if(!belongs.rows.length) throw new ScopeError("مشتری در این شعبه ثبت نشده است.");
        if(body.action==="cancel"){
          const result=await sql`UPDATE sales.web_credit_use SET cancelled_at=now()
            WHERE NOT checkout AND id=${body.reservationId}::uuid AND customer_id=${id}::uuid AND branch_id=${body.branchId}::uuid
              AND cancelled_at IS NULL AND invoice_id IS NULL RETURNING id`.execute(trx);
          if(!result.rows.length) throw new CustomerError("credit_used","رزرو قبلاً بسته شده است.",409);
        }else{
          if(BigInt(body.amount)>BigInt(body.total) || (body.amount!==body.total && !body.transferRef))
            throw new CustomerError("credit_amount","مبلغ اعتبار یا شمارهٔ پیگیری باقی وجه را بررسی کنید.",422);
          const held=await sql`INSERT INTO sales.web_credit_use(customer_id,branch_id,actor_id,external_id,amount,total,transfer_ref)
            SELECT ${id}::uuid,${body.branchId}::uuid,${s.userId}::uuid,${body.externalId},${body.amount}::numeric,${body.total}::numeric,
              ${body.amount===body.total?null:body.transferRef}
            WHERE sales.spendable_credit(${id}::uuid,NULL,ARRAY[${body.branchId}::uuid])>=${body.amount}::numeric
              AND NOT EXISTS(SELECT FROM platform.inbox_message WHERE source='api.web.order' AND event_id=${`woo-order:${body.externalId}`})
              ON CONFLICT DO NOTHING RETURNING id`.execute(trx);
          if(!held.rows.length) throw new CustomerError("credit_unavailable","اعتبار کافی نیست یا سفارش یا شمارهٔ پیگیری قبلاً استفاده شده است.",409);
        }
        await sql`SELECT platform.set_actor(${s.userId}::uuid)`.execute(trx);
        await sql`SELECT platform.audit(${"customer.credit."+body.action},'customer',${id}::text,
          ${JSON.stringify({branch:body.branchId,order:body.action==="reserve"?body.externalId:body.reservationId})}::jsonb)`.execute(trx);
      }
      const places=await sql<{id:string;name:string}>`SELECT id,name FROM platform.branch WHERE is_active
        AND id IN (SELECT branch_id FROM sales.customer_branch WHERE customer_id=${id}::uuid)
        AND (${branches==="all"} OR id=ANY(${branches==="all"?[]:branches}::uuid[])) ORDER BY name`.execute(trx);
      const holds=await sql`SELECT id,branch_id AS "branchId",external_id AS "externalId",amount::text FROM sales.web_credit_use
        WHERE NOT checkout AND customer_id=${id}::uuid AND branch_id=ANY(${places.rows.map(b=>b.id)}::uuid[]) AND invoice_id IS NULL AND cancelled_at IS NULL`.execute(trx);
      const balance=await sql<{amount:string}>`SELECT coalesce(sales.spendable_credit(${id}::uuid,NULL,${branches==="all"?null:branches}::uuid[]),0)::text amount`.execute(trx);
      return {branches:places.rows,holds:holds.rows,available:balance.rows[0]!.amount};
    });
  });

  /**
   * ساخت یا یافتن با موبایل.
   *
   * `Idempotency-Key` نمی‌خواهد و نباید بخواهد: خودِ عملیات
   * تکرارپذیر است — شماره تکراری مشتری دوم نمی‌سازد، همان را
   * برمی‌گرداند. پاسخ می‌گوید ساخته شد یا پیدا.
   */
  app.post("/customers", async (req, reply) => {
    const s = session(req);
    const body = upsertCustomerBody.parse(req.body);
    await requireForSession(db, s, "customer.manage");
    const branches = await branchesOf(db, s.userId);

    const out = await customers.upsert({
      mobile: body.mobile,
      actorId: s.userId,
      branches,
      ...(body.fullName === undefined ? {} : { fullName: body.fullName }),
      ...(body.email === undefined ? {} : { email: body.email }),
      ...(body.consentSms === undefined ? {} : { consentSms: body.consentSms }),
      ...(body.consentMarketing === undefined
        ? {}
        : { consentMarketing: body.consentMarketing }),
    });

    await assertCustomerInScope(s.userId, out.id);
    const c = await customers.byId(out.id, branches);
    return reply.code(out.created ? 201 : 200).send({ ...c, created: out.created });
  });

  app.patch("/customers/:id", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = updateCustomerBody.parse(req.body);
    await requireForSession(db, s, "customer.manage");
    const branches = await assertCustomerInScope(s.userId, id);

    await customers.update({
      id, salutation:body.salutation, birthDate:body.birthDate,
      actorId: s.userId,
      ...(body.fullName === undefined ? {} : { fullName: body.fullName }),
      ...(body.email === undefined ? {} : { email: body.email }),
      ...(body.status === undefined ? {} : { status: body.status }),
      ...(body.creditLimit === undefined
        ? {}
        : { creditLimit: parseMoney(body.creditLimit) }),
      ...(body.dueDays === undefined ? {} : { dueDays: body.dueDays }),
      ...(body.consentSms === undefined ? {} : { consentSms: body.consentSms }),
      ...(body.consentMarketing === undefined
        ? {}
        : { consentMarketing: body.consentMarketing }),
      ...(body.internalNote === undefined ? {} : { internalNote: body.internalNote }),
      ...(body.address === undefined ? {} : { address: body.address }),
      ...(body.postalCode === undefined ? {} : { postalCode: body.postalCode }),
      ...(body.city === undefined ? {} : { city: body.city }),
      ...(body.province === undefined ? {} : { province: body.province }),
    });
    return await customers.byId(id, branches);
  });

  /**
   * کلیدهای اندازه — برچسب، واحد و بازه.
   *
   * پشت `customer.manage` مثل بقیه پرونده مشتری. فرم شناسنامه از
   * همین پاسخ ساخته می‌شود، پس اندازه تازه‌ای که فردا در Seed اضافه
   * شود بدون یک خط کد UI دیده می‌شود.
   */
  /**
   * کالاهای مناسب یک مشتری — «برای خودش می‌خرد».
   *
   * ⚠️ این **پیشنهاد** است نه حکم، و **AI نیست**.
   *
   * CLAUDE.md صریح می‌گوید «AI پیشنهاد سایز» ساخته نشود، و درست
   * است: مدلی که سایز پیشنهاد دهد باید روی داده فروش و مرجوعیِ همین
   * فروشگاه آموزش ببیند، و آن داده هنوز وجود ندارد.
   *
   * آنچه اینجا هست حساب فاصله است: هر اندازه بدن با اندازه همان کلید
   * روی کالا مقایسه می‌شود، تقسیم بر تحملِ همان کلید. قابل توضیح،
   * قابل بازرسی، بدون ادعایی که نتواند اثباتش کند.
   *
   * ⚠️ کالای بدون اندازه **حذف نمی‌شود** — `matchScore: null` می‌گیرد
   * و آخر فهرست می‌نشیند. حذفش یعنی فروشگاه نصف ویترینش را نشان
   * ندهد چون انباردار هنوز اندازه‌ها را وارد نکرده.
   */
  app.get("/customers/:id/fitting", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const q = z
      .object({
        warehouseId: uuid.optional(),
        minScore: z.coerce.number().min(0).max(1).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);
    await requireForSession(db, s, "customer.manage");

    await assertCustomerInScope(s.userId, id);

    const allowed = await branchesOf(db, s.userId);
    if (q.warehouseId !== undefined) {
      const warehouse = await db.selectFrom("inventory.warehouse")
        .select("branch_id").where("id", "=", q.warehouseId).executeTakeFirst();
      if (!warehouse) throw new ScopeError("انبار یافت نشد");
      if (allowed !== "all" && !allowed.includes(warehouse.branch_id)) {
        throw new ScopeError("به این شعبه دسترسی ندارید");
      }
    }
    // دامنه پیش از جمع موجودی و LIMIT اعمال می‌شود، نه روی نتیجه محدودشده.
    return { variations: await customers.fitting(id, q, allowed) };
  });

  app.get("/measure-keys", async (req) => {
    const s = session(req);
    await requireForSession(db, s, "customer.manage");
    return { keys: await customers.measureKeys() };
  });

  app.get("/customers/:id/measures", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    await requireForSession(db, s, "customer.manage");
    await assertCustomerInScope(s.userId, id);
    return { measures: await customers.measuresOf(id) };
  });

  /**
   * جایگزینی کامل اندازه‌ها.
   *
   * `PUT` است نه `PATCH` و `Idempotency-Key` نمی‌خواهد — همان قاعده
   * انبارگردانی: «دوباره اندازه گرفتم و این عدد است». ارسال دوباره
   * همان بدنه، همان نتیجه را می‌دهد.
   */
  app.put("/customers/:id/measures", async (req) => {
    const s = session(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = measuresBody.parse(req.body);
    await requireForSession(db, s, "customer.manage");
    await assertCustomerInScope(s.userId, id);
    return {
      measures: await customers.setMeasures({
        id,
        values: body.values,
        actorId: s.userId,
      }),
    };
  });
}
