# Accounts and permissions

QuantumZhou's account/password/role capabilities are reimplemented in the existing TypeScript/Hono/Next stack. The source repository is unchanged. This migration does not embed a .NET service, Active Directory, WinForms clients, gRPC infrastructure or general RSA utilities. It does not import QuantumZhou databases or hashes. Native public tutoring APIs and conversation history require a valid account session; account administration additionally requires an administrator.

## Setup and persistence

Node.js 22.19+ is required for the tutoring durable runtime and built-in `node:sqlite`. No native database package is needed. Node may print an experimental SQLite warning depending on its version.

| Variable | Meaning |
|---|---|
| `AUTH_JWT_SECRET` | Required random secret, at least 32 characters; generate with `openssl rand -hex 32`. Changing it invalidates signed cookies. |
| `AUTH_DATABASE_PATH` | SQLite file; default `data/auth.sqlite`, relative to the backend working directory. Use an absolute persistent path in production. |
| `AUTH_ADMIN_USERNAME` / `AUTH_ADMIN_PASSWORD` | Both required for the first empty-database start; no default password. Existing accounts are not overwritten on restart. Both may be removed or blank after initialization. |
| `AUTH_COOKIE_SECURE` | `false` for local HTTP; `true` for HTTPS production. Only literal `true`/`false` accepted. |

For systemd, the supplied server unit uses `/opt/ai-tutor/data/auth.sqlite`. Create `/opt/ai-tutor/data` owned by the service user before startup. Do not keep account data under a versioned release directory. For Docker, `deploy/docker/run.sh` mounts `${AUTH_VOLUME:-${NAME}-data}` at `/app/data` and explicitly uses `/app/data/auth.sqlite`. Manual runs must also mount a persistent volume. Do not remove the volume on upgrade or rollback. Database files and WAL sidecars are excluded from Git and Docker build contexts.

Back up a stopped database together with any WAL sidecars, or use a SQLite-consistent backup operation. A live copy of only the main file can lose recent writes. The current implementation initializes its own schema; it does not migrate an older QuantumZhou store. Tutoring reuses `AUTH_DATABASE_PATH` and automatically initializes `tutoring_conversations`, `tutoring_messages` and, on first chat, `tutoring_durable_commits`, with user ownership and a transaction per completed turn. The journal retains execution checkpoints for request-driven recovery; only complete successful turns enter public history. User text/images and assistant answers are stored; model reasoning is not. See [durable conversations](durable-conversations.md) for migration, retry and backup semantics. This adds no required configuration. Rolling back to a pre-authentication release leaves the database intact but removes the account feature; a pre-history release does not expose saved conversations. Deploy matching frontend/backend builds for the login-and-history contract.

## Browser pages

- `/`: login is required before text/photo questions or follow-ups. “历史” lists and restores the current user's completed conversations; “新题” starts a fresh view and retains saved history.
- `/account`: login, self-registration, account details, password expiry warning, password change, session renewal and logout.
- `/admin`: user search/pagination/create/edit, role assignments, disable/delete, reset password, unlock; role CRUD; model routing settings and tests (see [multiple models](production-safeguards.md#多模型与自动切换)); read-only model usage (see [model usage data](production-safeguards.md#模型运行数据)).
- With a build-time `BASE_PATH=/tutor` Docker argument, the pages become `/tutor/account` and `/tutor/admin`. For direct Next builds use `NEXT_PUBLIC_BASE_PATH=/tutor`. Account API requests use the same prefix and Next proxy as tutoring.

## Authentication and policies

Session cookies are `HttpOnly`, `SameSite=Strict`, `Path=/` and optionally `Secure`. HS256 signatures identify persisted sessions; each request also checks the current user and roles. Browser JavaScript does not receive the token. Sessions last one hour. Renewal rotates the cookie/session ID, invalidates the previous session, and cannot extend beyond 24 hours from the original login. Logout, password changes/resets, disablement, account deletion and role assignment changes revoke affected sessions.

Passwords use salted scrypt, not the source project's legacy hashes. Request-time derivations are asynchronous with a process-wide maximum of eight in flight; overload returns `429 AUTH_BUSY` without an unbounded queue. Passwords must be 12–128 characters and include uppercase, lowercase, digit and symbol. Current and previous three passwords cannot be reused. Five failed password attempts lock an account until an administrator unlocks it. Accounts idle for 90 days are locked; passwords expire at 90 days, with a warning in the final 15 days. Expired passwords require an administrator reset before login. Administrative reset updates password age and revokes sessions. There is no built-in email recovery.

The reserved roles are `administrator` and `user`; self-registration always assigns `user`. Reserved roles cannot be edited/deleted. Assigned roles cannot be deleted. Administrators cannot delete/disable themselves or remove their own administrator role; destructive updates must retain a usable administrator. Usernames are case-insensitive. These safeguards do not prevent all administrators forgetting passwords, reaching password expiry or being locked by incorrect-password attempts: provision another trusted administrator and keep it usable.

## HTTP API

All paths below are relative to `/api/v1`. Responses are JSON, including existing `{ "error": { "code", "message" } }` errors. Successful operations return HTTP 200. Authentication and administration responses are not cacheable. Use the same-origin browser proxy; no cross-origin credential API is provided.

Every unsafe request on the native public listener/Next proxy requires `Content-Type: application/json` and `X-Requested-With: ai-tutor`. Bodyless operations send `{}`. Cross-site browser requests are rejected. GET requests require only the session cookie where applicable. These same protections apply to `/problems/recognize`, `/problems/solve` and `/tutoring/chat`; the two `/tutoring/conversations` GET routes also require the cookie and return only the current user's history. See the [tutoring API guide](api.md) for login/cookie-jar examples and conversation contracts. Unknown body keys in account operations are rejected, including privilege fields on public registration.

The optional Ruoyu compatibility listener is a separate private HTTP server, enabled by integer `RUOYU_COMPAT_PORT` (`0..65535`, default `0` disables it; an enabled port must differ from `PORT`). It listens on `RUOYU_COMPAT_HOST` (default `0.0.0.0`); any non-loopback address, including the default, requires the `RUOYU_COMPAT_ALLOWED_IPS` source allowlist, checked against the TCP peer address. It needs no Bearer token, Cookie or `X-Requested-With`; POST bodies still require JSON. Requests containing `Origin` or any `Sec-Fetch-Site` header are rejected, including same-origin/same-site values, to prevent localhost browser abuse. This header check is not authentication for arbitrary non-browser clients: keep access limited to trusted processes, the BFF's allowlisted addresses or an allowlisted private gateway, and never expose it through the public listener or Next proxy.

Only `GET /health`, `GET /api/v1/models`, and `POST /api/v1/problems/recognize`, `/api/v1/problems/solve`, `/api/v1/tutoring/chat` exist on this private listener. No account, admin, learning or saved-history API is mounted there. Chat is stateless, accepts full message/image history and no `conversationId`, and writes no tutoring history or durable journal to the database. Shared model quotas and usage metadata still apply. The unchanged BFF keeps its own user authentication and uses its existing `AiTutorService:Url` (or `AI_TUTOR_URL` mapping) for the private upstream. See the [private compatibility contract](api.md#ruoyu-bff-private-compatibility-listener) and [Docker deployment](deploy-docker.md#private-ruoyu-bff-compatibility-listener).

| Method | Path | Body / result |
|---|---|---|
| POST | `/auth/register` | `{ username, displayName, password }` → `AuthSession` |
| POST | `/auth/login` | `{ username, password }` → `AuthSession` |
| GET | `/auth/me` | → `AuthSession` |
| POST | `/auth/refresh` | `{}` → `AuthSession`, rotates session |
| POST | `/auth/logout` | `{}` → `{ ok: true }` |
| POST | `/auth/password` | `{ currentPassword, newPassword }` → `{ ok: true }`, requires login again |
| GET | `/admin/users?q=&page=1&pageSize=20` | → `{ items, total, page, pageSize }` |
| POST | `/admin/users` | `{ username, displayName, password, roleIds }` → `AuthUser` |
| PATCH | `/admin/users/:id` | `{ displayName, disabled, roleIds }` → `AuthUser` |
| DELETE | `/admin/users/:id` | `{}` → `{ ok: true }` |
| POST | `/admin/users/:id/reset-password` | `{ password }` → `{ ok: true }` |
| POST | `/admin/users/:id/unlock` | `{}` → `AuthUser` |
| GET | `/admin/roles` | → `AuthRole[]` |
| POST | `/admin/roles` | `{ name, description }` → `AuthRole` |
| PATCH | `/admin/roles/:id` | `{ name, description }` → `AuthRole` |
| DELETE | `/admin/roles/:id` | `{}` → `{ ok: true }` |
| GET | `/admin/llm/models` | → `LlmModelsView`: configured models without keys, routing settings, latest 20 changes |
| PUT | `/admin/llm/models/settings` | `{ order, disabled, fallbackAfterSeconds }` → `LlmModelsView`; takes effect immediately and is audited |
| POST | `/admin/llm/models/:id/test` | `{}` → `LlmModelTestResult`; calls only that model once (uses quota, logged as `admin-test`) |
| GET | `/admin/llm/usage?hours=24` | → `LlmUsageStats`: quota, per-model and per-operation counts and latency percentiles, latest 50 calls (metadata only) |

Shared response types are defined in `packages/shared/src/auth.ts`. Public users never include password hashes, password history or session tokens. Typical failures are 400 invalid input/password reuse, 401 unauthenticated/incorrect credentials, 403 forbidden/CSRF/password expired, 409 conflicting username/role/protected administrator, 423 locked account and 429 overloaded password derivations. Inspect the structured error code rather than treating every 401 as a lost session: an incorrect current password can leave the session valid until lockout.

## Implementation boundaries and provenance

- `apps/server/src/modules/auth/`: HTTP routes, account rules, password/JWT security and repository.
- `apps/server/src/infra/db/auth.database.ts`: SQLite schema and connection.
- `apps/web/src/features/auth/`: account/admin UI and same-origin API client.
- `packages/shared/src/auth.ts`: cross-application DTOs.

Password policy behavior is adapted from QuantumZhou, copyright (c) 2025 philfanzhou, MIT licensed. The complete MIT notice is retained in `auth.security.ts` and preserved in the compiled backend via inline legal comments. No DEBUG bypass, hardcoded admin credential or legacy plaintext/MD5 password behavior was ported.
