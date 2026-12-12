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

| Check | Expected | Result (automated run) |
| --- | --- | --- |
| 10+ requests | Replicas alternate (round-robin) | 6/6 across two replicas, never the same twice in a row |
| Stop one replica mid-load | 100% served, no 502 | 40/40 returned 200 |
| `docker kill` one replica mid-load | 100% served, no 502 | 60/60 returned 200 |
| Restart it | Rejoins the rotation | Rejoined within one 2-second DNS refresh |
| Curl a replica from the host | Fails | Refused on `127.0.0.1:8080` and on every replica IP |
| Reach `api` from the public network | Fails | Name doesn't resolve on `edge` |
| `/lb/healthz` and `/api/healthz` | 200 | 200 and 200 |
| DevTools | Clean | To check on the recorded run |

The walkthrough with commands is FirstFrost [`docs/qa/network-and-load-balancer.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/network-and-load-balancer.md).

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 5 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/network-and-load-balancer.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/network-and-load-balancer.md). To rebuild it, see [Prompt 2](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-2) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-03).
