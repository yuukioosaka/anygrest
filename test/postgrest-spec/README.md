# PostgREST spec port

A clean PostgreSQL for running the ported `postgrest/test/spec` suite against an
anygrest endpoint.

## Database

`docker-compose.yml` builds `anygrest-spec-postgres:16` from
`postgis/postgis:16-3.4`, plus the `pg-safeupdate` module that the suite loads
per session (`PgSafeUpdateSpec.hs`). pg-safeupdate is not packaged for Debian,
so `Dockerfile` compiles the vendored PGXS sources (`vendor/`, BSD-3,
`eradman/pg-safeupdate` 1.7) in a `postgres:16-bookworm` stage and copies only
the built files into the PostGIS image.

```bash
wsl -e docker compose -p anygrest-spec -f test/postgrest-spec/docker-compose.yml up -d
```

| | |
| --- | --- |
| host:port | `127.0.0.1:5432` |
| databases | `postgres` (fixtures), `app` (empty) |
| login | `postgres` / `postgres` |
| connection role | `Postgrest_Test_Authenticator` / `postgres` |
| extensions | `postgis` (in `extensions`), `safeupdate` (module only) |

`init/10-extensions.sql` drops the `public` schema of both databases, because
`schema.sql` starts with `CREATE SCHEMA public`.

## Fixtures

The fixtures are the upstream files; `fixtures/` only adds the helpers the
upstream loader cannot run unchanged when the loader is a superuser:

| file | replaces |
| --- | --- |
| `_reset.sql` | the schema drops of `database.sql` |
| `_roles.sql` | `roles.sql`'s `GRANT ... TO :"PGUSER"` |
| `_post_load.sql` | nothing: schema usage for the connection role |
| `_load.sql` | `load.sql`, in the same order |

```powershell
pwsh test/postgrest-spec/load-fixtures.ps1
```

The script needs the postgrest checkout (`POSTGREST_DIR`, default
`C:\repo\postgrest`) and re-loads from scratch every time: the suite mutates
rows. `_reset.sql` reports `cache lookup failed for function` when it drops a
schema that a previous run already replaced — that message is expected and the
load that follows it is complete.

It then runs `fixtures/_heap_order.sql`, which fills every fixture table again
in primary-key order. The ported suite compares result arrays **order-sensitively**
(`shouldBe [Project {id = 1 …}, …]`), while upstream's loader leaves the heap in
a state where a plain read — which upstream does not order: no `ORDER BY` is
emitted without `?order=` (`orderF _ [] = mempty`,
`Query/SqlFragment.hs:571-573`) — happens to come back in a different order. On
PostgreSQL 16 `data.sql`'s `TRUNCATE`-before-`INSERT` leaves a page under the
rows, so row 1 of `projects` lands at `ctid (0,7)` and a read returns
`2, 3, 4, 5, 1`. The port therefore **seeds the heap to match the order the specs
assert**, so that both implementations are compared on equal terms. The re-seed
truncates the relations together, which leaves the statistics empty exactly as
`data.sql`'s own `TRUNCATE` does.

This file is load-bearing for many examples, so when a large number of
*unrelated* ordering examples fail at once, check that `_heap_order.sql` ran
before suspecting a server regression.

### Collation

Upstream creates its database with `initdb --no-locale`, i.e. the `C` collation
(`nix/tools/withTools.nix:85`). The specs order *text*, so the collation decides
the result: under `C`, `README.md` sorts before `autoexec.bat`, and `xyyx`
before `xYYx`. On a database created with `en_US.utf8` both comparisons invert,
so the ordering examples in `QuerySpec` fail with the expected rows in the
wrong order. Nothing in anygrest can compensate: PostgREST emits the same
`ORDER BY` and lets the database decide.

Run the suite against a `C`-collation database:

```sql
CREATE DATABASE postgrest_c TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C' ENCODING 'UTF8';
```

Failing examples that cannot or need not pass are catalogued in
[KNOWN-NON-ISSUES.md](KNOWN-NON-ISSUES.md)
— check there before investigating a spec failure.

## Endpoint

`examples/postgrest-spec/server.ts` configures anygrest the way
`nix/tools/withTools.nix` configures PostgREST for the suite:

| PostgREST | anygrest |
| --- | --- |
| `db-schemas=test` | `context.schema` (also the transaction `search_path`) |
| `db-extra-search-path=public` | `context.extraSearchPath` |
| `db-anon-role=postgrest_test_anonymous` | `jwt.anonymousRole` |
| `db-pre-request=test.load_safeupdate` | `preRequest` |
| `jwt-secret` | `JWT_SECRET` |

Most spec entries run with `baseCfg`, but `test/spec/Main.hs` registers a few
with a different `AppConfig`. A remote server cannot change its config per
request, so such an entry needs a server started with that config. Among the
entries this port exercises, `Feature.Query.QuerySpec.specLegacyTargetNames`
uses `configUrlUseLegacyTargetNames = False` (`QuerySpec.hs:1941-1942`):

```powershell
$env:PORT='4301'
$env:PGRST_URL_USE_LEGACY_TARGET_NAMES='false'
```

Start that server on its own port and run only
`Feature.Query.QuerySpec.specLegacyTargetNames` against it; the rest of
`Feature.Query.QuerySpec` runs against a server with the default config.

```powershell
$env:DATABASE_URL='postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:5432/postgres'
$env:ANYGREST_SCHEMA='test'
$env:JWT_SECRET='reallyreallyreallyreallyverysafe'   # test-only: the spec suite's own secret
$env:PORT='4300'
$env:ANYGREST_PRE_REQUEST='test.load_safeupdate'
npm run dev:postgrest-spec
```

The other engines run the same server: the `DATABASE_URL` scheme picks the
engine (`clientFromUrl`, `src/db/knex.ts`) and `ANYGREST_SCHEMA` names the
schema the converted fixture fills (`upstream` on MySQL/MariaDB, `dbo` on
MSSQL, `UPSTREAM` on Oracle). `serve-spec.ps1` starts that server per engine on
the port the spec runner expects, with `PGRST_DB_TX_ROLLBACK_ALL=true`, and
`reload-fixtures.ps1` rebuilds the engine's fixture from scratch so a re-run
starts from the same rows:

```powershell
pwsh -NoProfile -File .\test\postgrest-spec\serve-spec.ps1 -Engine mysql -Reload
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1 -Engines mysql -Match Feature.Query.QuerySpec
pwsh -NoProfile -File .\test\postgrest-spec\serve-spec.ps1 -Engine mysql -Stop
```

The fixture has to hold the anonymous role the suite uses
(`postgrest_test_anonymous`); `reload-fixtures.ps1` creates it on MySQL,
MariaDB, MSSQL and Oracle. Without it every anonymous request is a 500
(`SET ROLE` / `EXECUTE AS USER` on a role that does not exist).

Statements must not quote the schema into the relation name: the request runs
as the anonymous role through the transaction's `search_path`, and
`"test"."authors"` would resolve as the connection role instead and fail with
`42P01`. The `db-pre-request` routine is the one place that is written
qualified, because it runs before the role switch.
