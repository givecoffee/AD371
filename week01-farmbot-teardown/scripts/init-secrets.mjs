#!/usr/bin/env node
// Creates ./secrets/ with one random password per service and per device, then
// builds the RabbitMQ definitions (users, per-device topic permissions, queues)
// from them. Existing passwords are kept, so it's safe to re-run.
// Nothing secret is printed. ./secrets/ is git-ignored.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEVICES = ["tank-a", "tank-b", "tank-c"];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "secrets");

/** RabbitMQ's rabbit_password_hashing_sha256: base64(salt ‖ sha256(salt ‖ password)). */
export function rabbitHash(password, salt = randomBytes(4)) {
  const digest = createHash("sha256").update(Buffer.concat([salt, Buffer.from(password, "utf8")])).digest();
  return Buffer.concat([salt, digest]).toString("base64");
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function buildDefinitions(passwords) {
  const user = (name, tags = []) => ({
    name,
    password_hash: rabbitHash(passwords[name]),
    hashing_algorithm: "rabbit_password_hashing_sha256",
    tags,
  });
  const quorum = (name, extra = {}) => ({
    name,
    vhost: "/",
    durable: true,
    auto_delete: false,
    arguments: { "x-queue-type": "quorum", ...extra },
  });
  return {
    vhosts: [{ name: "/" }],
    users: [
      user("admin", ["administrator"]),
      user("worker"),
      ...DEVICES.map((d) => user(d)),
    ],
    permissions: [
      { user: "admin", vhost: "/", configure: ".*", write: ".*", read: ".*" },
      // The worker can only consume its queue. Queues and bindings are declared
      // here, so it needs no configure or write rights at all.
      { user: "worker", vhost: "/", configure: "^$", write: "^$", read: "^rootzone\\.readings$" },
      // A device can publish to amq.topic (MQTT's exchange) and nothing else…
      ...DEVICES.map((d) => ({ user: d, vhost: "/", configure: "^$", write: "^amq\\.topic$", read: "^$" })),
    ],
    // …and only on its own routing key. tank-a can't publish as tank-b.
    topic_permissions: DEVICES.map((d) => ({
      user: d,
      vhost: "/",
      exchange: "amq.topic",
      write: `^rootzone\\.${escape(d)}\\.readings$`,
      read: "^$",
    })),
    exchanges: [
      { name: "rootzone.dlx", vhost: "/", type: "direct", durable: true, auto_delete: false, internal: false, arguments: {} },
    ],
    queues: [
      // After 5 failed deliveries (e.g. the database is down) a message moves to
      // the dead-letter queue instead of looping forever.
      quorum("rootzone.readings", {
        "x-dead-letter-exchange": "rootzone.dlx",
        "x-dead-letter-routing-key": "rootzone.readings.dlq",
        "x-delivery-limit": 5,
      }),
      quorum("rootzone.readings.dlq"),
    ],
    bindings: [
      { source: "amq.topic", vhost: "/", destination: "rootzone.readings", destination_type: "queue", routing_key: "rootzone.*.readings", arguments: {} },
      { source: "rootzone.dlx", vhost: "/", destination: "rootzone.readings.dlq", destination_type: "queue", routing_key: "rootzone.readings.dlq", arguments: {} },
    ],
  };
}

function main() {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);

  const names = [
    "pg_superuser_password",
    "pg_writer_password",
    "pg_api_password",
    "rmq_admin_password",
    "rmq_worker_password",
    ...DEVICES.map((d) => `device_${d}_password`),
  ];
  const created = [];
  for (const name of names) {
    const file = join(dir, name);
    if (!existsSync(file)) {
      // base64url: no characters that need escaping in URLs, shells or YAML.
      writeFileSync(file, randomBytes(24).toString("base64url"), { mode: 0o644 });
      created.push(name);
    }
  }
  const read = (name) => readFileSync(join(dir, name), "utf8").trim();

  const passwords = {
    admin: read("rmq_admin_password"),
    worker: read("rmq_worker_password"),
    ...Object.fromEntries(DEVICES.map((d) => [d, read(`device_${d}_password`)])),
  };
  writeFileSync(join(dir, "rmq_definitions.json"), JSON.stringify(buildDefinitions(passwords), null, 2), {
    mode: 0o644,
  });

  console.log(created.length ? `Created: ${created.join(", ")}` : "All passwords already existed; kept them.");
  console.log("Rebuilt secrets/rmq_definitions.json");
  console.log("RabbitMQ UI login: admin / contents of secrets/rmq_admin_password");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
