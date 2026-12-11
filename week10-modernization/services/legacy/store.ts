import type { Pool, PoolClient } from "pg";
import { legacyTimestamp, price } from "./format.ts";

export interface OrderLineInput {
  sku: string;
  qty: number;
}

export class NotFound extends Error {
  override name = "NotFound";
}

/** Everything the monolith reads and writes. The HTTP layer only talks to this. */
export interface LegacyStore {
  listUsers(): Promise<unknown[]>;
  getUser(id: number): Promise<unknown | undefined>;
  listOrders(): Promise<unknown[]>;
  getOrder(id: number): Promise<unknown | undefined>;
  placeOrder(userId: number, lines: OrderLineInput[]): Promise<unknown>;
  listInventory(): Promise<unknown[]>;
  adjustInventory(sku: string, delta: number): Promise<unknown>;
  ping(): Promise<void>;
}

const ORDER_SQL = `
  SELECT o.order_id, o.user_id, o.order_dt, o.status_cd,
         COALESCE(sum(l.qty * l.unit_price), 0) AS total,
         COALESCE(json_agg(json_build_object('LINE_NO', l.line_no, 'SKU', l.sku, 'QTY', l.qty,
                  'UNIT_PRICE', l.unit_price) ORDER BY l.line_no)
                  FILTER (WHERE l.line_no IS NOT NULL), '[]') AS lines
    FROM orders o LEFT JOIN order_line l ON l.order_id = o.order_id`;

interface OrderRow {
  order_id: number;
  user_id: number;
  order_dt: Date;
  status_cd: string;
  total: string;
  lines: { LINE_NO: number; SKU: string; QTY: number; UNIT_PRICE: number }[];
}

function orderOut(row: OrderRow) {
  return {
    ORDER_ID: row.order_id,
    USER_ID: row.user_id,
    ORDER_DT: legacyTimestamp(row.order_dt),
    STATUS_CD: row.status_cd,
    TOTAL: price(row.total),
    LINES: row.lines.map((l) => ({ ...l, UNIT_PRICE: price(l.UNIT_PRICE) })),
  };
}

async function inTransaction<T>(pool: Pool, work: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function pgStore(pool: Pool): LegacyStore {
  return {
    async listUsers() {
      const { rows } = await pool.query(
        `SELECT user_id AS "USER_ID", user_name AS "USER_NAME", email AS "EMAIL"
           FROM app_user ORDER BY user_id`,
      );
      return rows;
    },
    async getUser(id) {
      const { rows } = await pool.query(
        `SELECT user_id AS "USER_ID", user_name AS "USER_NAME", email AS "EMAIL"
           FROM app_user WHERE user_id = $1`,
        [id],
      );
      return rows[0];
    },
    async listOrders() {
      const { rows } = await pool.query<OrderRow>(
        `${ORDER_SQL} GROUP BY o.order_id ORDER BY o.order_id DESC LIMIT 50`,
      );
      return rows.map(orderOut);
    },
    async getOrder(id) {
      const { rows } = await pool.query<OrderRow>(
        `${ORDER_SQL} WHERE o.order_id = $1 GROUP BY o.order_id`,
        [id],
      );
      return rows[0] && orderOut(rows[0]);
    },
    async placeOrder(userId, lines) {
      return inTransaction(pool, async (c) => {
        const user = await c.query("SELECT 1 FROM app_user WHERE user_id = $1", [userId]);
        if (user.rowCount === 0) throw new NotFound(`user ${userId} not found`);
        const { rows } = await c.query<{ order_id: number }>(
          "INSERT INTO orders (user_id) VALUES ($1) RETURNING order_id",
          [userId],
        );
        const orderId = rows[0]!.order_id;
        for (const [i, line] of lines.entries()) {
          const added = await c.query(
            `INSERT INTO order_line (order_id, line_no, sku, qty, unit_price)
             SELECT $1, $2, sku, $4, unit_price FROM product WHERE sku = $3`,
            [orderId, i + 1, line.sku, line.qty],
          );
          if (added.rowCount === 0) throw new NotFound(`product ${line.sku} not found`);
          // The old checkout takes the order even when stock runs out (a backorder).
          await c.query(
            `UPDATE inventory SET qty_on_hand = qty_on_hand - $2, updated_dt = now() WHERE sku = $1`,
            [line.sku, line.qty],
          );
        }
        // Same transaction as the order: the event exists if and only if the order does.
        await c.query("INSERT INTO outbox (event_type, payload) VALUES ('order.placed', $1)", [
          JSON.stringify({ orderId, lines }),
        ]);
        const order = await c.query<OrderRow>(
          `${ORDER_SQL} WHERE o.order_id = $1 GROUP BY o.order_id`,
          [orderId],
        );
        return orderOut(order.rows[0]!);
      });
    },
    async listInventory() {
      const { rows } = await pool.query(
        `SELECT p.sku AS "SKU", p.prod_name AS "PROD_NAME", i.qty_on_hand AS "QTY_ON_HAND",
                p.unit_price AS "UNIT_PRICE"
           FROM product p JOIN inventory i USING (sku) ORDER BY p.sku`,
      );
      return rows.map((r: { UNIT_PRICE: string }) => ({ ...r, UNIT_PRICE: price(r.UNIT_PRICE) }));
    },
    async adjustInventory(sku, delta) {
      return inTransaction(pool, async (c) => {
        const { rows } = await c.query(
          `UPDATE inventory SET qty_on_hand = qty_on_hand + $2, updated_dt = now()
            WHERE sku = $1 RETURNING sku AS "SKU", qty_on_hand AS "QTY_ON_HAND"`,
          [sku, delta],
        );
        if (rows.length === 0) throw new NotFound(`product ${sku} not found`);
        await c.query(
          "INSERT INTO outbox (event_type, payload) VALUES ('inventory.adjusted', $1)",
          [JSON.stringify({ sku, delta })],
        );
        return rows[0];
      });
    },
    async ping() {
      await pool.query("SELECT 1");
    },
  };
}
