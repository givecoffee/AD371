import { readFileSync } from "node:fs";

/**
 * Fail-fast config. Each service lists what it needs; startup stops with every
 * missing setting named at once. Secrets are read from files (Docker secrets),
 * never from plain environment variables, and there are no fallback defaults.
 */
export function loadConfig<K extends string>(spec: Record<K, { env?: string; file?: string }>) {
  const out = {} as Record<K, string>;
  const missing: string[] = [];
  for (const key of Object.keys(spec) as K[]) {
    const { env, file } = spec[key];
    if (file) {
      const path = process.env[file];
      if (!path) {
        missing.push(`${file} (path to secret file)`);
        continue;
      }
      try {
        const value = readFileSync(path, "utf8").trim();
        if (!value) throw new Error("empty");
        out[key] = value;
      } catch {
        missing.push(`${file} → ${path} (unreadable or empty)`);
      }
    } else if (env) {
      const value = process.env[env];
      if (!value) missing.push(env);
      else out[key] = value;
    }
  }
  if (missing.length) {
    console.error(JSON.stringify({ level: "fatal", msg: "missing configuration", missing }));
    process.exit(1);
  }
  return out;
}

/** Structured one-line logs; never pass secrets or raw payloads in `extra`. */
export function log(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}) {
  console[level === "info" ? "log" : level](
    JSON.stringify({ level, msg, time: new Date().toISOString(), ...extra }),
  );
}

/**
 * Optional on/off setting. Unset, empty, "false" or "0" is off; "true" or "1" is
 * on. Anything else stops startup, so a typo can't quietly leave a switch off.
 */
export function flag(name: string): boolean {
  const value = process.env[name];
  if (value === undefined || value === "" || value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  console.error(JSON.stringify({ level: "fatal", msg: "invalid configuration", setting: name, expected: "true or false" }));
  process.exit(1);
}
