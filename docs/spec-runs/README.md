# spec-runs

Logs of the upstream PostgREST spec suite (`postgrest/test/spec`, Haskell)
against the running anygrest servers, saved so the failures can be re-read and
aggregated without re-running.

Write a run with `test/postgrest-spec/run-spec.ps1` (all engines by default):

```powershell
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1
pwsh -NoProfile -File .\test\postgrest-spec\run-spec.ps1 -Engines mysql,mssql,oracle -Match Feature.Query.QuerySpec
```

Each file is `<engine>-<match|full>-<date>.log`; `SUMMARY.txt` collects the
one-line totals. Summarise or subcategorise them with:

```powershell
python scripts/summarize-spec-runs.py
python scripts/summarize-spec-runs.py --family Feature.Query.QuerySpec
```