// Small helpers every service shares: settings from the environment, passwords from
// Docker secret files, one JSON log line per event, and a clean shutdown.
import { readFileSync } from "node:fs";
import type { PoolConfig } from "pg";

export function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

export function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number`);
  return value;
}

/** Reads a password from the file named by <prefix>_PASSWORD_FILE, never from the environment. */
export function pgPool(prefix: string, max = 5): PoolConfig {
  const file = env(`${prefix}_PASSWORD_FILE`);
  const password = readFileSync(file, "utf8").trim();
  if (!password) throw new Error(`${file} is empty`);
  return {
    host: env(`${prefix}_HOST`),
    port: intEnv(`${prefix}_PORT`, 5432),
    database: env(`${prefix}_NAME`),
    user: env(`${prefix}_USER`),
    password,
    max,
    connectionTimeoutMillis: 2_000,
    idleTimeoutMillis: 30_000,
  };
}

type Level = "info" | "warn" | "error";

export function log(service: string, level: Level, msg: string, fields: object = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), level, service, msg, ...fields });
  if (level === "info") process.stdout.write(line + "\n");
  else process.stderr.write(line + "\n");
}

export function errorFields(err: unknown): { err: { type: string; message: string } } {
  if (err instanceof Error) return { err: { type: err.name, message: err.message } };
  return { err: { type: typeof err, message: String(err) } };
}

/** Runs `close` once on SIGTERM or SIGINT, then exits. Docker sends SIGTERM on stop. */
export function onShutdown(service: string, close: () => Promise<void>): void {
  let closing = false;
  const handler = (signal: string) => {
    if (closing) return;
    closing = true;
    log(service, "info", "shutting down", { signal });
    close().then(
      () => process.exit(0),
      (err: unknown) => {
        log(service, "error", "shutdown failed", errorFields(err));
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => handler("SIGTERM"));
  process.on("SIGINT", () => handler("SIGINT"));
}
