import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import pg from "pg";
import { flag, loadConfig, log } from "../shared/config.ts";
import { createApp } from "./app.ts";
import { Hub } from "./hub.ts";

// NUMERIC columns arrive as strings by default; every value here fits a double.
pg.types.setTypeParser(1700, parseFloat);

const cfg = loadConfig({
  pgHost: { env: "PGHOST" },
  host: { env: "HOST" },
  port: { env: "PORT" },
  pgPassword: { file: "PG_PASSWORD_FILE" },
});

// Public deployments set READ_ONLY=true; local runs keep the threshold editor.
const readOnly = flag("READ_ONLY");

const conn = { host: cfg.pgHost, database: "rootzone", user: "rootzone_api", password: cfg.pgPassword };
const db = new pg.Pool({ ...conn, max: 10, statement_timeout: 5000 });
db.on("error", (err) => log("error", "pg pool error", { error: err.message }));

const hub = new Hub(conn);
await hub.start();

const app = createApp({ db, hub, readOnly });
// The built dashboard is served from the same origin as the API: no CORS.
app.use("/*", serveStatic({ root: "./dist/web" }));

const server = serve({ fetch: app.fetch, hostname: cfg.host, port: Number(cfg.port) }, (info) =>
  log("info", "api listening", { host: info.address, port: info.port, read_only: readOnly }),
);

async function shutdown() {
  server.close();
  await hub.stop();
  await db.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
