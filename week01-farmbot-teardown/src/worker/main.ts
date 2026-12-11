import pg from "pg";
import { Connection } from "rabbitmq-client";
import { loadConfig, log } from "../shared/config.ts";
import { handle } from "./handle.ts";

const cfg = loadConfig({
  amqpHost: { env: "AMQP_HOST" },
  pgHost: { env: "PGHOST" },
  amqpPassword: { file: "AMQP_PASSWORD_FILE" },
  pgPassword: { file: "PG_PASSWORD_FILE" },
});

const db = new pg.Pool({
  host: cfg.pgHost,
  database: "rootzone",
  user: "rootzone_writer",
  password: cfg.pgPassword,
  max: 5,
});
db.on("error", (err) => log("error", "pg pool error", { error: err.message }));

const rabbit = new Connection({
  hostname: cfg.amqpHost,
  username: "worker",
  password: cfg.amqpPassword,
  vhost: "/",
  connectionName: "rootzone-worker",
});
rabbit.on("error", (err) => log("error", "amqp error", { error: err.message }));
rabbit.on("connection", () => log("info", "amqp connected"));

const counts = { stored: 0, duplicate: 0, rejected: 0, failed: 0 };

// The queue is declared by the broker definitions; the worker only consumes.
// Returning normally acks; throwing nacks with requeue (manual ack semantics).
const consumer = rabbit.createConsumer(
  { queue: "rootzone.readings", queueOptions: { passive: true }, qos: { prefetchCount: 20 }, requeue: true },
  async (msg) => {
    const body = Buffer.isBuffer(msg.body) ? msg.body : Buffer.from(String(msg.body ?? ""));
    try {
      counts[await handle(db, body, msg.routingKey)]++;
    } catch (err) {
      counts.failed++;
      log("error", "processing failed; message will be redelivered", {
        routingKey: msg.routingKey,
        redelivered: msg.redelivered,
        error: (err as Error).message,
      });
      throw err;
    }
  },
);
consumer.on("error", (err) => log("error", "consumer error", { error: err.message }));

const stats = setInterval(() => {
  log("info", "worker stats (last 60 s)", { ...counts });
  counts.stored = counts.duplicate = counts.rejected = counts.failed = 0;
}, 60_000);
stats.unref();

async function shutdown() {
  log("info", "shutting down");
  await consumer.close(); // stop taking new messages, finish in-flight ones
  await rabbit.close();
  await db.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
