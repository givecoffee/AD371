# Week 05 · Polyglot persistence (SQL + NoSQL)

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #46 (`feat/45-gardens-polyglot`), with fixes from my
review in PR #75 (MongoDB outages) and PR #76 (phone layout).
FirstFrost can now hold gardens, plantings and a journal for each planting. The structured,
related data is in PostgreSQL; each planting's journal is one MongoDB document.

Write-up on the course site: [`site/week05-polyglot/`](../site/week05-polyglot/index.html).
Decision record: FirstFrost `docs/adr/0011-polyglot-persistence.md`.

## Which data goes where

| Data | Store | Why |
| --- | --- | --- |
| Crops (frost tolerance, minimum temperature) | PostgreSQL | Reference data shared by every planting. Stored once (3NF), read-only to the app. |
| Gardens | PostgreSQL | Owned by an account, renamed, deleted with everything in them: foreign keys and cascades do that safely. |
| Plantings | PostgreSQL | Join gardens to crops. Later features (frost alerts) query them by crop and tolerance. |
| Planting journals | MongoDB | An append-mostly history whose entries differ by kind (water has liters, a harvest has grams, a frost night has a low and whether the bed was covered), always read as one unit. |

## Relational schema (PostgreSQL 18)

```
users ──< gardens ──< plantings >── crops
       cascade     cascade      restrict
```

| Table | Columns | Keys and indexes |
| --- | --- | --- |
| `crops` | `id`, `name`, `frost_tolerance`, `min_temp_c` | PK; unique `name` |
| `gardens` | `id`, `owner_id`, `name`, `kind`, `created_at`, `updated_at` | PK; FK `owner_id → users` on delete cascade; unique `(owner_id, lower(name))` |
| `plantings` | `id`, `garden_id`, `crop_id`, `label`, `planted_on`, `status`, `notes`, `created_at`, `updated_at` | PK; FK `garden_id → gardens` cascade; FK `crop_id → crops` restrict; index `(garden_id, planted_on)`, index `(crop_id)` |

- **Third normal form.** A crop's frost limit depends on the crop, so it lives only in `crops`. A planting's owner is its garden's owner, so plantings don't store `owner_id`.
- **Every foreign key is indexed**, because Postgres doesn't do that by itself and the cascade would otherwise scan the table.
- **CHECK constraints** repeat the API's limits (lengths, status and kind values).
- **UUIDv7 keys**, so a planting's id doubles as its journal's `_id` in MongoDB.

## Document model (MongoDB 8.3)

```json
{
  "_id": "<planting id>",
  "ownerId": "<user id>",
  "gardenId": "<garden id>",
  "garden": { "name": "Back bed" },
  "crop": { "name": "Kale", "frostTolerance": "hardy" },
  "label": "Lacinato",
  "entries": [
    { "id": "…", "at": "2026-12-11T16:30:31Z", "kind": "water", "note": "Deep soak", "liters": 4.5 },
    { "id": "…", "at": "2026-12-11T16:30:31Z", "kind": "harvest", "note": "First picking", "grams": 340 },
    { "id": "…", "at": "2026-12-11T16:30:31Z", "kind": "frost", "note": "Row cover on", "lowC": -3, "covered": true }
  ],
  "entryCount": 3,
  "updatedAt": "2026-12-11T16:30:31Z"
}
```

- **Embedded entries**: a planting's whole history is one read; adding an entry is one atomic `$push`.
- **Bounded**: the update that adds an entry only matches while `entryCount < 500`, so the cap can't be raced past.
- **Denormalized names** (garden, crop, label) so the journal list needs no join; a garden rename updates them.
- **Validated**: a strict `$jsonSchema` validator rejects any other shape (code 121).
- **Indexes**: `{ ownerId: 1, updatedAt: -1 }` for the list, `{ gardenId: 1 }` for renames and cleanup.
- **Least privilege**: the app's MongoDB role can only find, insert, update and remove in `journals`.

## API

| Method | Path | Store |
| --- | --- | --- |
| GET | `/api/crops` | SQL |
| GET, POST | `/api/gardens` | SQL (create with first plantings in one transaction) |
| GET, PATCH, DELETE | `/api/gardens/:id` | SQL (delete cascades, then removes journals) |
| POST | `/api/gardens/:id/plantings` | SQL |
| PATCH, DELETE | `/api/plantings/:id` | SQL |
| GET | `/api/journals` | NoSQL |
| POST, GET, DELETE | `/api/plantings/:id/journal` | NoSQL |
| POST | `/api/plantings/:id/journal/entries` | NoSQL |
| PATCH, DELETE | `/api/plantings/:id/journal/entries/:entryId` | NoSQL |

All routes need a session and are scoped to its owner: another account's id answers 404.

If MongoDB is down, journal routes answer 503 ("Journals are unavailable right now. Try again in a few minutes.") and every SQL route keeps working. A garden rename or delete commits in Postgres first; the journal side is a follow-up step, and the next journal list repairs a missed rename and removes journals whose planting is gone.

## Run it

From the FirstFrost repo, on the full container stack (the load balancer answers on port 8081):

```bash
sh scripts/init-secrets.sh                                     # once; adds the MongoDB secrets
export GIT_SHA=$(git rev-parse --short HEAD) && export FF_TAG=$GIT_SHA
export APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true
docker compose build && docker compose up -d --wait            # migrations run once, then the API starts
sh scripts/data-qa.sh                                          # 45 checks; needs curl and jq
docker compose exec postgres psql -U postgres -d firstfrost    # the tables
docker compose down                                            # stop; add -v to drop the databases
```

## QA summary

I ran the checklist on my Windows PC (Git Bash, Docker Desktop) against FirstFrost main, by hand in `psql`, `mongosh`, curl and Chrome DevTools, and with `sh scripts/data-qa.sh`, which printed "All data checks passed." for all 45 checks.

| Check | Expected | Result on my PC |
| --- | --- | --- |
| SQL create, read with a 3-table join, update, delete | Works through the app and API | Two gardens created (201); the join returned each planting with its crop's frost tolerance; rename and delete worked |
| Parameterized queries | Values never in the SQL text | Postgres log shows `$1`, `$2` placeholders with a separate `DETAIL: Parameters` line |
| Orphan planting | Refused by the database | `plantings_garden_id_fkey` violation |
| Crop in use deleted | Refused (RESTRICT) | `plantings_crop_id_fkey` violation |
| Delete a garden | Plantings gone (CASCADE) | 0 plantings left |
| MongoDB create, read, update, delete | Works through the app | 5 entries added, then one deleted: `entryCount` and `entries.length` read 5, then 4 |
| Invalid document inserted directly | Validator refuses | Document failed validation (code 121) |
| App user drops the collection | Not authorized | Unauthorized |
| Journal list query | Uses an index | IXSCAN on `owner_recent` |
| Status codes | 200, 201, 400, 404 | GET gardens 200, new entry 201, empty name 400, unknown garden 404 |
| MongoDB stopped | Journals 503, gardens keep working | Before PR #75: journals 500 after 5 s, rename and delete 500, a journal left behind. After: 503 in plain words, gardens 200, rename 200, delete 204, journal cleaned up |
| Phone width | Usable | Before PR #76 the row buttons were off screen; after it, each planting is a card that fits |
| Whole script | All pass | 36/36 before PR #75, 45/45 after |

My run found four problems: a MongoDB outage turned finished garden changes into errors and left journals behind (fixed in FirstFrost PR #75), the garden page didn't fit a phone (PR #76), the data check gave confusing errors without `jq` (PR #75), and gardens can't be renamed in the app yet. The details are in my findings section of the [AI disclosure](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/gardens-and-journals.md#flaws-hallucinations-and-fixes-i-found).

The walkthrough with commands is FirstFrost [`docs/qa/gardens-and-journals.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/gardens-and-journals.md).

## AI use

The architecture is mine, from my FirstFrost design documents and my [MVP repo](https://github.com/givecoffee/firstfrostmvp), where I first built the spaces, plants and logs model on Postgres. Claude helped implement it, and I review what it produces. What Claude proposed, the 7 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/gardens-and-journals.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/gardens-and-journals.md). To rebuild it, see [Prompt 4](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-4) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-05).

### Prompts

**Build**

```text
Act as a senior backend architect specializing in polyglot persistence. FirstFrost is a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app, PostgreSQL 18 and MongoDB 8, deployed with Docker Compose. Design and implement gardens, plantings and a growing journal per planting, with full CRUD through the API and the web app.

Requirements:

Relational model (PostgreSQL):
- crops, gardens and plantings in third normal form, with UUIDv7 primary keys, a foreign key on every relationship and an explicit ON DELETE rule for each: deleting a garden cascades to its plantings, a crop that is in use cannot be deleted.
- An index for every foreign key and every list query, CHECK constraints for value ranges, and garden names unique per owner, ignoring case.
- Every query parameterized through the query builder; every read and write scoped to the signed-in owner.

Document model (MongoDB):
- One journal document per planting, keyed by the planting's id, with entries of different kinds (water, feed, observe, harvest, frost) embedded, each holding only its own fields.
- A $jsonSchema validator that rejects unknown fields, a size cap enforced in the same atomic update that appends an entry, and an index for listing an owner's most recent journals.
- A least-privilege database user for the API that can read and write journals but cannot drop or reconfigure the collection.

Cross-store behaviour:
- Postgres stays the source of truth. Define what happens to a journal when its garden or planting is renamed or deleted, and what the API answers when MongoDB is unavailable, so a MongoDB outage never breaks gardens.

Deliverables: the migration, the MongoDB setup, the API routes with tests against real databases, the web pages, an ADR for the two-store design, a QA script that proves each constraint against a running stack, and steps to run and verify it on Windows with Git Bash and Docker Desktop.
```

**Review**

```text
Act as a senior data engineer reviewing a polyglot persistence design before release. Audit the PostgreSQL schema, the MongoDB collection and the API code that spans both, against a running stack, and report each item as pass or fail with the query or command output as evidence: normalization and any duplicated fact, every foreign key and its delete rule, an index for every foreign key and list query, parameterized queries (show the server log), validator and least-privilege behaviour in MongoDB, whether the document can grow without limit, and what each endpoint does when one database is stopped mid-request, including what is left behind in the other store and how the load balancer reacts. Check the web app at phone width as well.
```
