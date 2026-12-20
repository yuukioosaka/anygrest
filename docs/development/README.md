# Development docs

Maintainer-facing material: measurements, spec runs, handover notes and the
original requirements. These are records of how anygrest was built and checked,
not user documentation. The user-facing docs start at the
[README](../README.md) and are indexed in [docs/README.md](../README.md).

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
| [`coldstart-benchmark.json`](coldstart-benchmark.json) | Cold-start benchmark: `createAnygrest` with introspection vs. loading a saved `schemaCache` snapshot, on a 200-table schema (`test/benchmark/coldstart.ts`) |

## Regenerating the measurements

```bash
docker compose -f test/integration/docker-compose.yml up -d
npm run test:integration  # live database tests
npm run spec:cross        # -> docs/development/cross-spec-results.json
npm run compat:probe      # -> docs/development/compat-matrix.json
npm run compat:doc        # -> docs/compatibility.md (user-facing; also updates the matrix block there)
node --import tsx test/benchmark/coldstart.ts --setup --engine postgres --rounds 5
#   -> docs/development/coldstart-benchmark.json (one engine at a time; see below)
```

### Cold-start benchmark

`test/benchmark/coldstart.ts` builds a deterministic 200-table schema (2,687
columns, 266 foreign keys, 727 indexes) on an engine, then measures
`createAnygrest` twice: with introspection at startup, and loading a schema
cache snapshot written by the previous run. Warm-up is one call, then the
median of `--rounds` (default 5). `--setup` drops and recreates the tables and
seeds rows (first table 5,000 rows, next four 1,000, the rest 50).

```bash
# one engine at a time (CockroachDB is very slow to create: ~1 s per DDL statement)
node --import tsx test/benchmark/coldstart.ts --setup --engine postgres --rounds 5 --json out.json
ANYGREST_BENCH_ORACLE_URL='oracle://bench_ro:bench@localhost:51521/FREEPDB1' \
  node --import tsx test/benchmark/coldstart.ts --engine oracle --rounds 5 --json out.json
```

The connection URLs default to the integration compose services
(`test/integration/docker-compose.yml`) and can be overridden with
`ANYGREST_BENCH_<ENGINE>_URL`. Results in
[`coldstart-benchmark.json`](coldstart-benchmark.json) were collected one
engine per process; `--engine a,b` in a single process is not recommended
(a Node v26 issue mis-evaluates the table-count guard for later engines).

Median milliseconds on the 200-table schema (2026-12):

| Engine | introspect | cached | speedup | snapshot |
| --- | ---: | ---: | ---: | ---: |
| PostgreSQL | 707 | 78.7 | 9.0x | 1,396 KB |
| MySQL | 370 | 30.3 | 12.2x | 965 KB |
| MariaDB | 437 | 31.1 | 14.1x | 1,267 KB |
| SQL Server | 611 | 30.1 | 20.3x | 1,271 KB |
| Oracle | 607 | 33.1 | 18.3x | 1,273 KB |
| SQLite | 155 | 37.9 | 4.1x | 1,275 KB |

Oracle was ~7.9 s before the catalogue queries were rewritten (2026-12) to
stop correlating `all_views` / `all_constraints` in `EXISTS` subqueries; see
`ORACLE_RELATIONS_SQL` in `src/db/introspect/views.ts` and the unique-constraint
lookup in `readOracleSchema`. CockroachDB is omitted: creating 200 tables one
DDL statement at a time takes about an hour on a single node.

The upstream PostgREST spec suite is not part of CI; its recipe is in
[test/postgrest-spec/README.md](../../test/postgrest-spec/README.md).
Logs are written by `test/postgrest-spec/run-spec.ps1` to
`docs/development/spec-runs/`.

## Related

- [Project layout](../README.md#project-layout) — where the code lives
- [Development guide](../../CONTRIBUTING.md) — tests, CI and releases
