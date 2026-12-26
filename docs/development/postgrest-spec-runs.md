# Upstream PostgREST spec suite, run against anygrest

`PGRST_TEST_REMOTE` forwards every request the Haskell spec makes to a running
anygrest, so the suite itself is unchanged. This is the whole suite, not the
portable subset `npm run spec:cross` replays.

## How it is run

```powershell
$env:SPEC_PG_CONTAINER='spec-pg'
pwsh test/postgrest-spec/load-fixtures.ps1      # pristine fixtures

$env:DATABASE_URL='postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:5432/app'
$env:ANYGREST_SCHEMA='test'
$env:JWT_SECRET='reallyreallyreallyreallyverysafe'   # test-only: the spec suite's own secret
$env:PORT='4300'
$env:PGRST_DB_TX_ROLLBACK_ALL='true'            # else writes drift the fixtures
npm run dev:postgrest-spec
```

```bash
cd /mnt/c/repo/postgrest
PGRST_TEST_REMOTE=http://localhost:4300 cabal run test:spec
```

`PGRST_DB_TX_ROLLBACK_ALL=true` is not optional. Without it a write spec
commits and every later read asserts against drifted rows, which reads as
hundreds of unrelated failures: `items` came back `[]` because an earlier spec
had rewritten it to `0` and `11111`.

The query-plan media type is off by default (`dbPlanEnabled: false`, as in
PostgREST). To run `PlanSpec`, start the server with `DB_PLAN_ENABLED=true`
(the spec server example's switch) so the shared server offers the plan; the
plan specs themselves register their own server with the setting on.

## Result

**2688 examples, 568 failures, 2 pending.** Every example runs twice, once per
pipeline mode, so 247 are distinct.

Most of what fails cannot pass against one long-running server:

| Cause | Specs | Why |
| --- | --- | --- |
| A different `AppConfig` per spec | `MultipleSchemaSpec` 31, `AudienceJwtSecretSpec` 17, `RollbackForcedSpec` 14, `RollbackDisallowedSpec` 10, `Preferences.*` 12, `ExtraSearchPathSpec` 7, `QueryLimitedSpec` 7, `RpcPreRequestGucsSpec` 6, `OpenApi.*` 15, and `AggregateFunctionsSpec`'s `disallowed` half | `PGRST_TEST_REMOTE` reaches one server with one config; each of these registers its own. Upstream panics outright on `MultipleSchemaSpec` in remote mode ("can't test specs that require a custom schema cache"). |
| A different JWT secret or algorithm | `AuthSpec` 18, `Auth.AsymmetricJwtSpec`, `BinaryJwtSecretSpec`, `NoJwtSecretSpec`, `NoAnonSpec`, `JwtCacheSpec` | Each needs a server started *with* that secret. |
| PostGIS | `PostGISSpec` 12 | Needs the extension and its own fixtures in the exposed schema. |

## Failures that are not config artefacts

| Spec | Distinct | Symptom |
| --- | --- | --- |
| `PlanSpec` | 15 | 88 examples (44 per pipeline mode), 30 failures; the 15 distinct ones are listed below. |
| `QuerySpec` | 3 | see below |
| `ErrorSpec` | 6 | `details`/`hint` text differs from `pg`'s. |
| `CustomMediaSpec` | 4 | custom media types on embeds. |
| `CorsSpec` / `OptionsSpec` / `HttpHeaderSpec` | 5 | header sets. |
| `ObservabilitySpec`, `PreparedStatementsSpec`, `UnicodeSpec`, `RangeSpec`, `SingularSpec`, `InsertSpec`, `UpdateSpec`, `RpcSpec` | 1 each | single examples, not yet diagnosed. |

### QuerySpec: the three distinct failures

Out of **430 examples**, everything else passes — filters and their operators,
`not.`, `is.`, `any`/`all`, embeds of every kind, ordering with nulls
first/last, computed columns, partitioned tables, views, empty embeds.

1. **`requesting parents and children`** — `Content-Length` 131 where upstream
   sends 141, with the same body. The difference is in serialisation
   (whitespace or an encoding detail), not in the data.
2. **`fails safely on user trying to use ilike operator on data reps column`** —
   the `42883` body sets `details` to `null` and folds PostgreSQL's advisory
   text into the message. Upstream keeps them apart:
   `details: "No operator of that name accepts the given argument types."`,
   `hint: "You might need to add explicit type casts."`.
3. **`filters, orders or limits do not work with aliased embeded entities using
   the target name`** — expects `400 PGRST108`; anygrest answers `200` and
   resolves the target name anyway. Runs only with
   `url-use-legacy-target-names=false`.

## QuerySpec: failures that are PostgreSQL-only

`QuerySpec` alone, re-run on MySQL (430 examples, 328 failures). After
removing the operators no other engine has (`fts`/`plfts`/`phfts`/`wfts`,
`cs`/`cd`, `any`/`all`) the failures that remain are of two kinds. The second
is the PostgreSQL-only set: the expected *error code* is a PostgreSQL SQLSTATE
that no other engine raises, so the status and body can never match.

| PostgreSQL-only cause | Examples | Expected error |
| --- | --- | --- |
| Infinite recursion | 1 | `42P17` from `infinite recursion detected in rules for relation` |
| Bad cast | 2 | `42704` (`type "fakecolumntype" does not exist`, `type "_int4" does not exist`) |
| Computed columns | 4 | `42703` `column items.always_true does not exist` (x2); `PGRST202` for the RPC `search(id)` (x2) |
| Empty `in` value | 1 | `22P02` `invalid input syntax for type integer: ""` |
| Text parser | 1 | `22007` `invalid input syntax for type timestamp with time zone` |
| `ilike` on a data-rep column | 1 | `42883` `operator does not exist: public.color ~~* unknown` |

Ten examples in all. The rest of the 328 split as follows:

| Cause | Examples | Compats as YES | Can be served |
| --- | --- | --- | --- |
| PGRST100 unsupported operator (`fts`/`plfts`/`phfts`/`wfts`, `cs`/`cd`, `any`/`all`) | 30 | no (table says no) | no, by design |
| PGRST200 missing relationship (views, partitioned tables) | 22 | embed = yes | **yes** (the fixture/lexicon gap) |
| PGRST205 missing table (`authors_w_entities`, `projects_dump`, partition children) | 6 | read = yes | **partly** (converter gap) |
| PGRST204/PGRST202 computed column/function | 5 | n/a | yes once computed columns port |
| Header mismatch (Content-Length/Content-Range/Content-Location order) | 15 | yes | **yes** |
| `matches with equality` series returning `503 PGRST000` | 5 | yes | server health, not a spec gap |
| Body mismatch: ordering, nulls, jsonb operator formatting, cast rendering | 68 | yes | **yes**, in the query compiler |
| Remaining status/body mismatches | ~177 | yes | individual gaps |

The `503 PGRST000` rows in the table above (the `Filtering response` equality
series) are a container that stopped mid-run; the healthy re-run of the same
file gives 328 not 331. They are not a code defect and are recorded so the
next measurement does not chase them.

## Other engines

The suite is PostgreSQL-only by construction: its fixtures declare 118
functions, 28 domains, 16 casts and 6 extensions, and the specs use `EXPLAIN`,
`pg_safeupdate`, `ltree`, PostGIS and PostgreSQL error codes throughout. It
nevertheless runs unchanged against every engine, because `PGRST_TEST_REMOTE`
only forwards HTTP requests. The fixtures are converted per engine by
`test/integration/upstream-fixtures.ts`, which rewrites what each catalogue
needs and skips what cannot exist there.

```powershell
npx tsx test/integration/upstream-fixtures.ts mysql --write   # -> $env:TEMP\upstream-mysql-{schema,data}.sql
```

Load those two files into a database, point anygrest at it with
`ANYGREST_SCHEMA` set to the schema that holds them, and run the suite against
its port with `PGRST_TEST_REMOTE`. `PGRST_DB_TX_ROLLBACK_ALL=true` is mandatory
here too.

The scores below are a *reachability* record, not a conformance claim: they
show how much of the suite each engine can reach at all, and every failure in
the gap is traceable to a fixture or a PostgREST-on-PostgreSQL behaviour that
has no counterpart there.

| Engine | Examples | Failures | Tables loaded |
| --- | --- | --- | --- |
| PostgreSQL | 2688 | **567** | 470 objects, pristine |
| CockroachDB | 2688 | 2167 | all 488 statements |
| MariaDB | 2688 | 2158 | 206 |
| MSSQL | 2688 | 2091 | 205 (94 FKs) |
| Oracle | 2688 | 2318 | 211 (104 FKs) |
| MySQL | 2688 | 2256 | 279 (97 FKs) |

### QuerySpec on MySQL

`QuerySpec` alone, 426 examples (every example runs twice, so there are 213
distinct cases). The table records the three measurements that followed the
fixture work described below.

| Revision | Failures | Tables | Foreign keys |
| --- | --- | --- | --- |
| converter aborted at the first error | 337 | 18 | 20 |
| every statement loads | 292 | 279 | 33 |
| column-level `references` lifted | 244 | 279 | 113 |
| `nullsfirst` / `nullslast` written as `is null` | 234 | 279 | 113 |
| binary collation, full dataset load (430 examples) | 328 | 288 | 113 |
| case-sensitive `like`, in-place `*` expansion, dotted-name quoting, fixture replay | **200** | 288 | 113 |

The 200 are the figure below; the 328 was the first run after the fixture
finally loaded in full.

### Identifier case and dotted names on MySQL

The schema cache folded every MySQL/MariaDB name to lower case, on the
assumption that the engine is case-insensitive. A server running with
`lower_case_table_names = 0` (the Linux default, and what the image uses)
keeps the spelling, so `/Escap3e;` and `/Server Today` produced SQL for
`escap3e;` and answered 500. Introspection now reads
`@@lower_case_table_names` and skips the fold when it is `0`.

`oneIdentifier` built a knex query compiler to quote a column name that holds
a dot; the MySQL compiler reads `this.single` from the builder it is handed,
so a column such as `:arr->ow::cast` threw a `TypeError` and answered 500. It
now uses the client's own `wrapIdentifierImpl`.

The remaining 234 split into four causes, in order of size:

| Cause | Examples | What it is |
| --- | --- | --- |
| Operator not supported | 60 | 40 are full-text (`fts`, `plfts`, `phfts`, `wfts`), which has no MySQL counterpart at all; 4 are `cs`/`cd` (array contains), 4 are `any`/`all` over a scalar list, 4 are `match` |
| Missing relationship | 54 | every one is a **view** (`projects_view`, `player_view`, `being`): a view column that selects a foreign key column has no relation of its own, and MySQL does not record one |
| Missing table | 20 | tables the fixture only creates through `create table ? as select`, or whose DDL uses a PostgreSQL-only type |
| Everything else | 100 | individual gaps: computed columns, RPC 404s, one PostgreSQL error-code test (`42P17`) that no other engine can reproduce |

### The two defects that cost the most

**`docker exec -i mysql < file` stops at the first error.** MySQL has no
`--force` for a redirected script, so a single bad statement truncates
everything after it. `CREATE TABLE private_table ()` -- legal on PostgreSQL and
nowhere else -- silently dropped 205 of the fixture's 223 tables. The loader
must therefore drop the database, regenerate, load, and then *assert the object
count*: a load that "succeeded" with 18 tables is indistinguishable from a
converter bug otherwise.

**MySQL parses a column-level `references` and silently discards it.** No error,
no warning, no foreign key:

```sql
create table fk_probe (id int primary key, client_id int REFERENCES clients(id));
-- fk_probe is created; information_schema.key_column_usage has no row for it
```

The fixture declares most of its relationships inline, so 80 foreign keys were
missing. `projects` had no key to `clients` and `tasks` none to `projects`, so
every embedded resource in the specs answered `PGRST200 Could not find a
relationship`. The converter now lifts each inline clause into a table-level
`constraint ... foreign key ...`, which both MySQL and MariaDB honour.

### `nullsfirst` / `nullslast` has no MySQL spelling

PostgREST writes `ORDER BY x DESC NULLS LAST`; MySQL, MariaDB, SQL Server and
SQLite have no `NULLS FIRST|LAST` and sort NULL as the smallest value, so the
clause was a syntax error and the request answered 500. `applyOrderTerms` now
reads `dialectCapabilities(dialect).nullsOrdering` and, where the clause does
not exist, writes the order it asks for as a leading `x IS NULL` term:

```sql
-- order=client_id.desc.nullslast
order by `client_id` is null asc, `client_id` desc
```

PostgreSQL is the only engine where the suite is meaningful, and it is already
at 567. Everything else is a reachability record: the number of tables the
fixture yields on that engine tracks how much of the suite can even be asked.
MySQL and MariaDB now load more tables than SQL Server and Oracle but still
score worse, because the 135 fixture *functions* cannot exist there -- `RpcSpec`
and the computed-column half of `QuerySpec` answer 404 for every example
instead of exercising the engine.

An earlier revision of this page reported 18-174 tables and 2470-2167 failures.
Six converter defects were behind it, and every one of them silently changed
the schema rather than failing loudly:

| Defect | Effect |
| --- | --- |
| The statement splitter did not know about `"quoted identifiers"` | `"Escap3e;"` ended the statement at the `;` inside its name, mangling that table and everything after it |
| The splitter read any `$` as a dollar-quote opener | the table `do$llar$s` started a quote that swallowed the rest of the file: 486 statements parsed where there are 736 |
| `unqualify` stripped only `test.`/`public.` | `references private.articles` pointed at a schema the target reads as a *database*, so `alter table` failed with `1049 Unknown database` |
| `alter table only` was passed through | MySQL/MariaDB read `ONLY` as a syntax error, dropping every primary and foreign key |
| The type arm of `retype` matched a single word | the column named `double` consumed its own name, leaving `double precision` (not a MySQL type) in the statement |
| `create table … partition of` was passed through | PostgreSQL declarative partitioning has no counterpart in the targets |

`json_table` became a reserved word in MySQL 8.0 and is now quoted, and SQL
Server needs `IDENTITY_INSERT` -- with an explicit column list -- around each
insert into an `identity` table, which the converter emits.

### What the converter has to change

| Target | Rewrites |
| --- | --- |
| CockroachDB | nothing: the pg_dump SQL loads as-is; `cockroach sql` needs one file per statement because it stops at the first error otherwise |
| MySQL / MariaDB | `"ident"` -> `` `ident` ``, schema prefixes dropped, `::type` casts stripped, 18 types aliased (`serial`, `text`, `jsonb`, `uuid`, `bool`, `bytea`, ...), `truncate ... cascade` -> `truncate table` |
| MSSQL | `"ident"` -> `[ident]`, `E'...'` -> `'...'`, `float` for `double`, `GO` between statements (`create view` must lead its batch), `rename` dropped, explicit column lists so `IDENTITY_INSERT` accepts the fixture's ids |
| Oracle | same as MSSQL minus the `GO`/`IDENTITY_INSERT` handling; the schema is the login itself |

### Loading the fixtures into Oracle

An Oracle load fails in a way none of the other engines do, and the cause is
not the SQL: SQL\*Plus re-executes the previous statement buffer for every bare
`/` line, and treats a lone `;` on its own line the same way. The fixture has
one such line (the end of `datarep_todos_computed`), which silently re-ran a
`create table`, produced four `ORA-00955 name is already used by an existing
object` errors and dropped one view. Feeding the file with `sqlplus @file`
after writing it to disk, and never through a stdin pipe *and* `@`, is what
makes the load reproducible. A clean load reaches **211 tables and 104 foreign
keys**; it was 72 tables before the fixes below.

The remaining schema-level errors are all Oracle refusing a PostgreSQL
spelling, and each is silenced by a rewrite in `oracleDialect`:

| Error | Cause | Rewrite |
| --- | --- | --- |
| `ORA-00902 invalid datatype` | an unnamed table constraint: Oracle reads `constraint foreign key (a) ...` as a column named `constraint` | the constraint is named after its table and ordinal |
| `ORA-00902 invalid datatype` | a column named after its own type is quoted with backticks | quoted as `"NAME"`, upper-cased |
| `ORA-02267 column type incompatible` | the FK column type differs from the referenced key | retyped to match, case-insensitively |
| `ORA-03076 unexpected item DEFAULT` | `not null default ''` — Oracle wants `default` first | the two are exchanged |
| `ORA-04044 ... not allowed here` | `default now()` | `default systimestamp` |
| `ORA-01735 invalid ALTER TABLE option` | one `alter table` carrying several comma-led `add` arms | one statement per arm, table name repeated |
| `ORA-00907`, `ORA-00936`, `ORA-00911` | `limit 1`, `true`, `a % b`, fractional-second literals | `rownum`, `1`, `mod(a, b)`, `to_timestamp(..., 'YYYY-MM-DD HH24:MI:SS.FF')` |

The two errors that remain are not DDL problems: `ORA-00936`/`ORA-00907` come
from a view body the fixture writes for PostgreSQL's parser, and the data-side
`ORA-02291 parent key not found` is the fixture inserting rows in an order
PostgreSQL tolerates because its foreign keys are checked at commit.

### Engine gaps found while running this

Two real defects surfaced only because a server had to be started on each
engine:

- `src/server.ts` accepted `postgres`, `cockroachdb`, `mysql`, `mariadb` and
  `sqlite` only, so `sqlserver://` and `oracle://` could not start it at all.
  It also ignored `ANYGREST_SCHEMA`, so there was no way to point it at a
  schema other than `public`.
- `src/db/knex.ts` passed the `sqlserver://` string straight to Knex, which
  hands it to `tedious`; that driver rejects a URL outright
  (`config.options.port must be of type number`). The URL is now parsed into
  `{ server, user, password, options: { port, database } }`.

### QuerySpec on every engine

`QuerySpec` alone, 426 examples per engine, measured after each engine's
fixture load had stabilised. The suite is manual: it needs a live server on
each engine, so it is not part of CI.

### Full-suite run, every engine, December 2026

All six engines, every spec file (2688 examples each), after the array-column
fixture cut and the QuerySpec rerun. Object counts are from the live database
at the time of the run.

| Engine | Tables | Foreign keys | Failures | vs QuerySpec-only |
| --- | --- | --- | --- | --- |
| PostgreSQL | 470 objects | pristine | **569** | 30 |
| CockroachDB | 78 | 62 | **2211** | 266 |
| MSSQL | 209 | 102 | **2030** | 332 -> 272 -> 270 |
| MySQL | 288 | 128 | **2200** | 234 -> 296 |
| Oracle | 224 | 106 | **2176** | 292 -> 276 -> 274 |
| MariaDB | 88 | 36 | **2349** | 370 -> 420 |

The two columns on the right are the earlier QuerySpec-only numbers, recorded
before and after the array-column fixture cut. The full-suite totals are
dominated by the PostgreSQL-only families (`RpcSpec`, `PlanSpec`, `Explain`,
`Ltree`, `PostGIS`, `Transaction`, ...) and are a reachability record, not a
conformance claim.
| MSSQL | 209 | 102 | 332 -> 272 -> **270** |
| Oracle | 217 | 111 | 292 -> 276 -> **274** |

The MSSQL and Oracle columns show the effect of the two defects below: the
first arrow is the integer aliases, the second the boolean serialization. No
fixture changed between the three numbers.

### Full-suite run, MySQL / MSSQL / Oracle, 16 December 2026

Re-run after the MySQL identifier-case fix and the full fixture replay, with
the current code. Each engine loads the fixture from scratch: MySQL 288
tables, MSSQL 209 tables / 102 foreign keys, Oracle 217 tables / 50 views /
111 foreign keys. `QuerySpec` alone is the same date: MySQL 200, MSSQL 308,
Oracle 278 (430 examples each).

| Engine | Examples | Failures | Distinct (÷2) | Pending |
| --- | --- | --- | --- | --- |
| MySQL | 2688 | **1932** | 966 | 2 |
| MSSQL | 2688 | **2044** | 1022 | 2 |
| Oracle | 2688 | **2191** | 1095 | 2 |

Every example runs twice (pipeline mode on/off), so distinct failures are
about half. The failures are dominated by the families that cannot exist
outside PostgreSQL — `RpcSpec` (284 on every engine: the 135 fixture routines
are absent), `PlanSpec` (86), `MultipleSchemaSpec` (62), the three
`Rollback*Spec` (54 each), `AggregateFunctionsSpec` (74), `CustomMediaSpec`
(68), `PostGISSpec` (24) — plus `QuerySpec` (268 / 304 / 322), whose own
breakdown is the section above.

The largest families, counted in both pipeline modes:

| Family | MySQL | MSSQL | Oracle |
| --- | --- | --- | --- |
| QuerySpec | 268 | 304 | 322 |
| RpcSpec | 284 | 284 | 284 |
| InsertSpec | 104 | 116 | 116 |
| PlanSpec | 86 | 86 | 86 |
| EmbedDisambiguationSpec | 63 | 74 | 86 |
| AggregateFunctionsSpec (allowed) | 74 | 74 | 74 |
| OpenApiSpec | 70 | 74 | 78 |
| JsonOperatorSpec | 70 | 70 | 68 |
| CustomMediaSpec | 68 | 68 | 68 |
| UpdateSpec | 54 | 66 | 72 |
| UpsertSpec | 50 | 66 | 74 |
| RangeSpec | 56 | 64 | 67 |
| MultipleSchemaSpec | 62 | 62 | 62 |
| AndOrParamsSpec | 39 | 48 | 78 |

The PGRST codes in the failures are likewise the same three on every engine,
led by `PGRST202` (458 — the absent fixture routines), then `PGRST200`
(relationship/view inference, 116-144), `PGRST500` (136-198, dominated by
`JsonOperatorSpec`'s JSON-path selects and `RelatedQueriesSpec`'s `is` on an
embed), `PGRST123` (58-72), `PGRST100` (66-76), `PGRST205` (22-110) and
`PGRST204` (14-45).

### The two defects that cost the most across the engines

**The integer family was missing from the MSSQL and Oracle type aliases.**
`TYPE_ALIASES.mssql` and `TYPE_ALIASES.oracle` in the fixture converter had no
`int`, `integer`, `bigint`, `smallint` or `numeric` entry, so every column
declared `id int` -- which in the fixture is *every* primary key -- fell through
to `UNKNOWN_TYPE` and became `nvarchar(255)` / `varchar2(255)`. The damage then
spread: `alignForeignKeyTypes` retypes an FK column to match the key it points
at, so it dragged every referencing column to a string as well. Counting
`"id":"\d+"` occurrences (an id rendered as text) in a QuerySpec run gave
MSSQL 378 and Oracle 238, against 6 on MySQL and CockroachDB. Adding the aliases
took MSSQL 332 -> 272 and Oracle 292 -> 276, and the same run now renders each
primary key as a number.

The PostgreSQL family needed the opposite guard. `UNKNOWN_TYPE` is the empty
string for those targets, so an unaliased type was silently *deleted*:
`id bigserial primary key` became `id  primary key`. `retype()` now hands a
PostgreSQL-family target the type as written whenever the alias table has no
entry for it.

**A boolean has no type of its own on Oracle, MySQL or MariaDB.** The fixture's
`bool` becomes `number(1)` on Oracle and `tinyint(1)` on MySQL and MariaDB (MSSQL
has `bit`); the driver hands all three back as `1` and `0`, where PostgreSQL's
`to_json` writes `true` and `false`. `/chores` therefore answered

```json
{"id":1,"name":"take out the garbage","done":1}
```

on Oracle, MySQL and MariaDB while PostgreSQL answered `"done":true`.

`src/sql/serialize.ts` had no boolean kind at all, so the numeric form could
never be recognised. There is one now, and the non-PostgreSQL engines that have
no boolean type get a serializer that converts *only* the columns whose declared
type spells a boolean numerically (`tinyint(1)`, `number(1)`, `bool`, `bit`).
Everything else in those rows is already the response's value, so it is left
alone -- which is why this is a separate path from `serializerFor`, whose whole
job is converting a PostgreSQL driver's text output.

Oracle reports the type as plain `number` in `all_tab_cols`; the precision lives
in a separate column. `ORACLE_OBJECT_COLUMNS_SQL` now emits `number(1)` rather
than `number`, the way `oracleTypeName` already spelled an argument type. MSSQL's
`bit` already arrives as a real boolean and is not touched.

`/chores` now answers the same thing on all six engines:

```json
[{"id":1,"name":"take out the garbage","done":true},
 {"id":2,"name":"do the laundry","done":false},
 {"id":3,"name":"wash the dishes","done":null}]
```

## Re-running from a known fixture (16 December 2026)

The QuerySpec numbers on MySQL and Oracle moved between identical commands
(MySQL 200 -> 276, Oracle 278 -> 326). That was not noise in the results: the
fixture itself had changed. The spec suite writes to its fixture
(`safe_update_items`, `authors`, `items`), so the only reason a run leaves the
database as it found it is `db-tx-rollback-all`, which the server reads as
`PGRST_DB_TX_ROLLBACK_ALL`. `src/server.ts` -- the launcher the non-PostgreSQL
engines are served with -- never read it (only `examples/postgrest-spec`
did), so every write spec committed. The next run then asserted against rows a
previous run had rewritten, and which write specs happened to run first
decided what the run saw.

Three things make a re-run reproduce the last one:

1. **`PGRST_DB_TX_ROLLBACK_ALL` reaches the server.**
   `src/server.ts` now passes `PGRST_DB_TX_ROLLBACK_ALL=true` and
   `PGRST_DB_TX_ALLOW_OVERRIDE=false` through as `txRollbackAll` /
   `txAllowOverride`, as `examples/postgrest-spec/server.ts` already did.
   `examples/postgrest-spec/server.ts` itself now takes its engine from the
   `DATABASE_URL` scheme (`clientFromUrl` in `src/db/knex.ts`), so every engine
   runs the *same* spec configuration rather than a reduced copy of it.
2. **The fixture is reloaded from scratch.** `test/postgrest-spec/reload-fixtures.ps1`
   regenerates `upstream-<engine>-{schema,data}.sql`
   (`test/integration/upstream-fixtures.ts <engine> --write`) and reloads the
   container (`reload-fixtures.sh`): MySQL/MariaDB drop and recreate the
   database, MSSQL drops and recreates it, Oracle drops the login's objects.
   The reload also creates the spec suite's anonymous role
   (`postgrest_test_anonymous`, `SpecHelper.hs` `baseCfg`'s `configDbAnonRole`):
   PostgreSQL's fixture ships it, the converted fixture has no roles, and
   `SET ROLE` (Oracle) / `EXECUTE AS USER` (MSSQL) fails without it. Grants:
   `db_datareader`/`db_datawriter` + `EXECUTE` on MSSQL; all fixture tables,
   views and routines on Oracle.
3. **One command does both.** `test/postgrest-spec/serve-spec.ps1` starts (or
   stops) the spec server for an engine with the spec settings and
   `db-tx-rollback-all` on; `run-spec.ps1 -Restart` calls it with `-Reload` for
   each selected engine before running:

```powershell
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1 -Engines mysql,mssql,oracle -Match Feature.Query.QuerySpec -Restart
```

Two generator defects surfaced once the fixture was reloaded cleanly and the
reloaders were made to assert on row counts:

- `identityWrap` (MSSQL `IDENTITY_INSERT`) matched only `INSERT INTO t VALUES`;
  `columnListPass` writes the column list first, so no `SET IDENTITY_INSERT`
  was emitted and `items` loaded empty (0 rows). It now accepts the list.
- `now()` stayed `now()` on MSSQL (`'now' is not a recognized built-in function
  name`); `mssqlDialect` spells it `getdate()` the way `oracleDialect` spells
  `systimestamp`.

### Result: the same run twice

With the fixture reloaded and `db-tx-rollback-all` on, QuerySpec (430
examples) gives the same numbers twice in a row, and the failure lists match
line for line (`Compare-Object`: 0 differences):

| Engine | Run 1 | Run 2 | Run 3 (after `-Restart`) |
| --- | --- | --- | --- |
| MySQL | 196 | 196 | 196 |
| MSSQL | 266 | 266 | 266 |
| Oracle | 276 | 276 | 276 |

The earlier figures (200 / 308 / 278 before the drift, 276 / 308 / 326 after
it) are superseded by these. They are lower because the fixture now loads
whole: MSSQL `items` is its 15 rows (identity inserts fixed), the anonymous
role is real on MSSQL and Oracle, and the server configuration is the example
server's rather than a reduced set of settings.

| Engine | Tables | Views | FKs | `items` / `authors` rows |
| --- | --- | --- | --- | --- |
| MySQL | 288 | - | - | 15 / 10 |
| MSSQL | 221 | - | 109 | 15 / 10 |
| Oracle | 220 | 51 | 111 | 15 / 10 |

After the three runs the row counts are still 15 / 10 on each engine: the
fixture is unchanged by a run.

### QuerySpec rerun, 17 December 2026

A further round of fixture conversion fixes (Oracle schema load now clean,
MSSQL and Oracle constraint/identifier spellings, partition children taken from
the parent's converted declaration, `IN` tuple form for composite keys and
`is.unknown` on engines without boolean literals), measured with the fixture
reloaded from scratch and `db-tx-rollback-all` on:

| Engine | QuerySpec failures | Tables | Views | FKs | `items` / `authors` rows |
| --- | --- | --- | --- | --- | --- |
| MySQL | **194** (from 196) | 288 | - | - | 15 / 10 |
| MSSQL | **198** (from 266) | 232 | - | 122 | 15 / 10 |
| Oracle | **266** (from 276) | 232 | 56 | 122 | 15 / 10 |

Oracle's schema load went from 26 to 0 errors and its data load from 49 to 2
(the two remaining are one duplicated `children` row from the merged
`v1.parents`/`v2.parents` fixtures). MSSQL's data log keeps 54 benign
`Msg 4712` truncate warnings. The logs are
`docs/development/spec-runs/<engine>-Feature-Query-QuerySpec-<date>.log`
(local, git-ignored).

### Other spec families, 18 December 2026

The QuerySpec replay was extended to the write and range families on MySQL,
MSSQL and Oracle (fixture reloaded, `db-tx-rollback-all` on, servers restarted
with the current code). Counts are failures of the whole family; the logs are
`docs/development/spec-runs/<engine>-Feature-Query-<name>-<date>.log`
(local, git-ignored).

| Spec | Examples | MySQL | MSSQL | Oracle |
| --- | ---: | ---: | ---: | ---: |
| `InsertSpec` | 148 | 94 | 86 | 102 |
| `UpdateSpec` | 108 | 42 | 48 | 38 |
| `UpsertSpec` | 90 | 22 | 46 (54) | 48 (70) |
| `DeleteSpec` | 28 | 4 | 4 | 4 |
| `RangeSpec` | 86 | 30 | 30 | 42 |
| `SingularSpec` | 56 | 15 | 19 | 17 |
| `AggregateFunctionsSpec` | 82 | 50 | 34 | 28 |

Most remaining failures are fixture gaps shared with QuerySpec: PostgreSQL-only
types and semantics (`money` with a currency sign, `jsonb`, computed columns,
`getitemrange`/`getproject` routines the converter does not create, partition
tests) and messages that name the schema (`test` against `upstream`/`dbo`/
`UPSTREAM`). Two were fixed:

- **MSSQL / Oracle `MERGE` upsert** emitted `when matched then when not
  matched …` (an empty matched branch) for `ignore-duplicates` and for a
  payload of key columns only; `MERGE` rejects it, and Oracle refuses to update
  an `ON` column (`ORA-38104`). The matched branch is now omitted in those
  cases. UpsertSpec: MSSQL 54 → 46, Oracle 70 → 48.
- **PUT with a folded key column** (`?name=eq.Go` on a catalogue key `NAME`)
  answered `405 PGRST105`; the key filter is now matched the way the engine
  compares identifiers (`isCaseInsensitive`).

### Fixture-derived fixes, 18 December 2026 (second pass)

Fixtures reloaded for all three engines (`reload-fixtures.ps1`), servers
restarted. Failures of the whole family:

| Spec | Examples | MySQL | MSSQL | Oracle |
| --- | ---: | ---: | ---: | ---: |
| `InsertSpec` | 148 | 88 (94) | 84 (86) | 100 (102) |
| `UpdateSpec` | 108 | 42 | 38 (48) | 38 |
| `UpsertSpec` | 90 | 20 (22) | 38 (54) | 38 (70) |
| `DeleteSpec` | 28 | 4 | 4 | 4 |
| `RangeSpec` | 86 | 30 | 30 | 42 |
| `SingularSpec` | 56 | 15 | 17 (19) | 17 |
| `AggregateFunctionsSpec` | 82 | 38 (50) | 34 | 28 |

- **PK-less upsert with `resolution=merge-duplicates`** (`upsertWithoutTarget`)
  returned 500 on all three: it went through the PostgreSQL-only `RETURNING`
  path (and Oracle's single out-bind form). MySQL/MariaDB/Oracle now insert and
  return the payload rows; SQL Server inserts with `OUTPUT INSERTED.*`.
- **Mixed-case quoted table/column names** (`"UnitTest"`): Oracle no longer
  folds names that are neither all-lower nor all-upper; SQL Server reads the
  database collation and treats names as case-sensitive on a `_CS_` collation.
- **MSSQL `serial`**: identity columns cannot be updated in place, so the
  converter emits a sequence default (`default next value for [...]`) plus a
  sync of each sequence past its table's rows in the data script.
- **`money`**: mapped to a text type (varchar) on the three targets, since the
  crate writes `'$3.99'`.
- **References on leading-comma column lines** (`, col int references t(id)`)
  are now lifted to table constraints like trailing-comma ones, with trailing
  `not null` kept on the column. This adds the FKs of many fixture tables.
- **`default next value for ...`** is treated as a default by `padDefaults`.

### Oracle JSON columns, 18 December 2026

The Oracle fixture maps `json`/`jsonb` to Oracle's own `json` type (with its
default) instead of `clob`, so reads return the parsed document and a write
binds the document's text on the drivers that cannot bind a JavaScript object
(`sanitizeWriteValues`). Oracle `QuerySpec`: 176 → 174 failures.

### Singular error content type, 18 December 2026

The 406 of a singular request with no or several rows answered with the
request's `application/vnd.pgrst.object+json` media type; an error body is
always `application/json`, as the write-negative paths already did.
SingularSpec: MySQL 15 → 14, MSSQL 17 → 16, Oracle 17 → 16.

### MERGE upsert representation, 18 December 2026

On MSSQL and Oracle (which use `MERGE`), an upsert on a conflict target that is
not the primary key (`?on_conflict=unique_key` on a table with no PK) answered
an empty representation, and an `ignore-duplicates` upsert returned the skipped
rows too:

- `insertRows` took the "PK-less resolution without a target" path whenever the
  table had no PK, even with a conflict target, and `upsert.values` was empty
  for engines that return no row. The read-back by the conflict target now
  applies whenever a target exists and the engine returned no rows.
- `upsertWithMerge` filters `ignore-duplicates` rows the targets matched before
  the statement ran (they are skipped, the matched branch is omitted), so the
  representation and count cover the inserted rows only.

UpsertSpec: MSSQL 38 → 20, Oracle 38 → 20 (the remaining ten are shared with
MySQL: PostgreSQL `money` formatting and generated surrogate keys without a
supplied key).

### PATCH that moves the primary key, 18 December 2026

On the engines without `RETURNING`, a `PATCH` writing the primary key itself
read the representation back by the key selected before the statement (the old
key), which no longer matched the row. The new key from the payload is used
when it names a single-column primary key. UpdateSpec: MySQL 42 → 38,
MSSQL 38 → 34, Oracle 38 → 34.

### HTML form body values, 18 December 2026

An `application/x-www-form-urlencoded` body carries one row of text values
(`InsertSpec.hs` "from an html form, accepts disparate json types"). PostgreSQL
coerces each text on its way into the column via the type's input function, so
`boolean=false` and `integer=13` land as `false` and `13`; MySQL (strict mode)
and Oracle refused `'false'` in a boolean column with `22P02`/500. On the
engines without PostgreSQL's implicit text coercion (`mysql`, `mariadb`,
`mssql`, `oracle`), `sanitizeWriteValues` now reads a text value by the
column's type: `'true'`/`'t'`/`'1'` and `'false'`/`'f'`/`'0'` in a
boolean-spelled column become `1`/`0` (a real boolean on SQL Server's `bit`,
which accepts the word), and a numeric text in a numeric column becomes the
number. The numeric conversion also lets the MySQL insert identify the written
row: the payload names the key as text (`'13'`), the driver reports `insertId`
`0` for an explicitly keyed insert, and only a numeric payload key is taken as
the key to read the representation back by.

InsertSpec on MySQL: 88 → 84 (the four examples of the `menagerie` html-form
section). MSSQL and Oracle are unchanged (84, 100; Oracle's `menagerie` fixture
still has the mixed-case columns of the oracle conversion). The other write
and read families were re-run with no change.

### Surrogate-key upserts and the Oracle `menagerie` fixture, 18 December 2026

- **Oracle `menagerie` mixed-case fixture**: the PostgreSQL fixture quotes
  reserved lower-case column names (`"integer"`, `"varchar"`, `"date"`), and
  the oracle conversion left the quotes lowercase while anygrest's Oracle
  identifier folding upper-cases an unquoted all-lower name (`"INTEGER"`), so
  every `menagerie` request answered `42703` (`ORA-00904`). Reserved quoted
  names are now upper-cased on Oracle; the fixture was regenerated and
  reloaded. InsertSpec Oracle: 100 → 92, RangeSpec 42 → 34, SingularSpec
  16 → 15.
- **`missing=default` upsert on a surrogate key** (MSSQL, Oracle, MySQL): a
  payload row that omits a generated key has no target value to match or read
  back. On MSSQL/Oracle the row is now a plain insert (`insert … returning` /
  Oracle's PL/SQL block), because `MERGE` cannot report the generated key and
  its `ON` clause cannot bind a column the source does not have; rows that
  carry the targets still go through `MERGE`, and the lookup rows use the
  payload before defaults are resolved (an identity `DEFAULT` placeholder had
  become `NULL`, failing with `ORA-01400`). On MySQL the statement's
  `insertId` supplies the generated key. `targetsExisting` no longer gives up
  on the whole row set when one row omits a target — that row matches nothing,
  the others are still probed.
- **`ignore-duplicates` on MERGE**: the matched branch is now omitted whenever
  the resolution is `ignore-duplicates` (previously only for a key-only
  payload), so a matched row is left as it stands.
- **`?columns=` with folded names**: the written columns were compared exactly,
  so an Oracle payload (`id`, `name`) against catalogue names (`ID`, `NAME`)
  was filtered out and every column got a default. `pickWriteColumns` and
  `fillPayloadColumns` now compare case-insensitively.

UpsertSpec: MySQL 20 → 8, MSSQL 20 → 8, Oracle 20 → 10 (the rest are the
`money`/`char` representation of the composite-key upserts). InsertSpec is
unchanged where it was (MySQL 84, MSSQL 84, Oracle 92); Update, Delete,
Singular, Range, Query were re-run with no regression (MySQL QuerySpec
162 vs 156 is the reverted computed-columns feature, not this change).

### Full-suite run, every engine, 26 December 2026

`run-spec.ps1` (2688 examples each, 2 pending) after the fixture reloads on the
current `main` (the dialect consolidation, #200). Counts are from the live
database at the time of the run: PostgreSQL `anygrest-spec-postgres` (5432),
MySQL/MariaDB `upstream` (280 tables), MSSQL `upstream` (224), Oracle
`UPSTREAM` (224 tables / 56 views), CockroachDB `upstream` (`test` schema, 233
tables).

| Engine | Examples | Failures | Pending |
| --- | --- | --- | --- |
| PostgreSQL | 2688 | **479** | 2 |
| CockroachDB | 2688 | **1760** | 2 |
| MySQL | 2688 | **1599** | 2 |
| MariaDB | 2688 | **1611** | 2 |
| MSSQL | 2688 | **1550** | 2 |
| Oracle | 2688 | **1623** | 2 |

Two fixture-converter defects blocked the non-PostgreSQL reloads and are fixed
in `test/integration/upstream-fixtures.ts`:

- a column type modifier that is not a width (`geometry(POINT, 4326)`) stayed
  in the DDL after the alias (`varchar(255) (POINT, 4326)`), which stopped the
  MySQL/MariaDB schema load at the first such column;
- a `references t(id)` clause on its own line was read as a column named
  `references` of type `t`, so `references v1.parents(id)` became
  `references varchar(255)`.

CockroachDB has no reload path in `reload-fixtures.sh`: its fixture is the
PostgreSQL DDL loaded statement by statement (the `SET search_path` lines are
replayed before each statement) plus grants to `postgrest_test_anonymous`.
