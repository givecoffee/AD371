# Week 08 · Telemetry, observability and alerting

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #52 (`feat/51-logs-metrics-alerts`).
Every FirstFrost service now logs one JSON object per line, every API replica exposes Prometheus
metrics on a private port, and three alerts watch what a user would feel: errors, slow answers,
and no API at all. Grafana shows it on one dashboard.

Write-up on the course site: [`site/week08-observability/`](../site/week08-observability/index.html).
Decision record: FirstFrost `docs/adr/0014-logs-metrics-and-alerts.md`. Alert runbook: FirstFrost `docs/runbooks/api-alerts.md`.

## Observability topology

```
                  ┌──────────── app network ────────────┐
browser ──▶ lb ──▶│  api 1 … api 6                      │──▶ stdout: one JSON line per request
  (Caddy, routes  │  :8080 the app   :9464 /metrics     │       └─▶ docker compose logs | jq
   /api/* only)   └──────────────────────┬──────────────┘
                                         │ scrape every 5 s (DNS finds each replica)
                  ┌──── metrics network (internal) ─────┐
                  │  Prometheus ──alerts──▶ Alertmanager │
                  └──────────▲──────────────────────────┘
                             │ PromQL
                  ┌──── ops network ────┐
                  │  Grafana dashboard  │   UIs on 127.0.0.1 only: :3000, :9090, :9093
                  └─────────────────────┘
```

| Piece | Role |
| --- | --- |
| Web app (API replicas) | Writes JSON logs to stdout; serves metrics on port 9464, which the load balancer never routes |
| Metrics exposer | `prom-client` on a second HTTP server inside each replica |
| Log aggregator | Docker's log driver; `docker compose logs api \| jq` filters by any field |
| Prometheus | Scrapes every replica, evaluates the three alert rules every 5 s |
| Alertmanager | Groups alerts, holds back the error and latency alerts while the API is down |
| Grafana | One dashboard, provisioned from files, login required |

## Logs

One line per request, at `error` level for a 5xx:

```json
{"level":"error","time":"2026-12-11T18:20:04.118Z","service":"api","instance":"a1f0c2","requestId":"7d1e…","method":"GET","route":"/api/diag/error","path":"/api/diag/error","status_code":500,"ms":3,"msg":"request"}
```

An unhandled error gets its own line with `err.type`, the message and a stack that points at the TypeScript source. The request id comes from `X-Request-Id` or is new, goes back in the response header, and follows a frost check through the queue into the worker's log. Passwords, cookies and tokens are redacted.

## Metrics

| Metric | Type | Labels |
| --- | --- | --- |
| `http_requests_total` | counter | `method`, `route`, `status_code` |
| `http_request_duration_seconds` | histogram, buckets 5 ms to 10 s with one at 500 ms | `method`, `route`, `status_code` |
| `http_requests_in_flight` | gauge | none |
| `forecast_cache_results_total` | counter | `result` (hit, miss, bypass) |
| Node runtime (`process_*`, `nodejs_*`) | various | none |

`route` is the route template (`/api/gardens/:id`), never the real path, so a new garden never adds a series. No user id, email or path is ever a label.

## Alerts

| Alert | Fires when | For | Why it's not noise |
| --- | --- | --- | --- |
| `ApiHighErrorRate` | Over 5% of requests are 5xx | 1 min | Needs more than 0.2 requests a second; health checks don't count |
| `ApiSlowResponses` | p95 latency over 500 ms | 2 min | Same traffic floor; a percentile, never an average |
| `ApiDown` | No replica answers a scrape | 1 min | While it fires, Alertmanager holds back the other two |

No alert fires on CPU or memory: those are on the dashboard, and the autoscaler acts on CPU. `promtool test rules` checks seven cases in CI, including a short burst, low traffic and failing health checks that must stay quiet.

## Run it

From the FirstFrost repo:

```bash
sh scripts/init-secrets.sh                      # adds the Grafana admin password
export FF_TAG=1.3.0 APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
DIAG_ROUTES=true FORECAST_SOURCE=simulated \
  docker compose -f compose.yaml -f compose.dev.yaml --profile observability up -d --build --wait

# The app: http://localhost:8081   Prometheus: http://localhost:9090/targets and /alerts
# Grafana: http://localhost:3000 (admin, password in secrets/grafana_admin_password)

sh scripts/metrics.sh 1                         # replica 1's /metrics (HELP, TYPE, counters, buckets)
docker compose logs -f api --no-log-prefix | jq -c 'select(.msg == "request")'

# Synthetic incident: keep this running until ApiHighErrorRate goes pending, then firing
while :; do curl -s -o /dev/null localhost:8081/api/diag/fast; curl -s -o /dev/null 'localhost:8081/api/diag/error?rate=0.6'; sleep 0.1; done

sh scripts/obs-qa.sh                            # every check below, against the running stack
```

## QA summary

| Check | Expected | Result |
| --- | --- | --- |
| Log format | JSON with time, level, route, status_code, request id | Pass (15 API tests; `obs-qa.sh` 1a, 1f) |
| Error request | Error level, `err.type` and a stack into the source | Pass (`obs-qa.sh` 1b–1e) |
| `/metrics` | HELP and TYPE lines, counters, histogram buckets | Pass (`obs-qa.sh` 2a) |
| From outside | `/api/metrics` is a 404 | Pass (`obs-qa.sh` 2b) |
| Prometheus targets | One UP target per replica | Pass (`obs-qa.sh` 2c) |
| Error loop | Inactive, then pending, then firing | Pass: pending within 10 s, firing at about 70 s |
| Slow loop | Latency alert fires | Pass: firing at about 130 s |
| Recovery | Both alerts clear on clean traffic | Pass: about 50 s and 110 s |
| API stopped | `ApiDown` fires, the others held back | Pass (`obs-qa.sh` 4a–4c) |
| Grafana | Dashboard provisioned, login required | Pass (`obs-qa.sh` 5a–5d) |
| Reachability | Grafana can't reach the API; Prometheus can't reach Postgres | Pass (`obs-qa.sh` 6a–6c) |
| DevTools and dashboard | 200s and 500s; panels spike without errors | To check on the recorded run |

The walkthrough with commands is FirstFrost [`docs/qa/logs-metrics-and-alerts.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/logs-metrics-and-alerts.md).

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 5 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/logs-metrics-and-alerts.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/logs-metrics-and-alerts.md). To rebuild it, see [Prompt 7](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-7) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-08).
