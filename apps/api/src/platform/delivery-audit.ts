import { sql } from "kysely";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { sameWooSite, signedWooPost, type WooCallDeps } from "./woocommerce-diagnostics.ts";

const size = 25;
const identity = z.object({ kind: z.enum(["stock", "price", "instore"]), id: z.uuid() });
const report = z.object({
  siteUrl: z.url().max(500), branchId: z.uuid(), warehouseId: z.uuid(),
  items: z.array(identity.extend({ value: z.string().regex(/^-?\d{1,32}$/).nullable() })).max(size),
});
type Store = { siteUrl: string; branchId: string; warehouseId: string; secret: string | undefined };
type Row = {
  id: string; topic: string; created: Date; cause: string; ref: string | null;
  entity: string | null; current: string | null; outdated: boolean | null;
};

function key(row: Row) {
  const kind = ({ "web.stock_push": "stock", "web.price_push": "price", "web.instore_push": "instore" } as Record<string,string>)[row.topic];
  const parsed = identity.safeParse({ kind, id: row.entity });
  return parsed.success ? parsed.data : null;
}

// A read request contains only topic and entity IDs. Do not send the historical payload.
export async function inspectPage(rows: Row[], store: Store, deps: WooCallDeps = {}) {
  const keys = rows.map(key);
  const items = keys.filter(k => k !== null);
  const values = new Map<string,string | null>();
  let issue: string | null = null;
  if (items.length && store.siteUrl && store.warehouseId && store.branchId && store.secret) {
    const reply = await signedWooPost(store, "delivery-audit", {
      items, branchId: store.branchId, warehouseId: store.warehouseId,
    }, deps);
    const parsed = reply.ok && reply.status === 200 ? report.safeParse(reply.body) : null;
    if (!parsed?.success || !sameWooSite(store.siteUrl, parsed.data.siteUrl)
        || store.branchId !== parsed.data.branchId || store.warehouseId !== parsed.data.warehouseId
        || parsed.data.items.length !== items.length
        || parsed.data.items.some((x,i) => x.id !== items[i]?.id || x.kind !== items[i]?.kind)) {
      issue = "پاسخ معتبر برای این صفحه دریافت نشد. اتصال، انبار و نسخهٔ افزونه را بررسی کنید.";
    } else {
      for (const x of parsed.data.items) values.set(x.kind + x.id, x.value);
    }
  } else if (items.length) issue = "تنظیمات اتصال برای مقایسه کامل نیست.";
  return { issue, items: rows.map(({ id, topic, ref, created, cause, current, outdated }, i) => {
    const k = keys[i];
    const site = k ? values.get(k.kind + k.id) ?? null : null;
    const comparison = current === null || site === null ? "unknown" : current === site ? "match" : "different";
    return { id, topic, ref, created, cause, outdated, comparison };
  }) };
}

export async function deliveryAudit(db: Db, store: Store, before?: string) {
  const page = await sql<Row>`
    WITH stopped AS (
      SELECT id, topic, created_at, last_error, payload
        FROM platform.outbox_message
       WHERE status='dead' AND topic LIKE 'web.%'
         AND (${before ?? null}::bigint IS NULL OR id < ${before ?? null}::bigint)
       ORDER BY id DESC LIMIT ${size+1}
    ), measured AS (
      SELECT s.*, v.sku, i.number,
        CASE WHEN s.topic='web.instore_push' THEN i.id ELSE v.id END AS entity,
        CASE WHEN s.topic='web.stock_push' AND v.id IS NOT NULL AND b.row_version IS NOT NULL
             THEN CASE WHEN v.status='active' THEN trim_scale(greatest(0,b.on_hand-b.reserved))::text ELSE '0' END
             WHEN s.topic='web.price_push' THEN p.amount::text
             WHEN s.topic='web.instore_push' AND i.id IS NOT NULL THEN '1' END AS current,
        CASE WHEN s.topic='web.stock_push' THEN s.payload->>'onHand'
             WHEN s.topic='web.price_push' THEN s.payload->>'priceRial' END AS prior
      FROM stopped s
      LEFT JOIN catalog.variation v ON v.id=CASE WHEN s.payload->>'variationId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        THEN (s.payload->>'variationId')::uuid END
        AND (s.topic='web.price_push' OR (s.topic='web.stock_push' AND s.payload->>'warehouseId'=${store.warehouseId}))
      LEFT JOIN inventory.stock_balance b ON b.variation_id=v.id AND b.warehouse_id=nullif(${store.warehouseId},'')::uuid
      LEFT JOIN catalog.price p ON p.variation_id=v.id AND p.valid_to IS NULL
        AND p.price_list=platform.setting_text('web.price_list','default')
      LEFT JOIN sales.invoice i ON i.id=CASE WHEN s.payload->>'invoiceId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        THEN (s.payload->>'invoiceId')::uuid END AND s.topic='web.instore_push'
        AND i.branch_id=nullif(${store.branchId},'')::uuid AND i.channel <> 'web'
    )
    SELECT id::text, topic, created_at AS created, entity, coalesce(sku,number) AS ref, current,
      current <> prior AS outdated,
      CASE WHEN last_error LIKE '%Redirect%' THEN 'redirect'
           WHEN last_error ~ '(401|403)' THEN 'auth'
           WHEN last_error ~ '(429|503)' THEN 'busy' ELSE 'other' END AS cause
      FROM measured ORDER BY measured.id DESC`.execute(db);
  const rows = page.rows.slice(0, size);
  return { ...await inspectPage(rows, store), next: page.rows.length > size ? rows.at(-1)!.id : null };
}
