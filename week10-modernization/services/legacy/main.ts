import { createServer } from "node:http";
import pg from "pg";
import { errorFields, intEnv, log, onShutdown, pgPool } from "../shared/runtime.ts";
import { createLegacyHandler } from "./app.ts";
import { pgStore } from "./store.ts";

const SERVICE = "legacy-monolith";
const pool = new pg.Pool(pgPool("DB", 10));
pool.on("error", (e) => log(SERVICE, "error", "idle database client failed", errorFields(e)));

const handler = createLegacyHandler(pgStore(pool), {
  delayMs: intEnv("LEGACY_DELAY_MS", 150),
  jitterMs: intEnv("LEGACY_JITTER_MS", 100),
  log: (level, msg, fields) => log(SERVICE, level, msg, fields),
});

const server = createServer((req, res) => void handler(req, res));
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
const port = intEnv("PORT", 3000);
server.listen(port, "0.0.0.0", () => log(SERVICE, "info", "listening", { port }));

onShutdown(SERVICE, async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});
