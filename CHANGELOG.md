# Changelog

All notable changes to this project are documented here. This file starts at
0.3.0; the 0.1.x and 0.2.0 releases predate it.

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
