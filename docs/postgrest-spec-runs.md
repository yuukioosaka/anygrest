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
$env:JWT_SECRET='secret'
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
| `PlanSpec` | 41 | `?select=…` plan output is a PostgreSQL `EXPLAIN` document; with `db-plan-enabled=false` upstream answers 406 and anygrest 409. |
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
| MSSQL | 2688 | 2091 | 174 |
| Oracle | 2688 | 2318 | 72 |
| MySQL | 2688 | 2256 | 223 |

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
