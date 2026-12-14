# Week 06 · Asynchronous processing with a message queue

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #48 (`feat/47-frost-check-queue`), with fixes from my
review in PR #79 (a stale broker users file and the frost panel's polling).
FirstFrost can now check a garden against tonight's forecast low. The API answers `202 Accepted`
straight away, RabbitMQ holds the job, and a separate worker lists the plants at risk.

Write-up on the course site: [`site/week06-async/`](../site/week06-async/index.html).
Decision record: FirstFrost `docs/adr/0012-queued-frost-checks.md`.

## Flow

```
browser ──POST──▶ api ──1. row "queued"──▶ Postgres
                   │ 2. publish (confirmed, persistent)
                   ▼
              frost.jobs ──▶ frost.checks (quorum) ──prefetch 1──▶ worker ──▶ Postgres "completed"
                                  ▲                                  │
                                  │ after 5 s                        ├─ transient error, tries 1–2 ─▶ frost.checks.retry
                                  └──────────────────────────────────┘
                                                                     └─ bad message or 3rd failure ─▶ frost.checks.dead
browser ──GET /api/frost-checks/:id every second──▶ api
```

## API

| Method | Path | Answer |
| --- | --- | --- |
| POST | `/api/gardens/:id/frost-checks` | `202` with `{ id, status: "queued" }` and `Location`; `400` bad low; `404` not your garden; `429` over 20 a minute; `503` with `Retry-After` when the broker refuses |
| GET | `/api/gardens/:id/frost-checks` | The garden's last checks, newest first |
| GET | `/api/frost-checks/:id` | `queued`, `processing`, `completed` with the plants at risk, or `failed` with a code |
| GET | `/api/healthz` | Adds `checks.rabbitmq` |

## Broker set-up (RabbitMQ 4.4)

| Piece | Setting | Why |
| --- | --- | --- |
| `frost.checks` | Quorum queue, durable, max 10,000, refuses new messages when full, dead letters to `frost.dlx` | Survives a broker restart; back-pressure instead of running out of memory |
| Messages | Persistent, `messageId` = job id, `x-request-id` header, versioned body `{ v: 1, jobId }` | Written to disk; traceable to the request's log line |
| Publishing | Confirm channel; the API answers 202 only after the broker confirms | A lost publish becomes a 503, never a silent drop |
| `frost.checks.retry` | Quorum queue, 5 s message TTL, dead letters back to `frost.jobs` | Delayed retries (RabbitMQ 4 doesn't count requeues toward the delivery limit) |
| `frost.checks.dead` | Quorum queue behind `frost.dlx` | Failed messages wait for a person instead of disappearing |
| Users | `ff_api` publish only; `ff_worker` read `frost.checks`, publish retries; `ff_admin` for the UI | Each part has the least access that works |

## Worker

- `prefetch 1` and manual acks: a message is acked only after the result is saved.
- Claims a job only while it is `queued` or `processing`, so a second delivery of a finished job does nothing.
- Transient error: sends a confirmed copy to the retry queue with the attempt number, then acks. Third failure: marks the job failed and rejects the message to the dead-letter queue. Unreadable message: straight to the dead-letter queue.
- Killed mid-job: the broker delivers the unacked message again and the job finishes once.
- Shuts down on `SIGTERM` after the current job; exits on a lost connection so Docker restarts it.

## Run it

From the FirstFrost repo, on the full container stack (the load balancer answers on port 8081):

```bash
sh scripts/init-secrets.sh                                     # adds the RabbitMQ users; rebuilds them if a password changed
export GIT_SHA=$(git rev-parse --short HEAD) && export FF_TAG=$GIT_SHA
export APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose build && docker compose up -d --wait
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait rabbitmq   # management UI on 127.0.0.1:15673
sh scripts/mq-qa.sh                                            # 16 checks; needs curl and jq
docker compose up -d --wait rabbitmq                           # back to the plain broker when done
```

Sign in to the management UI as `ff_admin` with the password in `secrets/`. To submit a check and poll it from the terminal, with a session cookie from `/api/auth/login`:

```bash
curl -si -b cookie.txt -H 'content-type: application/json' -d '{"lowC":-2}' \
  http://localhost:8081/api/gardens/<garden-id>/frost-checks   # 202 Accepted, Location: /api/frost-checks/<job-id>
curl -s -b cookie.txt http://localhost:8081/api/frost-checks/<job-id>   # queued, processing, then completed
```

## QA summary

I ran the checklist on my Windows PC (Git Bash, Docker Desktop) against FirstFrost main, by hand with curl, the RabbitMQ management UI and Chrome DevTools, and with `sh scripts/mq-qa.sh`, which passed every check.

| Check | Expected | Result on my PC |
| --- | --- | --- |
| POST a check | 202 with a job id before the work is done | 202 in 17 ms with `Location` and `X-Request-Id`; 37 ms from the app |
| Job finishes | Plants at risk listed | `completed` on attempt 1, Basil at risk at −2 °C |
| Page stays usable | Polling, no blocking | DevTools: POST 202, then a 200 poll every second (6–8 ms) |
| Burst of 8 | Queue buffers, then drains | Eight 202s in 12–85 ms; the queue peaked at 6 ready, 1 unacked |
| Worker stopped, 2 submitted | Jobs wait in the broker | Ready 2, Consumers 0 |
| Worker restarted | Zero lost | Both completed on attempt 1 |
| Worker killed mid-job | Delivered again, finished once | Completed with attempts 2 |
| Broker restarted with 2 waiting | Messages survive | Still 2 ready; both completed |
| Broker down | Clear error, nothing silent | healthz 200 with `rabbitmq: unavailable`; POST 503 with `Retry-After: 30`; recovered on start |
| Dead-letter queue | Empty on a clean run | Empty (`mq-qa.sh` 4a) |
| Duplicate, failing job, unreadable message | Nothing runs twice; retried then dead-lettered; dead-lettered at once | Pass (worker tests, CI) |
| Whole script | All pass | Every check passed, 1b in 17 ms |

My run found one problem: the management UI refused the admin login until I rebuilt the broker's users file, which points to a users file left from an earlier setup. FirstFrost PR #79 makes `init-secrets.sh` catch and rebuild a file that no longer matches. The details are in my findings section of the [AI disclosure](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/frost-check-queue.md#flaws-hallucinations-and-fixes-i-found).

The walkthrough with commands is FirstFrost [`docs/qa/frost-check-queue.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/frost-check-queue.md).

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 10 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/frost-check-queue.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/frost-check-queue.md). To rebuild it, see [Prompt 5](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-5) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-06).

The three shortcuts this week warns about, and what I found:

- **Auto-ack:** the worker consumes with `noAck: false` and acks only after the result is written. Killing it mid-job proved it: the job came back and finished with attempts 2.
- **In-memory queue:** no job lives in the API process. Jobs survived a worker stop and a broker restart because they sit in durable quorum queues as persistent messages.
- **Synchronous blocking:** the POST waits only for the broker's confirm, so it answers in milliseconds. The one blocking risk I found was on the client: the panel polled every second forever while no worker was running. PR #79 slows it to every 10 seconds after about a minute and a half and tells the person.

### Prompts

**Build**

```text
Act as a senior distributed systems architect specializing in message-driven backends. FirstFrost is a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app, PostgreSQL 18 as the source of truth, and Docker Compose behind a Caddy load balancer with two API replicas. Move the garden frost check out of the request path so the API accepts the work at once and a separate worker does it.

Requirements:

Ingestion (REST):
- POST /api/gardens/:id/frost-checks validates the input, records the job and answers 202 Accepted with a Location header for the job, in well under 100 ms. It never waits for the work itself.
- GET endpoints for one job and for a garden's recent jobs, scoped to the signed-in owner, so the client can poll queued, processing, completed or failed.
- When the broker is unreachable, answer 503 with Retry-After rather than accepting work that cannot be delivered.

Broker (RabbitMQ):
- Durable quorum queues, persistent messages and publisher confirms, so a job the API accepted survives a broker or worker restart.
- A delayed retry path with a bounded number of attempts, then a dead-letter queue; a malformed message goes straight to the dead-letter queue.
- Separate least-privilege broker users for the API, the worker and an administrator, created from secret files, with no default guest account.

Worker:
- Manual acknowledgement only after the result is written, prefetch 1, an idempotent claim so a redelivered message never runs twice, and crash-only shutdown.
- Structured logs for publish, consume and acknowledge, with the job id and request id, and no personal data.

Client:
- A frost check panel that submits, shows the job as queued, then polls until it finishes, keeps the page usable, and tells the person plainly when a check is taking longer than usual.

Deliverables: the migration for the job table, the publisher, the routes and the worker with tests against a real broker, the Compose services with health checks, an ADR comparing the queue with synchronous processing, a QA script that proves 202 timing, buffering under a burst, zero loss across a worker crash and a broker restart, and the 503 path, and steps to run and verify it on Windows with Git Bash and Docker Desktop.
```

**Review**

```text
Act as a senior reliability engineer reviewing an asynchronous job pipeline before release. Against a running stack, verify each item and report it as pass or fail with command output or a screenshot as evidence: the POST answers 202 without waiting for the worker; acknowledgement is manual and happens after the database write; queues are durable and messages persistent across a worker stop, a worker killed mid-job and a broker restart; a duplicate message does not run the job twice; a poison message reaches the dead-letter queue; and the API degrades to 503 with Retry-After while the broker is down and recovers on its own. Look for shortcuts that only appear to work: jobs held in memory in the API, auto-acknowledge, a request that blocks until the job is done, credentials that drift from what the broker loaded, and client polling that never stops.
```
