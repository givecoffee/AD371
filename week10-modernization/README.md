# Week 10 · Strangler Fig modernization

A working Strangler Fig migration for a small farm stand's monolith. One gateway sits in front of the old app; the inventory domain is extracted into its own service with its own database, kept in step by change data capture, and cut over with a config reload while traffic keeps flowing. Stop the monolith and inventory keeps answering.

- **Write-up:** [`site/week10-modernization/`](../site/week10-modernization/index.html)
- **Code:** this folder. Node 26 and TypeScript, Hono, PostgreSQL 18, Caddy 2.10, Docker Compose.
- **Live demo:** none. This is a local Docker Compose topology; the QA script below runs the same checks in CI on every pull request.

## The application

The farm stand sells pepper seedlings, sauces, flakes and soil. Its original app is one Node process with one database: users, orders and inventory share tables, and a fix to stock counts ships with checkout. Its API answers in an upper-case envelope (`STATUS`, `RESULT`, prices as strings, US-style timestamps) that old clients depend on, and its checkout never checked stock, so counts can go negative.

The first domain to leave is **inventory**: it changes most often, it has the clearest boundary (a SKU and a count), and checkout only needs it through one operation.

## Architecture

```mermaid
flowchart LR
  client["Browser or curl<br/>one origin, :8080"] --> gw["Caddy gateway<br/>routes by path"]
  gw -- "/api/users, /api/orders" --> legacy["Legacy monolith<br/>node:http"]
  gw -- "/api/inventory (after cutover)" --> inv["Inventory service<br/>Hono + zod"]
  gw -- "/" --> dash["Dashboard<br/>static files"]
  legacy --> ldb[("farmstand DB<br/>+ outbox table")]
  inv --> idb[("inventory DB")]
  ldb -. "outbox events" .-> sync["Sync worker"] -. "idempotent apply" .-> idb
```

| Piece             | What it does                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway           | The only published port, bound to `127.0.0.1:8080`. Routes by path, adds a request id, sets a strict content policy, and turns a dead upstream into a fast JSON 502. |
| Legacy monolith   | The old app, unchanged in behaviour. Every write to stock also writes an event to an outbox table in the same transaction.                                           |
| Inventory service | The extracted domain. Own database, validated input, real status codes, `problem+json` errors, never negative stock.                                                 |
| Sync worker       | Backfills the new database from a consistent snapshot, then applies outbox events once each. The only thing that reads the legacy database besides the monolith.     |
| Dashboard         | Sends requests through the gateway and shows which service answered each one, from the `X-Served-By` header.                                                         |

Networks are split so each service reaches only what it needs: the databases sit on internal networks with no route out, the sync worker is the one service on both data networks, and only the gateway is published. Every app container runs read-only, as a non-root user, with all capabilities dropped. Each service logs in with its own least-privilege database role; the sync worker's legacy role can read three tables and set one column.

## Migration roadmap

| Phase                       | What happens                                                                                                                                                                                                       | Done when                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| 1. Assessment               | Map the monolith's domains, their tables and who calls what. Pick the first slice by change rate and boundary clarity. Record the legacy API contract so it can be kept.                                           | Inventory chosen; its reads, writes and callers are listed.                                |
| 2. Strangler proxy          | Put the gateway in front of everything, routing every path to the monolith. Clients move to the gateway's address once, and never again.                                                                           | All traffic flows through the gateway with no change in behaviour.                         |
| 3. Component extraction     | Build the inventory service and its database. Add the outbox to the monolith's stock writes, backfill, and run the sync worker so the new database tracks the old one. Compare counts until they match every time. | The parity check passes and the new service has been read-tested in the background.        |
| 4. Cutover                  | Route `/api/inventory` to the new service with a graceful reload. Keep the old route one command away.                                                                                                             | No failed requests during the switch; the dashboard shows inventory served by the new one. |
| Next: retire the old tables | Change checkout to reserve stock through the inventory API, stop writing the monolith's inventory table, then drop it.                                                                                             | Nothing reads or writes legacy inventory.                                                  |

**Rollback has a limit, and it's stated here on purpose.** Until the new service takes writes, rolling back is just `sh scripts/cutover.sh legacy`. After cutover, adjustments made through the new API don't flow back to the monolith, so a rollback would show older counts. In production that means either a reverse sync for the cutover window or a short write freeze before rolling back. The next phase removes the problem by making the inventory service the only writer.

## Keeping the data in step

The monolith and the new service each own a database; they never share tables.

1. **Transactional outbox.** When the monolith places an order or adjusts stock, it writes an `order.placed` or `inventory.adjusted` event to its `outbox` table in the same transaction. A change can't be saved without its event, or the event without the change.
2. **Backfill from a consistent snapshot.** On first start the worker reads products, stock and the highest outbox id in one repeatable-read transaction, copies the items, and stores that id as the high-water mark. Events at or below it are already in the snapshot.
3. **Apply once.** For each later event the worker records its id in `applied_event` and applies the change in the same transaction, so a retry or a second worker changes nothing. Outbox rows are claimed with `FOR UPDATE SKIP LOCKED` and marked published only after the apply commits.
4. **Backorders.** The old checkout let stock go negative; the new service can't. A sale past zero is counted in `oversold`, and a restock fills those backorders before it adds to `on_hand`, so `on_hand − oversold` always equals the monolith's number. The QA script checks exactly that.

The polling reader is the simplest version of this. In production, Debezium's Postgres connector reads the same outbox from the write-ahead log with no polling, and its outbox event router does the routing.

## Tools evaluated

| Tool                                 | What it's actually for                                                                                                                         | Where it fits here                                                                                                                                              |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS Database Migration Service (DMS) | Moving data between databases, as a full load plus ongoing change capture, including across engines. It moves rows, not business logic.        | The managed version of the backfill and sync, if both databases ran on AWS. It wouldn't apply the backorder rule; that stays in code.                           |
| Debezium                             | Log-based change data capture: streams row changes from the database's log to Kafka or another sink, with an outbox event router.              | The production replacement for the polling sync worker. Needs Kafka or Debezium Server, which is more to run than this prototype warrants.                      |
| AWS Application Migration Service    | Block-level replication of whole servers to EC2: a rehost, or lift and shift. It doesn't look inside the app and can't split out a domain.     | Moving the monolith's VM to the cloud as-is before Phase 2, if it started on premises. Not a tool for extraction.                                               |
| Azure Migrate                        | Discovery and assessment: finds servers, databases and web apps, maps their dependencies and sizes targets, then hands off to migration tools. | Phase 1 on Azure: the dependency map shows which components talk to the inventory tables.                                                                       |
| Docker and Compose                   | Packaging each service with its runtime, and describing a multi-container topology for development and CI.                                     | Used. One image runs all three Node services; Compose wires the networks, secrets and health checks. Production would run the same images on ECS or Kubernetes. |
| Caddy, as the gateway                | A reverse proxy with graceful config reloads and simple path routing. Alternatives: NGINX, Envoy, Kong, or a cloud API gateway.                | Used. Reload is the cutover mechanism, and it's the same edge proxy the FirstFrost app runs behind.                                                             |
| Flyway or Liquibase                  | Versioned schema migrations, run in order and recorded.                                                                                        | The next step once each service owns a schema that changes; this prototype only creates schemas once at first start.                                            |

## Run it locally

Needs Docker with Compose v2. Everything binds to `127.0.0.1` only.

```sh
cd week10-modernization
sh scripts/init-secrets.sh             # random passwords for each database role, kept out of git
docker compose up -d --build --wait    # gateway, monolith, inventory service, sync worker, two databases
```

Open http://127.0.0.1:8080 for the dashboard. If port 8080 is already taken, run `export GATEWAY_PORT=8095 GATEWAY=http://127.0.0.1:8095` first and use that address; the scripts read `GATEWAY`.

**Try the routing**

```sh
curl -si http://127.0.0.1:8080/api/users     | grep -i x-served-by   # legacy-monolith
curl -si http://127.0.0.1:8080/api/inventory | grep -i x-served-by   # legacy-monolith, before cutover
sh scripts/cutover.sh modern                                          # graceful reload, no dropped requests
curl -si http://127.0.0.1:8080/api/inventory | grep -i x-served-by   # modern-inventory
sh scripts/cutover.sh status
```

**Place a legacy order and watch the new service follow**

```sh
curl -s -X POST http://127.0.0.1:8080/api/orders -H 'Content-Type: application/json' \
  -d '{"user_id":1,"lines":[{"sku":"SEED-HAB-4","qty":2}]}'
curl -s http://127.0.0.1:8080/api/inventory/SEED-HAB-4               # onHand dropped by 2
```

**Fault isolation**

```sh
docker compose stop legacy          # or: docker stop strangler-legacy-1
curl -si http://127.0.0.1:8080/api/inventory | head -1   # 200, still served
curl -si http://127.0.0.1:8080/api/users                 # 502 in a few ms, problem+json body
docker compose start legacy
```

**Everything at once**

```sh
sh scripts/strangler-qa.sh          # 21 checks; exits 1 on any failure
pnpm install && pnpm test           # unit tests for both services and the sync rules
docker compose down -v              # stop and delete the databases
```

The cutover is a file in `gateway/routes.d/`, which lives outside the containers. `docker compose down -v` resets the databases but not the route, so run `sh scripts/cutover.sh legacy` to start over from the monolith. The QA script does this first.

## API

| Path                                   | Before cutover | After cutover | Notes                                                                                                |
| -------------------------------------- | -------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /api/users`, `/api/users/:id`     | monolith       | monolith      | Legacy envelope.                                                                                     |
| `GET /api/orders`, `/api/orders/:id`   | monolith       | monolith      | Legacy envelope.                                                                                     |
| `POST /api/orders`                     | monolith       | monolith      | `{ user_id, lines: [{ sku, qty }] }`. Writes an outbox event.                                        |
| `GET /api/inventory`                   | monolith       | new service   | The new service answers `{ items: [...] }` with cents and plain field names.                         |
| `GET /api/inventory/:sku`              | 404            | new service   | New endpoint.                                                                                        |
| `POST /api/inventory/:sku/adjustments` | 404            | new service   | `{ delta, reason }`. 400 names each bad field, 409 when stock would go below zero, 415 for non-JSON. |
| `POST /api/inventory/:sku/adjust`      | monolith       | 404           | The old endpoint, retired at cutover.                                                                |

The inventory payload changes shape at cutover. That's a deliberate contract change for inventory clients, made at the same moment the route moves; the gateway keeps the address the same.

## QA summary

Run against the full stack with `scripts/strangler-qa.sh`, locally and in CI, plus screenshots of the dashboard at both sizes.

| Check                                                | Expected                                                  | Result                                                                                                                                                                    |
| ---------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transparent routing, legacy paths                    | `/api/users`, `/api/orders` → 200 from the monolith       | Pass. `X-Served-By: legacy-monolith`, `X-Upstream: legacy:3000`                                                                                                           |
| Transparent routing, migrated path                   | `/api/inventory` → 200 from the new service after cutover | Pass. `X-Served-By: modern-inventory`                                                                                                                                     |
| Backfill parity                                      | Every SKU nets to the same stock in both databases        | Pass, including a backordered SKU that was later restocked                                                                                                                |
| Sync                                                 | A legacy order lowers the new service's stock             | Pass, within a second                                                                                                                                                     |
| Zero-downtime cutover                                | No failed requests while the route moves                  | Pass. 0 failures in 200 requests sent during the reload                                                                                                                   |
| Fault isolation                                      | Stop the monolith: inventory stays 200                    | Pass                                                                                                                                                                      |
| Graceful failure                                     | Legacy paths return a clean 502, not a hang               | Pass. `application/problem+json` in about 3 ms                                                                                                                            |
| Validation                                           | Bad input refused with the right status                   | Pass. 400, 409 and 415                                                                                                                                                    |
| Rollback                                             | `cutover.sh legacy` sends inventory back                  | Pass                                                                                                                                                                      |
| Dashboard, 1920 × 1080 and 390 × 844, light and dark | Renders cleanly; legacy and modern clearly marked         | Pass. No sideways scroll; log rows become cards on a phone. Colour, shape and a text label each mark the service                                                          |
| One origin, no CORS                                  | Every request to the gateway's own host and port          | Pass. The page's content policy allows connections to its own origin only                                                                                                 |
| Console                                              | No unhandled JavaScript errors                            | Pass. No errors or warnings in normal running. With the monolith stopped, Chrome logs each 502 as a failed resource; the page handles it and counts it as a gateway error |

25 unit tests cover the monolith's handler, the inventory API and the sync rules. CI runs them with the format and type checks, then builds the images and runs the QA script against the real stack.

## AI disclosure

### How it was built

The design source for the stack and security is my FirstFrost documents: ADR-007 (Node 26 and TypeScript, Hono, PostgreSQL 18, Caddy, Docker Compose) and the hardening layers in my FirstFrost decision log (internal data networks, only the gateway published, non-root read-only containers with all capabilities dropped, a least-privilege database role for each service). The course requirement this week met was a strangler fig migration of a monolith. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/88-strangler-fig-prototype`, ran the stack and the checks in its workspace, and opened the pull request. I review what it produces.

Claude proposed these and I reviewed and kept them: the farm-stand shop as the monolith and inventory as the first domain to move, the transactional outbox, polling the outbox instead of Kafka, counting backorders, Caddy's graceful reload as the cutover, one image for the three Node services, and the rest of the [Decision log](#decision-log) below. The farm-stand domain departs from my decision log, which planned to use my earlier FirstFrost prototypes as the legacy system. To rebuild this migration from my documents and these choices, see my [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-10). My own review is below.

### What the AI got right, and what I had to correct

I audited the plan and the running prototype on my own PC (Windows, Git Bash, Docker Desktop) against the brief's Modernization and Migration Audit Checklist. The AI got all four points right in the merged version:

- **Big-bang rewrite:** none. The roadmap moves one domain at a time and the monolith keeps serving users and orders throughout. The cutover is a gateway reload, and `sh scripts/cutover.sh legacy` rolls it back.
- **Unified ingress:** `compose.yaml` publishes one port, the gateway's, and the dashboard's only `fetch` call takes a relative path, so the client never learns a service's own address.
- **Data decoupling:** the two databases share no tables. The legacy database holds `app_user`, `product`, `inventory`, `orders`, `order_line` and `outbox`; the inventory database holds `item`, `adjustment`, `applied_event` and `sync_state`. Changes cross only through the outbox and the sync worker, and the rollback limit after cutover is stated in the roadmap.
- **Tool viability:** I compared the AWS Application Migration Service and AWS DMS rows with AWS's own documentation. Application Migration Service is described as a rehost that can't split out a domain, and DMS as moving data, not business logic, which matches what AWS says.

What I had to correct was in the build, not the strategy: Claude's mistakes in the next table were each caught by a failing check or the type check and fixed before the merge, and the console claim was corrected in PR #99.

### Prompts

**Build**

```text
Act as a senior cloud architect and application modernization specialist. Modernize a legacy farm-stand monolith (users, orders and inventory in one Node.js process with one PostgreSQL database) using the Strangler Fig pattern, as a working prototype on Docker Compose.

Requirements:
- An incremental, phased roadmap: assessment, strangler proxy, component extraction, cutover, then retiring the legacy tables. No big-bang rewrite: the monolith keeps serving its routes for the whole migration, and every step can be rolled back.
- One API gateway (Caddy) as the only published port, on loopback. It routes /api/users and /api/orders to the monolith and /api/inventory to the new service after cutover, and returns a fast JSON 502 when an upstream is down. Clients never change their base URL.
- The monolith keeps its legacy response format. The extracted inventory service (Hono with input validation) owns its own database and returns a modern payload and real status codes.
- No shared tables and no dual writes from application code. Keep the two databases in step with a transactional outbox, a backfill from a consistent snapshot, and an idempotent sync worker. Handle the legacy app's negative stock without breaking parity, and state the rollback limit after cutover honestly.
- The cutover is a graceful gateway reload with zero failed requests under load, and rollback is one command.
- Least privilege throughout: a database role per service, internal networks for data, and non-root, read-only containers with all capabilities dropped.
- A dashboard on the gateway's own origin that shows which service answered each request, with its latency, and works on desktop and phone.
- Evaluate real migration tools (AWS DMS, Debezium, AWS Application Migration Service, Azure Migrate, Docker, Flyway or Liquibase) by what each is actually designed to do.

Deliverables: the Compose topology, gateway configuration, source for both services and the sync worker, unit tests, a QA script that proves routing, parity, sync, zero-downtime cutover, fault isolation and rollback, a CI job that runs it against the full stack, and setup steps that work on Windows with Git Bash and Docker Desktop.
```

**Review**

```text
Act as a principal engineer reviewing a Strangler Fig migration before cutover. Against the running stack, verify each item and report pass or fail with evidence: every client request goes through the single gateway origin with no CORS; legacy paths are served by the monolith and the migrated path by the new service, proven by response headers; the two services share no tables, and a legacy write reaches the new database through the outbox exactly once; the cutover under load drops no requests and rolls back with one command; with the monolith stopped, the new service still answers 200 and legacy paths fail fast with a clean 502 instead of hanging; and the browser console shows no unhandled errors. Check the plan for big-bang assumptions, shared-database shortcuts, dual writes, hidden coupling through the gateway, an unstated rollback limit, and migration tools credited with capabilities their own documentation doesn't claim.
```

### Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review above.

| #   | What Claude got wrong                                                                                                                                                                                                                                   | How it was caught                                                                                                                                   | Fix                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Bug.** The first sync rule clamped stock at zero and only ever added to `oversold`. After a backorder and a restock the two systems disagreed: the monolith went 15 → −5 → 3, while the new service would have shown 8 on hand with 5 still oversold. | A failing check while building. To see it: the "fills backorders before adding to on hand" test, or the parity check in `strangler-qa.sh`.          | Stock is two non-negative numbers whose difference is the legacy count; a restock fills backorders first. Shipped in [PR #98](https://github.com/givecoffee/AD371/pull/98). |
| 2   | **Bug.** `InsufficientStock` used a TypeScript constructor parameter property. Node runs these files by stripping types, and that syntax has no JavaScript equivalent, so the service would have failed at start.                                       | The type check: `pnpm typecheck` with `erasableSyntaxOnly` rejects it.                                                                              | A plain field assigned in the constructor. Shipped in [PR #98](https://github.com/givecoffee/AD371/pull/98).                                                                |
| 3   | **Bug.** The cutover lives in a file on the host, so tearing the stack down and up again came back already cut over. A request to the old `/adjust` path then got the new service's 404.                                                                | A failing check while building. To see it: `sh scripts/cutover.sh modern`, then `docker compose down -v` and `up`; `cutover.sh status` says modern. | The QA script resets the route first, and "Run it locally" says how to start over. Shipped in [PR #98](https://github.com/givecoffee/AD371/pull/98).                        |
| 4   | **Wrong claim.** The QA table said the console showed no errors or warnings. With the monolith stopped, Chrome logs each 502 as a failed resource; the page handles it, but the claim wasn't true for that step.                                        | Chrome's console during the fault-isolation step, after the merge.                                                                                  | The console row now says no unhandled JavaScript errors, and that Chrome logs the 502s during fault isolation. [PR #99](https://github.com/givecoffee/AD371/pull/99)        |

## Decision log

| Decision                                             | Why                                                                                                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inventory as the first domain                        | It changes most, has the clearest boundary, and checkout only needs one operation from it.                                                                               |
| Caddy as the gateway, cutover by graceful reload     | A reload finishes in-flight requests on the old route, so the switch drops nothing; it's one command each way. It's also the edge proxy the FirstFrost app already uses. |
| A transactional outbox, not dual writes from the app | Two writes to two databases can half-fail. One local transaction can't, and the outbox is what Debezium would read in production.                                        |
| Polling the outbox, not Kafka                        | The same guarantees for a prototype, with nothing extra to run. The worker is written so a log-based reader could replace it.                                            |
| Backorders counted, not allowed                      | The new service refuses negative stock, but it can't refuse a sale the monolith already made; counting it keeps the totals honest and gives someone a list to follow up. |
| Separate database roles per service                  | A compromised service can't read or change another's data, and the sync worker's legacy access is read-only except for one column.                                       |
| Node 26 running TypeScript directly                  | No build step between the source and the container; strict type checking still runs in CI.                                                                               |
| One image for all three Node services                | Smaller to build and scan; each container picks its entry point.                                                                                                         |
| The monolith keeps its old response format           | Existing clients depend on it. Only inventory clients see a new shape, at the moment of cutover.                                                                         |
| Artificial delay in the monolith                     | 150 to 250 ms makes the difference between the two services visible on the dashboard. It's set by environment variables and can be turned off.                           |
