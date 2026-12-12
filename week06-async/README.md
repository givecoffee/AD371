# Week 06 · Asynchronous processing with a message queue

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #48 (`feat/47-frost-check-queue`).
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

From the FirstFrost repo:

```bash
sh scripts/init-secrets.sh                                                          # adds the RabbitMQ users
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres mongo rabbitmq
pnpm migrate
pnpm dev                                                                            # api, worker and web
pnpm test                                                                           # core 19, API 74, worker 13
# Full stack, then the Week 06 checks
export FF_TAG=1.1.0 APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose -f compose.yaml -f compose.dev.yaml up -d --build --wait
sh scripts/mq-qa.sh
```

RabbitMQ's management UI is at `http://127.0.0.1:15673` (sign in as `ff_admin`; the password is in `secrets/`).

## QA summary

| Check | Expected | Result (automated run) |
| --- | --- | --- |
| POST a check | 202 with a job id before the work is done | 202 in 68 ms against the dev stack |
| Job finishes | Plants at risk listed | Basil at risk at −1 °C; indoor gardens sheltered |
| Burst of 5 | Queue depth rises, then drains in order | Pass (worker test; `mq-qa.sh` 2a–2b) |
| Worker stopped | Jobs wait in the queue | Pass (`mq-qa.sh` 3a–3c) |
| Worker restarted | Waiting jobs finish | Pass (`mq-qa.sh` 3d) |
| Worker killed mid-job | Delivered again, finished once | Pass (worker test, attempts 2) |
| Duplicate delivery | Nothing runs twice | Pass |
| Failing job | Two retries, then failed and dead-lettered | Pass |
| Unreadable message | Dead-lettered at once | Pass |
| Broker down | 503 with `Retry-After`; healthz shows it | Pass |
| Other accounts, rate limit | 404; 429 after 20 a minute | Pass |
| Management UI and DevTools | Depth, consumers, 202 then polling, clean console | To check on the recorded run |

The walkthrough with commands is FirstFrost [`docs/qa/frost-check-queue.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/frost-check-queue.md).

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 6 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/frost-check-queue.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/frost-check-queue.md). To rebuild it, see [Prompt 5](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-5) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-06).
