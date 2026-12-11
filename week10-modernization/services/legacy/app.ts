// The legacy monolith's HTTP layer: one hand-rolled router on node:http, the way the
// farm stand's original app was written. Users, orders and (until cutover) inventory all
// live here and share one database.
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { err, ok } from "./format.ts";
import { NotFound, type LegacyStore, type OrderLineInput } from "./store.ts";

export interface LegacyOptions {
  /** Added to every response to stand in for the old app server's overhead. */
  delayMs: number;
  jitterMs: number;
  log: (level: "info" | "error", msg: string, fields: object) => void;
}

const MAX_BODY = 16 * 1024;
const SKU = /^[A-Z0-9-]{1,32}$/;

class BadRequest extends Error {
  override name = "BadRequest";
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = req.headers["content-type"] ?? "";
  if (!type.startsWith("application/json")) throw new BadRequest("Content-Type must be JSON");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BadRequest("request body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("request body is not valid JSON");
  }
}

function positiveInt(value: unknown, max: number): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= max
    ? (value as number)
    : undefined;
}

function parseOrder(body: unknown): { userId: number; lines: OrderLineInput[] } {
  const b = body as { user_id?: unknown; lines?: unknown };
  const userId = positiveInt(b?.user_id, 1_000_000);
  if (!userId) throw new BadRequest("user_id must be a positive whole number");
  if (!Array.isArray(b.lines) || b.lines.length === 0 || b.lines.length > 20) {
    throw new BadRequest("lines must hold 1 to 20 items");
  }
  const lines = b.lines.map((raw: { sku?: unknown; qty?: unknown }) => {
    const qty = positiveInt(raw?.qty, 1_000);
    if (typeof raw?.sku !== "string" || !SKU.test(raw.sku) || !qty) {
      throw new BadRequest("each line needs a sku and a qty from 1 to 1000");
    }
    return { sku: raw.sku, qty };
  });
  return { userId, lines };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    "X-Served-By": "legacy-monolith",
  });
  res.end(json);
}

export function createLegacyHandler(store: LegacyStore, opts: LegacyOptions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const started = performance.now();
    const url = new URL(req.url ?? "/", "http://legacy");
    const method = req.method ?? "GET";
    const parts = url.pathname.split("/").filter(Boolean);
    const id = parts[2] === undefined ? undefined : Number(parts[2]);
    let status = 200;

    const reply = (code: number, body: unknown) => {
      status = code;
      send(res, code, body);
    };

    try {
      if (url.pathname === "/healthz") {
        await store.ping();
        reply(200, { status: "ok" });
        return;
      }
      if (opts.delayMs > 0 || opts.jitterMs > 0) {
        await sleep(opts.delayMs + Math.floor(Math.random() * (opts.jitterMs + 1)));
      }
      if (parts[0] !== "api") {
        reply(404, err("NOT_FOUND", "no such route"));
        return;
      }
      const [, resource, sub, action] = parts;

      if (resource === "users" && method === "GET" && sub === undefined) {
        reply(200, ok(await store.listUsers()));
      } else if (resource === "users" && method === "GET" && Number.isInteger(id) && !action) {
        const user = await store.getUser(id!);
        reply(user ? 200 : 404, user ? ok(user) : err("NOT_FOUND", "user not found"));
      } else if (resource === "orders" && method === "GET" && sub === undefined) {
        reply(200, ok(await store.listOrders()));
      } else if (resource === "orders" && method === "GET" && Number.isInteger(id) && !action) {
        const order = await store.getOrder(id!);
        reply(order ? 200 : 404, order ? ok(order) : err("NOT_FOUND", "order not found"));
      } else if (resource === "orders" && method === "POST" && sub === undefined) {
        const { userId, lines } = parseOrder(await readJson(req));
        reply(201, ok(await store.placeOrder(userId, lines)));
      } else if (resource === "inventory" && method === "GET" && sub === undefined) {
        reply(200, ok(await store.listInventory()));
      } else if (
        resource === "inventory" &&
        method === "POST" &&
        sub !== undefined &&
        action === "adjust"
      ) {
        if (!SKU.test(sub)) throw new BadRequest("not a valid sku");
        const delta = (await readJson(req)) as { delta?: unknown };
        if (!Number.isInteger(delta?.delta) || delta.delta === 0) {
          throw new BadRequest("delta must be a whole number other than 0");
        }
        reply(200, ok(await store.adjustInventory(sub, delta.delta as number)));
      } else {
        reply(404, err("NOT_FOUND", "no such route"));
      }
    } catch (error) {
      if (error instanceof BadRequest) reply(400, err("BAD_REQUEST", error.message));
      else if (error instanceof NotFound) reply(404, err("NOT_FOUND", error.message));
      else {
        opts.log("error", "request failed", { err: String(error) });
        reply(500, err("SERVER_ERROR", "Something went wrong"));
      }
    } finally {
      opts.log("info", "request", {
        method,
        route: url.pathname,
        status,
        durationMs: Math.round(performance.now() - started),
        requestId: req.headers["x-request-id"],
      });
    }
  };
}
