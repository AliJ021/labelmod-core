import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { AuthError } from "../auth/service.ts";
import { requireForSession } from "../auth/permission.ts";
import { requireHumanSession } from "../auth/human-session.ts";
import type { Db } from "../db/client.ts";
import { InvoiceError } from "../sales/invoice.ts";
import { requireInvoiceReadOf } from "../sales/invoice-access.ts";
import { assertBranch } from "../sales/scope.ts";

const idParam = z.object({id:z.string().uuid()});
const branchParam = z.object({branchId:z.string().uuid()});
const stateRow = (rows: {state:string}[]) => {
  if (!rows[0]) throw new InvoiceError("print_job_missing","درخواست چاپ پیدا نشد.",404);
  return rows[0];
};
function staff(req: FastifyRequest) {
  if (!req.session) throw new AuthError("no_session","وارد نشده‌اید");
  return req.session;
}
export function registerReceiptStationRoutes(app:FastifyInstance, db:Db) {
  app.post("/receipt-print/jobs/:id", async req => {
    const {id}=idParam.parse(req.params);
    const {invoiceId}=z.object({invoiceId:z.string().uuid()}).parse(req.body);
    const s=staff(req);
    const invoice=db.selectFrom("sales.invoice").select(["channel","status","created_by as createdBy","branch_id as branchId"])
      .where("id","=",invoiceId);
    await requireInvoiceReadOf(db,s,async()=>await invoice.executeTakeFirst() ?? null);
    const inv=await invoice.executeTakeFirst();
    if (!inv) throw new InvoiceError("invoice_not_found","فاکتور یافت نشد",404);
    await assertBranch(db,s.userId,inv.branchId);
    if (!["finalized","paid","partially_returned","returned"].includes(inv.status))
      throw new InvoiceError("invoice_not_finalized","رسید فقط برای فاکتور قطعی قابل چاپ است.");
    const result=await sql<{state:string}>`INSERT INTO platform.receipt_print_job(id,invoice_id,branch_id,requester,state)
      SELECT ${id}::uuid,${invoiceId}::uuid,${inv.branchId}::uuid,${s.userId}::uuid,'offered'
      WHERE EXISTS(SELECT FROM platform.receipt_print_station WHERE branch_id=${inv.branchId}::uuid AND seen_at>now()-interval '12 seconds')
      ON CONFLICT DO NOTHING RETURNING state`.execute(db);
    if (result.rows[0]) return result.rows[0];
    const previous=await sql<{state:string}>`SELECT state FROM platform.receipt_print_job
      WHERE id=${id}::uuid AND invoice_id=${invoiceId}::uuid AND requester=${s.userId}::uuid`.execute(db);
    return previous.rows[0] ?? {state:"unavailable"};
  });
  app.get("/receipt-print/jobs/:id", async req=>{
    const {id}=idParam.parse(req.params);
    const rows=await sql<{state:string}>`SELECT state FROM platform.receipt_print_job WHERE id=${id}::uuid AND requester=${staff(req).userId}::uuid`.execute(db);
    return stateRow(rows.rows);
  });
  app.post("/receipt-print/jobs/:id/decision",async req=>{
    const {id}=idParam.parse(req.params);
    const {action}=z.object({action:z.enum(["release","withdraw"])}).parse(req.body);
    const result=await sql<{state:string}>`UPDATE platform.receipt_print_job SET state=CASE
      WHEN ${action}='withdraw' AND state IN ('offered','claimed','ready','released') THEN 'unavailable'
      WHEN ${action}='release' AND state='ready' AND created_at>now()-interval '30 seconds' THEN 'released'
      ELSE state END WHERE id=${id}::uuid AND requester=${staff(req).userId}::uuid RETURNING state`.execute(db);
    return stateRow(result.rows);
  });

  async function station(req:FastifyRequest,branchId:string) {
    const s=staff(req);
    await requireHumanSession(db,s);
    await requireForSession(db,s,"report.view");
    await assertBranch(db,s.userId,branchId);
    return s;
  }
  app.post("/receipt-station/:branchId/next",{config:{rateLimit:{max:120,timeWindow:"1 minute"}}},async req=>{
    const {branchId}=branchParam.parse(req.params);
    const s=await station(req,branchId);
    const beat=await sql`INSERT INTO platform.receipt_print_station(branch_id,seen_at) VALUES(${branchId}::uuid,now())
      ON CONFLICT(branch_id) DO UPDATE SET seen_at=now() WHERE platform.receipt_print_station.seen_at<now()-interval '6 seconds'
      RETURNING branch_id`.execute(db);
    if(beat.rows.length) await sql`DELETE FROM platform.receipt_print_job WHERE id IN
      (SELECT id FROM platform.receipt_print_job WHERE created_at<now()-interval '7 days' LIMIT 100)`.execute(db);
    const rows=await sql`UPDATE platform.receipt_print_job SET state='claimed',station_session=${s.sessionId}::uuid
      WHERE id=(SELECT id FROM platform.receipt_print_job WHERE branch_id=${branchId}::uuid AND state='offered'
        AND created_at>now()-interval '20 seconds' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id,invoice_id AS "invoiceId"`.execute(db);
    return {job:rows.rows[0]??null};
  });
  app.post("/receipt-station/:branchId/jobs/:id",async req=>{
    const {branchId,id}=branchParam.merge(idParam).parse(req.params);
    const {action}=z.object({action:z.enum(["ready","start","done","unavailable","unknown"])}).parse(req.body);
    const s=await station(req,branchId);
    const from={ready:["claimed"],start:["released"],done:["printing"],unavailable:["claimed","ready","released","printing"],unknown:["printing"]}[action];
    const next={ready:"ready",start:"printing",done:"done",unavailable:"unavailable",unknown:"unknown"}[action];
    const result=await sql<{state:string}>`UPDATE platform.receipt_print_job SET state=${next},touched_at=now()
      WHERE id=${id}::uuid AND branch_id=${branchId}::uuid AND station_session=${s.sessionId}::uuid
        AND state=ANY(${from}::text[]) AND (${action}<>'start' OR created_at>now()-interval '30 seconds') RETURNING state`.execute(db);
    if (result.rows[0]) return {state:next,granted:action==="start"};
    const row=await sql<{state:string}>`SELECT state FROM platform.receipt_print_job WHERE id=${id}::uuid
      AND branch_id=${branchId}::uuid AND station_session=${s.sessionId}::uuid`.execute(db);
    return {...stateRow(row.rows),granted:false};
  });
}
