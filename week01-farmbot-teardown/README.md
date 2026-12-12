# rootzone

**Live readings from remote hydroponic reservoirs, built by tearing down how FarmBot gets data from a device to a browser.**

**Live demo:** [rootzone.raemaffei.com](https://rootzone.raemaffei.com), read-only.

AD371 Week 01 · Architectural Analysis, AI-Assisted Prototyping & QA · part of the [FirstFrost](https://github.com/givecoffee/firstfrost) project.

---

## Why this exists

FirstFrost started with two growing problems in two places.

**At home in Seattle**, I grow superhot peppers: Carolina Reapers and other varieties that are really tropical perennials. They need a long warm season, cold nights well above freezing damage them, and here they spend the winter indoors under lights. The hard part is timing and care: when to start seeds, when to bring plants in, and what each plant needs for light and nutrients. That's what the FirstFrost app is for.

**At a family farm further away (remote)**, there's a greenhouse with hydroponic reservoirs and automated watering and nutrient systems. I'm usually not there, and much of the work happens over a weak internet connection. The hard part there is knowing when a reservoir's pH, nutrient strength (EC) or water temperature drifts, or when a sensor goes quiet, **before the plants show it**.

rootzone is the second problem. For the Week 01 teardown I studied how the [FarmBot Web App](https://github.com/FarmBot/Farmbot-Web-App) moves data from a device to a browser, then rebuilt that subsystem for the farm's tanks.

## What it does

```
 sensor-tank-a ┐                                            ┌─ /api/devices
 sensor-tank-b ┼─ MQTT ─▶ RabbitMQ ─ AMQP ─▶ worker ─ SQL ─▶ Postgres ─ LISTEN ─▶ API ─┤
 sensor-tank-c ┘  (per-device logins)        (validate,        (CHECK limits,       (Hono)└─ /api/stream (SSE) ─▶ dashboard
                                              manual ack,       per-service roles)
                                              idempotent)
```

- **Three simulated tank probes** publish pH, EC and water temperature every 2 seconds. About 3% of messages are garbage on purpose: truncated JSON, impossible pH, missing fields, wrong types, and a reading that claims to be another tank.
- **RabbitMQ** accepts them over MQTT. Each tank has its own broker login and can publish **only on its own topic**.
- **The worker** consumes a durable quorum queue with manual acks. It validates every message, stores good readings exactly once, files bad ones as rejected, and announces committed rows to the API in the same transaction.
- **Postgres** is the system of record. CHECK constraints repeat the physical limits, so even a bug in the worker can't store a pH of 99.
- **The API** serves the dashboard and streams new readings with Server-Sent Events. The browser never touches the broker.
- **The dashboard** shows live values, sparklines against each tank's target band, an **amber stale warning after 30 s of silence**, out-of-range alerts, a threshold editor and the rejected-readings log. `/mapping.html` explains how each piece corresponds to FarmBot.

## Decisions and why

The setting shaped these.

| Decision | Why it matters at a remote farm |
|---|---|
| One broker user per device, topic permissions on `rootzone.<id>.readings` | A stolen or cloned sensor credential can't impersonate another tank or read anything. |
| Device identity comes from the **routing key**, not the message body | The broker already authenticated who published. A body claiming another `device_id` is rejected as `device_id_mismatch`. |
| Manual ack + `ON CONFLICT (reading_id) DO NOTHING` | Bad links mean redelivery. A reading is stored exactly once, and the dashboard hears about it once. |
| Quorum queue, dead-letter after 5 failed deliveries | If Postgres is down, messages wait and retry. A message that can never succeed moves aside instead of looping forever. |
| Malformed readings are **kept**, truncated and stripped of control characters | A probe that's failing shows up as a pattern instead of silently disappearing. |
| Stale indicator at 30 s | At a remote site, a quiet sensor is the most dangerous state, because it looks like "all fine". |
| SSE with a 15 s heartbeat instead of browser MQTT (FarmBot's approach) | Viewers are read-only, so they don't need broker credentials. The heartbeat keeps proxies like Cloudflare (≈100 s idle limit) from cutting the stream. |
| Shared zod schemas (`src/shared`) for worker, API and form | The browser and server can't disagree on what's valid; the form's inline errors are the server's rules. |
| Separate `ingest` / `data` networks, both internal | Sensors can't reach the database, and the API can't reach the broker. Only the API has a host port, on `127.0.0.1`. |
| Per-service DB roles: `rootzone_writer` (insert only), `rootzone_api` (read + edit thresholds only) | A compromised API can't insert fake readings or delete history; a compromised worker can't read or change thresholds. |
| Per-service Docker secrets, non-root, read-only filesystem, `cap_drop: ALL`, images tagged by git SHA | Each container gets only the passwords it uses, and the image that's running can be traced to a commit. |
| Public copy behind a Cloudflare Tunnel, with `READ_ONLY=true` | The server opens no web ports, and visitors can watch the tanks but not change their targets. The API refuses edits itself; hiding the form is only the visible part. |

### Deliberately deferred: actuation

"Automatic watering" eventually means **commands** to devices (run a pump, dose nutrient A), not just readings. FarmBot's broker carries both. rootzone stays **read-only** this week, because commands bring real risks: a command delivered twice doses twice, a lost link needs a safe default, and someone has to decide who's allowed to trigger a dose. That's planned with role-based access control (Week 02) and async jobs with ACK/NACK and a dead-letter queue (Week 06). Long term, this ingest pipeline moves into FirstFrost's worker, so the home garden and the farm become one system.

## Run it

**Needs:** Docker Desktop and Node ≥ 22.18 (only for the secrets script and tests).

```sh
cd week01-farmbot-teardown
npm ci
npm run secrets                  # creates ./secrets (git-ignored), RabbitMQ definitions included
sh scripts/up.sh                 # builds rootzone:<git sha>, starts everything
open http://127.0.0.1:8080
```

If something else already holds port 8080 (on my Windows computer it's Apache from the EDB Postgres installer), pick another host port: `API_PORT=8090 sh scripts/up.sh`, then open `http://127.0.0.1:8090`.

Build step 1 gate, which proves the broker enforces per-device permissions:

```sh
docker compose --profile check run --rm acl-check
# PASS  wrong password is refused
# PASS  tank-a publishes to its own topic
# PASS  tank-a cannot publish as tank-b
# PASS  tank-a cannot subscribe to readings
```

![RabbitMQ users list: admin with the administrator tag, then tank-a, tank-b, tank-c and worker, each with a password](docs/screenshots/rabbitmq-users.png)

*The broker has an admin, one account per tank and one for the worker, each with its own password.*

![tank-a's permissions: configure and read are ^$, write is ^amq\.topic$, and its topic permission on amq.topic allows writing only to rootzone.tank-a.readings](docs/screenshots/tank-a-permissions.png)

*tank-a can't configure or read anything. It can write only to `amq.topic`, and only on its own routing key, `rootzone.tank-a.readings`.*

Optional RabbitMQ UI on `127.0.0.1:15672` (login `admin`, password in `secrets/rmq_admin_password`):

```sh
docker compose -f compose.yaml -f compose.admin.yaml up -d rabbitmq
```

Stop: `docker compose down`. Wipe data: `docker compose down -v`.

### On a public server

[`docs/DEPLOY.md`](docs/DEPLOY.md) puts rootzone on my VPS at rootzone.raemaffei.com: SSH keys only, a firewall that allows only SSH, Docker, and a Cloudflare Tunnel so no web port is open. `compose.prod.yaml` adds the tunnel, publishes no host ports and turns on read-only mode. Locally nothing changes: the threshold editor stays on unless `READ_ONLY=true`.

## Tests

```sh
npm test                         # unit tests (integration tests skip without a database)
sh scripts/test-integration.sh   # all tests against a throwaway Postgres built from db/init
npm run typecheck
```

CI ([`week01-ci.yml`](../.github/workflows/week01-ci.yml)) runs all of these on every pull request that touches this folder, then starts the production stack and checks that it publishes no host ports, refuses threshold edits, passes the broker ACL check and prunes only old readings.

57 tests cover message validation (every malformed case above), threshold rules, the worker against real Postgres (redelivery, spoofing, unknown device, database outage), the API (field errors, CSRF/Origin checks, body limits, no error leakage, SSE and the stream cap) and public read-only mode (edits refused before the body is read, a mistyped setting stops startup).

## QA

Full run sheet: [`docs/QA.md`](docs/QA.md).

My run on my own Windows computer (Git Bash, Docker Desktop), in Chrome and Firefox. Broker ACL check 4/4 PASS; 43/43 tests pass and typecheck is clean under Git Bash.

![Test output: 4 test files and 43 tests passed](docs/screenshots/tests-43-passed.png)

*43/43 tests passing in Git Bash on my computer. The suite has grown to 57 since, and CI runs all of them.*

![RabbitMQ queues: rootzone.readings and rootzone.readings.dlq, both quorum queues, running and empty](docs/screenshots/rabbitmq-queues.png)

*Both queues are quorum queues. Readings dead-letter to `rootzone.readings.dlq`, and both stayed empty while the worker kept up at about 1.4 messages a second.*

![Animation of the rootzone.readings queue: with no consumer, ready messages climb to 140, then the worker starts and the queue drains to zero](docs/screenshots/worker-stopped-and-started.gif)

*I stopped the worker and readings waited in the queue, 140 of them with no consumer. When I started it again it cleared the backlog in seconds, with nothing redelivered or dead-lettered.*

![RabbitMQ overview: 4 connections, 2 queues, 1 consumer, nothing queued, about 1.6 messages a second delivered and acked](docs/screenshots/rabbitmq-overview.png)

*The broker overview during my run: nothing waiting, and every delivery acked.*

| Area | Result |
|---|---|
| Functional (live updates, stale, alerts, rejected log) | **Pass.** Live updates; a stopped `sensor-tank-b` went stale after 30 s and recovered; "Needs attention" alerts; the rejected log caught pH 99, missing EC, temperature as a string, broken JSON and a `tank-z` spoof. |
| Threshold form edge cases | **Pass, with a note.** It refused every invalid input I tried: a name over 60 characters, non-numeric pH, pH above 14, EC max below min, water temperature outside −5 to 50 °C, empty fields. It accepts targets that are possible but unrealistic, like water at 45–50 °C. Recorded; limits unchanged. |
| 1920×1080 / tablet / phone | **Fail.** Reservoirs and the edit form fit at all three; the mapping page's "Component by component" table clipped at all three. Fixed afterwards, not re-run on my computer yet. |
| Chrome **and** Firefox | **Same in both.** |
| Console errors / 404s | **Pass.** None. |
| Accessibility (labels, tab order, focus) | **Pass.** Visible focus, sensible tab order, the form traps and returns focus, labels focus their fields. |
| Other | 1Password showed its fill icon in the Tank name field. Fixed afterwards. Port 8080 was taken by Apache, so I ran it with `API_PORT=8090`. |

## Architectural analysis

[`docs/ANALYSIS.md`](docs/ANALYSIS.md): the FarmBot teardown, with each claim marked verified, corrected or unverified against the source.

## AI disclosure

[`docs/AI-DISCLOSURE.md`](docs/AI-DISCLOSURE.md): the architecture I chose, the tool, how I worked with it, what the AI produced, what its own checks caught, and what I verified, corrected or customized.

## Layout

```
broker/          RabbitMQ config + plugins (users/permissions are generated into secrets/)
db/init/         schema, CHECK limits, seed tanks, per-service roles
scripts/         init-secrets.mjs · up.sh · test-integration.sh · prune.sh
src/shared/      zod schemas + limits used by worker, API and browser; fail-fast config
src/sensor/      one simulated probe per container
src/worker/      broker → Postgres, idempotent, notify on commit
src/api/         Hono: REST + SSE, serves the built dashboard
src/acl-check/   broker permission gate
src/web/         vanilla TS + Vite dashboard, hand-built SVG sparklines, mapping page
test/            vitest unit + integration tests
docs/            analysis, AI disclosure, QA run sheet, deploy guide, screenshots from my run
compose.prod.yaml   public server: Cloudflare Tunnel, no host ports, read-only
```
