# Explain support plan

Status: implemented (T1–T17). `dbPlanEnabled` is off by default (PostgREST's
`db-plan-enabled` default); `Accept: application/vnd.pgrst.plan` answers
`406 PGRST107` unless it is enabled. `count=planned` still uses
`EXPLAIN (FORMAT JSON)` on PostgreSQL (`src/sql/read.ts`,
`DialectCapabilities.explainJson`).

Upstream references: `PostgREST/MediaType.hs` (`decodeMediaType`, `getPlan`,
`toMime`), `Query/Statements.hs` (`mainRead`, `mainWrite`, `mainCall`,
`mtSnippet`), `Query/SqlFragment.hs` (`explainF`), `Plan/Negotiate.hs`
(`negotiateContent`), `Config.hs` (`db-plan-enabled`), and
`test/spec/Feature/Query/PlanSpec.hs`.

## Goal

Support PostgREST's Explain media type on every engine with the same request
and response contract. PostgreSQL matches PostgREST exactly; the other engines
map their native plan output onto a common normalized JSON shape so clients see
consistent fields and error codes.

Targets: PostgreSQL, CockroachDB, Redshift, MySQL/MariaDB, MSSQL, Oracle,
SQLite.

## 1. Common interface (PostgREST contract)

- **Request**: any relation read, routine call, or write (`POST`, `PATCH`,
  `DELETE`, `PUT`/upsert) with `Accept: application/vnd.pgrst.plan`.
  PostgREST plans writes too (`PlanSpec` "writes plans"); the write is
  explained, not executed, unless `options=analyze` is given.
- **Format is the subtype, not a parameter**:
  - `application/vnd.pgrst.plan` and `application/vnd.pgrst.plan+text` →
    `EXPLAIN (FORMAT TEXT ...)`
  - `application/vnd.pgrst.plan+json` → `EXPLAIN (FORMAT JSON ...)`
  - There is no `format=` parameter and no `binary` format.
- **Parameters** (media type parameters, parsed case-insensitively):
  - `options=` pipe-separated list of `analyze`, `verbose`, `settings`,
    `buffers`, `wal`. Order is canonical: `analyze`, `verbose`, `settings`,
    `buffers`, `wal`. Unknown option values are **ignored** (PostgREST does
    not return an error for them); duplicates collapse.
  - `for="<media type>"` is the representation the plan is produced for
    (default `application/json`). It changes the explained SQL (e.g.
    `for="application/vnd.pgrst.object+json"` explains the
    `COALESCE((json_agg(...) -> 0), 'null'::json)` projection). The `for`
    value is decoded like an `Accept` media type and echoed as the canonical
    media type (`application/vnd.pgrst.object` → `+json`).
- **Response**: `Content-Type` echoes the negotiated plan type, the `for`
  media type, the options, and `charset=utf-8`:

  ```
  application/vnd.pgrst.plan+json; for="application/json"; options=analyze|wal; charset=utf-8
  ```

  `options` is omitted when empty. Status is `200 OK` with the normal plan
  body; no `Content-Range` row count is produced for a plan.
- **Enabling**: a `dbPlanEnabled` option (env `ANYGREST_DB_PLAN_ENABLED`,
  PostgREST's `db-plan-enabled`). When disabled the plan media type is not
  offered and the request answers `406 PGRST107`, exactly like PostgREST.
  Decision: anygrest defaults it to **off**, matching PostgREST's
  `db-plan-enabled` default; set `ANYGREST_DB_PLAN_ENABLED=true` (or
  `dbPlanEnabled: true`) to offer the plan media type. Document the default in
  `docs/options.md` and the compatibility notes.
- **Errors**: only an unacceptable `Accept` (or plan disabled) is
  `406 PGRST107`. Unknown `options` values are ignored, not `400`.
- **Security**: the explain runs as the request's role with RLS applied.
  `analyze` actually executes the statement (including writes); it is
  allowed by PostgREST and must be documented as an execution path. Consider
  an opt-out (`explainAnalyze: false`) only as an anygrest extension; the
  default must keep PostgREST parity.

## 2. Engine adapters

Add `src/db/explain.ts` with a `DialectExplainer` interface and
`explainFor(dialect)` factory. The SQL comes from the compiled statement the
request already builds.

| Engine | Estimate | Analyze | Normalization notes |
| --- | --- | --- | --- |
| PostgreSQL | `EXPLAIN (FORMAT JSON\|TEXT, VERBOSE, COSTS, SETTINGS, BUFFERS, WAL)` | adds `ANALYZE` (`WAL` requires it) | PostgREST shape unchanged: `[{ "Plan": { ... }, "Planning Time": ..., "Execution Time": ... }]`; `Total Cost` lives at `[0].Plan["Total Cost"]` |
| CockroachDB | `EXPLAIN (VERBOSE, ...)` text | `EXPLAIN ANALYZE` | `FORMAT JSON` is not supported; parse text into the common nodes |
| Redshift | `EXPLAIN` text | unsupported → `406 PGRST107` | Return text as-is; `format=json` wraps `{ "Plan": { "Node Type": "text", ... } }` |
| MySQL / MariaDB | `EXPLAIN FORMAT=JSON SELECT ...` | MySQL 8.0.18+ `EXPLAIN ANALYZE`; MariaDB 10.1+ `ANALYZE FORMAT=JSON SELECT ...`; else 406 | Branch on the dialect (`mysql` vs `mariadb`) and version; map JSON to the common nodes |
| MSSQL | `SET SHOWPLAN_XML ON` (estimate) | `SET STATISTICS XML ON` | XML → common nodes; run on a dedicated connection checked out from the pool and always restore the session option |
| Oracle | `EXPLAIN PLAN FOR ...` + `DBMS_XPLAN.DISPLAY(..., 'JSON')` | `/*+ GATHER_PLAN_STATISTICS */` + `DBMS_XPLAN.DISPLAY_CURSOR` | JSON (19c+) → common nodes; fall back to text |
| SQLite | `EXPLAIN QUERY PLAN` | unsupported → `406 PGRST107` | Rows become `{ "detail": ... }` nodes |

Options that an engine cannot express (`wal`/`buffers`/`settings` on
non-PostgreSQL) are ignored and not echoed in `Content-Type`, matching the
"unknown option is ignored" rule above. `analyze` on an engine without it
answers `406 PGRST107` (the plan type is not offered for that request).

## 3. Normalized JSON

Every engine returns the same top-level shape, aligned with PostgREST:

```json
[
  {
    "Plan": {
      "Node Type": "...",
      "Relation Name": "...",
      "Plan Rows": 0,
      "Total Cost": 0,
      "Plans": []
    },
    "Planning Time": 0,
    "Execution Time": 0
  }
]
```

- PostgreSQL keeps the native `EXPLAIN (FORMAT JSON)` document (a one-element
  array) and PostgREST's `Total Cost` / `WAL Records` / `Shared Hit Blocks` /
  `Query Identifier` fields as-is.
- Each other adapter has a `toCommonPlan(native)` converter producing the same
  array; unsupported fields are omitted rather than emitted as `null`.
- `+text` / bare plan returns the engine's original text; `+json` returns the
  normalized tree.

## 4. Implementation steps

1. `src/db/explain.ts`: `DialectExplainer` interface, common node types,
   `explainFor(dialect)` factory, per-engine implementations. MSSQL/Oracle
   adapters take a dedicated connection from the pool.
2. `src/app.ts`: negotiate `Accept: application/vnd.pgrst.plan*` in
   `readResponse` and the write path, parse `for` and `options`, compile the
   statement for the `for` representation, and route it through the explainer.
   Reuse the existing `plannedCount` path for `count=planned` (PostgREST wraps
   the count query in `EXPLAIN` too; `count=exact` + plan shows the count
   aggregate in the plan).
3. `src/server-env.ts` + options: add `dbPlanEnabled` (and decide the default).
4. `test/explain.test.ts`: contract tests for media type, `for`, `options`
   echo, unknown-option tolerance, disabled 406, write plans, RPC plans.
5. `test/integration`: add Explain cases to the engine compose stack.
6. Update `docs/compatibility.md` (Explain rows, and fix the current
   "406 before any SQL" claim if the observed answer is 409),
   `docs/postgrest-differences.md`, `docs/querying.md`, `docs/options.md`,
   `test/postgrest-spec/KNOWN-NON-ISSUES.md` and
   `docs/development/postgrest-spec-runs.md` (PlanSpec moves from failing to
   passing, or the remaining differences are recorded there).

## 5. Risks and decisions

- MSSQL/Oracle session settings (`SHOWPLAN_XML`, statistics) affect the
  connection: use a dedicated connection and always restore the setting.
- MySQL and Oracle plan JSON differs by version: on parse failure fall back to
  the text format instead of failing the request.
- `analyze` executes the query (and writes): it can be expensive and should be
  documented; keep PostgREST parity by default, with an anygrest-only opt-out
  if needed, independent of `maxRows`.
- Redshift and SQLite cannot analyze: document the `406 PGRST107` answer and
  keep the text format available.
- The `for` parameter means the plan must be built from the statement for that
  representation, not from the already-compiled default query; the compile
  step has to run per plan request.

## 6. TODO (implementation tasks)

Ordered work items for implementing this plan. Each item is one commit-sized
change with its own verification; do them in order unless noted.

- [x] **T1. Options and config** — add `dbPlanEnabled` to the server options
  (`src/server-env.ts`, `ANYGREST_DB_PLAN_ENABLED`, default off) and document
  it in `docs/options.md`. Verify: `test/server-env.test.ts` covers default,
  `true`, `false` and invalid values.
- [x] **T2. Plan media type parser** — `src/http/plan-media.ts`: parse
  `Accept: application/vnd.pgrst.plan`, `+text`, `+json` with `options=` and
  `for=`; normalize `for` through the existing `Accept` decoder; canonical
  option order and dedupe; ignore unknown options. Unit tests for every
  parameter form (case, quotes, trailing `;`, unknown option, missing `for`).
- [x] **T3. Content-Type builder** — emit
  `application/vnd.pgrst.plan+{json|text}; for="<canonical for>"; options=...; charset=utf-8`
  (options omitted when empty), matching `toMime` in PostgREST. Unit tests.
- [x] **T4. Explainer interface and factory** — `src/db/explain.ts`:
  `DialectExplainer` (`explain(sql, options) -> { format, body }`),
  `explainFor(dialect)`, capability flags per engine (estimate / analyze /
  options supported). Factory tests per dialect.
- [x] **T5. PostgreSQL explainer** — `EXPLAIN (FORMAT JSON|TEXT, [ANALYZE,]
  [VERBOSE,] [SETTINGS,] [BUFFERS,] [WAL])` on the compiled statement; return
  the native document unchanged; `+text` returns the text rows. Integration
  tests against the compose PostgreSQL: `Total Cost`, `WAL Records`,
  `Shared Hit Blocks`, `Query Identifier`, `Output` in verbose mode.
- [x] **T6. Negotiation in reads** — `src/app.ts` `readResponse`: when the
  negotiated media type is a plan type, compile the statement for the `for`
  representation and route it through the explainer instead of executing the
  read. Cover `for="application/vnd.pgrst.object+json"` and
  `for="text/xml"` (custom media handler). Verify against the existing
  `PlanSpec` cases for reads and views.
- [x] **T7. Negotiation in writes** — same path for `POST`/`PATCH`/`DELETE`/
  `PUT` (upsert) with `Prefer: return=representation` and `return=minimal`;
  a plan must not execute the write (no `options=analyze`). Verify against
  `PlanSpec` "writes plans".
- [x] **T8. RPC and count interaction** — explain routine calls and the
  `count=exact`/`count=planned` count aggregate inside the plan (PostgREST
  wraps the count query in `EXPLAIN`). Verify against `PlanSpec`
  "function plan" and "count preference plan costs".
- [x] **T9. Disabled plan** — when `dbPlanEnabled` is off, do not offer the
  plan type: answer `406 PGRST107` for reads, RPC and writes. Verify against
  `disabledSpec` in `PlanSpec`.
- [x] **T10. CockroachDB explainer** — text `EXPLAIN (VERBOSE)` and
  `EXPLAIN ANALYZE`, parse into common nodes for `+json`; ignore `wal`/
  `buffers`/`settings`. Integration test in the compose stack.
- [x] **T11. MySQL and MariaDB explainer** — MySQL `EXPLAIN FORMAT=JSON`,
  MySQL 8.0.18+ `EXPLAIN ANALYZE`; MariaDB `ANALYZE FORMAT=JSON`. Version
  check at connection; `analyze` on older versions → `406 PGRST107`. Map to
  common nodes; fall back to text on parse failure. Integration tests for
  both dialects.
- [x] **T12. MSSQL explainer** — dedicated pool connection with
  `SET SHOWPLAN_XML ON` (estimate) and `SET STATISTICS XML ON` (analyze),
  restore/close in `finally`; XML → common nodes. Integration test.
- [x] **T13. Oracle explainer** — `EXPLAIN PLAN FOR` + `DBMS_XPLAN.DISPLAY
  (..., 'JSON')` (19c+), `GATHER_PLAN_STATISTICS` + `DISPLAY_CURSOR` for
  analyze; fall back to text; map to common nodes. Integration test.
- [x] **T14. SQLite explainer** — `EXPLAIN QUERY PLAN` rows to
  `{ "detail": ... }` nodes; `analyze` → `406 PGRST107`. Unit test with
  `:memory:`.
- [x] **T15. Redshift explainer** — `EXPLAIN` text as-is; `+json` wraps the
  text in `{ "Plan": { "Node Type": "text" } }`; `analyze` → `406 PGRST107`.
  Unit test with a stubbed driver result.
- [x] **T16. Contract test suite** — `test/explain.test.ts`: media type and
  `Content-Type` echo, unknown options ignored, `for` variants, writes, RPC,
  disabled 406, per-engine normalized shape. This is the regression gate for
  T2–T15.
- [x] **T17. Spec harness and docs** — run the ported `PlanSpec` against
  anygrest; update `test/postgrest-spec/KNOWN-NON-ISSUES.md` and
  `docs/development/postgrest-spec-runs.md`; update `docs/compatibility.md`
  (Explain rows, fix the 406/409 claim), `docs/postgrest-differences.md`,
  `docs/querying.md`, `docs/options.md`.

Dependencies: T1–T4 first; T5 before T6–T9; T6–T9 before T10–T15 (the
normalized shape is fixed by T16 and reused); T16 after each adapter lands;
T17 last. If the PR for the plan itself should not carry the checklist,
split T1–T17 into one PR per group (T1–T4, T5–T9, T10–T15, T16–T17).
