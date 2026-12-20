# anygrest

[![CI](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml/badge.svg)](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml)

**Turn any SQL database into a PostgREST-compatible REST API — no code generation, no schema files.**

anygrest introspects a SQLite / MySQL / MariaDB / PostgreSQL / CockroachDB / Redshift / MSSQL / Oracle schema at startup and serves the PostgREST query syntax and HTTP semantics, so `@supabase/postgrest-js` (and any PostgREST client) works against your own database.

- TypeScript, ESM, strict mode · [Knex.js](https://knexjs.org/) for SQL
- No web framework required: `createAnygrest()` returns a `(Request) => Response` handler
- Beyond PostgREST: build-time schema cache, TypeScript hooks and custom routes

```bash
npm install anygrest knex pg   # swap pg for sqlite3 / mysql2 / mssql / oracledb; @hono/node-server is included
```

## Start here

| If you want to… | Read |
| --- | --- |
| get a first request working (SQLite / PostgreSQL) | [docs/getting-started.md](docs/getting-started.md) |
| run anygrest with Docker | [docs/getting-started-docker.md](docs/getting-started-docker.md) |
| pass any option to `createAnygrest()` | [docs/options.md](docs/options.md) |
| write queries (filters, embeds, `Prefer`, paging, RPC) | [docs/querying.md](docs/querying.md) |
| authenticate with JWT and expose claims to SQL | [docs/authentication.md](docs/authentication.md) |
| enforce row-level security (policies per database engine) | [docs/rls.md](docs/rls.md) |
| harden a server for internet exposure (auth, limits, CORS, TLS) | [docs/hardening.md](docs/hardening.md) |
| mount it in a framework or serverless platform | [docs/deployment.md](docs/deployment.md) |

## Documentation index

| Area | Documents |
| --- | --- |
| **Guides** | [Getting started](docs/getting-started.md) · [Getting started with Docker](docs/getting-started-docker.md) · [Options](docs/options.md) · [Querying](docs/querying.md) · [Authentication](docs/authentication.md) · [Row-level security](docs/rls.md) · [Hardening](docs/hardening.md) · [Deployment](docs/deployment.md) |
| **Reference** | [Errors](docs/errors.md) · [OpenAPI](docs/openapi.md) · [Compatibility matrix](docs/compatibility.md) · [PostgREST differences](docs/postgrest-differences.md) |
| **anygrest extensions** | [Schema cache snapshots](docs/extensions/schema-cache.md) · [Hooks and custom routes](docs/extensions/hooks.md) |
| **Examples** | [`examples/`](examples) — one runnable setup per framework |
| **Project** | [CHANGELOG](CHANGELOG.md) · [CONTRIBUTING](CONTRIBUTING.md) · [Documentation map](docs/README.md) · [Development records](docs/development/README.md) |

## Quick example

```ts
import { serve } from '@hono/node-server';
import knex from 'knex';
import { createAnygrest } from 'anygrest';

const anygrest = await createAnygrest(
  { knex: knex({ client: 'pg', connection: process.env.DATABASE_URL }), dialect: 'postgres' },
  { maxRows: 1000, pathPrefix: ['rest', 'v1'] },
);
serve({ fetch: anygrest.fetch, port: 3000 });
```

```bash
curl "http://localhost:3000/rest/v1/posts?select=id,title,users(name)&order=id.asc"
```

Reads, writes (`POST`/`PATCH`/`PUT`/`DELETE`), `OPTIONS`, RPC (`/rpc/:name`) and the OpenAPI document at `/` are served on every supported engine. See [docs/compatibility.md](docs/compatibility.md) for what each engine can do.

## Databases

PostgreSQL · CockroachDB · MySQL · MariaDB · MSSQL · Oracle · Amazon Redshift · SQLite —
all through Knex. Driver names, role switching and claims storage are in the
[database guides](docs/authentication.md#engine-role-switch-and-claims-storage).

## License

MIT
