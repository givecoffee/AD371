import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { errorFields, intEnv, log, onShutdown, pgPool } from "../shared/runtime.ts";
import { backfill, syncOnce } from "./worker.ts";

const SERVICE = "sync-worker";
const say = (level: "info" | "warn" | "error", msg: string, fields: object = {}) =>
  log(SERVICE, level, msg, fields);

const legacy = new pg.Pool(pgPool("LEGACY_DB", 2));
const inventory = new pg.Pool(pgPool("INVENTORY_DB", 2));
for (const pool of [legacy, inventory]) {
  pool.on("error", (e) => say("error", "idle database client failed", errorFields(e)));
}

const interval = intEnv("SYNC_INTERVAL_MS", 500);
const heartbeat = process.env.HEARTBEAT_FILE ?? "/tmp/heartbeat";
let running = true;
let backfilled = false;
let failing = false;

onShutdown(SERVICE, async () => {
  running = false;
  await Promise.all([legacy.end(), inventory.end()]);
});

while (running) {
  try {
    if (!backfilled) {
      await backfill(legacy, inventory, say);
      backfilled = true;
    }
    let handled: number;
    do handled = await syncOnce(legacy, inventory, say);
    while (handled > 0 && running);
    if (failing) say("info", "sync recovered");
    failing = false;
  } catch (error) {
    // Either database being down only pauses the sync; events wait in the outbox.
    if (!failing) say("error", "sync paused, retrying", errorFields(error));
    failing = true;
  }
  // The healthcheck reads this file's age: the loop is alive even while a database is down.
  await writeFile(heartbeat, String(Date.now())).catch(() => {});
  await sleep(interval);
}
