# AD371 · Application Architecture

Coursework for AD371 at North Seattle College. Most weeks build on **[FirstFrost](https://github.com/givecoffee/firstfrost)**, a garden and hydroponics tracker that grew out of two real problems: overwintering superhot peppers through Seattle's cold, and keeping an eye on automated watering and nutrient systems at a family farm I can't check in person.

| Week | Assignment | Where |
|---|---|---|
| 01 | Architectural Analysis, AI-Assisted Prototyping & QA | [`week01-farmbot-teardown/`](week01-farmbot-teardown/): **rootzone**, a FarmBot-style device → broker → worker → database → live dashboard pipeline for the farm's reservoirs |
| 02 | Authentication & RBAC with AI Co-Piloting | `firstfrost` repo, tag `w02-auth` |
| 03 | Multi-Subnet Network & Load Balancer | [`week03-network-lb/`](week03-network-lb/): `firstfrost` repo, tag `w03-network` |
| 04 | Containerization & Orchestration | [`week04-containers/`](week04-containers/): `firstfrost` repo, tag `w04-containers` |
| 05 | Polyglot Persistence (SQL + NoSQL) | [`week05-polyglot/`](week05-polyglot/): `firstfrost` PR #46 |
| 06 | Asynchronous Processing & Message Queues | [`week06-async/`](week06-async/): `firstfrost` PR #48 |
| 07 | Caching Strategies & Dynamic Auto-Scaling | [`week07-caching/`](week07-caching/): `firstfrost` PR #50 |
| 08 | Telemetry, Observability & Alerting | [`week08-observability/`](week08-observability/): `firstfrost` PR #52 |
| 09 | FinOps: Cost Modeling & Optimization | [`week09-finops/`](week09-finops/): cost calculator, [live](https://givecoffee.github.io/AD371/week09-finops/calculator/) |
| 10 | Legacy Modernization: Strangler Fig | [`week10-modernization/`](week10-modernization/): gateway, extracted inventory service, change data capture and zero-downtime cutover in Docker Compose |

## Design sources and rebuild spec

The architecture comes from my FirstFrost design documents (PRD and Design Spec, backend brief and Design Decisions, ARCHITECTURE v2.0, Design Brief, decision log, ADR-007 and the rootzone project context), and from my earlier FirstFrost [prototype](https://github.com/givecoffee/ff-prototype) and [MVP](https://github.com/givecoffee/firstfrostmvp) repos. Each week's AI disclosure names which calls came from them and which Claude proposed and I kept.

[`rebuild-spec/`](rebuild-spec/README.md) is my step-by-step specification for rebuilding every week from scratch from those documents ([on Pages](https://givecoffee.github.io/AD371/rebuild-spec/)). For the FirstFrost weeks there are also standalone [rebuild prompts](https://givecoffee.github.io/AD371/rebuild-prompts/), one per feature; the source is FirstFrost [`docs/REBUILD-PROMPTS.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/REBUILD-PROMPTS.md). Neither is a record of how the build was made.
