import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInventoryApp } from "../services/inventory/app.ts";
import { InsufficientStock, type InventoryStore, type Item } from "../services/inventory/store.ts";

function fakeStore(): InventoryStore {
  const items = new Map<string, Item>([
    [
      "SEED-HAB-4",
      {
        sku: "SEED-HAB-4",
        name: "Habanero seedling, 4 in",
        priceCents: 450,
        onHand: 10,
        oversold: 0,
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  ]);
  return {
    list: async () => [...items.values()],
    get: async (sku) => items.get(sku),
    adjust: async (sku, delta) => {
      const item = items.get(sku);
      if (!item) return undefined;
      if (item.onHand + delta < 0) throw new InsufficientStock(item.onHand);
      const next = { ...item, onHand: item.onHand + delta, version: item.version + 1 };
      items.set(sku, next);
      return next;
    },
    ping: async () => {},
  };
}

const app = createInventoryApp(fakeStore(), () => {});
const adjust = (sku: string, body: unknown, type = "application/json") =>
  app.request(`/api/inventory/${sku}/adjustments`, {
    method: "POST",
    headers: { "Content-Type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("inventory service", () => {
  it("lists items in plain JSON and names itself", async () => {
    const res = await app.request("/api/inventory");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-served-by"), "modern-inventory");
    const body = (await res.json()) as { items: Item[] };
    assert.equal(body.items[0]?.priceCents, 450);
  });

  it("returns one item, or problem+json 404", async () => {
    assert.equal((await app.request("/api/inventory/SEED-HAB-4")).status, 200);
    const res = await app.request("/api/inventory/NOPE-1");
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-type"), "application/problem+json");
  });

  it("applies a valid adjustment and bumps the version", async () => {
    const res = await adjust("SEED-HAB-4", { delta: -2, reason: "sold at market" });
    assert.equal(res.status, 200);
    const item = (await res.json()) as Item;
    assert.equal(item.onHand, 8);
    assert.equal(item.version, 2);
  });

  it("refuses to go below zero with 409 and the current count", async () => {
    const res = await adjust("SEED-HAB-4", { delta: -500, reason: "too many" });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { onHand: number }).onHand, 8);
  });

  it("names each invalid field", async () => {
    const res = await adjust("SEED-HAB-4", { delta: 0, reason: "", extra: true });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { errors: { field: string }[] };
    const fields = body.errors.map((e) => e.field);
    assert.ok(fields.includes("delta"));
    assert.ok(fields.includes("reason"));
  });

  it("refuses non-JSON, bad skus and oversized bodies", async () => {
    assert.equal((await adjust("SEED-HAB-4", "delta=1", "text/plain")).status, 415);
    assert.equal((await adjust("bad%20sku", { delta: 1, reason: "x" })).status, 400);
    const big = JSON.stringify({ delta: 1, reason: "x".repeat(5000) });
    assert.equal((await adjust("SEED-HAB-4", big)).status, 413);
  });

  it("returns 404 for an unknown sku on adjust", async () => {
    assert.equal((await adjust("NOPE-1", { delta: 1, reason: "count" })).status, 404);
  });

  it("hides internal errors behind a plain 500", async () => {
    const broken = createInventoryApp(
      { ...fakeStore(), list: async () => Promise.reject(new Error("db password is hunter2")) },
      () => {},
    );
    const res = await broken.request("/api/inventory");
    assert.equal(res.status, 500);
    assert.doesNotMatch(await res.text(), /hunter2/);
  });
});
