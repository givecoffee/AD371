// The inventory service: the first domain taken out of the monolith. It owns its own
// database, validates every input and answers in plain JSON with real HTTP status codes.
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { InsufficientStock, type InventoryStore } from "./store.ts";

const sku = z.string().regex(/^[A-Z0-9-]{1,32}$/);
const adjustmentBody = z
  .object({
    delta: z
      .number()
      .int()
      .min(-10_000)
      .max(10_000)
      .refine((n) => n !== 0, "can't be 0"),
    reason: z.string().trim().min(1).max(200),
  })
  .strict();

type Log = (level: "info" | "error", msg: string, fields: object) => void;

function problem(status: number, title: string, detail?: string, extra: object = {}) {
  return new Response(JSON.stringify({ title, status, ...(detail ? { detail } : {}), ...extra }), {
    status,
    headers: { "Content-Type": "application/problem+json" },
  });
}

export function createInventoryApp(store: InventoryStore, log: Log) {
  const app = new Hono();

  app.use("*", async (c, next) => {
    const started = performance.now();
    await next();
    c.header("X-Served-By", "modern-inventory");
    c.header("Cache-Control", "no-store");
    log("info", "request", {
      method: c.req.method,
      route: c.req.routePath,
      status: c.res.status,
      durationMs: Math.round(performance.now() - started),
      requestId: c.req.header("x-request-id"),
    });
  });

  app.get("/healthz", async (c) => {
    await store.ping();
    return c.json({ status: "ok" });
  });

  app.get("/api/inventory", async (c) => c.json({ items: await store.list() }));

  app.get("/api/inventory/:sku", async (c) => {
    const parsed = sku.safeParse(c.req.param("sku"));
    if (!parsed.success) return problem(400, "Invalid sku");
    const item = await store.get(parsed.data);
    return item ? c.json(item) : problem(404, "Item not found");
  });

  app.post(
    "/api/inventory/:sku/adjustments",
    bodyLimit({ maxSize: 4 * 1024, onError: () => problem(413, "Request body too large") }),
    async (c) => {
      const parsedSku = sku.safeParse(c.req.param("sku"));
      if (!parsedSku.success) return problem(400, "Invalid sku");
      if (!(c.req.header("content-type") ?? "").startsWith("application/json")) {
        return problem(415, "Content-Type must be application/json");
      }
      const raw = await c.req.json().catch(() => undefined);
      const body = adjustmentBody.safeParse(raw);
      if (!body.success) {
        return problem(400, "Invalid adjustment", undefined, {
          errors: body.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
        });
      }
      try {
        const item = await store.adjust(
          parsedSku.data,
          body.data.delta,
          body.data.reason,
          c.req.header("x-request-id"),
        );
        return item ? c.json(item) : problem(404, "Item not found");
      } catch (error) {
        if (error instanceof InsufficientStock) {
          return problem(409, "Not enough stock", undefined, { onHand: error.onHand });
        }
        throw error;
      }
    },
  );

  app.notFound(() => problem(404, "Not found"));
  app.onError((error) => {
    log("error", "request failed", { err: { type: error.name, message: error.message } });
    return problem(500, "Something went wrong");
  });

  return app;
}
