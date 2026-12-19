import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "pg";
import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import { createDisposableDb, type DisposableDb } from "./helpers/disposable-db.ts";
import { createDb, type DbHandle } from "../src/db/client.ts";
import { buildApp } from "../src/http/app.ts";
import { AuthService } from "../src/auth/service.ts";
import { hashSecret } from "../src/auth/password.ts";
import { loadConfig } from "../src/lib/config.ts";
import { loginWithMfa } from "./helpers/login-with-mfa.ts";

describe("posting branch scope and concurrent finalization",{skip:!process.env.DATABASE_URL},()=>{
  let disposable:DisposableDb,handle:DbHandle,app:FastifyInstance;
  const branch="00000000-0000-7000-8000-000000000001",warehouse="00000000-0000-7000-8000-000000000101";
  let otherBranch:string,otherWarehouse:string,actor:string,variation:string;
  let session:{cookies:Record<string,string>;headers:Record<string,string>};
  before(async()=>{
    const made=createDisposableDb(process.env.DATABASE_URL!);assert.ok(made);disposable=made;handle=createDb(made.url,8);
    app=await buildApp({db:handle.db,auth:new AuthService(handle.db),config:loadConfig({...process.env,NODE_ENV:"test",LOG_LEVEL:"fatal"})});
    await app.ready();
    const username="posting_scope_"+randomUUID(),password="posting-test-password-only";
    actor=(await sql<{id:string}>`INSERT INTO identity.app_user(username,full_name,password_hash) VALUES(${username},'Posting scope test',${await hashSecret(password)}) RETURNING id`.execute(handle.db)).rows[0]!.id;
    await sql`INSERT INTO identity.user_role(user_id,role_code,branch_id) VALUES(${actor}::uuid,'admin',${branch}::uuid)`.execute(handle.db);
    const login=await loginWithMfa(app,{method:"POST",url:"/auth/login",payload:{username,password,deviceFingerprint:username}});
    assert.equal(login.statusCode,200,login.body);
    const cookies=Object.fromEntries(login.cookies.map(c=>[c.name,c.value]));session={cookies,headers:{"x-csrf-token":cookies.labelmod_csrf!}};
    otherBranch=(await sql<{id:string}>`INSERT INTO platform.branch(code,name) VALUES('POST-OTHER','Other posting branch') RETURNING id`.execute(handle.db)).rows[0]!.id;
    await sql`INSERT INTO platform.document_counter(branch_id,doc_type,fiscal_year,prefix)
      SELECT ${otherBranch}::uuid,doc_type,fiscal_year,'OTHER-'||prefix FROM platform.document_counter WHERE branch_id=${branch}::uuid`.execute(handle.db);
    otherWarehouse=(await sql<{id:string}>`INSERT INTO inventory.warehouse(branch_id,code,name,kind) VALUES(${otherBranch}::uuid,'POST-OTHER','Other warehouse','store') RETURNING id`.execute(handle.db)).rows[0]!.id;
    const product=(await sql<{id:string}>`INSERT INTO catalog.product(code,name_internal) VALUES('POST-RACE','Posting race') RETURNING id`.execute(handle.db)).rows[0]!.id;
    variation=(await sql<{id:string}>`INSERT INTO catalog.variation(product_id,sku,color,size) VALUES(${product}::uuid,'POST-RACE','black','M') RETURNING id`.execute(handle.db)).rows[0]!.id;
    for(const wh of [warehouse,otherWarehouse])await sql`SELECT inventory.apply_movement(${variation}::uuid,${wh}::uuid,30,'opening',NULL,NULL,${actor}::uuid,100000)`.execute(handle.db);
  });
  after(async()=>{await app?.close();await handle?.close();disposable?.drop();});
  async function invoice(days:number,foreign=false) {
    const id=(await sql<{id:string}>`INSERT INTO sales.invoice(branch_id,warehouse_id,channel,created_by,occurred_at)
      VALUES(${foreign?otherBranch:branch}::uuid,${foreign?otherWarehouse:warehouse}::uuid,'web',${actor}::uuid,now()-make_interval(days=>${days})) RETURNING id`.execute(handle.db)).rows[0]!.id;
    await sql`INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,net_amount) VALUES(${id}::uuid,1,${variation}::uuid,1,200000,200000)`.execute(handle.db);
    await sql`INSERT INTO treasury.payment(invoice_id,method_code,amount) VALUES(${id}::uuid,'cash',200000)`.execute(handle.db);
    return id;
  }
  const finalize=(id:string)=>sql`SELECT sales.finalize_invoice(${id}::uuid,${actor}::uuid)`.execute(handle.db);
  async function batch(id:string) {return (await sql<{id:string}>`SELECT posting_batch_id id FROM sales.invoice WHERE id=${id}::uuid`.execute(handle.db)).rows[0]!.id;}
  test("bulk API closes only its actor's branches; explicit trusted scheduler remains global",async()=>{
    const own=await invoice(10),foreign=await invoice(10,true);await finalize(own);await finalize(foreign);
    const ownBatch=await batch(own),foreignBatch=await batch(foreign);
    const foreignView=await app.inject({method:"GET",url:"/posting-batches/unposted?batch="+foreignBatch,...session});
    assert.equal(foreignView.statusCode,200);
    assert.deepEqual(foreignView.json(),{invoices:[],more:false,days:[]});
    const empty=await sql`SELECT * FROM sales.close_due_channel_days(${actor}::uuid,now(),ARRAY[]::uuid[])`.execute(handle.db);
    assert.deepEqual(empty.rows,[]);
    assert.equal((await sql<{status:string}>`SELECT status FROM ledger.posting_batch WHERE id=${ownBatch}::uuid`.execute(handle.db)).rows[0]!.status,"open");
    const response=await app.inject({method:"POST",url:"/posting-batches/close-due",...session,payload:{}});
    assert.equal(response.statusCode,200,response.body);
    const result=response.json();assert.ok(result.closed.some((r:{batchId:string})=>r.batchId===ownBatch));
    assert.ok([...result.closed,...result.skipped].every((r:{branchId:string})=>r.branchId===branch),"foreign branch IDs and posting outcomes must not leak");
    assert.equal((await sql<{status:string}>`SELECT status FROM ledger.posting_batch WHERE id=${foreignBatch}::uuid`.execute(handle.db)).rows[0]!.status,"open");
    await sql`SELECT * FROM sales.close_due_channel_days(${actor}::uuid)`.execute(handle.db);
    assert.equal((await sql<{status:string}>`SELECT status FROM ledger.posting_batch WHERE id=${foreignBatch}::uuid`.execute(handle.db)).rows[0]!.status,"posted");
  });
  test("a finalizer arriving after the closer lock rechecks posted state and leaves stock unchanged",async()=>{
    const first=await invoice(7);await finalize(first);const batchId=await batch(first),second=await invoice(7);
    const closer=new Client({connectionString:disposable.ownerUrl}),finisher=new Client({connectionString:disposable.url});
    await Promise.all([closer.connect(),finisher.connect()]);
    let finish:Promise<{error?:Error}>|undefined;
    try {
      const closePid=(await closer.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const finishPid=(await finisher.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const stock=(await closer.query('SELECT on_hand::text AS qty FROM inventory.stock_balance WHERE variation_id=$1 AND warehouse_id=$2',[variation,warehouse])).rows[0].qty;
      await closer.query('BEGIN');await closer.query('SELECT * FROM ledger.posting_batch WHERE id=$1 FOR UPDATE',[batchId]);
      finish=finisher.query('SELECT sales.finalize_invoice($1,$2)',[second,actor]).then(()=>({}),error=>({error}));
      let blocked=false;
      for(let i=0;i<150;i++) {
        const r=await closer.query('SELECT $2::int=ANY(pg_blocking_pids($1::int)) blocked',[finishPid,closePid]);
        if(r.rows[0].blocked){blocked=true;break;}await pause(20);
      }
      await closer.query('SELECT * FROM sales.post_batch($1,$2)',[batchId,actor]);await closer.query('COMMIT');
      const result=await finish;
      assert.ok(blocked,'finalizer must wait at the batch boundary');assert.ok(result.error);assert.match(result.error.message,/دوره ثبت.*بسته/);
      assert.equal((await closer.query('SELECT on_hand::text AS qty FROM inventory.stock_balance WHERE variation_id=$1 AND warehouse_id=$2',[variation,warehouse])).rows[0].qty,stock);
      assert.equal((await closer.query('SELECT status FROM sales.invoice WHERE id=$1',[second])).rows[0].status,'draft');
    }finally{await closer.query('ROLLBACK');await finish;await Promise.all([closer.end(),finisher.end()]);}
  });
  test("closer waits for an in-flight finalizer and includes its revenue and COGS",async()=>{
    const first=await invoice(5);await finalize(first);const batchId=await batch(first),second=await invoice(5);
    const gate=new Client({connectionString:disposable.ownerUrl}),finisher=new Client({connectionString:disposable.url}),closer=new Client({connectionString:disposable.url});
    await Promise.all([gate.connect(),finisher.connect(),closer.connect()]);
    let finish:Promise<unknown>|undefined,close:Promise<unknown>|undefined;
    try {
      const gatePid=(await gate.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const finishPid=(await finisher.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const closePid=(await closer.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      await gate.query('BEGIN');await gate.query('SELECT * FROM inventory.stock_balance WHERE variation_id=$1 AND warehouse_id=$2 FOR UPDATE',[variation,warehouse]);
      finish=finisher.query('SELECT sales.finalize_invoice($1,$2)',[second,actor]);
      async function blocked(pid:number,by:number) {
        const until=Date.now()+7000;
        while(Date.now()<until) {
          const r=await gate.query('SELECT $2::int=ANY(pg_blocking_pids($1::int)) blocked',[pid,by]);
          if(r.rows[0].blocked)return true;await pause(20);
        }return false;
      }
      assert.ok(await blocked(finishPid,gatePid),'finalizer really reached the stock gate');
      close=closer.query('SELECT * FROM sales.post_batch($1,$2)',[batchId,actor]);
      const serialized=await blocked(closePid,finishPid);
      await gate.query('COMMIT');await Promise.all([finish,close]);
      assert.ok(serialized,'batch posting must wait for the finalizer, not post an incomplete aggregate');
      const result=(await sql<{sales:string;cogs:string;n:number}>`SELECT
        (SELECT sum(credit)::text FROM ledger.journal_line WHERE entry_id=b.sale_entry_id AND account_code='4101') sales,
        (SELECT sum(debit)::text FROM ledger.journal_line WHERE entry_id=b.cogs_entry_id AND account_code='5101') cogs,
        (SELECT count(*)::int FROM sales.invoice WHERE posting_batch_id=b.id AND status='finalized') n
        FROM ledger.posting_batch b WHERE b.id=${batchId}::uuid`.execute(handle.db)).rows[0]!;
      assert.equal(result.sales,'400000');assert.equal(result.cogs,'200000');assert.equal(result.n,2);
    }finally{await gate.query('ROLLBACK');await Promise.allSettled([finish,close]);await Promise.all([gate.end(),finisher.end(),closer.end()]);}
  });
  test("nightly posting isolates one failure, retries it and never repeats another day's sale or COGS", async () => {
    const bad = await invoice(4), good = await invoice(3);
    await finalize(bad);
    await finalize(good);
    const badId = await batch(bad), goodId = await batch(good);
    const owner = new Client({ connectionString: disposable.ownerUrl });
    await owner.connect();
    const state = async () => (await owner.query(`SELECT
      (SELECT count(*) FROM treasury.payment) payments,
      (SELECT count(*) FROM treasury.transaction) transfers,
      (SELECT count(*) FROM inventory.stock_movement) movements,
      (SELECT sum(on_hand) FROM inventory.stock_balance) qty,
      (SELECT coalesce(jsonb_agg(s ORDER BY id),'[]') FROM sales.cash_shift s) shifts,
      (SELECT count(*) FROM ledger.journal_line WHERE account_code='1102') bank`)).rows[0];
    const close = async () => (await sql<{batch_id:string; skipped:string|null}>`
      SELECT * FROM sales.close_due_channel_days(${actor}::uuid,now(),ARRAY[${branch}::uuid])`.execute(handle.db)).rows;
    const entries = async (id:string) => (await owner.query(`SELECT e.kind, e.entry_date=b.business_date correct_day,
      sum(l.debit)=sum(l.credit) balanced FROM ledger.journal_entry e
      JOIN ledger.posting_batch b ON e.ref_type='posting_batch' AND e.ref_id=b.id
      JOIN ledger.journal_line l ON l.entry_id=e.id WHERE b.id=$1 GROUP BY e.id,b.id ORDER BY e.kind`,[id])).rows;
    try {
      const before = await state();
      await owner.query(`CREATE FUNCTION sales.simulate_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic posting failure'; END $$;
        CREATE TRIGGER simulate_failure BEFORE UPDATE OF status ON ledger.posting_batch
          FOR EACH ROW WHEN (NEW.id='${badId}' AND NEW.status='posted') EXECUTE FUNCTION sales.simulate_failure()`);
      const outcomes = await close();
      assert.match(outcomes.find(x=>x.batch_id===badId)?.skipped ?? "",/P0001/);
      const warning = await app.inject({method:"GET",url:"/posting-batches/unposted",...session});
      assert.equal(warning.statusCode,200,warning.body);
      assert.match(warning.json().rows.find((x:{batchId:string})=>x.batchId===badId).review,/P0001/);
      assert.ok(!warning.body.includes("synthetic posting failure"));
      assert.equal(outcomes.find(x=>x.batch_id===goodId)?.skipped,null);
      assert.deepEqual(await entries(badId),[]);
      const pair = ["sale_shift","shift_cogs"].map(kind=>({kind,correct_day:true,balanced:true}));
      assert.deepEqual(await entries(goodId),pair);
      await owner.query("DROP TRIGGER simulate_failure ON ledger.posting_batch");
      await Promise.all([close(),close()]);
      assert.deepEqual(await close(),[]);
      assert.deepEqual(await entries(badId),pair);
      assert.deepEqual(await entries(goodId),pair);
      assert.deepEqual(await state(),before);
    } finally {
      await owner.query("DROP FUNCTION IF EXISTS sales.simulate_failure() CASCADE");
      await owner.end();
    }
  });
  test("daily preview covers an entire historical shift without touching payments, today's shift, journal or inventory", async () => {
    const owner = new Client({connectionString:disposable.ownerUrl});
    await owner.connect();
    try {
      await owner.query("SELECT inventory.apply_movement($1,$2,80,'opening',NULL,NULL,$3,100000)",[variation,warehouse,actor]);
      const oldShift = (await owner.query(`INSERT INTO sales.cash_shift(branch_id,user_id,opening_cash,opened_at)
        VALUES($1,$2,0,platform.business_day_start(platform.business_date()-20)+interval '8 hours') RETURNING id`,[branch,actor])).rows[0].id;
      const days = [6,7,8,7,7,6,6,7];
      for (const [index,n] of days.entries()) {
        await owner.query(`WITH times AS (SELECT platform.business_day_start(platform.business_date()-20+$1::int)
            + interval '10 hours' AS sold)
          INSERT INTO sales.invoice(branch_id,warehouse_id,shift_id,occurred_at,created_by)
          SELECT $2,$3,$4,sold,$5 FROM times,generate_series(1,$6::int)`,[index,branch,warehouse,oldShift,actor,n]);
      }
      await owner.query(`INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,net_amount)
        SELECT id,1,$1,1,200000,200000 FROM sales.invoice WHERE shift_id=$2`,[variation,oldShift]);
      await owner.query("SELECT sales.refresh_invoice_totals(id) FROM sales.invoice WHERE shift_id=$1",[oldShift]);
      await owner.query(`INSERT INTO treasury.payment(invoice_id,shift_id,method_code,account_id,direction,amount,status,occurred_at)
        SELECT id,shift_id,'cash','00000000-0000-7000-8000-000000000201','in',200000,'succeeded',occurred_at
        FROM sales.invoice WHERE shift_id=$1`,[oldShift]);
      await owner.query("SELECT sales.finalize_invoice(id,$1) FROM sales.invoice WHERE shift_id=$2",[actor,oldShift]);
      await owner.query("UPDATE sales.cash_shift SET sale_cutoff_at=now()-interval '1 second' WHERE id=$1",[oldShift]);
      await owner.query("SELECT sales.auto_close_due_shifts($1,$1,$2)",[actor,branch]);
      await owner.query("INSERT INTO sales.cash_shift(branch_id,user_id,opening_cash) VALUES($1,$2,0)",[branch,actor]);
      const id=(await owner.query("SELECT id FROM ledger.posting_batch WHERE shift_id=$1",[oldShift])).rows[0].id;
      const snapshot = async () => Promise.all(["sales.invoice","sales.cash_shift","treasury.payment","treasury.transaction",
        "inventory.stock_balance","inventory.stock_movement","ledger.journal_entry","ledger.journal_line","ledger.posting_batch"]
        .map(async table => (await owner.query("SELECT md5(jsonb_agg(t ORDER BY to_jsonb(t))::text) digest FROM "+table+" t")).rows[0].digest));
      const web = await invoice(2);
      await finalize(web);
      const webBatch = await batch(web);
      const list=await app.inject({method:"GET",url:"/posting-batches/unposted",...session});
      assert.equal(list.statusCode,200,list.body);
      assert.equal(list.json().rows.reduce((n:number,r:{invoiceCount:number})=>n+r.invoiceCount,0),55);
      const original=await snapshot();
      for (const page of [0,1]) {
        const response=await app.inject({method:"GET",url:"/posting-batches/unposted?batch="+id+"&page="+page,...session});
        assert.equal(response.statusCode,200,response.body);
        const data=response.json();
        assert.equal(data.invoices.length,page===0?50:4);
        assert.equal(data.more,page===0);
        assert.deepEqual(data.days.map((d:{count:number})=>d.count),days);
        for (const d of data.days) {
          assert.equal(d.receipts,String(200000*d.count));
          assert.equal(d.cogs,String(100000*d.count));
          assert.equal(d.receivable,"0");
          assert.equal(d.costMismatch||d.existing||d.uncertain||d.closed,false);
        }
      }
      const dates = (await owner.query("SELECT (platform.business_date()-20)::text start, (platform.business_date()-13)::text finish")).rows[0];
      for (const report of ["sales","statements"]) {
        const r = await app.inject({method:"GET",url:"/reports/"+report+"?from="+dates.start+"&to="+dates.finish+"&branchId="+branch,...session});
        assert.equal(r.statusCode,200,r.body);
        assert.deepEqual(r.json().pending,{count:54,net:"10800000",cost:"5400000"});
      }
      assert.deepEqual(await snapshot(),original);
      const due = await owner.query(`SELECT * FROM sales.close_due_channel_days($1, platform.business_day_start(platform.business_date()-1)+interval '1 hour')`,[actor]);
      assert.equal(due.rows.length,0);
      const afterGrace = await owner.query(`SELECT * FROM sales.close_due_channel_days($1, platform.business_day_start(platform.business_date()-1)+interval '2 hours')`,[actor]);
      assert.equal(afterGrace.rows.length,1);
      assert.equal(afterGrace.rows[0].batch_id,webBatch);
      assert.equal(afterGrace.rows[0].skipped,null);
      const final = await snapshot();
      assert.deepEqual(final.slice(0,6),original.slice(0,6));
      assert.equal((await owner.query("SELECT count(*) FROM sales.unposted_revenue WHERE batch_id=$1",[id])).rows[0].count,"54");
    } finally { await owner.end(); }
  });
});
