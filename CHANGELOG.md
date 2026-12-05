# Changelog

All notable changes to this project are documented here. This file starts at
0.3.0; the 0.1.x and 0.2.0 releases predate it.

## Unreleased

Four PostgREST v17 settings that had no equivalent are now supported.

- **`schemas: ['a', 'b']` serves several schemas from one instance**
  (`db-schemas`). `Accept-Profile` picks the schema to read and
  `Content-Profile` the one to write, as PostgREST does; the answer carries the
  chosen schema in `Content-Profile`. A name that is not served is
  `406 PGRST106`, and leaving the header off selects the first schema. Each
  schema gets its own introspected cache, and the request runs with that
  schema on its `search_path`, so unqualified names resolve per request.
- **`readOnly: true` refuses writes** (`db-read-only`) with `405 PGRST117` and
  an `Allow` list of `OPTIONS,GET,HEAD`. Like upstream it is an HTTP-level
  guard, not a grant: a `GET` that calls a `STABLE` routine which writes still
  writes.
- **`trustForwardedFor: true` puts the caller address in `x-real-ip`**
  (`request.headers`), derived from the leftmost `X-Forwarded-For` entry, as
  PostgREST's `setClientIp` does. It stays off by default because trusting the
  header from an untrusted peer lets a client forge its own address.
- **`Prefer: params=single-object`** passes a JSON body as the single argument
  of a routine that declares exactly one parameter, instead of naming the keys.

## 0.4.0

Every cell below is measured: the probe in `test/integration/compat-probe.ts`
sends real requests to a live server of each engine and records what came back.
The table is rendered into `README.md` and `docs/compatibility.md`.

### PostgREST conformance

The gaps this release closes were all cases where anygrest emitted PostgreSQL
syntax on an engine that has a perfectly good equivalent. None needed a feature
the engine lacks.

- **JSON path filters work on MSSQL and Oracle.** `data->>key` became
  `JSON_VALUE` and `data->key` became `JSON_QUERY`, neither of which needs
  `IS JSON`, `RETURNING` or `WITH WRAPPER`.
- **Type casts work on every engine**, not just the PostgreSQL family. `::text`
  renders as `char` on MySQL and MariaDB, `varchar2` on Oracle and `nvarchar` on
  MSSQL, so a cast no longer has to be removed to move a query.
- **Routines are callable on every engine**, whether `select` invokes them, they
  return a set, or they are called from a write. CockroachDB has no named-argument
  syntax, so calls there are emitted positionally in the catalogue's declaration
  order; supplying a later parameter while omitting an earlier one is refused
  with `PGRST100` rather than silently shifting arguments.
- **`match` and `imatch` work on every engine.** MySQL and MariaDB default to a
  case-insensitive collation, so a bare `REGEXP` silently behaves like `imatch`;
  the operators now name the case they mean — `REGEXP_LIKE(col, ?, 'c'|'i')` on
  MySQL, `REGEXP BINARY` on MariaDB, `REGEXP_LIKE(col, ?)` on SQL Server 2025 and
  Oracle.
- **`upsert` works on Oracle.** The `MERGE` was already right; the conflict
  target lookup compared `id` against the catalogue's `ID` and found nothing.
  Exact-match lookups now fold case where the database does.

### Added

- **`pathPrefix`** serves the API under a path of your choosing: with
  `pathPrefix: ['rest/v1']`, a table is at `/rest/v1/posts` and a routine at
  `/rest/v1/rpc/<name>`. This exists because `supabase-js` builds its REST URL
  as `new URL('rest/v1', baseUrl)` and so always asks for `/rest/v1/...`,
  whatever origin it was given — previously that was `PGRST125` and the only
  remedy was a `fetch` wrapper on every client. Requests without the prefix are
  not routed, so the option narrows the app rather than adding an alias.

### Fixed

- **The seeded post no longer accumulates exclamation marks.** The integration
  fixture's `api.bump` routine did `update api.posts set title = title || '!'`,
  so every RPC test run mutated a row another test asserted on. It now bumps a
  dedicated counter table. This was invisible in the PostgreSQL logs because
  `log_statement` does not record statements executed inside a PL/pgSQL function.

### Testing

- SQL Server moved from 2022 to 2025, the first release with `REGEXP_LIKE`.
- Unit tests 563 -> 585; the live suite 124/124 -> 130/130.
- Each fix carries a regression test that fails without it.

## 0.3.0

No public API changes: `src/index.ts` is byte-for-byte identical to 0.2.0, so
existing imports and types keep working. The one user-visible break is the
minimum Node version.

### Breaking

- **Requires Node 22 or newer** (was 20). The `tar@8` override that clears the
  install-time advisories declares `engines: node >=22`. Leaving the floor at 20
  does not degrade gracefully: `sqlite3` is an `optionalDependencies` entry, so
  npm silently drops the whole `sqlite3` subtree when it cannot satisfy the
  overridden `tar`'s engine, and the package fails at first use with
  `Cannot find module 'sqlite3'`. CI now runs 22 and 24.

### Security

- Cleared all 54 Dependabot alerts and the CodeQL
  `js/prototype-polluting-assignment` alert (both now report zero).
- Pinned `tar` to `^8.0.0` under `overrides.sqlite3` in the package and every
  example. `tar` reached the tree only through `sqlite3`'s transitive 7.x copy,
  which carries every outstanding advisory; the fixed line is `tar@8`, a major
  npm will not cross on its own. Scoping the override to `sqlite3` leaves any
  other consumer free to keep the major it declares.
- Added `defineSafeProperty` (`src/db/knex.ts`) and routed every
  request-derived key through it: columns, aliases, JSON leaves, aggregate
  names, response headers and cookies. Writing a name as an own data property
  first means a request that renders `__proto__` or `constructor` can no longer
  reach the prototype chain, while a column genuinely named `__proto__` still
  renders.
- `deleteOwn` uses `Reflect.deleteProperty`, which drops the own property only
  and never walks the chain.
- Kept the `42501` error pattern linear (`js/polynomial-redos`).

### PostgREST conformance

Measured against the upstream PostgREST v17 spec suite.

- **Routines (`RpcSpec`)**: 186 failures to 0. Dropped a volatility-based 405
  guard (PostgREST restricts RPC by HTTP method only), negotiated `Accept` after
  the call, supported `Range`/`limit`/`offset` paging on a set result, and
  introspected `RETURNS record`, `OUT`/`INOUT` and `void` routines.
- **Aggregates**: implemented the aggregate functions in selects, guarded the
  aggregate-item check against quadratic backtracking.
- **Spread embeds**: implemented `...rel(cols)` and lifted spreads through
  junctions, nested embeds and filters.
- **Write paths**: closed the gaps in insert, update, upsert and delete —
  `Prefer: tx=commit`/`tx=rollback`, the deferred check only where the engine
  has it, upsert results reported before writing, inserts answered with the star
  range, omitted defaults filled only where the server must, and deletes
  answered with the star range they always lower on.
- **Auth**: matched PostgREST's auth edge cases, and returned a composite RPC
  result as JSON rather than PostgreSQL text.
- **Errors and headers**: matched PostgREST's CORS and `Server-Timing` headers.
- **Identifiers**: matched columns case-insensitively where the engine folds
  identifiers.

### Documentation

- Recorded that the spec suite needs a **C-collation** database (upstream is
  built with `initdb --no-locale`). Under `en_US.utf8` the `QuerySpec` CSV and
  embed-`order` examples disagree because sorting differs, and nothing in
  anygrest can compensate — PostgREST emits the same `ORDER BY`.
- Described how `count=planned` gets its total: PostgREST reads the planner
  estimate from `EXPLAIN`, which is not portable, so anygrest substitutes the
  exact count.

### Removed

- `hono` is no longer a dependency. `anygrest.app` is a plain
  `{ fetch(request) }` handler, also exposed as `anygrest.fetch`.
