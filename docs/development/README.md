# Development docs

Maintainer-facing material: measurements, spec runs, handover notes and the
original requirements. These are records of how anygrest was built and checked,
not user documentation. The user-facing docs start at the
[README](../../README.md) and are indexed in [docs/README.md](../README.md).

| File | What it is |
| --- | --- |
| [`requirements.md`](requirements.md) | Original specification (early state) |
| [`todo.md`](todo.md) | Working notes and remaining tasks |
| [`features.md`](features.md) | Feature-by-feature implementation status, measured against PostgREST v17 (dated record) |
| [`rpc-handover.md`](rpc-handover.md) | Handover notes for RPC work |
| [`postgrest-spec-runs.md`](postgrest-spec-runs.md) | How to run the upstream PostgREST spec suite; per-engine results |
| [`spec-runs/`](spec-runs/README.md) | Raw spec-suite logs and `SUMMARY.txt` |
| [`cross-spec-results.json`](cross-spec-results.json) | Result of `npm run spec:cross` (46 engine-independent cases × 6 engines) |
| [`compat-matrix.json`](compat-matrix.json) | Raw measurement behind [compatibility.md](../compatibility.md) (`npm run compat:probe`) |

## Regenerating the measurements

```bash
docker compose -f test/integration/docker-compose.yml up -d
npm run test:integration  # live database tests
npm run spec:cross        # -> docs/development/cross-spec-results.json
npm run compat:probe      # -> docs/development/compat-matrix.json
npm run compat:doc        # -> docs/compatibility.md (user-facing; also updates the matrix block there)
```

The upstream PostgREST spec suite is not part of CI; its recipe is in
[test/postgrest-spec/README.md](../../test/postgrest-spec/README.md).
Logs are written by `test/postgrest-spec/run-spec.ps1` to
`docs/development/spec-runs/`.

## Related

- [Project layout](../../README.md#project-layout) — where the code lives
- [Development](../../README.md#development) — tests, CI and releases
