# Week 07 · Caching and dynamic autoscaling

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #50 (`feat/49-forecast-cache-autoscale`).
A garden with a location now shows seven nights of forecast lows. Forecasts are cached in Valkey,
which every API replica shares, and an autoscaler adds and removes API replicas with the load.

Write-up on the course site: [`site/week07-caching/`](../site/week07-caching/index.html).
Decision record: FirstFrost `docs/adr/0013-forecast-cache-and-autoscaling.md`.

## Architecture and cache flow

```
                                   ┌──────────── API replicas (0.5 CPU reserved each) ───────────┐
browser ──▶ lb (Caddy, finds  ──▶  │  api 1   api 2   api 3–6 (added under load)                  │
            replicas every 2 s)    └──────┬───────────────────────────────┬──────────────────────┘
                                          │ 1. GET forecast:v1:lat:lon    │ 2. miss: fetch
                                          ▼                               ▼
                                 Valkey (shared cache)          egress proxy (one host) ──▶ Open-Meteo
                                          ▲                               │
                                          └──── 3. SET … EX 900–990 ◀─────┘

pnpm autoscale (on the host): docker stats ──▶ HPA formula ──▶ docker compose up --scale api=N
```

- **Hit**: the answer comes from Valkey with `X-Cache: HIT`.
- **Miss**: the API asks the source, stores the answer for 15 minutes plus up to 10% jitter, and answers with `X-Cache: MISS`.
- **Valkey down**: the API answers straight from the source with `X-Cache: BYPASS` and stores nothing.

## API

| Method | Path | Answer |
| --- | --- | --- |
| GET | `/api/gardens/:id/forecast` | `{ forecast, cache }` with `X-Cache` and `Server-Timing`; `409` if the garden has no location; `503` if the source is down; `404` not your garden |
| POST, PATCH | `/api/gardens`, `/api/gardens/:id` | Take an optional `location: { lat, lon }`, rounded to 0.1°; `null` clears it |
| GET | `/api/healthz` | Adds `checks.valkey` (reported, but doesn't take a replica out of rotation) |

## Cache set-up (Valkey 9.2)

| Piece | Setting | Why |
| --- | --- | --- |
| Pattern | Cache-aside: get, on a miss fetch and `SET … EX` | The cache only ever holds what was asked for |
| Key | `forecast:v1:{lat}:{lon}`, location rounded to 0.1° | Neighbours share an entry; no address in the cache; `v1` lets the shape change |
| TTL | 900 s plus up to 10% jitter | Fresh enough for a frost warning; keys don't all expire at once |
| Memory | `maxmemory 64mb`, `allkeys-lru`, no persistence | Everything can be fetched again, so a restart costs a few misses |
| Users | `ff_app` can get and set `forecast:*` only; `ff_admin` for the CLI; the default user is off | A bug in the API can't wipe or reconfigure the cache |
| Client | No offline queue, 150 ms timeout, reconnects by itself | When Valkey is down, requests don't pile up waiting for it |
| Single flight | One source call per key per replica at a time | Ten requests for a cold key make one call |

## Autoscaling set-up

| Setting | Value | Why |
| --- | --- | --- |
| Resource request | `reservations: cpus '0.5'` (equal to the limit) on `api` | What utilization is measured against, like a pod's CPU request |
| Formula | `desired = ceil(current × average utilization / target)` | The Kubernetes HPA's |
| Target | 50% CPU | The brief's target |
| Replicas | 2 to 6 | The brief's range |
| Tolerance | 10% | Small wobbles do nothing |
| Scale-up | At once, at most ×2 per step | Fast but not runaway |
| Scale-down | After a 60 s stabilization window | Stops flapping |
| Ready replicas only | Starting replicas are left out of the average | A replica with no fair reading yet doesn't skew it |

The autoscaler runs on the host as `pnpm autoscale`. Running it in a container would mean mounting the Docker socket, which is root on the host.

## Run it

From the FirstFrost repo, on the full container stack (the load balancer answers on port 8081). Run the two `export` lines in every terminal, because the autoscaler adds replicas from its own:

```bash
sh scripts/init-secrets.sh                                     # adds the Valkey users and passwords
grep '^FORECAST_SOURCE' .env                                   # open-meteo; simulated is the offline 500 ms source
export GIT_SHA=$(git rev-parse --short HEAD) && export FF_TAG=$GIT_SHA
export APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose build && docker compose up -d --wait --wait-timeout 180

pnpm autoscale                                                 # terminal 1: watch and scale
sh scripts/spike.sh                                            # terminal 2: k6 spike, 40 users for 60 s
docker compose ps api                                          # replica count

# Inspect the cache
docker compose exec valkey sh -c 'REDISCLI_AUTH="$(cat /run/secrets/valkey_admin_password)" valkey-cli --user ff_admin --no-auth-warning'
#   SCAN 0 MATCH forecast:* COUNT 100
#   TTL forecast:v1:45.5:-122.7

sh scripts/cache-qa.sh                                         # cache checks
sh scripts/scale-qa.sh                                         # spike, scale out, window, scale in (stop pnpm autoscale first)
```

## QA summary

I ran the checklist on my Windows PC (Git Bash, Docker Desktop) against FirstFrost main with the real Open-Meteo source, by hand with curl, the Valkey CLI, the autoscaler and Chrome DevTools, and with `sh scripts/cache-qa.sh` and `sh scripts/scale-qa.sh`, which passed every check.

| Check | Expected | Result on my PC |
| --- | --- | --- |
| Real source | Forecast from Open-Meteo through the egress proxy | Card footer "Open-Meteo for 45.5, -122.7"; proxy logged `TCP_TUNNEL/200 CONNECT api.open-meteo.com:443` |
| First request | `X-Cache: MISS`, from the source | 163 ms, 151 ms of it Open-Meteo |
| Next requests | `X-Cache: HIT`, under 20 ms | 7.5, 8.5 and 9.1 ms; one at 57 ms with a 0.4 ms Valkey read (Docker Desktop networking) |
| Valkey CLI | Key for the rounded cell, TTL falling from 900–990 | One key, `forecast:v1:45.5:-122.7`; TTL 692 four minutes after it was cached (started near 942) |
| Same cell, another garden | Shares the entry | Pass (`cache-qa.sh` 2d) |
| Cache user | `NOPERM` for `FLUSHALL` | `NOPERM User ff_app has no permissions to run the 'flushall' command` |
| Baseline | 2 replicas | 2 |
| k6 spike | Scales out; no failed requests | 103% of the reservation, then `scale-up 4` (needed 5, capped at ×2) and `scale-up 6`; all 6 ready in 25 s |
| After the spike | Held through the window, then back to 2 | Held 6 for the 60 s window, then 6 to 3 to 2 |
| Errors | No API errors, cache outages or connection-limit errors | 0 in the API log for the whole run |
| Valkey stopped | `BYPASS`, page still works; recovers | `BYPASS` in 169 ms; healthz `valkey: unavailable`, the rest ok; then `MISS`, `HIT` |
| DevTools | 200s with `X-Cache` | Every forecast request 200 |
| Scripts | All pass | `cache-qa.sh` all pass; `scale-qa.sh` all pass: first scale-up at 90%, peak 6, 0 non-200 answers, back to 2 in one step 15 s after k6 finished |

My run found five things. The app was quietly on the simulated source because `.env.example` set it and Compose reads `.env`; FirstFrost PR #80 makes Open-Meteo the default. The proxy writes its line only when the tunnel closes, scale-down can come in stages, and `scale-qa.sh` looked stuck for three minutes; the walkthrough and the script now say so. Idle replicas show short CPU spikes from the image's own health check, which can hold an extra replica for one more window; that one isn't fixed yet. The details are in my findings section of the [AI disclosure](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/forecast-cache-and-autoscaling.md#flaws-hallucinations-and-fixes-i-found).

Before my run, CI's first spike passed k6's 1% threshold and still had 688 failed requests. They were real: six API replicas each opened up to 10 database connections, and the role allowed 20, so Postgres refused the rest. Each replica now holds at most 4, the role allows 60 (enough for a rolling update at the maximum), and the spike check fails on any error.

The walkthrough with commands is FirstFrost [`docs/qa/forecast-cache-and-autoscaling.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/forecast-cache-and-autoscaling.md).

## AI use

The architecture is mine, from my FirstFrost design documents and my [prototype](https://github.com/givecoffee/ff-prototype), which first used Open-Meteo as the weather source. Claude helped implement it, and I review what it produces. What Claude proposed, the 11 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/forecast-cache-and-autoscaling.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/forecast-cache-and-autoscaling.md). To rebuild it, see [Prompt 6](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-6) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-07).

The four shortcuts this week warns about, and what I found:

- **In-memory cache:** forecasts live only in Valkey, which every replica shares. My run had one key for the cell, and a second garden in the same cell got a hit.
- **No TTL:** every write has an expiry. The key's TTL counted down from about 942 seconds, 900 plus jitter.
- **No resource requests:** each replica reserves 0.5 CPU, and the autoscaler measures against it; its first line says so.
- **Flapping:** scaling down waits out a 60-second window and takes the highest recommendation in it. After my spike it held 6 for the full window, then stepped down.

### Prompts

**Build**

```text
Act as a senior cloud architect specializing in caching and elastic scaling for containerized web services. FirstFrost is a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app, PostgreSQL 18 as the source of truth, and Docker Compose behind a Caddy load balancer with two stateless API replicas. Add a per-garden frost forecast from a third-party weather API, cache it so repeat requests never reach that API, and scale the API replicas automatically with load.

Requirements:

Cache (cache-aside):
- An external, shared cache (Valkey) that every replica reads and writes, never an in-process map, so replicas cannot disagree.
- Keys built from a coarse, rounded location rather than a garden id or exact coordinates, so neighbouring gardens share one entry and no precise location is stored.
- A TTL on every write, with jitter so entries for many locations do not expire together, and single flight per replica so a burst on a cold key makes one upstream call.
- Fail open: when the cache is unreachable the API still answers from the source and says so, and recovers on its own when the cache returns.
- Response headers that prove the path taken (X-Cache: HIT, MISS or BYPASS, and Server-Timing for cache and source time). Target: hits under 20 ms end to end.
- Least privilege: an application cache user limited to the forecast key pattern and the read and write commands it needs, an admin user for operators, the default user disabled, and a memory cap with an eviction policy.

Egress:
- The API has no direct route to the internet. Its only way out is an egress proxy that allows HTTPS to the one forecast host and refuses and logs everything else.

Autoscaling:
- A horizontal autoscaler for the API service that follows the Kubernetes HPA algorithm: desired = ceil(current x average utilization / target), measured against each replica's CPU reservation, with a tolerance band, a bounded scale-up step, a scale-down stabilization window, and minimum and maximum replica counts. Count only healthy replicas.
- New replicas must join the load balancer without dropped requests, and the database role's connection limit must cover the maximum replica count times the pool size.

Deliverables: the services and configuration, the cache service and route with tests against real Valkey, the autoscaler with unit tests for its decisions, a k6 load test, QA scripts that prove miss then hit timing, the TTL, the cache user's limits, fail-open, the egress allowlist, scale-out under a spike with zero errors and scale-in after the window, an ADR comparing caching with scaling alone, and steps to run and verify it on Windows with Git Bash and Docker Desktop.
```

**Review**

```text
Act as a senior site reliability engineer reviewing a caching and autoscaling change before release. Against a running stack, verify each item and report it as pass or fail with command output or a screenshot as evidence: the forecast really comes from the third-party source through the egress proxy, not a simulated stand-in; the first request misses and the next hits, with the timings from response headers; the cached key is named for the rounded location and carries a TTL that counts down; the application cache user cannot flush or read other keys; with the cache stopped, the API answers BYPASS and its health check names only the cache; under a load spike the autoscaler adds replicas, every request still succeeds and no replica crash-loops; and after the spike it holds capacity through its window, then scales back to the minimum. Look for shortcuts that only appear to work: an in-memory cache per replica, a write with no TTL, configuration that silently overrides the intended source, a utilization signal distorted by the container's own housekeeping, a connection pool that outgrows the database limit at peak, and test output that hides failures behind a pass threshold.
```
