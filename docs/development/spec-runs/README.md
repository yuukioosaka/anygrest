# spec-runs

Logs of the upstream PostgREST spec suite (`postgrest/test/spec`, Haskell)
against the running anygrest servers. They are written here so failures can be
re-read and aggregated without re-running; the files are git-ignored and stay
local to each checkout.

Write a run with `test/postgrest-spec/run-spec.ps1` (all engines by default):

```powershell
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1 -Engines mysql,mssql,oracle -Match Feature.Query.QuerySpec
```

Each file is `<engine>-<match|full>-<date>.log`; `SUMMARY.txt` collects the
one-line totals. Both are ignored by `.gitignore` (`*.log` and the directory's
`SUMMARY.txt`).

The runs in this directory are reproducible: the fixture the suite writes to is
rolled back per request (`PGRST_DB_TX_ROLLBACK_ALL=true`) and, with `-Restart`,
reloaded from scratch and the engine's spec server restarted before the run:

```powershell
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1 -Engines mysql,mssql,oracle -Match Feature.Query.QuerySpec -Restart
pwsh -NoProfile -File .\test\postgrest-spec\reload-fixtures.ps1 -Engines mysql,mssql,oracle   # reload only
pwsh -NoProfile -File .\test\postgrest-spec\serve-spec.ps1 -Engine mysql [-Reload] [-Stop]  # server only
```

Without `-Restart` the servers have to be up already
(`serve-spec.ps1 -Engine <name>`); a server started without
`PGRST_DB_TX_ROLLBACK_ALL=true` commits the write specs and the next run reads
drifted rows. Summarise or subcategorise the logs with:

```powershell
python scripts/summarize-spec-runs.py
python scripts/summarize-spec-runs.py --family Feature.Query.QuerySpec
```