import { test } from "node:test";
import assert from "node:assert/strict";
import { valuationTotals } from "../src/lib/valuation-totals.ts";

test("stock sums preserve fractional units, signed balances and large integer values", () => {
  const rows = [
    {onHand: "99999999999.999", reserved: "0.001", available: "99999999999.998", totalValue: "9007199254740993"},
    {onHand: "0.001", reserved: "0.000", available: "0.000", totalValue: "7"},
  ];
  assert.deepEqual(valuationTotals(rows), {onHand: "100000000000", reserved: "0.001", available: "99999999999.998", value: 9007199254741000n});
  assert.equal(valuationTotals([{...rows[0]!, onHand: "-0.125"}]).onHand, "-0.125");
  assert.deepEqual(valuationTotals([]), {onHand: "0", reserved: "0", available: "0", value: 0n});
  assert.throws(() => valuationTotals([{...rows[0]!, available: ""}]));
});
