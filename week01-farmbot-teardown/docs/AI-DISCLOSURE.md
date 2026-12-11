# AI disclosure: rootzone (Week 01)

## Architecture I chose

The design source for rootzone is my FirstFrost documents: the rootzone project context (the device pipeline and the reasons for it) and the FirstFrost decision log (hosting and hardening). The Week 01 FarmBot teardown was the course requirement this met. These decisions are mine:

| Decision | What I chose | Source |
|---|---|---|
| Shape | A FarmBot-style path from device to dashboard: sensor → MQTT → RabbitMQ → worker → Postgres → API → browser. | rootzone project context |
| Device identity | One RabbitMQ user per device with topic permissions, so the broker proves who published and the worker trusts the routing key, not the payload. | rootzone project context |
| Bad data | Reject malformed readings but keep them, store each reading once with manual acks, and show when a sensor goes quiet. | rootzone project context |
| Live updates | Server-Sent Events to the browser with a heartbeat. The browser never talks to the broker, unlike FarmBot. | rootzone project context |
| Scope | Read-only for now; actuation (pumps, dosing) deferred until access control and queued jobs exist. | rootzone project context |
| Hosting | Self-hosted on my own VPS with Docker Compose behind Cloudflare and Caddy; non-root, read-only containers with Docker secrets. | FirstFrost decision log |
| Build | Rebuild fresh rather than recover an old copy; Hono for the API; the name rootzone. | My answers below |
| Purpose | Grounded in my superhot peppers in Seattle and automatic watering and nutrients at a family farm. | My prompt below |

Claude proposed these and I reviewed and kept them: a quorum queue that dead-letters after 5 failed deliveries, Postgres `LISTEN/NOTIFY` to feed the stream, the 30-second stale threshold and 15-second heartbeat, shared zod schemas for worker, API and form, separate `ingest` and `data` networks, the exact per-service database grants, and a vanilla TypeScript dashboard with hand-built sparklines.

To rebuild rootzone from my documents, see my [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-01).

## Tool

**Claude (Opus model)** in claude.ai, with a cloud workspace (Node 22, Postgres 16, headless Chromium) and access to my local `AD371` folder. Docker Hub was blocked in that workspace, so the RabbitMQ half was never run there. It was first run on my Mac (see "My verification").

## Prompts

This session's prompts, verbatim:

1. _(Pasted the Week 01–02 plan.)_
2. Answers to Claude's multiple-choice questions:
   - "Week 01 FarmBot prototype: rebuild it fresh … or recover the old copy?" → **Rebuild**
   - "Which API framework should the Week 01 prototype use?" → **Hono**
   - "Week 02 FirstFrost styling …?" → **Plain CSS + ADR note**, then **Plain CSS now, ADR-007 later**
   - "What should the Week 01 prototype be called?" → **rootzone**
3. > FirstFrost has a personal journey, helping people with growing super hot carolina (and other type) peppers during the seattle cold as well as helping with automatic watering / nutrient systems at a family farm in a different location.
4. > let's execute this plan and include all of this in the README/context for the project

## What the AI produced first

The whole `week01-farmbot-teardown/` folder in one session, built in the plan's order with a check after each step:

1. Schema, per-service roles, secrets script, RabbitMQ definitions with per-device users. **Check:** a psql matrix showing each role is refused anything outside its job.
2. Sensor simulator and worker. **Check:** integration tests against real Postgres (redelivery, spoofing, unknown device, database outage).
3. Hono API with SSE. **Check:** the real API process streamed readings committed by the worker code (`curl -N /api/stream`).
4. Dashboard, threshold form, mapping page. **Check:** Playwright in headless Chromium (console, network, three viewports, form edge cases, double-click).

## Problems the AI's own checks caught (before I saw the code)

| # | What happened | Fix |
|---|---|---|
| 1 | The write-only `rootzone_writer` role failed every insert. `INSERT … ON CONFLICT (reading_id)` needs `SELECT` on the conflict column to detect a duplicate, which isn't obvious from the docs. | `GRANT SELECT (reading_id)`: one column, not the table. Confirmed the role still can't read `ph`. |
| 2 | A test meant to simulate "database down" passed for the wrong reason: the connection string's port overrode the fake one. | Fixed the test, not the worker. |
| 3 | The form only showed "min ≥ max" after every other error was fixed. Zod skips refinements while any field is invalid. | Each min/max refinement uses zod's `when` option, plus a test. |
| 4 | At 390 px the whole page scrolled sideways. The rejected-readings table stretched its grid column (`min-width: auto`). | `main > * { min-width: 0 }`; the table scrolls in its own region. |
| 5 | The hidden toast's empty box peeked above the bottom edge and covered a chart on mobile. Inputs without errors stretched taller than inputs with errors. | `visibility: hidden` when idle; `align-content: start` on fields. |

## My verification (Rae)

_What I verified, corrected or customized myself._

- [ ] `sh scripts/up.sh` builds and starts from a clean clone
- [ ] Broker ACL check: `docker compose --profile check run --rm acl-check` → all 4 PASS
- [ ] RabbitMQ UI (`compose.admin.yaml`): users `tank-a/b/c`, `worker`, `admin`; no `guest`; topic permissions as expected
- [ ] `sh scripts/test-integration.sh` passes on the Mac
- [ ] Read `src/worker/handle.ts`: is the routing-key-over-payload trust rule actually enforced? Try publishing a spoof yourself.
- [ ] Read `db/init/02-roles.sh`: does each grant match what the service does?
- [ ] FarmBot claims in `docs/ANALYSIS.md`: verified / corrected against source
- [ ] Anything I changed or customized:

**Findings:**

1.
2.
3.
