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

From the FirstFrost repo:

```bash
sh scripts/init-secrets.sh                                     # adds the Valkey users and passwords
export FF_TAG=1.2.0 APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose -f compose.yaml -f compose.dev.yaml up -d --build --wait
# add FORECAST_SOURCE=simulated to use the built-in 500 ms source instead of Open-Meteo

pnpm autoscale                                                 # terminal 1: watch and scale
sh scripts/spike.sh                                            # terminal 2: k6 spike, 40 users for 60 s
docker compose ps api                                          # replica count

# Inspect the cache
docker compose exec valkey sh -c 'REDISCLI_AUTH="$(cat /run/secrets/valkey_admin_password)" valkey-cli --user ff_admin --no-auth-warning'
#   SCAN 0 MATCH forecast:* COUNT 100
#   TTL forecast:v1:45.5:-122.7

sh scripts/cache-qa.sh                                         # cache checks
sh scripts/scale-qa.sh                                         # spike, scale out, window, scale in
```

## QA summary

| Check | Expected | Result |
| --- | --- | --- |
| First request | `X-Cache: MISS`, from the source | Pass: 500.8 ms from the simulated source |
| Second request | `X-Cache: HIT`, under 20 ms | Pass: 2 ms median of five, 0.5 ms of it the Valkey read |
| Valkey CLI | Key for the rounded cell, TTL falling from 900–990 | Pass (API test; `cache-qa.sh` 2a–2b) |
| Same cell, another garden | Shares the entry | Pass (`cache-qa.sh` 2d) |
| Ten requests at once | One source call | Pass (API test) |
| Cache user | `NOPERM` for other keys, `FLUSHALL`, `CONFIG` | Pass (`cache-qa.sh` 3a–3e) |
| Valkey stopped | `BYPASS`, gardens still work; recovers after restart | Pass (`cache-qa.sh` 5a–5g) |
| Baseline | 2 replicas | Pass (`scale-qa.sh` 0a) |
| k6 spike | Scales out; no failed requests | Pass: 2 to 6 replicas; 187,961 requests, 0 failed, hits p95 55 ms |
| After the spike | Held through the window, then back to 2 | Pass: back to 2 about 25 s after the 30 s window used in CI |
| Egress | Other hosts refused and logged | Pass (`cache-qa.sh` 6a–6c) |
| DevTools and logs | 200s with `X-Cache`; no Valkey errors or crash loops | To check on the recorded run |

The first spike passed k6's 1% threshold and still had 688 failed requests. They were real: six API replicas each opened up to 10 database connections, and the role allowed 20, so Postgres refused the rest. Each replica now holds at most 4, the role allows 60 (enough for a rolling update at the maximum), and the spike check fails on any error. Throughput doubled with the fix, from 826 to 1,634 requests a second.

The walkthrough with commands is FirstFrost [`docs/qa/forecast-cache-and-autoscaling.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/forecast-cache-and-autoscaling.md).

## AI use

The architecture is mine, from my FirstFrost design documents and my [prototype](https://github.com/givecoffee/ff-prototype), which first used Open-Meteo as the weather source. Claude helped implement it, and I review what it produces. What Claude proposed, the 9 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/forecast-cache-and-autoscaling.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/forecast-cache-and-autoscaling.md). To rebuild it, see [Prompt 6](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-6) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-07).
