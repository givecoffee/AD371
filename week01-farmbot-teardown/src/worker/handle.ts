import type { Pool, PoolClient } from "pg";
import { classify, deviceFromRoutingKey } from "../shared/readings.ts";

export type Outcome = "stored" | "duplicate" | "rejected";

export const CHANNEL = "rootzone_events";

/** Printable excerpt for the dashboard: no control characters, bounded length. */
export function excerpt(raw: Buffer | string): string {
  return raw
    .toString("utf8")
    .replace(/[\u0000-\u001f\u007f]/g, "·")
    .slice(0, 200);
}

/**
 * Process one delivery. Resolves → the caller acks. Throws → the caller nacks
 * and the broker redelivers (and dead-letters after 5 tries).
 *
 * The insert and the notification happen in one transaction, so the dashboard
 * is only ever told about rows that were actually committed, and a redelivered
 * message (same reading id) neither creates a second row nor a second event.
 */
export async function handle(db: Pool, body: Buffer, routingKey: string, now = new Date()): Promise<Outcome> {
  const result = classify(body, deviceFromRoutingKey(routingKey), now);
  if (!result.ok) {
    await reject(db, result.deviceId, result.reason, body);
    return "rejected";
  }

  const r = result.reading;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const res = await client.query(
      `INSERT INTO readings (reading_id, device_id, measured_at, ph, ec, temp_c)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (reading_id) DO NOTHING`,
      [r.id, r.device_id, r.measured_at, r.ph, r.ec, r.temp_c],
    );
    const inserted = res.rowCount === 1;
    if (inserted) {
      await notify(client, { type: "reading", ...r });
    }
    await client.query("COMMIT");
    return inserted ? "stored" : "duplicate";
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // A well-formed reading for a device that isn't registered (FK) or that the
    // database refuses (CHECK) will never succeed on retry: file it as rejected
    // instead of letting it loop into the dead-letter queue.
    const code = (err as { code?: string }).code;
    if (code === "23503") {
      await reject(db, r.device_id, "unknown_device", body);
      return "rejected";
    }
    if (code === "23514") {
      await reject(db, r.device_id, "db_check_failed", body);
      return "rejected";
    }
    throw err;
  } finally {
    client.release();
  }
}

async function reject(db: Pool, deviceId: string | null, reason: string, body: Buffer) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO rejected_readings (device_id, reason, raw_excerpt) VALUES ($1, $2, $3)`,
      [deviceId, reason, excerpt(body)],
    );
    await notify(client, { type: "rejected", device_id: deviceId, reason, received_at: new Date().toISOString() });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function notify(client: PoolClient, event: Record<string, unknown>) {
  return client.query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify(event)]);
}
