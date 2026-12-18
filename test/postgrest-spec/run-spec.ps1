<#
.SYNOPSIS
Runs the upstream PostgREST Haskell spec suite against every engine's anygrest
server in one go, and keeps the logs.

.DESCRIPTION
Each engine is served by its own anygrest instance on a fixed port:

  PostgreSQL  4300   CockroachDB 4302   MariaDB  4303
  MySQL       4301   MSSQL       4304   Oracle   4305

The suite is the `postgrest/test/spec` binary built in WSL (`POSTGREST_DIR`,
default `C:\repo\postgrest`). It talks to an anygrest server over HTTP:
`PGRST_TEST_REMOTE` points it at the port and `PGRST_DB_TX_ROLLBACK_ALL=true`
makes every write spec roll back, so the fixture stays pristine between runs.

The engines run in parallel, each writing to
`docs/development/spec-runs/<engine>[-<match>]-<date>.log`; a one-line summary per engine is
appended to `docs/development/spec-runs/SUMMARY.txt`. Pass `-Engines mysql,mssql,oracle`
to run a subset, and `-Match` to run one spec family (e.g. QuerySpec).

Each engine's server must be up (and its fixture loaded) before the run; this
script does not start anygrest. `-Restart` does: for every engine it reloads
the fixture from scratch and restarts the spec server (`serve-spec.ps1
-Reload`), so the run starts from a known fixture with `db-tx-rollback-all`
on. Without it, a server started without that setting commits the write specs
and the next run reads drifted rows (QuerySpec on MySQL 200 -> 276, Oracle
278 -> 326).

.EXAMPLE
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1 -Engines mysql,mssql,oracle -Match Feature.Query.QuerySpec
#>
param(
  [string[]]$Engines = @('postgres', 'mysql', 'mariadb', 'mssql', 'oracle', 'cockroachdb'),
  [string]$Match,
  [string]$PostgrestDir = $(if ($env:POSTGREST_DIR) { $env:POSTGREST_DIR } else { 'C:\repo\postgrest' }),
  [string]$LogDir = (Join-Path $PSScriptRoot '..\..\docs\development\spec-runs'),
  [int]$TimeoutSeconds = 7200,
  [switch]$Sequential,
  [switch]$Restart
)
$ErrorActionPreference = 'Stop'

# `pwsh -File ... -Engines mysql,mssql,oracle` passes the list as one string.
$Engines = @($Engines | ForEach-Object { $_ -split ',' } | Where-Object { $_ })

# The port each engine's anygrest server listens on (`examples/postgrest-spec`
# and the engines' own examples use 4300-4305).
$Ports = @{
  postgres    = 4300
  mysql       = 4301
  cockroachdb = 4302
  mariadb     = 4303
  mssql       = 4304
  oracle      = 4305
}

$spec = Join-Path $PostgrestDir 'dist-newstyle\build\x86_64-linux\ghc-9.10.3\postgrest-17\t\spec\build\spec\spec'
if (-not (Test-Path $spec)) {
  throw "Spec binary not found at $spec; build it in the postgrest checkout or set POSTGREST_DIR."
}

$logDir = [System.IO.Path]::GetFullPath($LogDir)
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$date = Get-Date -Format 'yyyy-MM-dd'
$suffix = if ($Match) { ($Match -replace '[^A-Za-z0-9]+', '-').Trim('-') } else { 'full' }

# The binary is a Linux ELF built in WSL; the server is reached over HTTP.
function ConvertTo-WslPath([string]$path) {
  '/mnt/' + $path.Substring(0, 1).ToLower() + ($path.Substring(2) -replace '\\', '/')
}
$specUnix = ConvertTo-WslPath $spec
$matchArg = if ($Match) { "--match `"$Match`"" } else { '' }

# `-Restart` reloads the fixture and restarts the engine's spec server first.
# Only the engines `reload-fixtures.ps1` knows have a reload path here;
# PostgreSQL reloads with `load-fixtures.ps1` and needs its own call.
$reloadable = @('mysql', 'mariadb', 'mssql', 'oracle')
if ($Restart) {
  foreach ($engine in $Engines) {
    if ($reloadable -notcontains $engine) {
      Write-Host "$engine`: no reload path in -Restart, the fixture is left as it is"
      continue
    }
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'serve-spec.ps1') -Engine $engine -Reload
    if ($LASTEXITCODE -ne 0) { throw "Could not reload and restart the $engine spec server." }
  }
}

$jobs = @()
foreach ($engine in $Engines) {
  $port = $Ports[$engine]
  if (-not $port) { throw "Unknown engine '$engine' (known: $($Ports.Keys -join ', '))" }

  $label = "$engine-$suffix-$date"
  $log = Join-Path $logDir "$label.log"
  $out = ConvertTo-WslPath $log
  $cmd = "cd /mnt/c/repo/postgrest && PGRST_TEST_REMOTE=http://127.0.0.1:$port PGRST_DB_TX_ROLLBACK_ALL=true timeout $TimeoutSeconds `"$specUnix`" $matchArg > `"$out`" 2>&1; echo exit=`$? >> `"$out`"; echo done-$engine >> `"$out`""

  $started = Get-Date
  if ($Sequential) {
    & wsl.exe -e bash -lc $cmd
    $jobs += [pscustomobject]@{ Engine = $engine; Log = $log; Started = $started; Done = $true }
  } else {
    $job = Start-Job -ScriptBlock {
      param($cmd)
      & wsl.exe -e bash -lc $cmd
    } -ArgumentList $cmd
    $jobs += [pscustomobject]@{ Engine = $engine; Log = $log; Started = $started; Job = $job }
  }
}

if (-not $Sequential) {
  $jobs | ForEach-Object { Wait-Job $_.Job | Out-Null; Remove-Job $_.Job }
}

$summaryFile = Join-Path $logDir 'SUMMARY.txt'
foreach ($j in $jobs) {
  $text = Get-Content $j.Log -Raw -ErrorAction SilentlyContinue
  $m = [regex]::Match($text, '(\d+) examples, (\d+) failures(?:, (\d+) pending)?')
  if ($m.Success) {
    $seconds = ((Get-Date) - $j.Started).TotalSeconds
    $line = "{0}: {1} examples, {2} failures, {3} pending ({4:N0}s) -> {5}" -f $j.Engine, $m.Groups[1].Value, $m.Groups[2].Value, ($m.Groups[3].Value -replace '^$', '0'), $seconds, $j.Log
    Write-Host $line
    Add-Content -Path $summaryFile -Value $line
  } else {
    Write-Host ("{0}: no result line (see {1})" -f $j.Engine, $j.Log)
  }
}