# Explain support plan

Status: planned (not implemented). `Accept: application/vnd.pgrst.plan`
currently answers `406 PGRST107` on every engine; only `count=planned` uses
`EXPLAIN (FORMAT JSON)` on PostgreSQL (`src/sql/read.ts`,
`DialectCapabilities.explainJson`).

## Goal

Support PostgREST's Explain media type on every engine with the same request
and response contract. PostgreSQL matches PostgREST exactly; the other engines
map their native plan output onto a common normalized JSON shape so clients see
consistent fields and error codes.

Targets: PostgreSQL, CockroachDB, Redshift, MySQL/MariaDB, MSSQL, Oracle,
SQLite.

## 1. Common interface (PostgREST contract)

- Request: any table/routine request with
  `Accept: application/vnd.pgrst.plan`, and the `options` media-type
  parameter: `analyze`, `verbose`, `costs`, `buffers`, `wal`, `settings`,
  `format=json|text|binary`.
- Response: `Content-Type: application/vnd.pgrst.plan+json` for `format=json`
  (or `+text`), normal `Content-Range` and status rules.
- Errors: unknown option → `400 PGRST1xx`; engine/version cannot explain or
  cannot analyze → `406 PGRST107`; write statements → `405 PGRST117`-style
  read-only answer (`Query.hs:63` only explains a read).
- Security: the explain runs as the request's role with RLS applied. `analyze`
  is allowed only for reads and should be opt-in (see risks).

## 2. Engine adapters

Add `src/db/explain.ts` with a `DialectExplainer` interface and
`explainFor(dialect)` factory. The SQL comes from the compiled statement the
request already builds.

| Engine | Estimate | Analyze | Normalization notes |
| --- | --- | --- | --- |
| PostgreSQL | `EXPLAIN (FORMAT JSON, VERBOSE, COSTS)` | `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` | PostgREST shape unchanged (`Plan` / `Planning Time` / `Execution Time`) |
| CockroachDB | `EXPLAIN (VERBOSE, ...)` text | `EXPLAIN ANALYZE` | `FORMAT JSON` is not supported; parse text into the common nodes |
| Redshift | `EXPLAIN` text | unsupported → `406 PGRST107` | Return text as-is; `format=json` wraps `{ "Plan": { "Node Type": "text", ... } }` |
| MySQL / MariaDB | `EXPLAIN FORMAT=JSON SELECT ...` | `EXPLAIN ANALYZE` (MySQL 8.0.18+ / MariaDB 10.1+; else 406) | Map MySQL JSON to the common nodes |
| MSSQL | `SET SHOWPLAN_XML ON` (estimate) | `SET STATISTICS XML ON` | XML → common nodes; run on a dedicated connection and restore the session option |
| Oracle | `EXPLAIN PLAN FOR ...` + `DBMS_XPLAN.DISPLAY(..., 'JSON')` | `/*+ GATHER_PLAN_STATISTICS */` + `DBMS_XPLAN.DISPLAY_CURSOR` | JSON (19c+) → common nodes; fall back to text |
| SQLite | `EXPLAIN QUERY PLAN` | unsupported → `406 PGRST107` | Rows become `{ "detail": ... }` nodes |

## 3. Normalized JSON

Every engine returns the same top-level shape, aligned with PostgREST:

```json
{
  "Plan": {
    "Node Type": "...",
    "Relation Name": "...",
    "Rows": 0,
    "Cost": 0,
    "Plans": []
  },
  "Planning Time": 0,
  "Execution Time": 0
}
```

- Each adapter has a `toCommonPlan(native)` converter; unsupported fields are
  omitted rather than emitted as `null`.
- `format=text` returns the engine's original text; `format=json` returns the
  normalized tree.
- `options=analyze` on an engine/version without it answers `406 PGRST107`.

## 4. Implementation steps

1. `src/db/explain.ts`: `DialectExplainer` interface, common node types,
   `explainFor(dialect)` factory, per-engine implementations.
2. `src/app.ts`: negotiate `Accept: application/vnd.pgrst.plan`, parse
   `options`, route the compiled statement through the explainer. Reuse the
   existing `plannedCount` path for `count=planned`.
3. `test/explain.test.ts`: contract tests for media type, options, error
   codes and headers (PostgREST-compatible cases).
4. `test/integration`: add Explain cases to the engine compose stack.
5. Update `docs/compatibility.md` (Explain rows), `docs/postgrest-differences.md`,
   `docs/querying.md`.

## 5. Risks and decisions

- MSSQL/Oracle session settings (`SHOWPLAN_XML`, statistics) affect the
  connection: use a dedicated connection and always restore the setting.
- MySQL and Oracle plan JSON differs by version: on parse failure fall back to
  the text format instead of failing the request.
- `analyze` executes the query: it can be expensive and should be gated by an
  option (e.g. `explainAnalyze: false` by default) independent of `maxRows`.
- Redshift and SQLite cannot analyze: document the `406 PGRST107` answer and
  keep `format=text` available.
