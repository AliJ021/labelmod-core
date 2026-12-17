import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import type { ResolvedSession } from "../auth/service.ts";
import { AuthError } from "../auth/service.ts";
import { requireHumanSession } from "../auth/human-session.ts";
import { requireForSession } from "../auth/permission.ts";
import type { Db } from "../db/client.ts";
import { ScopeError } from "../sales/scope.ts";
import { InvoiceError } from "../sales/invoice.ts";

const uuid=z.string().uuid();
const branch={branchId:uuid};
const target={...branch,invoiceId:uuid};
const request=z.discriminatedUnion("action",[
  z.object({action:z.literal("branches")}),
  z.object({...branch,action:z.literal("policy"),delay:z.number().int().min(0).max(365),agent:uuid.nullable()}),
  z.object({...branch,action:z.literal("list"),view:z.enum(["today","late","all","finished"]),
    channel:z.enum(["all","pos","instagram","web"]),search:z.string().trim().max(80),offset:z.number().int().min(0).max(10000000)}),
  z.object({...target,action:z.literal("detail")}),
  z.object({...target,action:z.literal("call"),version:z.number().int().nonnegative(),
    note:z.string().trim().max(1500),outcome:z.enum(["done","retry","issue","declined","wrong"]),
    next:z.iso.date().nullable(),score:z.number().int().min(1).max(5).nullable()}),
  z.object({...branch,action:z.literal("month"),ago:z.number().int().min(0).max(23)})
]);

// Derive the exact boundaries of a Persian month from the branch business day,
// including last Esfand. No dependence on a pre-populated calendar table.
function monthBounds(today:string,ago:number) {
  const format=new Intl.DateTimeFormat("en-US-u-ca-persian-nu-latn",{timeZone:"UTC",year:"numeric",month:"numeric"});
  const cursor=new Date(today+"T12:00:00Z");
  const iso=()=>cursor.toISOString().slice(0,10);
  const move=(days:number)=>cursor.setUTCDate(cursor.getUTCDate()+days);
  for(let n=0;n<ago;n++){
    const current=format.format(cursor);
    while(format.format(cursor)===current)move(-1);
  }
  const key=format.format(cursor);
  while(format.format(cursor)===key)move(1);
  const end=iso();
  move(-1);
  while(format.format(cursor)===key)move(-1);
  move(1);
  return {start:iso(),end};
}

const eligible=sql`i.status IN ('finalized','partially_returned','returned') AND i.channel IN ('pos','instagram','web')
  AND NOT EXISTS(SELECT FROM sales.exchange e WHERE e.replacement_invoice_id=i.id)`;
const allowed=(user:string,op:string)=>sql`EXISTS (
  SELECT FROM identity.user_role ur JOIN identity.permission_rule pr ON pr.role_code=ur.role_code
  WHERE ur.user_id=${user}::uuid AND (ur.branch_id IS NULL OR ur.branch_id=b.id)
    AND pr.operation=${op} AND pr.allowed AND pr.needs_approval_from IS NULL AND ur.role_code<>'web')`;

export function registerCrm(app:FastifyInstance,db:Db) {
  app.post("/crm",async(req,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!req.session) throw new AuthError("no_session","وارد نشده‌اید");
    const s=req.session as ResolvedSession;
    const q=request.parse(req.body);
    return db.transaction().execute(async trx=>{
      await requireHumanSession(trx,s);
      await requireForSession(trx,s,"crm.followup");
      const places=(await sql<{id:string;name:string;manage:boolean}>`
        SELECT b.id,b.name,${allowed(s.userId,"crm.manage")} AS manage FROM platform.branch b
        WHERE b.is_active AND ${allowed(s.userId,"crm.followup")} ORDER BY b.name`.execute(trx)).rows;
      if(q.action==="branches") return {places};
      const place=places.find(p=>p.id===q.branchId);
      if(!place) throw new ScopeError("دسترسی پیگیری در این شعبه ندارید.");
      const branchId=place.id;
      const today=(await sql<{day:string}>`SELECT platform.business_date()::text AS day`.execute(trx)).rows[0]!.day;
      const agents=async()=> (await sql<{id:string;name:string}>`SELECT DISTINCT u.id,u.full_name AS name FROM identity.app_user u
        JOIN identity.user_role ur ON ur.user_id=u.id JOIN identity.permission_rule pr ON pr.role_code=ur.role_code
        WHERE u.is_active AND ur.role_code<>'web' AND (ur.branch_id IS NULL OR ur.branch_id=${branchId}::uuid)
          AND pr.operation='crm.followup' AND pr.allowed AND pr.needs_approval_from IS NULL ORDER BY name`.execute(trx)).rows;
      if(q.action==="policy" || q.action==="month"){
        if(!place.manage) throw new ScopeError("این بخش برای مدیر پیگیری است.");
        await requireForSession(trx,s,"crm.manage");
        if(q.action==="month"){
          const {start,end}=monthBounds(today,q.ago);
          const scores=await sql`SELECT u.full_name AS name,count(*)::int AS responses,round(avg(c.score),2)::text AS average,
              sum(c.score)::int AS points,count(*) FILTER(WHERE c.score<=2)::int AS low
            FROM sales.crm_call c JOIN sales.invoice i ON i.id=c.invoice_id JOIN identity.app_user u ON u.id=c.seller_id
            WHERE i.branch_id=${branchId}::uuid AND c.score IS NOT NULL AND platform.business_date(c.called_at)>=${start}::date
              AND platform.business_date(c.called_at)<${end}::date GROUP BY u.id ORDER BY avg(c.score) DESC,count(*) DESC`.execute(trx);
          return {start,scores:scores.rows};
        }
        if(q.agent && !(await agents()).some(a=>a.id===q.agent)) throw new ScopeError("کارشناس انتخاب‌شده مجوز این شعبه را ندارد.");
        await sql`SELECT platform.set_actor(${s.userId}::uuid)`.execute(trx);
        await sql`INSERT INTO sales.crm_policy(branch_id,delay_days,agent_id,updated_by)
          VALUES(${branchId}::uuid,${q.delay},${q.agent}::uuid,${s.userId}::uuid)
          ON CONFLICT(branch_id) DO UPDATE SET delay_days=excluded.delay_days,agent_id=excluded.agent_id,
          updated_by=excluded.updated_by,updated_at=now()`.execute(trx);
        await sql`SELECT platform.audit('crm.policy','branch',${branchId}::text,${JSON.stringify({agent:q.agent,days:q.delay})}::jsonb)`.execute(trx);
        return {ok:true};
      }
      const policy=(await sql<{delay:number;agent:string|null}>`SELECT delay_days AS delay,agent_id AS agent
        FROM sales.crm_policy WHERE branch_id=${branchId}::uuid FOR SHARE`.execute(trx)).rows[0]??{delay:3,agent:null};
      const assigned=place.manage || !policy.agent || policy.agent===s.userId;
      if(q.action==="list"){
        const search=q.search.replace(/[۰-۹]/g,d=>String(d.charCodeAt(0)-1776));
        const rows=await sql<{matches:number;invoices:number}>`WITH queue AS (
          SELECT i.id,i.customer_id,i.channel,sales.invoice_display_number(i.id) AS number,i.status,
            c.full_name AS customer,u.full_name AS seller,i.occurred_at AS sold,
            a.outcome,coalesce(a.next_day,platform.business_date(i.occurred_at)+${policy.delay}::int) AS due,
            coalesce(a.outcome IN ('done','declined','wrong'),false) AS closed,
            coalesce(c.mobile_normalized ~ '^09[0-9]{9}$',false) AS reachable
          FROM sales.invoice i LEFT JOIN sales.customer c ON c.id=i.customer_id
          JOIN identity.app_user u ON u.id=coalesce(i.seller_id,i.created_by)
          LEFT JOIN LATERAL (SELECT outcome,next_day FROM sales.crm_call WHERE invoice_id=i.id ORDER BY attempt DESC LIMIT 1) a ON true
          WHERE ${eligible} AND i.branch_id=${branchId}::uuid AND (${q.channel}='all' OR i.channel=${q.channel})
            AND (${search}='' OR strpos(c.full_name,${q.search})>0 OR strpos(c.mobile_normalized,${search})>0
                OR strpos(sales.invoice_display_number(i.id),${search})>0))
          ,filtered AS (
          SELECT *,CASE WHEN ${q.view}='today' THEN customer_id ELSE id END AS bucket
          FROM queue WHERE (${q.view}='all' OR (${q.view}='finished' AND closed)
            OR (${assigned} AND NOT closed AND reachable AND
              ((${q.view}='today' AND due=${today}::date) OR (${q.view}='late' AND due<${today}::date))))
          ), groups_page AS (
            SELECT bucket,max(sold) AS latest,count(*) OVER()::int AS matches,
              (sum(count(*)) OVER())::int AS invoices
            FROM filtered GROUP BY bucket ORDER BY latest DESC,bucket LIMIT 25 OFFSET ${q.offset}
          )
          SELECT id,channel,number,status,customer,seller,sold,outcome,due::text AS due,closed,reachable,
            matches,invoices,bucket AS "groupKey"
          FROM filtered JOIN groups_page USING(bucket)
          ORDER BY latest DESC,bucket,sold DESC,id`.execute(trx);
        return {today,policy,assigned,matches:rows.rows[0]?.matches??0,agents:place.manage?await agents():[],invoices:rows.rows[0]?.invoices??0,more:(rows.rows[0]?.matches??0)>q.offset+25,rows:rows.rows};
      }
      const item=(await sql<{seller:string;mobile:string|null;rate:boolean}>`SELECT coalesce(i.seller_id,i.created_by) AS seller,
        c.mobile_normalized AS mobile,(u.is_active AND NOT EXISTS(SELECT FROM identity.user_role WHERE user_id=u.id AND role_code='web')
        AND u.id<>${s.userId}::uuid) AS rate,i.payable_amount::text AS total,b.name AS branch
        FROM sales.invoice i JOIN platform.branch b ON b.id=i.branch_id LEFT JOIN sales.customer c ON c.id=i.customer_id
        JOIN identity.app_user u ON u.id=coalesce(i.seller_id,i.created_by)
        WHERE ${eligible} AND i.id=${q.invoiceId}::uuid AND i.branch_id=${branchId}::uuid FOR UPDATE OF i`.execute(trx)).rows[0];
      if(!item) throw new ScopeError("فاکتور در این شعبه یافت نشد.");
      const history=(await sql<{outcome:string;attempt:number}>`SELECT c.attempt,c.outcome,c.note,c.score,c.next_day::text AS next,
        c.called_at AS at,u.full_name AS agent FROM sales.crm_call c JOIN identity.app_user u ON u.id=c.agent_id
        WHERE c.invoice_id=${q.invoiceId}::uuid ORDER BY c.attempt DESC`.execute(trx)).rows;
      const last=history[0];
      await sql`SELECT platform.set_actor(${s.userId}::uuid)`.execute(trx);
      if(q.action==="call"){
        if(!assigned || !item.mobile) throw new ScopeError("ثبت تماس برای این فاکتور مجاز نیست.");
        if((last?.attempt??0)!==q.version || (last && !["retry","issue"].includes(last.outcome)))
          throw new InvoiceError("crm_changed","نتیجه قبلاً ثبت شده است. فهرست را تازه کنید.");
        const follow=q.outcome==="retry" || q.outcome==="issue";
        if(follow!==!!q.next || (q.next && q.next<=today) || (q.score!==null && (!item.rate || q.outcome!=="done"))
          || (q.outcome==="issue" && !q.note)) throw new InvoiceError("crm_fields","تاریخ پیگیری، شرح مشکل و امتیاز را بررسی کنید.",422);
        await sql`INSERT INTO sales.crm_call(invoice_id,attempt,agent_id,seller_id,outcome,note,score,next_day)
          VALUES(${q.invoiceId}::uuid,${q.version+1},${s.userId}::uuid,${item.seller}::uuid,${q.outcome},${q.note},${q.score},${q.next}::date)`.execute(trx);
        await sql`SELECT platform.audit('crm.call','invoice',${q.invoiceId}::text,'{}'::jsonb)`.execute(trx);
        return {ok:true};
      }
      const products=(await sql`SELECT p.name_internal AS name,v.sku,v.color,v.size,l.qty::text,l.returned_qty::text AS returned,
        l.net_amount::text AS amount,i.id<>${q.invoiceId}::uuid AS replacement FROM sales.invoice i
        JOIN sales.invoice_line l ON l.invoice_id=i.id JOIN catalog.variation v ON v.id=l.variation_id
        JOIN catalog.product p ON p.id=v.product_id WHERE i.branch_id=${branchId}::uuid AND (i.id=${q.invoiceId}::uuid OR i.id IN
          (SELECT id FROM sales.receipt_members(${q.invoiceId}::uuid))) ORDER BY i.occurred_at,l.line_no`.execute(trx)).rows;
      await sql`SELECT platform.audit('crm.detail','invoice',${q.invoiceId}::text,'{}'::jsonb)`.execute(trx);
      return {...item,history,products};
    });
  });
}
