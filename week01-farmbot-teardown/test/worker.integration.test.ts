import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CHANNEL, handle } from "../src/worker/handle.ts";

/**
 * Runs against a real Postgres with db/init applied. Set:
 *   TEST_ADMIN_URL  superuser URL, only used to reset tables and count rows
 *   TEST_WRITER_URL rootzone_writer URL, the role the worker really uses
 * Skipped when they're not set.
 */
const adminUrl = process.env.TEST_ADMIN_URL;
const writerUrl = process.env.TEST_WRITER_URL;

describe.skipIf(!adminUrl || !writerUrl)("worker → Postgres", () => {
  let admin: pg.Client;
  let listener: pg.Client;
  let writer: pg.Pool;
  const events: Array<{ type: string }> = [];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    listener = new pg.Client({ connectionString: adminUrl });
    writer = new pg.Pool({ connectionString: writerUrl });
    await admin.connect();
    await listener.connect();
    listener.on("notification", (n) => events.push(JSON.parse(n.payload ?? "{}")));
    await listener.query(`LISTEN ${CHANNEL}`);
  });

  afterAll(async () => {
    await Promise.all([admin?.end(), listener?.end(), writer?.end()]);
  });

  beforeEach(async () => {
    await admin.query("TRUNCATE readings, rejected_readings");
    events.length = 0;
  });

  const settle = () => new Promise((r) => setTimeout(r, 100));
  const count = async (table: string) =>
    Number((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
  const body = (o: Record<string, unknown> = {}) =>
    Buffer.from(
      JSON.stringify({
        id: randomUUID(),
        device_id: "tank-a",
        measured_at: new Date().toISOString(),
        ph: 6.0,
        ec: 1.5,
        temp_c: 21,
        ...o,
      }),
    );

  it("stores a valid reading and announces it once", async () => {
    expect(await handle(writer, body(), "rootzone.tank-a.readings")).toBe("stored");
    await settle();
    expect(await count("readings")).toBe(1);
    expect(events.map((e) => e.type)).toEqual(["reading"]);
  });

  it("a redelivered message does not create a duplicate row or event", async () => {
    const msg = body();
    expect(await handle(writer, msg, "rootzone.tank-a.readings")).toBe("stored");
    expect(await handle(writer, msg, "rootzone.tank-a.readings")).toBe("duplicate");
    await settle();
    expect(await count("readings")).toBe(1);
    expect(events.filter((e) => e.type === "reading")).toHaveLength(1);
  });

  it("files malformed and spoofed messages as rejected", async () => {
    expect(await handle(writer, Buffer.from('{"ph": 6.0, "trunc'), "rootzone.tank-a.readings")).toBe("rejected");
    expect(await handle(writer, body({ device_id: "tank-b" }), "rootzone.tank-a.readings")).toBe("rejected");
    await settle();
    expect(await count("readings")).toBe(0);
    const reasons = (await admin.query("SELECT reason FROM rejected_readings ORDER BY id")).rows.map((r) => r.reason);
    expect(reasons).toEqual(["invalid_json", "device_id_mismatch"]);
    expect(events.map((e) => e.type)).toEqual(["rejected", "rejected"]);
  });

  it("rejects a well-formed reading from an unregistered device instead of retrying forever", async () => {
    expect(await handle(writer, body({ device_id: "tank-z" }), "rootzone.tank-z.readings")).toBe("rejected");
    const row = (await admin.query("SELECT device_id, reason FROM rejected_readings")).rows[0];
    expect(row).toEqual({ device_id: "tank-z", reason: "unknown_device" });
  });

  it("strips control characters from the stored excerpt", async () => {
    await handle(writer, Buffer.from("\u0000\u001b[31mnot json"), "rootzone.tank-a.readings");
    const row = (await admin.query("SELECT raw_excerpt FROM rejected_readings")).rows[0];
    expect(row.raw_excerpt).toBe("··[31mnot json");
  });

  it("throws (so the broker redelivers) when the database is unavailable", async () => {
    const url = new URL(writerUrl!);
    url.port = "1"; // nothing listens here
    const dead = new pg.Pool({ connectionString: url.toString(), connectionTimeoutMillis: 500 });
    await expect(handle(dead, body(), "rootzone.tank-a.readings")).rejects.toThrow();
    await dead.end();
  });
});
