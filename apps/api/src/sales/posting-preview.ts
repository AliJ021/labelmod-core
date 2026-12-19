import { sql } from "kysely";
import type { Db } from "../db/client.ts";

// One read snapshot. No posting functions, numbering, draft writes or payment replay.
// Refunds have their own journal. Replacement credit is not a second tender.
export async function postingPreview(db: Db, scope: string[] | "all", batch: string, page: number) {
  return db.transaction().setIsolationLevel("repeatable read").execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const invoices = await sql<{number:string|null; day:string; amount:string}>`
      SELECT number, platform.business_date(occurred_at)::text AS day, payable_amount::text AS amount
      FROM sales.unposted_revenue
      WHERE batch_id=${batch}::uuid
        AND (${scope==="all"?null:scope}::uuid[] IS NULL OR branch_id=ANY(${scope==="all"?null:scope}::uuid[]))
      ORDER BY occurred_at, invoice_id LIMIT 51 OFFSET ${page*50}`.execute(tx);
    if (!invoices.rows.length) return { invoices: [], more:false, days:[] };
    const days = await sql<{
      day:string; count:number; gross:string; discount:string; shipping:string; tax:string;
      payable:string; cogs:string; exchanged:string; allocated:string; receipts:string; receivable:string;
      returns:number; uncertain:boolean; existing:boolean; closed:boolean; costMismatch:boolean;
    }>`
      WITH lines AS (
        SELECT platform.business_date(i.occurred_at) AS sold, i.id,i.customer_id,i.payable_amount,i.cogs_amount,
          i.gross_amount,i.discount_amount,i.tax_amount,i.shipping_amount, sales.exchange_in(i.id) AS transfer,
          sales.receipt_allocated(i.id) AS allocated, paid.amount AS receipts, paid.uncertain,
          EXISTS(SELECT FROM sales.sale_return sr WHERE sr.invoice_id=i.id AND sr.status='posted') AS returned,
          EXISTS(SELECT FROM ledger.journal_entry e WHERE e.kind IN ('sale_shift','shift_cogs')
            AND (e.ref_id=i.id OR (e.ref_type='posting_batch' AND e.ref_id=i.posting_batch_id))) AS existing,
          i.cogs_amount IS DISTINCT FROM (SELECT -sum(value_delta) FROM inventory.stock_movement
            WHERE ref_type='invoice' AND ref_id=i.id AND kind='sale') AS cost_mismatch
        FROM sales.invoice i JOIN ledger.posting_batch b ON i.posting_batch_id=b.id AND b.status='open'
        CROSS JOIN LATERAL (
          SELECT coalesce(sum(CASE WHEN p.direction='in' THEN p.amount ELSE -p.amount END)
                   FILTER (WHERE m.kind<>'credit' AND p.status IN ('succeeded','settled','reconciled')),0) AS amount,
                 coalesce(bool_or(p.status IN ('pending','initiated','unknown') OR
                   (p.status IN ('succeeded','settled','reconciled') AND
                     platform.business_date(p.occurred_at)<>platform.business_date(i.occurred_at))),false) AS uncertain
          FROM treasury.payment p JOIN treasury.payment_method m ON m.code=p.method_code WHERE p.invoice_id=i.id
        ) paid
        WHERE b.id=${batch}::uuid AND b.branch_id=i.branch_id
          AND (${scope==="all"?null:scope}::uuid[] IS NULL OR i.branch_id=ANY(${scope==="all"?null:scope}::uuid[]))
          AND i.status IN ('finalized','paid','partially_returned','returned')
      )
      SELECT sold::text AS day, count(*)::int AS count, sum(gross_amount)::text AS gross,
        sum(discount_amount)::text AS discount, sum(shipping_amount)::text AS shipping, sum(tax_amount)::text AS tax,
        sum(payable_amount)::text AS payable, sum(cogs_amount)::text AS cogs, sum(transfer)::text AS exchanged,
        sum(allocated)::text AS allocated, sum(receipts)::text AS receipts, sum(payable_amount-transfer-receipts)::text AS receivable,
        count(*) FILTER(WHERE returned)::int AS returns,
        bool_or(uncertain OR payable_amount<transfer+receipts OR
          (customer_id IS NULL AND payable_amount<>transfer+receipts)) AS uncertain,
        bool_or(existing) AS existing, bool_or(cost_mismatch) AS "costMismatch",
        NOT EXISTS(SELECT FROM ledger.fiscal_year WHERE sold BETWEEN starts_on AND ends_on AND status='open') AS closed
      FROM lines GROUP BY sold ORDER BY sold`.execute(tx);
    return { invoices: invoices.rows.slice(0,50), more: invoices.rows.length>50, days: days.rows };
  });
}
