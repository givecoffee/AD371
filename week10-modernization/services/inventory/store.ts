import type { Pool } from "pg";

export interface Item {
  sku: string;
  name: string;
  priceCents: number;
  onHand: number;
  oversold: number;
  version: number;
  updatedAt: string;
}

export class InsufficientStock extends Error {
  override name = "InsufficientStock";
  readonly onHand: number;
  constructor(onHand: number) {
    super("not enough stock for that adjustment");
    this.onHand = onHand;
  }
}

export interface InventoryStore {
  list(): Promise<Item[]>;
  get(sku: string): Promise<Item | undefined>;
  /** Returns undefined when the sku doesn't exist; throws InsufficientStock below zero. */
  adjust(sku: string, delta: number, reason: string, requestId?: string): Promise<Item | undefined>;
  ping(): Promise<void>;
}

const COLUMNS = `sku, name, price_cents AS "priceCents", on_hand AS "onHand", oversold, version,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;

export function pgStore(pool: Pool): InventoryStore {
  return {
    async list() {
      const { rows } = await pool.query<Item>(`SELECT ${COLUMNS} FROM item ORDER BY sku`);
      return rows;
    },
    async get(sku) {
      const { rows } = await pool.query<Item>(`SELECT ${COLUMNS} FROM item WHERE sku = $1`, [sku]);
      return rows[0];
    },
    async adjust(sku, delta, reason, requestId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // One statement decides and applies the change, so two adjustments at once
        // can't both pass a check made before either wrote.
        const { rows } = await client.query<Item>(
          `UPDATE item SET on_hand = on_hand + $2, version = version + 1, updated_at = now()
            WHERE sku = $1 AND on_hand + $2 >= 0
            RETURNING ${COLUMNS}`,
          [sku, delta],
        );
        if (rows.length === 0) {
          await client.query("ROLLBACK");
          const current = await this.get(sku);
          if (!current) return undefined;
          throw new InsufficientStock(current.onHand);
        }
        await client.query(
          "INSERT INTO adjustment (sku, delta, reason, request_id) VALUES ($1, $2, $3, $4)",
          [sku, delta, reason, requestId ?? null],
        );
        await client.query("COMMIT");
        return rows[0];
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async ping() {
      await pool.query("SELECT 1");
    },
  };
}
