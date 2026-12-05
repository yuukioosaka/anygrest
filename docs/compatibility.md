# Database compatibility

What anygrest can do on each supported engine. **Generated** from live servers by `test/integration/compat-probe.ts` on 2026-12-05; do not hand-edit.

`yes` means a real request against that engine returned a successful response.
`no` means the feature could not be served, and the reasons table says why. A `no` is a property of the engine or of its type system, not of a missing code path, except where the reason says otherwise.

| | PostgreSQL | CockroachDB | MySQL | MariaDB | MSSQL | Oracle |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Reads** |  |  |  |  |  |  |
| select columns and aliases | yes | yes | yes | yes | yes | yes |
| filter, order, limit | yes | yes | yes | yes | yes | yes |
| embed a related table | yes | yes | yes | yes | yes | yes |
| reverse embed (parent -> children) | yes | yes | yes | yes | yes | yes |
| ilike (case-insensitive LIKE) | yes | yes | yes | yes | yes | yes |
| is null | yes | yes | yes | yes | yes | yes |
| in list | yes | yes | yes | yes | yes | yes |
| (any) / (all) quantifier | yes | yes | no | no | no | no |
| JSON path filter | yes | yes | yes | yes | yes | yes |
| type cast (::text) | yes | yes | yes | yes | yes | yes |
| **Operators** |  |  |  |  |  |  |
| match / imatch (regex) | yes | yes | yes | yes | yes | yes |
| fts / plfts (full-text search) | yes | yes | no | no | no | no |
| cs (array contains) | yes | yes | no | no | no | no |
| adj (range adjacent) | yes | no | no | no | no | no |
| **Writes** |  |  |  |  |  |  |
| insert with representation | yes | yes | yes | yes | yes | yes |
| patch with filters | yes | yes | yes | yes | yes | yes |
| upsert (merge-duplicates) | yes | yes | yes | yes | yes | yes |
| delete with filters | yes | yes | yes | yes | yes | yes |
| **Metadata** |  |  |  |  |  |  |
| OpenAPI document at / | yes | yes | yes | yes | yes | yes |
| routines (RPC) | yes | yes | yes | yes | yes | yes |
| set-returning routine | yes | no | no | no | yes | yes |

## Why a cell says no

| feature | PostgreSQL | CockroachDB | MySQL | MariaDB | MSSQL | Oracle |
| --- | :--- | :--- | :--- | :--- | :--- | :--- |
| (any) / (all) quantifier |  |  | refused by the operator guard | refused by the operator guard | refused by the operator guard | refused by the operator guard |
| fts / plfts (full-text search) |  |  | refused by the operator guard | refused by the operator guard | refused by the operator guard | refused by the operator guard |
| cs (array contains) |  |  | statement emitted, engine rejects it | statement emitted, engine rejects it | no such column on this engine | no such column on this engine |
| adj (range adjacent) |  | no such column on this engine | no such column on this engine | no such column on this engine | no such column on this engine | no such column on this engine |
| set-returning routine |  | no such routine in the fixture | the engine has no routine that returns a result set | the engine has no routine that returns a result set |  |  |

## Notes

- **(any) / (all) quantifier** — compiles to = ANY(array); no array type on the other engines
- **JSON path filter** — each engine reads the path with its own JSON reader
- **type cast (::text)** — each engine compiles the cast to its own CAST(...) target type
- **match / imatch (regex)** — PostgreSQL ~ / ~*, MySQL REGEXP_LIKE(..., 'c' / 'i'), MariaDB REGEXP BINARY / CONCAT('(?i)', ...), SQL Server 2025 and Oracle 23 REGEXP_LIKE
- **fts / plfts (full-text search)** — PostgreSQL / CockroachDB only
- **cs (array contains)** — needs a PostgreSQL array/jsonb column
- **adj (range adjacent)** — needs a PostgreSQL range column/operand
- **upsert (merge-duplicates)** — ON CONFLICT on the PostgreSQL family, ON DUPLICATE KEY on MySQL/MariaDB, MERGE on MSSQL / Oracle
- **routines (RPC)** — each engine's catalog is read; arguments are positional outside PostgreSQL
- **set-returning routine** — PostgreSQL SETOF a table type, SQL Server a table-valued function, Oracle a pipelined function
- Every engine shares the same fixture tables; the JSON / array / range columns are
  created per engine in that engine's own spelling, so a `no` there reflects the type
  system rather than the fixture.
- SQLite is covered by the unit suite rather than this probe, because it needs no
  server; see `README.md` for its per-feature behaviour.

