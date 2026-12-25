# Changelog

All notable changes to this project are documented here. This file starts at
0.3.0; the 0.1.x and 0.2.0 releases predate it.

## 0.8.13 (2026-12-25)

### Fixed

- **Security alerts.** Updated the `examples/express` and `examples/node-http` lockfiles so `hono` resolves to 5.0.5 (GHSA-fchq-xxfc-3c5m, host-header path confusion in the AWS Lambda adapter), and removed the nested quantifiers from the column-size regex in `test/integration/upstream-fixtures.ts` that CodeQL flagged as polynomial/exponential ReDoS.

## 0.8.12 (2026-12-24)

### Fixed

- **Code review findings in writes, reads, RPC types and request parsing.** `Prefer: max-affected` is enforced from parsed preferences (and on inserts, unless `handling=lenient`); composite primary keys are read back and restricted by the full key tuple; bounded mutations on MySQL/MariaDB/MSSQL use the primary-key row selection; `fillPlaceholders` no longer replaces `?` inside SQL literals, E-strings, dollar quotes or the `??` operator; quoted PostgreSQL type names stay case-sensitive in `validatedType`; payload column names are only folded case-insensitively on folding engines; and `upsertWithOnConflict` no longer adds stray binds without a placeholder (`needsKeyFilter`).
- **Non-RETURNING insert read-back.** MySQL `insertId` 0 with a payload-supplied string or numeric key is treated as unset; Oracle/MSSQL result rows are matched back to payload rows by key value; MySQL upsert rows without a reported key fall back to the conflict target; `readReturnedRows` returns an empty result rather than reading the whole table when the supplied keys identify no row.

### Changed

- **Dead code removed.** Unreferenced helpers (`typesEqual`, `quoteOracle`, `scalarRow`, `oneColumn`, `rsResult`, `alignColumns`, `withDefaultLiterals`, `columnList`, `deleteReturning`, `idFilter`) and unused locals were removed.

## 0.8.11 (2026-12-21)

### Changed

- **`anygrest/server` (`serve()`) hardened for public exposure (SECURITY-REVIEW N1).** The `node:http` bridge now streams request bodies through the handler's `maxBodyBytes` limit instead of buffering the whole body first (an oversized upload is refused with `413 PGRST113` without being held in memory), streams responses back, builds the request URL on a fixed local origin (the `Host` header is never used), answers handler errors with an opaque `500 Internal Server Error` (the error is no longer echoed to the client), binds `127.0.0.1` by default (`HOST` overrides it for `npm start`), and applies `headersTimeout` (15 s) and `requestTimeout` (300 s) unless overridden in `ServeOptions`. `limitRequestBody` refuses a stated `Content-Length` over the limit up front, so a host that does not consume the body still cannot make it buffered.

- **`SECURITY-REVIEW.md` re-reviewed (2026-12-21).** Open findings were re-checked against the current code with current line numbers, and a public-exposure re-review added N1–N14 (one HIGH: `serve()`'s node bridge buffers the whole request body; five MEDIUM: MSSQL EXPLAIN connection state and binding inlining, custom routes under `readOnly`, CSV formula prefixes, per-request JWKS parsing, CORS `*` with credentials) plus a priority list.

- **Repository cleanup.** Removed leftover working files and superseded maintainer notes: `.cm.txt`, `.commitmsg.txt`, `docs/development/todo.md`, `docs/development/rpc-handover.md`, `docs/development/requirements.md`, the committed spec-run logs under `docs/development/spec-runs/` (logs are now git-ignored and written locally by `run-spec.ps1`), and the implemented design memo at the end of `docs/README.md`.

- **Aggregates (`dbAggregates`) and EXPLAIN plans (`dbPlanEnabled`) are off unless enabled.** The defaults were already off; an aggregate in a read's `select` (top-level, embedded, spread or shorthand `count`) is now refused by the query parser with `400 PGRST123` before any filter or column is validated, and the same refusal applies to a routine result's `select` on `/rpc/:name` (`callFunction` treats an unset `dbAggregates` as off). `dbPlanEnabled` stays opt-in as well (`406 PGRST107` when off).
- **The examples are written like an npm install.** Every example imports from the `anygrest` package (`import { createAnygrest, connectDatabase } from 'anygrest'`) instead of `../../src/…`; their `package.json` points the dependency at this repository (`"anygrest": "file:../.."`). `examples/deno/deno.json` no longer maps `anygrest` to `src/app.ts`, and `examples/{postgres,mysql,postgrest-spec,deno}` gained a `package.json`.
- **The examples serve `/rest/v1` through `pathPrefix: ['rest', 'v1']`** instead of mounting under `/api` and stripping the prefix (Next.js moved from `app/api/anygrest/[[...path]]` to `app/rest/v1/[[...path]]`). The example test scripts, `test/adapters.test.ts`, `test/frameworks.test.ts` and `test/supabase-js.test.ts` use the same prefix; `examples/_shared/mount.ts` remains for mounting under a foreign prefix.

## 0.8.10 (2026-12-20)

### Fixed

- **`@hono/node-server` was still a runtime dependency in 0.8.9.** It is removed from `dependencies` again (it stays a devDependency for the Docker launcher and examples); the npm package's only runtime dependency is `knex`.

## 0.8.9 (2026-12-20)

### Changed

- **The Docker launcher lives in `docker/`.** `src/server.ts` and `src/server-env.ts` moved to `docker/server.ts` and `docker/server-env.ts`; the npm package has no `server.ts`, no Hono dependency, and no `parse*` exports. The Dockerfile compiles `docker/server.ts` against Hono's `@hono/node-server` (installed only in the image build) and runs `node docker/server.js`.
- **`npm start` / `npm run dev` now run `src/server-node.ts`** (the `node:http` server, no Hono), which reads the same environment variables and seeds the demo SQLite database. `@hono/node-server` is no longer a devDependency.

## 0.8.8 (2026-12-20)

### Changed

- **`@hono/node-server` is no longer a runtime dependency.** `anygrest/server` (`src/server-node.ts`) now exports a small `serve({ fetch, port, hostname })` built on `node:http`, used by `npm start` / Docker and exported for hosts (README and docs examples import `serve` from `anygrest/server`). `@hono/node-server` stays a devDependency for the tests and framework examples.

## 0.8.7 (2026-12-20)

### Features

- **`hooks.beforeRead`**: runs on table requests (reads and writes) after the query is parsed and the JWT verified; returns `{ column, value }[]` filters that are ANDed onto the query's `WHERE` clause (schema-validated: `PGRST100`/`PGRST204`). Applies to `count`, paging, embeds and `PATCH`/`DELETE` row selection. Exports the `HookFilter` type.

### Documentation

- Dropped the SQLite section from `docs/rls.md`.
- Documented `beforeRead` in `docs/extensions/hooks.md`.

## 0.8.6 (2026-12-20)

### Features

- **Query plans (Explain).** `Accept: application/vnd.pgrst.plan` is served on every engine (PostgreSQL, CockroachDB, MySQL/MariaDB, MSSQL, Oracle, SQLite); `dbPlanEnabled` defaults to `false`.

### Removed

- **Amazon Redshift support removed** (dialect, session, explainer, `sql/redshift.sql`, `contextTable` option, tests and docs).

### Documentation

- Regenerated `docs/compatibility.md`.

## 0.8.5 (2026-12-20)

### Features

- **Docker image.** `Dockerfile` (Node 26 Alpine, multi-stage, non-root user),
  `.dockerignore`, `docker/README.md` and a Docker Hub publish workflow
  (`v*` tags and manual dispatch). `docs/getting-started-docker.md` walks
  through the image, and `yukiosaka/anygrest` is published on Docker Hub.
- **Every `createAnygrest` option is configurable through environment
  variables** in the launcher (`src/server.ts`): `parseServerOptions` maps
  JWT, CORS, OpenAPI, schema cache, logging, transaction, path prefix and the
  other options; `HOST` sets the bind address. The full table is in
  `docs/getting-started.md`.
- **`openapi` now defaults to `false`** (`GET /` is opt-in with `openapi: true`).

### Examples

- Hardened the framework examples: CORS restricted to `http://localhost:3000`,
  `JWT_SECRET` required, no `anonymousRole` (tokenless requests are `401
  PGRST302`), and `schemaCache`/`openapi: false`/`required: false` removed.
- Examples are PostgreSQL-first and no longer depend on `createDemoAnygrest` /
  `seedDemo`; the Lambda example uses a single top-level `await`.

### Tests

- Adapter and framework tests send HS256 tokens, default `DATABASE_URL` and
  `JWT_SECRET`, and CI starts PostgreSQL with `examples/postgres/schema.sql`.
## 0.8.4 (2026-12-19)

### Security

- **The generated OpenAPI document is cached.** `GET /` and `openapiAsync()`
  no longer rebuild the document (and run the privilege/comment queries) on
  every request: the serialized document is cached per schema-cache content
  digest, `openApiMode` and role, so a `follow-privileges` document is never
  shared across roles. `await anygrest.reload()` clears the cache. The new
  `openApiCacheMaxEntries` option bounds the cache (default `32`, `0`
  disables it), and `anygrest.openapiCacheSize` reports the entries held.

### Documentation

- `docs/openapi.md`: the document cache and its options.

## 0.8.3 (2026-12-19)

### Security

- **`matchesPattern` is linear-time.** `like`/`ilike` use a two-pointer glob
  matcher and `match`/`imatch` a Thompson NFA instead of a JS `RegExp`, so a
  user-supplied pattern can no longer stall the event loop with catastrophic
  backtracking. Back-references and look-around are treated as "no match";
  a pattern with a syntax error still fails open as before.
- **Embed negation no longer builds a `RegExp`.** `wholeEmbedTerms` finds
  negated terms with a literal scan, so an embed alias cannot drive
  backtracking or throw a `SyntaxError`.
- **Hidden tables are unreachable through view-based embeds.** View relations
  are built only between exposed tables; an embed that resolves to a table
  outside `options.tables` is rejected.
- **Session state is per attempt.** `withRequestContext` creates a
  `SessionTracker` for each attempt and passes it through `apply`/`reset`/
  `dirty`, so concurrent requests on one `DialectSession` no longer share
  role/claim flags (MySQL, MSSQL, Oracle, Redshift).
- **Schema-cache snapshots carry a SHA-256 checksum** (format version 2,
  canonical JSON). A missing or mismatched digest makes the snapshot unusable
  and the app falls back to introspection.
- **`maxRows` (`db-max-rows`) applies to `/rpc` reads**, combined with any
  `limit` as `min(limit, maxRows)`.
- **Inserts are written in chunks.** The new `maxInsertRows` option caps the
  rows one insert statement carries (unset: one statement, bounded by the
  65535 bound-parameter limit on PostgreSQL/SQLite). Shape groups are ordered
  in O(n log n) instead of O(n²), and every chunk runs in the request's single
  transaction. Oracle still writes one statement per row.
- **Responses default to `Cache-Control: no-store`** unless they set their own
  (a `response.headers` GUC or a routine's header still wins). The new
  `cacheControl` option replaces the value (`'private, max-age=60'`) or
  disables it (`null`, the PostgREST behaviour).
- **`OPTIONS` / preflight CORS and `Allow` are scoped.** The
  `Access-Control-Allow-Origin: *` is sent only when the request carries an
  `Origin`, and a configured `cors.allowedOrigins` policy replaces it (an
  unlisted origin gets no CORS headers). A preflight advertises `Allow` only
  for a known table; an unknown table or deeper path gets none. `/rpc/:name`
  keeps its routine's `Allow`.

### Documentation

- `SECURITY-REVIEW.md`: the 2026-12-19 static security review (43 findings,
  HIGH/MEDIUM/LOW) and the remediation status of the fixed items.

## 0.8.2 (2026-12-19)

### Security

- **`clientErrorVerbosity` now defaults to `minimal`.** Error bodies carry
  only `code` and `message` unless the operator opts into `normal`/`verbose`
  (which add `details` and `hint`); a default `verbose` body could surface
  PostgreSQL `DETAIL`/`HINT` text and connection details. This differs from
  PostgREST, whose default is `verbose`. Set `clientErrorVerbosity: 'verbose'`
  to restore the previous shape.
- **Access log line injection (CWE-117).** `apacheLogLine` now escapes control
  characters in the path, Referer, User-Agent, role and (with `trusted-proxy`)
  the forwarded client address; a bare CR/LF in a request could previously
  forge a second log line.
- **Example servers listen on `127.0.0.1` by default** (fastify, express,
  node:http, hono, bun); Node's bare `listen(port)` bound every interface. Set
  `HOST=0.0.0.0` to expose one.
- **MySQL/MariaDB `ssl=verify-ca` / `ssl=verify-full`** URL modes verify the
  server certificate (`rejectUnauthorized: true`); `ssl=require`/`true` keeps
  the encrypt-without-verify (`sslmode=require`) behaviour. TLS defaults for
  the URL forms are documented in `docs/getting-started.md`.

## 0.8.1 (2026-12-19)

### Added

- **Request body size limit (`maxBodyBytes`, 10 MiB by default).** Every
  request body is bounded — table writes (JSON, CSV, form-urlencoded),
  `/rpc/<name>` (JSON, form, bare text, `application/octet-stream`) and the
  `Request` a `beforeRequest` hook or a custom route receives. A
  `Content-Length` over the limit is refused before the body is read; a body
  without one (chunked) is read up to the limit and no further. Either way the
  answer is `413 PGRST113 "Request body is too large"`. Set `maxBodyBytes` to
  a byte count, or `0` / `Infinity` to disable it (the dev server reads
  `MAX_BODY_BYTES`). Previously `request.text()` / `request.arrayBuffer()`
  materialised an unbounded body, so a few anonymous chunked uploads could
  exhaust the process. Documented in `docs/options.md` and `docs/errors.md`.

- **Row-level security guide per engine (`docs/rls.md`).** A setup guide with
  copy-paste examples for the same rule on every engine: PostgreSQL
  (`CREATE POLICY`), SQL Server (security policy: FILTER + BLOCK predicates
  over `SESSION_CONTEXT`), Oracle (VPD / `DBMS_RLS` with two policies and
  `update_check`), MySQL/MariaDB (claims-reading view with `WITH CHECK
  OPTION` + grants), SQLite (view over an application-defined function +
  `INSTEAD OF` triggers) and CockroachDB. Linked from the docs index and from
  `docs/authentication.md`.

### Changed

- **Security: configured schema names are bound in introspection SQL, and Oracle
  identifier names are validated.** The PostgreSQL view key dependency and
  media handler catalog queries no longer splice `schema` / `extraSearchPath`
  into SQL text (previously escaped only by doubling `'`); the names are bound
  as parameters, so a configured schema holding a quote or any other valid
  identifier character is safe and mixed-case/quoted PostgreSQL schema names
  keep working. On Oracle, where an identifier cannot be bound, `schema`,
  `extraSearchPath` entries, `context.namespace` and `context.package` must be
  plain identifiers (`[A-Za-z_$][A-Za-z0-9_$]*`): a value such as `api'; DROP
  TABLE x; --` fails `createAnygrest` (or the `OracleSession` constructor) with
  `invalid Oracle … name` instead of reaching `ALTER SESSION SET
  CURRENT_SCHEMA` or `BEGIN <package>.set_value(...)`. The Redshift
  `context.contextTable` is now quoted as a single identifier. Documented in
  `docs/options.md`.

- **Security: `jwt.required: false` no longer turns an invalid token into an
  anonymous or connecting-role request.** A request that sends a token which
  is malformed, signed with the wrong key, expired, not yet valid or outside
  the configured `audience` is now always `401 PGRST301`/`PGRST303`; a `jwt`
  without a key answers `500 PGRST300` to any token (previously `required:
  false` with no key let `Authorization: Bearer x` pass as the anonymous role).
  `required: false` only affects a request with *no* token: it runs as
  `anonymousRole` when set, otherwise as the connecting role (with or without a
  key). This matches PostgREST, where an invalid token is rejected even with
  `db-anon-role` set. Documented in `docs/authentication.md`.

- **Security: `jwt.roles` is documented as a rename map, not an allow-list.**
  A verified token's role claim is renamed through `roles` when it is a key
  and used verbatim otherwise, as PostgREST uses the claim; the token issuer
  chooses the role and the database grants / row-level security bound it.
  TypeScript hooks now see the mapped role (`context.role`) even before the
  transaction captures it.

- **Security: `response.headers` GUC entries and CORS header reflection are
  validated.** A `response.headers` document is now checked before it is
  merged into the response: a header name that is not an RFC 9110 token, a
  value carrying a control character (CR, LF, NUL, DEL, C1) or a header the
  HTTP layer owns (`content-length`, `transfer-encoding`, `connection`,
  `keep-alive`, `upgrade`, `te`, `trailer(s)`, `proxy-*`, `x-accel-*`,
  `x-sendfile`, `content-security-policy*`) is refused with the existing
  `500 PGRST111` instead of raising an undici `TypeError` (an opaque 500) or
  injecting hop-by-hop/redirect headers. Legitimate overrides (`Content-Type`,
  custom `X-...`, `Cache-Control`, `Set-Cookie`, …) still apply. A preflight's
  `Access-Control-Request-Headers` list is now filtered to valid header-name
  tokens before it is reflected into `Access-Control-Allow-Headers`. The
  `server-trace-header` name must be a token and its echoed value is checked
  before it is set.

- **`@hono/node-server` is a runtime dependency.** `src/server.ts` imports
  it statically and the package exports `./server` (`dist/src/server.js`,
  also what `npm start` runs), so listing it under `devDependencies` left
  published installs unable to resolve it (`ERR_MODULE_NOT_FOUND`).
  `npm install anygrest knex pg` now suffices; the README and
  `docs/getting-started.md` drop the explicit `@hono/node-server` install.

- **`overrides.sqlite3.tar` pinned to the exact `8.1.2`** (was `^8.0.0`) in
  `package.json` and the example manifests, so reinstalls do not silently
  upgrade the sqlite3 transitive `tar`; `CONTRIBUTING.md` updated to match.

- **Security: narrower SQL helper grants in `sql/postgres.sql` and
  `sql/oracle.sql`.**
  - `sql/postgres.sql` grants `EXECUTE` on the three helpers it defines
    (`extensions.anygrest_claims()`, `anygrest_claim(text)`,
    `anygrest_role()`) instead of `all functions in schema extensions`, which
    also exposed (and on a re-run revoked from `PUBLIC`) unrelated functions
    in the shared schema.
  - `sql/oracle.sql` no longer grants `EXECUTE` on the trusted package
    `anygrest_ctx` to `PUBLIC`: EXECUTE on the package is the ability to
    write the `anygrest` context the VPD policies read, so any database user
    could overwrite the claims of its own session. Grant it to the anygrest
    login and the roles it switches to (the integration fixture grants it to
    `web_user` and `anon`). `docs/rls.md` and `docs/authentication.md`
    document the setup.

- **Integration fixtures: MSSQL runs as a non-sysadmin login.** The SQL Server
  integration test logged in as `sa` (a sysadmin, which bypasses the security
  policy). `test/integration/sql/mssql.sql` now creates an `authenticator`
  login (`IMPERSONATE` on `web_user`/`anon`, `db_datareader`, `CREATE TABLE`
  for the cross-spec fixture) and `setup.ts` connects as it; the cross-spec
  MSSQL block grants its tables to `web_user`.

- **Security: a JSON body object shaped like an expression default is no
  longer rendered as SQL.** The write path treats a value as a raw SQL
  expression only when it was produced by the server from a column's database
  `DEFAULT` (`plannedDefault`); previously the check was only the object's
  shape (`{ sql: string }`), so a client sending
  `{"col":{"sql":"pg_sleep(10)"}}` in a `PATCH` with `Prefer: missing=default`
  on a column with a default could get the string inlined into the
  `UPDATE`/`INSERT` statement. Server-side default expressions are now
  branded (identity-checked, not shape-checked). Also fixes the `true`/`false`
  literal regex used for defaults (`/^true|false$/i` matched any string
  starting with `true` or ending with `false`).

- **Redshift / SQL Server: a role switch that cannot be reverted discards
  the connection.** Redshift's `SET SESSION AUTHORIZATION` now has a `reset`
  (`RESET SESSION AUTHORIZATION`); SQL Server impersonation (`EXECUTE AS
  USER`) is always reverted, and a failed `REVERT`/`sp_set_session_context`
  clear is reported. When `session.reset` fails (or a commit fails after a
  successful switch), `withRequestContext` marks the connection disposed
  (`__knex__disposed`, checked by the pool's `validate`) and does not hand it
  to the next request, instead of swallowing the error and returning an
  impersonated connection to the pool. The same retry-and-discard rule applies
  to MySQL/MariaDB (`SET ROLE NONE`).

- **Live integration suite: row-level security per engine.** The live suite
  (`test/integration/live.test.ts`) now has an `RLS` section for every
  engine, and the fixtures enforce the same predicate natively where the
  engine can: published rows or the claims `sub`'s own are visible, and only
  the `sub`'s own rows are writable (`42501` on a refused insert, silently no
  rows on another user's update/delete).
  - **PostgreSQL** — `CREATE POLICY` + `SET LOCAL ROLE` (`anon` reads
    published rows or its own rows through the `FOR ALL` write policy;
    `web_user` reads published rows and its own drafts).
  - **SQL Server** — a security policy on `dbo.posts`: a `FILTER` predicate
    (`published = 1 or owner = claims.sub`) and three `BLOCK` predicates
    (`AFTER INSERT`, `AFTER UPDATE`, `BEFORE DELETE`: `owner = claims.sub`),
    reading the claims from `SESSION_CONTEXT`. anygrest's `EXECUTE AS USER`
    makes the policy apply for the non-sysadmin `authenticator` login the
    suite uses (a sysadmin such as `sa` bypasses it). A block predicate
    violation (error 33504) now maps to `42501`.
  - **Oracle** — Virtual Private Database (`DBMS_RLS`): a read policy
    (`posts_rls_read`) and a write policy (`posts_rls_write` with
    `update_check => true`) on `app.posts`, reading the claims from the
    `anygrest` context through `SYS_CONTEXT`. A `WITH CHECK` violation
    (ORA-28115) now maps to `42501`.
  - **MySQL, MariaDB** — no row policy; the fixture provides a `posts_scoped`
    view that applies the same predicate to the request claims through
    `anygrest_claim`, and the tests show the scope covers reads only.
  - **CockroachDB** — neither, and the suite records that.

  The SQL Server and Oracle fixtures drop the old `posts_visible` /
  `posts_scoped` views in favour of the native policies.

- **MySQL/MariaDB: the JWT `role` claim now switches the session role.**
  `MysqlSession` sets `SET ROLE <role>` after the request variables, from the
  token's `role` claim, and resets it with `SET ROLE NONE` (falling back to
  `SET ROLE DEFAULT` if the server rejects `NONE`) before the connection is
  released or rolled back — previously the claim was only stored in
  `@jwt_claims`, so every MySQL/MariaDB request ran with the connecting user's
  own privileges whatever role the token named. The role must exist and be
  granted to the login (`CREATE ROLE <role>; GRANT ... TO <role>; GRANT <role>
  TO '<login>'@'%'`), and the login should hold no grants of its own: MySQL
  adds the active role's privileges to direct grants, so isolation needs a
  role-less login (the `examples/mysql` schema and the integration fixtures
  now log in as `authenticator` and grant on the roles). The role name is
  validated as a plain identifier and backquoted; an invalid name fails the
  request rather than being interpolated. `docs/authentication.md`,
  `docs/rls.md` and `sql/mysql.sql` document the setup; the fixtures also
  grant `SHOW_ROUTINE` to the roles on MySQL 8.0.20+, because its
  `information_schema.ROUTINES` only lists routines with direct `EXECUTE` or
  that privilege.

- **Documentation structure.** The README is now a short entry point with a
  document index; the guides moved to `docs/` (`getting-started.md`,
  `options.md`, `querying.md`, `authentication.md`, `deployment.md`,
  `errors.md`, `openapi.md`, `postgrest-differences.md`) and the two
  anygrest extensions to `docs/extensions/` (`schema-cache.md`, `hooks.md`).
  Developer material moved to `docs/development/` (feature status, spec runs,
  measurements, handover notes, requirements, todo), and the test/CI/release
  notes to `CONTRIBUTING.md`. The feature matrix no longer lives in the README;
  see `docs/compatibility.md`. `compat:doc` and `spec:cross` now write their
  outputs to `docs/development/`.

## 0.8.0

### Added

- **Lifecycle hooks and custom routes (anygrest extension).** `hooks`:
  `beforeRequest`, `afterRead`, `beforeWrite`, `afterWrite`, `afterResponse`
  run your TypeScript around a request (validation, masking, audit, rate
  limits) — `afterRead`/`beforeWrite`/`afterWrite` inside the request's
  transaction. `routes` adds your own `'<METHOD> <path>'` endpoints beside
  the generated API, sharing CORS, profiles, JWT and error handling. Exports
  `hookError`, `Hooks`, `HookContext`, `WritePayload`, `Routes` and the
  route helpers.

- **`schemaCache` option: save and load the introspection result.** An anygrest
  extension with no PostgREST counterpart. `schemaCache: { path, save: true }`
  writes the introspected schema (tables, columns, keys, relations, functions,
  representations) to a JSON snapshot at startup; `schemaCache: { path,
  load: true }` serves requests from that file without introspecting the
  database. A missing or unusable snapshot (other dialect, `formatVersion`,
  anygrest version or schema) logs the reason to stderr and falls back to
  introspection for that schema. `reload()` always introspects.
  `path` accepts a `URL` (`new URL('./schema-cache.json', import.meta.url)`);
  `bundled: true` finds `schemaCache.json` / `schema-cache.json` beside the
  module that calls `createAnygrest`. The document holds one snapshot per
  served schema (`schemas[]`), so `schemas: ['a', 'b']` loads from a single
  file; the first single-schema format is still accepted.
  `serializeSchemaCache`, `deserializeSchemaCache`, `serializeSchemaCaches`,
  `deserializeSchemaCaches` and `snapshotEntries` are exported alongside
  `SchemaCacheSnapshot` and `SchemaCacheSnapshotDocument`.

## 0.7.0

### Breaking

- **The `like(anyof)` / `like(allof)` / `ilike(anyof)` / `ilike(allof)`
  pattern lists are removed**, along with the dotted `like.anyof.{…}` spelling.
  They were an anygrest-only extension with no PostgREST counterpart;
  PostgREST's own `(any)` / `(all)` quantifiers (`like(any).{…}`, what
  postgrest-js's `.likeAnyOf()` sends) are unchanged. The removed spellings
  now fail as unknown operators with `400 PGRST100`; the dotted form is read
  as the literal `like` pattern `anyof.{…}`, as upstream does.

### Fixes

- **`?columns=` accepts quoted CSV fields** (`?columns="id","name"`, what
  postgrest-js sends for a bulk insert); `""` is a literal quote.
- **Oracle derived tables alias without `AS`** (`ORA-03048`), fixing embeds
  with limit / order.
- **Oracle long claim sets fall back to no SQL-visible claims** when
  `DBMS_SESSION.SET_IDENTIFIER` hits its 64-byte limit (`ORA-28264`); the
  request still runs.

### Tests

- **`test/supabase-js-engines.test.ts`**: the official
  `@supabase/supabase-js` client driven across PostgreSQL, MySQL, SQL Server
  and Oracle (select, embeds, filters, ordering, paging, single/maybeSingle,
  counts, csv, insert/update/upsert/delete, error codes, rpc).
- **`test/supabase-js-coverage.test.ts`**: a branch-coverage sweep calling
  every postgrest-js client surface once per engine (filters, transforms,
  mutations, rpc modes, schema / OpenAPI spec).

### Docs

- **README refreshed** against current behaviour: Swagger 2.0 (not OpenAPI
  3.0), the full options list, `match` / `imatch` on every engine, OpenAPI
  comments and `/rpc/<name>` paths, `max-affected` / `handling=strict`,
  Oracle claim notes, and the compatibility matrix.
- **Compatibility matrix adds `explain` / `explain analyze`** under a new
  **Explain** group: `no` on every engine because
  `application/vnd.pgrst.plan` is not implemented (`406 PGRST107`, before any
  SQL runs). `PGRST107` now renders as "media type not offered (PGRST107)" in
  the reasons table.

## 0.6.2

No public API change. Another pass of fixture-derived conformance on MySQL,
MSSQL and Oracle: the write, range and singular families were re-run and their
fixture gaps fixed.

| Spec | Examples | MySQL | MSSQL | Oracle |
| :--- | ---: | ---: | ---: | ---: |
| `InsertSpec` | 148 | 84 | 84 | 92 (100) |
| `UpdateSpec` | 108 | 38 | 34 | 34 (38) |
| `UpsertSpec` | 90 | 8 (20) | 8 (20) | 10 (20) |
| `DeleteSpec` | 28 | 4 | 4 | 4 |
| `RangeSpec` | 86 | 30 | 30 | 34 (42) |
| `SingularSpec` | 56 | 14 | 16 | 15 (16) |
| `AggregateFunctionsSpec` | 82 | 38 | 34 | 28 |

### Fixes

- **Surrogate-key `missing=default` upserts.** A row that omits a generated key
  has no target value to match or read back. On MSSQL and Oracle it is now a
  plain insert (its key returned by `OUTPUT` / a PL/SQL block) while rows that
  carry the targets still go through `MERGE`; the lookup rows use the payload
  before defaults are resolved, and the `MERGE` `ON` clause no longer binds a
  column the source lacks. On MySQL the statement's `insertId` supplies the
  generated key. `targetsExisting` probes per row instead of abandoning the
  whole set when one row omits a target.
- **`ignore-duplicates` on `MERGE`** omits the matched branch for any payload,
  not only for a key-only one.
- **`?columns=` with folded names.** The written columns were compared exactly,
  so an Oracle payload (`id`, `name`) against catalogue names (`ID`, `NAME`)
  was filtered out and every column took a default; the comparison is now
  case-insensitive.
- **Oracle `menagerie` fixture.** Reserved quoted column names (`"integer"`,
  `"varchar"`, `"date"`) are upper-cased in the converted fixture, matching
  Oracle's own folding of the identifier.
- **HTML form bodies.** An `application/x-www-form-urlencoded` body's text
  values are read by column type (`"true"`/`"false"`, numeric text) on the
  engines without PostgreSQL's implicit text coercion.
- **PATCH moving the primary key.** On engines without `RETURNING` the
  representation is read back by the new key, not the old one.
- **Singular `406`** is answered as `application/json` whatever the accepted
  media type.
- **Oracle JSON columns** use Oracle's `json` type and bind the document's text.
- **MERGE upsert representation** reads back by the conflict target and skips
  `ignore-duplicates` rows that matched beforehand.

## 0.6.1

No public API change. The work is PostgREST conformance on the non-PostgreSQL
engines: the upstream Haskell spec suite (QuerySpec, 430 examples) is now run
against MySQL, MariaDB, SQL Server and Oracle as well as PostgreSQL, and the
failures it exposed were fixed.

### QuerySpec on the other engines

Measured with the fixture converted from upstream's `schema.sql`/`data.sql`,
reloaded from scratch before each run, with `db-tx-rollback-all` on:

| Engine | 0.6.0 | Now |
| :--- | ---: | ---: |
| MySQL | 196 | **156** |
| SQL Server | 266 | **166** |
| Oracle | 276 | **170** |

The remaining failures are mostly PostgreSQL-only features (full-text search
on `tsvector`, domain-based data representations, array operators and the
`any`/`all` quantifiers, `file_fdw` foreign tables) and error text that names
the PostgreSQL schema (`test`) where the engine names its own.

### Fixes

- **View key dependencies on Oracle, SQL Server and MySQL.** A view's primary
  and foreign keys are read from the catalogue (`ALL_VIEWS` + constraints, or
  `information_schema`/`sys`), and the view's definition is parsed the way
  upstream's `allViewsKeyDependencies` does, so embeds over views resolve.
- **Partitioned tables.** A partition child is no longer exposed as a table
  (PostgREST leaves partitions out of its schema cache), and
  `alter table … add column … references …` becomes a named table-level
  foreign key, which MySQL honours.
- **`isdistinct`** is spelled natively where `IS DISTINCT FROM` does not exist
  (`NOT (a <=> ?)` on MySQL/MariaDB, `DECODE(a, ?, 0, 1) = 1` on Oracle).
- **`like` on MySQL/MariaDB** compares case-sensitively (`LIKE BINARY`), as
  PostgreSQL and the case-sensitive collation on SQL Server already do.
- **MySQL `lower_case_table_names = 0`** keeps its identifier case, and a
  dotted name (`:arr->ow::cast`) is quoted through the client rather than the
  query compiler.
- **`*` expansion** keeps the selected order and aliased fields.
- **Booleans** are serialized as `true`/`false` on the engines that declare one
  as a number (`tinyint(1)`, `number(1)`), not left as `1`/`0`; SQL Server's
  `bigint`/`decimal` text results become JSON numbers.
- **Ordering by a related column with nulls first/last** is emulated where the
  engine has no native nulls ordering (SQL Server).
- **`cs`/`cd`/`ov`/`sl`/`sr`/`nx`/`adj`** are refused by name on SQL Server,
  as they already were on MySQL/MariaDB/Oracle; MariaDB no longer emits
  PostgreSQL's `to_jsonb`; CockroachDB's `count=planned` no longer 500s.
- **Connections.** A `sqlserver://` URL is parsed into the `tedious` config
  shape, and MySQL/MariaDB return `DECIMAL`/`NUMERIC` as JSON numbers.
- **Fixture conversion** (`test/integration/upstream-fixtures.ts`) loads
  most of upstream's fixture into every engine: array columns are cut from
  rows, partition tables and CTAS tables are created, identifier case and
  Oracle's plain/mixed-case quoting are preserved.

### Tooling

- `test/postgrest-spec/` runs the upstream spec suite against every engine
  (`run-spec.ps1`, `serve-spec.ps1`, `reload-fixtures.ps1`), and the run logs
  are kept under `docs/spec-runs/`.
- `docs/postgrest-spec-runs.md` records the per-engine runs and the remaining
  failures by cause; `docs/compatibility.md` is generated by `compat:probe`
  and `compat:doc` over all six engines.

## 0.6.0

No public API change. The work is PostgREST v17 conformance, measured against
upstream's own Haskell spec suite (`PGRST_TEST_REMOTE` against a local server on
the suite's fixtures, reloaded before each spec).

### Settings

Four PostgREST v17 settings that had no equivalent are now supported.

- **`schemas: ['a', 'b']` serves several schemas from one instance**
  (`db-schemas`). `Accept-Profile` picks the schema to read and
  `Content-Profile` the one to write, as PostgREST does; the answer carries the
  chosen schema in `Content-Profile`. A name that is not served is
  `406 PGRST106`, and leaving the header off selects the first schema. Each
  schema gets its own introspected cache, and the request runs with that
  schema on its `search_path`, so unqualified names resolve per request.
- **`readOnly: true` refuses writes** (`db-read-only`) with `405 PGRST117` and
  an `Allow` list of `OPTIONS,GET,HEAD`. Like upstream it is an HTTP-level
  guard, not a grant: a `GET` that calls a `STABLE` routine which writes still
  writes.
- **`trustForwardedFor: true` puts the caller address in `x-real-ip`**
  (`request.headers`), derived from the leftmost `X-Forwarded-For` entry, as
  PostgREST's `setClientIp` does. It stays off by default because trusting the
  header from an untrusted peer lets a client forge its own address.
- **`Prefer: params=single-object`** passes a JSON body as the single argument
  of a routine that declares exactly one parameter, instead of naming the keys.

### Relationship model

A relationship is now modelled as the two rows PostgREST keeps
(`f4c07d6`, `2ef70dd`), replacing a single merged row. Nearly every embed bug
below followed from that one change.

- **Self references** name their two directions the way `findRel` does: the
  many-to-one row after the key column, the one-to-many row after the table.
  Which row an embed means is read off the written name, not off list order or
  an alias.
- **Many-to-many** pairs get a row of their own on every table they reach, and
  render as *many* whichever end they are read from.
- **Composite keys** keep every column in their identity, and a view row is
  derived from the base key.
- **Views** are no longer included in the table they were derived from.
- **A junction hint** matches on the junction alone.

### PostgREST conformance

| Spec | Examples | 0.5.0 | Now | Upstream |
| :--- | ---: | ---: | ---: | ---: |
| `RpcSpec` | 306 | 66 | **2** | 5 |
| `InsertSpec` | 148 | 46 | **2** | 43 |
| `AndOrParamsSpec` | 82 | 17 | **2** | 15 |
| `RangeSpec` | 86 | 2 | **2** | 6 |
| `ComputedRelsSpec` | 28 | — | **2** | 8 |
| `QueryLimitedSpec` | — | — | **2** | 4 |
| `DeleteSpec` | — | — | **0** | — |

`RpcSpec`'s two remaining failures are `temp_file_limit`, which fails on
upstream PostgREST too on the same host (PostgreSQL 16.4 does not quote
`temp_file_limit`). The two `RpcSpec` cases anygrest still fails are therefore a
subset of upstream's five, so its **substantive gap is 0**.

Measured failure sets are compared by case name with `comm`, never by failure
count. A lower count can hide a real gap behind the suite's own
environment-dependent failures, and a higher count can be a measurement
mistake: `QueryLimitedSpec` reports 18 failures against a server without
`db-max-rows`, which is the wrong server for that spec, not a defect.

### Fixes

- a `RETURNS TABLE` routine's columns were not read (`1fe6333`)
- a quoted parameter (`"fullName"`) was folded to lower case in the column, the
  call and the result keys, so a JSON body reached it empty
- `Perhaps you meant …` used a longest-common-substring ratio instead of
  `Data.FuzzySet`'s bigram/trigram cosine similarity plus Levenshtein, so
  hints went missing; `noRpcError` also ignored the candidate set it was given
- `SchemaCache.hs`'s `callable` test was missing
- enum, domain and composite arguments were refused, because `format_type()`
  qualifies every type outside `pg_catalog` (`test.enum_menagerie_type`)
- a positional call cast only its array argument (`?::text[]`) instead of
  binding every argument as an `unknown` literal the routine's signature types
- a single composite result was cast to `::text`, collapsing it to one column:
  `GET /rpc/single_article` answered `{"t":"(2,…)"}` and an embed over it failed
  with `42703`. `funcTableName` answers the table name for
  `Single (Composite …)` as it does for `SetOf`
- a routine's own argument (`?id=2`) leaked into the result's read plan as a
  column filter
- `stripStatement` looked for a command word anywhere in a prefix, truncating a
  reason that merely contained `select` or `set`
- a nested computed relationship read its data representations from the wrong
  query (`9e1958d`)
- `db-max-rows` capped writes as well as reads, and `count=estimated` compared
  its cap test over `Maybe` (`15b4895`, `795ffec`)
- PATCH, spread, `!inner` narrowing, `Content-Location` and custom media
  handler fixes carried in during the relation work

### Known gaps

`CustomMediaSpec` remains 2 cases ahead of upstream (8 against 6).
`PlanSpec` (`vnd.pgrst.plan`) is deliberately out of scope. `SingularSpec` is
not a gap: anygrest fails 4 of its cases against upstream's 10. See

## 0.5.0

No public API change. The work below is almost entirely PostgREST v17
conformance, measured against upstream's own Haskell spec suite
(`PGRST_TEST_REMOTE` against a local server on the suite's fixtures, reloaded
before each spec).

### PostgREST conformance

Several specs now fail no more often than upstream PostgREST 17 on the same
host, so the remaining failures are the suite's own, not gaps:

| Spec | Examples | 0.4.0 | Now | Upstream |
| :--- | ---: | ---: | ---: | ---: |
| `QuerySpec` | 430 | 52 | **6** | 68 |
| `RelatedQueriesSpec` | 34 | 28 | **0** | 20 |
| `UpsertSpec` | 90 | 42 | **31** | 35 |
| `InsertSpec` | 148 | 47 | **46** | 63 |
| `UpdateSpec` | 116 | 45 | **32** | 40 |
| `AndOrParamsSpec` | 82 | 44 | **17** | 18 |
| `SpreadQueriesSpec` | 86 | 50 | **40** | 84 |
| `RpcSpec` | 306 | 115 | **66** | 40 |
| `EmbedDisambiguationSpec` | 86 | 56 | **18** | 2 |
| `EmbedInnerJoinSpec` | 40 | 20 | **10** | 0 |
| `RangeSpec` | 86 | 32 | **2** | 42 |

- **Relations through views.** PostgreSQL parses a view's definition for us:
  `pg_rewrite`'s `pg_node_tree` is turned into JSON and walked the way
  upstream's `allViewsKeyDependencies` does, so a view's primary and foreign
  keys become embeds. Base tables are reached by OID, so the request role needs
  no grant on a schema the server does not expose. Reading a view's DDL text is
  deliberately not done.
- **Related queries.** `order=<embed>(<col>)` orders by a correlated read of
  the embedded table and `?<embed>=not.is.null` tests the whole embedded row,
  including through a junction and a computed relation.
- **RPC.** A routine returning a composite type embeds its relation's entities:
  the call becomes the `from` of an ordinary read plan (`readPlan`/`addRels`),
  so nested embeds, `!inner`, spreads, embed filters and orders run in the same
  statement a table read uses.
- **Embeds.** A nested `!inner` narrows the level that holds it; a relation is
  resolved by its constraint name and its key column as `findRel` does, and a
  view over a table resolves its keys like the table; every many-to-many pair a
  junction derives is kept and `PGRST201` candidates are ordered by the
  relationship's `Ord`; a composite embed that selects a star keeps all of its
  join keys.
- **Writes.** `PUT`/`PATCH`/`DELETE` headers, domain payloads, `?columns=`
  resolution, upsert status codes and `on_conflict`, and read-back after a
  write with embeds now match upstream.
- **Ranges.** `Range` and `limit`/`offset` are resolved as ranges (`addRanges`),
  with `416` for an offset past the end and `count=planned`/`count=estimated`
  read from `EXPLAIN`.
- **Routines.** Return shapes for `record`, `OUT`/`INOUT`, `RETURNS TABLE`,
  `SETOF` scalars and domains of composites follow PostgREST, and argument names
  are quoted so a parameter named after a reserved word works.
- **JSON paths** work at any depth in select, filter and order, with casts and
  composite values.
- **OpenAPI** serves PostgREST's Swagger 2.0 document.

### Fixed

- **A `PATCH` that matched no row returned every row.** `readReturnedRows` fell
  back to the request's filters when there was no primary key to read back by,
  and the caller passed `filters: null`, so an empty filter meant the whole
  table. A `PATCH` on a non-`RETURNING` engine had the same shape.
- **A spread nested in an embed** is answered under the spread's own key, as an
  array of arrays for a to-many embed, instead of being emitted under the child
  column's name and shadowed by the flattened value.
- **A spread of untyped columns** is serialized from its projection type again;
  the early exit that left it to the driver's raw `text[]` was restored.
- **A custom media handler on a routine** runs inside the request transaction,
  so a handler that references an unqualified domain resolves it.
- **`Content-Location`** percent-encodes the query string, so a decoded
  non-ASCII filter is sent back intact.
- **`addInverseRels`** is ported: each foreign key is listed from both ends, in
  upstream's order (`addViewM2OAndO2ORels` → `addM2MRels` → inverse relations).

### Added

- **`docs/features.md`**: a feature-by-feature inventory with the measured spec
  conformance table, next to `docs/compatibility.md`'s per-engine table.
- `load-fixtures.ps1` loads into a `C`-collation database with `VACUUM ANALYZE`,
  as upstream's harness does; without it `count=planned` estimates and CSV
  ordering differ.

### Testing

- Unit tests 585 → 631 (634 with the 0.5.0 work still in progress).
- The spec figures above are recorded per PR in `todo.md` and `docs/features.md`.
- 
## 0.4.0

Every cell below is measured: the probe in `test/integration/compat-probe.ts`
sends real requests to a live server of each engine and records what came back.
The table is rendered into `README.md` and `docs/compatibility.md`.

### PostgREST conformance

The gaps this release closes were all cases where anygrest emitted PostgreSQL
syntax on an engine that has a perfectly good equivalent. None needed a feature
the engine lacks.

- **JSON path filters work on MSSQL and Oracle.** `data->>key` became
  `JSON_VALUE` and `data->key` became `JSON_QUERY`, neither of which needs
  `IS JSON`, `RETURNING` or `WITH WRAPPER`.
- **Type casts work on every engine**, not just the PostgreSQL family. `::text`
  renders as `char` on MySQL and MariaDB, `varchar2` on Oracle and `nvarchar` on
  MSSQL, so a cast no longer has to be removed to move a query.
- **Routines are callable on every engine**, whether `select` invokes them, they
  return a set, or they are called from a write. CockroachDB has no named-argument
  syntax, so calls there are emitted positionally in the catalogue's declaration
  order; supplying a later parameter while omitting an earlier one is refused
  with `PGRST100` rather than silently shifting arguments.
- **`match` and `imatch` work on every engine.** MySQL and MariaDB default to a
  case-insensitive collation, so a bare `REGEXP` silently behaves like `imatch`;
  the operators now name the case they mean — `REGEXP_LIKE(col, ?, 'c'|'i')` on
  MySQL, `REGEXP BINARY` on MariaDB, `REGEXP_LIKE(col, ?)` on SQL Server 2025 and
  Oracle.
- **`upsert` works on Oracle.** The `MERGE` was already right; the conflict
  target lookup compared `id` against the catalogue's `ID` and found nothing.
  Exact-match lookups now fold case where the database does.

### Added

- **`pathPrefix`** serves the API under a path of your choosing: with
  `pathPrefix: ['rest/v1']`, a table is at `/rest/v1/posts` and a routine at
  `/rest/v1/rpc/<name>`. This exists because `supabase-js` builds its REST URL
  as `new URL('rest/v1', baseUrl)` and so always asks for `/rest/v1/...`,
  whatever origin it was given — previously that was `PGRST125` and the only
  remedy was a `fetch` wrapper on every client. Requests without the prefix are
  not routed, so the option narrows the app rather than adding an alias.

### Fixed

- **The seeded post no longer accumulates exclamation marks.** The integration
  fixture's `api.bump` routine did `update api.posts set title = title || '!'`,
  so every RPC test run mutated a row another test asserted on. It now bumps a
  dedicated counter table. This was invisible in the PostgreSQL logs because
  `log_statement` does not record statements executed inside a PL/pgSQL function.

### Testing

- SQL Server moved from 2022 to 2025, the first release with `REGEXP_LIKE`.
- Unit tests 563 -> 585; the live suite 124/124 -> 130/130.
- Each fix carries a regression test that fails without it.

## 0.3.0

No public API changes: `src/index.ts` is byte-for-byte identical to 0.2.0, so
existing imports and types keep working. The one user-visible break is the
minimum Node version.

### Breaking

- **Requires Node 22 or newer** (was 20). The `tar@8` override that clears the
  install-time advisories declares `engines: node >=22`. Leaving the floor at 20
  does not degrade gracefully: `sqlite3` is an `optionalDependencies` entry, so
  npm silently drops the whole `sqlite3` subtree when it cannot satisfy the
  overridden `tar`'s engine, and the package fails at first use with
  `Cannot find module 'sqlite3'`. CI now runs 22 and 24.

### Security

- Cleared all 54 Dependabot alerts and the CodeQL
  `js/prototype-polluting-assignment` alert (both now report zero).
- Pinned `tar` to `^8.0.0` under `overrides.sqlite3` in the package and every
  example. `tar` reached the tree only through `sqlite3`'s transitive 7.x copy,
  which carries every outstanding advisory; the fixed line is `tar@8`, a major
  npm will not cross on its own. Scoping the override to `sqlite3` leaves any
  other consumer free to keep the major it declares.
- Added `defineSafeProperty` (`src/db/knex.ts`) and routed every
  request-derived key through it: columns, aliases, JSON leaves, aggregate
  names, response headers and cookies. Writing a name as an own data property
  first means a request that renders `__proto__` or `constructor` can no longer
  reach the prototype chain, while a column genuinely named `__proto__` still
  renders.
- `deleteOwn` uses `Reflect.deleteProperty`, which drops the own property only
  and never walks the chain.
- Kept the `42501` error pattern linear (`js/polynomial-redos`).

### PostgREST conformance

Measured against the upstream PostgREST v17 spec suite.

- **Routines (`RpcSpec`)**: 186 failures to 0. Dropped a volatility-based 405
  guard (PostgREST restricts RPC by HTTP method only), negotiated `Accept` after
  the call, supported `Range`/`limit`/`offset` paging on a set result, and
  introspected `RETURNS record`, `OUT`/`INOUT` and `void` routines.
- **Aggregates**: implemented the aggregate functions in selects, guarded the
  aggregate-item check against quadratic backtracking.
- **Spread embeds**: implemented `...rel(cols)` and lifted spreads through
  junctions, nested embeds and filters.
- **Write paths**: closed the gaps in insert, update, upsert and delete —
  `Prefer: tx=commit`/`tx=rollback`, the deferred check only where the engine
  has it, upsert results reported before writing, inserts answered with the star
  range, omitted defaults filled only where the server must, and deletes
  answered with the star range they always lower on.
- **Auth**: matched PostgREST's auth edge cases, and returned a composite RPC
  result as JSON rather than PostgreSQL text.
- **Errors and headers**: matched PostgREST's CORS and `Server-Timing` headers.
- **Identifiers**: matched columns case-insensitively where the engine folds
  identifiers.

### Documentation

- Recorded that the spec suite needs a **C-collation** database (upstream is
  built with `initdb --no-locale`). Under `en_US.utf8` the `QuerySpec` CSV and
  embed-`order` examples disagree because sorting differs, and nothing in
  anygrest can compensate — PostgREST emits the same `ORDER BY`.
- Described how `count=planned` gets its total: PostgREST reads the planner
  estimate from `EXPLAIN`, which is not portable, so anygrest substitutes the
  exact count.

### Removed

- `hono` is no longer a dependency. `anygrest.app` is a plain
  `{ fetch(request) }` handler, also exposed as `anygrest.fetch`.
