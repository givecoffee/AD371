import { z } from "zod";

/**
 * Physical limits a sensor value can take at all. Anything outside these is a
 * broken probe or a corrupted message, not a "bad tank". The same limits are
 * enforced again by CHECK constraints in Postgres (db/init/01-schema.sql).
 */
export const LIMITS = {
  ph: { min: 0, max: 14, unit: "", label: "pH" },
  ec: { min: 0, max: 10, unit: "mS/cm", label: "EC" },
  temp_c: { min: -5, max: 50, unit: "°C", label: "Water temp" },
} as const;

export type Metric = keyof typeof LIMITS;
export const METRICS = Object.keys(LIMITS) as Metric[];

/** Device ids double as MQTT topic segments and AMQP routing-key words. */
export const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

const metric = (m: Metric) =>
  z.number().finite().min(LIMITS[m].min).max(LIMITS[m].max);

/** What a sensor is allowed to publish. Extra keys are rejected, not ignored. */
export const ReadingMessage = z
  .object({
    id: z.uuid(),
    device_id: z.string().regex(DEVICE_ID),
    measured_at: z.iso.datetime({ offset: true }),
    ph: metric("ph"),
    ec: metric("ec"),
    temp_c: metric("temp_c"),
  })
  .strict();

export type ReadingMessage = z.infer<typeof ReadingMessage>;

/** Raw payloads larger than this are rejected before parsing. */
export const MAX_PAYLOAD_BYTES = 1024;

/** Readings stamped this far in the future (clock skew) are rejected. */
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export type Classified =
  | { ok: true; reading: ReadingMessage }
  | { ok: false; reason: string; deviceId: string | null };

/**
 * Turn one broker message into either a valid reading or a rejection reason.
 *
 * `routingDeviceId` comes from the routing key, which the broker only lets the
 * authenticated device publish to (per-device topic permissions). The payload's
 * own device_id is untrusted: if the two disagree, the message is rejected as a
 * spoof attempt rather than filed under the device it claims to be.
 */
export function classify(
  raw: Buffer | string,
  routingDeviceId: string | null,
  now: Date = new Date(),
): Classified {
  const deviceId = routingDeviceId && DEVICE_ID.test(routingDeviceId) ? routingDeviceId : null;
  const bytes = typeof raw === "string" ? Buffer.byteLength(raw) : raw.length;
  if (!deviceId) return { ok: false, reason: "unknown_routing_key", deviceId: null };
  if (bytes > MAX_PAYLOAD_BYTES) return { ok: false, reason: "payload_too_large", deviceId };

  let json: unknown;
  try {
    json = JSON.parse(raw.toString());
  } catch {
    return { ok: false, reason: "invalid_json", deviceId };
  }

  const parsed = ReadingMessage.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first?.path.join(".") || "message";
    return { ok: false, reason: `invalid_${field}`.slice(0, 64), deviceId };
  }
  if (parsed.data.device_id !== deviceId) {
    return { ok: false, reason: "device_id_mismatch", deviceId };
  }
  if (Date.parse(parsed.data.measured_at) - now.getTime() > MAX_FUTURE_SKEW_MS) {
    return { ok: false, reason: "timestamp_in_future", deviceId };
  }
  return { ok: true, reading: parsed.data };
}

/** `rootzone.tank-a.readings` → `tank-a` (MQTT `/` becomes AMQP `.`). */
export function deviceFromRoutingKey(key: string): string | null {
  const m = /^rootzone\.([a-z0-9-]+)\.readings$/.exec(key);
  return m?.[1] ?? null;
}
