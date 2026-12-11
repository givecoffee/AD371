// Change capture from the legacy database into the inventory service's database.
//
// 1. Backfill, once: copy the catalog and stock from a consistent snapshot of the legacy
//    database, and remember the highest outbox id that snapshot already includes.
// 2. Then poll the legacy outbox and apply each newer event exactly once. The applied
//    event's id is written in the same inventory transaction as the stock change, so a
//    crash between the two databases means a retry, never a double count.
import type { Pool } from "pg";
import { applyChange, backfillRow, stockChanges, toCents, type OutboxEvent } from "./events.ts";

type Log = (level: "info" | "warn" | "error", msg: string, fields?: object) => void;

export async function backfill(legacy: Pool, inventory: Pool, log: Log): Promise<void> {
  const inv = await inventory.connect();
  try {
    await inv.query("BEGIN");
    const state = await inv.query<{ backfilled_at: Date | null }>(
      "SELECT backfilled_at FROM sync_state FOR UPDATE",
    );
    if (state.rows[0]?.backfilled_at) {
      await inv.query("ROLLBACK");
      return;
    }
    const leg = await legacy.connect();
    let rows: { sku: string; prod_name: string; unit_price: string; qty_on_hand: number }[];
    let highWater: number;
    try {
      // One snapshot for both reads: every event at or below highWater is already
      // reflected in the stock we copy, and every event above it is not.
      await leg.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      rows = (
        await leg.query(
          `SELECT p.sku, p.prod_name, p.unit_price, i.qty_on_hand
             FROM product p JOIN inventory i USING (sku)`,
        )
      ).rows;
      highWater = Number(
        (await leg.query<{ hw: string }>("SELECT COALESCE(max(id), 0) AS hw FROM outbox")).rows[0]!
          .hw,
      );
      await leg.query("COMMIT");
    } finally {
      leg.release();
    }
    for (const r of rows) {
      const { onHand, oversold } = backfillRow(r.qty_on_hand);
      await inv.query(
        `INSERT INTO item (sku, name, price_cents, on_hand, oversold) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (sku) DO NOTHING`,
        [r.sku, r.prod_name, toCents(r.unit_price), onHand, oversold],
      );
    }
    await inv.query("UPDATE sync_state SET backfilled_at = now(), legacy_high_water = $1", [
      highWater,
    ]);
    await inv.query("COMMIT");
    log("info", "backfill done", { items: rows.length, legacyHighWater: highWater });
  } catch (error) {
    await inv.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    inv.release();
  }
}

/** Applies one batch of unpublished outbox events. Returns how many it handled. */
export async function syncOnce(
  legacy: Pool,
  inventory: Pool,
  log: Log,
  batchSize = 100,
): Promise<number> {
  const highWater = Number(
    (await inventory.query<{ hw: string }>("SELECT legacy_high_water AS hw FROM sync_state"))
      .rows[0]!.hw,
  );
  const leg = await legacy.connect();
  try {
    await leg.query("BEGIN");
    // SKIP LOCKED lets a second worker run safely; each takes different rows.
    const { rows } = await leg.query<{
      id: string;
      event_id: string;
      event_type: string;
      payload: unknown;
    }>(
      `SELECT id, event_id, event_type, payload FROM outbox
        WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    for (const row of rows) {
      const event: OutboxEvent = {
        id: Number(row.id),
        eventId: row.event_id,
        type: row.event_type,
        payload: row.payload,
      };
      if (event.id > highWater) await applyEvent(inventory, event, log);
    }
    if (rows.length > 0) {
      await leg.query("UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])", [
        rows.map((r) => r.id),
      ]);
    }
    await leg.query("COMMIT");
    return rows.length;
  } catch (error) {
    await leg.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    leg.release();
  }
}

async function applyEvent(inventory: Pool, event: OutboxEvent, log: Log): Promise<void> {
  const changes = stockChanges(event);
  const inv = await inventory.connect();
  try {
    await inv.query("BEGIN");
    const fresh = await inv.query(
      `INSERT INTO applied_event (event_id, source_id, event_type) VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING`,
      [event.eventId, event.id, event.type],
    );
    if (fresh.rowCount === 0) {
      await inv.query("ROLLBACK");
      return; // applied before a crash; the outbox row just wasn't marked yet
    }
    if (changes === undefined) {
      log("warn", "event type not handled, recorded and skipped", { type: event.type });
    }
    for (const change of changes ?? []) {
      const { rows } = await inv.query<{ on_hand: number; oversold: number }>(
        "SELECT on_hand, oversold FROM item WHERE sku = $1 FOR UPDATE",
        [change.sku],
      );
      if (rows.length === 0) {
        log("warn", "event for an unknown sku, skipped", {
          sku: change.sku,
          eventId: event.eventId,
        });
        continue;
      }
      const row = rows[0]!;
      const current = { onHand: row.on_hand, oversold: row.oversold };
      const next = applyChange(current, change.delta);
      await inv.query(
        `UPDATE item SET on_hand = $2, oversold = $3, version = version + 1,
                updated_at = now() WHERE sku = $1`,
        [change.sku, next.onHand, next.oversold],
      );
      if (next.oversold > current.oversold) {
        log("warn", "legacy sale beyond stock, counted as oversold", {
          sku: change.sku,
          oversold: next.oversold,
        });
      }
    }
    await inv.query("COMMIT");
    log("info", "event applied", { type: event.type, sourceId: event.id });
  } catch (error) {
    await inv.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    inv.release();
  }
}
