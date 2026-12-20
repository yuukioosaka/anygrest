# anygrest

[![CI](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml/badge.svg)](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml)

**Turn any SQL database into a PostgREST-compatible REST API — no code generation, no schema files.**

anygrest introspects a SQLite / MySQL / MariaDB / PostgreSQL / CockroachDB / MSSQL / Oracle schema at startup and serves the PostgREST query syntax and HTTP semantics, so [`@supabase/postgrest-js`](https://github.com/supabase/postgrest-js) (and any PostgREST client) works against your own database.

- TypeScript, ESM, strict mode · [Knex.js](https://knexjs.org/) for SQL
- No web framework: `createAnygrest()` returns a standards-based `(Request) => Response` handler
- Beyond PostgREST: build-time schema cache, TypeScript hooks and custom routes

```bash
npm install anygrest knex pg   # swap pg for sqlite3 / mysql2 / mssql / oracledb
```

## Quick example

```ts
import { serve } from 'anygrest/server';
import knex from 'knex';
import { createAnygrest } from 'anygrest';

const anygrest = await createAnygrest(
  { knex: knex({ client: 'pg', connection: process.env.DATABASE_URL }), dialect: 'postgres' },
  { maxRows: 1000, pathPrefix: ['rest', 'v1'] }, // /rest/v1 is where supabase-js looks
);
serve({ fetch: anygrest.fetch, port: 3000 });
```

```bash
curl "http://localhost:3000/rest/v1/posts?select=id,title,users(name)&order=id.asc"
```

```ts
const supabase = createClient('http://localhost:3000', 'unused-anon-key');
const { data } = await supabase.from('posts').select('id, title, users(name)').eq('published', true);
```

## Documentation index

| Area | Documents |
| --- | --- |
| **Start here** | [Getting started](getting-started.md) · [Getting started with Docker](getting-started-docker.md) · [Options](options.md) · [Querying](querying.md) · [Authentication](authentication.md) · [Row-level security](rls.md) · [Hardening](hardening.md) · [Deployment](deployment.md) |
| **Reference** | [Errors](errors.md) · [OpenAPI](openapi.md) · [Compatibility matrix](compatibility.md) · [PostgREST differences](postgrest-differences.md) |
| **anygrest extensions** | [Schema cache snapshots](extensions/schema-cache.md) · [Hooks and custom routes](extensions/hooks.md) |
| **Examples** | [`examples/`](../examples) — one runnable setup per framework |
| **Project** | [CHANGELOG](../CHANGELOG.md) · [CONTRIBUTING](../CONTRIBUTING.md) · [Development records](development/README.md) · [Repository README](../README.md) |

Maintainer records (spec runs, measurements, dated status) live in [`development/`](development/README.md).

## What it serves

| METHOD | PATH | |
| --- | --- | --- |
| `GET` | `/:table` | Rows as JSON (with `Content-Range`); `Range` pages, `Accept: application/vnd.pgrst.object+json` returns one object |
| `POST` `PATCH` `PUT` `DELETE` | `/:table` | Insert, update, upsert (by primary key), delete; `Prefer: return=representation` returns rows |
| `OPTIONS` | `/:table` | `Allow` from the table's capabilities; CORS preflight for any path |
| `GET|POST` | `/rpc/:name` | Stored procedures |
| `GET` | `/` | OpenAPI (Swagger 2.0) document from the schema cache |

Filters, embeds, aggregates, `Prefer` headers, paging, counts and profiles are the PostgREST syntax — see [querying](querying.md) and the upstream [API reference](https://docs.postgrest.org/en/v17/references/api/tables_views.html). When a request cannot be served, the error codes match PostgREST ([errors](errors.md)).

## Databases

PostgreSQL · CockroachDB · MySQL · MariaDB · MSSQL · Oracle · SQLite — all through Knex (`connectDatabase()` or your own instance). Per-engine features are measured in [compatibility](compatibility.md); role switching and claims storage are in [authentication](authentication.md#engine-role-switch-and-claims-storage).

## How it works

- **Schema cache** — tables, columns, keys and foreign keys are read once and cached; each foreign key gives a forward and a reverse relation, so `select=posts(title)` / `select=users(name)` resolve automatically.
- **No N+1** — embeds are loaded per relation edge per level and stitched in memory.
- **Dialect handling** — `ilike`, `is.true`, `RETURNING` and the rest are translated per engine.
- **Request context** — each request runs in a transaction with the PostgREST variables and the JWT role applied first ([authentication](authentication.md)).

## Project layout

| Path | Contents |
| --- | --- |
| `src/` | `app.ts` (`createAnygrest`), `router.ts`, `hooks.ts`, `errors.ts`, `auth/`, `db/`, `http/`, `query/`, `sql/` |
| `sql/` | Database-side helpers per engine (claims functions, RLS examples) |
| `examples/` | One runnable setup per framework/platform ([deployment](deployment.md)) |
| `docs/` | These guides, plus `development/` for maintainer records |
| `test/` | Unit and integration tests, spec harness |

Developer commands (`npm test`, `npm run dev`, `npm run compat:probe`, …) and CI/release notes are in [CONTRIBUTING](../CONTRIBUTING.md).


