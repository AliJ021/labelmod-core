import type { LowStockReady } from "./dashboard-operations.ts";
import { formatCount, formatQty } from "./format.ts";

export function lowStockCondition(threshold: string): string {
  return /^0+(?:\.0+)?$/.test(threshold)
    ? "موجودی قابل‌فروش صفر است"
    : `موجودی قابل‌فروش برابر با ${formatQty(threshold)} یا کمتر است`;
}

export function lowStockSummary(data: LowStockReady): string {
  if (!data.total) return "موردی در محدودهٔ کمبود نیست";
  const condition = lowStockCondition(data.threshold);
  const counts = data.breakdown;
  if (!counts) return condition;
  const details = [
    counts.negative && `${formatCount(counts.negative)} ردیف با موجودی فیزیکی منفی`,
    counts.empty && `${formatCount(counts.empty)} ردیف با موجودی فیزیکی صفر`,
    counts.held && `${formatCount(counts.held)} ردیف با رزرو کامل`,
    counts.low && `${formatCount(counts.low)} ردیف با موجودی قابل‌فروش مثبت`,
  ].filter(Boolean);
  return [condition, ...details].join(" · ");
}
