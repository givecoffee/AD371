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
| Build | Rebuild fresh rather than recover an old copy; Hono for the API; the name rootzone. | My answers in the design chat |
| Purpose | Grounded in my superhot peppers in Seattle and automatic watering and nutrients at a family farm. | My own goals for the project |

Claude proposed these and I reviewed and kept them: a quorum queue that dead-letters after 5 failed deliveries, Postgres `LISTEN/NOTIFY` to feed the stream, the 30-second stale threshold and 15-second heartbeat, shared zod schemas for worker, API and form, separate `ingest` and `data` networks, the exact per-service database grants, and a vanilla TypeScript dashboard with hand-built sparklines.

To rebuild rootzone from my documents, see my [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-01).

## Tool

**Claude (Opus model)** in claude.ai, with a cloud workspace (Node 22, Postgres 16, headless Chromium) and access to my local `AD371` folder. Docker Hub was blocked in that workspace, so the RabbitMQ half was never run there. It was first run on my Mac (see "My verification").

## How I worked with Claude

The architecture is mine, from the documents named above. Claude helped implement it: I gave it my plan, answered its questions on rebuilding versus recovering, the API framework and the name, and it built the folder; I review what it produces. The specifics it proposed are listed above under "Claude proposed these and I reviewed and kept them". To rebuild rootzone, see my [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-01).

## What the AI produced first

The whole `week01-farmbot-teardown/` folder in one session, built in the plan's order with a check after each step:

1. Schema, per-service roles, secrets script, RabbitMQ definitions with per-device users. **Check:** a psql matrix showing each role is refused anything outside its job.
2. Sensor simulator and worker. **Check:** integration tests against real Postgres (redelivery, spoofing, unknown device, database outage).
3. Hono API with SSE. **Check:** the real API process streamed readings committed by the worker code (`curl -N /api/stream`).
4. Dashboard, threshold form, mapping page. **Check:** Playwright in headless Chromium (console, network, three viewports, form edge cases, double-click).

## Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit below.

| # | What Claude got wrong | How it was caught | Fix |
|---|---|---|---|
| 1 | **Wrong assumption.** The write-only `rootzone_writer` role failed every insert. `INSERT … ON CONFLICT (reading_id)` needs `SELECT` on the conflict column to detect a duplicate, which isn't obvious from the docs. | Claude's integration tests against real Postgres. | `GRANT SELECT (reading_id)`: one column, not the table. Confirmed the role still can't read `ph`. Shipped in [PR #12](https://github.com/givecoffee/AD371/pull/12). |
| 2 | **Wrong assumption.** A test meant to simulate "database down" passed for the wrong reason: the connection string's port overrode the fake one. | Claude's integration tests. | Fixed the test, not the worker. Shipped in [PR #12](https://github.com/givecoffee/AD371/pull/12). |
| 3 | **Bug.** The form only showed "min ≥ max" after every other error was fixed. Zod skips refinements while any field is invalid. | Claude's Playwright run of the form's edge cases. | Each min/max refinement uses zod's `when` option, plus a test. Shipped in [PR #12](https://github.com/givecoffee/AD371/pull/12). |
| 4 | **Bug.** At 390 px the whole page scrolled sideways. The rejected-readings table stretched its grid column (`min-width: auto`). | Claude's Playwright run at three viewports. | `main > * { min-width: 0 }`; the table scrolls in its own region. Shipped in [PR #12](https://github.com/givecoffee/AD371/pull/12). |
| 5 | **Bug.** The hidden toast's empty box peeked above the bottom edge and covered a chart on mobile. Inputs without errors stretched taller than inputs with errors. | Claude's Playwright run at three viewports. | `visibility: hidden` when idle; `align-content: start` on fields. Shipped in [PR #12](https://github.com/givecoffee/AD371/pull/12). |
| 6 | **Bug.** The API's host port was hard-coded to 8080. | I found it running the stack on my own Windows computer, since Docker couldn't run in Claude's workspace (my finding 1 below). | The host port is `API_PORT`, default 8080. [Commit cc96f71](https://github.com/givecoffee/AD371/pull/12/commits/cc96f71efe82c3f8fed929800cfc2679556c9884ed5c79f04758ee94dfda8892) |
| 7 | **Bug.** The worker declared the readings queue itself, though its own comment says the broker definitions declare the queue and the worker only consumes. | I found it running the stack on my own Windows computer (my finding 2 below). | The worker declares the queue passively: it only checks that the queue exists. [Commit 0d12c4a](https://github.com/givecoffee/AD371/pull/12/commits/0d12c4a84933d3c9c69eaa724b09266fcfc973ce206e7d3907457f0a1710a9fb) |
| 8 | **Bug.** `test-integration.sh` assumed a Unix shell. Under Git Bash on Windows, Docker got a Unix-style host path and the shell rewrote container paths like `/run/secrets`. | I found it running the tests under Git Bash on my own Windows computer (my finding 3 below). | The script gives Docker a Windows path when there is one and turns off the path rewriting; both do nothing on macOS and Linux. [Commit 77f36c3](https://github.com/givecoffee/AD371/pull/12/commits/77f36c34c662a7cc01beb0c293e6c5b9cca1c441fcfb19df03ac3bbfeb21c0ce) |
| 9 | **Bug.** The page's Content Security Policy forbids `eval`. Zod 4 probes for it to compile faster validators; the probe is caught, but Chrome still reported a CSP issue. | Chrome's Issues panel on the dashboard. | `z.config({ jitless: true })`, set in a file the dashboard imports first, before any schema is built. [Commit 859986f](https://github.com/givecoffee/AD371/pull/12/commits/859986fdacede00e887028206eab4d998838efd8e392a3cfc4b1b40dc39718d4) |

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

**Findings:** three things broke when I ran the stack on my own Windows computer, which Docker couldn't do in Claude's workspace. Each is also in Claude's mistakes above.

1. **Port 8080 was already taken**, so the API couldn't publish its port and the stack didn't start. Claude had hard-coded the host port. It's now `API_PORT`, default 8080. [Commit cc96f71](https://github.com/givecoffee/AD371/pull/12/commits/cc96f71efe82c3f8fed929800cfc2679556c9884ed5c79f04758ee94dfda8892)
2. **The worker couldn't consume.** It declared the readings queue itself, which needs configure rights its broker login doesn't have, though its own comment says the broker definitions declare the queue. It now declares the queue passively, which only checks that it exists. [Commit 0d12c4a](https://github.com/givecoffee/AD371/pull/12/commits/0d12c4a84933d3c9c69eaa724b09266fcfc973ce206e7d3907457f0a1710a9fb)
3. **The integration tests failed under Git Bash.** The script assumed a Unix shell: Docker got a Unix-style host path, and Git Bash rewrote container paths like `/run/secrets`. The script now gives Docker a Windows path when there is one and turns off the path rewriting. [Commit 77f36c3](https://github.com/givecoffee/AD371/pull/12/commits/77f36c34c662a7cc01beb0c293e6c5b9cca1c441fcfb19df03ac3bbfeb21c0ce)

## Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and docs; Claude's workspace couldn't run Docker, so none of it was run against the stack. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Trust rule:** the worker takes the device from the routing key, which the broker's topic permissions tie to each probe's login, and rejects a reading whose own `device_id` disagrees ([readings.ts](../src/shared/readings.ts)). It matches the claim.
- **Grants:** the writer can only insert readings and rejected readings and read the one column (`reading_id`) its duplicate check needs; the API can read and can update only a device's name and thresholds ([02-roles.sh](../db/init/02-roles.sh)). Each grant matches what the service does.
- **Open, likely bug: "dead-letter after 5 failed deliveries" probably never happens.** The worker nacks a failed message with requeue, and the queue relies on `x-delivery-limit: 5`. On RabbitMQ 4, which this stack runs, a requeued nack doesn't raise the delivery count; only a consumer that disconnects without acking does. FirstFrost hit exactly this ([frost-check queue, row 1](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/frost-check-queue.md#claudes-mistakes-and-fixes)). So a reading that fails for a reason other than an unknown device or a failed CHECK would be retried forever instead of moving to `rootzone.readings.dlq`. Not run. To see it: revoke `INSERT` on `readings` from `rootzone_writer`, publish one reading, and watch the dead-letter queue stay empty while the worker log repeats.
- The other items (a clean start, the broker ACL check, the RabbitMQ UI, the integration tests on the Mac and the FarmBot claims) need the running stack or my own reading, so Claude left them for me.
