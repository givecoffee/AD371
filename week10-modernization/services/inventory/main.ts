import { serve } from "@hono/node-server";
import pg from "pg";
import { errorFields, intEnv, log, onShutdown, pgPool } from "../shared/runtime.ts";
import { createInventoryApp } from "./app.ts";
import { pgStore } from "./store.ts";

const SERVICE = "modern-inventory";
const pool = new pg.Pool(pgPool("DB", 10));
pool.on("error", (e) => log(SERVICE, "error", "idle database client failed", errorFields(e)));

const app = createInventoryApp(pgStore(pool), (level, msg, fields) =>
  log(SERVICE, level, msg, fields),
);
const port = intEnv("PORT", 3000);
const server = serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, () =>
  log(SERVICE, "info", "listening", { port }),
);

onShutdown(SERVICE, async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});
