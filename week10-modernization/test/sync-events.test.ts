import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyChange, backfillRow, stockChanges, toCents } from "../services/sync/events.ts";

const event = (type: string, payload: unknown) => ({ id: 1, eventId: "e1", type, payload });

describe("sync event rules", () => {
  it("turns an adjustment into one change", () => {
    assert.deepEqual(stockChanges(event("inventory.adjusted", { sku: "A-1", delta: 5 })), [
      { sku: "A-1", delta: 5 },
    ]);
  });

  it("turns an order into a negative change per line", () => {
    const changes = stockChanges(
      event("order.placed", {
        orderId: 4,
        lines: [
          { sku: "A-1", qty: 2 },
          { sku: "B-2", qty: 1 },
        ],
      }),
    );
    assert.deepEqual(changes, [
      { sku: "A-1", delta: -2 },
      { sku: "B-2", delta: -1 },
    ]);
  });

  it("skips malformed lines and payloads", () => {
    assert.deepEqual(stockChanges(event("inventory.adjusted", { sku: 3, delta: "x" })), []);
    assert.deepEqual(
      stockChanges(event("order.placed", { lines: [{ sku: "A-1", qty: 0 }, { qty: 1 }] })),
      [],
    );
    assert.deepEqual(stockChanges(event("order.placed", null)), []);
  });

  it("leaves unknown event types for someone else", () => {
    assert.equal(stockChanges(event("user.created", {})), undefined);
  });

  it("stops at zero and counts the shortfall as oversold", () => {
    assert.deepEqual(applyChange({ onHand: 3, oversold: 0 }, -2), { onHand: 1, oversold: 0 });
    assert.deepEqual(applyChange({ onHand: 3, oversold: 0 }, -5), { onHand: 0, oversold: 2 });
    assert.deepEqual(applyChange({ onHand: 0, oversold: 2 }, -1), { onHand: 0, oversold: 3 });
    assert.deepEqual(backfillRow(-4), { onHand: 0, oversold: 4 });
    assert.deepEqual(backfillRow(12), { onHand: 12, oversold: 0 });
  });

  it("fills backorders before adding to on hand, matching the monolith's count", () => {
    assert.deepEqual(applyChange({ onHand: 0, oversold: 5 }, 3), { onHand: 0, oversold: 2 });
    assert.deepEqual(applyChange({ onHand: 0, oversold: 5 }, 8), { onHand: 3, oversold: 0 });
    // Legacy went 15 -> -5 -> -2 -> 3; the new service ends on the same 3.
    let level = backfillRow(15);
    for (const delta of [-20, 3, 5]) level = applyChange(level, delta);
    assert.deepEqual(level, { onHand: 3, oversold: 0 });
  });

  it("keeps prices as whole cents", () => {
    assert.equal(toCents("4.50"), 450);
    assert.equal(toCents("0.29"), 29);
    assert.equal(toCents("12.00"), 1200);
  });
});
