import mqtt, { type MqttClient } from "mqtt";
import { loadConfig } from "../shared/config.ts";

/**
 * Build step 1 gate: proves the broker enforces per-device permissions.
 * Logs in as tank-a (its own secret only) and checks that:
 *   1. a wrong password is refused,
 *   2. publishing to its own topic is accepted,
 *   3. publishing as tank-b is refused,
 *   4. subscribing to anything is refused (devices can't read other tanks).
 * Exits 0 only if all four hold.
 */
const cfg = loadConfig({
  mqttUrl: { env: "MQTT_URL" },
  password: { file: "DEVICE_PASSWORD_FILE" },
});

const base = { protocolVersion: 5 as const, reconnectPeriod: 0, connectTimeout: 5000, clean: true };

function connect(username: string, password: string): Promise<MqttClient> {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(cfg.mqttUrl, { ...base, username, password, clientId: `acl-check-${Date.now()}` });
    c.once("connect", () => resolve(c));
    c.once("error", (e) => {
      c.end(true);
      reject(e);
    });
  });
}

/** Resolves "accepted" or "denied". A refused QoS 1 publish is either a PUBACK
 * with a failure reason code or the broker closing the connection. */
function publish(c: MqttClient, topic: string): Promise<"accepted" | "denied"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("denied"), 4000);
    c.once("close", () => {
      clearTimeout(timer);
      resolve("denied");
    });
    c.publish(topic, JSON.stringify({ acl_check: true }), { qos: 1 }, (err, packet) => {
      clearTimeout(timer);
      const code = (packet as { reasonCode?: number } | undefined)?.reasonCode ?? 0;
      resolve(err || code >= 0x80 ? "denied" : "accepted");
    });
  });
}

function subscribe(c: MqttClient, topic: string): Promise<"accepted" | "denied"> {
  return new Promise((resolve) => {
    c.subscribe(topic, { qos: 1 }, (err, granted) => {
      const qos = granted?.[0]?.qos ?? 128;
      resolve(err || qos >= 0x80 ? "denied" : "accepted");
    });
  });
}

const results: Array<[string, boolean]> = [];

try {
  await connect("tank-a", "definitely-not-the-password");
  results.push(["wrong password is refused", false]);
} catch {
  results.push(["wrong password is refused", true]);
}

let c = await connect("tank-a", cfg.password);
results.push(["tank-a publishes to its own topic", (await publish(c, "rootzone/tank-a/readings")) === "accepted"]);
if (!c.connected) c = await connect("tank-a", cfg.password);
results.push(["tank-a cannot publish as tank-b", (await publish(c, "rootzone/tank-b/readings")) === "denied"]);
if (!c.connected) c = await connect("tank-a", cfg.password);
results.push(["tank-a cannot subscribe to readings", (await subscribe(c, "rootzone/#")) === "denied"]);
c.end(true);

for (const [name, pass] of results) console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
const ok = results.every(([, pass]) => pass);
console.log(ok ? "\nBroker ACL check passed." : "\nBroker ACL check FAILED.");
process.exit(ok ? 0 : 1);
