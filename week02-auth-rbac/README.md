# Week 02 · Authentication & RBAC

This week's build lives in the portfolio repo, not here:
[givecoffee/firstfrost](https://github.com/givecoffee/firstfrost), PR #32 (`feat/13-auth-sessions`), tagged [`w02-auth`](https://github.com/givecoffee/firstfrost/tree/w02-auth).
FirstFrost is the frost-alert app that grows out of rootzone. Week 02 gives it accounts,
server-side sessions and two roles.

Write-up on the course site: [`site/week02-auth-rbac/`](../site/week02-auth-rbac/index.html).

## What it does

- Register and log in with email and password. Passwords are hashed with Argon2id.
- A session is a random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie
  (`__Host-` prefixed in production). The database stores only its SHA-256, so a leaked
  `sessions` table can't be replayed. Sessions last 30 days and slide forward when used.
- Logout deletes the session on the server, not just the cookie.
- Two roles, `user` and `admin`. The role is read from the database on every request,
  so a demotion takes effect on the next call. `/api/admin/*` returns 403 to a user and
  401 to a visitor. The client can't pick its own role at signup.
- Postgres has two roles. `ff_migrator` owns the schema and runs migrations.
  `ff_app` is what the API logs in as: rows only, no DDL, and no write access to `users.role`.
  Promoting an admin goes through the migrator role (`pnpm admin:promote`).
- All queries go through Kysely, which sends values as bound parameters, so input like
  `' OR 1=1 --` is stored and compared as plain text.

## How a request is checked

```
browser ──► JSON-only check (415) ──► Origin / Sec-Fetch-Site check (403)
        ──► loadSession: cookie → sha256 → sessions ⋈ users      (AuthN)
        ──► requireAuth (401) / requireRole('admin') (403)        (AuthZ)
        ──► handler ──► Kysely (bound parameters) ──► Postgres as ff_app
```

## Run it

See the FirstFrost README. In short, with Docker and Node 26:

```bash
pnpm install
sh scripts/init-secrets.sh     # writes local passwords to secrets/, never committed
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres mongo rabbitmq valkey
pnpm migrate && pnpm dev       # API on :8080, web on :5173
```

If port 8080 is taken, set `PORT` in `.env`. The web app's dev proxy still expects 8080 ([FirstFrost #65](https://github.com/givecoffee/firstfrost/issues/65)), so use the API directly (curl) in that case.

`.env.example` lists every setting. Real values stay in `.env` and `secrets/`, which are git-ignored.

## QA: negative cases

Each row is an automated test in `apps/api/test/auth.test.ts` (30 tests). My own run on Windows, with the results and the two bugs it found, is in the FirstFrost disclosure linked under AI use.

| Try | Expected |
| --- | --- |
| Call `/api/me` with no cookie | 401 |
| Call `/api/admin/users` as a user | 403 |
| Send a random or forged session cookie | 401, cookie cleared |
| Wrong password vs unknown email | Same generic 401 for both |
| Register with `"role": "admin"` in the body | Account is created as `user` |
| `' OR 1=1; DROP TABLE users; --` at login | 400 or 401; the table and the account still work |
| Malformed JSON body | 400 "Send a JSON object." |
| Form-encoded POST | 415 |
| JSON POST with another site's `Origin` | 403 |
| `UPDATE users SET role = 'admin'` as `ff_app` | permission denied |
| Many failed logins from one client | 429 |

In DevTools (Application → Cookies) the session cookie should show HttpOnly and SameSite=Lax,
and `document.cookie` in the console should not include it.

## AI use

The architecture is mine, from my FirstFrost design documents. Claude helped implement it, and I review what it produces. What Claude proposed, the 5 mistakes Claude made with how each was caught and fixed, my own review and Claude's audit against my checklist are in FirstFrost [`docs/ai-disclosure/accounts-and-roles.md`](https://github.com/givecoffee/firstfrost/blob/main/docs/ai-disclosure/accounts-and-roles.md). To rebuild it, see [Prompt 1](https://givecoffee.github.io/AD371/rebuild-prompts/#prompt-1) in the rebuild prompts or the [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-02).

### Prompts

These prompts are condensed to fit this documentation, because the original Claude sessions also covered ADRs from two of my previous repos. They are edited, not verbatim, and I keep the full sessions privately.

1. Start the Week 02 build in FirstFrost ([givecoffee/firstfrost](https://github.com/givecoffee/firstfrost)). Work from the Week 02 brief, my FirstFrost decision log and the course coursework map in this project.
2. My answers to your four setup questions:
   - **Authentication:** my own server-side sessions, not an auth library, as in my ADR-007.
   - **Query layer:** before I choose, lay out the main trade-offs between the options.
   - **Scope:** the minimal monorepo foundation plus authentication, nothing beyond that.
   - **Delivery:** write the files into my local clone, so I review and commit them myself.
3. Use Kysely for the query layer.
4. Summarize each architecture choice made so far and the reason behind it, then carry on with the build.
5. Before going further, ask me about any open decisions on direction instead of making them yourself.
6. Begin the Week 02 work on top of that foundation.
7. Review the build against the Week 02 requirements and fill in whatever is still missing.
