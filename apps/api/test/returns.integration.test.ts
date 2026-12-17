import { hashApiKey, newApiKey } from "../src/auth/api-key.ts";
import { loginWithMfa } from "./helpers/login-with-mfa.ts";
/**
 * تست یکپارچه برگشت از فروش و دوره ثبت — روی پستگرس واقعی.
 *
 * دو ادعای مرکزی:
 *
 * ۱. **پولی که گرفته نشده، پس داده نمی‌شود** — و لایه API نمی‌تواند
 *    دور بزندش، چون سقف در `sales.post_return` است.
 * ۲. **درآمد کانال آنلاین بدون بستن دوره به دفتر نمی‌رسد** — و حالا
 *    راهی برای دیدن و بستنش هست.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
const DEFECT_WH = "00000000-0000-7000-8000-000000000103";

describe("برگشت از فروش و دوره ثبت", { skip }, () => {
  let disposable: DisposableDb | null = null;
  let handle: DbHandle;
  let app: FastifyInstance;
  let auth: AuthService;

  const suffix = `r${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const PASSWORD = "رمز-مرجوعی-و-به‌قدر-کافی-بلند";
  const cashier = `rcashier_${suffix}`;
  const supervisor = `rsup_${suffix}`;
  const admin = `radmin_${suffix}`;
  const ids: Record<string, string> = {};
  let variationId = "";
  let customerId = "";
  let supervisorShift = "";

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
      payload: {
        username,
        password: PASSWORD,
        deviceFingerprint: `fp-${suffix}-${username}`,
      },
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

  /** یک فروش نقدی کامل و نهایی‌شده. برمی‌گرداند: شناسه فاکتور. */
  async function soldInvoice(opts: {
    who: string;
    qty: string;
    paid: string;
    channel?: "pos" | "web" | "instagram";
    withCustomer?: boolean;
    buyerId?: string;
    method?: string;
    refNo?: string;
    variation?: string;
    extraVariation?: string;
    previousDay?: boolean;
    shipping?: string;
    second?: {methodCode:string;amount:string;refNo:string};
  }): Promise<{ invoiceId: string; lineId: string }> {
    const s = await loginAs(opts.who);
    const channel = opts.channel ?? "pos";
    const inv = await app.inject({
      method: "POST",
      url: "/invoices",
      ...s,
      payload: {
        branchId: BRANCH,
        warehouseId: STORE_WH,
        channel,
        ...(opts.buyerId || opts.withCustomer ? { customerId: opts.buyerId ?? customerId } : {}),
      },
    });
    assert.equal(inv.statusCode, 201, inv.body);
    const invoiceId = inv.json().id as string;

    const line = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/lines`,
      ...s,
      payload: { variationId: opts.variation ?? variationId, qty: opts.qty },
    });
    assert.equal(line.statusCode, 201, line.body);
    const lineId = line.json().lines[0].id as string;

    if (opts.extraVariation) {
      const extra = await app.inject({ method:"POST", url:`/invoices/${invoiceId}/lines`, ...s,
        payload:{variationId:opts.extraVariation,qty:"1"} });
      assert.equal(extra.statusCode,201,extra.body);
    }
    if (opts.previousDay) await sql`UPDATE sales.invoice SET occurred_at=now()-interval '1 day' WHERE id=${invoiceId}::uuid`.execute(handle.db);
    if (opts.shipping) await sql`UPDATE sales.invoice SET shipping_amount=${opts.shipping}::numeric,
      payable_amount=payable_amount+${opts.shipping}::numeric WHERE id=${invoiceId}::uuid`.execute(handle.db);
    if (opts.paid !== "0") {
      const pay = await app.inject({
        method: "POST",
        url: `/invoices/${invoiceId}/payments`,
        ...s,
        payload: { methodCode: opts.method ?? "cash", amount: opts.paid, refNo: opts.refNo },
      });
      assert.equal(pay.statusCode, 201, pay.body);
    }

    if (opts.second) {
      const second=await app.inject({method:"POST",url:`/invoices/${invoiceId}/payments`,...s,payload:opts.second});
      assert.equal(second.statusCode,201,second.body);
    }
    const fin = await app.inject({
      method: "POST",
      url: `/invoices/${invoiceId}/finalize`,
      ...s,
    });
    assert.equal(fin.statusCode, 200, fin.body);
    return { invoiceId, lineId };
  }

  before(async () => {
    disposable = createDisposableDb(DATABASE_URL as string);
    if (!disposable) throw new Error("ساخت دیتابیس یک‌بارمصرف ممکن نشد");
    handle = createDb(disposable.url, 5);
    auth = new AuthService(handle.db);

    const hash = await hashSecret(PASSWORD);
    for (const [username, name, role] of [
      [cashier, "صندوق‌دار مرجوعی", "cashier"],
      [supervisor, "سرپرست مرجوعی", "supervisor"],
      [admin, "مدیر مرجوعی", "admin"],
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

    const prod = await sql<{ id: string }>`
      INSERT INTO catalog.product (code, name_internal)
      VALUES (${`P-${suffix}`}, 'شلوار تست') RETURNING id`.execute(handle.db);
    const v = await sql<{ id: string }>`
      INSERT INTO catalog.variation (product_id, color, size, sku, barcode)
      VALUES (${prod.rows[0]!.id}, 'مشکی', '32', ${`SKU-${suffix}`}, ${`BC-${suffix}`})
      RETURNING id`.execute(handle.db);
    variationId = v.rows[0]!.id;

    await sql`INSERT INTO catalog.price (variation_id, price_list, amount)
              VALUES (${variationId}, 'default', 1000000)`.execute(handle.db);

    await sql`SELECT platform.set_actor(${ids["admin"]}::uuid)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(
                ${variationId}::uuid, ${STORE_WH}::uuid, 200, 'purchase_receipt',
                'test_receipt', '00000000-0000-7000-8000-00000000fa11'::uuid, ${ids["admin"]}::uuid, 400000)`.execute(handle.db);

    const c = await sql<{ id: string }>`
      INSERT INTO sales.customer (mobile_normalized, full_name, credit_limit)
      VALUES (${`0913${suffix.slice(-7)}`}, 'مشتری مرجوعی', 900000000) RETURNING id`
      .execute(handle.db);
    customerId = c.rows[0]!.id;
    await sql`INSERT INTO sales.customer_branch(customer_id,branch_id) VALUES(${customerId}::uuid,${BRANCH}::uuid)`.execute(handle.db);

    app = await buildApp({
      db: handle.db,
      auth,
      config: loadConfig({ ...process.env, NODE_ENV: "test", LOG_LEVEL: "fatal" }),
    });
    await app.ready();

    // شیفت باز برای سرپرست و صندوق‌دار.
    //
    // ⚠️ **دو کشوی باز عمدی است** و یادگارِ دروازهٔ قدیمی نیست: فاکتور
    //    صندوق به شیفتِ خودِ فروشنده می‌چسبد، پس هر دو نفر برای فروش
    //    کشو لازم دارند. ولی بازپرداخت نقدی از **شعبه** کشو می‌گیرد، و
    //    با دو کشوی باز حدس‌زدن ممنوع است — پس هر بازپرداخت نقدیِ این
    //    پرونده `shiftId` را صریح می‌فرستد، همان‌طور که رابط واقعی
    //    می‌فرستد. (`treasury/cash-drawer.ts`)
    for (const who of [supervisor, cashier]) {
      const s = await loginAs(who);
      const r = await app.inject({
        method: "POST",
        url: "/shifts",
        ...s,
        payload: { branchId: BRANCH, openingCash: "10000000" },
      });
      assert.equal(r.statusCode, 201, r.body);
      if (who === supervisor) supervisorShift = (r.json() as { id: string }).id;
    }
  });

  after(async () => {
    await app?.close();
    await handle?.close();
    disposable?.drop();
  });

  function exchangeBody(invoiceId: string, lineId: string, returned = "1", replaced = "1") {
    return { invoiceId, warehouseId: STORE_WH, returnWarehouseId: STORE_WH,
      lines: [{ invoiceLineId: lineId, qty: returned }], replacements: [{ variationId, qty: replaced }], reasonCode: "changed_mind" };
  }
  async function exchangeQuote(body: ReturnType<typeof exchangeBody>, who = supervisor) {
    return app.inject({ method: "POST", url: "/exchanges/quote", ...await loginAs(who), payload: body });
  }
  async function policy(value: string) {
    const s = await loginAs(admin);
    const r = await app.inject({ method: "PATCH", url: "/settings/exchange.debt_policy", ...s,
      payload: { value, reason: "آزمون سیاست تعویض" } });
    assert.equal(r.statusCode, 200, r.body);
  }
  test("Full return approval binds the requester, lines, payout and a single posting",async()=>{
    const sale=await soldInvoice({who:supervisor,qty:"1",paid:"1000000"});
    const cashier=await loginAs(supervisor),reviewer=await loginAs(admin);
    const change=(value:boolean)=>app.inject({method:"PATCH",url:"/settings/return.full_review",...reviewer,payload:{value,reason:"آزمون تأیید ابطال کامل"}});
    const enabled=await change(true);assert.equal(enabled.statusCode,200,enabled.body);
    const key=randomUUID();
    const body={invoiceId:sale.invoiceId,reasonCode:"changed_mind",refundMethod:"cash",refundAmount:"1000000",shiftId:supervisorShift,confirmed:true,lines:[{invoiceLineId:sale.lineId,qty:"1"}]};
    const post=(payload=body)=>app.inject({method:"POST",url:"/returns/commit",...cashier,headers:{...cashier.headers,"idempotency-key":key},payload});
    try {
      const first=await post();assert.equal(first.statusCode,409,first.body);assert.equal(first.json().error.code,"approval_pending");
      assert.equal((await post()).json().error.code,"approval_pending");
      const list=await app.inject({method:"GET",url:"/return-approvals?branchId="+BRANCH,...reviewer});assert.equal(list.statusCode,200,list.body);
      const id=list.json().items[0].id;
      const decide=(who:typeof reviewer)=>app.inject({method:"POST",url:"/return-approvals/"+id+"/decision",...who,payload:{decision:"approved",reason:"بررسی مبلغ و کالا"}});
      assert.equal((await decide(cashier)).statusCode,403);
      const accept=await decide(reviewer);assert.equal(accept.statusCode,200,accept.body);
      assert.equal((await post({...body,reasonCode:"other"})).statusCode>=400,true);
      const done=await post();assert.equal(done.statusCode,200,done.body);
      assert.equal((await post()).json().id,done.json().id);
    } finally{await change(false);}
  });
  test("نمایش فاکتور همکار با مجوز مستقل و امکان لغو آن",async()=>{
    const sale=await soldInvoice({who:supervisor,withCustomer:true,qty:"1",paid:"1000000"});
    const auth=await loginAs(cashier);
    async function visible(){
      const listing=await app.inject({method:"GET",url:`/invoices?branchId=${BRANCH}`,...auth});
      assert.equal(listing.statusCode,200,listing.body);
      const overview=await app.inject({method:"GET",url:`/invoices/${sale.invoiceId}/overview`,...auth});
      return [listing.json().rows.some((row:{id:string})=>row.id===sale.invoiceId),overview.statusCode];
    }
    const manager=await loginAs(admin);
    const set=async (allowed:boolean)=>{
      const result=await app.inject({method:"PUT",url:"/permission-rules/cashier/invoice.view_branch",...manager,
        payload:{allowed,maxAmount:null,maxPercent:null,needsApprovalFrom:null,reason:"آزمون دسترسی فاکتور همکار"}});
      assert.equal(result.statusCode,200,result.body);
    };
    assert.deepEqual(await visible(),[false,403]);
    try {
      await set(true);
      assert.deepEqual(await visible(),[true,200]);
    } finally {await set(false);}
    assert.deepEqual(await visible(),[false,403]);
  });

  test("CRM scopes contacts, retries and monthly ratings to authorized humans",async()=>{
    const manager=await loginAs(admin), agent=await loginAs(cashier);
    const sale=await soldInvoice({who:supervisor,withCustomer:true,qty:"1",paid:"1000000"});
    const call=(payload:Record<string,unknown>,auth=manager)=>app.inject({method:"POST",url:"/crm",...auth,payload:{branchId:BRANCH,...payload}});
    const grant=async(allowed:boolean)=>{
      const result=await app.inject({method:"PUT",url:"/permission-rules/cashier/crm.followup",...manager,
        payload:{allowed,maxAmount:null,maxPercent:null,needsApprovalFrom:null,reason:"آزمون مجوز تماس پس از فروش"}});
      assert.equal(result.statusCode,200,result.body);
    };
    const detail={action:"detail",invoiceId:sale.invoiceId};
    assert.equal((await call(detail,agent)).statusCode,403);
    try {
      await grant(true);
      const policy={action:"policy",delay:0,agent:ids.cashier};
      assert.equal((await call(policy,agent)).statusCode,403);
      const set=await call(policy);assert.equal(set.statusCode,200,set.body);
      const list={action:"list",view:"today",channel:"all",search:"",offset:0};
      const queue=await call(list,agent);
      assert.equal(queue.statusCode,200,queue.body);
      assert.ok(queue.json().rows.some((r:{id:string})=>r.id===sale.invoiceId));
      assert.equal((await call({...detail,branchId:randomUUID()},agent)).statusCode,403);
      const read=await call(detail,agent);
      assert.equal(read.statusCode,200,read.body);
      assert.ok(read.json().mobile && read.json().products.length===1);
      const follow={...detail,action:"call",version:0,note:"پیگیری",score:null,outcome:"retry",next:queue.json().today};
      assert.equal((await call(follow,agent)).statusCode,422);
      const retry=await call({...follow,next:"2099-01-01"},agent);assert.equal(retry.statusCode,200,retry.body);
      const done={...follow,next:null,version:1,outcome:"done",score:5};
      const pair=await Promise.all([call(done,agent),call(done,agent)]);
      assert.deepEqual(pair.map(r=>r.statusCode).sort(),[200,409]);
      const month={action:"month",ago:0};
      assert.equal((await call(month,agent)).statusCode,403);
      const report=await call(month);assert.equal(report.statusCode,200,report.body);
      assert.equal(report.json().scores[0].points,5);
      assert.equal((await call({...month,ago:1})).json().scores.length,0);
      assert.equal((await call(detail)).json().history.length,2);

      // All names are identical. The oldest customer has two orders on the page boundary.
      const name = "مشتری آزمون صفحه بندی";
      const issued = new Set<string>();
      const pairIds: string[] = [];
      for (let i=0; i<26; i++) {
        const mobile = "09920001" + String(i).padStart(3,"0");
        const customer = await sql<{id:string}>`INSERT INTO sales.customer(mobile_normalized,full_name,credit_limit)
          VALUES (${mobile},${name},900000000) RETURNING id`.execute(handle.db);
        const buyerId=customer.rows[0]!.id;
        await sql`INSERT INTO sales.customer_branch(customer_id,branch_id)
          VALUES(${buyerId}::uuid,${BRANCH}::uuid)`.execute(handle.db);
        for (let k=0; k<(i===0?2:1); k++) {
          const sold=await soldInvoice({who:supervisor,buyerId,qty:"1",paid:"1000000"});
          issued.add(sold.invoiceId);
          if (!i) pairIds.push(sold.invoiceId);
        }
      }
      const pages=await Promise.all([0,25].map(async offset=>{
        const reply=await call({...list,search:name,offset},agent);
        assert.equal(reply.statusCode,200,reply.body);
        const page=reply.json<{matches:number; invoices:number; rows:{id:string;groupKey:string}[]}>();
        assert.equal(page.matches,26);
        assert.equal(page.invoices,27);
        assert.equal(new Set(page.rows.map(r=>r.groupKey)).size,offset ? 1 : 25);
        return page.rows;
      }));
      assert.deepEqual(new Set(pages.flat().map(r=>r.id)),issued);
      assert.ok(pages.some(rows=>pairIds.every(id=>rows.some(r=>r.id===id))));
      assert.equal(new Set(pages.flat().map(r=>r.groupKey)).size,26);
    } finally {await grant(false);}
    assert.equal((await call(detail,agent)).statusCode,403);
  });

  test("اعتبار برگشت بدون بازپرداخت بین سایت و صندوق و اینستاگرام مشترک است",async()=>{
    const seller=await loginAs(supervisor),manager=await loginAs(admin);
    const available=async()=> BigInt((await sql<{v:string}>`SELECT sales.spendable_credit(${customerId}::uuid)::text v`.execute(handle.db)).rows[0]!.v);
    const start=await available();
    const receipts=async()=>BigInt((await sql<{sum:string}>`SELECT coalesce(sum(received),0)::text AS sum FROM
      sales.dashboard_events(${BRANCH}::uuid,platform.business_date(),platform.business_date())`.execute(handle.db)).rows[0]!.sum);
    const initial=await receipts();
    const sale=await soldInvoice({who:supervisor,withCustomer:true,qty:"3",paid:"3000000"});
    const ret=await app.inject({method:"POST",url:"/returns/commit",...seller,
      headers:{...seller.headers,"idempotency-key":randomUUID()},payload:{invoiceId:sale.invoiceId,confirmed:true,
        reasonCode:"changed_mind",refundAmount:"0",shiftId:supervisorShift,lines:[{invoiceLineId:sale.lineId,qty:"3"}]}});
    assert.equal(ret.statusCode,200,ret.body);
    assert.equal(await available(),start+3000000n);
    const manage=(payload:Record<string,unknown>)=>app.inject({method:"POST",url:`/customers/${customerId}/web-credit`,...manager,payload});
    const reserve={action:"reserve",externalId:"456789",amount:"750000",total:"1000000",transferRef:randomUUID(),branchId:BRANCH};
    const provisional=await manage({...reserve,externalId:"456788"});
    assert.equal(provisional.statusCode,200,provisional.body);
    const cancel={action:"cancel",branchId:BRANCH,reservationId:provisional.json().holds[0].id};
    assert.equal((await manage(cancel)).statusCode,200);
    assert.equal((await manage(cancel)).statusCode,409);
    assert.equal(await available(),start+3000000n);
    const held=await manage(reserve);
    assert.equal(held.statusCode,200,held.body);
    assert.equal((await manage(reserve)).statusCode,409);
    assert.equal((await manage({...reserve,externalId:"456790"})).statusCode,409);
    assert.equal(await available(),start+2250000n);
    const key=newApiKey();
    const web=await handle.db.insertInto("identity.app_user").values({username:"api:credit:"+suffix,full_name:"سایت",
      password_hash:null,pin_hash:null,mobile:null,totp_secret:null,is_active:false}).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({user_id:web.id,role_code:"web",branch_id:BRANCH}).execute();
    await handle.db.insertInto("identity.api_client").values({user_id:web.id,name:"credit",key_hash:hashApiKey(key),
      created_by:ids["admin"]!,note:null,last_used_at:null}).execute();
    const order=(mobile:string)=>app.inject({method:"POST",url:"/web/credit-orders",headers:{authorization:`Bearer ${key}`},payload:{
      externalId:reserve.externalId,customerMobile:mobile,branchId:BRANCH,warehouseId:STORE_WH,
      lines:[{sku:`SKU-${suffix}`,qty:"1",unitPrice:"1000000"}],paymentMethod:"store_credit",shippingAmount:"0",
      paidAmount:"1000000",siteTotals:{tax:"0",total:"1000000"}}});
    const denied=await order("09120002222");
    assert.equal(denied.statusCode,409,denied.body);
    for(const status of [201,200]){
      const done=await order(`0913${suffix.slice(-7)}`);
      assert.equal(done.statusCode,status,done.body);
      assert.equal(await available(),start+2250000n);
    }
    assert.equal((await manage({...reserve,externalId:"456791"})).statusCode,409);
    const proof=await sql`SELECT p.method_code,p.amount::text FROM treasury.payment p JOIN sales.web_credit_use a ON a.invoice_id=p.invoice_id
      WHERE a.customer_id=${customerId}::uuid ORDER BY p.amount`.execute(handle.db);
    assert.deepEqual(proof.rows,[{method_code:"transfer",amount:"250000"},{method_code:"points",amount:"750000"}]);
    await soldInvoice({who:supervisor,withCustomer:true,method:"points",qty:"1",paid:"1000000"});
    await soldInvoice({who:admin,channel:"instagram",withCustomer:true,method:"points",qty:"1",paid:"1000000"});
    assert.equal(await available(),start+250000n);
    assert.equal(await receipts(),initial+3250000n);
    const reconciliation=await sql<{split:string;mix:string}>`SELECT
      (SELECT received_amount::text FROM sales.daily_received_split(${BRANCH}::uuid,platform.business_date())) AS split,
      (SELECT sum(net_amount)::text FROM sales.dashboard_payment_mix(${BRANCH}::uuid,platform.business_date(),platform.business_date())) AS mix`.execute(handle.db);
    assert.deepEqual(reconciliation.rows,[{split:String(initial+3250000n),mix:String(initial+3250000n)}]);
    // Post all involved periods in an isolated transaction. Roll back so later
    // tests can continue to use these open shifts and business days.
    const rollback=new Error("fixture-only posting");
    await assert.rejects(handle.db.transaction().execute(async trx=>{
      const batches=await sql<{id:string}>`SELECT DISTINCT i.posting_batch_id id FROM sales.invoice i
        JOIN treasury.payment p ON p.invoice_id=i.id AND p.method_code='points'
        WHERE i.customer_id=${customerId}::uuid`.execute(trx);
      assert.equal(batches.rows.length,3);
      for(const row of batches.rows){
        for(let i=0;i<2;i++) await sql`SELECT * FROM sales.post_batch(${row.id}::uuid,${ids["admin"]}::uuid)`.execute(trx);
      }
      const posted=await sql<{amount:string}>`SELECT sales.spendable_credit(${customerId}::uuid)::text amount`.execute(trx);
      assert.equal(BigInt(posted.rows[0]!.amount),start+250000n);
      const unbalanced=await sql`SELECT entry_id FROM ledger.journal_line GROUP BY entry_id HAVING sum(debit)<>sum(credit)`.execute(trx);
      assert.deepEqual(unbalanced.rows,[]);
      throw rollback;
    }),error=>error===rollback);
    const races=await Promise.all(["456791","456792"].map(externalId=>manage({...reserve,externalId,transferRef:randomUUID(),amount:"250000"})));
    assert.deepEqual(races.map(r=>r.statusCode).sort(),[200,409]);
    const winner=races.find(r=>r.statusCode===200)!;
    assert.equal((await manage({...cancel,reservationId:winner.json().holds[0].id})).statusCode,200);
    const excess=await manage({...reserve,externalId:"456790",transferRef:randomUUID(),amount:"1000000"});
    assert.equal(excess.statusCode,409,excess.body);
    const mobile=`0913${suffix.slice(-7)}`;
    const site=(payload:Record<string,unknown>)=>app.inject({method:"POST",url:"/web/store-credit",
      headers:{authorization:`Bearer ${key}`},payload:{mobile,branchId:BRANCH,...payload}});
    const balance=await site({action:"balance"});
    assert.equal(balance.statusCode,200,balance.body);
    assert.equal(balance.json().available,String(start+250000n));
    assert.equal((await site({action:"balance",mobile:"09120002222"})).json().available,"0");
    const booking={action:"reserve",externalId:"459000",amount:"250000",total:"1000000"};
    const r=await site(booking);
    assert.equal(r.statusCode,200,r.body);
    assert.equal((await site(booking)).json().hold,r.json().hold);
    const bypass=await app.inject({method:"POST",url:"/web/orders",headers:{authorization:`Bearer ${key}`},
      payload:{externalId:booking.externalId,customerMobile:mobile,branchId:BRANCH,warehouseId:STORE_WH,
        lines:[{sku:`SKU-${suffix}`,qty:"1",unitPrice:"1000000"}],paymentMethod:"gateway",paymentRef:randomUUID(),
        shippingAmount:"0",paidAmount:"1000000",siteTotals:{tax:"0",total:"1000000"}}});
    assert.equal(bypass.statusCode,409,bypass.body);
    assert.match(bypass.body,/credit_checkout_pending/);
    assert.equal((await site({...booking,externalId:"459001"})).statusCode,409);
    assert.equal((await site({action:"cancel",externalId:booking.externalId,hold:r.json().hold})).statusCode,200);
    assert.equal(await available(),start+250000n);
    const apply=async(externalId:string,amount:string,full:boolean)=>{
      const held=await site({...booking,externalId,amount});
      assert.equal(held.statusCode,200,held.body);
      const send=(hold:string,reference?:string)=>app.inject({method:"POST",url:"/web/credit-orders",
        headers:{authorization:`Bearer ${key}`},payload:{externalId,customerMobile:mobile,branchId:BRANCH,warehouseId:STORE_WH,
        lines:[{sku:`SKU-${suffix}`,qty:"1",unitPrice:"1000000"}],paymentMethod:"store_credit",shippingAmount:"0",
        checkoutHold:hold,paymentRef:reference,paidAmount:"1000000",siteTotals:{tax:"0",total:"1000000"}}});
      const ref=full?undefined:randomUUID();
      assert.equal((await send(randomUUID(),ref)).statusCode,409);
      if(!full)assert.equal((await send(held.json().hold)).statusCode,422);
      const done=await send(held.json().hold,ref);
      assert.equal(done.statusCode,201,done.body);
      assert.equal((await send(held.json().hold,ref)).statusCode,200);
      assert.equal((await site({action:"cancel",externalId,hold:held.json().hold})).statusCode,409);
      const payments=(await sql`SELECT method_code,amount::text FROM treasury.payment
        WHERE invoice_id=${done.json().invoiceId}::uuid ORDER BY method_code`.execute(handle.db)).rows;
      assert.deepEqual(payments,[...(full?[]:[{method_code:"gateway",amount:"750000"}]),{method_code:"points",amount}]);
    };
    await apply("459002","250000",false);
    assert.equal(await available(),start);
    const second=await soldInvoice({who:supervisor,withCustomer:true,qty:"1",paid:"1000000"});
    const again=await app.inject({method:"POST",url:"/returns/commit",...seller,
      headers:{...seller.headers,"idempotency-key":randomUUID()},payload:{invoiceId:second.invoiceId,confirmed:true,
        reasonCode:"changed_mind",refundAmount:"0",shiftId:supervisorShift,lines:[{invoiceLineId:second.lineId,qty:"1"}]}});
    assert.equal(again.statusCode,200,again.body);
    await apply("459003","1000000",true);
    assert.equal(await available(),start);
  });

  test("برگشت سایز قبلی، انتظار برای رسید سایز آخر، فروش با اختلاف کارت‌خوان",async()=>{
    const auth=await loginAs(supervisor);
    const sale=await soldInvoice({who:supervisor,withCustomer:true,previousDay:true,qty:"1",paid:"1000000"});
    const replacement=(await sql<{id:string}>`INSERT INTO catalog.variation(product_id,color,size,sku)
      SELECT product_id,color,'L',sku||'-L' FROM catalog.variation WHERE id=${variationId}::uuid RETURNING id`.execute(handle.db)).rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${replacement}::uuid,'default',1200000)`.execute(handle.db);
    const request=(payload:Record<string,unknown>)=>app.inject({method:"POST",url:"/open-exchanges",...auth,
      headers:{...auth.headers,"idempotency-key":randomUUID()},payload:{invoiceId:sale.invoiceId,confirmed:true,...payload}});
    const start=await request({...exchangeBody(sale.invoiceId,sale.lineId),action:"open",reasonNote:"منتظر سایز L"});
    assert.equal(start.statusCode,200,start.body);
    const id=start.json().id;
    const issue={id,version:1,action:"issue",variationId:replacement};
    assert.equal((await request(issue)).statusCode,409);
    await sql`SELECT inventory.apply_movement(${replacement}::uuid,${STORE_WH}::uuid,1,'purchase_receipt','test_receipt',
      ${randomUUID()}::uuid,${ids["admin"]}::uuid,500000)`.execute(handle.db);
    const delivery=await request(issue);
    assert.equal(delivery.statusCode,200,delivery.body);
    assert.equal((await request({...issue,version:2})).statusCode,409);
    const close={id,version:2,action:"close",method:"card",difference:"200000"};
    assert.equal((await request(close)).statusCode,409);
    const posted=await request({...close,reference:"12345678"});
    assert.equal(posted.statusCode,200,posted.body);
    const result=await sql`SELECT e.receipt_root_id AS root,e.collect_amount::text AS received,
      b.on_hand::int AS stock,e.replacement_value::text AS total,p.method_code AS method
      FROM sales.open_exchange c JOIN sales.exchange e ON e.return_id=c.return_id
      JOIN treasury.payment p ON p.invoice_id=e.replacement_invoice_id
      JOIN inventory.stock_balance b ON b.warehouse_id=c.warehouse_id AND b.variation_id=${replacement}::uuid
      WHERE c.id=${id}::uuid`.execute(handle.db);
    assert.deepEqual(result.rows,[{root:sale.invoiceId,received:"200000",stock:0,total:"1200000",method:"card"}]);
  });

  for(const channel of ["web","instagram"] as const) test(`تعویض چندروزه ${channel} و بازپرداخت غیرنقدی`,async()=>{
    const auth=await loginAs(supervisor);
    const sale=await soldInvoice({who:channel==="instagram"?admin:supervisor,withCustomer:true,channel,qty:"2",paid:"2000000",
      method:channel==="web"?"gateway":"transfer",refNo:randomUUID(),previousDay:true});
    const request=(payload:Record<string,unknown>,key=randomUUID())=>app.inject({method:"POST",url:"/open-exchanges",remoteAddress:"127.0.0.23",...auth,
      headers:{...auth.headers,"idempotency-key":key},payload:{invoiceId:sale.invoiceId,confirmed:true,...payload}});
    const balance=async()=> (await sql`SELECT sales.spendable_credit(${customerId}::uuid)::text credit,
      sales.shift_expected_cash(${supervisorShift}::uuid)::text cash`.execute(handle.db)).rows[0];
    const before=await balance();
    // Only the disposable fixture moves the clock, before the return and journal are inserted.
    const fixture = createDb(disposable!.ownerUrl, 1);
    const opened = await (async () => {
      try {
        await sql`CREATE FUNCTION sales.fixture_yesterday() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN NEW.occurred_at:=now()-interval '1 day'; RETURN NEW; END $$`.execute(fixture.db);
        await sql`CREATE TRIGGER fixture_before BEFORE INSERT ON sales.sale_return
          FOR EACH ROW EXECUTE FUNCTION sales.fixture_yesterday()`.execute(fixture.db);
        return await request({...exchangeBody(sale.invoiceId,sale.lineId,"2"),action:"open",reasonNote:"تعویض چندروزه"});
      } finally {
        try {
          await sql`DROP TRIGGER IF EXISTS fixture_before ON sales.sale_return`.execute(fixture.db);
          await sql`DROP FUNCTION IF EXISTS sales.fixture_yesterday()`.execute(fixture.db);
        } finally {
          await fixture.close();
        }
      }
    })();
    assert.equal(opened.statusCode,200,opened.body);
    const id=opened.json().id as string;
    assert.deepEqual(await balance(),before);
    const issued=await request({id,action:"issue",version:1,variationId});
    assert.equal(issued.statusCode,200,issued.body);
    const events=async()=> (await sql`SELECT a.channel,a.kind,a.net::text,a.cost::text,
        (platform.business_date(a.occurred_at)-platform.business_date()) d
      FROM sales.report_events(platform.business_date()-1,platform.business_date(),${BRANCH}::uuid) a
      JOIN sales.open_exchange c ON c.id=${id}::uuid LEFT JOIN sales.exchange e ON e.return_id=c.return_id
      WHERE a.return_id=c.return_id OR a.invoice_id=e.replacement_invoice_id ORDER BY d`.execute(handle.db)).rows;
    const dayOne={channel,kind:"return",net:"-2000000",cost:"-800000",d:-1};
    assert.deepEqual(await events(),[dayOne]);
    const dashboard=async(offset:number)=> (await sql`SELECT d.sales_amount::text sales,d.profit_amount::text profit,
      d.received_amount::text receipts FROM sales.dashboard_channel_activity(${BRANCH}::uuid,platform.business_date()+${offset}::int) d
        WHERE channel=${channel}`.execute(handle.db)).rows[0];
    const yesterday=await dashboard(-1);
    const today=await dashboard(0) as {sales:string;profit:string;receipts:string};
    const stock=async()=>Number((await sql<{qty:string}>`SELECT on_hand::text qty FROM inventory.stock_balance
      WHERE variation_id=${variationId}::uuid AND warehouse_id=${STORE_WH}::uuid`.execute(handle.db)).rows[0]!.qty);
    const duringLoan=await stock();
    const close={action:"close",id,version:2,method:channel==="web"?"transfer":"card",difference:"-1000000"};
    assert.equal((await request(close)).statusCode,409);
    const key=randomUUID(),reference=randomUUID();
    for(let i=0;i<2;i++){
      const closed=await request({...close,reference},key);
      assert.equal(closed.statusCode,200,closed.body);
    }
    assert.deepEqual(await events(),[dayOne,{channel,kind:"exchange",net:"1000000",cost:"400000",d:0}]);
    assert.deepEqual(await balance(),before);
    assert.deepEqual(await dashboard(-1),yesterday);
    assert.deepEqual(await dashboard(0),{sales:String(BigInt(today.sales)+1000000n),profit:String(BigInt(today.profit)+600000n),
      receipts:String(BigInt(today.receipts)-1000000n)});
    assert.equal(await stock(),duringLoan);
    const proof=await sql`SELECT p.method_code,p.ref_no,l.account_code,l.credit::text FROM sales.open_exchange c
      JOIN treasury.payment p ON p.id=c.refund_id JOIN ledger.journal_line l ON l.entry_id=c.adjustment_id
      WHERE c.id=${id}::uuid AND l.account_code LIKE '11%'`.execute(handle.db);
    assert.deepEqual(proof.rows,[{method_code:close.method,ref_no:reference,account_code:channel==="web"?"1105":"1103",credit:"1000000"}]);
  });

  test("تعویض باز با دو تحویل، بازپس‌گیری، تسویه و تکرار امن", async () => {
    const auth=await loginAs(supervisor);
    const stock=async()=>Number((await sql<{qty:string}>`SELECT on_hand::text qty FROM inventory.stock_balance
      WHERE warehouse_id=${STORE_WH}::uuid AND variation_id=${variationId}::uuid`.execute(handle.db)).rows[0]!.qty);
    const drawer=async()=>BigInt((await sql<{v:string}>`SELECT sales.shift_expected_cash(${supervisorShift}::uuid)::text v`.execute(handle.db)).rows[0]!.v);
    for(const [count,original] of [[2,1],[1,1],[0,1],[1,2]] as const){
      const sale=await soldInvoice({who:supervisor,withCustomer:true,qty:String(original),paid:String(original*1000000)});
      const start=await stock();
      const beforeCash=await drawer();
      const request=(payload:Record<string,unknown>,key=randomUUID())=>app.inject({method:"POST",url:"/open-exchanges",...auth,
        headers:{...auth.headers,"idempotency-key":key},payload:{invoiceId:sale.invoiceId,confirmed:true,...payload}});
      const open={...exchangeBody(sale.invoiceId,sale.lineId,String(original)),action:"open",reasonNote:"تعویض باز"};
      const created=await request(open);
      assert.equal(created.statusCode,200,created.body);
      const id=created.json().id as string;
      assert.equal(await stock(),start+original);
      const listing=await app.inject({method:"GET",url:`/invoices?branchId=${BRANCH}`,...auth});
      assert.equal(listing.json().rows.find((r:{id:string})=>r.id===sale.invoiceId).pendingExchangeId,id);
      const unauthorized=await app.inject({method:"GET",url:`/open-exchanges?branchId=${BRANCH}`,...await loginAs(cashier)});
      assert.equal(unauthorized.statusCode,200,unauthorized.body);
      assert.equal(unauthorized.json().cases.length,0);
      const issue={id,action:"issue",version:1,variationId};
      const deliveries=await Promise.all([request(issue),request(issue)]);
      assert.deepEqual(deliveries.map(r=>r.statusCode).sort(),[200,409],deliveries.map(r=>r.body).join());
      assert.equal(await stock(),start+original-1);
      const list=await app.inject({method:"GET",url:`/open-exchanges?branchId=${BRANCH}`,...auth});
      assert.equal(list.statusCode,200,list.body);
      const item=list.json().cases.find((c:{id:string})=>c.id===id).items[0];
      let version=2;
      if(count!==1){
        const change=await request(count===2?{...issue,version}:{id,action:"takeBack",loanId:item.id,version});
        assert.equal(change.statusCode,200,change.body);
        version++;
      }
      assert.equal(await drawer(),beforeCash);
      const outstanding=await sql`SELECT e.id FROM sales.exchange e JOIN sales.open_exchange c ON c.return_id=e.return_id WHERE c.id=${id}::uuid`.execute(handle.db);
      assert.equal(outstanding.rows.length,0);
      const close={action:"close",id,version,method:"cash",difference:String((count-original)*1000000)};
      assert.equal((await request({...close,difference:"1"})).statusCode,409);
      const key=randomUUID();
      const posted=await request(close,key);
      assert.equal(posted.statusCode,200,posted.body);
      const status=await app.inject({method:"GET",url:`/open-exchanges/status/${key}`,...auth});
      assert.equal(status.json().id,id);
      assert.equal((await request(close,key)).json().replayed,true);
      assert.equal(await stock(),start+original-count);
      assert.equal(await drawer(),beforeCash+BigInt(close.difference));
      const receipt=await sql`SELECT payable::text,received::text,due::text FROM sales.exchanged_receipt_totals(${sale.invoiceId}::uuid)`.execute(handle.db);
      assert.deepEqual(receipt.rows[0],{payable:String(count*1000000),received:String(count*1000000),due:"0"});
      const today=await app.inject({method:"GET",url:"/returns/today",...auth});
      assert.equal(today.statusCode,200,today.body);
      const current=today.json().returns.find((r:{pendingCase:string})=>r.pendingCase===id);
      assert.equal(current?.refundAmount,count>=original?"0":"1000000");
      const credit=await sql`SELECT sum(jl.debit-jl.credit)::text AS balance FROM sales.open_exchange c
        JOIN ledger.journal_entry j ON j.id=c.adjustment_id OR (j.ref_type='sale_return' AND j.ref_id=c.return_id)
        JOIN ledger.journal_line jl ON jl.entry_id=j.id AND jl.party_type='customer' WHERE c.id=${id}::uuid`.execute(handle.db);
      assert.deepEqual(credit.rows[0],{balance:"0"});
      const evidence=await sql`SELECT c.closed_at IS NOT NULL AS closed,coalesce(p.amount,0)::text refund,
        coalesce(e.collect_amount,0)::text collected,e.receipt_root_id AS root FROM sales.open_exchange c
        LEFT JOIN treasury.payment p ON p.id=c.refund_id LEFT JOIN sales.exchange e ON e.return_id=c.return_id
        WHERE c.id=${id}::uuid`.execute(handle.db);
      assert.deepEqual(evidence.rows[0],{closed:true,refund:count>=original?"0":"1000000",collected:count===2?"1000000":"0",root:count?sale.invoiceId:null});
    }
  });

  test("تعویض با دلیل تخفیف مستقل روی قلم جایگزین", async () => {
    const sale = await soldInvoice({ who: supervisor, qty: "1", paid: "1000000" });
    const base = exchangeBody(sale.invoiceId, sale.lineId);
    const line = { variationId, qty: "1", discountAmount: "10000" };
    const missing = await exchangeQuote({ ...base, replacements: [line] });
    assert.equal(missing.statusCode, 422, missing.body);
    const adjustmentReason = "تخفیف کالای جایگزین";
    const body = { ...base, replacements: [{ ...line, adjustmentReason }] };
    const quote = await exchangeQuote(body);
    assert.equal(quote.statusCode, 200, quote.body);
    assert.equal(quote.json().refundAmount, "10000");
    const auth = await loginAs(supervisor);
    const posted = await app.inject({ method: "POST", url: "/exchanges", ...auth,
      headers: { ...auth.headers, "idempotency-key": randomUUID() },
      payload: { ...body, token: quote.json().token, confirmed: true, refundMethod: "cash" } });
    assert.equal(posted.statusCode, 200, posted.body);
    const saved = await handle.db.selectFrom("sales.invoice_line").select("discount_reason")
      .where("invoice_id", "=", posted.json().replacementInvoiceId).executeTakeFirstOrThrow();
    assert.equal(saved.discount_reason, adjustmentReason);
  });

  test("ابطال پس از مرجوعی جزئی فقط ماندهٔ کالا و وجه را یک بار برمی‌گرداند", async () => {
    const sale = await soldInvoice({who: supervisor, qty:"2", paid:"2000000"});
    const auth = await loginAs(supervisor);
    const request = (qty:string,amount:string,full:boolean,key=randomUUID()) => app.inject({
      method:"POST",url:"/returns/commit",...auth,headers:{...auth.headers,"idempotency-key":key},
      payload:{invoiceId:sale.invoiceId,reasonCode:"changed_mind",refundMethod:"cash",refundAmount:amount,
        shiftId:supervisorShift,confirmed:true,...(full && {fullCancellation:true}),lines:[{invoiceLineId:sale.lineId,qty}]}
    });
    const stale=await request("1","1000000",true);
    assert.equal(stale.statusCode,409,stale.body);
    const partial=await request("1","1000000",false);
    assert.equal(partial.statusCode,200,partial.body);
    const key=randomUUID();
    const [a,b]=await Promise.all([request("1","1000000",true,key),request("1","1000000",true,key)]);
    assert.equal(a.statusCode,200,a.body);assert.equal(b.statusCode,200,b.body);assert.equal(a.json().id,b.json().id);
    const totals=await sql<{count:number;refund:string;status:string}>`SELECT count(*)::int AS count,sum(r.refund_amount)::text AS refund,
      (SELECT status FROM sales.invoice WHERE id=${sale.invoiceId}::uuid) AS status FROM sales.sale_return r
      WHERE r.invoice_id=${sale.invoiceId}::uuid AND r.status='posted'`.execute(handle.db);
    assert.deepEqual(totals.rows[0],{count:2,refund:"2000000",status:"returned"});
  });
  test("اصلاح کالای نزد مشتری فقط اختلاف وجه و تعداد را جابه‌جا می‌کند", async () => {
    const auth = await loginAs(supervisor);
    for (const [oldQty,newQty] of [[1,1],[1,2],[2,1]] as const) {
      const sold = await soldInvoice({who:supervisor,qty:String(oldQty),paid:String(oldQty*1000000)});
      const body = {...exchangeBody(sold.invoiceId,sold.lineId,String(oldQty),String(newQty)), reasonNote:"اصلاح قیمت تأییدشده",
        replacements:[{variationId, qty:String(newQty), retainLineId:sold.lineId, unitPrice:"1010000"}]};
      const quote = await exchangeQuote(body);
      assert.equal(quote.statusCode,200,quote.body);
      const post = await app.inject({method:"POST",url:"/exchanges",...auth,headers:{...auth.headers,"idempotency-key":randomUUID()},
        payload:{...body,token:quote.json().token,confirmed:true,collectMethod:"cash",refundMethod:"cash"}});
      assert.equal(post.statusCode,200,post.body);
      const result = post.json();
      assert.equal(BigInt(result.collectAmount)-BigInt(result.refundAmount), BigInt(newQty)*1010000n-BigInt(oldQty)*1000000n);
      const movements = await sql<{n:number;qty:string}>`SELECT count(*)::int n,coalesce(sum(qty),0)::text qty
        FROM inventory.stock_movement WHERE ref_id IN (${result.returnId}::uuid,${result.replacementInvoiceId}::uuid)`.execute(handle.db);
      assert.equal(movements.rows[0]!.n, oldQty===newQty ? 0 : 1);
      assert.equal(Number(movements.rows[0]!.qty),oldQty-newQty);
      if (oldQty===newQty) {
        const lines = await handle.db.selectFrom("sales.invoice_line").select("cogs_amount")
          .where("invoice_id","in",[sold.invoiceId,result.replacementInvoiceId]).execute();
        assert.equal(lines.length,2);
        assert.equal(lines[0]!.cogs_amount,lines[1]!.cogs_amount);
      }
    }
  });
  test("ابطال کامل کرایهٔ دریافت‌شده را هم در پیشنهاد، خزانه و دفتر برمی‌گرداند", async () => {
    const sold = await soldInvoice({who:supervisor,qty:"1",paid:"1050000",shipping:"50000"});
    const auth = await loginAs(supervisor);
    const lines = [{invoiceLineId:sold.lineId,qty:"1"}];
    const preview = await app.inject({method:"POST",url:`/invoices/${sold.invoiceId}/return-account`,...auth,payload:{lines,fullCancellation:true}});
    assert.equal(preview.statusCode,200,preview.body);
    assert.equal(preview.json().suggestedRefund,"1050000");
    const post = await app.inject({method:"POST",url:"/returns/commit",...auth,headers:{...auth.headers,"idempotency-key":randomUUID()},
      payload:{invoiceId:sold.invoiceId,reasonCode:"changed_mind",refundMethod:"cash",refundAmount:"1050000",
        lines,shiftId:supervisorShift,fullCancellation:true,confirmed:true}});
    assert.equal(post.statusCode,200,post.body);
    const result = await sql<{shipping:string;paid:string}>`SELECT r.shipping_amount::text shipping,p.amount::text paid
      FROM sales.sale_return r JOIN treasury.payment p ON p.return_id=r.id WHERE r.id=${post.json().id}::uuid`.execute(handle.db);
    assert.deepEqual(result.rows,[{shipping:"50000",paid:"1050000"}]);
  });
  test("ترکیب کارت و نقد، مابه‌التفاوت، مجوز، تراز دفتر و بازپخش",async()=>{
    const sale=await soldInvoice({who:supervisor,qty:"10",paid:"4000000",second:{methodCode:"card",amount:"6000000",refNo:"card-in-split"}});
    const session=await loginAs(supervisor);
    const lines=[{invoiceLineId:sale.lineId,qty:"5"}];
    const preview=async(qty:string)=>{
      const r=await app.inject({method:"POST",url:`/invoices/${sale.invoiceId}/return-account`,...session,
        payload:{lines:[{invoiceLineId:sale.lineId,qty}]}});
      assert.equal(r.statusCode,200,r.body); return r.json().splitPlan as {basis:string;legs:Array<{sourceId:string;method:string;amount:string}>};
    };
    const amounts=(plan:Awaited<ReturnType<typeof preview>>)=>Object.fromEntries(plan.legs.map(l=>[l.method,l.amount]));
    assert.deepEqual(amounts(await preview("10")),{cash:"4000000",card:"6000000"});
    const plan=await preview("5");
    assert.deepEqual(amounts(plan),{cash:"2000000",card:"3000000"});
    const legs=plan.legs.map(l=>({sourceId:l.sourceId,method:l.method,amount:l.method==="cash"?"1000000":"4000000",
      ...(l.method==="card" && {reference:"card-refund-1"})}));
    const base={invoiceId:sale.invoiceId,reasonCode:"changed_mind",confirmed:true,refundAmount:"5000000",shiftId:supervisorShift,
      lines,splitRefund:{basis:plan.basis,legs}};
    const post=(body:unknown,who=session,key=randomUUID())=>app.inject({method:"POST",url:"/returns/commit",...who,
      headers:{...who.headers,"idempotency-key":key},payload:body as object});
    assert.equal((await post(base,await loginAs(cashier))).statusCode,403);
    assert.equal((await post(base)).json().error.code,"payout_reason_required");
    const before=await sql<{v:string}>`SELECT sales.shift_expected_cash(${supervisorShift}::uuid)::text v`.execute(handle.db);
    const key=randomUUID();
    const body={...base,reasonNote:"ترکیب مورد تقاضای مشتری"};
    const result=await post(body,session,key); assert.equal(result.statusCode,200,result.body);
    assert.equal((await post(body,session,key)).json().id,result.json().id);
    assert.equal((await post(body)).json().error.code,"refund_split_changed");
    const after=await sql<{v:string}>`SELECT sales.shift_expected_cash(${supervisorShift}::uuid)::text v`.execute(handle.db);
    assert.equal(BigInt(before.rows[0]!.v)-BigInt(after.rows[0]!.v),1000000n);
    const postings=await sql<{method:string;amount:string;ref:string|null;credited:string}>`
      SELECT p.method_code AS method,p.amount::text,p.ref_no ref,l.credit::text credited
      FROM treasury.payment p JOIN ledger.journal_entry e ON e.ref_id=p.return_id AND e.ref_type='sale_return'
      JOIN ledger.posting_rule pr ON pr.event_type='sale_shift' AND pr.leg=CASE p.method_code WHEN 'cash' THEN 'cash' ELSE 'card_clearing' END
      JOIN ledger.journal_line l ON l.entry_id=e.id AND l.account_code=pr.account_code
      WHERE p.return_id=${result.json().id}::uuid ORDER BY method`.execute(handle.db);
    assert.deepEqual(postings.rows,[{method:"card",amount:"4000000",ref:"card-refund-1",credited:"4000000"},
      {method:"cash",amount:"1000000",ref:null,credited:"1000000"}]);
    const last=await preview("5"); assert.deepEqual(amounts(last),{cash:"3000000",card:"2000000"});
    const defaultBody={...base,fullCancellation:true,splitRefund:{basis:last.basis,
      legs:last.legs.map(({sourceId,method,amount})=>({sourceId,method,amount,...(method==="card" && {reference:"card-refund-2"})}))}};
    const cancelled=await post(defaultBody); assert.equal(cancelled.statusCode,200,cancelled.body);
  });
  test("برگشت کامل طبق دریافت بدون تغییر دستی، پیگیری بانکی و گردکردن آخرین ریال",async()=>{
    const auth=await loginAs(supervisor);
    const sale=await soldInvoice({who:supervisor,qty:"1",paid:"400000",second:{methodCode:"card",amount:"600000",refNo:"mixed-bank-in"}});
    const lines=[{invoiceLineId:sale.lineId,qty:"1"}];
    const quote=(amount:string,session=auth)=>app.inject({method:"POST",url:`/invoices/${sale.invoiceId}/return-account`,...session,payload:{lines,refundAmount:amount}});
    const tiny=await quote("1"); assert.equal(tiny.statusCode,200,tiny.body);
    assert.deepEqual(Object.fromEntries(tiny.json().splitPlan.legs.map((l:{method:string;amount:string})=>[l.method,l.amount])),{card:"1",cash:"0"});
    const clerk=await quote("1000000",await loginAs(cashier));
    assert.equal(clerk.statusCode,200,clerk.body); assert.equal(clerk.json().splitPlan.canChange,false);
    const q=await quote("1000000");const plan=q.json().splitPlan;assert.equal(plan.canChange,true);
    const legs=plan.legs.map((l:{method:string;sourceId:string;amount:string})=>({method:l.method,sourceId:l.sourceId,amount:l.amount}));
    const body={invoiceId:sale.invoiceId,reasonCode:"changed_mind",confirmed:true,fullCancellation:true,refundAmount:"1000000",shiftId:supervisorShift,lines};
    const post=(parts:typeof legs)=>app.inject({method:"POST",url:"/returns/commit",...auth,headers:{...auth.headers,"idempotency-key":randomUUID()},payload:{...body,splitRefund:{basis:plan.basis,legs:parts}}});
    assert.equal((await post(legs)).json().error.code,"refund_reference_required");
    const r=await post(legs.map((l:{method:string})=>l.method==="card"?{...l,reference:"mixed-bank-out"}:l));
    assert.equal(r.statusCode,200,r.body);
    assert.deepEqual(Object.fromEntries(r.json().payouts.map((l:{method:string;amount:string})=>[l.method,l.amount])),{card:"600000",cash:"400000"});
  });
  test("اختلاف تعویض و فاکتور جایگزین هر دو ترکیب پرداخت واقعی را حفظ می‌کنند",async()=>{
    const auth=await loginAs(supervisor);
    const sale=await soldInvoice({who:supervisor,qty:"2",paid:"800000",second:{methodCode:"card",amount:"1200000",refNo:"exchange-mixed-in"}});
    const input=exchangeBody(sale.invoiceId,sale.lineId,"2","1");
    const q=await exchangeQuote(input); assert.equal(q.statusCode,200,q.body);
    const {splitPlan,token}=q.json();
    const legs=splitPlan.legs.map((l:{method:string;amount:string;sourceId:string})=>({
      method:l.method,amount:l.amount,sourceId:l.sourceId,...(l.method==="card" && {reference:"exchange-mixed-out"})}));
    const r=await app.inject({method:"POST",url:"/exchanges",...auth,headers:{...auth.headers,"idempotency-key":randomUUID()},
      payload:{...input,token,confirmed:true,splitRefund:{basis:splitPlan.basis,legs}}});
    assert.equal(r.statusCode,200,r.body);
    const inv=await app.inject({method:"GET",url:`/invoices/${r.json().replacementInvoiceId}`,...auth});
    const next=await app.inject({method:"POST",url:`/invoices/${r.json().replacementInvoiceId}/return-account`,...auth,
      payload:{lines:[{invoiceLineId:inv.json().lines[0].id,qty:"1"}]}});
    assert.equal(next.statusCode,200,next.body);
    assert.deepEqual(Object.fromEntries(next.json().splitPlan.legs.map((l:{method:string;amount:string})=>[l.method,l.amount])),{cash:"400000",card:"600000"});
  });
  async function publicInvoice(invoiceId: string) {
    const result = await sql<{ token: string }>`SELECT sales.ensure_public_token(${invoiceId}::uuid) token`.execute(handle.db);
    const response = await app.inject({ method: "GET", url: `/i/${result.rows[0]!.token}` });
    assert.equal(response.statusCode, 200, response.body);
    return response.body;
  }

  test("one receipt survives two exchanges and a return of the replacement", async () => {
    const s = await loginAs(supervisor);
    async function variant(code: string, name: string, price: number) {
      const product = await sql<{id:string}>`INSERT INTO catalog.product(code,name_internal)
        VALUES (${code+suffix},${name}) RETURNING id`.execute(handle.db);
      const v = await sql<{id:string}>`INSERT INTO catalog.variation(product_id,sku,size)
        VALUES (${product.rows[0]!.id}::uuid,${code+suffix},'XXL') RETURNING id`.execute(handle.db);
      const id = v.rows[0]!.id;
      await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${id}::uuid,'default',${price})`.execute(handle.db);
      await sql`SELECT inventory.apply_movement(${id}::uuid,${STORE_WH}::uuid,5,'purchase_receipt','fixture',${id}::uuid,${ids["admin"]}::uuid,10000)`.execute(handle.db);
      return id;
    }
    const shirt = await variant("SH","پیراهن نگه‌داشته",500000);
    const coat = await variant("CT","جکت آبی جدید",1200000);
    const coat2 = await variant("C2","جکت سبز جایگزین",1200000);
    const sale = await soldInvoice({who:supervisor,qty:"1",paid:"1500000",extraVariation:shirt,previousDay:true});
    const get = async (url:string) => {
      const res = await app.inject({method:"GET",url,...s});
      assert.equal(res.statusCode,200,res.body); return res.json();
    };
    const number = (await get(`/invoices/${sale.invoiceId}`)).number;
    const counter = async () => (await sql<{n:string}>`SELECT last_value::text n FROM sales.invoice_number_counter`.execute(handle.db)).rows[0]!.n;
    const before = await counter();
    const lookup = async () => {
      const root = await get(`/invoices/lookup?branchId=${BRANCH}&number=${number}`);
      assert.equal(root.id,sale.invoiceId);
      return get(`/invoices/${root.id}/returnable`);
    };
    async function exchange(owner:string,lineId:string,next:string,expected:string) {
      const body = {...exchangeBody(owner,lineId), replacements:[{variationId:next,qty:"1"}]};
      const quote = await exchangeQuote(body);
      assert.equal(quote.statusCode,200,quote.body);
      assert.equal(quote.json().collectAmount,expected);
      const request = {method:"POST" as const,url:"/exchanges",...s,headers:{...s.headers,"idempotency-key":randomUUID()},
        payload:{...body,confirmed:true,token:quote.json().token,...(expected!=="0" && {collectMethod:"cash"})}};
      const sent = await app.inject(request);
      assert.equal(sent.statusCode,200,sent.body);
      assert.equal(sent.json().number,number);
      assert.equal((await app.inject(request)).json().id,sent.json().id);
      return sent.json().replacementInvoiceId as string;
    }
    const first = await exchange(sale.invoiceId,sale.lineId,coat,"200000");
    const source = (await lookup()).receiptSources.find((r:{id:string})=>r.id===first);
    assert.ok(source.items.includes("جکت آبی جدید"));
    const firstLine = (await get(`/invoices/${source.id}/returnable`)).lines[0].invoiceLineId;
    const last = await exchange(source.id,firstLine,coat2,"0");
    const overview = await get(`/invoices/${sale.invoiceId}/overview`);
    assert.deepEqual(overview.invoice.lines.map((l:{variationId:string})=>l.variationId).sort(),[shirt,coat2].sort());
    assert.equal(overview.invoice.payableAmount,"1700000");
    assert.equal(overview.remaining,"0");
    assert.equal(overview.exchangeHistory.length,2);
    const print = await app.inject({method:"GET",url:`/invoices/${sale.invoiceId}/print`,...s});
    assert.equal(print.statusCode,200,print.body);
    assert.match(print.body,/XXL/); assert.match(print.body,/جکت سبز جایگزین/); assert.doesNotMatch(print.body,/جکت آبی جدید/);
    assert.match(await publicInvoice(sale.invoiceId),/پیراهن نگه‌داشته/);
    const postings = await sql<{amount:string;today:boolean}>`SELECT p.amount::text, platform.business_date(p.occurred_at)=platform.business_date(now()) AS today
      FROM treasury.payment p WHERE invoice_id IN (${first}::uuid,${last}::uuid)`.execute(handle.db);
    assert.deepEqual(postings.rows,[{amount:"200000",today:true}]);
    const lastSource = (await lookup()).receiptSources.find((r:{id:string})=>r.id===last);
    const remaining = await get(`/invoices/${lastSource.id}/returnable`);
    const returned = await app.inject({method:"POST",url:"/returns/commit",...s,headers:{...s.headers,"idempotency-key":randomUUID()},
      payload:{invoiceId:lastSource.id,reasonCode:"changed_mind",refundAmount:"1200000",refundMethod:"cash",shiftId:supervisorShift,
        confirmed:true,lines:[{invoiceLineId:remaining.lines[0].invoiceLineId,qty:"1"}]}});
    assert.equal(returned.statusCode,200,returned.body);
    const final = await get(`/invoices/${sale.invoiceId}/overview`);
    assert.equal(final.invoice.payableAmount,"500000");
    assert.deepEqual(final.payments.map((p:{amount:string;direction:string})=>[p.direction,p.amount]),
      [["in","1500000"],["in","200000"],["out","1200000"]]);
    assert.deepEqual(final.invoice.lines.map((l:{variationId:string})=>l.variationId),[shirt]);
    const balances = await sql<{variation:string;qty:string}>`SELECT variation_id AS variation,on_hand::text qty
      FROM inventory.stock_balance WHERE warehouse_id=${STORE_WH}::uuid AND variation_id=ANY(${[shirt,coat,coat2]}::uuid[])`.execute(handle.db);
    assert.deepEqual(Object.fromEntries(balances.rows.map(row=>[row.variation,Number(row.qty)])),{[shirt]:4,[coat]:5,[coat2]:5});
    assert.equal(await counter(),before);
  });

  test("تعویض هم‌قیمت اتمیک، replay هم‌زمان، بازیابی پاسخ و سقف مرجوعی جایگزین", async () => {
    const s = await loginAs(supervisor);
    const sold = await soldInvoice({ who: supervisor, qty: "2", paid: "2000000" });
    const sibling = await sql<{id: string}>`INSERT INTO catalog.variation(product_id,color,size,sku)
      SELECT product_id,color,'34',${`SIZE-34-${suffix}`} FROM catalog.variation WHERE id=${variationId}::uuid RETURNING id`.execute(handle.db);
    const newSize = sibling.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${newSize}::uuid,'default',1000000)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(${newSize}::uuid,${STORE_WH}::uuid,1,'purchase_receipt','test_receipt',${newSize}::uuid,${ids["admin"]}::uuid,400000)`.execute(handle.db);
    const originalStock = await stockOf(STORE_WH);
    const body = { ...exchangeBody(sold.invoiceId, sold.lineId), replacements: [{ variationId: newSize, qty: "1" }] };
    const preview = await exchangeQuote(body);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().collectAmount, "0");
    const key = randomUUID();
    const request = { method: "POST" as const, url: "/exchanges", ...s,
      headers: { ...s.headers, "idempotency-key": key }, payload: { ...body, token: preview.json().token, confirmed: true,
        collectMethod: "cash", refundMethod: "digipay", refundReference: "", refundPaymentId: "" } };
    const [a, b] = await Promise.all([app.inject(request), app.inject(request)]);
    assert.equal(a.statusCode, 200, a.body); assert.equal(b.statusCode, 200, b.body);
    assert.equal(a.json().id, b.json().id);
    const posted = a.json();
    const storedRefund = await handle.db.selectFrom("sales.sale_return")
      .select(["refund_method", "refund_reference", "refund_payment_id"])
      .where("id", "=", posted.returnId).executeTakeFirstOrThrow();
    assert.deepEqual(storedRefund, { refund_method: null, refund_reference: null, refund_payment_id: null });
    const status = await app.inject({ method: "GET", url: `/exchanges/status/${key}`, ...s });
    assert.equal(status.json().id, posted.id);
    const changed = await app.inject({ ...request, payload: { ...request.payload, reasonNote: "بدنه دیگر" } });
    assert.equal(changed.statusCode, 409, changed.body);
    const evidence = await sql<{ payments: string; movements: string; credit: string }>`SELECT
      (SELECT count(*)::text FROM treasury.payment WHERE invoice_id=${posted.replacementInvoiceId}::uuid) payments,
      (SELECT count(*)::text FROM inventory.stock_movement WHERE ref_id IN (${posted.returnId}::uuid,${posted.replacementInvoiceId}::uuid)) movements,
      (SELECT credit_applied::text FROM sales.sale_return WHERE id=${posted.returnId}::uuid) credit`.execute(handle.db);
    assert.deepEqual(evidence.rows[0], { payments: "0", movements: "2", credit: "0" });
    const replacement = await app.inject({ method: "GET", url: `/invoices/${posted.replacementInvoiceId}`, ...s });
    const original = await app.inject({ method: "GET", url: `/invoices/${sold.invoiceId}`, ...s });
    assert.equal(original.statusCode, 200, original.body);
    assert.ok(original.json().number);
    assert.equal(posted.number, original.json().number);
    assert.equal(replacement.json().lines[0].variationId, newSize);
    const siblingStock = await handle.db.selectFrom("inventory.stock_balance").select("on_hand")
      .where("warehouse_id", "=", STORE_WH).where("variation_id", "=", newSize).executeTakeFirstOrThrow();
    assert.equal(Number(siblingStock.on_hand), 0);
    assert.equal(await stockOf(STORE_WH), originalStock + 1);
    assert.equal(replacement.json().settlement.dueAmount, "0");
    const adminSession = await loginAs(admin);
    const listing = await app.inject({method:"GET",url:`/invoices?branchId=${BRANCH}`,...adminSession});
    assert.equal(listing.statusCode,200,listing.body);
    const rows: {id:string; remainingAmount:string; chip:string}[] = listing.json().rows;
    assert.equal(rows.find(row=>row.id===sold.invoiceId)?.chip,"exchanged");
    assert.equal(rows.some(row=>row.id===posted.replacementInvoiceId),false);
    assert.equal(rows.find(row=>row.id===sold.invoiceId)?.remainingAmount,"0");
    const info=await app.inject({method:"GET",url:`/invoices/${posted.replacementInvoiceId}/overview`,...adminSession});
    assert.equal(info.statusCode,200,info.body);
    assert.equal(info.json().remaining,"0");
    assert.equal(info.json().exchangeHistory[0].id,posted.id);
    // از ۱۴۰۵/۰۷/۲۰ رسید چاپی تسویه، پرداخت و مانده را نشان نمی‌دهد (خواستهٔ مالک)؛ حقیقت مالی بالا از API سنجیده شد.
    const receipt = await publicInvoice(posted.replacementInvoiceId);
    assert.doesNotMatch(receipt, /تسویه از تعویض|class="due"|class="paid"/);
    const refund = await app.inject({ method: "POST", url: "/returns/commit", ...s,
      headers: { ...s.headers, "idempotency-key": randomUUID() }, payload: {
        invoiceId: posted.replacementInvoiceId, reasonCode: "changed_mind", refundAmount: "1000000", shiftId: supervisorShift,
        lines: [{ invoiceLineId: replacement.json().lines[0].id, qty: "1" }], confirmed: true } });
    assert.equal(refund.statusCode, 200, refund.body);
    assert.equal(refund.json().creditApplied, "0");
  });

  test("تعویض بدهکار: تنظیم فقط مدیر، unset مسدود و دو سیاست صریح", async () => {
    const s = await loginAs(supervisor);
    const denied = await app.inject({ method: "PATCH", url: "/settings/exchange.debt_policy", ...s,
      payload: { value: "carry_debt", reason: "تغییر غیرمجاز" } });
    assert.equal(denied.statusCode, 403, denied.body);
    // This case exercises debt arithmetic with a 1.2 replacement, not the
    // default whole-item policy. Scope the explicit opt-in to this case only.
    const quantityAdmin = await loginAs(admin);
    const prior = await sql<{ fractional: boolean }>`SELECT
      platform.setting_bool('sales.allow_fractional_qty', false) fractional`.execute(handle.db);
    const setFractional = async (value: boolean) => {
      const response = await app.inject({ method: "PATCH", url: "/settings/sales.allow_fractional_qty",
        ...quantityAdmin, payload: { value } });
      assert.equal(response.statusCode, 200, response.body);
    };
    try {
      await setFractional(true);
      const sold = await soldInvoice({ who: supervisor, qty: "1", paid: "400000", withCustomer: true });
      const body = exchangeBody(sold.invoiceId, sold.lineId, "1", "1.2");
      const unset = await exchangeQuote(body); assert.equal(unset.statusCode, 409, unset.body);
      assert.match(unset.json().error.message, /مدیر باید سیاست بدهی تعویض/,
        "unset must fail for debt policy, not the fractional-quantity guard");
      await policy("debt_first");
      const first = await exchangeQuote(body);
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(first.json().debtApplied, "600000"); assert.equal(first.json().collectAmount, "800000");
      await policy("carry_debt");
      const carry = await exchangeQuote(body);
      assert.equal(carry.statusCode, 200, carry.body);
      assert.equal(carry.json().debtApplied, "0"); assert.equal(carry.json().collectAmount, "200000");
      assert.equal(carry.json().fundedTransfer, "400000");
      const post = await app.inject({ method: "POST", url: "/exchanges", ...s, headers: { ...s.headers, "idempotency-key": randomUUID() },
        payload: { ...body, token: carry.json().token, confirmed: true, collectMethod: "cash" } });
      assert.equal(post.statusCode, 200, post.body);
      const amounts = await sql<{ amount: string }>`SELECT sum(amount)::text amount FROM treasury.payment
        WHERE invoice_id=${post.json().replacementInvoiceId}::uuid AND direction='in'`.execute(handle.db);
      assert.equal(amounts.rows[0]!.amount, "200000", "فقط وجه واقعی اختلاف، بدون پرداخت ناخالص ساختگی");
      const replacementReceipt = await publicInvoice(post.json().replacementInvoiceId);
      assert.doesNotMatch(replacementReceipt, /تسویه از تعویض|class="due"|class="paid"/);
      // بدهی واقعی شصت هزار تومان حفظ شده است — از تسویهٔ سرور، چون رسید چاپی مانده را دیگر نشان نمی‌دهد.
      const original = await app.inject({ method: "GET", url: `/invoices/${sold.invoiceId}`, ...s });
      assert.equal(original.statusCode, 200, original.body);
      assert.equal(original.json().settlement.dueAmount, "600000", "بدهی واقعی شصت هزار تومان حفظ شده است");
      const originalReceipt = await publicInvoice(sold.invoiceId);
      assert.doesNotMatch(originalReceipt, /class="due"|مانده/);
    } finally {
      try { await policy("unset"); }
      finally { await setFractional(prior.rows[0]!.fractional); }
    }
  });

  test("تعویض ارزان‌ترِ پرداخت‌نشده اعتبار یا پول ساختگی نمی‌سازد", async (t) => {
    const quantityAdmin = await loginAs(admin);
    const quantityToggle = await app.inject({ method: 'PATCH', url: '/settings/sales.allow_fractional_qty', ...quantityAdmin, payload: { value: true } });
    assert.equal(quantityToggle.statusCode, 200, quantityToggle.body);
    t.after(async () => {
      const reset = await app.inject({ method: 'PATCH', url: '/settings/sales.allow_fractional_qty', ...quantityAdmin, payload: { value: false } });
      assert.equal(reset.statusCode, 200, reset.body);
    });
    await policy("carry_debt");
    const sold = await soldInvoice({ who: supervisor, qty: "1", paid: "0", withCustomer: true });
    const quote = await exchangeQuote(exchangeBody(sold.invoiceId, sold.lineId, "1", "0.5"));
    assert.equal(quote.statusCode, 409, quote.body);
    assert.match(quote.body, /وجه واقعی/);
    await policy("debt_first");
    const body = exchangeBody(sold.invoiceId, sold.lineId);
    const q = await exchangeQuote(body); assert.equal(q.statusCode, 200, q.body);
    assert.equal(q.json().debtApplied, "1000000"); assert.equal(q.json().collectAmount, "1000000");
    const s = await loginAs(supervisor);
    const result = await app.inject({ method: "POST", url: "/exchanges", ...s,
      headers: { ...s.headers, "idempotency-key": randomUUID() }, payload: { ...body, token: q.json().token, confirmed: true, collectMethod: "cash" } });
    assert.equal(result.statusCode, 200, result.body);
    await policy("unset");
  });

  test("rollback تعویض در کسری موجودی و جلوگیری از ارسال دیررس پس از تعیین تکلیف", async () => {
    const sold = await soldInvoice({ who: supervisor, qty: "1", paid: "1000000" });
    const body = exchangeBody(sold.invoiceId, sold.lineId, "1", "10000");
    const q = await exchangeQuote(body); assert.equal(q.statusCode, 200, q.body);
    const s = await loginAs(supervisor), key = randomUUID();
    const request = { method: "POST" as const, url: "/exchanges", ...s, headers: { ...s.headers, "idempotency-key": key },
      payload: { ...body, token: q.json().token, confirmed: true, collectMethod: "cash" } };
    const failed = await app.inject(request); assert.equal(failed.statusCode, 409, failed.body);
    const row = await handle.db.selectFrom("sales.invoice_line").select("returned_qty").where("id", "=", sold.lineId).executeTakeFirstOrThrow();
    assert.equal(Number(row.returned_qty), 0, "حرکت مرجوعی در همان تراکنش rollback شد");
    const status = await app.inject({ method: "GET", url: `/exchanges/status/${key}`, ...s });
    assert.equal(status.json().status, "not_found");
    await app.inject({ method: "POST", url: `/exchanges/status/${key}/abandon`, ...s, payload: { noExternalPayment: true } });
    const late = await app.inject(request); assert.equal(late.statusCode, 409, late.body);
    const after = await app.inject({ method: "GET", url: `/exchanges/status/${key}`, ...s });
    assert.equal(after.json().status, "abandoned");
  });

  test("تعویض ارزان‌ترِ تسویه‌شده فقط اختلاف واقعی را پس می‌دهد", async (t) => {
    const quantityAdmin = await loginAs(admin);
    const quantityToggle = await app.inject({ method: 'PATCH', url: '/settings/sales.allow_fractional_qty', ...quantityAdmin, payload: { value: true } });
    assert.equal(quantityToggle.statusCode, 200, quantityToggle.body);
    t.after(async () => {
      const reset = await app.inject({ method: 'PATCH', url: '/settings/sales.allow_fractional_qty', ...quantityAdmin, payload: { value: false } });
      assert.equal(reset.statusCode, 200, reset.body);
    });
    const s = await loginAs(supervisor);
    const sold = await soldInvoice({ who: supervisor, qty: "1", paid: "1000000" });
    const body = exchangeBody(sold.invoiceId, sold.lineId, "1", "0.5");
    const q = await exchangeQuote(body); assert.equal(q.statusCode, 200, q.body);
    assert.equal(q.json().refundAmount, "500000"); assert.equal(q.json().fundedTransfer, "500000");
    const noRef = await app.inject({ method: "POST", url: "/exchanges", ...s,
      headers: { ...s.headers, "idempotency-key": randomUUID() },
      payload: { ...body, token: q.json().token, confirmed: true, refundMethod: "digipay", refundReference: "", refundPaymentId: "" } });
    assert.equal(noRef.statusCode, 422, noRef.body);
    assert.equal(noRef.json().error.code, "refund_reference_required");
    const post = await app.inject({ method: "POST", url: "/exchanges", ...s,
      headers: { ...s.headers, "idempotency-key": randomUUID() },
      payload: { ...body, token: q.json().token, confirmed: true, refundMethod: "cash" } });
    assert.equal(post.statusCode, 200, post.body);
    const replacement = await app.inject({ method: "GET", url: `/invoices/${post.json().replacementInvoiceId}`, ...s });
    const disableFractions = await app.inject({ method: "PATCH", url: "/settings/sales.allow_fractional_qty", ...quantityAdmin, payload: { value: false } });
    assert.equal(disableFractions.statusCode, 200, disableFractions.body);
    // Returning a previously sold fraction remains valid with new fractional sales disabled.
    const returned = await app.inject({ method: "POST", url: "/returns/commit", ...s,
      headers: { ...s.headers, "idempotency-key": randomUUID() }, payload: {
        invoiceId: post.json().replacementInvoiceId, reasonCode: "changed_mind", refundAmount: "500000", shiftId: supervisorShift,
        lines: [{ invoiceLineId: replacement.json().lines[0].id, qty: "0.5" }], confirmed: true } });
    assert.equal(returned.statusCode, 200, returned.body);
    const money = await sql<{ received: string; refunded: string; credit: string }>`SELECT
      (SELECT coalesce(sum(amount),0)::text FROM treasury.payment WHERE invoice_id IN (${sold.invoiceId}::uuid,${post.json().replacementInvoiceId}::uuid) AND direction='in') received,
      (SELECT coalesce(sum(refund_amount),0)::text FROM sales.sale_return WHERE invoice_id IN (${sold.invoiceId}::uuid,${post.json().replacementInvoiceId}::uuid) AND status='posted') refunded,
      (SELECT coalesce(sum(credit_applied),0)::text FROM sales.sale_return WHERE invoice_id IN (${sold.invoiceId}::uuid,${post.json().replacementInvoiceId}::uuid) AND status='posted') credit`.execute(handle.db);
    assert.deepEqual(money.rows[0], { received: "1000000", refunded: "1000000", credit: "0" });
  });

  test("تعویض همان تنوع با موجودی صفر فقط از برگشت سالم قابل فروش تأمین می‌شود", async () => {
    const s = await loginAs(supervisor);
    const product = await sql<{ id: string }>`INSERT INTO catalog.product(code,name_internal)
      VALUES (${`ONE-${suffix}`},'تنها موجودی تعویض') RETURNING id`.execute(handle.db);
    const variant = await sql<{ id: string }>`INSERT INTO catalog.variation(product_id,sku,barcode)
      VALUES (${product.rows[0]!.id}::uuid,${`ONE-${suffix}`},${`ONE-${suffix}`}) RETURNING id`.execute(handle.db);
    const only = variant.rows[0]!.id;
    await sql`INSERT INTO catalog.price(variation_id,price_list,amount) VALUES (${only}::uuid,'default',1000000)`.execute(handle.db);
    await sql`SELECT inventory.apply_movement(${only}::uuid,${STORE_WH}::uuid,1,'purchase_receipt','test_receipt',${only}::uuid,${ids["admin"]}::uuid,400000)`.execute(handle.db);
    const sold = await soldInvoice({ who: supervisor, qty: "1", paid: "1000000", variation: only });
    for (const quality of [{ condition: "defective" }, { restock: false }, { condition: "sellable" }]) {
      const body = { ...exchangeBody(sold.invoiceId, sold.lineId), lines: [{ invoiceLineId: sold.lineId, qty: "1", ...quality }], replacements: [{ variationId: only, qty: "1" }] };
      const q = await app.inject({ method: "POST", url: "/exchanges/quote", ...s, payload: body });
      assert.equal(q.statusCode, 200, q.body);
      const post = await app.inject({ method: "POST", url: "/exchanges", ...s,
        headers: { ...s.headers, "idempotency-key": randomUUID() }, payload: { ...body, token: q.json().token, confirmed: true } });
      assert.equal(post.statusCode, quality.condition === "sellable" ? 200 : 409, post.body);
      const line = await handle.db.selectFrom("sales.invoice_line").select("returned_qty").where("id", "=", sold.lineId).executeTakeFirstOrThrow();
      assert.equal(Number(line.returned_qty), quality.condition === "sellable" ? 1 : 0);
    }
  });

  test("مرجوعی جایگزین اسنپ به پرداخت اصلی و سقف همان پرداخت متصل می‌ماند", async () => {
    const globalName = `${admin}_global`;
    const u = await handle.db.insertInto("identity.app_user").values({ username: globalName, full_name: "مدیر تنظیمات آزمایشی",
      password_hash: await hashSecret(PASSWORD), is_active: true, mobile: null, pin_hash: null, totp_secret: null }).returning("id").executeTakeFirstOrThrow();
    await handle.db.insertInto("identity.user_role").values({ user_id: u.id, role_code: "admin", branch_id: null }).execute();
    const a = await loginAs(globalName), s = await loginAs(supervisor);
    const accounts = await sql<{ id: string }>`SELECT id FROM treasury.account WHERE kind='gateway' AND is_active ORDER BY id`.execute(handle.db);
    const config = await app.inject({ method: "PUT", url: "/snappay/config", ...a, payload: { accountId: accounts.rows[0]!.id } });
    assert.equal(config.statusCode, 200, config.body);
    try {
      const mixedSale=await soldInvoice({who:supervisor,qty:"1",paid:"400000",
        second:{methodCode:"snappay",amount:"600000",refNo:`SNAP-MIX-IN-${suffix}`}});
      const mixedLines=[{invoiceLineId:mixedSale.lineId,qty:"1"}];
      const mix=await app.inject({method:"POST",url:`/invoices/${mixedSale.invoiceId}/return-account`,...s,
        payload:{lines:mixedLines,fullCancellation:true}});
      assert.equal(mix.statusCode,200,mix.body);
      const {basis,legs}=mix.json().splitPlan;
      const split=await app.inject({method:"POST",url:"/returns/commit",...s,headers:{...s.headers,"idempotency-key":randomUUID()},
        payload:{invoiceId:mixedSale.invoiceId,reasonCode:"changed_mind",confirmed:true,fullCancellation:true,refundAmount:"1000000",
        shiftId:supervisorShift,lines:mixedLines,splitRefund:{basis,legs:legs.map((l:{method:string;amount:string;sourceId:string})=>({
          method:l.method,amount:l.amount,sourceId:l.sourceId,...(l.method==="snappay" && {reference:`SNAP-MIX-OUT-${suffix}`})}))}}});
      assert.equal(split.statusCode,200,split.body);
      assert.equal(split.json().payouts.find((p:{method:string})=>p.method==="snappay").amount,"600000");
      const used=await app.inject({method:"GET",url:`/invoices/${mixedSale.invoiceId}/refund-sources`,...s});
      assert.deepEqual(used.json().payments,[]);
      const sold = await soldInvoice({ who: supervisor, qty: "2", paid: "2000000", method: "snappay", refNo: `SNAP-${suffix}` });
      const source = await app.inject({ method: "GET", url: `/invoices/${sold.invoiceId}/refund-sources`, ...s });
      assert.equal(source.statusCode, 200, source.body);
      const paymentId = source.json().payments[0].id;
      const body = exchangeBody(sold.invoiceId, sold.lineId, "2", "1");
      const q = await exchangeQuote(body); assert.equal(q.statusCode, 200, q.body);
      const post = await app.inject({ method: "POST", url: "/exchanges", ...s,
        headers: { ...s.headers, "idempotency-key": randomUUID() }, payload: { ...body, token: q.json().token, confirmed: true,
          refundMethod: "snappay", refundPaymentId: paymentId, refundReference: `SNAP-DIFF-${suffix}` } });
      assert.equal(post.statusCode, 200, post.body);
      const linked = await app.inject({ method: "GET", url: `/invoices/${post.json().replacementInvoiceId}/refund-sources`, ...s });
      assert.deepEqual(linked.json().payments, [{ id: paymentId, methodCode: "snappay", reference: `SNAP-${suffix}`, remaining: "1000000" }]);
      assert.equal((await app.inject({ method: "PUT", url: "/snappay/config", ...a, payload: { accountId: "" } })).statusCode, 200);
      const replacement = await app.inject({ method: "GET", url: `/invoices/${post.json().replacementInvoiceId}`, ...s });
      const result = await app.inject({ method: "POST", url: "/returns/commit", ...s,
        headers: { ...s.headers, "idempotency-key": randomUUID() }, payload: {
          invoiceId: post.json().replacementInvoiceId, reasonCode: "changed_mind", refundAmount: "1000000",
          refundMethod: "snappay", refundPaymentId: paymentId, refundReference: `SNAP-LAST-${suffix}`,
          lines: [{ invoiceLineId: replacement.json().lines[0].id, qty: "1" }], confirmed: true } });
      assert.equal(result.statusCode, 200, result.body);
      const exhausted = await app.inject({ method: "GET", url: `/invoices/${post.json().replacementInvoiceId}/refund-sources`, ...s });
      assert.equal(exhausted.json().payments.length, 0);
      const provenance = await sql<{ total: string; accounts: string }>`SELECT sum(p.amount)::text total,count(DISTINCT p.account_id)::text accounts
        FROM treasury.payment p JOIN sales.sale_return r ON r.id=p.return_id WHERE r.refund_payment_id=${paymentId}::uuid`.execute(handle.db);
      assert.deepEqual(provenance.rows[0], { total: "2000000", accounts: "1" });
    } finally { await app.inject({ method: "PUT", url: "/snappay/config", ...a, payload: { accountId: "" } }); }
  });

  test("تلفن دقیق نرمال‌شده، صفحه‌بندی و ممنوعیت عبور از شعبه", async () => {
    await soldInvoice({ who: supervisor, qty: "1", paid: "1000000", withCustomer: true });
    await soldInvoice({ who: supervisor, qty: "1", paid: "1000000", withCustomer: true });
    const customer = await handle.db.selectFrom("sales.customer").select("mobile_normalized").where("id", "=", customerId).executeTakeFirstOrThrow();
    const s = await loginAs(supervisor);
    assert.ok(customer.mobile_normalized);
    const uri = `/invoices/by-phone?branchId=${BRANCH}&phone=${encodeURIComponent(customer.mobile_normalized)}&limit=1`;
    const first = await app.inject({ method: "GET", url: uri, ...s });
    assert.equal(first.statusCode, 200, first.body); assert.equal(first.json().invoices.length, 1);
    const next = await app.inject({ method: "GET", url: `${uri}&before=${first.json().next}`, ...s });
    assert.notEqual(next.json().invoices[0].id, first.json().invoices[0].id);
    const bad = await app.inject({ method: "GET", url: `/invoices/by-phone?branchId=${randomUUID()}&phone=${customer.mobile_normalized}`, ...s });
    assert.equal(bad.statusCode, 403, bad.body);
  });

  test("بهای مرجوعی در تمام پاسخ‌ها و replay فقط با cost.view دیده می‌شود", async () => {
    const s = await loginAs(cashier);
    const allowed = await loginAs(admin);
    const { invoiceId, lineId } = await soldInvoice({ who: cashier, qty: "2", paid: "2000000", withCustomer: true });
    const payload = {
      invoiceId, reasonCode: "changed_mind", refundAmount: "0",
      lines: [{ invoiceLineId: lineId, qty: "1" }],
    };
    const cancelledDraft = await app.inject({ method: "POST", url: "/returns", ...s, payload });
    assert.equal(cancelledDraft.statusCode, 201, cancelledDraft.body);
    assert.equal(cancelledDraft.json().cogsAmount, null);
    const cancelled = await app.inject({
      method: "POST", url: `/returns/${cancelledDraft.json().id}/cancel`, ...s, payload: {},
    });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(cancelled.json().cogsAmount, null);

    const draft = await app.inject({ method: "POST", url: "/returns", ...s, payload });
    assert.equal(draft.statusCode, 201, draft.body);
    assert.equal(draft.json().cogsAmount, null);
    const id = draft.json().id as string;
    const moved = await app.inject({
      method: "PUT", url: `/returns/${id}/warehouse`, ...s, payload: { warehouseId: STORE_WH },
    });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(moved.json().cogsAmount, null);
    const post = { method: "POST" as const, url: `/returns/${id}/post`, ...s,
      headers: { ...s.headers, "idempotency-key": `return-cost-${id}` }, payload: {} };
    const posted = await app.inject(post);
    assert.equal(posted.statusCode, 200, posted.body);
    assert.equal(posted.json().cogsAmount, null);
    assert.equal(posted.json().replayed, false);
    const replayed = await app.inject(post);
    assert.equal(replayed.statusCode, 200, replayed.body);
    assert.equal(replayed.json().cogsAmount, null);
    assert.equal(replayed.json().replayed, true);
    const hidden = await app.inject({ method: "GET", url: `/returns/${id}`, ...s });
    assert.equal(hidden.statusCode, 200, hidden.body);
    assert.equal(hidden.json().cogsAmount, null);
    const visible = await app.inject({ method: "GET", url: `/returns/${id}`, ...allowed });
    assert.equal(visible.statusCode, 200, visible.body);
    assert.equal(visible.json().cogsAmount, "400000");
    const visibleReplay = await app.inject({ ...post, ...allowed,
      headers: { ...allowed.headers, "idempotency-key": `return-cost-${id}` } });
    assert.equal(visibleReplay.statusCode, 200, visibleReplay.body);
    assert.equal(visibleReplay.json().cogsAmount, "400000");
    assert.equal(visibleReplay.json().replayed, true);
    const stored = await sql<{ cost: string }>`SELECT cogs_amount::text AS cost
      FROM sales.sale_return WHERE id = ${id}::uuid`.execute(handle.db);
    assert.equal(stored.rows[0]!.cost, "400000", "پوشاندن پاسخ محاسبه مالی را تغییر نمی‌دهد");
  });

  test("مهلت ۴۸ ساعته با شمارش روز بیان‌شدنی نیست", async () => {
    // چرا این تست وجود دارد: با کلید قدیمیِ روزشمار و مقدار ۲،
    // فاکتور ۷۱ ساعته `floor(71/24) = 2` می‌داد و «داخل مهلت» شمرده
    // می‌شد — یعنی مهلت واقعی ۷۲ ساعت بود، نه ۴۸.
    const s = await loginAs(supervisor);
    const { invoiceId } = await soldInvoice({ who: supervisor, qty: "1", paid: "1000000" });

    // فاکتور را ۷۱ ساعت به عقب می‌بریم — زیر ۷۲، بالای ۴۸.
    await sql`
      UPDATE sales.invoice SET finalized_at = now() - interval '71 hours'
       WHERE id = ${invoiceId}::uuid`.execute(handle.db);

    const r = await app.inject({ method: "GET", url: `/invoices/${invoiceId}/returnable`, ...s });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.equal(body.hoursSinceSale, 71);
    assert.equal(body.daysSinceSale, 2, "روزشمار هنوز ۲ می‌گوید");
    assert.equal(body.late, true, "ولی با مهلت ۴۸ ساعته، دیرهنگام است");
  });

  test("پیش‌نمایش مرجوعی، باقی‌مانده هر قلم را می‌دهد", async () => {
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "5",
      paid: "5000000",
    });

    const r = await app.inject({ method: "GET", url: `/invoices/${invoiceId}/returnable`, ...s });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.equal(body.late, false, "فروش همین حالا، دیرهنگام نیست");
    assert.equal(body.hoursSinceSale, 0, "مهلت به ساعت شمرده می‌شود");
    assert.equal(body.lines.length, 1);
    assert.equal(body.lines[0].invoiceLineId, lineId);
    // «5.000» نه «5»: تعداد از SQL می‌آید و همان دقت `platform.qty`
    // را نگه می‌دارد — مثل onHand در /stock.
    assert.equal(body.lines[0].remainingQty, "5.000");
    assert.equal(typeof body.lines[0].unitPrice, "string", "پول باید رشته باشد");
  });

  test("صندوق‌دار بازپرداخت نمی‌دهد — refund.cash ندارد", async () => {
    const s = await loginAs(cashier);
    const { invoiceId, lineId } = await soldInvoice({
      who: cashier,
      qty: "2",
      paid: "2000000",
    });

    const r = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "size_small",
        refundAmount: "1000000",
        refundMethod: "cash",
        lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(r.statusCode, 403, `انتظار ۴۰۳: ${r.body}`);

    // و هیچ برگ مرجوعی‌ای نوشته نشده — مجوز پیش از نوشتن گرفته می‌شود
    const count = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM sales.sale_return WHERE invoice_id = ${invoiceId}::uuid`
      .execute(handle.db);
    assert.equal(count.rows[0]!.n, "0", "برگ ردشده نباید نوشته شده باشد");
  });

  test("چرخه کامل مرجوعی — کالا برمی‌گردد، پول برمی‌گردد، Idempotent است", async () => {
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "4",
      paid: "4000000",
    });

    const before = await stockOf(STORE_WH);

    const draft = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "color_mismatch",
        reasonNote: "رنگ با عکس سایت فرق داشت",
        refundAmount: "2000000",
        refundMethod: "cash",
        shiftId: supervisorShift,
        lines: [{ invoiceLineId: lineId, qty: "2" }],
      },
    });
    assert.equal(draft.statusCode, 201, draft.body);
    const returnId = draft.json().id as string;
    assert.equal(draft.json().status, "draft");
    assert.ok(draft.json().shiftId, "بازپرداخت نقدی باید به شیفت بچسبد");

    const key = `ret-${suffix}`;
    const first = await app.inject({
      method: "POST",
      url: `/returns/${returnId}/post`,
      cookies: s.cookies,
      headers: { ...s.headers, "idempotency-key": key },
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().status, "posted");
    assert.ok(first.json().number, "شماره برگ مرجوعی باید تخصیص یابد");
    assert.equal(first.json().replayed, false);
    assert.equal(first.json().netAmount, "2000000");
    assert.equal(first.json().refundAmount, "2000000");
    assert.equal(first.json().receivableApplied, "0");
    assert.equal(first.json().creditApplied, "0");

    assert.equal(await stockOf(STORE_WH), before + 2, "دو قلم باید به انبار برگردد");

    // تکرار: نه کالای دوباره، نه پول دوباره
    const replay = await app.inject({
      method: "POST",
      url: `/returns/${returnId}/post`,
      cookies: s.cookies,
      headers: { ...s.headers, "idempotency-key": key },
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().number, first.json().number);
    assert.equal(await stockOf(STORE_WH), before + 2, "موجودی نباید دوباره اضافه شود");

    // بازپرداخت در خزانه رد دارد و به همان شیفت چسبیده
    const pay = await sql<{ n: string; shift: string | null }>`
      SELECT count(*)::text AS n, max(shift_id::text) AS shift
        FROM treasury.payment
       WHERE return_id = ${returnId}::uuid AND direction = 'out'`.execute(handle.db);
    assert.equal(pay.rows[0]!.n, "1", "دقیقاً یک بازپرداخت در خزانه");
    assert.ok(pay.rows[0]!.shift, "بازپرداخت نقدی بدون شیفت، شمارش صندوق را می‌شکند");

    // باقی‌مانده قابل برگشت، دو تا شده
    const left = await app.inject({ method: "GET", url: `/invoices/${invoiceId}/returnable`, ...s });
    assert.equal(left.json().lines[0].remainingQty, "2.000");
  });

  test("دو مرجوعی جدا برای آخرین واحد، هم‌زمان: فقط یکی ثبت می‌شود — سقف «فروخته منهای برگشته»", async () => {
    // دو صندوق، دو برگ جدا با دو کلید متفاوت برای همان یک واحد باقی‌مانده. replay همان درخواست
    // جای دیگری پوشش دارد؛ اینجا دو عملیات **متمایز** برای یک سقف رقابت می‌کنند. قفل فاکتور
    // در `post_return` باید یکی را بنشاند و دیگری را با پیام روشن رد کند — نه دو بازپرداخت.
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({ who: supervisor, qty: "1", paid: "1000000" });
    const before = await stockOf(STORE_WH);
    const draft = async () => {
      const r = await app.inject({ method: "POST", url: "/returns", ...s, payload: {
        invoiceId, reasonCode: "color_mismatch", refundAmount: "1000000", refundMethod: "cash",
        shiftId: supervisorShift, lines: [{ invoiceLineId: lineId, qty: "1" }] } });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    const [first, second] = [await draft(), await draft()];
    const post = (id: string, key: string) => app.inject({ method: "POST", url: `/returns/${id}/post`,
      cookies: s.cookies, headers: { ...s.headers, "idempotency-key": key } });
    const results = await Promise.all([post(first, `race-a-${suffix}`), post(second, `race-b-${suffix}`)]);
    const codes = results.map((r) => r.statusCode).sort();
    assert.deepEqual(codes, [200, 409], results.map((r) => r.body).join(" | "));
    const loser = results.find((r) => r.statusCode === 409)!;
    assert.equal(loser.json().error.code, "rule_violation", "نگهبان دیتابیس، نه خرابی سرور");
    assert.equal(await stockOf(STORE_WH), before + 1, "واحد فقط یک بار به انبار برمی‌گردد");
    const outflow = await sql<{ n: string; total: string }>`
      SELECT count(*)::text AS n, coalesce(sum(p.amount),0)::text AS total
        FROM treasury.payment p JOIN sales.sale_return r ON r.id = p.return_id
       WHERE r.invoice_id = ${invoiceId}::uuid AND p.direction = 'out'`.execute(handle.db);
    assert.equal(outflow.rows[0]!.n, "1", "دقیقاً یک بازپرداخت در خزانه");
    assert.equal(BigInt(outflow.rows[0]!.total), 1000000n);
    const posted = await sql<{ n: string }>`SELECT count(*)::text AS n FROM sales.sale_return
       WHERE invoice_id = ${invoiceId}::uuid AND status = 'posted'`.execute(handle.db);
    assert.equal(posted.rows[0]!.n, "1");
    const left = await app.inject({ method: "GET", url: `/invoices/${invoiceId}/returnable`, ...s });
    assert.equal(left.json().lines[0].remainingQty, "0.000");
  });

  test("بازپرداخت بیش از پول دریافت‌شده رد می‌شود — ۴۰۹ نه ۵۰۰", async () => {
    const s = await loginAs(supervisor);
    // فروش نسیه کامل: هیچ پولی نیامده
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "2",
      paid: "0",
      withCustomer: true,
    });

    const draft = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "quality",
        refundAmount: "2000000",
        refundMethod: "cash",
        shiftId: supervisorShift,
        lines: [{ invoiceLineId: lineId, qty: "2" }],
      },
    });
    assert.equal(draft.statusCode, 201, draft.body);

    const posted = await app.inject({
      method: "POST",
      url: `/returns/${draft.json().id}/post`,
      ...s,
    });
    assert.notEqual(posted.statusCode, 500, "نگهبان نباید شبیه خرابی سرور گزارش شود");
    assert.equal(posted.statusCode, 409, posted.body);
    assert.equal(posted.json().error.code, "rule_violation");
    assert.match(posted.json().error.message, /پس داده نمی‌شود/);
  });

  test("مرجوعی نسیه، اول بدهی همان فاکتور را صفر می‌کند", async () => {
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "3",
      paid: "0",
      withCustomer: true,
    });

    const draft = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "changed_mind",
        refundAmount: "0",
        lines: [{ invoiceLineId: lineId, qty: "3" }],
      },
    });
    assert.equal(draft.statusCode, 201, draft.body);

    const posted = await app.inject({
      method: "POST",
      url: `/returns/${draft.json().id}/post`,
      ...s,
    });
    assert.equal(posted.statusCode, 200, posted.body);
    assert.equal(posted.json().refundAmount, "0");
    assert.equal(
      posted.json().receivableApplied,
      "3000000",
      "ارزش کالا باید اول بدهی همان فاکتور را صفر کند، نه اعتبار بسازد",
    );
    assert.equal(posted.json().creditApplied, "0");
  });

  test("کالای معیوب به انبار ضایعات می‌رود، نه به فروشگاه", async () => {
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "2",
      paid: "2000000",
    });

    const store = await stockOf(STORE_WH);
    const defect = await stockOf(DEFECT_WH);

    const draft = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "quality",
        refundAmount: "1000000",
        refundMethod: "cash",
        shiftId: supervisorShift,
        lines: [{ invoiceLineId: lineId, qty: "1", condition: "defective" }],
      },
    });
    assert.equal(draft.statusCode, 201, draft.body);
    const posted = await app.inject({
      method: "POST",
      url: `/returns/${draft.json().id}/post`,
      ...s,
    });
    assert.equal(posted.statusCode, 200, posted.body);

    assert.equal(await stockOf(STORE_WH), store, "کالای معیوب نباید به فروشگاه برگردد");
    assert.equal(await stockOf(DEFECT_WH), defect + 1, "کالای معیوب به انبار ضایعات");
  });

  test("سطر فاکتور دیگر، و سطر تکراری، هر دو رد می‌شوند", async () => {
    const s = await loginAs(supervisor);
    const a = await soldInvoice({ who: supervisor, qty: "2", paid: "2000000" });
    const b = await soldInvoice({ who: supervisor, qty: "2", paid: "2000000" });

    // سطر فاکتور B روی برگ مرجوعی فاکتور A
    const foreign = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId: a.invoiceId,
        reasonCode: "wrong_item",
        refundAmount: "0",
        lines: [{ invoiceLineId: b.lineId, qty: "1" }],
      },
    });
    assert.equal(foreign.statusCode, 422, foreign.body);
    assert.equal(foreign.json().error.code, "line_not_in_invoice");

    // یک قلم، دو بار — سقف «بیش از باقی‌مانده» را دور می‌زد
    const dup = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId: a.invoiceId,
        reasonCode: "wrong_item",
        refundAmount: "0",
        lines: [
          { invoiceLineId: a.lineId, qty: "2" },
          { invoiceLineId: a.lineId, qty: "2" },
        ],
      },
    });
    assert.equal(dup.statusCode, 422, dup.body);
    assert.equal(dup.json().error.code, "duplicate_line");
  });

  test("علت خارج از فهرست، و روش بازپرداخت نامعتبر، رد می‌شوند", async () => {
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "1",
      paid: "1000000",
    });

    // کدِ بدشکل حتی به منطق نمی‌رسد — Zod سر مرز ردش می‌کند، تا چیزی
    // برای بازتاب در پیام خطا نماند.
    const malformed = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "<script>alert(1)</script>",
        refundAmount: "0",
        lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal(malformed.json().error.code, "invalid_input");
    assert.ok(
      !malformed.body.includes("<script>"),
      "ورودی خام نباید در پاسخ بازتاب شود",
    );

    // کدِ خوش‌شکل ولی خارج از فهرست، به منطق می‌رسد و ۴۲۲ می‌گیرد
    const badReason = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "because_i_felt_like_it",
        refundAmount: "0",
        lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(badReason.statusCode, 422, badReason.body);
    assert.equal(badReason.json().error.code, "bad_reason_code");

    // «نسیه» روش بازپرداخت نیست — وگرنه یک پرداخت نقدیِ ساختگی ثبت می‌شد
    const badMethod = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "quality",
        refundAmount: "1000000",
        refundMethod: "credit",
        lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(badMethod.statusCode, 422, badMethod.body);
    assert.equal(badMethod.json().error.code, "bad_refund_method");
  });

  /**
   * ⚠️ این تست پیش از این ادعا می‌کرد «مدیرِ بی‌کشو نمی‌تواند بازپرداخت
   *    بدهد» و ۴۲۲ `no_open_shift` انتظار داشت. **همان باگ بود**: کشو
   *    از شعبه پیدا می‌شود نه از کاربر عامل، و چون `refund.cash` را
   *    صندوق‌دار ندارد، آن ادعا یعنی «بازپرداخت نقدی هرگز».
   *
   *    ادعای درست: مجوزدارِ بی‌کشو **می‌تواند**، و پول از کشوی نام‌برده
   *    کم می‌شود. «هیچ کشوی بازی در شعبه نیست» جای دیگری سنجیده
   *    می‌شود: `cash-drawer.integration.test.ts`.
   */
  test("مدیرِ بی‌کشو بازپرداخت می‌دهد و پول از کشوی نام‌برده کم می‌شود", async () => {
    const s = await loginAs(admin);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "1",
      paid: "1000000",
    });

    const r = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "quality",
        refundAmount: "1000000",
        refundMethod: "cash",
        shiftId: supervisorShift,
        lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(r.statusCode, 201, r.body);
    const rid = (r.json() as { id: string }).id;

    const posted = await app.inject({
      method: "POST",
      url: `/returns/${rid}/post`,
      ...s,
      headers: { ...s.headers, "idempotency-key": `admin-refund-${rid}` },
    });
    assert.equal(posted.statusCode, 200, posted.body);

    const pay = await sql<{ s: string | null }>`
      SELECT shift_id::text AS s FROM treasury.payment WHERE return_id = ${rid}::uuid`
      .execute(handle.db);
    assert.equal(pay.rows[0]!.s, supervisorShift, "پول باید از همان کشوی نام‌برده کم شود");
  });

  test("کشویی که در این شعبه باز نیست، رد می‌شود", async () => {
    const s = await loginAs(admin);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "1",
      paid: "1000000",
    });

    const r = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "quality",
        refundAmount: "1000000",
        refundMethod: "cash",
        shiftId: "00000000-0000-7000-8000-0000000000ee",
        lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "wrong_shift");
  });

  test("با دو کشوی باز، نام‌نبردنِ کشو ۴۲۲ می‌گیرد — حدس ممنوع", async () => {
    const s = await loginAs(admin);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor,
      qty: "1",
      paid: "1000000",
    });

    const r = await app.inject({
      method: "POST",
      url: "/returns",
      ...s,
      payload: {
        invoiceId,
        reasonCode: "quality",
        refundAmount: "1000000",
        refundMethod: "cash",
        lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error.code, "ambiguous_shift");
  });

  test("بستن خودکار: موجودی دست نمی‌خورد، فقط سند بسته می‌شود", async () => {
    // پاسخ سؤال مالک: «وقتی الان در سایت سفارش ثبت بشه تا شب از
    // موجودی کم نمیشه؟» — چرا، همان لحظه. آنچه شبانه بسته می‌شود
    // فقط سند حسابداری است.
    //
    // با مدیر وارد می‌شویم چون بستن دوره `period.close` می‌خواهد، نه
    // `shift.close`: بستن کشو کار صندوق است و بستن دوره کار حسابدار.
    // سرپرست عمداً این مجوز را ندارد.
    const s = await loginAs(admin);

    const before = await sql<{ on_hand: string }>`
      SELECT on_hand FROM inventory.stock_balance
       WHERE variation_id = ${variationId}::uuid AND warehouse_id = ${STORE_WH}::uuid`
      .execute(handle.db);

    // فاکتور کانال آنلاین با تاریخ **دو روز پیش**، نه دیروز.
    //
    // ⚠️ «دیروز» کافی نیست و این تست را روزی دو ساعت قرمز می‌کرد.
    //    بستن خودکار یک مهلت دارد (`sales.auto_close_after_hours`،
    //    پیش‌فرض ۲) که از **نیمه‌شب تهران** شمرده می‌شود. میان ۰۰:۰۰ و
    //    ۰۲:۰۰ به وقت تهران، دوره دیروز هنوز سررسید نشده — رفتار
    //    درستِ تابع، نه یک باگ.
    //
    //    با دو روز، مهلت در هر ساعتی از شبانه‌روز گذشته است. تستی که
    //    به ساعت اجرا وابسته باشد، دیر یا زود در CI قرمز می‌شود و
    //    کسی هم نمی‌فهمد چرا — یک بار همین شد.
    const inv = await sql<{ id: string }>`
      INSERT INTO sales.invoice (branch_id, warehouse_id, shift_id, channel,
                                 occurred_at, created_by)
      VALUES (${BRANCH}::uuid, ${STORE_WH}::uuid, NULL, 'web',
              now() - interval '2 days', ${ids["supervisor"]}::uuid)
      RETURNING id`.execute(handle.db);
    const invoiceId = inv.rows[0]!.id;
    await sql`
      INSERT INTO sales.invoice_line (invoice_id, line_no, variation_id, qty,
                                      unit_price, net_amount)
      VALUES (${invoiceId}::uuid, 1, ${variationId}::uuid, 1, 1200000, 1200000)`
      .execute(handle.db);
    // فروش ناشناس نمی‌تواند نسیه بماند — یک قاعده واقعی که موقع بستن
    // دوره می‌گیردش. پس پرداخت درگاه را هم ثبت می‌کنیم، همان‌طور که
    // یک سفارش واقعی سایت دارد.
    await sql`
      INSERT INTO treasury.payment (invoice_id, shift_id, method_code, amount, ref_no)
      VALUES (${invoiceId}::uuid, NULL, 'gateway', 1200000, ${`GW-${suffix}`})`
      .execute(handle.db);

    // کاربر عامل صریح پاس داده می‌شود، نه از راه `set_actor`:
    // `set_config` با is_local=true فقط داخل تراکنش زنده است و اینجا
    // هر دستور تراکنش خودش است.
    await sql`SELECT sales.finalize_invoice(${invoiceId}::uuid, ${ids["supervisor"]}::uuid)`
      .execute(handle.db);

    const afterSale = await sql<{ on_hand: string }>`
      SELECT on_hand FROM inventory.stock_balance
       WHERE variation_id = ${variationId}::uuid AND warehouse_id = ${STORE_WH}::uuid`
      .execute(handle.db);
    assert.equal(
      Number(afterSale.rows[0]!.on_hand),
      Number(before.rows[0]!.on_hand) - 1,
      "موجودی باید همان لحظه فروش کم شود، نه شب",
    );

    const r = await app.inject({
      method: "POST",
      url: "/posting-batches/close-due",
      ...s,
      payload: {},
    });
    assert.equal(r.statusCode, 200, r.body);
    const body = JSON.parse(r.body) as {
      closed: Array<{ channel: string; saleEntry: string | null; businessDate: string }>;
    };
    const web = body.closed.find((c) => c.channel === "web");
    assert.ok(web, `دوره web بسته نشد: ${r.body}`);
    assert.ok(web.saleEntry, "سند فروش باید زده شده باشد");
    assert.match(web.businessDate, /^\d{4}-\d{2}-\d{2}$/, "تاریخ کاری باید YYYY-MM-DD باشد");

    // و موجودی پس از بستن سند، دست‌نخورده
    const afterClose = await sql<{ on_hand: string }>`
      SELECT on_hand FROM inventory.stock_balance
       WHERE variation_id = ${variationId}::uuid AND warehouse_id = ${STORE_WH}::uuid`
      .execute(handle.db);
    assert.equal(
      afterClose.rows[0]!.on_hand,
      afterSale.rows[0]!.on_hand,
      "بستن سند نباید موجودی را عوض کند",
    );
  });

  test("درآمد کانال آنلاین تا بستن دوره، ثبت‌نشده می‌ماند", async () => {
    const a = await loginAs(admin);
    const { invoiceId } = await soldInvoice({
      who: supervisor,
      qty: "2",
      paid: "2000000",
      channel: "web",
    });

    const batch = await sql<{ id: string; d: string; status: string }>`
      SELECT b.id, b.business_date::text AS d, b.status
        FROM ledger.posting_batch b
        JOIN sales.invoice i ON i.posting_batch_id = b.id
       WHERE i.id = ${invoiceId}::uuid`.execute(handle.db);
    assert.equal(batch.rows.length, 1, "فاکتور آنلاین باید به دوره کانال-روز بچسبد");
    const { d: date, status } = batch.rows[0]!;
    assert.equal(status, "open");

    // دیده می‌شود
    const before = await app.inject({ method: "GET", url: "/posting-batches/unposted", ...a });
    assert.equal(before.statusCode, 200, before.body);
    const row = (before.json().rows as Array<Record<string, string>>).find(
      (x) => x.channel === "web" && x.businessDate === date,
    );
    assert.ok(row, "فروش آنلاین ثبت‌نشده باید در فهرست بیاید");
    assert.equal(typeof row.payableAmount, "string", "پول باید رشته باشد");

    // صندوق‌دار نمی‌تواند ببیندش (cost.view ندارد) و نمی‌تواند ببنددش
    const c = await loginAs(cashier);
    const denied = await app.inject({ method: "GET", url: "/posting-batches/unposted", ...c });
    assert.equal(denied.statusCode, 403, denied.body);
    const cantClose = await app.inject({
      method: "POST",
      url: "/posting-batches/close-channel-day",
      ...c,
      payload: { branchId: BRANCH, channel: "web", date },
    });
    assert.equal(cantClose.statusCode, 403, cantClose.body);

    // مدیر می‌بندد — سند فروش و COGS زده می‌شود
    const closed = await app.inject({
      method: "POST",
      url: "/posting-batches/close-channel-day",
      ...a,
      payload: { branchId: BRANCH, channel: "web", date },
    });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.ok(closed.json().saleEntry, "سند فروش باید ساخته شود");
    assert.ok(closed.json().cogsEntry, "سند بهای تمام‌شده باید ساخته شود");
    assert.equal(closed.json().replayed, false);

    // بار دوم: سند دوباره ساخته نمی‌شود
    const again = await app.inject({
      method: "POST",
      url: "/posting-batches/close-channel-day",
      ...a,
      payload: { branchId: BRANCH, channel: "web", date },
    });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().saleEntry, closed.json().saleEntry, "همان سند، نه سند تازه");
    assert.equal(again.json().replayed, true);

    // و هدر Idempotency-Key نمی‌تواند قفل را دور بزند: هویت این عملیات
    // خودِ (شعبه، کانال، تاریخ) است، نه چیزی که فراخوان می‌فرستد.
    const forged = await app.inject({
      method: "POST",
      url: "/posting-batches/close-channel-day",
      cookies: a.cookies,
      headers: { ...a.headers, "idempotency-key": `forged-${suffix}` },
      payload: { branchId: BRANCH, channel: "web", date },
    });
    assert.equal(forged.statusCode, 200, forged.body);
    assert.equal(forged.json().replayed, true, "هدر دلخواه نباید اجرای دوم بسازد");
    assert.equal(forged.json().saleEntry, closed.json().saleEntry);

    const entries = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM ledger.journal_entry
       WHERE ref_type = 'posting_batch' AND ref_id = ${batch.rows[0]!.id}::uuid`
      .execute(handle.db);
    assert.ok(Number(entries.rows[0]!.n) <= 2, "حداکثر دو سند: فروش و COGS");

    // و دیگر در فهرست ثبت‌نشده‌ها نیست
    const after = await app.inject({ method: "GET", url: "/posting-batches/unposted", ...a });
    const still = (after.json().rows as Array<Record<string, string>>).find(
      (x) => x.channel === "web" && x.businessDate === date,
    );
    assert.equal(still, undefined, "دوره بسته‌شده نباید ثبت‌نشده بماند");
  });

  test("دوره‌ای که وجود ندارد، ۴۰۴ می‌گیرد نه ۵۰۰", async () => {
    const a = await loginAs(admin);
    const r = await app.inject({
      method: "POST",
      url: "/posting-batches/close-channel-day",
      ...a,
      payload: { branchId: BRANCH, channel: "phone", date: "2026-01-01" },
    });
    assert.equal(r.statusCode, 404, r.body);
    assert.equal(r.json().error.code, "batch_not_found");
  });

  test("تاریخِ خوش‌شکل ولی ناموجود ۴۰۰ می‌گیرد، نه ۵۰۰", async () => {
    // «۲۰۲۶-۱۳-۴۵» شکل درستی دارد ولی تاریخ نیست. الگوی قبلی ردش
    // نمی‌کرد و رشته تا `${input.date}::date` می‌رفت؛ آنجا SQLSTATE
    // 22008 می‌گرفت که `errors.ts` نگاشتی برایش ندارد، پس یک ورودی
    // نامعتبر کاربر به‌شکل «خطای داخلی» بیرون می‌آمد.
    const a = await loginAs(admin);
    for (const date of ["2026-13-45", "2026-02-30", "2025-02-29"]) {
      const r = await app.inject({
        method: "POST",
        url: "/posting-batches/close-channel-day",
        ...a,
        payload: { branchId: BRANCH, channel: "web", date },
      });
      assert.equal(r.statusCode, 400, `${date} → ${r.body}`);
      assert.equal(r.json().error.code, "invalid_input", date);
    }
  });

  async function stockOf(warehouseId: string): Promise<number> {
    const r = await sql<{ on_hand: string }>`
      SELECT coalesce(on_hand, 0)::text AS on_hand FROM inventory.stock_balance
       WHERE variation_id = ${variationId}::uuid AND warehouse_id = ${warehouseId}::uuid`
      .execute(handle.db);
    return Number(r.rows[0]?.on_hand ?? 0);
  }

  // ═══════════════════════════════════════════════════════════════════
  // مقصد کالای برگشتی — قفسه یا آوتلت
  // ═══════════════════════════════════════════════════════════════════

  test("کالای سالم به آوتلت می‌رود، نه به قفسه", async () => {
    const s = await loginAs(supervisor);
    const outlet = await sql<{ id: string }>`
      SELECT id FROM inventory.warehouse WHERE code = 'OUTLET'
    `.execute(handle.db);
    const outletId = outlet.rows[0]?.id;
    assert.ok(outletId, "انبار آوتلت باید در Seed باشد");

    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor, qty: "2", paid: "2000000",
    });
    const shelfBefore = await stockOf(STORE_WH);

    const draft = await app.inject({
      method: "POST", url: "/returns", ...s,
      payload: {
        invoiceId, reasonCode: "color_mismatch", refundAmount: "1000000",
        refundMethod: "cash", shiftId: supervisorShift, lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    assert.equal(draft.statusCode, 201, draft.body);
    const id = draft.json().id as string;

    const put = await app.inject({
      method: "PUT", url: `/returns/${id}/warehouse`, ...s,
      payload: { warehouseId: outletId },
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().warehouseId, outletId);

    const post = await app.inject({
      method: "POST", url: `/returns/${id}/post`,
      cookies: s.cookies,
      headers: { ...s.headers, "idempotency-key": `out-${suffix}-${Date.now()}` },
    });
    assert.equal(post.statusCode, 200, post.body);

    // ادعای واقعی: کالا در آوتلت است و قفسه **دست‌نخورده** مانده.
    // اگر مقصد نادیده گرفته می‌شد، هر دو عدد عوض می‌شدند.
    const outletQty = await stockOf(outletId);
    assert.ok(outletQty >= 1, `آوتلت باید کالا بگیرد، واقعی ${outletQty}`);
    assert.equal(await stockOf(STORE_WH), shelfBefore, "قفسه نباید تکان بخورد");
  });

  test("پس از ثبت، مقصد قفل است — ۴۰۹ نه ۵۰۰", async () => {
    // حرکت انبار تغییرناپذیر است؛ جابه‌جایی پس از ثبت یعنی موجودی
    // جایی بنشیند که حرکتش جای دیگری ثبت شده.
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor, qty: "2", paid: "2000000",
    });
    const draft = await app.inject({
      method: "POST", url: "/returns", ...s,
      payload: {
        invoiceId, reasonCode: "color_mismatch", refundAmount: "1000000",
        refundMethod: "cash", shiftId: supervisorShift, lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    const id = draft.json().id as string;
    await app.inject({
      method: "POST", url: `/returns/${id}/post`,
      cookies: s.cookies,
      headers: { ...s.headers, "idempotency-key": `lock-${suffix}-${Date.now()}` },
    });

    const outlet = await sql<{ id: string }>`
      SELECT id FROM inventory.warehouse WHERE code = 'OUTLET'
    `.execute(handle.db);
    const r = await app.inject({
      method: "PUT", url: `/returns/${id}/warehouse`, ...s,
      payload: { warehouseId: outlet.rows[0]!.id },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.body, /ثبت‌شده/, "پیام باید فارسی و برای کاربر باشد");
  });

  test("انبار شعبه دیگر رد می‌شود", async () => {
    const s = await loginAs(supervisor);
    const { invoiceId, lineId } = await soldInvoice({
      who: supervisor, qty: "2", paid: "2000000",
    });
    const draft = await app.inject({
      method: "POST", url: "/returns", ...s,
      payload: {
        invoiceId, reasonCode: "color_mismatch", refundAmount: "1000000",
        refundMethod: "cash", shiftId: supervisorShift, lines: [{ invoiceLineId: lineId, qty: "1" }],
      },
    });
    const id = draft.json().id as string;

    const other = await sql<{ id: string }>`
      INSERT INTO platform.branch (code, name)
      VALUES (${`BR-${suffix}`}, 'شعبه دیگر')
      RETURNING id
    `.execute(handle.db);
    const wh = await sql<{ id: string }>`
      INSERT INTO inventory.warehouse (branch_id, code, name, kind)
      VALUES (${other.rows[0]!.id}::uuid, ${`WH-${suffix}`}, 'انبار شعبه دیگر', 'outlet')
      RETURNING id
    `.execute(handle.db);

    const r = await app.inject({
      method: "PUT", url: `/returns/${id}/warehouse`, ...s,
      payload: { warehouseId: wh.rows[0]!.id },
    });
    // ۴۰۳ از دامنه شعبه، پیش از آنکه به دیتابیس برسد.
    assert.ok([403, 409].includes(r.statusCode), `${r.statusCode}: ${r.body}`);
  });

  test("فصل‌ها از دیتابیس می‌آیند، با تفکیک گرم و سرد", async () => {
    const s = await loginAs(supervisor);
    const r = await app.inject({ method: "GET", url: "/seasons", ...s });
    assert.equal(r.statusCode, 200, r.body);
    const seasons = (JSON.parse(r.body) as {
      seasons: Array<{ code: string; label: string; climate: string }>;
    }).seasons;
    assert.ok(seasons.length >= 7, `انتظار دست‌کم ۷ فصل، واقعی ${seasons.length}`);
    const climates = new Set(seasons.map((x) => x.climate));
    for (const c of ["warm", "cold", "all"]) {
      assert.ok(climates.has(c), `اقلیم «${c}» باید باشد`);
    }
    const winter = seasons.find((x) => x.code === "winter");
    assert.equal(winter?.climate, "cold", "زمستان باید فصل سرد باشد");
    assert.equal(winter?.label, "زمستان", "برچسب فارسی از دیتابیس می‌آید");
  });
});
