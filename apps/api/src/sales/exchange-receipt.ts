import { sql } from "kysely";
import type { Executor } from "./invoice.ts";

interface ReceiptLine {
  id: string; owner: string; lineNo: number; variationId: string; productName: string; sku: string;
  color: string | null; size: string | null; qty: string; unitPrice: string; listPrice: string | null;
  netAmount: string; taxAmount: string; grossAmount: string; discountReason: string | null; priceOverrideReason: string | null;
}
interface ExchangeEvent {
  id: string; at: string; removed: string; added: string; collect: string; refund: string;
}

/** Current customer receipt, assembled from immutable sales and posted returns in one snapshot. */
export async function readExchangeReceipt(db: Executor, invoiceId: string) {
  const result = await sql<{root: string; soldAt: Date; payable: string; received: string; due: string; shipping: string;
    lines: ReceiptLine[]; history: ExchangeEvent[] }>`
    WITH root AS (SELECT sales.exchange_receipt_root(${invoiceId}::uuid) id)
    SELECT root.id AS root,original.occurred_at AS "soldAt",t.payable::text,t.received::text,t.due::text,t.shipping::text,
      coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."owner",x."lineNo") FROM (
        SELECT l.id,l.invoice_id AS owner,l.line_no AS "lineNo",v.id AS "variationId",p.name_internal AS "productName",
          v.sku,v.color,v.size,(l.qty-l.returned_qty)::text AS qty,l.unit_price::text AS "unitPrice",l.list_price::text AS "listPrice",
          (l.net_amount-r.net)::text AS "netAmount",(l.tax_amount-r.tax)::text AS "taxAmount",
          round((l.qty-l.returned_qty)*l.unit_price)::text AS "grossAmount",l.discount_reason AS "discountReason",
          l.price_override_reason AS "priceOverrideReason"
        FROM sales.receipt_members(root.id) m JOIN sales.invoice_line l ON l.invoice_id=m.id
        JOIN catalog.variation v ON v.id=l.variation_id JOIN catalog.product p ON p.id=v.product_id
        CROSS JOIN LATERAL (SELECT coalesce(sum(rl.net_amount),0) net,coalesce(sum(rl.tax_amount),0) tax
          FROM sales.sale_return_line rl JOIN sales.sale_return sr ON sr.id=rl.return_id
          WHERE rl.invoice_line_id=l.id AND sr.status='posted') r WHERE l.qty>l.returned_qty
      ) x),'[]'::jsonb) AS lines,
      (SELECT jsonb_agg(jsonb_build_object('id',e.id,'at',e.created_at,'collect',e.collect_amount::text,'refund',e.refund_amount::text,
        'removed',(SELECT string_agg(concat_ws(' · ',p.name_internal,v.color,v.size)||' × '||trim_scale(rl.qty)::text,'، ' ORDER BY l.line_no)
          FROM sales.sale_return_line rl JOIN sales.invoice_line l ON l.id=rl.invoice_line_id JOIN catalog.variation v ON v.id=l.variation_id
          JOIN catalog.product p ON p.id=v.product_id WHERE rl.return_id=e.return_id),
        'added',(SELECT string_agg(concat_ws(' · ',p.name_internal,v.color,v.size)||' × '||trim_scale(l.qty)::text,'، ' ORDER BY l.line_no)
          FROM sales.invoice_line l JOIN catalog.variation v ON v.id=l.variation_id JOIN catalog.product p ON p.id=v.product_id
          WHERE l.invoice_id=e.replacement_invoice_id)) ORDER BY e.created_at,e.id)
        FROM sales.exchange e WHERE e.receipt_root_id=root.id) AS history
    FROM root JOIN sales.invoice original ON original.id=root.id CROSS JOIN LATERAL sales.exchanged_receipt_totals(root.id) t`.execute(db);
  const row = result.rows[0];
  if (!row) return null;
  const lines = row.lines.map(line => ({
    ...line, unitPrice: BigInt(line.unitPrice), listPrice: line.listPrice === null ? null : BigInt(line.listPrice),
    netAmount: BigInt(line.netAmount), discountAmount: BigInt(line.grossAmount)-BigInt(line.netAmount),
  }));
  const netAmount = lines.reduce((sum,l) => sum+l.netAmount,0n);
  const discountAmount = lines.reduce((sum,l) => sum+l.discountAmount,0n);
  return { root: row.root, occurredAt: row.soldAt, showVariationSize: true, history: row.history ?? [], remaining: row.due, lines, netAmount, discountAmount,
    grossAmount: netAmount+discountAmount, taxAmount: row.lines.reduce((sum,l) => sum+BigInt(l.taxAmount),0n),
    shippingAmount: BigInt(row.shipping), payableAmount: BigInt(row.payable), paidAmount: BigInt(row.received) };
}
