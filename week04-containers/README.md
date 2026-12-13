# Week 04 · Containers and orchestration

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), built in PR #43 (`feat/42-production-images`), with uptime added to the health endpoint in PR #72 and the fixes from my own run in PRs #73 and #74.
Every FirstFrost service now runs from a pinned, hardened production image, with resource limits,
health checks, self-healing restarts and a zero-downtime rolling update.

Write-up on the course site: [`site/week04-containers/`](../site/week04-containers/index.html).
Decision record: FirstFrost `docs/adr/0010-production-images-and-compose.md`.

## Images

Sizes are the unpacked filesystem (`docker export`), which reads the same on Docker Desktop and in CI. Docker Desktop's `docker image ls` lists the API image as 267 MB disk usage and 60.1 MB content size.

| Image | Base | Size | Runs as | What's inside |
| --- | --- | --- | --- | --- |
| `firstfrost-api` | `scratch` (Node 26 copied from a digest-pinned `node:26-alpine`) | 192 MB | uid 1000 | node and its four libraries, the bundled API, its runtime packages, migrations. No shell, no npm. |
| `firstfrost-worker` | `scratch`, same as the API | 165 MB | uid 1000 | node, the worker bundle and its runtime packages. No shell, no npm. |
| `firstfrost-web` | `caddy:2.10-alpine`, digest-pinned | 59 MB | uid 65534 | Caddy, the built React app with source maps removed, the load-balancer config. |

- All three are multi-stage builds. The build stage installs and compiles; the runtime stage copies only what runs.
- Images are tagged with the git commit (`firstfrost-api:2783458`), never `latest`, and `/api/healthz` reports that commit as `version`.
- A `.dockerignore` keeps `.env`, the database password files and host build output out of the build context: 220 kB sent with it, 180 MB without it on my PC.
- Every `FROM` is pinned by digest, and Dependabot opens a PR when a base image changes.
- The `scratch` runtime isn't smaller than `node:26-alpine` (182 MB unpacked); the `node` binary alone is 146 MB. What it removes is everything an attacker could use: the shell, npm and `apk`.
- The web image serves the app and load-balances `/api` across the API replicas, so the stack has one way in.

## Orchestration choice

Docker Compose, not Kubernetes. One server and a handful of services don't justify a control plane,
and Compose already gives health checks, restart policies, resource limits, scaling and private networks.
Docker Swarm was ruled out because it ignores `security_opt` and `depends_on`, which the hardening relies on.
The ADR lists what would change the answer (a second server, or a need for autoscaling).

| Service | CPU limit | Memory limit | PIDs | Health check | Restart |
| --- | --- | --- | --- | --- | --- |
| postgres | 1.0 | 512 MB | 200 | `pg_isready` every 5 s | unless-stopped |
| mongo | 1.0 | 512 MB | 200 | `mongosh` ping every 5 s | unless-stopped |
| rabbitmq | 1.0 | 512 MB | 200 | port connectivity every 10 s | unless-stopped |
| valkey | 0.5 | 128 MB | 100 | `PING` every 5 s | unless-stopped |
| egress (Squid) | 0.25 | 128 MB | 100 | none yet (open finding) | unless-stopped |
| migrate | 0.5 | 256 MB | 100 | runs once and exits | no |
| api (×2, scales) | 0.5 | 256 MB | 100 | `/api/healthz` every 15 s | unless-stopped |
| worker | 0.5 | 192 MB | 100 | heartbeat file every 15 s | unless-stopped |
| lb (web) | 0.5 | 128 MB | 100 | `/lb/healthz` every 10 s | unless-stopped |

## Build, run, scale, tear down

From the FirstFrost repo, with Docker 28 or newer:

```bash
sh scripts/init-secrets.sh                                     # once
export GIT_SHA=$(git rev-parse --short HEAD) && export FF_TAG=$GIT_SHA
export APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose build                                           # all three images, tagged with the commit
docker image ls 'firstfrost-*'                                 # tags and sizes
docker compose up -d --wait                                    # start, wait for healthy
docker compose up -d --scale api=3 --wait                      # scale
sh scripts/container-qa.sh                                     # the QA checklist as a script
FF_TAG=<commit> sh scripts/rolling-update.sh                   # zero-downtime update or rollback to that commit's images
docker compose down && docker builder prune -f                 # stop; add -v to drop the database
```

`rolling-update.sh` uses whatever `FF_TAG` the shell holds, so name the tag when you roll back and forward.

## QA summary

I ran the checklist on my Windows PC (Git Bash, Docker Desktop with Engine 29.10.1) against FirstFrost main, and `sh scripts/container-qa.sh` printed "All checks passed."

| Check | Expected | Result on my PC |
| --- | --- | --- |
| Clean build | No errors | All three images built and tagged `2783458` |
| Lean, tagged image | Tagged by commit, small runtime | api 192 MB unpacked (budget 210 MB), tag `2783458` |
| Nothing extra in the image | `sh` and `npm` missing | Both "executable file not found" in api and worker |
| Non-root (`docker top`) | uid ≠ 0 | api and worker 1000, lb 65534, rabbitmq 100 |
| Build context | No secrets | 220 kB with `.dockerignore`, no `.env` or `secrets/`; 180 MB with both copied without it |
| Web page and `/api/healthz` | 200, container shown | 200 with CSP and nosniff; healthz `ok` with `instance` and `uptimeSeconds` |
| Scale to 3 | All healthy, all take traffic | 3 healthy, all three answered |
| Crash a replica under load | Restarted, no failed requests | Healthy again in 5 s, 60/60 answered 200 |
| `docker kill` a replica | Treated as a manual stop | Stays stopped, site keeps answering; `compose up` restores it |
| Rolling update and rollback | No failed requests | Back to `526cafa` and forward to `2783458`, only 200s in my loop |
| Limits and read-only filesystems | Applied | Limits on every container; read-only on all but Postgres |
| DevTools | Clean | Console "No issues"; `/assets` cached `public, max-age=31536000, immutable` |

My run found two problems, both fixed: the image size check read a number that means different things on Docker Desktop and in CI (FirstFrost PR #73), and a curl cookie jar from the Week 02 login steps was in the build context (PR #74). It also showed that the docs' claim that the API image was smaller than `node:26-alpine` was wrong (fixed in PR #73), and that the egress proxy has no health check yet. The details are in my findings section of the [AI disclosure](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/production-images.md#flaws-hallucinations-and-fixes-i-found).

The walkthrough with commands is FirstFrost [`docs/qa/production-images.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/production-images.md).

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 9 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/production-images.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/production-images.md). To rebuild it, see [Prompt 3](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-3) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-04).

### Prompts

**Build**

```text
Act as a senior platform engineer and container security specialist. I need production container images and a Docker Compose deployment for FirstFrost, a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app, a RabbitMQ worker, PostgreSQL, MongoDB and Valkey, fronted by a Caddy load balancer on one Linux VPS.

The images must include:

Lean, hardened builds:
- Multi-stage Dockerfiles that copy the package manifests and install before copying source, so dependency layers stay cached.
- API and worker runtimes that start FROM scratch with only the node binary, the shared libraries it links against, the bundle and its external runtime packages: no shell, no package manager, no apk.
- Base images pinned by digest, a non-root user in every image, and a .dockerignore that keeps .env files, secrets and host build output out of the build context.
- Images tagged with the git commit (never latest), and the commit shown in /api/healthz as the version.

Runtime behaviour:
- /api/healthz reporting the replica's container hostname and its uptime in seconds, so a restart is visible.
- A health check, CPU and memory limits, a restart policy and a read-only root filesystem on every long-running service, with all capabilities dropped and no-new-privileges set.
- API replicas scaled with a variable, and a rolling-update script that starts new replicas, waits until they are healthy and only then retires the old ones, so a broken build never takes the site down.

Provide the Dockerfiles, the Compose changes, an ADR for the image and orchestration choices, a QA script that proves non-root processes, no shell or npm, image size, scaling to 3, recovery from a crash and resource limits against a running stack, and step-by-step instructions to run and verify it on Windows (Git Bash, Docker Desktop) and on the server.
```

**Review**

```text
Act as a senior DevSecOps reviewer. Audit these Dockerfiles and the Compose file against a running stack and report each item as pass or fail with the command output as evidence: layer caching order, the user every process runs as (docker top, not the Dockerfile), what ships in each final image (shell, package manager, build tools), whether any secret can reach the build context or an image layer (build once with and once without .dockerignore and list what was sent), CPU and memory limits and health checks on every service, and whether a crashed replica is restarted while the site keeps answering. Measure image size in a way that reads the same on Docker Desktop and in CI.
```
