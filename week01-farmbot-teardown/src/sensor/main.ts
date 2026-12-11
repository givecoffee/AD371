import { randomUUID } from "node:crypto";
import mqtt from "mqtt";
import { loadConfig, log } from "../shared/config.ts";
import { LIMITS, type Metric } from "../shared/readings.ts";

/**
 * One simulated reservoir probe. Like a FarmBot device, it only ever talks to
 * the broker, with its own username and password, on its own topic.
 */
const cfg = loadConfig({
  deviceId: { env: "DEVICE_ID" },
  mqttUrl: { env: "MQTT_URL" },
  password: { file: "DEVICE_PASSWORD_FILE" },
});

const INTERVAL_MS = Number(process.env.INTERVAL_MS ?? 2000);
const MALFORMED_RATE = Number(process.env.MALFORMED_RATE ?? 0.03);
const topic = `rootzone/${cfg.deviceId}/readings`;

// Each tank drifts slowly around a setpoint, like a real reservoir between dosings.
const setpoint: Record<Metric, number> = { ph: 6.0, ec: 1.6, temp_c: 21 };
const step: Record<Metric, number> = { ph: 0.04, ec: 0.03, temp_c: 0.15 };
const state = { ...setpoint };

function drift(m: Metric) {
  const pull = (setpoint[m] - state[m]) * 0.05;
  const next = state[m] + pull + (Math.random() - 0.5) * 2 * step[m];
  state[m] = Math.min(LIMITS[m].max, Math.max(LIMITS[m].min, next));
  return Number(state[m].toFixed(m === "temp_c" ? 1 : 2));
}

function reading() {
  return {
    id: randomUUID(),
    device_id: cfg.deviceId,
    measured_at: new Date().toISOString(),
    ph: drift("ph"),
    ec: drift("ec"),
    temp_c: drift("temp_c"),
  };
}

// The kinds of garbage cheap probes and flaky links actually produce, plus one
// spoof attempt. All of them must end up in rejected_readings, never readings.
const MALFORMED: Array<(r: ReturnType<typeof reading>) => string> = [
  (r) => JSON.stringify(r).slice(0, 40), // truncated on a bad link
  (r) => JSON.stringify({ ...r, ph: 99 }), // impossible pH: probe fault
  (r) => JSON.stringify({ ...r, ec: undefined }), // missing field
  (r) => JSON.stringify({ ...r, temp_c: "21.4" }), // wrong type from firmware
  (r) => JSON.stringify({ ...r, device_id: "tank-z" }), // claims to be another device
];

const client = mqtt.connect(cfg.mqttUrl, {
  protocolVersion: 5,
  clientId: `rootzone-${cfg.deviceId}`,
  username: cfg.deviceId,
  password: cfg.password,
  clean: true,
  reconnectPeriod: 2000,
  connectTimeout: 10_000,
});

client.on("connect", () => log("info", "connected", { device: cfg.deviceId, topic }));
client.on("reconnect", () => log("warn", "reconnecting", { device: cfg.deviceId }));
client.on("error", (err) => log("error", "mqtt error", { device: cfg.deviceId, error: err.message }));

const timer = setInterval(() => {
  if (!client.connected) return; // a real probe would buffer; this one just skips
  const r = reading();
  const malformed = Math.random() < MALFORMED_RATE;
  const pick = MALFORMED[Math.floor(Math.random() * MALFORMED.length)];
  const payload = malformed && pick ? pick(r) : JSON.stringify(r);
  // QoS 1: the broker confirms it stored the message, so nothing is lost silently.
  client.publish(topic, payload, { qos: 1 }, (err) => {
    if (err) log("error", "publish failed", { device: cfg.deviceId, error: err.message });
  });
}, INTERVAL_MS);

function shutdown() {
  clearInterval(timer);
  client.end(false, () => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
