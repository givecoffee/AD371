import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createLegacyHandler } from "../services/legacy/app.ts";
import { legacyTimestamp } from "../services/legacy/format.ts";
import type { LegacyEnvelope } from "../services/legacy/format.ts";
import type { LegacyStore, OrderLineInput } from "../services/legacy/store.ts";

const placed: { userId: number; lines: OrderLineInput[] }[] = [];

const store: LegacyStore = {
  listUsers: async () => [{ USER_ID: 1, DISPLAY_NM: "Test User" }],
  getUser: async (id) => (id === 1 ? { USER_ID: 1 } : undefined),
  listOrders: async () => [],
  getOrder: async () => undefined,
  placeOrder: async (userId, lines) => {
    placed.push({ userId, lines });
    return { ORDER_ID: 99 };
  },
  listInventory: async () => [{ SKU: "SEED-HAB-4", QTY_ON_HAND: 48 }],
  adjustInventory: async (sku, delta) => ({ SKU: sku, DELTA: delta }),
  ping: async () => {},
};

let server: Server;
let base: string;
const logs: object[] = [];

before(async () => {
  const handler = createLegacyHandler(store, {
    delayMs: 0,
    jitterMs: 0,
    log: (_level, _msg, fields) => logs.push(fields),
  });
  server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const post = (path: string, body: unknown, type = "application/json") =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("legacy monolith", () => {
  it("wraps results in the old envelope and names itself", async () => {
    const res = await fetch(`${base}/api/users`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-served-by"), "legacy-monolith");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as LegacyEnvelope;
    assert.equal(body.STATUS, "OK");
    assert.equal(body.SERVED_BY, "LEGACY_MONOLITH");
    assert.match(body.SERVER_TS, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
    assert.deepEqual(body.RESULT, [{ USER_ID: 1, DISPLAY_NM: "Test User" }]);
  });

  it("answers 404 in the envelope for a missing user", async () => {
    const res = await fetch(`${base}/api/users/7`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as LegacyEnvelope;
    assert.equal(body.STATUS, "ERR");
    assert.equal(body.ERR_CD, "NOT_FOUND");
  });

  it("places an order from a valid body", async () => {
    const res = await post("/api/orders", { user_id: 1, lines: [{ sku: "SEED-HAB-4", qty: 2 }] });
    assert.equal(res.status, 201);
    assert.deepEqual(placed.at(-1), { userId: 1, lines: [{ sku: "SEED-HAB-4", qty: 2 }] });
  });

  it("rejects bad order bodies with 400", async () => {
    for (const body of [
      { user_id: 0, lines: [{ sku: "SEED-HAB-4", qty: 1 }] },
      { user_id: 1, lines: [] },
      { user_id: 1, lines: [{ sku: "bad sku", qty: 1 }] },
      { user_id: 1, lines: [{ sku: "SEED-HAB-4", qty: 1.5 }] },
    ]) {
      const res = await post("/api/orders", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(((await res.json()) as LegacyEnvelope).ERR_CD, "BAD_REQUEST");
    }
  });

  it("refuses non-JSON and broken JSON", async () => {
    assert.equal((await post("/api/orders", "user_id=1", "text/plain")).status, 400);
    assert.equal((await post("/api/orders", "{not json")).status, 400);
  });

  it("refuses a body over 16 KB", async () => {
    const res = await post("/api/orders", JSON.stringify({ pad: "x".repeat(17 * 1024) }));
    assert.equal(res.status, 400);
  });

  it("validates inventory adjustments", async () => {
    assert.equal((await post("/api/inventory/SEED-HAB-4/adjust", { delta: 0 })).status, 400);
    assert.equal((await post("/api/inventory/bad sku/adjust", { delta: 1 })).status, 400);
    assert.equal((await post("/api/inventory/SEED-HAB-4/adjust", { delta: -3 })).status, 200);
  });

  it("logs one line per request with the request id", async () => {
    const before = logs.length;
    await fetch(`${base}/api/inventory`, { headers: { "X-Request-Id": "abc-123" } });
    const line = logs
      .slice(before)
      .find((l) => (l as { requestId?: string }).requestId === "abc-123");
    assert.ok(line);
  });

  it("returns 404 for unknown routes", async () => {
    assert.equal((await fetch(`${base}/api/payments`)).status, 404);
    assert.equal((await fetch(`${base}/`)).status, 404);
  });
});

describe("legacyTimestamp", () => {
  it("prints MM/DD/YYYY HH:MM:SS", () => {
    assert.equal(legacyTimestamp(new Date(2026, 0, 5, 9, 4, 3)), "01/05/2026 09:04:03");
  });
});
