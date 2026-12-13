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

**Build**

```text
Act as a senior application security engineer and TypeScript backend architect. I need authentication and role-based access control for FirstFrost, a pnpm monorepo with a Hono API on Node.js, a React 19 + Vite web app and PostgreSQL in Docker Compose, using Kysely as the query layer.

The implementation must include:

Server-side sessions (no auth library, no JWTs):
- A random 256-bit token in an httpOnly, SameSite=Lax cookie, with Secure and the __Host- prefix in production.
- Only the token's SHA-256 hash stored in Postgres, a new token on every login, deletion on logout, and a 30-day sliding expiry.

Password handling:
- Argon2id at the OWASP baseline (19 MiB, 2 iterations, 1 lane) with a 12 to 128 character policy.
- The same 401 and a similar response time for an unknown email and a wrong password.

Two roles, user and admin:
- The role read from the database on every request, so a demotion applies on the next request.
- Every admin route guarded on the server, and admins created only through a server-side CLI, never through the API.

Request and database hardening:
- Origin checks on state-changing requests (403), JSON-only bodies (415), schema validation with zod (400), and rate limits on login and signup (429).
- Least-privilege Postgres roles: a migrator that owns the schema and an app role with column-limited grants, Postgres on an internal network, and secrets mounted as Docker secret files.

Provide the plain SQL migrations, the API and web code, integration tests against a real Postgres with one test per negative case, ADRs for the session design and the query layer, a QA checklist, and step-by-step instructions to run and verify it on Windows (Git Bash, Docker Desktop) and on Linux.
```

**Review**

```text
Act as a security reviewer. Audit the authentication build against this checklist: password storage, server-side enforcement of every admin route, token and secret safety, and error leakage between an unknown email and a wrong password. For each item, cite the file, say whether it holds and how you confirmed it, and for anything that doesn't hold, propose the fix with a test that fails before it and passes after.
```
