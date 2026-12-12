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

Open http://127.0.0.1:8080 for the dashboard.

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

<!--
Write this section yourself, from your own audit, with only what you actually found and checked.

Use the brief's Modernization & Migration Audit Checklist:
- Big-bang hallucination: does any part of the plan or code assume the monolith is switched
  off and rewritten at once? Check the roadmap, the cutover script and the rollback note.
- Unified ingress: does any client call a service's own port? Check compose.yaml (only the
  gateway is published) and the dashboard's fetch calls (same origin only).
- Dual-write and data decoupling: do the two services ever share tables? How does a legacy
  order reach the inventory database, and what happens when the legacy count goes negative?
  Is the rollback limit after cutover stated honestly?
- Tool viability: is each tool in "Tools evaluated" described the way its own docs describe
  it? In particular, does anything claim a server migrator (AWS Application Migration
  Service) can extract business logic?

For each finding: what the AI produced, why it's a problem, what you changed (link the commit).
If something was right, say what you checked and how.
-->

No problems from runs on my own hardware are on record for this week. Claude's audit against this checklist is in the next section, kept apart from my own findings until I confirm them.

### Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and docs; Claude's workspace couldn't run Docker, so none of it was run against the stack. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Big-bang:** the roadmap moves one domain at a time and keeps the monolith running; the cutover is a gateway reload, and rolling back is one command.
- **Unified ingress:** only the gateway publishes a port, on 127.0.0.1, and the dashboard calls same-origin `/api/...` paths only.
- **Dual-write and data decoupling:** the two services have separate databases on separate networks, and only the sync worker joins both. A legacy order reaches inventory through the outbox and the sync, and a negative legacy count becomes a backorder. The rollback limit after cutover is stated in the roadmap.
- **Tool viability:** each row in "Tools evaluated" matches what the tool's own documentation says it does, and Application Migration Service is described as a rehost that can't split out a domain.
- No problem found.

### Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit above.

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
