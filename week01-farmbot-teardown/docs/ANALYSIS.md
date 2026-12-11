# FarmBot Web App: architectural analysis

_Target system: [FarmBot/Farmbot-Web-App](https://github.com/FarmBot/Farmbot-Web-App) (hosted at my.farm.bot). Sources checked Dec 9, 2026 against `main`._

## Style

**A Rails modular monolith with event-driven edges.** One codebase holds the user interface, the REST API and the message broker's configuration ([README](https://github.com/FarmBot/Farmbot-Web-App)). It deploys as several processes from **one image** (`farmbot_web`): the API, a `delayed_job` worker, a RabbitMQ consumer (`rabbit_jobs`), a log digester, and a TypeScript watcher in development ([docker-compose.yml](https://github.com/FarmBot/Farmbot-Web-App/blob/main/docker-compose.yml)). Requests the user makes go over HTTP; anything real-time (device control, status, logs, telemetry) goes through RabbitMQ.

## Components

| Component | What it is | Source |
|---|---|---|
| Web/API | Ruby on Rails, served by Passenger | `Gemfile` (`rails`), `docker-compose.yml` (`web`) |
| Database | PostgreSQL 17, the system of record | `docker-compose.yml` (`db: postgres:17`), `Gemfile` (`pg`) |
| Background jobs | `delayed_job` with the ActiveRecord backend (jobs stored in Postgres) | `Gemfile` (`delayed_job`, `delayed_job_active_record`), `docker-compose.yml` (`delayed_job`) |
| Message broker | RabbitMQ with MQTT; ports 1883 (MQTT), 5672 (AMQP), 15675 (MQTT over WebSockets, published as 3002) | `docker-compose.yml` (`mqtt`), [developer docs: Message Broker](https://developer.farm.bot/v15/docs/message-broker) |
| Broker auth | Rails controller acting as RabbitMQ's **HTTP auth backend**: `user_action`, `vhost_action`, `resource_action`, `topic_action` | [`app/controllers/api/rmq_utils_controller.rb`](https://github.com/FarmBot/Farmbot-Web-App/blob/main/app/controllers/api/rmq_utils_controller.rb) |
| Broker consumers | `rabbit_jobs` runs telemetry and log consumers (`TelemetryService`, `LogService`) | [`lib/rabbit_workers.rb`](https://github.com/FarmBot/Farmbot-Web-App/blob/main/lib/rabbit_workers.rb) |
| Cache / limiter | Valkey (Redis-compatible). Holds the per-device broker login rate limit | `docker-compose.yml` (`redis: valkey/valkey:9.0`), `rmq_utils_controller.rb` (`BrokerConnectionLimiter`) |
| Frontend | React 19 + TypeScript 6, Redux state, `mqtt` + `farmbot` JS client, Bun toolchain | [`package.json`](https://github.com/FarmBot/Farmbot-Web-App/blob/main/package.json) |
| Device | FarmBot OS on a Raspberry Pi (separate repo) | [CloudAMQP case study](https://cloudamqp.com/blog/user-story-how-rabbitmq-transformed-agri-tech-app-farmbot.html) |

## Communication boundaries

- **Browser ↔ API:** HTTPS/JSON (REST).
- **Browser ↔ device:** MQTT **over WebSockets** through RabbitMQ. The browser is a broker client.
- **Device ↔ broker:** MQTT over TCP (AMQP is available, but the docs say to use it only if you're modifying FarmBot OS itself).
- **Device ↔ API:** HTTP, to sync sequences, regimens, farm designs and events and to upload some data. **The device isn't broker-only.**
- **Broker → Rails:** RabbitMQ asks Rails over HTTP whether every login, vhost, resource and topic action is allowed.
- **Commands:** device control (e.g. "move") travels over the broker, not the REST API.

## AI audit: the first breakdown vs. the source

These eight claims came from Claude's first pass. **Claude's check** is its own second pass against the source. **Rae** is your call after opening the link yourself: ✅ confirmed · ✏️ corrected · ❓ couldn't confirm.

| # | AI claim | Claude's check | What the source shows | Rae |
|---|---|---|---|---|
| 1 | The API is a Rails monolith | **Partly right** | Rails, yes, but deployed as 5+ processes from one image (API, `delayed_job`, `rabbit_jobs`, `log_digests`). A *modular monolith with workers* is more precise. | |
| 2 | PostgreSQL is the system of record | **Verified** | `postgres:17` service; `pg` gem | |
| 3 | RabbitMQ carries AMQP/MQTT to devices and MQTT over WebSockets to browsers | **Verified, with a nuance** | Ports 1883/5672/15675; `mqtt` npm package in the frontend. Devices normally use **MQTT**; AMQP is for FarmBot OS internals. | |
| 4 | Broker logins go through a custom HTTP auth backend in the web app, using JWTs | **Verified** | `rmq_utils_controller.rb`: the device's broker *password is its JWT*, decoded by `Auth::FromJwt`; device id in the username must match the token. `guest` always denied. | |
| 5 | Background jobs run in Postgres (`delayed_job`) | **Verified** | `delayed_job` 4.1.13 + `delayed_job_active_record`; `delayed_job` service | |
| 6 | The frontend is React + TypeScript | **Verified, incomplete** | React 19.2.8, TypeScript 6.0.3, **plus Redux and Bun**, which the AI never mentioned | |
| 7 | FarmBot OS talks only to the broker | **Wrong** | FarmBot OS also uses the REST API to sync (download) sequences, regimens and designs and to upload data. Only *control and real-time* traffic is broker-only. | |
| 8 | The web app sends commands to the device over the broker | **Verified** | Device control is handled by the message broker; the REST API doesn't control FarmBot (CloudAMQP case study; developer docs) | |

### Things the AI missed entirely

- **Valkey/Redis** isn't in the AI's component list. It rate-limits broker logins: **20 per device per 5 minutes** (`BrokerConnectionLimiter`).
- **The broker consumers** (`rabbit_jobs`: telemetry and logs) are a second worker type besides `delayed_job`.
- **Topic ownership rule:** a device may only use `bot.device_<its id>.<channel>`; anything else is denied as an "unsafe topic". rootzone's per-device topic permission is the same idea, enforced in RabbitMQ config instead of Rails.
- **Worth checking yourself:** the topic regex reads `bot\.device_\d*\.` (`*` allows zero digits). Open the file and see whether anything else blocks an empty device id. If not, it's a small but real finding.

## How this changed rootzone

| FarmBot | rootzone | Why |
|---|---|---|
| Broker password = short-lived JWT, checked by Rails on every login | Static per-device passwords in RabbitMQ's own user store | No HTTP auth backend to build in a week. Trade-off: rotating a leaked password is manual. A JWT-style backend is the upgrade path. |
| Login rate limit in Valkey | None | Gap to list in the retrospective. |
| Browser is an MQTT client | Browser gets SSE from the API | Viewers need no broker credentials and only see committed data. |
| Device syncs config over REST | Devices only publish readings | rootzone has no device config yet; actuation is deferred. |

## Diagrams (Rae)

1. **FarmBot as-is:** browser, Rails API, Postgres, Valkey, RabbitMQ (MQTT + WebSockets), `delayed_job`, `rabbit_jobs`, FarmBot OS, with the REST and broker paths labeled.
2. **rootzone mapped onto it:** the same layout with the differences marked (SSE instead of browser MQTT, no REST path from devices, no command path yet).

_Write both yourself in Mermaid; the rubric asks for self-authored diagrams._
