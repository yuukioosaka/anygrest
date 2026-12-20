# Limits and PostgREST differences

anygrest targets PostgREST v17's behaviour and is checked against upstream's own
Haskell suite, not just `QuerySpec`: `RpcSpec`, `InsertSpec`, `UpdateSpec`,
`UpsertSpec`, `DeleteSpec`, `SpreadQueriesSpec`, `RangeSpec`,
`AggregateFunctionsSpec`, `OpenApiSpec`, `AuthSpec`, `CorsSpec`,
`CustomMediaSpec`, `PlanSpec`, `MultipleSchemaSpec` and the embedding suites
all pass to zero failures on a correctly configured database. See
[test/postgrest-spec/README.md](../test/postgrest-spec/README.md) for the database
the fixtures need.

That suite is PostgreSQL-only by construction, so conformance on the other
engines is measured separately: `npm run spec:cross` replays the 46 upstream
cases whose expected answer does not depend on PostgreSQL's type system or
catalog — reads, aggregates, RPC and the write verbs — and all six engines
match. See [compatibility.md](compatibility.md) for both measurements per
engine.

Everything below is a known difference, not an intended feature. Engine-specific
gaps are marked **ENGINE**: PostgREST itself would work there because it only
runs on PostgreSQL.

## Anygrest extensions

PostgREST has no equivalent of:

- [schema cache snapshots](extensions/schema-cache.md) — save the introspection
  result at build time and load it at runtime (`schemaCache`).
- [TypeScript hooks and custom routes](extensions/hooks.md) — `hooks`
  (`beforeRequest`, `afterRead`, `beforeWrite`, `afterWrite`, `afterResponse`)
  and `routes` (`'GET /custom/...'`).
- `pathPrefix` — serve the API under a prefix such as `/rest/v1`.
- `maxBodyBytes` — the request body size limit, 10 MiB by default. A body over
  it is refused with `413 PGRST113` (from `Content-Length` before reading, or
  while streaming a chunked body). PostgREST relies on a reverse proxy for
  this; anygrest enforces it in the handler itself.
- `clientErrorVerbosity` defaults to `'minimal'` — error bodies carry only
  `code` and `message`, so PostgreSQL `DETAIL`/`HINT` text and connection
  details are not leaked unless `'normal'`/`'verbose'` is set (PostgREST
  defaults to `verbose`).

## Query plans

- **`explain` / `explain analyze`** — PostgREST's query-plan media type
  `application/vnd.pgrst.plan` (postgrest-js `explain()`, with or without
  `analyze`) is served on every engine. PostgreSQL returns `EXPLAIN` unchanged;
  the other engines map their native plan onto the same top-level shape
  (`[{ Plan: { Node Type, … } }]`), using the text plan where the engine has
  no JSON plan. `options=analyze` is answered `406 PGRST107` on Redshift and
  SQLite, which have no equivalent. `dbPlanEnabled` defaults to `false`, as
  PostgREST's `db-plan-enabled` does; see the **Explain** rows of
  [compatibility.md](compatibility.md).

## API surface

- **`Accept: application/vnd.pgrst.object+json` on a read rejects anything but
  exactly one row** with `406 PGRST116 "Cannot coerce the result to a single JSON
  object"` and `details: "The result contains N rows"`, matching upstream. A
  `?limit=1` that fetches one row answers `200`.
- **`OPTIONS` answers from the table's own capabilities**, so a read-only
  relation gets `OPTIONS,GET,HEAD` and a writable one adds the write methods,
  matching upstream. It does not reflect a *request's* role, so a role that
  cannot write still sees the table-level list.
- **Several schemas may be served from one instance** (`schemas: ['a', 'b']`, the
  first is the default). `Accept-Profile` / `Content-Profile` select one and the
  answer carries the matching `Content-Profile`; an unexposed name is
  `406 PGRST106` (`Invalid schema: <name>`, with the served ones in `hint`).
  The OpenAPI document at `/` is built from the profile's schema too.
- **`readOnly: true` refuses writes at the HTTP layer** (`405 PGRST117`, `Allow`
  reduced to reads), like `db-read-only`. It is not a database grant: a `GET`
  that calls a `STABLE` routine which writes still writes, so pair it with a
  read-only database role for a real guarantee.

## Query language

- **Array and range operators (`cs`, `cd`, `ov`, `sl`, `sr`, `nxr`,
  `nxl`, `adj`) are PostgreSQL / CockroachDB only.** The operand is bound
  exactly as written — `tags=cs.{a,b}` becomes an array literal and
  `span=adj.[1,5)` a range literal — which is what upstream does. **ENGINE**:
  MySQL, MariaDB, MSSQL and Oracle answer `400 PGRST100` naming the operator
  (`the 'cs' operator is not supported by mysql`) before a statement is built;
  SQLite still emits the operator and lets the engine reject it (its tests pin
  that). Those engines have no array/range types, and the closest
  equivalent — a `JSON_CONTAINS`-style check — differs in ordering, duplicates
  and empty-array handling.
- **Full-text search (`fts` / `plfts` / `phfts` / `wfts`) is PostgreSQL and
  CockroachDB only.** Other engines answer `400 PGRST100`. **ENGINE**: MySQL's
  `MATCH … AGAINST` and MSSQL's `CONTAINS` use different indexing, tokenisation
  and relevance; a query cannot be translated without changing its results.
  CockroachDB also lacks `phfts` / `wfts` and the `(config)` form.
- **`match` / `imatch` work on every engine that has a regex operator**:
  PostgreSQL (`~` / `~*`), MySQL (`REGEXP_LIKE(..., 'c' / 'i')`), MariaDB
  (`REGEXP BINARY` / inline `(?i)`), SQL Server 2025 and Oracle 23
  (`REGEXP_LIKE`, with `'i'` for `imatch`). **ENGINE**: SQLite has no regex at
  all and answers `400 PGRST100`.
- **Text ordering follows the database's collation.** PostgREST's own suite runs on
  `initdb --no-locale` (the `C` collation, `nix/tools/withTools.nix:85`), where
  `README.md` sorts before `autoexec.bat` and `xyyx` before `xYYx`. On a
  database created with, say, `en_US.utf8` both orders invert and the suite's
  `text/csv` and embed-`order` examples fail. This is the database's property,
  not a translation: point the spec run at a `C`-collation database.

## Schema and metadata

- **A view's relations are inferred on PostgreSQL only, and never by parsing
  SQL in TypeScript.** The engine parses for us: `pg_rewrite`'s `_RETURN`
  `pg_node_tree` is turned into JSON by `replace()` inside the query, and
  `json_array_elements(...->0->'targetList')` yields each base column, mirroring
  PostgREST's `allViewsKeyDependencies`. `addViewM2OAndO2ORels` then derives a
  relation per view column name. Embedding through a view therefore works as on
  upstream, with two limits: a base table in a schema that is not exposed (a view
  over `private.*`) is not reached, because its constraints need a catalogue
  read under another role; and the other engines infer nothing here, as their
  catalogues expose no comparable lineage. Views themselves are fully supported
  as *targets*: they are introspected with their kind and their `INSERT` /
  `UPDATE` / `DELETE` capability, and an auto-updatable view is addressed by
  `PUT` using the payload's columns where it has no primary key.
- **OpenAPI is Swagger 2.0 and mirrors upstream's document**: schema, table
  and column comments, column `format` and `enum` labels, and the `/rpc/<name>`
  paths are all emitted. `openApiMode` selects `follow-privileges` (default),
  `ignore-privileges` or `disabled` (`404 PGRST126`), and a `rootSpec` routine
  can replace the generated document. `follow-privileges` fails **closed**: an
  engine or query that cannot report the request role's privileges lists no
  tables rather than the full schema (PostgREST has no such engine-dependent
  fallback); the `tables` allowlist hides tables from the document in both
  modes.
- **RPC is served and documented**: `PGRST202` / `PGRST203` (overload
  resolution by parameter name) work, and each routine appears as a
  `POST /rpc/<name>` path with its arguments.

## Authentication

- **`jwt.required: false` is an anygrest-only switch.** PostgREST has no such
  option: a JWT server without `db-anon-role` answers 401 PGRST302 to a tokenless
  request. anygrest keeps that default (`required: true`) and lets `required:
  false` run a request with *no* token as the connecting role when no
  `anonymousRole` is set. It does not relax token checking — a token that is
  sent and is invalid (malformed, wrong key, expired, wrong `aud`) is always
  401 PGRST301/PGRST303, and a server without a key answers 500 PGRST300 to any
  token.
- **`jwt.roles` is an anygrest extension, a rename map for the role claim.**
  PostgREST uses the `jwt-role-claim-key` claim verbatim as the database role;
  anygrest applies `roles[claim] ?? claim` on top (e.g. `{ anon: 'c##anon' }` for
  Oracle common roles). An unmapped claim is used verbatim as PostgREST does, so
  it is not an allow-list — the token issuer chooses the role and the database
  grants/RLS bound it.
- **The key set is read once, at construction.** `secret` / `publicKey` accept a
  shared secret, a PEM public key, a single JWK or a JWKSet, and any key in the set
  may verify a token — but a set fetched or changed later needs a new instance.
  `jwt-secret-is-base64` is not implemented: if `secret` is not JSON it is used
  as the raw HMAC key, so pass the decoded value, not its base64.
- **Only PostgreSQL holds the claims transaction-locally.** MySQL, MSSQL and
  Oracle keep them on the connection/session and anygrest clears them before the
  transaction commits; a `SET`-less driver that leaks a pooled connection would
  leak claims. **ENGINE**: no other engine has PostgreSQL's
  `set_config(…, is_local := true)` equivalent.
- **SQLite has no session variables**, so `jwt` there authenticates but exposes
  nothing to SQL (**ENGINE**).
- **Redshift `SET SESSION AUTHORIZATION` needs a superuser**; PostgreSQL's
  transaction-local role switch does not.

## See also

- [compatibility.md](compatibility.md) — measured feature matrix per engine
- [development/features.md](development/features.md) — detailed implementation status (developer record)
- [development/postgrest-spec-runs.md](development/postgrest-spec-runs.md) — upstream spec runs
