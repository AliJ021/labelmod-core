import { sql } from "kysely";
import { ForbiddenError, requireForSession, saleOperationFor } from "../auth/permission.ts";
import { requireHumanSession } from "../auth/human-session.ts";
import type { ResolvedSession } from "../auth/service.ts";
import type { Db } from "../db/client.ts";
import { parseMoney } from "../lib/money.ts";
import { InvoiceError, type Invoice, type InvoiceService } from "./invoice.ts";
import { assertBranch, ScopeError } from "./scope.ts";

type Payments = Awaited<ReturnType<InvoiceService["draftPayments"]>>;
type Mode = "original" | "managed";
const operation = "sale.refund_draft";

// The write path calls this again with the locked invoice and payment rows.
export async function draftRefundMode(db: Db, s: ResolvedSession, inv: Invoice, rows: Payments): Promise<Mode> {
  await assertBranch(db,s.userId,inv.branchId);
  await requireHumanSession(db,s);
  const payments = rows.filter(p => !["failed","reversed"].includes(p.status));
  const amount = payments.reduce((sum,p) => sum + parseMoney(p.amount),0n);
  await requireForSession(db,s,operation,{amount});
  // Choose the actor's role in this branch. A manager elsewhere is still a cashier here.
  const sale = saleOperationFor(inv.channel);
  const scoped = await sql<{operation:string; cap:string|null; cancel_cap:string|null}>`
    SELECT a.operation,r.max_amount::text cap,a.max_amount::text cancel_cap FROM identity.user_role ur
    JOIN identity.permission_rule r ON r.role_code=ur.role_code AND r.operation=${operation}
    JOIN identity.permission_rule a ON a.role_code=ur.role_code AND a.operation IN ('invoice.cancel',${sale})
    WHERE ur.user_id=${s.userId}::uuid AND (ur.branch_id IS NULL OR ur.branch_id=${inv.branchId}::uuid)
      AND r.allowed AND r.needs_approval_from IS NULL
      AND a.allowed AND a.needs_approval_from IS NULL`.execute(db);
  const manager = scoped.rows.some(row=>row.operation==="invoice.cancel");
  const required = manager ? "invoice.cancel" : sale;
  await requireForSession(db,s,required,manager ? {amount} : {});
  if (!scoped.rows.some(row => row.operation===required &&
      (row.cap===null || parseMoney(row.cap)>=amount) &&
      (!manager || row.cancel_cap===null || parseMoney(row.cancel_cap)>=amount)))
    throw new ScopeError("مجوز یا سقف بازپرداخت این شعبه کافی نیست.");
  if (manager) return "managed";
  if (inv.createdBy !== s.userId || !["pos","instagram"].includes(inv.channel))
    throw new InvoiceError("draft_owner_mismatch","فقط دریافتی پیش‌نویس خودتان را می‌توانید برگردانید.",403);
  if (inv.reviewReason) throw new InvoiceError("draft_on_hold","ابتدا تعلیق پیش‌نویس باید رفع شود.");
  if (inv.channel === "pos") {
    const shift = await sql`SELECT 1 FROM sales.cash_shift WHERE id=${inv.shiftId}::uuid
      AND user_id=${s.userId}::uuid AND branch_id=${inv.branchId}::uuid AND status='open'
      AND sale_ended_at IS NULL AND (sale_cutoff_at IS NULL OR sale_cutoff_at>clock_timestamp())`.execute(db);
    if (!shift.rows.length) throw new InvoiceError("draft_shift_closed","فقط پیش‌نویس شیفت باز خودتان قابل برگشت است.");
  } else {
    const order = await sql`SELECT 1 FROM sales.instagram_order WHERE invoice_id=${inv.id}::uuid`.execute(db);
    if (order.rows.length) throw new ScopeError("سفارش اینستاگرام را از بخش سفارش‌ها پیگیری کنید.");
  }
  if (payments.some(p => p.status!=="succeeded" || p.direction!=="in" || p.settlement_id!==null ||
      p.settled_at!==null || parseMoney(p.fee_amount)!==0n))
    throw new InvoiceError("payment_review_required","این دریافت به بررسی مدیر نیاز دارد.");
  return "original";
}

export async function visibleDraftRefundMode(db: Db, s: ResolvedSession, inv: Invoice, rows: Payments) {
  if (inv.status !== "draft" || !rows.some(p=>!["failed","reversed"].includes(p.status))) return null;
  try { return await draftRefundMode(db,s,inv,rows); }
  catch (err) {
    if (err instanceof ForbiddenError || err instanceof ScopeError || err instanceof InvoiceError) return null;
    throw err;
  }
}
