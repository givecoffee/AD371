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

I ran the checklist on my Windows PC (Git Bash, Docker Desktop with Engine 29.10.1) against FirstFrost main on Dec 12, 2026, and `sh scripts/lb-qa.sh` printed "All checks passed."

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

These prompts are condensed to fit this documentation. The first five come from the session that built Week 03 onward; the rest come from my own run on my PC.

Act as a senior network systems architect working on FirstFrost. I need a multi-container network topology configured using Docker Compose (or Terraform/Cloud IaC) demonstrating isolated subnets and reverse-proxy load balancing for a web application. Use Caddy + Cloudflare

 

The architecture must include:

    Two Isolated Network Subnets:

   - 'public_subnet': Accessible from the host/internet.

   - 'private_subnet': Isolated backend network with no direct external port exposure.

    A Load Balancer (Nginx or HAProxy):

   - Dual-homed on both 'public_subnet' and 'private_subnet'.

   - Exposes port 80/443 to the host.

   - Configured with an upstream pool distributing requests across backend instances using Round-Robin.

    At least Two Web Application Backend Replicas (e.g., Node.js, Python, or Go):

   - Connected ONLY to 'private_subnet'.

   - Each instance must return a unique identifier (e.g., container hostname or server ID) so I can verify which instance handled the request.

   - Includes a simple health-check endpoint (/healthz).


These have been adapted to work with open ports on my PC and with existing technology to get it pushed to the live domain. 
