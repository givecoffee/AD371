# Week 04 · Containers and orchestration

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #43 (`feat/42-production-images`).
Every FirstFrost service now runs from a pinned, hardened production image, with resource limits,
health checks, self-healing restarts and a zero-downtime rolling update.

Write-up on the course site: [`site/week04-containers/`](../site/week04-containers/index.html).
Decision record: FirstFrost `docs/adr/0010-production-images-and-compose.md`.

## Images

| Image | Base | Size | Runs as | What's inside |
| --- | --- | --- | --- | --- |
| `firstfrost-api` | `scratch` (Node 26 copied from a digest-pinned `node:26-alpine`) | 237 MB | uid 1000 | node, musl, the bundled API, migrations. No shell, no npm. |
| `firstfrost-web` | `caddy:2.10-alpine`, digest-pinned | 83 MB | uid 65534 | Caddy, the built React app with source maps removed, the load-balancer config. |

- Both are multi-stage builds. The build stage installs and compiles; the runtime stage copies only what runs.
- A `.dockerignore` cut the build context from 288 MB to 0.5 MB, and keeps `.env` and the database password files out of it.
- Every `FROM` is pinned by digest, and Dependabot opens a PR when a base image changes.
- The web image serves the app and load-balances `/api` across the API replicas, so the stack has one way in.

## Orchestration choice

Docker Compose, not Kubernetes. One server and a handful of services don't justify a control plane,
and Compose already gives health checks, restart policies, resource limits, scaling and private networks.
Docker Swarm was ruled out because it ignores `security_opt` and `depends_on`, which the hardening relies on.
The ADR lists what would change the answer (a second server, or a need for autoscaling).

| Service | CPU limit | Memory limit | PIDs | Health check |
| --- | --- | --- | --- | --- |
| postgres | 1.0 | 512 MB | 200 | `pg_isready` |
| migrate | 0.5 | 256 MB | 100 | runs once and exits |
| api (×2) | 0.5 | 256 MB | 100 | `/api/healthz` every 15 s |
| lb (web) | 0.5 | 128 MB | 100 | `/lb/healthz` |

## Build, run, scale, tear down

From the FirstFrost repo, with Docker 28 or newer:

```bash
sh scripts/init-secrets.sh                                     # once
export FF_TAG=local GIT_SHA=$(git rev-parse --short HEAD)
export APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose build                                           # both images
docker image ls 'firstfrost-*'                                 # sizes
docker compose up -d --wait                                    # start, wait for healthy
docker compose up -d --scale api=3 --wait                      # scale
sh scripts/container-qa.sh                                     # 28 checks
sh scripts/rolling-update.sh                                   # zero-downtime update
docker compose down                                            # stop; add -v to drop the database
```

## QA summary

| Check | Expected | Result (automated run) |
| --- | --- | --- |
| Images build and are tagged | Both present | api 237 MB, web 83 MB |
| Containers run as non-root | uid ≠ 0 | api 1000, web 65534 |
| API image has no shell or package manager | `sh` and `npm` missing | Both missing |
| App loads through the load balancer | 200 with security headers | 200, CSP and nosniff present |
| Scale to 3 | All healthy, all take traffic | 3 healthy, all three answered |
| Crash a replica under load | Restarted, no failed requests | Restarted in 6–8 s, 60/60 answered 200 |
| `docker kill` a replica | Treated as a manual stop | Stays stopped, site keeps answering; `compose up` restores it |
| Rolling update v1 → v2 | No failed requests | 300/300 answered 200 |
| Rolling update with a broken image | Old version keeps serving | 222/222 answered 200, old replicas kept |
| Limits and read-only filesystems | Applied | Applied on every service |
| DevTools | Clean | To check on the recorded run |

The walkthrough with commands is FirstFrost [`docs/qa/production-images.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/production-images.md).

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 7 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/production-images.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/production-images.md). To rebuild it, see [Prompt 3](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-3) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-04).
