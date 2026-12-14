# Week 08 · Telemetry, observability and alerting

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #52 (`feat/51-logs-metrics-alerts`), with the fixes from my own run in PR #81.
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

From the FirstFrost repo, on the full container stack (the load balancer answers on port 8081). Run the two `export` lines in every terminal; `DIAG_ROUTES=true` in the shell wins over `DIAG_ROUTES=false` in `.env`:

```bash
sh scripts/init-secrets.sh                                     # adds the Grafana admin password
export GIT_SHA=$(git rev-parse --short HEAD)
export FF_TAG=$GIT_SHA APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true DIAG_ROUTES=true
docker compose build
docker compose --profile observability up -d --wait --wait-timeout 300

# The app: http://127.0.0.1:8081   Prometheus: http://127.0.0.1:9090/targets and /alerts
# Alertmanager: http://127.0.0.1:9093   Grafana: http://127.0.0.1:3000 (admin)
clip < secrets/grafana_admin_password                          # copies the Grafana password without showing it (Git Bash)

# Live request log, one JSON line per request (passing health checks log at debug and stay out)
docker compose logs -f --tail 0 --no-log-prefix api | jq -R -C -c --unbuffered 'fromjson? | select(.msg == "request" or .err)'

sh scripts/metrics.sh 1                                        # replica 1's /metrics; each replica counts only its own requests
sh scripts/metrics.sh 2

# Synthetic incident: about 30% errors; leave it running until ApiHighErrorRate fires, then Ctrl+C
while :; do curl -s -o /dev/null http://127.0.0.1:8081/api/diag/fast; curl -s -o /dev/null 'http://127.0.0.1:8081/api/diag/error?rate=0.6'; sleep 0.1; done
# Recovery: clean traffic until the alert is inactive again
while :; do curl -s -o /dev/null http://127.0.0.1:8081/api/diag/fast; sleep 0.1; done

sh scripts/obs-qa.sh                                           # every check, about 7 minutes; stops the API for 2 of them
```

## QA summary

I ran the checklist on my Windows PC (Git Bash, Docker Desktop) against FirstFrost main with two API replicas behind the load balancer, by hand with curl, `jq`, Prometheus, Alertmanager and Grafana, and with `sh scripts/obs-qa.sh`, which passed every check.

| Check | Expected | Result on my PC |
| --- | --- | --- |
| Log format | JSON with time, level, route, status_code, request id | One JSON line per request: `time` in ISO UTC, `level`, `service`, `requestId`, `instance`, `method`, `route`, `path`, `status_code`, `ms` |
| Error request | Error level, `err.type` and a stack into the source; nothing leaked to the visitor | Request line at `error` with `status_code: 500`; error line `err.type: "InjectedFailure"`, stack at `src/diag/routes.ts:46`; the visitor got `{"error":"Something went wrong."}` |
| Request id | A caller's id is kept and returned | `demo-123` in the response header and on both log lines |
| Slow route | About 800 ms | 0.805 to 0.807 s |
| `/metrics` | HELP and TYPE lines, counters, histogram buckets | HELP and TYPE for the counter, the histogram and the in-flight gauge; counts by method, route template and status (`/api/diag/error` with `500`) |
| From outside | `/api/metrics` is a 404 | 404 |
| Prometheus targets | One UP target per replica | Pass (`obs-qa.sh` 2c) |
| Dashboard | Panels render and chart the incident | Every panel rendered; 2 replicas answering; during the incident 1.4 req/s, 36.75% errors, p95 4.8 ms |
| Error loop | Inactive, then pending, then firing | `ApiHighErrorRate` fired about a minute and a half after the loop started |
| Alertmanager | Receives the alert | `ApiHighErrorRate`, `severity="page"`, on the UI-only receiver |
| Recovery | The alert clears on clean traffic | Inactive within about a minute of the errors stopping |
| Slow loop, API stopped, Grafana, reachability | Latency alert fires; `ApiDown` fires and clears; login required; Grafana can't reach the API, Prometheus can't reach Postgres | Pass (`obs-qa.sh` 3d, 4a to 4c, 5a to 5d, 6a to 6c) |

My run found four things. Each replica's own health check wrote a request line every 15 seconds, so a quiet log was mostly health checks; FirstFrost PR #81 logs a passing health check at debug. The walkthrough's setup was out of date and would have put the app back on the simulated forecast, and it read the latency histogram from one replica, which looked empty when the load balancer sent every slow request to the other; both are fixed in the walkthrough. And three slow requests on an idle app turned the dashboard's p95 tile red at 889.5 ms while `ApiSlowResponses` stayed quiet: the alert's traffic floor working, and worth knowing before reading the dashboard on call. The details are in my findings section of the [AI disclosure](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/logs-metrics-and-alerts.md#flaws-hallucinations-and-fixes-i-found).

The walkthrough with commands is FirstFrost [`docs/qa/logs-metrics-and-alerts.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/logs-metrics-and-alerts.md).

## Screenshots from my run

Logs, from the live request log during the incident. The 500 is logged at `error` with its request id and replica; the clean requests around it are `info`:

![Live JSON request log: a 500 on /api/diag/error at error level, then 200s on /api/diag/fast and /api/diag/error at info level, each with time, service, requestId, instance, method, route, path, status_code and ms](docs/screenshots/live-json-logs.png)

Metrics, read inside replica 1 on the private port, and the same path refused from outside:

![metrics.sh 1 output: HELP and TYPE lines for http_requests_total, http_request_duration_seconds and http_requests_in_flight; counts for /api/healthz 200, /api/diag/fast 200 and /api/diag/error 500; then public /api/metrics 404](docs/screenshots/metrics-and-private-port.png)

The dashboard on an idle app. Three slow requests are nearly all the traffic, so the p95 tile reads 889.5 ms while `ApiSlowResponses` stays quiet below its traffic floor:

![Grafana FirstFrost API dashboard: 0.0 req/s, 0.00% errors, p95 889.500 ms in red, 2 replicas answering](docs/screenshots/grafana-idle.png)

The dashboard during the synthetic incident: 1.4 requests a second, 36.75% errors, p95 4.8 ms, both replicas answering:

![Grafana during the error loop: 1.4 req/s, error ratio 36.75%, p95 4.811 ms, 2 replicas answering, with diag/error and diag/fast climbing and 500s at 0.527 req/s](docs/screenshots/grafana-error-spike.png)

`ApiHighErrorRate` firing in Prometheus, with the rule, its one-minute hold, the traffic floor and the runbook link:

![Prometheus Alerts: firstfrost-api group with ApiHighErrorRate firing, value 0.1755, ApiSlowResponses and ApiDown inactive](docs/screenshots/prometheus-alert-firing.png)

The same alert in Alertmanager, on the UI-only receiver with `severity="page"`:

![Alertmanager: ui-only receiver with one ApiHighErrorRate alert, started 2026-12-14T03:54:15.991Z, severity page](docs/screenshots/alertmanager-alert.png)

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 5 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/logs-metrics-and-alerts.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/logs-metrics-and-alerts.md). To rebuild it, see [Prompt 7](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-7) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-08).

The four shortcuts this week warns about, and what I found:

- **Raw text logs:** every API line is JSON from one logger, and `obs-qa.sh` 1f checks that every line since the start parses. My run's only noise was health checks, now logged at debug.
- **High-cardinality labels:** `route` is the route template and status codes are the only other request labels, so a new garden or user never adds a series. Every series in my run was a template and a status.
- **Averages instead of histograms:** request duration is a histogram with a bucket at 500 ms, and the dashboard's p95 comes from those buckets. That's why three 800 ms requests could push it to 889 ms on an idle app.
- **Noisy alerts:** nothing fires on CPU or memory. Each rule has a `for` window, and the ratio rules need more than 0.2 requests a second, so the red p95 tile on an idle app didn't page anyone.

### Prompts

**Build**

```text
Act as a senior site reliability engineer specializing in observability for containerized web services. FirstFrost is a pnpm monorepo with a Hono API on Node.js, PostgreSQL, MongoDB, RabbitMQ and Valkey, run with Docker Compose behind a Caddy load balancer with two stateless API replicas. Add production-grade logs, metrics and alerts.

Requirements:

Logs:
- Structured JSON from every service through one shared logger: ISO 8601 UTC time, the level as a word, the service name, and redaction of secrets and personal data.
- One line per request with method, route template, status code, duration and a correlation id, accepted from a valid X-Request-Id header or generated, returned in the response and carried on every line for that request.
- 5xx responses at error level, with the error's type and a stack that maps to the source even though the API ships as a minified bundle. Visitors get a generic error body only.
- Routine traffic such as container health checks must not crowd out real requests.

Metrics:
- Prometheus text format on a separate port that the load balancer never exposes.
- RED metrics: a request counter and a latency histogram labelled by method, route template and status code, with fixed buckets around the 500 ms target. Labels stay bounded: no ids, raw paths, user data or arbitrary methods.
- Prometheus discovers replicas through DNS, so replicas added by scaling are scraped automatically.

Alerts:
- Symptom-based rules only: error ratio, p95 latency and no healthy replica. Nothing on CPU or memory.
- Each rule has a for window, ratio rules have a minimum traffic floor, and each carries a severity, a summary and a runbook link. An outage pages once, not three times. Every rule is unit-tested with promtool.
- Alertmanager and a provisioned Grafana dashboard, with every UI on loopback only and Grafana behind a login whose password comes from a Docker secret.

Deliverables: the instrumentation, configuration and dashboard; fault routes for fast, slow and failing requests that are off by default; unit and integration tests; a QA script that proves each alert fires and clears against real traffic; an ADR; a runbook per alert; and steps to run and verify it on Windows with Git Bash and Docker Desktop.
```

**Review**

```text
Act as a senior site reliability engineer reviewing an observability change before release. Against a running stack, verify each item and report it as pass or fail with command output or a screenshot as evidence: every log line is JSON with the agreed fields; a forced 500 logs its type and a source-mapped stack under the caller's request id, while the visitor sees only a generic message; the metrics have HELP and TYPE lines and label routes by template, never by id; the metrics port is unreachable through the load balancer; Prometheus scrapes every replica; a sustained error ratio above the threshold takes its alert from inactive to pending to firing, reaches Alertmanager, and clears once traffic is healthy again; and stopping every replica fires the down alert once. Look for shortcuts that only appear to work: minified names in error types, unbounded label values, averages in place of histograms, alerts with no for window or traffic floor, a dashboard that turns red on a handful of requests, health checks crowding real traffic out of the logs, one replica's metrics taken as the whole service, and configuration that silently overrides the intended setup.
```
