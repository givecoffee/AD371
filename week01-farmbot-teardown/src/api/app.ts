import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { streamSSE } from "hono/streaming";
import type { Pool } from "pg";
import type { EventEmitter } from "node:events";
import { log } from "../shared/config.ts";
import { DEVICE_ID } from "../shared/readings.ts";
import { fieldErrors, ThresholdUpdate } from "../shared/thresholds.ts";

export interface AppDeps {
  db: Pool;
  hub: EventEmitter & { listening: boolean };
  maxStreams?: number;
  heartbeatMs?: number;
  /** Public mode: visitors can watch but nothing can be changed. */
  readOnly?: boolean;
}

/** Host of an Origin header, or null for "null"/garbage (which then fails the check). */
function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

const DEVICE_COLUMNS = "id, name, ph_min, ph_max, ec_min, ec_max, temp_min, temp_max, updated_at";

export function createApp({ db, hub, maxStreams = 50, heartbeatMs = 15_000, readOnly = false }: AppDeps) {
  const app = new Hono();
  let openStreams = 0;

  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
      },
    }),
  );

  app.onError((err, c) => {
    // Log the detail server-side; the client only ever sees a generic message.
    log("error", "unhandled error", { path: c.req.path, error: err.message });
    return c.json({ error: "internal_error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));

  app.get("/healthz", async (c) => {
    try {
      await db.query("SELECT 1");
      return c.json({ ok: true, stream: hub.listening ? "up" : "down" });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  // Each tank with its thresholds and latest reading (if any).
  app.get("/api/devices", async (c) => {
    const { rows } = await db.query(
      `SELECT d.id, d.name, d.ph_min, d.ph_max, d.ec_min, d.ec_max, d.temp_min, d.temp_max,
              r.measured_at AS last_measured_at, r.ph AS last_ph, r.ec AS last_ec, r.temp_c AS last_temp_c
         FROM devices d
         LEFT JOIN LATERAL (
           SELECT measured_at, ph, ec, temp_c FROM readings
            WHERE device_id = d.id ORDER BY measured_at DESC LIMIT 1
         ) r ON true
        ORDER BY d.id`,
    );
    return c.json({ devices: rows, read_only: readOnly });
  });

  // History for the sparklines, averaged into ≤300 points whatever the window.
  app.get("/api/devices/:id/readings", async (c) => {
    const id = c.req.param("id");
    const minutes = Number(c.req.query("minutes") ?? 15);
    if (!DEVICE_ID.test(id)) return c.json({ error: "not_found" }, 404);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      return c.json({ error: "invalid_minutes", detail: "minutes must be a whole number from 1 to 1440" }, 400);
    }
    const bucket = Math.max(2, Math.ceil((minutes * 60) / 300));
    const { rows } = await db.query(
      `SELECT date_bin(make_interval(secs => $2), measured_at, TIMESTAMPTZ 'epoch') AS t,
              round(avg(ph), 2)::float8 AS ph, round(avg(ec), 2)::float8 AS ec, round(avg(temp_c), 1)::float8 AS temp_c
         FROM readings
        WHERE device_id = $1 AND measured_at > now() - make_interval(mins => $3)
        GROUP BY 1 ORDER BY 1`,
      [id, bucket, minutes],
    );
    return c.json({ device_id: id, minutes, bucket_seconds: bucket, points: rows });
  });

  app.get("/api/rejected", async (c) => {
    const limit = Number(c.req.query("limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return c.json({ error: "invalid_limit" }, 400);
    }
    const { rows } = await db.query(
      `SELECT id, device_id, reason, raw_excerpt, received_at
         FROM rejected_readings ORDER BY received_at DESC LIMIT $1`,
      [limit],
    );
    return c.json({ rejected: rows });
  });

  app.patch(
    "/api/devices/:id",
    // Public mode refuses before the body is read, so no input reaches validation or SQL.
    async (c, next) => {
      if (readOnly) return c.json({ error: "read_only" }, 403);
      await next();
    },
    bodyLimit({ maxSize: 2048, onError: (c) => c.json({ error: "payload_too_large" }, 413) }),
    async (c) => {
      // Cheap CSRF defenses for an unauthenticated week-01 API: browsers can't
      // send a cross-site JSON PATCH without a preflight, and we refuse any
      // request whose Origin doesn't match the host it was sent to.
      if (!c.req.header("content-type")?.startsWith("application/json")) {
        return c.json({ error: "unsupported_media_type" }, 415);
      }
      const origin = c.req.header("origin");
      if (origin !== undefined && originHost(origin) !== c.req.header("host")) {
        return c.json({ error: "forbidden_origin" }, 403);
      }
      const id = c.req.param("id");
      if (!DEVICE_ID.test(id)) return c.json({ error: "not_found" }, 404);

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
      const parsed = ThresholdUpdate.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: "validation_failed", errors: fieldErrors(parsed.error) }, 422);
      }
      const t = parsed.data;
      const { rows } = await db.query(
        `UPDATE devices
            SET name = $2, ph_min = $3, ph_max = $4, ec_min = $5, ec_max = $6,
                temp_min = $7, temp_max = $8, updated_at = now()
          WHERE id = $1
        RETURNING ${DEVICE_COLUMNS}`,
        [id, t.name, t.ph_min, t.ph_max, t.ec_min, t.ec_max, t.temp_min, t.temp_max],
      );
      if (!rows[0]) return c.json({ error: "not_found" }, 404);
      return c.json({ device: rows[0] });
    },
  );

  // Live events. The browser's EventSource reconnects on its own; the heartbeat
  // keeps proxies (e.g. Cloudflare, ~100 s idle limit) from cutting the stream.
  app.get("/api/stream", (c) => {
    if (openStreams >= maxStreams) return c.json({ error: "too_many_streams" }, 503);
    openStreams++;
    return streamSSE(c, async (stream) => {
      const send = (payload: string) => {
        const type = (JSON.parse(payload) as { type?: string }).type ?? "message";
        void stream.writeSSE({ event: type, data: payload });
      };
      const status = (s: string) => void stream.writeSSE({ event: "status", data: JSON.stringify({ stream: s }) });
      hub.on("event", send);
      hub.on("status", status);
      await stream.writeSSE({ event: "status", data: JSON.stringify({ stream: hub.listening ? "up" : "down" }), retry: 3000 });
      const beat = setInterval(() => void stream.write(": heartbeat\n\n"), heartbeatMs);
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(beat);
      hub.off("event", send);
      hub.off("status", status);
      openStreams--;
    });
  });

  return app;
}
