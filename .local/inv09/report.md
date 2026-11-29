# Domain: auth/roles/context — investigator 9

Worktree `C:\repo\anygrest-agents\wt\a9` (branch `agent/9`), read-only. `npm test` baseline: 163/163 pass (`npm-test.out.txt`).
Probes: `.local/inv09/*.ts` with their `*.out.txt`; all SQLite probes run against `createSqliteKnex()` + `seedDemo`, PostgreSQL expectations come from the PostgREST **v12.2.3** sources downloaded into `.local/inv09/pgrest-*.hs` (`App.hs`, `Auth.hs`, `Cors.hs`, `Error.hs`, `Query.hs`, `Config.hs`, `Response/GucHeader.hs`, `test/spec/Feature/Auth/*Spec.hs`).

## Summary (security-flagged items first)

**Security-flagged**

1. **A1 — an unverifiable token is trusted.** `jwt: { secret: undefined, publicKey: undefined }` (e.g. `jwt: { anonymousRole: 'anon' }`, easy to hit by passing `process.env.JWT_SECRET` unset) makes `authenticateRequest` fall back to `decodeClaims`, i.e. **no signature check at all**; `alg: none` is accepted too. Probe: forged HS256 and `alg=none` tokens → `200` with the `service_role` claim in place (`auth-probe.out` C13/C14). PostgREST answers `500 PGRST300 "Server lacks JWT secret"` (`test/spec/Feature/Auth/NoJwtSpec.hs`).
2. **A2b — no `PGRST302`; "no role" means "connecting role".** With no role claim and no `anonymousRole`, `buildRequestContext` yields `role: undefined` → `PostgresSession.apply()` sends **no** `SET LOCAL ROLE` (`session.ts:182-186`), so the request runs as the pool login (owner/DDL role in the typical setup; always in SQLite/MySQL/MariaDB/Redshift). PostgREST: `401 PGRST302 "Anonymous access is disabled"` + `WWW-Authenticate: Bearer`. On PG this is a real privilege escalation relative to PostgREST's anon.
3. **A12 — SQLite has no request context and no RLS.** Probe: `GET /posts` as `service_role` issues exactly `select \`id\`, \`title\` from \`posts\`` with no `BEGIN` and no variables; `anon` reads a `secrets` table (`multi-role-probe.out`: `role=anon GET /secrets -> 200 [{"id":1,"value":"top-secret"}]`). Documented in README, but the Supabase RLS contract silently does not exist.
4. **A2c — the role claim is used unvalidated.** `set local role "<claim>"` (PG), `EXECUTE AS USER = N'<claim>'` (MSSQL), `SET ROLE <claim>` (Oracle). On PG the DB bounds it (correct model, identical to PostgREST); on MSSQL/Oracle the DB's grants are the only bound, and there is no allow-list, no existence check, and the advertised `jwt.roles` map is *not* a guard (it only renames roles, `app.ts:401`). `role: "admin,authenticated"` is passed verbatim (`role-edge-probe.out`).
5. **A10 — error text.** 401 bodies are generic (good: no token/claims leak, `auth-probe` C8/C9), but every non-`AnygrestError` failure becomes `500 {code:"PGRST500", message: error.message}` with no redaction, and `translateDbError` copies driver text into `details` (e.g. `role "nope" does not exist`, MySQL `Access denied…`).

**Client-breaking (non-security)** — A2 (`401 PGRST301` when `jwt` is configured but no bearer: Supabase's anon-key/`signOut` flow), A8 (browser preflight is `401` and no CORS headers on errors), A4/A4b (no `WWW-Authenticate`, wrong `PGRST30x` codes), A1b (no base64/JWKS secret, the v12 way to configure asymmetric Supabase projects).

Everything asked for is covered below; **the PostgreSQL role-switch/RLS path is unverified** (Docker down) and is written up as exact probes.

## Priority table

| id | item | state | severity | security | frequency | effort | scope | priority | rationale |
|---|---|---|---|---|---|---|---|---|---|
| A2 | `jwt` configured ⇒ token required by default (PostgREST: anonymous by default) | behaviour-differs | blocks-client | no | very-common | S | all | **P0** | the anon/apikey-only Supabase flow 401s on every request |
| A8 | CORS: `*` only on success, preflight 401, no Vary / Max-Age / origin config | missing | blocks-client | no | common | S | all | **P0** | browser clients cannot even preflight |
| A1 | jwt without secret/publicKey trusts unverified tokens | behaviour-differs | blocks-client | **yes** | rare | S | all | P1 | forged token becomes the role (verified) |
| A2b | no `PGRST302`; missing role ⇒ connecting role | behaviour-differs | blocks-client | **yes** | common | S | all | P1 | anonymous request runs as the pool owner |
| A4 | `PGRST301/302/303` semantics + no `WWW-Authenticate` | behaviour-differs | missing-feature | no | common | S | all | P1 | wrong reason codes, header absent |
| A4b | no `WWW-Authenticate` on 401/403 | behaviour-differs | missing-feature | no | common | S | all | P1 | RFC 6750 / proxy behaviour |
| A1b | no base64 / `@file` / JWK / JWKS secret | missing | missing-feature | no | rare | M | all | P1 | v12 asymmetric Supabase projects cannot be configured |
| A12 | SQLite: auth only, no context/RLS | behaviour-differs | wrong-result | **yes** | common | S | sqlite | P1 | anon reads everything (verified) |
| A1d | clock skew 0 s vs 30 s | behaviour-differs | missing-feature | no | common | S | all | P2 | spurious 401s |
| A1e | `aud` opt-in + array accepted | behaviour-differs | missing-feature | no | common | S | all | P2 | cross-audience token accepted (slight) |
| A2c | role claim unvalidated (no allow-list) | behaviour-differs | missing-feature | **yes** | common | S | all | P2 | MSSQL/Oracle trust the claim |
| A2d | role JSON-path evaluator differs | behaviour-differs | missing-feature | no | rare | M | all | P2 | typos silently downgrade to anon |
| A6 | role-switch failure → `400 PGRST102` / misleading 403 | behaviour-differs | missing-feature | no | common | S | pg/mssql/oracle/redshift | P2 | operators cannot diagnose |
| A6b | non-PG claims connection-scoped; reset swallowed; retry mixes GUC names | partial | missing-feature | no | common | — | mysql/mariadb/mssql/oracle/redshift | P2 | stale claims / hook blind on retry |
| A7 | `db-pre-request` implemented, different statement, skipped on MySQL/SQLite | partial | missing-feature | no | rare | S | pg/crdb/mssql/oracle/redshift | P2 | search_path-shadowable hook; silent no-op |
| A11 | multi-role model: no `db-schemas`/`db-role-settings`/`app.settings`/func settings | partial | missing-feature | no | common | L | all | P2 | one schema per instance; role settings ignored |
| A1f | non-numeric `exp/nbf/iat` ignored | behaviour-differs | missing-feature | no | rare | S | all | P3 | malformed claim accepted |
| A3 | non-Bearer Authorization ignored | behaviour-differs | missing-feature | no | rare | S | all | P3 | same as PostgREST; anon fallback is A2b |
| A5 | PG context: 6× `set_config` + separate `SET LOCAL ROLE`, `search_path` always | behaviour-differs | missing-feature | no | common | S | postgres | P3 | RLS-equivalent; grant order nuance |
| A10 | `PGRST500` leaks raw message; driver text in details | partial | missing-feature | **yes** | common | S | all | P3 | mostly parity with PostgREST |
| A13 | no `response.headers` for RPC | missing | missing-feature | no | common | S | pg/crdb/mssql/oracle/redshift | P3 | Set-Cookie/Location lost |
| A1c | algorithms HS/RS/ES, no alg confusion | correct | — | no | common | — | all | — | verified |
| A5b | `request.headers`/`request.cookies` shape | correct | — | no | common | — | pg/crdb/mssql/oracle/redshift | — | verified |
| A9 | `apikey` ignored, never authenticates | correct | — | no | very-common | — | all | — | verified |
| A14 | `/rpc` is behind auth/preRequest/context | correct | — | no | common | — | all | — | verified (no bypass) |

## Request-variable matrix (variable × engine × set?)

What `withRequestContext` emits per engine (recorded, `roles-probe.out`, `setconfig-probe.out`, `context-probe.out`):

| variable | PostgreSQL | CockroachDB | Redshift | MySQL / MariaDB | MSSQL | Oracle | SQLite |
|---|---|---|---|---|---|---|---|
| `request.jwt.claims` | ✅ `set_config(…, true)` | ✅ same, else `anygrest.jwt_claims` | ⚠ temp table `anygrest_ctx` (`anygrest_claim()`) | ⚠ `@jwt_claims` | ⚠ `session_context(N'jwt_claims')` | ⚠ trusted package `sys_context('anygrest','jwt_claims')`, else `CLIENT_IDENTIFIER` | ❌ |
| `role` in claims JSON | ✅ (claim rewired to the mapped role) | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| `request.method` | ✅ | ✅ | ⚠ table | ⚠ `@request_method` | ⚠ | ⚠ | ❌ |
| `request.path` (path **+ query**) | ✅ | ✅ | ⚠ | ⚠ | ⚠ | ⚠ | ❌ |
| `request.headers` (flat, lowercase keys, incl. `authorization`, `cookie`, `apikey`) | ✅ | ✅ | ⚠ | ⚠ | ⚠ | ⚠ | ❌ |
| `request.cookies` (flat object) | ✅ | ✅ | ⚠ | ⚠ | ⚠ | ⚠ | ❌ |
| `timezone` (`Prefer: timezone=`) | ✅ | ✅ | ❌ (not in entries) | ❌ | ❌ | ❌ | ❌ |
| `search_path` | ✅ **always** (`"public"` when `context.schema` unset) | ✅ | ❌ (`SET SESSION AUTH`) | ❌ | ❌ | ⚠ `ALTER SESSION SET CURRENT_SCHEMA` | ❌ |
| role switch | ✅ `SET LOCAL ROLE` (tx) | ✅ `SET LOCAL ROLE` | ⚠ `SET SESSION AUTHORIZATION` (superuser) | ❌ none | ⚠ `EXECUTE AS USER` / `REVERT` | ⚠ `SET ROLE` | ❌ |
| `request.jwt.claim.*` | ❌ (correct — removed in PostgREST long ago) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `request.role` | ❌ (not a PostgREST variable; role is the GUC/SET ROLE) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `request.transaction` | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `response.headers` (read) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| db-role-settings (`ALTER ROLE anon SET …`) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `app.settings.*` / function settings | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |

Scoping: PG/CRDB transaction-local (`set_config(…, true)` → `''` after commit, same as PostgREST); MySQL/MSSQL connection-scoped and cleared in `reset()` before commit; Oracle/Redshift session-scoped, cleared/re-created per request. Leak between requests is only possible if `reset()` fails (its errors are swallowed) or the process crashes mid-request.

## Details

### A1 — verification, algorithms, claims (`src/auth/jwt.ts`)
- `createJwtVerifier` (`jwt.ts:28-75`): HS256/384/512 with `secret`; RS/ES with `publicKey` (ES verified with `ieee-p1363`). `algorithms` default to the HMAC set for a secret and the RS/ES set for a public key (`jwt.ts:37-39`); **when both are set the HS* set is dropped** (probe B10/B10b). `alg` is checked against that list before signing, so `alg:none`, `RS256` against an HS secret, `HS256` against a public key, wrong key and lowercase `hs256` all → `401 PGRST303` (probe B1–B11). No `typ` check (PostgREST does not check it either).
- Claims: `aud` checked only when `jwt.audience` set; array `aud` accepted if it contains the expectation, missing `aud` rejected when configured (PostgREST: audience is `StringOrURI` and compared with `==`; a token with no `aud` is accepted when `jwt-aud` is unset — same as here). `exp`/`nbf`/`iat` with **0 s skew** (`jwt.ts:68`, `clockTolerance ?? 0`; not exposed by `createVerifier`). PostgREST: `JWT.allowedSkew 30` (`Auth.hs:67`). Non-numeric values are ignored (`exp: "soon"` → 200, probe C6) while `exp: "1700000000"` (string) *is* parsed (`numericDate`).
- **Secret sources**: raw string only. PostgREST v12 `jwt-secret` accepts a text secret, `@path`, base64 (`jwt-secret-is-base64`), a JWK **or a JWKS** (`Config.hs:426-467`), so asymmetric Supabase projects (ECC key from the dashboard, `/.well-known/jwks.json`) can be configured there but not here. There is no remote JWKS fetch in v12 (the JWKS is inlined in `jwt-secret`), so "JWKS fetching/key rotation" means "accept an inline JWKS" — missing here.
- **No secret at all**: `createVerifier` returns `null` (`app.ts:421-435`) and `authenticateRequest` then trusts `decodeClaims(token)` (`app.ts:449-453`) — see Summary #1. `options.authenticate` alone (no `jwt`) is a boolean gate only: claims are `{}` and no role is resolved, so it cannot do per-role authorisation (`multi-role-probe.out`: the callback never sees a role).

### A2 — required/anonymous defaults, role resolution
- `authenticateRequest` (`app.ts:437-459`): no token + `jwt.required !== false` → `jwtRequired()` = `401 PGRST301 "JWT required"` (probe A1). PostgREST: no token → anon request (no error) and `PGRST302` only when `db-anon-role` is unset.
- `resolveRole` (`jwt.ts:249-255`) = JSON path value, else `anonymousRole`, else `null`; `buildRequestContext` (`app.ts:397-414`) maps through `jwt.roles` and sends `role: undefined` when nothing resolved → no role switch. PostgREST `parseClaims` (`Auth.hs:74-82`) raises `JwtTokenRequired` → `401 PGRST302 "Anonymous access is disabled"` + `WWW-Authenticate: Bearer` (`Error.hs:552-563`, `pgrest-spec-NoAnonSpec.hs`).
- Non-string role values are JSON-encoded (`resolveRole` → `JSON.stringify`), matching PostgREST's `unquoted`; empty string → sent as `set local role ""` (probe `role=""` → 200; PG would error `zero-length delimited identifier`).
- JSON-path evaluator (`jwt.ts:141-247`) supports `$.a`, `$['a']`, `$["a"]`, `$[0]`, `$[*]`, `. *`, `$..a`, `$[?(@=='x')]`, `$[? search(@,'re')]`; it **throws** on `[-1]` and other unsupported segments (an uncaught `Error` → 500 PGRST500), and `$[?(@=='x')]` applied to the root object returns `undefined` instead of scanning arrays (`claims-path-probe`). PostgREST uses PostgreSQL `jsonpath`-like `JSPath` parsing (keys, indices, `[*]`, `[last]`?) — exact parity of exotic paths is untested here.
- Role failures: `22023 role "x" does not exist` → `400 PGRST102`; `42501 permission denied to set role` → `403` with message `permission denied for table` (`roles-probe.out`, `errors.ts:184-195`). PostgREST: `pgErrorStatus` maps `42501` → 403 only when authenticated, most other role errors → 500 (`Error.hs:466-519`).

### A3/A4 — Authorization parsing and error responses
- Only `Authorization: Bearer <t>` (case-insensitive scheme) is read (`app.ts:440-442`); any other scheme or a bare token → "no token" → anon/401.
- PostgREST answers (`Error.hs`, specs): invalid token → `401 {"code":"PGRST301","message":"JWT expired"}` + `WWW-Authenticate: Bearer error="invalid_token", error_description="JWT expired"`; supabase's refresh flow uses exactly this header. anygrest → `401 {"code":"PGRST303","message":"JWT not validated","hint":null}` with **no header** (probes C1, C8, C9, E1, E2).
- `GET /` (OpenAPI), `OPTIONS`, and even unknown routes are authenticated first (`app.use('*')`), so an anonymous browser/discovery call 401s (probes A1b, A1d, E4, E5). PostgREST serves OpenAPI anonymously (role anon).
- 404 for an unknown table happens **after** auth: `PGRST205` for a token holder, `PGRST301` for nobody — same ordering as PostgREST.

### A5 — request context (PostgreSQL)
Recorded for one PATCH (`setconfig-probe.out`):
```
select set_config(?, ?, true), … ×6
  request.jwt.claims = {"sub":"u1","role":"authenticated","email":"…","exp":1700000000}
  request.method = PATCH
  request.path   = /posts?id=eq.1&select=*
  request.headers = {"user-agent":"curl/8","authorization":"Bearer abc.def.ghi","cookie":"sessionId=abc; theme=dark"}
  request.cookies = {"sessionId":"abc","theme":"dark"}
  timezone = Europe/Berlin
set local role "authenticated"
```
PostgREST does the same in **one** `select set_config(...)` that also carries `search_path`, role settings, the `role` GUC, function settings and `app.settings` (`Query.hs:283-308`) — transaction-local and in that order ("role settings before the impersonated role" for `GRANT SET`). anygrest matches the names/values and the transaction-local scope; it additionally sets `search_path` to `"public"` even without `context.schema` (PostgREST always sets it to `db-schemas` too, default `public`, so this is fine) and it sends `timezone` only from `Prefer: timezone` (PostgREST also honours `role`/func timezone settings). `request.jwt.claims` is sent with the `role` claim **after** the `jwt.roles` mapping (`claimsWithRole`), so policies see the DB role, not the raw claim — same as PostgREST.

### A6 — role per engine and what happens when it cannot be assumed
| engine | statement | when role missing | failure surface |
|---|---|---|---|
| postgres | `set local role "<role>"` (transaction-local) | no statement | 22023 → 400 PGRST102; 42501 → 403 "permission denied for table" |
| cockroachdb | same | same | same |
| redshift | `SET SESSION AUTHORIZATION "<role>"` (superuser; **not reverted** by `reset`) | none | driver error → translate |
| mysql/mariadb | **none** (role only in `@jwt_claims`) | n/a | n/a — grants of the pool user apply to every role |
| mssql | `EXECUTE AS USER = N'<role>'` + `REVERT` in `reset` | none | 15517 → `400 PGRST102` with the principal name |
| oracle | `SET ROLE <ROLE>` (upper-cased, plain identifier required) | none | ORA-01924 → 400 PGRST102; ORA-01031 → 403 "permission denied for table" |
| sqlite | **none** | n/a | n/a |

So on **MySQL/MariaDB/SQLite the "role" is decorative**: every token has the connecting user's privileges. That is a documented constraint, but it means the security model on those engines is "one service account, no per-role policy" — the service account must be read-only/least-privilege by construction, and `roles`/`anonymousRole` give no protection.

### A7 — `db-pre-request`
`options.preRequest` runs inside the request transaction **after** the context and **before** the handler, for both `/:table` and `/rpc/:name` (`app.ts:126-152`); errors go through `translateDbError` (so a hook raising `42501` → `403`) — live test `test/integration/live.test.ts:746-776` covers this on PG. Differences: statement `select * from "fn"()` instead of PostgREST's `select "<schema>"."fn"()` (`Query.hs:310-316`); `exec "fn"` on MSSQL and `begin "FN"; end;` on Oracle; **silently skipped** on MySQL/MariaDB/SQLite (`context-probe`: `preRequest='reject_everything'` on SQLite → `200`). `db-pre-request` "applies to RPC" — yes here.

### A8/A9 — CORS, apikey
- OPTIONS `/:table` returns `204` with a fixed `Access-Control-Allow-*` set (`app.ts:300-302`, `594-601`) — but only **after** authentication, so with `jwt.required` (default) the preflight is `401` (probe A1b). Even allowed requests get **no** `Access-Control-Allow-Origin`: the header is only on OPTIONS responses, not on `readResponse`/`mutationResponse` (probe E3: 200 with `Origin` → `access-control-allow-origin: null`). `Vary` never set; no `server-cors-allowed-origins`; no `Access-Control-Max-Age`; the allow-headers list is fixed (`authorization, apikey, content-type, prefer, accept, content-profile, range, x-client-info`), so `x-upsert`, `content-range`, `accept-profile` are missing. PostgREST: `Wai.cors` on every response, reflects requested headers, exposes `Content-Range/Location/…`, `Max-Age 86400` (`Cors.hs`).
- `apikey`: never read. With `required:false` an apikey-only request is anonymous (probe A2b/F1); with the default it is 401 like any token-less call (probe A1c); `Authorization: Bearer <apikey>` **is** verified as a JWT and wrongly signed → 401 (F2). Safe/ignored = same as PostgREST.

### A10/A12/A13 — leaks, SQLite, RPC headers
- Error bodies: see Summary #5. `errorResponse` returns `AnygrestError.toJSON()` and a raw `PGRST500` for anything else; no token is ever echoed (probes C8/C9).
- SQLite: zero context SQL around the query, no transaction (probe `context-probe.out`), `sessionFor('sqlite')` throws by design (`session.ts:92-95`) and `createSession` returns `null` (`app.ts:416-419`), so `handleRequest` runs directly on the pool. Verified there is **no silent per-request filtering** in anygrest (good: it does not attempt its own RLS) — which on SQLite means **no enforcement at all**.
- `response.headers`: `handleRpc` (`app.ts:349-364`) always responds `application/json` and never reads the GUC/HINT PostgREST uses (`Response/GucHeader.hs`).
- Note on probe reading: `roles-probe.out` "rpc GET/POST → 404 PGRST202" on SQLite is expected (function introspection is PostgreSQL-only), not an auth result.

## todo.md corrections

| todo.md claim | verdict |
|---|---|
| "JWT JWKS / key rotation: `secret` or fixed `publicKey` only; `jwt-secret-is-base64`, JWKS fetch/cache missing" | **Accurate** (v12 has no fetch — the JWKS is inline in `jwt-secret`; recommend inline JWKS + base64 + `@file`). Classification "❌" is right. |
| "`db-anon-role` 未設定時の扱い / `PGRST302`: 現状は JWT 無効時 PGRST301 のみ" | **Accurate, and worse than stated**: with `jwt` configured the default is token-required (PGRST301) — backwards vs PostgREST — and a *valid* token without a role claim silently runs as the connecting role (no PGRST302, no anon). Recommend splitting into A2/A2b. |
| "`db-pre-request`: implemented (`options.preRequest`), exceptions via translateDbError, MySQL/MariaDB/SQLite skip" | **Accurate**; add that the statement is `select * from "fn"()` (unqualified, search_path-resolved) vs PostgREST's `select "schema"."fn"()`. |
| "CORS 設定の外部化: `*` 固定, `server-cors-allowed-origins` 相当なし" | **Partial / stale**: the bigger bugs are not configuration — the preflight is 401 when JWT is required, and **no** `Access-Control-Allow-Origin` is sent on actual responses (only on OPTIONS). Also no `Vary`, no `Max-Age`, fixed allow-headers. |
| "認証エラーの本文互換: Supabase クライアント向けに `WWW-Authenticate` ヘッダが無い" | **Accurate**, and the codes are wrong too: PostgREST uses `PGRST301` for invalid tokens and `PGRST302` for anonymous disabled; anygrest uses `PGRST303` for everything and never `302`/`300`. Message text also differs (`JWT not validated` vs `JWT expired` / the JWS error). |
| README "Resolves the role from `jwt-role-claim-key` … falling back to `anonymousRole`" and the SQLite note | Correct as written, but the README does not state that the **default is token-required** (the example passes `required:false`, the option table does not), nor that a missing role means the connecting role. |
| (not in todo.md) secret-less `jwt` trusts tokens | **Missing from todo.md** — add as a P0/P1 security item. |
| (not in todo.md) `response.headers` for RPC | **Missing** from todo.md. |
| (not in todo.md) clock skew 30 s, `aud` array, role JSON path edge cases | Missing; add to P4. |
| `session.ts` header table says MSSQL `sp_set_session_context @read_only = 1` | **Stale comment** — code deliberately does not use read-only (`session.ts:330-335` vs table at `session.ts:16`). |

## Not verifiable here (needs PostgreSQL) — exact probes

Docker is unreachable; the real app cannot even introspect (`pg-real-app-probe.out`: `createAnygrest failed … connect ECONNREFUSED 127.0.0.1:59999`). Run these on `test/integration/docker-compose.yml` (or any PG 12+ with `test/integration/sql/postgres.sql` applied):

1. **Role switch + RLS (the critical one).**
   ```sql
   select current_user, current_setting('role'), current_setting('request.jwt.claims', true),
          current_setting('request.method', true), current_setting('request.path', true),
          current_setting('request.headers', true)::json ->> 'x-probe';
   -- and: select * from api.posts;  -- as web_user must hide user-2 drafts
   ```
   with tokens `{role: web_user, sub: user-1}` (expect own drafts + published), `{role: anon}` (published only), `{sub: user-1}` **without role** and `anonymousRole: 'anon'` configured/unset (expect anon / 401 PGRST302), and `{role: nonexistent}` (expect the 400 PGRST102 that A6 reports). Also check `set_config('role')` is `''` after commit.
2. **Missing role ⇒ pool privileges (A2b).** Set `jwt: { secret, required: false }` **without** `anonymousRole` on the `authenticator` login from `sql/postgres.sql` (`grant web_user to authenticator`), send no token: anygrest runs as `authenticator` (which owns nothing here → 403), whereas **when the login is the owner** (`examples/postgres` uses `postgres`-like setups) the anonymous request reads everything. Probe: `GET /posts` → `200` when the login owns the table; PostgREST would be `401 PGRST302`.
3. **`42501` from a policy** with a valid token: anygrest should return `403 {"code":"42501","message":"permission denied for table"}`; PostgREST returns `403` with PG's `message`, and `401` when the request was anonymous (`Error.hs:509`) — check the anon case differs (blocked by A2b).
4. **`db-pre-request` and the GUC fallback on CockroachDB (A6b).** Configure `preRequest` and a token, run once with a handler error so the retry loop fires, and check the hook's `current_setting('request.headers', true)` inside attempt 2 (expected empty because only `anygrest.*` is written — `retry-guc-probe.out`).
5. **Role settings (A11).** `alter role web_user set statement_timeout = '1ms';` then a slow query as web_user: PostgREST returns `57014` (role setting applied); anygrest should not (no `configRoleSettings`).
6. **`response.headers` (A13).** An RPC function doing `perform set_config('response.headers', '[{"Set-Cookie":"a=b"}]', true)` — PostgREST returns the header; anygrest should not.
7. **MSSQL/Oracle role impersonation:** `EXECUTE AS USER` without `IMPERSONATE` (expect 15517 → currently 400 PGRST102), Oracle `SET ROLE` not granted (ORA-01924 → 400), and whether a failed impersonation leaves the connection impersonated after rollback (reset `REVERT` swallows errors).

## Recommended implementation order

1. **A2** — default to anonymous when no token and `anonymousRole` (or a role claim) exists; only require a token when explicitly asked (`jwt.required === true`). One-line default flip + tests; unblocks every supabase-js flow.
2. **A8** — move authentication after CORS/preflight handling: answer `OPTIONS` before auth, put `Access-Control-Allow-Origin` (+ `Vary: Origin`) on **every** response, add `Max-Age` and `server-cors-allowed-origins`.
3. **A1 + A2b** — never decode-and-trust: throw `PGRST300`-style 500 when `jwt` has no key and a token arrives; when no role resolves and there is no `anonymousRole`, answer `401 PGRST302 + WWW-Authenticate: Bearer` instead of running as the pool role. Then **A4/A4b** (`PGRST301` for invalid, `302` for anonymous-disabled, `300` for no secret, `WWW-Authenticate` on every 401, `Bearer error="invalid_token"` on token failures).
4. **A1b/A1d/A1e** — `jwt-secret-is-base64`/`@file`/inline JWK/JWKS, expose `clockTolerance` (default 30), tighten `aud` (single value, reject arrays or require the expected value).
5. **A2c/A6** — validate the resolved role early (allow-list option; reject `,`/quotes), map role-switch errors to PostgREST statuses with the engine's message.
6. **A12** (document the SQLite contract loudly + consider a `tables` allow-list per role in JS), **A6b/A7** (reset the session instance between retries, qualify the pre-request hook, apply it on MySQL via `CALL` when configured), **A11/A13** (role settings, `response.headers`).
