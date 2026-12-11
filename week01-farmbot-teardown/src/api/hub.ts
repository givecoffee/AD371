import { EventEmitter } from "node:events";
import pg from "pg";
import { log } from "../shared/config.ts";
import { CHANNEL } from "../worker/handle.ts";

/**
 * One LISTEN connection for the whole API, fanned out to every SSE client.
 * The browser never talks to the broker or the database; it only sees events
 * that the worker committed.
 */
export class Hub extends EventEmitter {
  listening = false;
  #client: pg.Client | null = null;
  #closed = false;
  readonly config: pg.ClientConfig;

  constructor(config: pg.ClientConfig) {
    super();
    this.config = config;
    this.setMaxListeners(0);
  }

  async start(): Promise<void> {
    if (this.#closed) return;
    const client = new pg.Client(this.config);
    client.on("notification", (n) => {
      if (n.channel === CHANNEL && n.payload) this.emit("event", n.payload);
    });
    client.on("error", (err) => {
      log("warn", "listener lost; reconnecting", { error: err.message });
      this.listening = false;
      this.emit("status", "down");
      client.end().catch(() => {});
      setTimeout(() => void this.start(), 2000).unref();
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      this.#client = client;
      this.listening = true;
      this.emit("status", "up");
    } catch (err) {
      log("warn", "listener connect failed; retrying", { error: (err as Error).message });
      client.end().catch(() => {});
      setTimeout(() => void this.start(), 2000).unref();
    }
  }

  async stop() {
    this.#closed = true;
    await this.#client?.end().catch(() => {});
  }
}
