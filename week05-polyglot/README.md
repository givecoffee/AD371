# Week 05 · Polyglot persistence (SQL + NoSQL)

This week's build lives in the portfolio repo:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #46 (`feat/45-gardens-polyglot`).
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

## Run it

From the FirstFrost repo:

```bash
sh scripts/init-secrets.sh                                                 # adds the MongoDB secrets
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres mongo
pnpm migrate                                                               # tables, validator, indexes
pnpm dev:api & pnpm dev:web                                                # http://localhost:5173
pnpm --filter @firstfrost/api test                                         # 63 tests, both databases
BASE=http://127.0.0.1:8080 COMPOSE="docker compose -f compose.yaml -f compose.dev.yaml" sh scripts/data-qa.sh
```

## QA summary

| Check | Expected | Result (automated run) |
| --- | --- | --- |
| SQL create, read with a 3-table join, update, delete | Works through the API | Pass |
| Bad crop in a new garden | Whole request rolls back | 400, no garden saved |
| Orphan planting, crop in use deleted | Refused by the database | Both refused (foreign key) |
| Delete a garden | Plantings and journals gone | 0 plantings, 0 journals left |
| SQL-looking input | Stored as text | Stored; tables intact |
| MongoDB create, read, update, delete; five entry kinds | Works through the API | Pass |
| Operator object as a note (`{"$ne": ""}`) | Refused | 400 |
| Invalid document inserted directly | Validator refuses | Code 121 |
| App user drops the collection | Not authorized | Not authorized |
| Journal list query | Uses an index | IXSCAN on `owner_recent` |
| Another account's ids | 404 everywhere | 404 on all 11 routes |
| Whole script and tests | All pass | 36/36 checks, 63/63 tests |
| DevTools and UI heuristics | Clean | To check on the recorded run |

The walkthrough with commands is FirstFrost [`docs/qa/gardens-and-journals.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/qa/gardens-and-journals.md).

## AI use

The architecture is mine, from my FirstFrost design documents and my [MVP repo](https://github.com/givecoffee/firstfrostmvp), where I first built the spaces, plants and logs model on Postgres. Claude helped implement it, and I review what it produces. What Claude proposed, the 7 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/gardens-and-journals.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/gardens-and-journals.md). To rebuild it, see [Prompt 4](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-4) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-05).
