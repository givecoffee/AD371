import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.ts";
import { flag } from "../src/shared/config.ts";

/** A stand-in pool that records every query, so a test can prove none ran. */
function fakeDb(rows: unknown[] = []) {
  const queries: string[] = [];
  const db = {
    query: (sql: string) => {
      queries.push(sql);
      return Promise.resolve({ rows });
    },
  } as unknown as Pool;
  return { db, queries };
}
const hub = Object.assign(new EventEmitter(), { listening: true });
const valid = { name: "Greenhouse lettuce", ph_min: 5.5, ph_max: 6.5, ec_min: 1.2, ec_max: 2, temp_min: 18, temp_max: 24 };
const patch = (app: ReturnType<typeof createApp>, body: string, headers: Record<string, string> = {}) =>
  app.request("/api/devices/tank-a", {
    method: "PATCH",
    headers: { "content-type": "application/json", host: "rootzone.example", ...headers },
    body,
  });

describe("public read-only mode", () => {
  it("refuses threshold edits before reading the body or touching the database", async () => {
    const { db, queries } = fakeDb();
    const app = createApp({ db, hub, readOnly: true });
    const cases = [
      await patch(app, JSON.stringify(valid)),
      await patch(app, JSON.stringify(valid), { origin: "https://rootzone.example" }),
      await patch(app, "{not json"),
      await patch(app, "x".repeat(5000)),
      await patch(app, JSON.stringify(valid), { "content-type": "text/plain" }),
    ];
    for (const res of cases) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "read_only" });
    }
    expect(queries).toEqual([]);
  });

  it("tells the dashboard it is read-only", async () => {
    const app = createApp({ db: fakeDb([{ id: "tank-a" }]).db, hub, readOnly: true });
    const res = await app.request("/api/devices");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ devices: [{ id: "tank-a" }], read_only: true });
  });

  it("is off unless asked for, so local runs keep the editor", async () => {
    const { db } = fakeDb([{ id: "tank-a" }]);
    const app = createApp({ db, hub });
    expect(((await (await app.request("/api/devices")).json()) as { read_only: boolean }).read_only).toBe(false);
    // Reaches validation (422) instead of the read-only refusal.
    expect((await patch(app, JSON.stringify({ ...valid, name: "" }))).status).toBe(422);
  });

  it("keeps reads, history and the live stream open to visitors", async () => {
    const app = createApp({ db: fakeDb().db, hub, readOnly: true, heartbeatMs: 50 });
    expect((await app.request("/api/devices/tank-a/readings?minutes=15")).status).toBe(200);
    expect((await app.request("/api/rejected")).status).toBe(200);
    const stream = await app.request("/api/stream");
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    await stream.body?.cancel();
  });
});

describe("flag()", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["0", false],
    ["true", true],
    ["1", true],
  ])("reads %j as %s", (value, expected) => {
    if (value !== undefined) vi.stubEnv("READ_ONLY", value);
    else delete process.env.READ_ONLY;
    expect(flag("READ_ONLY")).toBe(expected);
  });

  it.each(["yes", "TRUE", "ture", "on"])("stops startup on %j instead of guessing", (value) => {
    vi.stubEnv("READ_ONLY", value);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    expect(() => flag("READ_ONLY")).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
