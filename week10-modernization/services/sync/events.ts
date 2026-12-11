// Turns legacy outbox events into stock changes for the inventory service. Pure, so the
// rules can be tested without a database.

export interface OutboxEvent {
  id: number;
  eventId: string;
  type: string;
  payload: unknown;
}

export interface StockChange {
  sku: string;
  delta: number;
}

/** The changes an event makes, or undefined for an event type this worker doesn't handle. */
export function stockChanges(event: OutboxEvent): StockChange[] | undefined {
  const p = event.payload as Record<string, unknown> | null;
  if (event.type === "inventory.adjusted") {
    if (typeof p?.sku !== "string" || !Number.isInteger(p.delta)) return [];
    return [{ sku: p.sku, delta: p.delta as number }];
  }
  if (event.type === "order.placed") {
    if (!Array.isArray(p?.lines)) return [];
    return (p.lines as { sku?: unknown; qty?: unknown }[])
      .filter((l) => typeof l.sku === "string" && Number.isInteger(l.qty) && (l.qty as number) > 0)
      .map((l) => ({ sku: l.sku as string, delta: -(l.qty as number) }));
  }
  return undefined;
}

export interface StockLevel {
  onHand: number;
  oversold: number;
}

/**
 * The inventory service can't hold negative stock, but the old checkout allowed backorders.
 * Stock is tracked as two non-negative numbers whose difference is the legacy count: a sale
 * past zero adds to oversold, and a restock fills those backorders before it adds to on hand.
 * That keeps the new service in step with the monolith's single signed number.
 */
export function applyChange(current: StockLevel, delta: number): StockLevel {
  const net = current.onHand - current.oversold + delta;
  return net >= 0 ? { onHand: net, oversold: 0 } : { onHand: 0, oversold: -net };
}

/** Backfill copies legacy stock as it was; a backordered (negative) count becomes oversold. */
export function backfillRow(qtyOnHand: number): StockLevel {
  return applyChange({ onHand: 0, oversold: 0 }, qtyOnHand);
}

/** Legacy prices are numeric strings like "4.50"; the new service keeps whole cents. */
export function toCents(price: string): number {
  return Math.round(Number(price) * 100);
}
