<#
.SYNOPSIS
Starts (or stops) the anygrest spec server for one engine, configured like the
PostgreSQL spec server in `examples/postgrest-spec/server.ts`.

.DESCRIPTION
The spec suite talks to the server over HTTP (`PGRST_TEST_REMOTE`), so every
engine needs an anygrest instance on its port:

  PostgreSQL 4300   MySQL 4301   CockroachDB 4302
  MariaDB    4303   MSSQL 4304   Oracle      4305

`examples/postgrest-spec/server.ts` reads the engine from the `DATABASE_URL`
scheme. This script sets that URL (and `ANYGREST_SCHEMA` for the schema the
fixture fills) and starts the server with the spec settings the PostgreSQL
worker uses, most importantly `PGRST_DB_TX_ROLLBACK_ALL=true`: every write
spec then rolls back, so the fixture keeps its state between runs. A server
started without it commits those writes and the next run reads drifted rows
(QuerySpec on MySQL 200 -> 276, Oracle 278 -> 326).

`-Reload` reloads the fixture from scratch first (`reload-fixtures.ps1`) and
restarts the server, because the schema cache is read once at startup.

.EXAMPLE
pwsh -NoProfile -File .\test\postgrest-spec\serve-spec.ps1 -Engine mysql
pwsh -NoProfile -File .\test\postgrest-spec\serve-spec.ps1 -Engine mysql -Reload
pwsh -NoProfile -File .\test\postgrest-spec\serve-spec.ps1 -Engine mysql -Stop
pwsh -NoProfile -File .\test\postgrest-spec\serve-spec.ps1 -All -Reload
#>
param(
  [string[]]$Engine = @(),
  [switch]$All,
  [switch]$Reload,
  [switch]$Stop,
  [int]$TimeoutSeconds = 120
)
$ErrorActionPreference = 'Stop'

$Engines = @{
  postgres    = @{ Port = 4300; Url = 'postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:55432/app'; Schema = 'test' }
  mysql       = @{ Port = 4301; Url = 'mysql://root:root@127.0.0.1:53306/upstream'; Schema = 'upstream' }
  mariadb     = @{ Port = 4303; Url = 'mysql://root:root@127.0.0.1:53307/upstream'; Schema = 'upstream' }
  mssql       = @{ Port = 4304; Url = 'sqlserver://sa:Str0ng!Passw0rd@127.0.0.1:51433/upstream?encrypt=false'; Schema = 'dbo' }
  oracle      = @{ Port = 4305; Url = 'oracle://upstream:Upstr34m@127.0.0.1:51521/FREEPDB1'; Schema = 'UPSTREAM' }
}

if ($All) { $Engine = @('mysql', 'mariadb', 'mssql', 'oracle') }
$Engine = @($Engine | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
if ($Engine.Count -eq 0) { throw 'Pass -Engine <name>[,<name>...] or -All.' }

$repo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$temp = if ($env:TEMP) { $env:TEMP } else { '/tmp' }

foreach ($name in $Engine) {
  $target = $Engines[$name]
  if (-not $target) { throw "Unknown engine '$name' (known: $($Engines.Keys -join ', '))" }

  $pidFile = Join-Path $temp "anygrest-spec-$name.pid"
  $logFile = Join-Path $temp "anygrest-spec-$name.log"
  $errFile = Join-Path $temp "anygrest-spec-$name.err"

  # Stop whatever serves this port already: a pid file, or a leftover of an
  # earlier start this script did not record.
  $old = if (Test-Path $pidFile) { (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1) }
  if ($old) {
    Stop-Process -Id ([int]$old) -Force -ErrorAction SilentlyContinue
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  $listening = Get-NetTCPConnection -LocalPort $target.Port -State Listen -ErrorAction SilentlyContinue
  if ($listening) {
    $owners = $listening | Select-Object -ExpandProperty OwningProcess -Unique
    foreach ($owner in $owners) {
      if ($owner -and $owner -ne 0) { Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue }
    }
  }
  Start-Sleep -Milliseconds 300

  if ($Stop) {
    Write-Host "$name`: stopped"
    continue
  }

  if ($Reload) {
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'reload-fixtures.ps1') -Engines $name
    if ($LASTEXITCODE -ne 0) { throw "Reloading the $name fixture failed." }
  }

  $env:DATABASE_URL = $target.Url
  $env:ANYGREST_SCHEMA = $target.Schema
  $env:PORT = "$($target.Port)"
  # `PGRST_DB_TX_ROLLBACK_ALL=true` is what keeps a run from writing to the
  # fixture (`test/postgrest-spec/run-spec.ps1` passes the same setting to the
  # spec binary). `JWT_SECRET` is the spec suite's own test secret
  # (`SpecHelper.hs`'s `reallyreallyreallyreallyverysafe`), test-only material;
  # the rest of the spec settings come from the server's defaults
  # (`db-anon-role` = `postgrest_test_anonymous`, `app.settings.*`).
  $env:JWT_SECRET = 'reallyreallyreallyreallyverysafe'
  $env:PGRST_DB_TX_ROLLBACK_ALL = 'true'
  $env:PGRST_DB_TX_ALLOW_OVERRIDE = 'true'

  Remove-Item $logFile, $errFile -Force -ErrorAction SilentlyContinue

  # The server is spawned detached with its own stdio: a child holding the
  # caller's stdout pipe keeps it open after this script exits, and a caller
  # that reads the output to the end (`| Select -Last 1`, a CI log) would then
  # wait for the server to exit.
  $spawner = @(
    "const { spawn } = require('child_process');"
    "const fs = require('fs');"
    "const [out, errFile, cwd, ...args] = process.argv.slice(2);"
    "const fd = fs.openSync(out, 'w');"
    "const fe = fs.openSync(errFile, 'w');"
    "const p = spawn(process.execPath, args, { cwd, detached: true, stdio: ['ignore', fd, fe], windowsHide: true });"
    "p.unref();"
    "process.stdout.write(String(p.pid));"
  ) -join "`n"
  $spawnFile = Join-Path $temp 'anygrest-spec-spawn.cjs'
  Set-Content -Path $spawnFile -Value $spawner -Encoding ascii
  $childPid = (& node $spawnFile $logFile $errFile $repo '--import' 'tsx' 'examples/postgrest-spec/server.ts' | Select-Object -First 1)
  if (-not $childPid) { throw "$name`: could not spawn the anygrest spec server." }
  $childPid = [int]$childPid
  Set-Content -Path $pidFile -Value $childPid -Encoding ascii -NoNewline

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $childPid -ErrorAction SilentlyContinue)) { break }
    $port = $target.Port
    & curl.exe -s -o NUL -m 2 "http://127.0.0.1:$port/" | Out-Null
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ready) {
    $err = Get-Content $errFile -Raw -ErrorAction SilentlyContinue
    throw "$name`: anygrest did not answer on port $($target.Port) within $TimeoutSeconds s; see $errFile`n$err"
  }
  Write-Host "$name`: anygrest on http://127.0.0.1:$($target.Port) (pid $childPid), fixture $($target.Schema), rollback-all on, log $logFile"
}
