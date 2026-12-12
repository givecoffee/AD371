import { EventEmitter } from "node:events";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/api/app.ts";

pg.types.setTypeParser(1700, parseFloat);

/** Needs TEST_ADMIN_URL (reset only) and TEST_API_URL (the rootzone_api role). */
const adminUrl = process.env.TEST_ADMIN_URL;
const apiUrl = process.env.TEST_API_URL;

describe.skipIf(!adminUrl || !apiUrl)("API", () => {
  let admin: pg.Client;
  let db: pg.Pool;
  const hub = Object.assign(new EventEmitter(), { listening: true });
  let app: ReturnType<typeof createApp>;

  const valid = { name: "Greenhouse lettuce", ph_min: 5.5, ph_max: 6.5, ec_min: 1.2, ec_max: 2, temp_min: 18, temp_max: 24 };
  const patch = (body: unknown, headers: Record<string, string> = {}) =>
    app.request("/api/devices/tank-a", {
      method: "PATCH",
      headers: { "content-type": "application/json", host: "localhost:8080", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    db = new pg.Pool({ connectionString: apiUrl });
    app = createApp({ db, hub, maxStreams: 1, heartbeatMs: 50 });
  });
  afterAll(async () => {
    await Promise.all([admin?.end(), db?.end()]);
  });
  beforeEach(async () => {
    await admin.query("TRUNCATE readings, rejected_readings");
    await admin.query(
      `UPDATE devices SET name='Greenhouse lettuce', ph_min=5.5, ph_max=6.5, ec_min=1.2, ec_max=2, temp_min=18, temp_max=24 WHERE id='tank-a'`,
    );
  });

  it("lists devices with their latest reading", async () => {
    await admin.query(
      `INSERT INTO readings (reading_id, device_id, measured_at, ph, ec, temp_c)
       VALUES (gen_random_uuid(), 'tank-a', now() - interval '10 s', 5.9, 1.4, 20.5),
              (gen_random_uuid(), 'tank-a', now(), 6.1, 1.5, 21.0)`,
    );
    const res = await app.request("/api/devices");
    const { devices } = (await res.json()) as { devices: Array<Record<string, unknown>> };
    expect(res.status).toBe(200);
    expect(devices.map((d) => d.id)).toEqual(["tank-a", "tank-b", "tank-c"]);
    expect(devices[0]).toMatchObject({ last_ph: 6.1, ph_min: 5.5 });
    expect(devices[1]?.last_ph).toBeNull();
    expect(((await (await app.request("/api/devices")).json()) as { read_only: boolean }).read_only).toBe(false);
  });

  it("returns bucketed history and validates the window", async () => {
    await admin.query(
      `INSERT INTO readings (reading_id, device_id, measured_at, ph, ec, temp_c)
       SELECT gen_random_uuid(), 'tank-a', now() - (g || ' s')::interval, 6, 1.5, 21 FROM generate_series(1, 60) g`,
    );
    const ok = await app.request("/api/devices/tank-a/readings?minutes=15");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { points: unknown[]; bucket_seconds: number };
    expect(body.bucket_seconds).toBe(3);
    expect(body.points.length).toBeGreaterThan(10);
    expect((await app.request("/api/devices/tank-a/readings?minutes=0")).status).toBe(400);
    expect((await app.request("/api/devices/tank-a/readings?minutes=abc")).status).toBe(400);
    expect((await app.request("/api/devices/tank-a/readings?minutes=99999")).status).toBe(400);
  });

  it("saves valid thresholds", async () => {
    const res = await patch({ ...valid, name: "Lettuce (NFT)", ph_max: 6.4 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { device: { ph_max: number } }).device.ph_max).toBe(6.4);
  });

  it.each([
    ["empty name", { ...valid, name: "" }, "name"],
    ["500-character name", { ...valid, name: "x".repeat(500) }, "name"],
    ["letters", { ...valid, ph_min: "abc" }, "ph_min"],
    ["min ≥ max", { ...valid, ec_min: 2, ec_max: 2 }, "ec_max"],
    ["pH above 14", { ...valid, ph_max: 15 }, "ph_max"],
  ])("rejects %s with a field error (422)", async (_n, body, field) => {
    const res = await patch(body);
    expect(res.status).toBe(422);
    const json = (await res.json()) as { errors: Record<string, string> };
    expect(Object.keys(json.errors)).toContain(field);
  });

  it("refuses non-JSON, cross-origin, oversized and mass-assignment requests", async () => {
    expect((await patch(valid, { "content-type": "text/plain" })).status).toBe(415);
    expect((await patch(valid, { origin: "https://evil.example" })).status).toBe(403);
    expect((await patch(valid, { origin: "null" })).status).toBe(403);
    expect((await patch(valid, { origin: "http://localhost:8080" })).status).toBe(200);
    expect((await patch({ ...valid, pad: "x".repeat(5000) })).status).toBe(413);
    expect((await patch({ ...valid, id: "tank-z" })).status).toBe(422);
    expect((await patch("{not json")).status).toBe(400);
  });

  it("returns 404 for unknown or malformed device ids", async () => {
    const res = await app.request("/api/devices/tank-z", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(valid),
    });
    expect(res.status).toBe(404);
    expect((await app.request("/api/devices/..%2Fetc/readings")).status).toBe(404);
  });

  it("is idempotent under a double-submit", async () => {
    const [a, b] = await Promise.all([patch(valid), patch(valid)]);
    expect([a.status, b.status]).toEqual([200, 200]);
  });

  it("sets a CSP and never leaks internals on errors", async () => {
    const res = await app.request("/api/devices");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    const broken = createApp({ db: { query: () => Promise.reject(new Error("password authentication failed for user x")) } as unknown as pg.Pool, hub });
    const err = await broken.request("/api/devices");
    expect(err.status).toBe(500);
    expect(await err.text()).toBe('{"error":"internal_error"}');
  });

  it("streams committed events over SSE and caps concurrent streams", async () => {
    const res = await app.request("/api/stream");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect((await app.request("/api/stream")).status).toBe(503); // maxStreams = 1

    const reader = res.body!.getReader();
    const text = new TextDecoder();
    let seen = "";
    hub.emit("event", JSON.stringify({ type: "reading", device_id: "tank-a", ph: 6 }));
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && !(seen.includes("event: reading") && seen.includes(": heartbeat"))) {
      const { value } = await reader.read();
      seen += text.decode(value);
    }
    await reader.cancel();
    expect(seen).toContain("event: status");
    expect(seen).toContain("event: reading");
    expect(seen).toContain(": heartbeat");
  });
});
