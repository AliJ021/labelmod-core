import assert from "node:assert/strict";
import { test } from "node:test";
import { availabilityReason } from "../src/reports/stock-availability.ts";

test("zero sellable stock does not imply negative physical stock", () => {
  assert.equal(availabilityReason("0.000", "0.000"), "موجودی فیزیکی صفر است");
  assert.equal(availabilityReason("-0.001", "0.000"), "موجودی فیزیکی منفی است");
  assert.equal(availabilityReason("0", "1"), "موجودی فیزیکی صفر است · رزرو بیشتر از موجودی است");
  assert.equal(availabilityReason("1.125", "1.125"), "تمام موجودی رزرو شده");
  assert.equal(availabilityReason("1.125", "1.126"), "رزرو بیشتر از موجودی است");
  assert.equal(availabilityReason("99999999999.999", "99999999999.998"), "بخشی از موجودی رزرو شده");
  assert.equal(availabilityReason("1", "0"), "قابل‌فروش");
});

test("stock and sale restrictions remain independently observable", () => {
  const active = { product_status: "active", variation_status: "active", warehouse_active: true, warehouse_kind: "store" };
  assert.equal(availabilityReason("1", "0", { ...active, variation_status: "paused" }), "فروش این تنوع متوقف است");
  assert.equal(availabilityReason("1", "0", { ...active, variation_status: "preorder" }), "فقط پیش‌فروش");
  assert.equal(availabilityReason("1", "1", { ...active, variation_status: "archived", product_status: "archived" }),
    "کالا بایگانی شده · تنوع بایگانی شده · تمام موجودی رزرو شده");
});
