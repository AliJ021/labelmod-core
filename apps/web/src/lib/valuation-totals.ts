import { parseRial } from "./money.ts";
import type { ValuationRow } from "./reports.ts";
import { quantityText, quantityUnits } from "./sale-quantity.ts";

function stockUnits(qty: string): bigint {
  const negative = qty.startsWith("-");
  const units = quantityUnits(negative ? qty.slice(1) : qty);
  if (units === null) throw new TypeError("تعداد موجودی در پاسخ گزارش معتبر نیست.");
  return negative ? -units : units;
}

function stockText(units: bigint): string {
  return units < 0n ? "-" + quantityText(-units) : quantityText(units);
}

export function valuationTotals(rows: ReadonlyArray<Pick<ValuationRow, "onHand" | "reserved" | "available" | "totalValue">>) {
  let physical = 0n, reserved = 0n, sellable = 0n, value = 0n;
  for (const row of rows) {
    physical += stockUnits(row.onHand);
    reserved += stockUnits(row.reserved);
    // Each warehouse has its own eligibility and reservation floor.
    sellable += stockUnits(row.available);
    value += parseRial(row.totalValue);
  }
  return { onHand: stockText(physical), reserved: stockText(reserved), available: stockText(sellable), value };
}
