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
in primary-key order. That is not cosmetic: upstream emits no `ORDER BY` for a
read without `?order=` (`orderF _ [] = mempty`,
`Query/SqlFragment.hs:571-573`), so the examples that expect `1, 2, 3, 4, 5`
see whatever order the loader's heap and empty statistics produce. On
PostgreSQL 16 that is `2, 3, 4, 5, 1`, and the examples fail on order alone. The
re-seed truncates the relations together, which leaves the statistics empty
exactly as `data.sql`'s own `TRUNCATE` does.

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

```powershell
$env:DATABASE_URL='postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:5432/postgres'
$env:ANYGREST_SCHEMA='test'
$env:JWT_SECRET='secret'
$env:PORT='4300'
$env:ANYGREST_PRE_REQUEST='test.load_safeupdate'
npm run dev:postgrest-spec
```

Statements must not quote the schema into the relation name: the request runs
as the anonymous role through the transaction's `search_path`, and
`"test"."authors"` would resolve as the connection role instead and fail with
`42P01`. The `db-pre-request` routine is the one place that is written
qualified, because it runs before the role switch.
