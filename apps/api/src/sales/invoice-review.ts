import { sql, type Transaction } from "kysely";
import { z } from "zod";
import type { Database } from "../db/types.ts";
import type { ResolvedSession } from "../auth/service.ts";
import { requireForSession } from "../auth/permission.ts";
import { requireHumanSession } from "../auth/human-session.ts";
import { setActor } from "../lib/idempotency.ts";
import { assertBranch } from "./scope.ts";
import { InvoiceError } from "./invoice.ts";

type Tx = Transaction<Database>;
export const reviewBody = z.discriminatedUnion("hold", [
  z.object({ hold: z.literal(true), mode: z.enum(["temporary", "manager"]).default("temporary"),
    reason: z.string().trim().min(1).max(200) }).strict(),
  z.object({ hold: z.literal(false), requestId: z.uuid().optional(),
    reason: z.string().trim().min(1).max(200) }).strict(),
]);

async function lockInvoice(tx: Tx, s: ResolvedSession, id: string) {
  const inv = await tx.selectFrom("sales.invoice").select(["branch_id","status","created_by","channel"])
    .where("id","=",id).forUpdate().executeTakeFirst();
  if (!inv) throw new InvoiceError("invoice_not_found","فاکتور یافت نشد",404);
  await assertBranch(tx,s.userId,inv.branch_id);
  return inv;
}

function stale(): never {
  throw new InvoiceError("review_changed","وضعیت بررسی تغییر کرده است. فاکتور را دوباره باز کنید.");
}

// The decision and its financial effect must commit together. Never unlock first in the UI.
export async function resolveManagerReview(tx: Tx, s: ResolvedSession, id: string,
  requestId: string | undefined, reason: string, decision: "resume" | "cancel" | "refund") {
  const inv = await lockInvoice(tx,s,id);
  await requireHumanSession(tx,s);
  await requireForSession(tx,s,"invoice.cancel");
  await requireForSession(tx,s,"report.view");
  if (inv.status !== "draft" || !requestId) stale();
  if (!reason.trim()) throw new InvoiceError("reason_required","دلیل تصمیم را وارد کنید.",422);
  const removed = await sql`DELETE FROM sales.invoice_review WHERE invoice_id=${id}::uuid
    AND manager_request_id=${requestId}::uuid RETURNING invoice_id`.execute(tx);
  if (!removed.rows.length) stale();
  if (decision === "resume") {
    // Restore the normal unpaid checkout window. Paid carts must never expire.
    await sql`UPDATE sales.checkout_hold SET expires_at=now()+interval '10 minutes'
      WHERE invoice_id=${id}::uuid AND state='active' AND review_at IS NULL
      AND NOT EXISTS (SELECT FROM treasury.payment WHERE invoice_id=${id}::uuid
        AND status NOT IN ('failed','reversed'))`.execute(tx);
  }
  await sql`SELECT platform.audit(${"invoice.manager_"+decision},'invoice',${id}::text,
    jsonb_build_object('requestId',${requestId}::uuid,'reason',${reason}::text),${s.userId}::uuid)`.execute(tx);
}

export async function changeReview(tx: Tx, s: ResolvedSession, id: string, body: z.infer<typeof reviewBody>) {
  const inv = await lockInvoice(tx,s,id);
  const current = (await sql<{manager_request_id:string|null; reason:string; actor_id:string}>`
    SELECT manager_request_id, reason, actor_id FROM sales.invoice_review WHERE invoice_id=${id}::uuid`.execute(tx)).rows[0];
  if (!body.hold && (current?.manager_request_id || body.requestId)) {
    return resolveManagerReview(tx,s,id,body.requestId,body.reason,"resume");
  }
  if (inv.status === "draft" && inv.created_by === s.userId) {
    await requireForSession(tx,s,inv.channel === "instagram" ? "instagram.pos.sell" : "sale.create");
  } else await requireForSession(tx,s,"invoice.cancel");
  await setActor(tx,s.userId);
  if (!body.hold) {
    if (!current) return;
    await sql`DELETE FROM sales.invoice_review WHERE invoice_id=${id}::uuid AND manager_request_id IS NULL`.execute(tx);
  } else {
    const manager = body.mode === "manager";
    if (current) {
      if (!!current.manager_request_id === manager && current.reason === body.reason && current.actor_id === s.userId) return;
      stale();
    }
    if (!["draft","finalized","paid","partially_returned"].includes(inv.status)
      || (manager && (inv.status !== "draft" || !["pos","instagram"].includes(inv.channel))))
      throw new InvoiceError("invalid_state","این سند قابل تعلیق نیست.");
    if (inv.status === "draft") {
      const payments = await tx.selectFrom("treasury.payment").select("status")
        .where("invoice_id","=",id).where("status","not in",["failed","reversed"]).execute();
      if (payments.some(p => ["initiated","pending","unknown"].includes(p.status)))
        throw new InvoiceError("payment_review_required","ابتدا نتیجهٔ دریافت وجه روشن شود.");
      if (manager) {
        // Preserve existing stock. For legacy paid drafts first secure any missing reservation.
        const active = await sql`UPDATE sales.checkout_hold SET expires_at=NULL
          WHERE invoice_id=${id}::uuid AND state='active' RETURNING invoice_id`.execute(tx);
        if (payments.length && !active.rows.length)
          await sql`SELECT sales.prepare_checkout(${id}::uuid,'review')`.execute(tx);
      }
    }
    const requestId = manager ? crypto.randomUUID() : null;
    await sql`INSERT INTO sales.invoice_review(invoice_id,reason,actor_id,manager_request_id)
      VALUES(${id}::uuid,${body.reason},${s.userId}::uuid,${requestId}::uuid)`.execute(tx);
    if (manager) {
      await sql`SELECT platform.audit('invoice.manager_hold','invoice',${id}::text,
        jsonb_build_object('requestId',${requestId}::uuid,'reason',${body.reason}::text),${s.userId}::uuid)`.execute(tx);
      return;
    }
  }
  await sql`SELECT platform.audit(${body.hold ? "invoice.hold" : "invoice.resume"},'invoice',${id}::text,
    jsonb_build_object('reason',${body.reason}::text),${s.userId}::uuid)`.execute(tx);
}
