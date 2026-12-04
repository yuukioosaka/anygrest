# Changelog

All notable changes to this project are documented here. This file starts at
0.3.0; the 0.1.x and 0.2.0 releases predate it.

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
