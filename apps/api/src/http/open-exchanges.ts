import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sql, type Transaction } from "kysely";
import type { Database } from "../db/types.ts";
import { AuthError, type ResolvedSession } from "../auth/service.ts";
import { requireForSession } from "../auth/permission.ts";
import { requireHumanSession, requireWebReturnHuman } from "../auth/human-session.ts";
import { assertBranch } from "../sales/scope.ts";
import { canListBranch } from "../sales/invoice-access.ts";
import { ReturnError } from "../sales/return.ts";
import { InvoiceService } from "../sales/invoice.ts";
import { runOnce } from "../lib/idempotency.ts";
import { wakeStockWorker } from "../worker/pos-wake.ts";
import type { ReturnRouteDeps } from "./return-routes.ts";

const uuid=z.uuid();
const common={invoiceId:uuid, confirmed:z.literal(true)};
const existing={...common,id:uuid,version:z.number().int().positive()};
const action=z.discriminatedUnion("action",[
  z.object({...common,action:z.literal("open"), warehouseId:uuid, reasonCode:z.string().min(1).max(64),
    reasonNote:z.string().trim().max(500), lines:z.array(z.object({invoiceLineId:uuid,qty:z.string().regex(/^[1-9]\d{0,5}$/),
      condition:z.literal("sellable").optional(),restock:z.literal(true).optional()})).min(1).max(100)}),
  z.object({...existing,action:z.literal("issue"),variationId:uuid}),
  z.object({...existing,action:z.literal("takeBack"),loanId:uuid}),
  z.object({...existing,action:z.literal("close"),difference:z.string().regex(/^-?\d{1,18}$/),
    method:z.enum(["cash","card","transfer"]),reference:z.string().trim().max(100).optional()})
]);
type Tx=Transaction<Database>;
function conflict(message:string):never {throw new ReturnError("open_exchange_changed",message,409);}
function session(user:unknown) {
  if(!user) throw new AuthError("no_session","وارد نشده‌اید");
  return user as ResolvedSession;
}
const currentPrice=sql`(SELECT amount FROM catalog.price WHERE variation_id=v.id AND price_list='default'
  AND valid_from<=now() AND (valid_to IS NULL OR valid_to>now()) ORDER BY valid_from DESC LIMIT 1)`;
type Loan={id:string;variation:string;price:string;total:string};
async function move(trx:Tx,id:string,user:string,back:boolean) {
  await sql`SELECT sales.move_exchange_loan(${id}::uuid,${user}::uuid,${back})`.execute(trx);
}

export function registerOpenExchanges(app:FastifyInstance,{db,shifts,returns}:ReturnRouteDeps){
  const invoices=new InvoiceService(db);
  app.get("/open-exchanges",async (req,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const s=session(req.session);
    await requireHumanSession(db,s);
    await requireForSession(db,s,"sale.create");
    const {branchId}=z.object({branchId:uuid}).parse(req.query);
    await assertBranch(db,s.userId,branchId);
    const all=await canListBranch(db,s);
    const result=await sql`SELECT c.id,c.version,c.opened_at AS "openedAt",c.warehouse_id AS "warehouseId",
      r.invoice_id AS "invoiceId",sales.invoice_display_number(c.root_id) AS number,r.credit_applied::text AS credit,
      r.reason_note AS note,cu.full_name AS customer,
      (SELECT string_agg(concat_ws(' ',p.name_internal,v.color,v.size,'×',rl.qty), '، ')
        FROM sales.sale_return_line rl JOIN sales.invoice_line il ON il.id=rl.invoice_line_id
        JOIN catalog.variation v ON v.id=il.variation_id JOIN catalog.product p ON p.id=v.product_id WHERE rl.return_id=r.id) AS original,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',l.id,'label',concat_ws(' ',p.name_internal,v.color,v.size),
        'amount',(l.price+sales.line_tax(v.id,l.price))::text,'at',l.delivered_at) ORDER BY l.delivered_at)
        FROM sales.exchange_loan l JOIN catalog.variation v ON v.id=l.variation_id JOIN catalog.product p ON p.id=v.product_id
        WHERE l.case_id=c.id AND l.returned_at IS NULL),'[]') AS items
      FROM sales.open_exchange c JOIN sales.sale_return r ON r.id=c.return_id JOIN sales.invoice i ON i.id=r.invoice_id
      JOIN sales.customer cu ON cu.id=i.customer_id WHERE r.branch_id=${branchId}::uuid AND c.closed_at IS NULL
        AND (${all} OR c.actor_id=${s.userId}::uuid OR coalesce(i.seller_id,i.created_by)=${s.userId}::uuid)
      ORDER BY c.opened_at`.execute(db);
    return {cases:result.rows};
  });
  app.get("/open-exchanges/status/:key",async (req,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const s=session(req.session);
    await requireHumanSession(db,s);
    await requireForSession(db,s,"sale.create");
    const {key}=z.object({key:uuid}).parse(req.params);
    const record=await db.selectFrom("platform.inbox_message").select("result_ref")
      .where("source","=",`api.open_exchange.${s.userId}`).where("event_id","=",key).executeTakeFirst();
    return {id:record?.result_ref??null};
  });
  app.post("/open-exchanges", {config:{rateLimit:{max:40,timeWindow:"1 minute"}}},async req=>{
    const s=session(req.session);
    const actor=s.userId;
    const body=action.parse(req.body);
    const key=uuid.parse(req.headers["idempotency-key"]);
    const result=await runOnce(db,{key,source:`api.open_exchange.${actor}`,payload:body,replay:async ref=>ref,run:async trx=>{
      await requireHumanSession(trx,s);
      await requireForSession(trx,s,"sale.create");
      const inv=await trx.selectFrom("sales.invoice").selectAll().where("id","=",body.invoiceId).forUpdate().executeTakeFirst();
      if(!inv || !inv.customer_id) conflict("برای تعویض مدت‌دار، فاکتور باید مشتری مشخص داشته باشد.");
      const branch=inv.branch_id;
      await assertBranch(trx,actor,branch);
      const shift=await shifts.current(actor,branch,trx);
      if(!shift) conflict("ابتدا شیفت صندوق را باز کنید.");
      await sql`SELECT platform.set_actor(${actor}::uuid)`.execute(trx);
      let id:string;
      if(body.action==="open"){
        const window=await returns.returnWindow(inv.id,trx);
        await requireForSession(trx,s,window.late?"return.late":"return.same_day");
        await returns.assertReasonCode(body.reasonCode);
        const wh=await trx.selectFrom("inventory.warehouse").select("id").where("id","=",body.warehouseId)
          .where("branch_id","=",branch).where("is_active","=",true).where("kind","in",["store","stock","outlet"]).executeTakeFirst();
        if(!wh) conflict("انبار قابل فروش همین شعبه را انتخاب کنید.");
        const root=(await sql<{id:string;channel:string}>`SELECT id,channel FROM sales.invoice
          WHERE id=sales.exchange_receipt_root(${inv.id}::uuid) FOR UPDATE`.execute(trx)).rows[0]!;
        if(root.channel==="web"){
          await requireWebReturnHuman(trx,s,root.id);
          const pending=await sql`SELECT FROM sales.web_refund_request w JOIN identity.approval_request a ON a.id=w.id
            WHERE w.invoice_id=${root.id}::uuid AND a.status='pending' LIMIT 1`.execute(trx);
          if(pending.rows.length) conflict("ابتدا درخواست بازپرداخت باز سایت را تعیین تکلیف کنید.");
        }
        const provider=await sql`SELECT 1 FROM (SELECT ${root.id}::uuid AS id UNION SELECT id FROM sales.receipt_members(${root.id}::uuid)) member
          JOIN treasury.payment p ON p.invoice_id=member.id WHERE p.direction='in'
            AND p.method_code NOT IN ('cash','card','transfer','credit','gateway','points')
            AND p.status IN ('succeeded','settled','reconciled') LIMIT 1`.execute(trx);
        if(provider.rows.length) conflict("این روش پرداخت نیاز به بررسی منبع بازپرداخت دارد. از تعویض عادی استفاده کنید.");
        const open=await sql`SELECT id FROM sales.open_exchange WHERE root_id=${root.id}::uuid AND closed_at IS NULL`.execute(trx);
        if(open.rows.length) conflict("این فاکتور یک تعویض باز دارد.");
        const preview=(await sql<{ok:boolean}>`SELECT outstanding=0 AND funds>=returned_value AND returned_value>0 AND problem IS NULL AS ok
          FROM sales.return_account_preview(${inv.id}::uuid,${JSON.stringify(body.lines)}::jsonb,0)`.execute(trx)).rows[0];
        if(!preview?.ok) conflict("فقط کالای پرداخت‌شدهٔ فاکتور تسویه‌شده را می‌توان معلق کرد.");
        const returnId=await returns.createDraftIn(trx,{invoiceId:inv.id,lines:body.lines,refundAmount:0n,
          reasonCode:body.reasonCode,reasonNote:body.reasonNote,shiftId:shift.id,actorId:actor});
        await sql`SELECT sales.set_return_warehouse(${returnId}::uuid,${wh.id}::uuid,${actor}::uuid)`.execute(trx);
        await returns.postIn(trx,returnId,actor);
        const row=await sql<{id:string}>`WITH custody AS (
          INSERT INTO inventory.warehouse(branch_id,code,name,kind,is_active)
          VALUES (${branch}::uuid,'LOAN-'||${returnId}::text,'امانت مشتری','transit',false) RETURNING id)
          INSERT INTO sales.open_exchange(root_id,return_id,warehouse_id,custody_id,actor_id)
          SELECT ${root.id}::uuid,${returnId}::uuid,${wh.id}::uuid,custody.id,${actor}::uuid FROM custody RETURNING id`.execute(trx);
        id=row.rows[0]!.id;
      }else{
        id=body.id;
        const all=await canListBranch(trx,s);
        const c=(await sql<{warehouse:string;credit:string;returnId:string;root:string}>`
          UPDATE sales.open_exchange c SET version=version+1 FROM sales.sale_return r
          WHERE (${all} OR c.actor_id=${actor}::uuid OR ${(inv.seller_id??inv.created_by)===actor})
            AND c.id=${id}::uuid AND c.version=${body.version} AND c.closed_at IS NULL AND r.id=c.return_id
            AND r.invoice_id=${inv.id}::uuid AND r.status='posted' AND r.credit_applied>0
          RETURNING c.warehouse_id warehouse,r.credit_applied::text credit,r.id AS "returnId",c.root_id root`.execute(trx)).rows[0];
        if(!c) conflict("پرونده تغییر کرده یا تسویه شده است. فهرست را تازه کنید.");
        if(body.action==="issue"){
          const wh=await trx.selectFrom("inventory.warehouse").select("id").where("id","=",c.warehouse)
            .where("branch_id","=",branch).where("is_active","=",true).where("kind","in",["store","stock","outlet"]).forShare().executeTakeFirst();
          if(!wh) conflict("انبار این تعویض دیگر برای تحویل فعال نیست.");
          // Acquire the protected row through the inventory gate before checking availability.
          // A missing variation must still yield the usual cashier-facing conflict.
          await sql`SELECT inventory.lock_stock(v.id, ${c.warehouse}::uuid)
            FROM catalog.variation v WHERE v.id=${body.variationId}::uuid`.execute(trx);
          const loan=await sql<{id:string}>`INSERT INTO sales.exchange_loan(case_id,variation_id,price,actor_id)
            SELECT ${id}::uuid,v.id,${currentPrice},${actor}::uuid FROM catalog.variation v
            JOIN catalog.product p ON p.id=v.product_id
            WHERE v.id=${body.variationId}::uuid AND v.status='active' AND p.status='active' AND ${currentPrice}>0
              AND EXISTS(SELECT FROM inventory.stock_balance b WHERE b.variation_id=v.id AND b.warehouse_id=${c.warehouse}::uuid
                AND b.on_hand-b.reserved>=1) RETURNING id`.execute(trx);
          if(!loan.rows[0]) conflict("قیمت، وضعیت فروش یا موجودی آزاد این سایز را بررسی کنید.");
          await move(trx,loan.rows[0].id,actor,false);
        }else if(body.action==="takeBack"){
          const item=await sql`SELECT FROM sales.exchange_loan WHERE case_id=${id}::uuid AND id=${body.loanId}::uuid AND returned_at IS NULL`.execute(trx);
          if(!item.rows.length) conflict("این کالا در فهرست امانت نیست.");
          await move(trx,body.loanId,actor,true);
        }else{
          const loans=await sql<Loan>`SELECT id,variation_id variation,price::text,
            (price+sales.line_tax(variation_id,price))::text total FROM sales.exchange_loan
            WHERE case_id=${id}::uuid AND returned_at IS NULL ORDER BY variation_id,id FOR UPDATE`.execute(trx);
          const total=loans.rows.reduce((sum,l)=>sum+BigInt(l.total),0n);
          const credit=BigInt(c.credit), delta=total-credit;
          if(delta!==BigInt(body.difference)) conflict("مبلغ تسویه عوض شده است. فهرست را تازه کنید.");
          const refund=delta<0n?-delta:0n,transfer=credit-refund,collect=total-transfer;
          if(refund){
            await requireForSession(trx,s,"refund.cash",{amount:refund});
            await returns.assertRefundMethod(body.method,trx);
            if(body.method!=="cash" && body.reference){
              await sql`SELECT pg_advisory_xact_lock(hashtextextended(${body.method+":"+body.reference},0))`.execute(trx);
              const used=await sql`SELECT FROM treasury.payment WHERE direction='out' AND ref_no=${body.reference}
                AND method_code=${body.method} AND status IN ('succeeded','settled','reconciled') LIMIT 1`.execute(trx);
              if(used.rows.length) conflict("این شمارهٔ پیگیری قبلاً برای بازپرداخت ثبت شده است.");
            }
          }
          if(delta && body.method!=="cash" && !body.reference) conflict("شمارهٔ پیگیری را وارد کنید.");
          for(const loan of loans.rows) await move(trx,loan.id,actor,true);
          if(total){
            const replacement=await invoices.createDraftIn(trx,{branchId:branch,warehouseId:c.warehouse,shiftId:shift.id,
              customerId:inv.customer_id,channel:"pos",actorId:actor});
            await trx.updateTable("sales.invoice").set({seller_id:inv.seller_id??inv.created_by}).where("id","=",replacement).execute();
            await sql`INSERT INTO sales.exchange(receipt_root_id,original_invoice_id,replacement_invoice_id,return_id,
              actor_id,policy,returned_value,replacement_value,debt_applied,transfer_amount,funded_transfer,collect_amount,refund_amount)
              VALUES(${c.root}::uuid,${inv.id}::uuid,${replacement}::uuid,${c.returnId}::uuid,${actor}::uuid,'debt_first',
                ${c.credit},${String(total)},0,${String(transfer)},${String(transfer)},${String(collect)},${String(refund)})`.execute(trx);
            for(const l of loans.rows) await invoices.addLineIn(trx,{invoiceId:replacement,variationId:l.variation,qty:"1",actorId:actor,
              unitPrice:BigInt(l.price),priceOverrideReason:"قیمت ثبت‌شده هنگام تحویل امانی"});
            if(collect) await invoices.addPaymentIn(trx,{invoiceId:replacement,amount:collect,methodCode:body.method,
              refNo:body.reference,actorId:actor});
            await invoices.finalizeIn(trx,replacement,actor);
          }
          const accounts=await sql<{leg:string;account_code:string}>`SELECT leg,account_code FROM ledger.posting_rule
            WHERE is_active AND event_type='sale_return' AND leg IN ('customer_credit','exchange_clearing')
            UNION ALL SELECT 'payout',account_code FROM ledger.posting_rule WHERE is_active AND event_type='sale_shift'
             AND side='debit' AND leg=${({cash:"cash",card:"card_clearing",transfer:"p2p_clearing"})[body.method]}`.execute(trx);
          const code=(leg:string)=>accounts.rows.find(row=>row.leg===leg)?.account_code ?? conflict("سرفصل تسویه تعیین نشده است.");
          const legs=[{leg:"to_account",amount:c.credit,account_code:code("customer_credit"),party_type:"customer",party_id:inv.customer_id},
            {leg:"from_account",amount:String(transfer),account_code:code("exchange_clearing")},
            {leg:"from_account",amount:String(refund),account_code:code("payout")}];
          await sql`WITH payout AS (
              INSERT INTO treasury.payment(return_id,shift_id,method_code,direction,amount,status,ref_no)
              SELECT ${c.returnId}::uuid,${shift.id}::uuid,${body.method},'out',${String(refund)}::numeric,'succeeded',${body.method==='cash'?null:body.reference}
              WHERE ${String(refund)}::numeric>0 RETURNING id)
            UPDATE sales.open_exchange SET closed_at=now(),refund_id=(SELECT id FROM payout),
              adjustment_id=ledger.post_entry('treasury_transfer',${branch}::uuid,platform.business_date(),
              'تسویهٔ اعتبار تعویض',${JSON.stringify(legs)}::jsonb,'exchange_close',${id}::uuid,${actor}::uuid)
            WHERE id=${id}::uuid`.execute(trx);
        }
      }
      await sql`SELECT platform.audit(${"exchange."+body.action}::text,'open_exchange',${id}::text,
        jsonb_build_object('invoice',${inv.id}::text,'shift',${shift.id}::text),${actor}::uuid)`.execute(trx);
      return {value:id,ref:id};
    }});
    if(!result.replayed) wakeStockWorker(db,req.log);
    return {id:result.value,replayed:result.replayed};
  });
}
