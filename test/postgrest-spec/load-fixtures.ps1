<#
.SYNOPSIS
Re-runs the upstream `test/spec/fixtures` load against `anygrest-spec-postgres`.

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

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Get-ChildItem (Join-Path $here 'fixtures\_*.sql') | ForEach-Object { Copy-Item $_.FullName (Join-Path $fixtures $_.Name) -Force }

$linuxFixtures = (wsl -e wslpath -u $fixtures).Trim()
wsl -e docker exec anygrest-spec-postgres sh -c 'rm -rf /fixtures'
wsl -e docker cp "${linuxFixtures}" anygrest-spec-postgres:/fixtures
wsl -e docker exec -e PGOPTIONS='-c search_path=public,test' anygrest-spec-postgres psql -U postgres -d postgres -f /fixtures/_load.sql

# The load leaves `projects` at heap `2, 3, 4, 5, 1`; see `fixtures/_heap_order.sql`.
wsl -e docker exec -e PGOPTIONS='-c search_path=public,test' anygrest-spec-postgres psql -v ON_ERROR_STOP=1 -U postgres -d postgres -f /fixtures/_heap_order.sql
