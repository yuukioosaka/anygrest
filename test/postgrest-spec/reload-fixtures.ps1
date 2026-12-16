<#
.SYNOPSIS
Rebuilds the upstream PostgREST spec fixture from scratch on a
non-PostgreSQL engine, so every spec run starts from the same rows.

.DESCRIPTION
`test/integration/upstream-fixtures.ts <engine> --write` converts
`test/spec/fixtures` into `$env:TEMP/upstream-<engine>-{schema,data}.sql`;
`reload-fixtures.sh` then drops what the container holds and loads the two
files into it.

The spec suite writes to the fixture (`safe_update_items`, `authors`, ...). A
server started with `PGRST_DB_TX_ROLLBACK_ALL=true` rolls those writes back,
but a run without the setting commits them, and the next run then reads
drifted rows: the QuerySpec MySQL count moved 200 -> 276 and Oracle 278 -> 326
that way. Reloading puts the fixture back to one known state.

Engines: mysql, mariadb, mssql, oracle. PostgreSQL reloads with
`load-fixtures.ps1`; CockroachDB has no reload path here.

.EXAMPLE
pwsh -NoProfile -File .\test\postgrest-spec\reload-fixtures.ps1
pwsh -NoProfile -File .\test\postgrest-spec\reload-fixtures.ps1 -Engines mysql,mssql,oracle
#>
param(
  [string[]]$Engines = @('mysql', 'mariadb', 'mssql', 'oracle'),
  [switch]$SkipGenerate
)
$ErrorActionPreference = 'Stop'

# `pwsh -File ... -Engines mysql,mssql,oracle` passes the list as one string.
$Engines = @($Engines | ForEach-Object { $_ -split ',' } | Where-Object { $_ })

$known = @('mysql', 'mariadb', 'mssql', 'oracle')
$repo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$temp = if ($env:TEMP) { $env:TEMP } else { '/tmp' }

function ConvertTo-WslPath([string]$path) {
  '/mnt/' + $path.Substring(0, 1).ToLower() + ($path.Substring(2) -replace '\\', '/')
}

$loader = ConvertTo-WslPath (Join-Path $PSScriptRoot 'reload-fixtures.sh')

foreach ($engine in $Engines) {
  if ($known -notcontains $engine) {
    throw "No reload path for '$engine' (known: $($known -join ', ')). PostgreSQL reloads with load-fixtures.ps1."
  }
  if (-not $SkipGenerate) {
    & node --import tsx (Join-Path $repo 'test\integration\upstream-fixtures.ts') $engine --write
    if ($LASTEXITCODE -ne 0) { throw "Could not generate the $engine fixture." }
  }
  $schema = ConvertTo-WslPath (Join-Path $temp "upstream-$engine-schema.sql")
  $data = ConvertTo-WslPath (Join-Path $temp "upstream-$engine-data.sql")
  & wsl.exe -e bash $loader $engine $schema $data
  if ($LASTEXITCODE -ne 0) { throw "Reloading the $engine fixture failed." }
}