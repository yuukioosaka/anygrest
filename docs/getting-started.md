# Getting started

This guide takes you from an empty project to a working PostgREST-compatible
API on your own database. Every step has runnable code. For the full option
list see [options.md](options.md); for the supported engines see the table in
the README and [compatibility.md](compatibility.md).

## 1. Install

anygrest is a TypeScript library and a `(Request) => Response` handler; it
brings no web framework. Pick a Node HTTP adapter and your database driver.

```bash
# SQLite (easiest to try)
npm install anygrest knex sqlite3

# PostgreSQL
npm install anygrest knex pg

# MySQL / MariaDB: mysql2 · MSSQL: tedious · Oracle: oracledb
```

Node 22 or newer is required. The examples below use `tsx` to run TypeScript
directly, or you can compile with `tsc` / your bundler.

## 2. Connect a database

`createAnygrest` accepts a `Database`: `{ knex, dialect }`. Either build a Knex
instance yourself or let `connectDatabase()` (exported from anygrest) choose a
driver from the `client` name:

```ts
import { connectDatabase } from 'anygrest';

const database = connectDatabase({
  client: 'postgres',                       // 'sqlite' | 'postgres' | 'cockroachdb' | 'mysql' | 'mariadb' | 'mssql' | 'oracle'
  connection: process.env.DATABASE_URL,
});
// database is { knex, dialect: 'postgres' }
```

`client` is the PostgREST-style name, not the Knex one; `postgrespg`-style
aliases are normalised for you. For MSSQL and Oracle, pass a connection object
instead of a URL (their drivers take richer options, e.g.
`options: { trustServerCertificate: true }`).

TLS on the URL forms: a MySQL/MariaDB URL accepts `?ssl=require` (or `true`) to
encrypt without verifying the server certificate, and `?ssl=verify-ca` /
`?ssl=verify-full` to verify it. A `sqlserver://` URL encrypts by default and
trusts the server certificate unless `?trustServerCertificate=false` is given
(that is what `tedious` expects from a `sqlserver://` URL; pass a connection
object with `options: { trustServerCertificate: false }` to verify a
certificate, and `?encrypt=false` to turn TLS off).

SQLite needs no server at all; `createSqliteKnex('./app.db')` (also exported)
opens a file and creates it on first write. For a zero-config demo,
`npm run dev` starts a seeded in-memory SQLite server on port 3000.

The bundled server (`src/server-node.ts`, `npx anygrest serve` from an install;
`npm start` / `npm run dev` in this repository) is configured by environment
variables, each parsed strictly — a malformed value fails the start with a
message naming the variable:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Listen port, an integer from 1 to 65535. |
| `DATABASE_URL` | in-memory SQLite | `sqlite:./file.db`, `postgres://…`, `cockroachdb://…`, `mysql://…`, `mariadb://…`, `sqlserver://…` or `oracle://…`. |
| `SQLITE_FILE` | `:memory:` | SQLite file when `DATABASE_URL` is unset. |
| `MAX_ROWS` | `1000` | `maxRows` (`db-max-rows`), a non-negative integer. |
| `MAX_BODY_BYTES` | 10 MiB | `maxBodyBytes`: a positive whole number of bytes, or `Infinity` to lift the limit. |
| `ANYGREST_DEBUG` | off | `true`/`1` turns on `debug`, which logs every transaction's SQL **with its bound values** (request data, JWT-derived claims, PII) to stderr. Keep it off for real data. |
| `ANYGREST_SCHEMA` | `public` | `context.schema` (`db-schemas`). |
| `PGRST_DB_TX_ROLLBACK_ALL` | off | `true` rolls every request's transaction back unless it asked to commit. |
| `PGRST_DB_TX_ALLOW_OVERRIDE` | on | `false` ignores `Prefer: tx=commit\|rollback`. |
| `MAX_INSERT_ROWS` | unset | `maxInsertRows`: rows per insert statement (positive integer). |
| `ANYGREST_EXTRA_SEARCH_PATH` | unset | `context.extraSearchPath`, comma-separated. |
| `ANYGREST_SCHEMAS` | unset | `schemas`, comma-separated. |
| `ANYGREST_READ_ONLY` | off | `true` refuses every write (`405 PGRST117`). |
| `ANYGREST_PRE_REQUEST` | unset | `preRequest` SQL function. |
| `ANYGREST_CACHE_CONTROL` | `no-store` | `cacheControl`; `none` sends no header. |
| `ANYGREST_TRUST_FORWARDED_FOR` | off | `true` trusts `X-Forwarded-For`. |
| `ANYGREST_PATH_PREFIX` | unset | `pathPrefix`, comma-separated segments (e.g. `rest,v1`). |
| `ANYGREST_TABLES` | all | `tables`, comma-separated names. |
| `ANYGREST_DB_AGGREGATES` | off | `true` enables aggregate selects. |
| `ANYGREST_DB_PLAN_ENABLED` | off | `true` enables the query-plan media type (`406 PGRST107` when off). |
| `ANYGREST_SERVER_TIMING` | on | `false` disables `Server-Timing`. |
| `ANYGREST_CLIENT_ERROR_VERBOSITY` | `minimal` | `minimal`, `normal` or `verbose`. |
| `ANYGREST_URL_USE_LEGACY_TARGET_NAMES` | on | `false` rejects legacy target names. |
| `ANYGREST_LOG_LEVEL` | `error` | `crit`, `error`, `warn`, `info` or `debug`. |
| `ANYGREST_TRACE_HEADER` | unset | `traceHeader` request header name. |
| `CORS_ALLOWED_ORIGINS` | any origin | `cors.allowedOrigins`, comma-separated. |
| `CORS_MAX_AGE` | `86400` | `cors.maxAge` in seconds. |
| `JWT_SECRET` | unset | `jwt.secret` (HS* shared secret). Setting any `JWT_*` turns JWT on. |
| `JWT_PUBLIC_KEY` | unset | `jwt.publicKey` (PEM; `\n` escapes become newlines). |
| `JWT_ALGORITHMS` | default | `jwt.algorithms`, comma-separated (e.g. `RS256,ES256`). |
| `JWT_AUDIENCE` | unset | `jwt.audience`, comma-separated. |
| `JWT_ANONYMOUS_ROLE` | unset | `jwt.anonymousRole` (`db-anon-role`). |
| `JWT_ROLE_CLAIM_KEY` | `$.role` | `jwt.roleClaimKey`. |
| `JWT_REQUIRED` | on | `jwt.required`; `false` is the legacy tokenless switch. |
| `JWT_ROLES` | unset | `jwt.roles` as `claim=role` pairs, comma-separated. |
| `JWT_CACHE_MAX_ENTRIES` | off | `jwt.cacheMaxEntries`. |
| `ANYGREST_OPENAPI` | off | `openapi`: `true` serves `GET /` (the schema document). |
| `ANYGREST_OPENAPI_MODE` | `follow-privileges` | `openApiMode`: `follow-privileges`, `ignore-privileges` or `disabled`. |
| `ANYGREST_OPENAPI_SERVER_PROXY_URI` | unset | `openApiServerProxyUri`. |
| `ANYGREST_OPENAPI_CACHE_MAX_ENTRIES` | `32` | `openApiCacheMaxEntries`. |
| `ANYGREST_OPENAPI_SECURITY_ACTIVE` | off | `openApiSecurityActive`. |
| `ANYGREST_ROOT_SPEC` | unset | `rootSpec` routine. |
| `ANYGREST_OPENAPI_TITLE` / `_DESCRIPTION` / `_VERSION` | schema comment | `openApiTitle` / `openApiDescription` / `openApiVersion`. |
| `ANYGREST_SCHEMA_CACHE_PATH` | `./schema-cache.json` | `schemaCache.path`. |
| `ANYGREST_SCHEMA_CACHE_LOAD` | off | `schemaCache.load`. |
| `ANYGREST_SCHEMA_CACHE_SAVE` | off | `schemaCache.save`. |

## 3. Create the handler

```ts
import { serve } from 'anygrest/server';
import { createAnygrest } from 'anygrest';

const anygrest = await createAnygrest(database, {
  maxRows: 1000,
});

serve({ fetch: anygrest.fetch, port: 3000 });
```

> **Without `jwt`, every request runs with the database role of the
> connection** (`DATABASE_URL`), with full access to whatever that role can
> read or write. That is fine for a local demo, but do not expose such a server
> to others: any client gets the connecting role's privileges. To enforce
> roles and row-level security, configure `jwt` (see
> [Add authentication](#6-add-authentication)). For a public deployment see
> [Hardening for internet exposure](hardening.md).

`anygrest.fetch` is a plain `(Request) => Response`; `anygrest.app` is the same
function. Nothing is tied to a framework, so the handler mounts in Express,
Fastify, Next.js, Hono, Bun, Deno, Lambda, Workers or a bare `node:http` server
(see [deployment.md](deployment.md)).

At construction anygrest introspects the schema once (tables, columns, primary
keys, foreign keys, routines) and keeps it in memory. `anygrest.schema` is that
cache; `await anygrest.reload()` re-reads it after DDL changes.

## 4. Make the first request

```bash
# list rows
curl "http://localhost:3000/posts?select=id,title"

# embed a related table (many-to-one) and its children (one-to-many)
curl "http://localhost:3000/posts?select=id,title,users(name),comments(author_name)&order=id.asc"

# insert, with the created row returned
curl -X POST "http://localhost:3000/posts" \
  -H 'Content-Type: application/json' -H 'Prefer: return=representation' \
  -d '{"title":"hello","user_id":1}'

# call a stored procedure
curl -X POST "http://localhost:3000/rpc/add" -H 'Content-Type: application/json' -d '{"a":1,"b":2}'
```

Every response carries `Content-Range`; a `Range: 0-9` header pages like
`limit`/`offset`, and `Prefer: count=exact` makes the total known. See
[querying.md](querying.md) for the full syntax.

## 5. Serve a Supabase client

`@supabase/supabase-js` always appends `/rest/v1` to the origin you give it, so
either serve the API under that prefix (`pathPrefix`) or sit behind a proxy
that strips it:

```ts
const anygrest = await createAnygrest(database, { pathPrefix: ['rest', 'v1'] });
```

```ts
import { createClient } from '@supabase/supabase-js';

const supabase = createClient('http://localhost:3000', 'unused-anon-key');
const { data } = await supabase.from('posts').select('id, title, users(name)').eq('published', true);
```

## 6. Add authentication

With `jwt`, anygrest authenticates tokens exactly as PostgREST v14 does and
runs each request as the token's `role`; on PostgreSQL the PostgREST variables
(`request.jwt.claims`, `request.method`, `request.path`, `request.headers`,
`request.cookies`) are exposed inside the request transaction, so existing RLS
policies work unchanged. See [authentication.md](authentication.md).

```ts
const anygrest = await createAnygrest(database, {
  jwt: {
    secret: process.env.JWT_SECRET, // HS* shared secret; required — never hardcode a default
    anonymousRole: 'anon',          // role for requests without a token
  },
});
```

`secret` / `publicKey` has no fallback value: read it from the environment (or
a secret manager) and start without it rather than shipping a placeholder that
anyone could copy to forge tokens.

## 7. Next steps

- [Options](options.md) — every option, its default, and the PostgREST setting it mirrors
- [Querying](querying.md) — select, filters, embeds, paging, `Prefer` headers
- [Schema cache snapshots](extensions/schema-cache.md) — build-time introspection, no DB at startup
- [Hooks and custom routes](extensions/hooks.md) — TypeScript hooks and your own endpoints (anygrest extensions)
- [Deployment](deployment.md) — mount it in your framework or platform
- [Errors](errors.md) — error codes and the response shape
- [Compatibility](compatibility.md) — what each engine can do
- [`examples/`](../examples) — one runnable setup per framework
