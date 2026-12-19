# Security Review — 2026-12-19

- **Scope:** `src/**`, `examples/**`, `.github/workflows/**`, `test/**`, `sql/**`, `docs/**`, `scripts/**`, `package.json` / `package-lock.json`, Docker files
- **Commit:** `5ff4934` (main, v0.8.2)
- **Method:** Static analysis only (no code execution, compilation, or tests). Ten parallel review categories:
  1. SQL injection and query construction
  2. Authentication and JWT handling
  3. Authorization and access control
  4. HTTP request handling, input validation, non-SQL injection
  5. Denial of service, resource exhaustion, limits
  6. Secrets, configuration, cryptography, dependency/infra hygiene
  7. Extensions, hooks, plugins, dynamic code loading
  8. Sensitive data exposure, caching, information disclosure
  9. Connection/session management, transaction isolation, state leakage
  10. Web/API abuse, business logic, protocol-level issues
- **Result:** No exploitable SQL injection, no JWT verification bypass, no code injection / dynamic code loading, no header injection, SSRF, XXE, template injection, or prototype pollution. Four HIGH, eight MEDIUM, and thirty-one LOW findings (some LOW entries reference the same location as a HIGH/MEDIUM finding).

## Findings

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | HIGH | src/sql/matcher.ts | 137-153 | Many-to-many embed junction filter evaluates user `match`/`imatch`/`like`/`ilike` patterns as JS RegExp -> ReDoS (event loop stall) | 8/10 |
| 2 | HIGH | src/query/request.ts | 2136 | Unvalidated embed alias interpolated unescaped into `new RegExp` in `wholeEmbedTerms` -> ReDoS | 8/10 |
| 3 | HIGH | src/query/request.ts, src/db/schema.ts | 1096-1119, 1636-1662, 2533-2687 | Tables hidden by `options.tables` and tables in non-exposed schemas reachable via view-based embeds | 8/10 |
| 4 | HIGH | src/db/session.ts, src/app.ts | 535-797, 634 | Shared `DialectSession` instance fields race across concurrent requests; MySQL/MSSQL/Oracle/Redshift pooled connections may retain role/claims | 8/10 |
| 5 | MEDIUM | src/app.ts, src/db/schema.ts | 1366-1368, 1346-1392 | On-disk schema-cache snapshot trusted without integrity verification | 8/10 |
| 6 | MEDIUM | src/app.ts | 2005-2022 | `maxRows` (`db-max-rows`) not applied to `/rpc` reads | 8/10 |
| 7 | MEDIUM | src/app.ts, src/openapi.ts | 651-660, 797, 900 | OpenAPI document rebuilt on every `GET /` (no cache), unauthenticated, pins DB connections | 8/10 |
| 8 | MEDIUM | src/sql/write.ts | 1925-1999 | Insert batch amplification (no row cap, Oracle per-row inserts, O(n^2) grouping sort) | 7/10 |
| 9 | MEDIUM | src/http/response.ts | 278-318 | No `Cache-Control` header on any response (including authenticated) | 8/10 |
| 10 | MEDIUM | src/http/response.ts, src/app.ts | 192-199, 778, 836-839 | Info endpoints / preflight always emit `Access-Control-Allow-Origin: *` | 8/10 |
| 11 | MEDIUM | src/app.ts, src/http/response.ts | 836-839, 785-787 | Preflight answers every `OPTIONS` with all-methods `Allow` unconditionally | 8/10 |
| 12 | MEDIUM | src/server.ts, examples/*/server.ts | 64, 47, 58, 175 | Launcher and Postgres/MySQL/PostgREST-spec examples bind all interfaces | 8/10 |
| 13 | LOW | src/auth/jwt.ts | 296-330 | JWT cache hit skips claim re-validation (cache lifetime 30s shorter, fail-safe) | 9/10 |
| 14 | LOW | src/app.ts, src/auth/jwt.ts | 2423-2433, 638-643 | `jwt.required: false` without `anonymousRole` runs as connecting role (documented legacy option) | 9/10 |
| 15 | LOW | src/auth/jwt.ts | 508-537, 588 | Claim path resolution can read inherited properties (config-derived only) | 7/10 |
| 16 | LOW | src/app.ts | 923-925, 939-948 | Custom routes can still write when `readOnly: true` | 9/10 |
| 17 | LOW | src/app.ts | 1493 | Table GET/HEAD runs in a writable transaction (not READ ONLY) | 7/10 |
| 18 | LOW | src/openapi.ts, src/app.ts | 1024-1050, 651-661 | `/` served without auth; schema comment etc. not role-filtered | 8/10 |
| 19 | LOW | src/errors.ts | 402-442, 785-792 | `minimal` still leaves table/column/constraint names in `message` (PostgREST parity) | 9/10 |
| 20 | LOW | src/http/response.ts, src/app.ts | 311-318, 253-256 | `Server-Timing` enabled by default (timing side channel); `Warning` discloses version | 9/10 |
| 21 | LOW | src/sql/matcher.ts | 152 | Regex error fails open (`return true`) | 8/10 |
| 22 | LOW | src/sql/read.ts | 3003-3017, 4823-4855 | Embedded child rows unbounded when embed `limit` unspecified | 7/10 |
| 23 | LOW | src/db/knex.ts | 180-215 | No query timeout or request-abort cancellation | 8/10 |
| 24 | LOW | src/query/request.ts | 2136 | Unescaped `term.key` in `RegExp` -> SyntaxError 500 (same site as #2) | 6/10 |
| 25 | LOW | src/query/parser.ts, src/query/request.ts | 229-242, 765, 1211, 1230-1234 | O(n^2) parsing on long query strings | 7/10 |
| 26 | LOW | src/sql/filters.ts, src/sql/read.ts | 553-572, 4857-4861 | No cap on `in.(...)` element count; no `limit` cap in library mode | 7/10 |
| 27 | LOW | src/sql/read.ts | 3448-3453 | `literalOf` doubles only `'` (issue only if `standard_conforming_strings=off`) | 9/10 |
| 28 | LOW | src/app.ts | 1268-1279 | `db-pre-request` routine name with `"` can break out of identifier quoting (config-derived) | 8/10 |
| 29 | LOW | src/sql/read.ts | 4627 | Related-order `scrub` uses double quotes on MySQL (semantics bug, no injection) | 8/10 |
| 30 | LOW | src/db/knex.ts | 207-210 | MySQL `sql_mode` not pinned | 7/10 |
| 31 | LOW | src/db/knex.ts | 443-446 | MySQL `ssl=require` skips certificate verification (`rejectUnauthorized: false`) | 8/10 |
| 32 | LOW | src/db/knex.ts | 474-475 | MSSQL URL form defaults to `trustServerCertificate: true` | 8/10 |
| 33 | LOW | test/integration/*, test/postgrest-spec/* | 43, 49, 235, 68 | Test-only fixture credentials / `encrypt=false` (not production-reachable) | 9/10 |
| 34 | LOW | src/app.ts, src/hooks.ts | 750-760, 979-989 | `beforeRequest`/`afterResponse` unsandboxed, run on raw pool before auth | 7/10 |
| 35 | LOW | src/app.ts, src/db/session.ts | 1224-1252, 1276-1279, 447-452 | `db-pre-request` resolved via `search_path` (config-derived) | 7/10 |
| 36 | LOW | src/app.ts | 683-686, 1180-1200 | `debug: true` logs bind values incl. JWT claims/PII to stderr (opt-in) | 9/10 |
| 37 | LOW | src/app.ts | 1124-1126, 1623, 1696, 1754 | Write `Accept` negotiation inconsistent with reads -> possible 406 after commit | 8/10 |
| 38 | LOW | src/app.ts | 2952-2984 | Some `HEAD` error branches return a body | 7/10 |
| 39 | LOW | src/app.ts, src/router.ts | 1115-1120, 68-79 | Percent-decoded segments may contain `/` or `..` (normalization mismatch) | 7/10 |
| 40 | LOW | src/http/response.ts | 275-315 | No security headers (`X-Content-Type-Options`, etc.) | 9/10 |
| 41 | LOW | src/log.ts, src/app.ts | 120-128, 2905-2915 | Access log records query string (tokens in query would be exposed) | 9/10 |
| 42 | LOW | src/sql/rpc.ts, src/sql/rpc-read.ts | 1002, 370 | Direct property assignment instead of `defineSafeProperty` (not exploitable) | 6/10 |
| 43 | LOW | src/errors.ts | 621-622 | `RAISE PGRST` `status_text` with CR/LF makes `new Response` throw | 6/10 |

## Priority

1. #1, #2 — ReDoS (any read-capable caller can stall the whole server)
2. #3 — Hidden tables reachable via view embeds (breaks `options.tables` intent)
3. #4 — Cross-request role/claim leakage under concurrency (MySQL/MSSQL/Oracle/Redshift)
4. #6 — `maxRows` not applied to RPC reads
5. #5 — Schema-cache snapshot integrity

## Remediation status

The six priority findings (#1–#6) are fixed:

- #1 `matchesPattern` no longer builds a JS `RegExp` for user patterns: `like`/`ilike` use a two-pointer glob matcher and `match`/`imatch` a linear-time Thompson NFA (back-references/look-around are treated as "no match"; syntax errors still fail open as before).
- #2 `wholeEmbedTerms` finds negated terms with a literal `indexOf` scan instead of `new RegExp`, so an alias cannot drive catastrophic backtracking or a `SyntaxError`.
- #3 View-based embeds are built only from view relations whose endpoints are both exposed; embeds that resolve to a non-exposed table are rejected and the embed target must be an exposed table.
- #4 Session state is per-attempt: `withRequestContext` creates a `SessionTracker` per attempt and passes it through `apply`/`reset`/`dirty`, so concurrent requests on one `DialectSession` no longer share role/claim flags (MySQL/MSSQL/Oracle/Redshift).
- #5 Schema-cache snapshots carry a SHA-256 `checksum` (format version 2, canonical JSON); a missing or mismatched digest makes the snapshot unusable and the app falls back to introspection.
- #6 `maxRows` (`db-max-rows`) is passed to `/rpc` reads and combined with any `limit` as `min(limit, maxRows)`.

The four follow-up MEDIUM findings (#8–#11) are fixed:

- #8 Inserts are written in chunks: the new `maxInsertRows` option caps the rows one statement carries (unset: one statement, bounded by the 65535 bound-parameter limit for PostgreSQL/SQLite), shape groups are ordered by a recorded first-row index instead of `rows.indexOf` inside the sort (O(n log n)), and every chunk runs in the request's single transaction. Oracle still writes one statement per row (no multi-row `VALUES`), now bounded per chunk.
- #9 Responses carry `Cache-Control: no-store` unless they set their own (a `response.headers` GUC or a routine's header still wins). The new `cacheControl` option replaces the value (`'private, max-age=60'`) or disables it (`null`, the PostgREST behaviour).
- #10 The `OPTIONS`/preflight `Access-Control-Allow-Origin: *` is sent only when the request carries an `Origin`; a configured `cors.allowedOrigins` policy replaces it, so an unlisted origin gets no CORS headers at all.
- #11 A preflight advertises `Allow` only for a path that is a known table (its own method list, `OPTIONS,GET,HEAD` in read-only mode); an unknown table or deeper path gets no `Allow` instead of every method. `/rpc/:name` keeps its routine's `Allow`.

The remaining document-generation MEDIUM (#7) is fixed:

- #7 The generated OpenAPI document is cached (`OpenApiCache` in `src/openapi.ts`): `GET /` and `openapiAsync()` return a stored serialization on a hit without querying the database. The key is `[openApiMode, schema, schema-cache content digest, role]`, so a `follow-privileges` document is never shared across roles, `reload()` installs a fresh key and clears the cache, and the cache is bounded (`openApiCacheMaxEntries`, default 32, `0` disables). The document is still served without authentication, as PostgREST does; use `openapi: false` / `openApiMode: 'disabled'` or a proxy rule to hide it.

## Verified protections (summary)

- SQL identifiers resolved from schema cache or dialect-aware quoting; values bound as parameters; RPC args bound and types validated; JSON paths validated.
- JWT: `alg:none`/missing `alg` rejected, allow-list from key type, HS/RS confusion prevented, constant-time HMAC, `exp`/`nbf`/`iat`/`aud` validated with 30s skew, no remote JWKS/JKU fetch (no SSRF), invalid token never downgraded to anonymous.
- PostgreSQL/CockroachDB role/claims are transaction-scoped (`SET LOCAL ROLE`, `set_config(..., true)`); failed reset discards connection.
- No `eval`/`new Function`/`vm`/`child_process` in `src/`; hooks are host-supplied functions.
- Log injection escaped; response header injection blocked (GUC + `RAISE PGRST` header filters); prototype-pollution-safe property writes (`defineSafeProperty`); body size limit enforced before routing/auth; parser depth/term budgets.
- Default `clientErrorVerbosity` is `minimal`; SQL statements stripped from client errors; unknown errors become opaque `500 PGRST500`.
- CI: `permissions: contents: read`, `pull_request` (no `pull_request_target`), no untrusted `${{ }}` in `run:`; release uses `--provenance` and tag/version check.
