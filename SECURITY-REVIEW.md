# Security Review — 2026-12-19, re-reviewed 2026-12-21

- **Scope:** `src/**`, `examples/**`, `.github/workflows/**`, `test/**`, `sql/**`, `docs/**`, `scripts/**`, `package.json` / `package-lock.json`, Docker files
- **First review:** commit `5ff4934` (main, v0.8.2), 2026-12-19 — static analysis only. Findings #1–#11 (priority HIGH/MEDIUM and follow-up MEDIUM) were fixed in `9458506`, `824cdd1` and `4eb9c22` and removed from the table below; their remediation notes live in git history and the CHANGELOG (0.8.3–0.8.8).
- **Re-review:** commit `f289cba` (2026-12-21), ahead of public-internet exposure — static review of `src/**`, `docker/`, `examples/`, `.github/workflows/**`, focused on SQL injection, denial of service, authentication/authorization, HTTP handling, plain bugs, and supply chain. Each open finding below was re-checked against the current code; line numbers are from the re-review.
- **Method:** Ten parallel review categories:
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
- **Result:** No exploitable SQL injection reachable from a client request, no JWT verification bypass, no code injection / dynamic code loading, no header injection, SSRF, XXE, template injection, or prototype pollution. Open findings: 1 HIGH, 6 MEDIUM, 37 LOW. #24 is fixed; #25 and #42 are partially mitigated; the rest still reproduce in the current code. The re-review added N1–N14: N3 and N10 are the same root causes as #16 and #28 (current line numbers); N8, N9, N11 and N12 extend #25, #42, #27 and #26; N1, N2, N4–N7, N13 and N14 are new.

## Findings

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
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
| 24 | LOW | src/query/request.ts | 2075-2078 | Unescaped `term.key` in `RegExp` -> SyntaxError 500 (same site as #2, fixed: `stripEmbedName` escapes it) | 6/10 |
| 25 | LOW | src/query/parser.ts, src/query/request.ts | 235, 363 (see N8) | O(n^2) parsing on long query strings — partially mitigated by parser budgets | 7/10 |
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
| 42 | LOW | src/sql/rpc.ts, src/sql/rpc-read.ts, src/hooks.ts | 1048; 380, 1184; 204 | Direct property assignment instead of `defineSafeProperty` (not exploitable) — partially fixed, see N9 | 6/10 |
| 43 | LOW | src/errors.ts | 621-622 | `RAISE PGRST` `status_text` with CR/LF makes `new Response` throw | 6/10 |
| N1 | HIGH | src/server-node.ts | 77-133, 47-61, 170 | `serve()`'s `node:http` bridge buffers the whole request body with `readBody` before building the `Request`, bypassing the streaming 10 MiB limit in `http/body-limit.ts` (one chunked upload can OOM the process); the catch returns `error.message` in a 500; the URL is built from the raw `Host` header; `hostname` defaults to all interfaces; no `headersTimeout`/`requestTimeout` | 9/10 |
| N2 | MEDIUM | src/db/explain.ts | 384-425, 277-381, 151-200 | MSSQL explainer takes a second pooled connection and runs `SET SHOWPLAN_XML ON`; the `OFF` failure is swallowed, so a pooled connection can stay in SHOWPLAN mode for the next request. `inlineMssqlBindings`/`inlinePgBindings` inline values with naive `'`-only escaping. MySQL/Cockroach `EXPLAIN ANALYZE` executes the statement (including writes and RPCs). Only reachable with `dbPlanEnabled: true` | 8/10 |
| N3 | MEDIUM | src/app.ts | 1044-1056 | Custom route handlers (`routes`) run inside `inTransaction` with no mode (a writable transaction) and never call `assertWritableReadAllowed`, so `readOnly: true` is not enforced for them (same root cause as #16) | 8/10 |
| N4 | MEDIUM | src/http/response.ts | 150-155 | `csvField` quotes/escapes but does not neutralize leading `= + - @` TAB/CR, so stored data exported as CSV can run as a formula in Excel/Sheets | 7/10 |
| N5 | MEDIUM | src/app.ts | 2758 | `createKeySet(verifierOptions(jwt))` re-parses the JWK/JWKSet JSON on every authenticated request (hot path); with an inline JWKS this is O(keys) work per request | 7/10 |
| N6 | MEDIUM | src/http/response.ts | 207-213 | When `cors.allowedOrigins` contains `'*'`, any `Origin` is reflected with `Access-Control-Allow-Credentials: true`, so any website can make credentialed cross-origin requests to the API | 7/10 |
| N7 | LOW | src/app.ts | 1709, 1721 | The EXPLAIN path is built without `parentFilters`/`ambientFilters`/`ambientFilterPaths` that `executeRead` receives, so the reported plan is not the plan of the executed query (same for `beforeRead` on writes, :1794) | 7/10 |
| N8 | LOW | src/query/parser.ts | 235, 363, 1959 | Parser budgets exist, but `keyDot` compiles `new RegExp` per dot, `splitValues`/`splitList` are still O(n²) on long values, and `in.(…)` list length is uncapped (extends #25/#26) | 7/10 |
| N9 | LOW | src/sql/rpc-read.ts, src/sql/rpc.ts, src/hooks.ts | 380, 1184; 1048; 204 | Direct `obj[name] = value` with request/route-derived names (`__proto__`/`constructor`) instead of `defineSafeProperty` (extends #42) | 6/10 |
| N10 | LOW | src/app.ts | 1465-1477 | `wrap`/`quoteRoutine` interpolate identifiers without doubling `"`; `assertIdentifier` only rejects control chars (config-supplied, extends #28) | 5/10 |
| N11 | LOW | src/sql/read.ts | 3467, 3527 | `literalOf`/`computedRowJson` only double `'`; a backslash in a computed-relation filter value on MySQL (backslash escapes on) can break out of the literal (extends #27) | 5/10 |
| N12 | LOW | src/sql/write.ts, src/sql/filters.ts | 2542; 552-570 | `in.(…)` in read/write filters compiles to an OR of bound `=` with no cap; large lists produce huge SQL and long parse time (extends #26) | 6/10 |
| N13 | LOW | src/db/schema.ts | 1397-1450 | `deserializeSchemaCache` validates the envelope/checksum but trusts table/column objects verbatim; a tampered local cache file (file-write access) can inject arbitrary metadata | 4/10 |
| N14 | LOW | .github/workflows/*.yml | — | Actions are pinned by major tag, not by commit SHA | 5/10 |

## Priority for public exposure (2026-12-21)

1. **N1** — `serve()` buffers the whole body (OOM), echoes `error.message`, trusts `Host`, binds all interfaces and has no timeouts. Stream the body through the 10 MiB limit, return an opaque 500, ignore `Host` for URL construction, bind `127.0.0.1` by default, set `headersTimeout`/`requestTimeout`.
2. **N6, #31, #32** — CORS `*` with credentials; MySQL `ssl=require` disables certificate verification; MSSQL `trustServerCertificate` defaults to true.
3. **N3/#16, #17** — `readOnly: true` is not enforced for custom routes, and table GET/HEAD run in a writable transaction.
4. **N5, #13, #43, #15** — key set re-parsed per request; JWT cache skips `exp` re-validation; `stripHttpReason` allows CR/LF; claim paths use `in` (prototype lookup).
5. **N2, N4, #23, #26/N12, #22** — MSSQL explain connection/SHOWPLAN restoration and binding inlining; CSV formula neutralization; query timeouts; `in.(…)` cap; embed row bounds.
6. **#12, #20, #34, #40, #41** — bind address, `Server-Timing` default, hooks on the raw pool, security headers, query string in access logs.

## Verified protections (summary)

- SQL identifiers resolved from schema cache or dialect-aware quoting; values bound as parameters; RPC args bound and types validated; JSON paths validated.
- JWT: `alg:none`/missing `alg` rejected, allow-list from key type, HS/RS confusion prevented, constant-time HMAC, `exp`/`nbf`/`iat`/`aud` validated with 30s skew, no remote JWKS/JKU fetch (no SSRF), invalid token never downgraded to anonymous.
- PostgreSQL/CockroachDB role/claims are transaction-scoped (`SET LOCAL ROLE`, `set_config(..., true)`); failed reset discards connection.
- No `eval`/`new Function`/`vm`/`child_process` in `src/`; hooks are host-supplied functions.
- CSV output follows PostgREST's `COPY ... CSV` quoting (the formula-prefix issue N4 is PostgREST parity, not a deviation).
- Log injection escaped; response header injection blocked (GUC + `RAISE PGRST` header filters); prototype-pollution-safe property writes (`defineSafeProperty`); body size limit enforced before routing/auth; parser depth/term budgets.
- Default `clientErrorVerbosity` is `minimal`; SQL statements stripped from client errors; unknown errors become opaque `500 PGRST500`.
- CI: `permissions: contents: read`, `pull_request` (no `pull_request_target`), no untrusted `${{ }}` in `run:`; release uses `--provenance` and tag/version check.
