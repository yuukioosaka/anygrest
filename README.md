# anygrest

[![CI](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml/badge.svg)](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml)

**Turn any SQL database into a PostgREST-compatible REST API — no code generation, no schema files.**

anygrest introspects a SQLite / MySQL / MariaDB / PostgreSQL / CockroachDB / Redshift / MSSQL / Oracle schema at startup and serves the exact query syntax PostgREST clients expect, so [`@supabase/postgrest-js`](https://github.com/supabase/postgrest-js) and `fetch` calls written for Supabase keep working against your own database.

- TypeScript, ESM, strict mode
- No web framework required → the app is a standards-based `(Request) => Response` handler (`app.fetch`), usable from Node, Express, Fastify, Next.js, Hono, AWS Lambda, Bun, Deno, Workers…
- [Knex.js](https://knexjs.org/) for SQL generation with per-dialect handling

```bash
npm install anygrest knex pg @hono/node-server   # swap pg for sqlite3 / mysql2 / mssql / oracledb
```

## Quick start

```ts
import { serve } from '@hono/node-server';
import knex from 'knex';
import { createAnygrest } from 'anygrest';

const database = {
  knex: knex({ client: 'pg', connection: process.env.DATABASE_URL }),
  dialect: 'postgres' as const,
};

// `anygrest.fetch` is a plain `(Request) => Response`, so any host works.
// `pathPrefix` serves the API under `/rest/v1`, which is where `supabase-js` looks.
const anygrest = await createAnygrest(database, { maxRows: 1000, pathPrefix: ['rest', 'v1'] });

serve({ fetch: anygrest.fetch, port: 3000 });
```

```bash
curl "http://localhost:3000/rest/v1/posts?select=id,title,users(name),comments(author_name)&order=id.asc"
```

```json
[
  {
    "id": 1,
    "title": "Intro to PostgREST",
    "users": { "name": "Ada Lovelace" },
    "comments": [{ "author_name": "Alan" }, { "author_name": "Grace" }]
  }
]
```

With a Supabase client — just point it at anygrest. No wrapper is needed: `pathPrefix` is
what makes `/rest/v1/posts` resolve to `posts`.

```ts
import { createClient } from '@supabase/supabase-js';

const supabase = createClient('http://localhost:3000', 'unused-anon-key');
const { data } = await supabase.from('posts').select('id, title, users(name)').eq('published', true);
```

## What you get

| METHOD | FEATURE |
| --- | --- |
| `GET /:table` | Rows as a JSON array, with `Content-Range` on every response. `Range: 0-9` pages like `limit`/`offset`; `Accept: application/vnd.pgrst.object+json` returns a single object. |
| `POST /:table` | Insert one row or an array. `201` + rows with `Prefer: return=representation`, otherwise `204`. |
| `PATCH /:table?…` | Update rows matching the filters. |
| `PUT /:table?…` | Upsert one row addressed by primary key. |
| `DELETE /:table?…` | Delete rows matching the filters (`return=representation` returns them). |
| `OPTIONS /:table` | `200` with an `Allow` header built from what that table can do. CORS preflight is answered `200` for any path. |
| `GET /` | OpenAPI (Swagger 2.0) document generated from the schema cache. |
| `GET\|POST /rpc/:name` | Stored procedures. |

Filters, embeds, aggregates, `Prefer` headers, paging and counts are the
PostgREST syntax; see [docs/querying.md](docs/querying.md) for the summary and
the [PostgREST API reference](https://docs.postgrest.org/en/v17/references/api/tables_views.html)
for the full grammar.

Two things PostgREST cannot do, added by anygrest:

- **Schema cache snapshots** — introspect at build time, serve from a JSON file at runtime ([docs/extensions/schema-cache.md](docs/extensions/schema-cache.md))
- **TypeScript hooks and custom routes** — validate/rewrite reads and writes, mask columns, add your own endpoints ([docs/extensions/hooks.md](docs/extensions/hooks.md))

## Documentation

| Document | What it covers |
| --- | --- |
| [docs/getting-started.md](docs/getting-started.md) | Install → connect → first request, SQLite and PostgreSQL |
| [docs/options.md](docs/options.md) | Every `AnygrestOptions` field, its default and the PostgREST setting it mirrors |
| [docs/querying.md](docs/querying.md) | `select`, filters, embeds, ordering, paging, `Prefer` headers, RPC, profiles |
| [docs/authentication.md](docs/authentication.md) | JWT verification, anonymous role, claims and request context per engine, `preRequest` |
| [docs/extensions/schema-cache.md](docs/extensions/schema-cache.md) | Build-time introspection snapshot, `bundled`, multi-schema, CI generation |
| [docs/extensions/hooks.md](docs/extensions/hooks.md) | Hooks, `WritePayload`, `hookError`, custom `routes` |
| [docs/deployment.md](docs/deployment.md) | Mounting in Node/Express/Fastify/Hono/Next.js/Bun/Deno/Lambda/Workers/Vercel, caveats |
| [docs/errors.md](docs/errors.md) | Error body shape, `PGRST*` and SQLSTATE codes, headers |
| [docs/openapi.md](docs/openapi.md) | `GET /` document, `openApiMode`, `rootSpec` |
| [docs/compatibility.md](docs/compatibility.md) | Measured feature matrix per engine (generated) |
| [docs/postgrest-differences.md](docs/postgrest-differences.md) | Known limits and PostgREST differences, anygrest extensions |
| [`examples/`](examples) | One runnable setup per framework/platform |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |
| [docs/README.md](docs/README.md) | Documentation map and writing rules |
| [docs/development/](docs/development/README.md) | Spec runs, measurements, feature status, handover notes (maintainers) |

## Databases

Every engine is driven through Knex; pass the driver name from `connectDatabase()` or an existing Knex instance.

| Engine | `client` | Driver | Notes |
| --- | --- | --- | --- |
| PostgreSQL | `postgres` / `postgresql` | `pg` | full PostgREST behaviour |
| CockroachDB | `cockroachdb` | `pg` | [sql/cockroachdb.sql](sql/cockroachdb.sql) |
| MySQL / MariaDB | `mysql` / `mariadb` | `mysql2` | [sql/mysql.sql](sql/mysql.sql) |
| MSSQL | `mssql` | `tedious` | [sql/mssql.sql](sql/mssql.sql) |
| Oracle | `oracle` | `oracledb` | [sql/oracle.sql](sql/oracle.sql) |
| Amazon Redshift | `redshift` | `pg` | [sql/redshift.sql](sql/redshift.sql) |
| SQLite | `sqlite` | `sqlite3` | no session variables |

Role switching and claims storage per engine are in
[docs/authentication.md](docs/authentication.md#engine-role-switch-and-claims-storage).

```ts
import { connectDatabase } from 'anygrest';

const { knex, dialect } = connectDatabase({
  client: 'mssql',
  connection: { server: 'localhost', database: 'app', user: 'sa', password: '…', options: { trustServerCertificate: true } },
});
```

### What works on each engine

The full matrix — with the reason behind every `no`, the upstream spec replay
and the regeneration steps — is in [docs/compatibility.md](docs/compatibility.md).
The short version: reads, filters, embeds, paging, inserts, updates, upserts,
deletes, RPC and the OpenAPI document work on all six server engines; array /
range operators and full-text search are PostgreSQL / CockroachDB only, and
`explain` is not implemented on any engine.

## How it works

- **Schema cache** — tables, columns, primary keys and foreign keys are read once via `PRAGMA`, `information_schema`, `sys.columns` / `all_tab_columns` (MSSQL / Oracle) and cached. Each foreign key produces a forward (many-to-one) and a reverse (one-to-many) relation, so `select=posts(title)` vs `select=users(name)` resolve automatically.
- **No N+1** — embeds are resolved DataLoader-style: one `WHERE fk IN (…)` query per relation edge per level, then rows are grouped and stitched in memory.
- **Dialect handling** — `ilike` becomes `ILIKE` on the PostgreSQL family and `LOWER(x) LIKE LOWER(?)` elsewhere; `is.true` becomes `IS TRUE` on PostgreSQL and `= 1` on the other engines; engines without `RETURNING` (MySQL, MSSQL, Oracle) re-select the affected rows by primary key.
- **Request context** — each request runs in a transaction; the PostgREST variables and the role switch are applied before the handler (see [docs/authentication.md](docs/authentication.md)).

## Project layout

```
examples/               one runnable setup per runtime/framework (see docs/deployment.md)
sql/                    database-side helpers per engine (claims functions, RLS examples)
├── postgres.sql        extensions.anygrest_claims() / anygrest_claim() / anygrest_role()
├── cockroachdb.sql     helpers that work with request.* and anygrest.* GUCs
├── mysql.sql           anygrest_claim() over @jwt_claims (JSON_EXTRACT)
sql/mssql.sql, sql/oracle.sql, sql/redshift.sql
src/
├── index.ts            public exports
├── app.ts              createAnygrest(): routes, JWT, request context, Prefer handling, OpenAPI
├── router.ts           the dependency-free router: 3 routes + 2 middleware (`app.fetch`)
├── hooks.ts            lifecycle hooks and custom routes (anygrest extension)
├── errors.ts           AnygrestError + driver error → PGRST/SQLSTATE translation
├── server.ts, demo.ts  demo server + seed data
├── log.ts              log levels, access log, logger sinks
├── openapi.ts          Swagger 2.0 document built from the schema cache
├── auth/
│   └── jwt.ts          token verification, claim validation, role JSON paths
├── db/
│   ├── knex.ts         connectDatabase(), dialect aliases, families, capabilities
│   ├── schema.ts       introspection (SQLite, Postgres, MySQL, MSSQL, Oracle) + SchemaCache
│   ├── introspect/
│   │   ├── views.ts    per-engine view/foreign-table discovery and DML capability
│   │   └── view-keys.ts
│   ├── session.ts      per-engine request context (claims, method, path, role switch)
│   ├── pool-timers.ts  unrefs tarn's reaping interval so idle pools don't pin the process
│   └── sqlite.ts       createSqliteKnex()
├── errors/
│   ├── mssql.ts        MSSQL error number → SQLSTATE
│   └── oracle.ts       ORA- code → SQLSTATE
├── http/
│   ├── guc.ts          response.* GUC headers/status overrides
│   └── response.ts     status codes, Content-Range, media negotiation, CORS, Server-Timing
├── query/
│   ├── ast.ts          query AST types (the parser ↔ SQL builder contract)
│   ├── parser.ts       select / filters / logic / order / limit / Prefer
│   └── request.ts      HTTP request → AST
└── sql/
    ├── filters.ts      filter AST → WHERE
    ├── matcher.ts      in-memory filter evaluation for rows already loaded (junction filters)
    ├── select.ts       SELECT list building (auto join keys)
    ├── read.ts         GET execution (batched relation loading)
    ├── rowselect.ts    reading a routine's result rows
    ├── rpc.ts          routine call planning and paging
    ├── rpc-read.ts     routine argument parsing (`?name=eq.1`)
    ├── rpc-types.ts    routine introspection (IN/OUT/INOUT, returns-set, volatility)
    ├── write.ts        POST / PATCH / PUT / DELETE
    ├── write-read.ts   the re-select a write uses where there is no RETURNING
    ├── serialize.ts    rows → JSON / CSV / scalar payloads
    └── values.ts       request values → driver-bound parameters
docs/                   user docs; docs/development/ holds spec runs and measurements
test/                   unit + integration tests, spec harness
```

## Development

```bash
npm run dev              # demo server on :3000 with an in-memory SQLite seed
npm test                 # parser, dialect, JWT, session-context and API integration tests
npm run typecheck        # tsc (strict, unused checks)
npm run build            # emit dist/
npm run test:examples    # end-to-end checks against the example servers
npm run test:all         # npm test + npm run test:examples
npm run test:integration # live databases from test/integration/docker-compose.yml
npm run dev:postgrest-spec # the server the upstream PostgREST spec suite runs against
npm run spec:cross       # replay the engine-independent upstream spec subset on all six engines
npm run compat:probe     # measure the per-engine feature matrix
npm run compat:doc       # regenerate docs/compatibility.md from that measurement
```

`npm run dev` also honours `DATABASE_URL` with `sqlite:./file.db`, `postgres://…`,
`cockroachdb://…`, `mysql://…` or `mariadb://…`. For MSSQL and Oracle, call
`connectDatabase({ client: 'mssql' | 'oracle', connection: {…} })` from your own
entry point — their connection objects are richer than a URL.

The full test notes — the `@supabase/supabase-js` engine tests, the
branch-coverage sweep, CI and release workflows, the `tar` override and the
upstream spec recipe — are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT