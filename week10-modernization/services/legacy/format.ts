// The monolith's response style, kept exactly as old clients expect it: an upper-case
// envelope, upper-case field names, prices as strings and US-style local timestamps.

export interface LegacyEnvelope {
  STATUS: "OK" | "ERR";
  SERVED_BY: "LEGACY_MONOLITH";
  SERVER_TS: string;
  RESULT?: unknown;
  ERR_CD?: string;
  ERR_MSG?: string;
}

/** 12/11/2026 14:03:05, in the server's time zone, the way the old reports printed dates. */
export function legacyTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${pad(date.getMonth() + 1)}/${pad(date.getDate())}/${date.getFullYear()} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function ok(result: unknown, now = new Date()): LegacyEnvelope {
  return {
    STATUS: "OK",
    SERVED_BY: "LEGACY_MONOLITH",
    SERVER_TS: legacyTimestamp(now),
    RESULT: result,
  };
}

export function err(code: string, message: string, now = new Date()): LegacyEnvelope {
  return {
    STATUS: "ERR",
    SERVED_BY: "LEGACY_MONOLITH",
    SERVER_TS: legacyTimestamp(now),
    ERR_CD: code,
    ERR_MSG: message,
  };
}

/** Postgres numeric(8,2) arrives as a string already; this keeps two decimals either way. */
export function price(value: string | number): string {
  return Number(value).toFixed(2);
}
