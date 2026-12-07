<#
.SYNOPSIS
Re-runs the upstream `test/spec/fixtures` load against a worker database (`SPEC_PG_CONTAINER`, default `anygrest-spec-postgres`).

.DESCRIPTION
The fixtures live in the postgrest checkout (`POSTGREST_DIR`, default
`C:\repo\postgrest`). The helper files in `test/postgrest-spec/fixtures`
(`_load.sql`, `_reset.sql`, `_roles.sql`, `_post_load.sql`) are copied on top of
them, exactly like the first provisioning does.

Every fixture table and role is dropped first: the suite mutates rows
(`safe_update_items`, `authors`, …), so it needs a pristine database.

PGOPTIONS mirrors the upstream harness (`nix/tools/withTools.nix`). The loader
connects as `postgres`, so `roles.sql`'s `GRANT ... TO :"PGUSER"` is replaced by
`_roles.sql`.
#>
$ErrorActionPreference = 'Stop'

$root = if ($env:POSTGREST_DIR) { $env:POSTGREST_DIR } else { 'C:\repo\postgrest' }
$fixtures = Join-Path $root 'test\spec\fixtures'
if (-not (Test-Path $fixtures)) {
  throw "PostgREST fixtures not found at $fixtures; set POSTGREST_DIR to the postgrest checkout."
}

$container = if ($env:SPEC_PG_CONTAINER) { $env:SPEC_PG_CONTAINER } else { 'anygrest-spec-postgres' }

# Upstream's harness runs PostgreSQL with `LC_COLLATE=C`; the spec asserts it
# (`QuerySpec` "should respond with CSV to 'text/csv' request": `xyyx` sorts
# after `xYYx` only under the C collation). A database created from
# `template1` inherits the image's `en_US.utf8`, which silently flips every
# ordering-sensitive expectation, so recreate it as `C` when it is not.
$collation = (wsl -e docker exec $container psql -U postgres -d postgres -At -c "select datcollate from pg_database where datname = 'app'").Trim()
if ($LASTEXITCODE -eq 0 -and $collation -ne 'C') {
  'select pg_terminate_backend(pid) from pg_stat_activity where datname = ''app'' and pid <> pg_backend_pid();' |
    wsl -e docker exec -i $container psql -v ON_ERROR_STOP=1 -U postgres -d postgres -At | Out-Null
  "DROP DATABASE IF EXISTS app;`nCREATE DATABASE app TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C';" |
    wsl -e docker exec -i $container psql -v ON_ERROR_STOP=1 -U postgres -d postgres -At | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "Could not recreate database 'app' with the C collation in '$container'."
  }
  Write-Host "Recreated database 'app' with LC_COLLATE=C (the spec's collation)."
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Get-ChildItem (Join-Path $here 'fixtures\_*.sql') | ForEach-Object { Copy-Item $_.FullName (Join-Path $fixtures $_.Name) -Force }

# `_roles.sql` grants the fixture roles to the login anygrest switches roles
# from. The image only ships it when it was created at provisioning time, so a
# database recreated with plain `docker run` lacks it and every load would abort
# at `_roles.sql` (leaving a half-empty database that reads as dozens of spec
# failures). Create it idempotently instead of relying on the image's state.
@'
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'Postgrest_Test_Authenticator') then
    create role "Postgrest_Test_Authenticator" login password 'postgres';
  end if;
end $$;
'@ | wsl -e docker exec -i $container psql -v ON_ERROR_STOP=1 -U postgres -d app | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "Could not create the Postgrest_Test_Authenticator role in '$container'."
}

$linuxFixtures = (wsl -e wslpath -u $fixtures).Trim()
wsl -e docker exec $container sh -c 'rm -rf /fixtures'
wsl -e docker cp "${linuxFixtures}" "${container}:/fixtures"
wsl -e docker exec -e PGOPTIONS='-c search_path=public,test' $container psql -U postgres -d app -f /fixtures/_load.sql

# The load leaves `projects` at heap `2, 3, 4, 5, 1`; see `fixtures/_heap_order.sql`.
wsl -e docker exec -e PGOPTIONS='-c search_path=public,test' $container psql -v ON_ERROR_STOP=1 -U postgres -d app -f /fixtures/_heap_order.sql

# The plans `Prefer: count=planned` asks for are only as good as the planner's
# statistics, and the upstream harness refreshes them right after loading
# (`psql -c "VACUUM ANALYZE;"`, `nix/tools/withTools.nix:155`). Without it a
# freshly loaded table has no statistics and every estimate is the planner's
# default, `RangeSpec.hs:368-492` fails on `/items` alone.
wsl -e docker exec $container psql -v ON_ERROR_STOP=1 -U postgres -d app -c 'VACUUM ANALYZE'

# `_reset.sql` can abort part-way (`cache lookup failed for function`), and
# `psql -f` still exits 0, so every step after `data.sql` would silently be
# skipped and the run would measure a half-empty database. Assert the load
# actually landed instead of trusting the exit code.
$check = @'
do $$
declare missing text;
begin
  select string_agg(t, ', ') into missing
  from (values ('test.touched_files'), ('test.files'), ('test.users_tasks'),
               ('test.projects'), ('test.authors'), ('test.car_model_sales')
       ) v(t)
  where to_regclass(t) is null
     or (select count(*) from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
         where c.oid = to_regclass(t)::oid) = 0;
  if missing is not null then
    raise exception 'fixtures incomplete, missing: %', missing;
  end if;
  if (select count(*) from test.touched_files) = 0 then
    raise exception 'data.sql did not insert into test.touched_files';
  end if;
end $$;
'@
$check | wsl -e docker exec -i -e PGOPTIONS='-c search_path=public,test' $container psql -v ON_ERROR_STOP=1 -U postgres -d app
if ($LASTEXITCODE -ne 0) {
  throw 'Fixture load verification failed; see the psql output above.'
}
