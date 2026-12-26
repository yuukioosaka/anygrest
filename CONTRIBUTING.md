# Contributing to anygrest

Developer notes: tests, CI, releases and maintainer tooling. The user docs start
at [README.md](README.md); measurement records live in
[docs/development/](docs/development/README.md).

## Tests

```bash
npm run dev              # demo server on :3000 with an in-memory SQLite seed (settings: PORT, MAX_ROWS, MAX_BODY_BYTES, DATABASE_URL; ANYGREST_DEBUG=true logs SQL with bound values)
npm test                 # parser, dialect, JWT, session-context and API integration tests
npm run typecheck        # tsc (strict, unused checks)
npm run build            # emit dist/
npm run test:examples    # end-to-end checks against the example servers
npm run test:all         # npm test + npm run test:examples
npm run test:integration # live databases from test/integration/docker-compose.yml
npm run spec:cross       # replay the engine-independent upstream spec subset on all six engines
npm run compat:probe     # measure the per-engine feature matrix
npm run compat:doc       # regenerate docs/compatibility.md from that measurement
```

`test/supabase-js-engines.test.ts` (part of `npm test`) drives the official
`@supabase/supabase-js` client — reads, embeds, filters, ordering, paging,
`single`/`maybeSingle`, counts, CSV, inserts, updates, upserts, deletes, error
codes and RPC — against anygrest serving each of PostgreSQL, MySQL, SQL Server
and Oracle. It connects to the spec containers' default ports
(`test/postgrest-spec/docker-compose.yml`); an engine whose database is
unreachable is reported skipped, so `npm test` stays self-contained. Each URL
can be overridden with `ANYGREST_SUPABASE_{PG,MYSQL,MSSQL,ORACLE}_URL`.

`test/supabase-js-coverage.test.ts` is the branch-coverage sweep of the same
client: every postgrest-js query-builder method, filter operator, modifier,
mutation, RPC and schema entry point is called once per engine and its answer
is recorded (`ANYGREST_SUPABASE_REPORT=<file>` writes the list:
`branch <engine> <name> -> <status> <data|error>`). Branches an engine cannot
serve (PostgreSQL-only operators such as full-text search, `explain()`, …) are
allowed to fail with a PostgREST error rather than fail the run; a 5xx still
fails. It runs against all six engines — PostgreSQL, CockroachDB, MySQL,
MariaDB, SQL Server and Oracle — whose URLs can be overridden with
`ANYGREST_SUPABASE_{PG,COCKROACHDB,MYSQL,MARIADB,MSSQL,ORACLE}_URL` (MariaDB
needs the `mariadb://` scheme, CockroachDB `cockroachdb://`). It also exercises
client-transport branches (retries, timeouts, tracing, OpenAPI, package
subpaths, auth/realtime helpers) against a local mock HTTP server, so those do
not depend on a database. Measure the client library's own coverage with
`node --import tsx --experimental-test-coverage --test-coverage-include="node_modules/@supabase/**" --test test/supabase-js-coverage.test.ts`.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request:

- **test** — `npm ci`, `npm run build`, `npm run typecheck`, `npm test` on Node 22 and 24.

The database suites are a manual step rather than a gate. `npm run
test:integration` and `npm run spec:cross` need all six engines up and take
tens of minutes to seed and run, so they are run by hand before a release and
the results are recorded in [docs/compatibility.md](docs/compatibility.md):

```bash
docker compose -f test/integration/docker-compose.yml up -d
npm run test:integration
npm run spec:cross
npm run compat:doc
```

Running them on every pull request also made a hosted runner's port allocation,
not the change under review, decide whether a PR was green.

The build comes before the typecheck because `test/frameworks.test.ts` and the
Next.js example import the package through `examples/*/node_modules/anygrest`,
which resolves to `dist/`; the workflow creates those links with `ln -s`.

## Release

`.github/workflows/release.yml` publishes to npm when a `v*` tag is pushed. It
checks that the tag matches `package.json`, re-runs build, typecheck and the
unit tests, then `npm publish --provenance`. Publishing needs an `NPM_TOKEN`
repository secret.

1. Bump `version` in `package.json` and `package-lock.json`, rename
   `## Unreleased` in [CHANGELOG.md](CHANGELOG.md) to the version.
2. Merge to `main`, `git tag vX.Y.Z`, `git push origin vX.Y.Z`.
3. `gh release create vX.Y.Z --title "X.Y.Z" --notes-file <notes>`.

## Dependency notes

`package.json` and every `examples/*/package.json` pin `tar` to the exact
`8.1.2` under `overrides.sqlite3` (a caret range would follow newer 8.x
releases on reinstall). `tar` reaches the tree only through `sqlite3`, whose 7.x
transitive copy carries every outstanding advisory, while the fixed line is
`tar@8` — a major npm will not cross on its own. Scoping the override to
`sqlite3` leaves any other consumer free to keep the major it declares.

`tar@8` declares `engines: node >=22`, so the override raises this package's
floor to Node 22 as well (`engines`, the CI matrix and the release workflow).
Leaving Node 20 in the matrix does not degrade gracefully: `sqlite3` is an
`optionalDependencies` entry, so when npm cannot satisfy the overridden
`tar`'s engine it drops the whole `sqlite3` subtree without failing the
install, and every test that opens an in-memory database then dies with
`Cannot find module 'sqlite3'`. Raising the floor is the price of the fix;
`npm audit` reports no vulnerability with the override in place.

## Upstream PostgREST spec suite

The upstream PostgREST spec suite is deliberately not part of CI: the ported
Haskell specs need a built PostgREST checkout, a PostgreSQL with PostGIS and
pg-safeupdate, and the fixtures loaded into a `C`-collation database. The
whole recipe is in [test/postgrest-spec/README.md](test/postgrest-spec/README.md);
`examples/postgrest-spec/server.ts` configures anygrest the way
`nix/tools/withTools.nix` configures PostgREST (`npm run dev:postgrest-spec`).

Per-engine run logs and summaries are in
[docs/development/spec-runs/](docs/development/spec-runs/README.md) (logs stay local, git-ignored);
`test/postgrest-spec/run-spec.ps1` writes them.

## Measurements and generated docs

- `npm run compat:probe` → `docs/development/compat-matrix.json`
- `npm run compat:doc` → `docs/compatibility.md` (never hand-edit)
- `npm run spec:cross` → `docs/development/cross-spec-results.json`

See [docs/development/README.md](docs/development/README.md). When behaviour
changes, update the matching page in [docs/](docs/README.md) and add a line to
[CHANGELOG.md](CHANGELOG.md) in the same PR.