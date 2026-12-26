# anygrest

[![CI](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml/badge.svg)](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml)

**A programmable, PostgREST-compatible REST API Server for your ANY SQL database.**

```mermaid
flowchart TD
  subgraph clients["Any PostgREST client"]
    direction LR
    c1["@supabase/postgrest-js"]
    c2["curl / fetch / HTTP"]
  end

  subgraph app["anygrest — TypeScript, no framework, no code generation"]
    direction TB

    subgraph core["<b>anygrest</b> · PostgREST-compatible REST API"]
      direction LR
      a["reads · writes · RPC · OpenAPI"]
      h["<b>Hooks</b><br/>validate · rewrite · mask SQL<br/>+ custom routes"]
      s["<b>schema cache</b> <i>(optional)</i><br/>snapshot · skip introspection<br/>on cold start"]
      h -.-> a
      s -.->|"load at startup"| a
    end
  end

  subgraph dbs["Your SQL database — already yours"]
    direction LR
    d1["PostgreSQL · CockroachDB"]
    d2["MySQL · MariaDB"]
    d3["MSSQL · Oracle"]
    d4["SQLite"]
  end

  c1 & c2 -->|"REST / HTTP"| core
  a -->|"Knex — no schema files"| dbs

  classDef brand fill:#3ecf8e,stroke:#1f9b63,color:#0b2e1a,font-weight:bold;
  classDef optional fill:#f6f8fa,stroke:#8c959f,stroke-dasharray:4 3,color:#24292f;
  class a brand;
  class s optional;
```

Works with PostgreSQL, MySQL, SQLite, MSSQL, Oracle and more. No code generation, no schema files.

- Bring your own database: Use @supabase/postgrest-js or any PostgREST client with the SQL database you already have.
- Programmable in TypeScript: Custom Validate, rewrite and mask **SQL** with hooks, and add custom routes alongside the generated API.
- Serverless-ready: Snapshot your schema at build time and skip database introspection on cold start, so environments like AWS Lambda start faster.

```bash
npm install anygrest knex pg   # swap pg for sqlite3 / mysql2 / mssql / oracledb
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
import { serve } from 'anygrest/server';
import knex from 'knex';
import { createAnygrest } from 'anygrest';

const anygrest = await createAnygrest(
  { knex: knex({ client: 'pg', connection: process.env.DATABASE_URL }), dialect: 'postgres' },
  { pathPrefix: ['rest', 'v1'] },
);
serve({ fetch: anygrest.fetch, port: 3000 });
```

```bash
curl "http://localhost:3000/rest/v1/posts?select=id,title,users(name)&order=id.asc"
```

or

```ts
import { PostgrestClient } from '@supabase/postgrest-js';

const db = new PostgrestClient('http://localhost:3000/rest/v1');

// Read with an embedded relation
const { data, error } = await db.from('posts').select('id, title, users(name)').order('id', { ascending: true });

if (error) throw error;
  console.log(data);
```

Reads, writes (`POST`/`PATCH`/`PUT`/`DELETE`), `OPTIONS`, RPC (`/rpc/:name`) and the OpenAPI document at `/` are served on every supported engine. See [docs/compatibility.md](docs/compatibility.md) for what each engine can do.

## Databases

PostgreSQL · CockroachDB · MySQL · MariaDB · MSSQL · Oracle · SQLite —
all through Knex. Driver names, role switching and claims storage are in the
[database guides](docs/authentication.md#engine-role-switch-and-claims-storage).

## License

MIT
