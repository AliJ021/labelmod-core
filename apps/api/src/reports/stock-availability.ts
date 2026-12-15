interface SaleContext {
  product_status: string;
  variation_status: string;
  warehouse_active: boolean;
  warehouse_kind: string;
}

// platform.qty is numeric(14,3). Compare integer thousandths, never the clamped available quantity.
function thousandths(qty: string): bigint {
  const [whole, fraction = ""] = qty.split(".");
  return BigInt(whole + fraction.padEnd(3, "0"));
}

/** inventory.low_stock already limits rows to active, sellable locations and variants. */
export function availabilityReason(onHand: string, reserved: string, context?: SaleContext): string {
  const stock = thousandths(onHand);
  const held = thousandths(reserved);
  const reasons: string[] = [];
  if (context) {
    if (context.product_status === "archived") reasons.push("کالا بایگانی شده");
    switch (context.variation_status) {
      case "paused": reasons.push("فروش این تنوع متوقف است"); break;
      case "archived": reasons.push("تنوع بایگانی شده"); break;
      case "preorder": reasons.push("فقط پیش‌فروش"); break;
    }
    if (!context.warehouse_active) reasons.push("انبار غیرفعال است");
    if (context.warehouse_kind === "defective") reasons.push("انبار کالای معیوب");
    if (context.warehouse_kind === "transit") reasons.push("کالا در راه است");
  }
  if (stock < 0n) reasons.push("موجودی فیزیکی منفی است");
  if (stock === 0n) reasons.push("موجودی فیزیکی صفر است");
  if (held > 0n) {
    if (held > stock) reasons.push("رزرو بیشتر از موجودی است");
    else if (held === stock) reasons.push("تمام موجودی رزرو شده");
    else reasons.push("بخشی از موجودی رزرو شده");
  }
  return reasons.length ? reasons.join(" · ") : "قابل‌فروش";
}
