import { describe, expect, it } from "vitest";
import { classify, deviceFromRoutingKey } from "../src/shared/readings.ts";

const now = new Date("2026-12-09T20:00:00Z");
const good = {
  id: "0193b1e2-7c4a-7d3e-9f10-2a3b4c5d6e7f",
  device_id: "tank-a",
  measured_at: "2026-12-09T19:59:58.000Z",
  ph: 6.1,
  ec: 1.55,
  temp_c: 21.3,
};
const msg = (o: Record<string, unknown>) => JSON.stringify(o);

describe("deviceFromRoutingKey", () => {
  it("maps MQTT topics (as AMQP routing keys) to device ids", () => {
    expect(deviceFromRoutingKey("rootzone.tank-a.readings")).toBe("tank-a");
  });
  it("rejects anything else", () => {
    expect(deviceFromRoutingKey("rootzone.tank-a.commands")).toBeNull();
    expect(deviceFromRoutingKey("rootzone.TANK.readings")).toBeNull();
    expect(deviceFromRoutingKey("other.tank-a.readings")).toBeNull();
  });
});

describe("classify", () => {
  it("accepts a well-formed reading", () => {
    const r = classify(msg(good), "tank-a", now);
    expect(r.ok).toBe(true);
  });

  it.each([
    ["truncated JSON", msg(good).slice(0, 40), "invalid_json"],
    ["impossible pH", msg({ ...good, ph: 99 }), "invalid_ph"],
    ["negative EC", msg({ ...good, ec: -1 }), "invalid_ec"],
    ["missing field", msg({ ...good, ec: undefined }), "invalid_ec"],
    ["string number", msg({ ...good, temp_c: "21.4" }), "invalid_temp_c"],
    ["extra field", msg({ ...good, valve: "open" }), "invalid_message"],
    ["bad id", msg({ ...good, id: "1" }), "invalid_id"],
    ["NaN smuggled as null", msg({ ...good, ph: null }), "invalid_ph"],
  ])("rejects %s", (_name, raw, reason) => {
    const r = classify(raw, "tank-a", now);
    expect(r).toEqual({ ok: false, reason, deviceId: "tank-a" });
  });

  it("rejects a payload that claims to be another device (spoof)", () => {
    const r = classify(msg({ ...good, device_id: "tank-b" }), "tank-a", now);
    expect(r).toEqual({ ok: false, reason: "device_id_mismatch", deviceId: "tank-a" });
  });

  it("rejects oversized payloads before parsing", () => {
    const r = classify(msg({ ...good, pad: "x".repeat(2000) }), "tank-a", now);
    expect(r.ok === false && r.reason).toBe("payload_too_large");
  });

  it("rejects timestamps far in the future (clock skew)", () => {
    const r = classify(msg({ ...good, measured_at: "2026-12-09T21:00:00Z" }), "tank-a", now);
    expect(r.ok === false && r.reason).toBe("timestamp_in_future");
  });

  it("rejects when the routing key is unknown", () => {
    const r = classify(msg(good), null, now);
    expect(r).toEqual({ ok: false, reason: "unknown_routing_key", deviceId: null });
  });
});
