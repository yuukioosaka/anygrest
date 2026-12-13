# Database compatibility

What anygrest can do on each supported engine. **Generated** from live servers by
`npm run compat:probe` (measurement) and `npm run compat:doc` (this page) on 2026-12-13; do not hand-edit.

`yes` means a real request against that engine returned a successful response.
`no` means the feature could not be served, and the reasons table says why. A `no` is
a property of the engine or of its type system, not of a missing code path, except
where the reason says otherwise.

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
| is.true / is.false (boolean literal) | yes | yes | yes | yes | yes | yes |
| count=exact | yes | yes | yes | yes | yes | yes |
| count=planned / estimated | yes | yes | yes | yes | yes | yes |
| order by a nested embed | yes | yes | yes | yes | yes | yes |
| inner join embed | yes | yes | yes | yes | yes | yes |
| spread embed (...) | yes | yes | yes | yes | yes | yes |
| Range header (partial content) | yes | yes | yes | yes | yes | yes |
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
| insert with return=minimal | yes | yes | yes | yes | yes | yes |
| insert a row id is generated for | yes | yes | yes | yes | yes | yes |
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
| (any) / (all) quantifier |  |  | refused by name (PGRST100) | refused by name (PGRST100) | refused by name (PGRST100) | refused by name (PGRST100) |
| fts / plfts (full-text search) |  |  | refused by name (PGRST100) | refused by name (PGRST100) | refused by name (PGRST100) | refused by name (PGRST100) |
| cs (array contains) |  |  | refused by name (PGRST100) | refused by name (PGRST100) | the engine has no array type (its JSON has no containment operator) | the engine has no array type (its JSON has no containment operator) |
| adj (range adjacent) |  | the engine has no range type | the engine has no range type | the engine has no range type | the engine has no range type | the engine has no range type |
| set-returning routine |  | no such routine in the fixture | the engine has no routine that returns a result set | the engine has no routine that returns a result set |  |  |

## Notes

- **is.true / is.false (boolean literal)** — engines without a boolean type bind 1 / 0 (tinyint, bit, number(1))
- **count=planned / estimated** — reads the planner estimate; needs VACUUM ANALYZE on the fixture
- **Range header (partial content)** — 206 with Content-Range when the slice is a real subset
- **(any) / (all) quantifier** — compiles to = ANY(array); no array type on the other engines
- **JSON path filter** — each engine reads the path with its own JSON reader
- **type cast (::text)** — each engine compiles the cast to its own CAST(...) target type
- **match / imatch (regex)** — PostgreSQL ~ / ~*, MySQL REGEXP_LIKE(..., 'c' / 'i'), MariaDB REGEXP BINARY / CONCAT('(?i)', ...), SQL Server 2025 and Oracle 23 REGEXP_LIKE
- **fts / plfts (full-text search)** — PostgreSQL / CockroachDB only
- **cs (array contains)** — needs a PostgreSQL array/jsonb column
- **adj (range adjacent)** — needs a PostgreSQL range column/operand
- **insert with return=minimal** — engines without RETURNING insert then re-read
- **insert a row id is generated for** — reads back the identity/sequence value the insert produced
- **upsert (merge-duplicates)** — ON CONFLICT on the PostgreSQL family, ON DUPLICATE KEY on MySQL/MariaDB, MERGE on MSSQL / Oracle
- **routines (RPC)** — each engine's catalog is read; arguments are positional outside PostgreSQL
- **set-returning routine** — PostgreSQL SETOF a table type, SQL Server a table-valued function, Oracle a pipelined function
- Every engine shares the same fixture tables; the JSON / array / range columns are
  created per engine in that engine's own spelling, so a `no` there reflects the type
  system rather than the fixture.
- SQLite is covered by the unit suite rather than this probe, because it needs no
  server; see `README.md` for its per-feature behaviour.
- ``refused by name (PGRST100)`` is a deliberate refusal: the operator is rejected
  before a statement is built, so the answer names what the engine cannot express.
  Its opposite is a 500, which this page never records as a limitation.
## Upstream spec replay

The matrix above answers "can this engine do it". The table below answers a
different question: does the response *match PostgREST* on that engine. It replays
the engine-independent subset of the upstream spec suite
(46 cases, measured 2026-12-13).

| engine | pass | fail | not applicable |
| --- | ---: | ---: | ---: |
| PostgreSQL | 46 | 0 | 0 |
| CockroachDB | 46 | 0 | 0 |
| MySQL | 45 | 0 | 1 |
| MariaDB | 45 | 0 | 1 |
| MSSQL | 46 | 0 | 0 |
| Oracle | 46 | 0 | 0 |

