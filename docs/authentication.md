# JWT claims and request context

With `jwt`, anygrest authenticates exactly like PostgREST v14 and runs each
request as the token's role, with the PostgREST request variables available to
the database inside the request's transaction.

## Token verification

- **Token.** The `Authorization: Bearer` token must be a JWS whose `alg` is in
  the configured allow-list (`HS256/384/512` with `secret`, `RS*`/`ES*` with
  `publicKey`; override with `algorithms`). `alg: none` and unsigned tokens are
  always rejected — the algorithm is never taken from the token header alone.
  A `jwt` without `secret`, `publicKey` or `verifier` verifies nothing: a
  request that *sends* a token gets `500 PGRST300 "Server lacks JWT secret"`.
- **Anonymous access.** A request **without** a token, or with a token that
  has no `role` claim (`jwt-role-claim-key`, default `$.role`), runs as
  `anonymousRole` (`db-anon-role`). Without an `anonymousRole` it gets
  `401 PGRST302 "Anonymous access is disabled"` (`WWW-Authenticate: Bearer`) —
  it never falls back to the connecting role. `jwt.required: false` is
  anygrest's legacy switch: a request that sends *no* token then runs as the
  connecting role when no `anonymousRole` is set (with an `anonymousRole` it
  still runs as that role, as PostgREST does).
- **Invalid tokens are always rejected.** A request that *sends* a token —
  malformed, wrong signature, wrong algorithm, expired, not yet valid, wrong
  `aud` — is `401 PGRST301`/`PGRST303` whatever `jwt.required` says; it is
  never downgraded to `anonymousRole` or to the connecting role. (An empty
  `Authorization: Bearer` is such an invalid token, a decoding error.)
- **Claims.** `exp` / `nbf` / `iat` are numbers with PostgREST's 30 s clock
  skew; `aud` is only enforced when `audience` (`jwt-aud`) is set and accepts a
  string or an array. Failures are `PGRST303` with PostgREST's messages ("JWT
  expired", "JWT not yet valid", "JWT issued at future", "JWT not in
  audience", "The JWT 'exp' claim must be a number", …); token decoding
  failures (`Empty JWT is sent in Authorization header`, `Expected 3 parts in
  JWT; got N`, `No suitable key or wrong key type`, `Wrong or unsupported
  encoding algorithm`) are `PGRST301`. Both carry
  `WWW-Authenticate: Bearer error="invalid_token", error_description="…"`.
- **Roles.** A verified token's `role` claim (or the path in `roleClaimKey`)
  becomes the database role. `roles` is a rename map applied on top of it
  (`{ anon: 'c##anon' }` → `c##anon`); a claim value that is not a key of the
  map is used verbatim, exactly like PostgREST uses the claim. **The token
  issuer therefore chooses the role**: `roles` is not an allow-list, and the
  bounds on what a role may do are its database grants and row-level security
  (see [rls.md](rls.md)).

## Options

```ts
const anygrest = await createAnygrest(database, {
  jwt: {
    secret: process.env.JWT_SECRET,   // or publicKey: '-----BEGIN PUBLIC KEY-----…'
    audience: 'my-api',               // optional jwt-aud
    anonymousRole: 'anon',            // db-anon-role
    roleClaimKey: '$.role',           // jwt-role-claim-key (JSON path: $.a.b, $['x'], $.r[0])
  },
});
```

Always read `secret` from the environment or a secret manager — never hardcode
a default in code. A commit-able placeholder (like the examples' old `potato`)
is public, so anyone can sign a token with `role: 'web_user'` and have it
accepted. If `secret` is `undefined`, a token-bearing request answers
`500 PGRST300 "Server lacks JWT secret"` instead of granting access; that is
also why `required: false` — which lets a request with no token keep the
connecting role when no `anonymousRole` is set — should stay off in production.
It does not relax token checking: a token that is sent is still verified and
rejected with 401 when invalid.

| `JwtOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `secret` | `string` | — | HS* shared secret (`jwt-secret`). Not base64-decoded: pass the raw key. |
| `publicKey` | `string` | — | PEM public key (or JWK / JWKSet) for RS* / ES* tokens. |
| `algorithms` | array of `HS256…ES512` | from key type | Accepted algorithms. |
| `audience` | `string \| string[]` | — | Required `aud` claim (`jwt-aud`). |
| `anonymousRole` | `string` | — | Role for requests without a token or without a `role` claim (`db-anon-role`). Without it a request with no token is `401 PGRST302`. |
| `roles` | `Record<string, string>` | — | Rename map from a token's role claim to the database role (e.g. `{ anon: 'c##anon' }` on Oracle). A transform, not an allow-list: an unmapped claim is used verbatim. |
| `roleClaimKey` | `string` | `'$.role'` | JSON path of the role claim (`jwt-role-claim-key`). |
| `required` | `boolean` | `true` | `false` lets a request with *no* token run as the connecting role when no `anonymousRole` is set (legacy). A token that is sent is always verified (401 when invalid). |
| `verifier` | `JwtVerifier` | — | Custom `{ verify(token): Claims \| null }`. |
| `cacheMaxEntries` | `number` | `0` | Remember verified tokens for the life of the process (`jwt-cache-max-entries`). |

The key set is read once, at construction. `secret` / `publicKey` accept a
shared secret, a PEM public key, a single JWK or a JWKSet, and any key in the
set may verify a token — but a set fetched or changed later needs a new
instance. `jwt-secret-is-base64` is not implemented: if `secret` is not JSON it
is used as the raw HMAC key, so pass the decoded value, not its base64.

## Request context in the database

The role then becomes the `role` the request runs as, and the PostgREST
variables are exposed to the database **inside a transaction**. On PostgreSQL
this is exactly what PostgREST does, so existing policies work unchanged:

```sql
-- available for every request, request-local (becomes '' after commit):
select current_setting('request.jwt.claims', true)::json -> 'email';
select current_setting('request.method', true);
select current_setting('request.path', true);
select current_setting('request.headers', true)::json -> 'user-agent';
select current_setting('request.cookies', true)::json -> 'sessionId';
```

Other engines cannot store arbitrary JSON in session variables, so each gets
the closest equivalent — same values, same request-transaction, read with the
matching helpers (`sql/*.sql`):

| Engine | Read the claims |
| --- | --- |
| MySQL / MariaDB | `select json_extract(@jwt_claims, '$.sub')` or `anygrest_claim('sub')` |
| MSSQL | `select json_value(session_context(N'jwt_claims'), '$.sub')` or `dbo.anygrest_claim('sub')` |
| Oracle | `select json_value(sys_context('anygrest', 'jwt_claims'), '$.sub')` |
| Redshift | `select anygrest_claim('sub')` (temp table `anygrest_ctx`) |
| CockroachDB | `select extensions.anygrest_claim('sub')` |

The helpers live in [`sql/`](../sql): `postgres.sql`, `cockroachdb.sql`,
`mysql.sql`, `mssql.sql`, `oracle.sql`, `redshift.sql`.

## Row-level security

anygrest exposes the role and the claims; the row filter itself is written in
the database. Copy-paste setups per engine — PostgreSQL policies, SQL Server
security policies, Oracle VPD, and the MySQL/MariaDB view fallback, with the
`42501` refusals and pitfalls — are in [rls.md](rls.md).

## Per-engine notes

- Only PostgreSQL holds the claims transaction-locally
  (`set_config(…, true)`). MySQL, MSSQL and Oracle keep them on the
  connection/session, so anygrest clears them before the transaction commits
  and the connection returns to the pool. Enable roles per connection
  (`SET ROLE`) rather than per user where possible. On MySQL/MariaDB the
  token's role is applied with `SET ROLE <role>` (the role must be created
  with `CREATE ROLE` and granted to the login) and reset with `SET ROLE NONE`
  (`SET ROLE DEFAULT` is only a fallback when the server rejects `NONE`);
  the login should hold no grants of its own, because MySQL adds the active
  role's privileges to the login's direct grants. The login also needs
  `SHOW VIEW` on the schema (to connect to it without table access) and a
  default role so introspection sees the tables; see [rls.md](rls.md#mysql--mariadb-no-native-rls).
- Oracle sets the client identifier through `DBMS_SESSION.SET_IDENTIFIER`,
  whose value is capped at 64 bytes. When the trusted package
  (`context.package`) cannot be resolved and the claims exceed that limit, the
  identifier is skipped rather than failing the request — the request still
  runs, but `sys_context('userenv', 'client_identifier')` holds nothing.
- MSSQL impersonates with `EXECUTE AS USER`, which requires `IMPERSONATE` on
  the target user; Oracle `SET ROLE` needs the role granted to the pool user.
  On Oracle the trusted package (`sql/oracle.sql`) is granted `EXECUTE` to
  the application roles and the login only, not `PUBLIC`: EXECUTE on it is the
  ability to write the context the policies read.
- PostgreSQL `sql/postgres.sql` revokes the default `PUBLIC` `EXECUTE` on the
  three helpers it defines (`extensions.anygrest_claims()`,
  `anygrest_claim(text)`, `anygrest_role()`) and grants nothing itself: they
  read the request's JWT claims, so `EXECUTE` (and `USAGE` on the `extensions`
  schema) belongs to the application roles only. Grant them after loading the
  file — the commented example in `sql/postgres.sql` and the PostgreSQL section
  of [rls.md](rls.md#postgresql) show the statements:
  `grant execute on function extensions.anygrest_claim(text) to anon, web_user;`
  (plus `anygrest_claims()` and `anygrest_role()`). Not on every function in
  the shared `extensions` schema. `sql/cockroachdb.sql` and
  `sql/redshift.sql` revoke `PUBLIC` from their helpers the same way.
- Redshift `SET SESSION AUTHORIZATION` requires a superuser; for least
  privilege, grant roles instead.
- SQLite has no variables, so `jwt` only performs authentication there —
  nothing is exposed to SQL.
- Without `jwt` (or with `jwt.required: false` and no token) the requests
  still run in the context transaction with empty claims, and the
  `request.method` / `request.path` / headers / cookies variables are always
  set.
- `preRequest` (`db-pre-request`) is a routine run inside every request's
  transaction **before** the request itself; it sees the request variables and
  may raise an error to reject the request.
- `context` sets per-engine names and extras (`appSettings`, `schema`,
  `extraSearchPath`, `contextTable`, `namespace`, `package`); see
  [options.md](options.md#contextoptions).

## Engine role switch and claims storage

| Engine | Role switch | Claims storage | Notes |
| --- | --- | --- | --- |
| PostgreSQL | `SET LOCAL ROLE` | `set_config('request.jwt.claims', …, true)` | full PostgREST behaviour |
| CockroachDB | `SET LOCAL ROLE` | `set_config(…, true)`, `anygrest.*` fallback | [`sql/cockroachdb.sql`](../sql/cockroachdb.sql) |
| MySQL / MariaDB | `SET ROLE` / `SET ROLE NONE` (8.0 / 10.0.5+) | `SET @jwt_claims = ?` | [`sql/mysql.sql`](../sql/mysql.sql) |
| MSSQL | `EXECUTE AS USER` / `REVERT` | `sp_set_session_context @read_only = 1` | [`sql/mssql.sql`](../sql/mssql.sql) |
| Oracle | `SET ROLE` | `DBMS_SESSION.SET_CONTEXT` | [`sql/oracle.sql`](../sql/oracle.sql) (context must be created by a DBA) |
| Amazon Redshift | `SET SESSION AUTHORIZATION` (superuser) | temp table `anygrest_ctx` | [`sql/redshift.sql`](../sql/redshift.sql) |
| SQLite | — | — | no variables: JWT context is not stored |

## Ready-made auth examples

- [`examples/postgres`](../examples/postgres) — `DATABASE_URL=… JWT_SECRET="$(openssl rand -hex 32)" npm run dev:postgres` (roles, policies and `request.jwt.claims`). `JWT_SECRET` has no default, so the server refuses to start without it.
- [`examples/mysql`](../examples/mysql) — `DATABASE_URL=… JWT_SECRET="$(openssl rand -hex 32)" npm run dev:mysql` (roles, `@jwt_claims` and an ownership view). `JWT_SECRET` has no default, so the server refuses to start without it.
