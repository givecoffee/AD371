# Week 03 · Multi-subnet network & load balancer

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #41 (`feat/40-network-lb`).
FirstFrost's API now runs as two replicas on private networks behind a Caddy load balancer,
which is the only way in.

Write-up on the course site: [`site/week03-network-lb/`](../site/week03-network-lb/index.html).
Decision record: FirstFrost `docs/adr/0009-network-segmentation-and-load-balancer.md`.

## Topology

```
                     127.0.0.1:8081
 host Caddy / tunnel ───────────────┐
                                    ▼
 edge  172.31.10.0/24  public    ┌──────────┐
                                 │ lb Caddy │  the only service on two tiers
 app   172.31.20.0/24  internal  └────┬─────┘
                                      │ Docker DNS "api", round-robin
                            ┌─────────┴─────────┐
                            ▼                   ▼
                        api replica 1      api replica 2      no published ports
 data  172.31.30.0/24  internal │                │
                                └──────┬─────────┘
                                       ▼
                                  Postgres 18 ◄── migrate job
```

- `edge` holds only `lb`. It publishes `127.0.0.1:8081`, the port the API used before, so the host's Caddy and the Cloudflare Tunnel don't change.
- `app` and `data` are `internal` (no route to the internet) and use Docker's isolated gateway mode (the server itself can't reach them by IP).
- The replicas publish no ports. `lb` finds them through Docker's DNS, so scaling needs no config change.
- Failover: a 1-second dial timeout and up to two retries within 5 seconds, plus passive health that benches a failing replica for 10 seconds.
- Each response carries `X-Instance`, and `/api/healthz` includes `instance`, so you can see which replica answered.

## Setup and teardown

From the FirstFrost repo, with Docker 28 or newer:

```bash
sh scripts/init-secrets.sh                                   # once
APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true docker compose up -d --build
sh scripts/lb-qa.sh                                          # all four QA checks
API_REPLICAS=3 docker compose up -d                          # scale up
docker compose down                                          # stop; add -v to drop the database
```

## QA summary

I ran the checklist on my Windows PC (Git Bash, Docker Desktop with Engine 29.10.1) against FirstFrost main and `sh scripts/lb-qa.sh` printed "All checks passed."

| Check | Expected | Result on my PC |
| --- | --- | --- |
| 10+ requests | Both replicas answer, about evenly | 10 requests alternated; the script's run split 6/6 |
| Scale to `API_REPLICAS=3` | Third replica found with no config change | 3/3/3 |
| Stop one replica mid-load | 100% served, no 502 | 40/40 returned 200 |
| Restart it | Rejoins the rotation | Both ids answered again |
| Published ports on a replica | None | `docker port` printed nothing |
| Curl a replica from the host | Fails | Replica IP timed out. `127.0.0.1:8080` is my own Apache, and its answer has no `X-Instance` |
| Curl a replica from the Docker host's network | Fails | Timed out. Docker Desktop runs containers in a VM, so this is the real test |
| Reach `api` from the public network | Fails | `bad address 'api:8080'`: the name doesn't resolve on `edge` |
| `/lb/healthz` and `/api/healthz` | 200 | 200 and 200, with `X-Instance` and `Via: 1.1 Caddy` on the API answer |
| DevTools | Clean | Console clean on localhost after FirstFrost PR #67 |

Not repeated on my PC: `docker kill` mid-load (60/60 answered 200 in Claude's earlier run).

My run found three problems, all fixed and merged: the round-robin check expected strict turns, but Docker's DNS shuffles the replica order, so an occasional repeat is normal (FirstFrost PR #68); the isolation checks failed on a computer where another program uses port 8080 and didn't fit Docker Desktop (PR #66); and the browser Console showed a CSP error from the validation library (PR #67). The details are in my findings section of the [AI disclosure](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/network-and-load-balancer.md#flaws-hallucinations-and-fixes-i-found).

The walkthrough with commands is FirstFrost [`docs/qa/network-and-load-balancer.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/network-and-load-balancer.md).

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 5 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/network-and-load-balancer.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/network-and-load-balancer.md). To rebuild it, see [Prompt 2](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-2) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-03).

### Prompts

**Build**

```text
Act as a senior network systems architect. I need a segmented multi-container network topology with reverse-proxy load balancing for FirstFrost, a Hono API on Node.js with a React web app and PostgreSQL, run with Docker Compose on one Linux VPS that the internet reaches through a Cloudflare Tunnel.

The architecture must include:

Three fixed subnets:
- edge (172.31.10.0/24): the only public tier, reachable from the host.
- app (172.31.20.0/24): internal, with Docker's isolated gateway mode, so neither the internet nor the host can reach it.
- data (172.31.30.0/24): internal and isolated, for PostgreSQL and migrations only.

A Caddy load balancer:
- The only service on both edge and app, publishing 127.0.0.1:8081 so the host's reverse proxy and the tunnel need no change.
- Upstreams found through Docker's DNS by service name, never by container IP, so scaling needs no config change.
- Round-robin, a short dial timeout, bounded retries and passive health checks, so a stopped replica never becomes a 502.
- X-Forwarded-For set from the real client address, so per-client rate limits keep working behind it.

At least two API replicas:
- Scaled with an API_REPLICAS variable (default 2), on app and data only, with no published ports and no route to the internet.
- An X-Instance header on every response and the instance id in /api/healthz, so I can see which replica answered.
- Read-only containers with every capability dropped and no-new-privileges set.

Provide the Compose changes, the Caddyfile, the API change with a test, an ADR for the topology, a QA script that proves round-robin, failover, isolation and health checks against a running stack, and step-by-step instructions to run and test it on Windows with Docker Desktop and on the server.
```

**Review**

```text
Act as a senior QA engineer. Verify the load balancer and network isolation on a running stack and report each check as pass or fail with the command output as evidence: count which replica answers over repeated requests (Docker's DNS may shuffle the replica order, so judge by totals), stop one replica under load and confirm no 5xx, confirm no replica is reachable except through the load balancer (published ports, the host's network and the public network), and confirm both health endpoints return 200 and the browser console is clean. Docker Desktop runs containers in a VM, so test reachability from inside Docker's host network as well as from my shell.
```
