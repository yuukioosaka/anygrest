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
const anygrest = await createAnygrest(database, { maxRows: 1000, pathPrefix: ['rest/v1'] });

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

| METHOD | FEATURE  |
| --- | --- |
| `GET /:table` | Rows as a JSON array, with `Content-Range` on every response. The total is `*` (unknown) unless the request asks for it with `Prefer: count=exact`. `Range: 0-9` pages like `limit`/`offset`; with a known total, a page shorter than it is `206 Partial Content` and a range past it is `416`. `Accept: application/vnd.pgrst.object+json` returns a single object. |
| `POST /:table` | Insert one row or an array. Returns `201` + rows with `Prefer: return=representation`, otherwise `204`. |
| `PATCH /:table?…` | Update rows matching the filters. |
| `PUT /:table?…` | Upsert one row, addressed by primary key. |
| `DELETE /:table?…` | Delete rows matching the filters (`return=representation` returns them). |
| `OPTIONS /:table` | `200` with an `Allow` header built from what that table can do (an auto-updatable view gets `PUT`, a read-only one does not). CORS preflights are answered for any path with a `200`, never 401/404. |
| `GET /` | OpenAPI (Swagger 2.0) document generated from the schema cache. |

### Query syntax

The full grammar — operators, embedded resources, aggregates and the `Prefer`
headers — is documented upstream in the
[PostgREST API reference](https://docs.postgrest.org/en/v17/references/api/tables_views.html);
anygrest accepts the same syntax. The summary below is what most requests need.

```
?select=id,name,posts(title,comments(*))          # columns, aliases (alias:col), embedded relations
?select=*,author:users(name)
?select=id,tasks(count)                           # aggregate per embed
?select=count(),total:amount.sum()::text          # aggregates (needs dbAggregates)
?select=*,...tasks(title)                         # spread: the embed's rows are lifted into the parent
?id=eq.1&name=ilike.*ada*                         # eq neq gt gte lt lte like ilike in is
?id=in.(1,2,3)&name=in.("Ada, Lovelace",Grace)     # quoted list values keep commas
?id=eq(any).{1,2,3}                               # (any) / (all) quantifiers
?id=in.(1,2,3)&deleted_at=is.null
?id=not.eq.1&name=not.ilike.*x*                   # any operator takes the `not.` prefix
?id=isdistinct.1&name=match.^Ada                  # isdistinct, match / imatch
?tags=cs.{a,b}&span=adj.[1,5)                     # array/range: cs cd ov sl sr nxr nxl adj
?or=(status.eq.active,views.gt.100)&and=(id.gt.10,id.lt.20)
?order=created_at.desc.nullslast,name.asc          # asc desc nullsfirst nullslast
?order=created_at.desc&limit=10&offset=20
?comments.body=ilike.*sql*&comments.order=created_at.asc     # filter / order inside an embed
?select=id,data->>name&data->>name=eq.x            # JSON path (one segment)
```

Full-text search (`fts`, `plfts`, `phfts`, `wfts`) and type casts (`col::text`) are also
supported on the engines that can express them; see [Limits and PostgREST
differences](#limits-and-postgrest-differences) for the per-engine gaps.

`Prefer` headers: `return=representation|minimal|headers-only`, `count=exact|planned|estimated`
(sets `Content-Range`, works on reads too), `resolution=merge-duplicates|ignore-duplicates`
(upsert, with `?on_conflict=`), `missing=default|nulls`, `tx=commit|rollback`,
`max-affected=N` (with `handling=strict`, a write touching more rows is
`400 PGRST124`), and `handling=strict|lenient`. A preference the server does not
know is rejected with `400 PGRST122` unless `handling=lenient` was sent, and
`handling=strict` additionally rejects unknown preference tokens.

Writes with `Prefer: return=representation` honour `?select=` (columns and aliases; a `PATCH` cannot return embedded relations). `Accept-Profile` / `Content-Profile` naming any schema but the one served (`public` unless configured) are rejected with `406 PGRST106`.

Stored procedures are served at `GET|POST /rpc/:name`. Any routine is callable with either
method — volatility only picks the transaction mode, as upstream does — and a `DELETE` or
`PUT` on `/rpc/:name` is `405 PGRST101`. A set-returning routine honours
`Range` / `limit` / `offset`, and `Accept: text/csv` or
`application/vnd.pgrst.object+json` is negotiated after the call, against the result.

Errors follow PostgREST: `PGRST101`/`PGRST117` (method not allowed, with `Allow`), `PGRST103` (range/offset out of bounds), `PGRST106`, `PGRST200`/`PGRST201` (embed not found / ambiguous), `PGRST202`/`PGRST203` (RPC not found / overloaded), `PGRST204`, `PGRST205`, `PGRST302` (anonymous access disabled), `PGRST303` (JWT claims), and SQLSTATE codes such as `23505` (unique), `23503` (foreign key), `23502` (not null), `22P02` (invalid input). `details` carries the driver's constraint text.

Every response — success, error or 404 — carries `Vary: Accept, Prefer, Range` and, when the request has an `Origin`, the CORS policy.

The official Supabase client works through a `/rest/v1` prefix (`test/supabase-js.test.ts` drives it via `mountAt` from `examples/_shared/mount.ts`).

## Options

```ts
const anygrest = await createAnygrest(database, {
  maxRows: 1000,                       // hard cap on `limit` (PostgREST db-max-rows)
  dbAggregates: false,                 // serve aggregate selects (PostgREST db-aggregates-enabled)
  tables: ['users', 'posts'],          // expose only these (default: all); a `(table) => boolean` also works
  authenticate: (req) =>               // return false for a 401 PGRST302 (WWW-Authenticate: Bearer)
    req.headers.get('authorization') === `Bearer ${process.env.API_KEY}`,
  schemas: ['api', 'api_v2'],          // serve several schemas (PostgREST db-schemas); `Accept-Profile` picks one
  readOnly: false,                     // refuse writes with 405 PGRST117 (PostgREST db-read-only)
  trustForwardedFor: true,             // derive `x-real-ip` from the leftmost `X-Forwarded-For` entry
  openapi: true,                       // serve OpenAPI at `/`
  openApiMode: 'follow-privileges',    // follow-privileges | ignore-privileges | disabled
  openApiTitle: 'My API',              // OpenAPI info.title (default: schema comment)
  openApiVersion: '1.0.0',             // OpenAPI info.version (default: package.json version)
  openApiServerProxyUri: 'https://api.example.com', // describe a proxy host instead of this server
  openApiSecurityActive: true,         // add securityDefinitions for the JWT header
  rootSpec: 'my_root_spec',            // routine whose row replaces `GET /` (db-root-spec)
  serverTiming: true,                  // send Server-Timing (default: on)
  clientErrorVerbosity: 'verbose',     // minimal | normal | verbose
  txRollbackAll: false,                // roll every transaction back unless tx=commit
  txAllowOverride: true,               // honour `Prefer: tx=commit|rollback`
  logLevel: 'error',                   // crit | error | warn | info | debug
  logger: process.stderr.write,        // where access lines go (default: stderr)
  traceHeader: 'x-request-id',         // echo this header back as X-Request-Id
  pathPrefix: ['rest', 'v1'],          // serve under `/rest/v1/...` (for supabase-js's own prefix)
  debug: true,                         // log unexpected errors
  preRequest: 'auth.check',            // SQL function run before each request (db-pre-request)
  urlUseLegacyTargetNames: true,       // allow `tasks.order` on `the_tasks:tasks` (Warning: 299)
  cors: { allowedOrigins: ['https://app.example.com'] }, // default: any origin (`*`)
  jwt: { secret: process.env.JWT_SECRET, anonymousRole: 'anon' }, // see below
  context: { /* per-engine names for the request context */ },
  schemaCache: { path: 'schema-cache.json', load: true, save: false, bundled: false }, // anygrest extension: snapshot of the introspection result
});

anygrest.schema;     // introspected tables, columns, keys, relations
anygrest.schemaName; // the schema this instance serves
anygrest.openapi;    // the OpenAPI document, or null when `openapi: false`
await anygrest.reload(); // re-introspect after DDL changes
await anygrest.close();  // destroy the pool
```

### Saving and loading the introspection result

This is an anygrest extension: PostgREST has no on-disk schema cache. At build
time, introspect once and write the result to a JSON file; at runtime, serve
requests from the file without introspecting the database again.

```ts
// build step (needs a reachable database)
await createAnygrest(database, { schemaCache: { path: 'schema-cache.json', save: true } });

// runtime (no schema queries at startup)
const anygrest = await createAnygrest(database, { schemaCache: { path: 'schema-cache.json', load: true } });
```

The file is JSON (`format: "anygrest.schema-cache"`, `formatVersion`,
`version`, `dialect`, and a `schemas` list with one snapshot — `schema`,
tables, functions, relations — per served schema). A single-schema snapshot
whose tables sit at the top level (the first format) is still accepted.
When a snapshot cannot be used — the file is missing or unparsable, it was
written for another dialect, another `formatVersion`, another anygrest
`version`, or a schema that is not one of the served schemas — anygrest logs
the reason to stderr and falls back to introspecting that schema (the other
schemas still come from the snapshot). `reload()` always introspects and does
not rewrite the file. `schemas: ['a', 'b']` is served from one document that
holds both.

`path` is a file path or a `URL`; `bundled: true` looks for
`schemaCache.json` (then `schema-cache.json`) beside the module that called
`createAnygrest`, which is where a build puts its output, so a package can
ship the snapshot without the host naming it:

```ts
const anygrest = await createAnygrest(database, { schemaCache: { bundled: true } });
```

When `path` is unset and `load` or `save` is set, the file is
`schema-cache.json` in the working directory. `serializeSchemaCache`,
`deserializeSchemaCache`, `serializeSchemaCaches`, `deserializeSchemaCaches`
and `snapshotEntries` are exported for hosts that manage the file themselves.

### Hooks and custom routes

This is an anygrest extension: PostgREST only has the database-side
`db-pre-request` and `db-post-request` (SQL). anygrest also runs your
TypeScript at fixed points of a request, and serves your own endpoints beside
the generated API.

```ts
import { createAnygrest, hookError } from 'anygrest';

const anygrest = await createAnygrest(database, {
  hooks: {
    // Before auth, profile and routing: answer (return a Response) or refuse (throw).
    beforeRequest: async (ctx) => {
      if (ctx.path === '/posts' && ctx.method === 'POST') throw hookError(429, 'RATE1', 'slow down');
    },
    // On a table read, inside the request's transaction, after the rows were fetched.
    afterRead: async (ctx, rows) => rows.map((row) => ({ ...row, email: '***' })),
    // On a table write, before the statement runs: validate or rewrite the payload.
    beforeWrite: async (ctx, payload) => {
      if (payload.op === 'insert') {
        for (const row of payload.rows ?? []) {
          if (typeof row.title === 'string' && row.title.length > 200) {
            throw hookError(422, 'TITLE1', 'title is too long');
          }
        }
      }
      return payload;
    },
    // On a table write, after it ran, with the rows it returns.
    afterWrite: async (ctx, rows) => rows,
    // On every finished response (errors included); a throwing hook is ignored.
    afterResponse: async (ctx, response) => response,
  },
  // Custom endpoints under the same pathPrefix, CORS, profiles, JWT and errors.
  routes: {
    'GET /custom/search/:term': async (ctx) => Response.json({ term: ctx.params.term }),
  },
});
```

Every hook receives a `HookContext`: `request`, `method`, `path`, `resource`,
`kind` (`table` | `rpc` | `root` | `route`), `schema`, `claims`, `role`,
`database` (the request's `DbHandle`, i.e. its transaction when the engine
has one), `schemaCache`, and for reads/writes `query` and `body`. Hooks run in
this order: `beforeRequest` → JWT / profile / route → `afterRead` (reads) or
`beforeWrite` → statement → `afterWrite` → response → `afterResponse`.

- A `beforeRequest` returning a `Response` short-circuits (e.g. 429). Any hook
  throwing turns into a PostgREST-shaped error response; `hookError(status,
  code, message, details?, hint?)` builds one with any `code` you like.
- The write hooks see `WritePayload`: `{ op: 'insert' | 'upsert' | 'update' |
  'replace' | 'delete', rows?, patch? }` and return the payload to use.
- `routes` keys are `'<METHOD> <path>'` (`*` matches any method; `:name`
  segments capture into `ctx.params`). Handlers run inside the request's
  transaction and return a `Response`. `HEAD` matches a `GET` route.
- Transaction caveat: SQLite has no request transaction; on PostgreSQL, MySQL,
  MSSQL and Oracle the hooks' `database` writes commit or roll back with the
  request.

## Databases

Every engine is driven through Knex; pass the driver name from `connectDatabase()` or an existing Knex instance.

| Engine | `client` | Driver | Role switch | Claims storage | Notes |
| --- | --- | --- | --- | --- | --- |
| PostgreSQL | `postgres` / `postgresql` | `pg` | `SET LOCAL ROLE` | `set_config('request.jwt.claims', …, true)` | full PostgREST behaviour |
| CockroachDB | `cockroachdb` | `pg` | `SET LOCAL ROLE` | `set_config(…, true)`, `anygrest.*` fallback | [sql/cockroachdb.sql](sql/cockroachdb.sql) |
| MySQL / MariaDB | `mysql` / `mariadb` | `mysql2` | `SET ROLE` (8.0 / 10.0.5+) | `SET @jwt_claims = ?` | [sql/mysql.sql](sql/mysql.sql) |
| MSSQL | `mssql` | `tedious` | `EXECUTE AS USER` / `REVERT` | `sp_set_session_context @read_only = 1` | [sql/mssql.sql](sql/mssql.sql) |
| Oracle | `oracle` | `oracledb` | `SET ROLE` | `DBMS_SESSION.SET_CONTEXT` | [sql/oracle.sql](sql/oracle.sql) (context must be created by a DBA) |
| Amazon Redshift | `redshift` | `pg` | `SET SESSION AUTHORIZATION` (superuser) | temp table `anygrest_ctx` | [sql/redshift.sql](sql/redshift.sql) |
| SQLite | `sqlite` | `sqlite3` | — | — | no variables: JWT context is not stored |

### What works on each engine

<!-- compat-matrix:start -->

Measured on 2026-12-13; `yes` means a real request returned a successful response.
The reasons behind every `no`, and how to regenerate this table, are in
[docs/compatibility.md](docs/compatibility.md).

| | PostgreSQL | CockroachDB | MySQL | MariaDB | MSSQL | Oracle |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Reads** |  |  |  |  |  |  |
| select columns and aliases | yes | yes | yes | yes | yes | yes |
| filter, order, limit | yes | yes | yes | yes | yes | yes |
| embed a related table | yes | yes | yes | yes | yes | yes |
| reverse embed (parent -> children) | yes | yes | yes | yes | yes | yes |
| ilike (case-insensitive LIKE) | yes | yes | yes | yes | yes | yes |
| is null | yes | yes | yes | yes | yes | yes |
| in list | yes | yes | yes | yes | yes | yes |
| is.true / is.false (boolean literal) | yes | yes | yes | yes | yes | yes |
| count=exact | yes | yes | yes | yes | yes | yes |
| count=planned / estimated | yes | yes | yes | yes | yes | yes |
| order by a nested embed | yes | yes | yes | yes | yes | yes |
| inner join embed | yes | yes | yes | yes | yes | yes |
| spread embed (...) | yes | yes | yes | yes | yes | yes |
| Range header (partial content) | yes | yes | yes | yes | yes | yes |
| (any) / (all) quantifier | yes | yes | no | no | no | no |
| JSON path filter | yes | yes | yes | yes | yes | yes |
| type cast (::text) | yes | yes | yes | yes | yes | yes |
| **Operators** |  |  |  |  |  |  |
| match / imatch (regex) | yes | yes | yes | yes | yes | yes |
| fts / plfts (full-text search) | yes | yes | no | no | no | no |
| cs (array contains) | yes | yes | no | no | no | no |
| adj (range adjacent) | yes | no | no | no | no | no |
| **Writes** |  |  |  |  |  |  |
| insert with representation | yes | yes | yes | yes | yes | yes |
| insert with return=minimal | yes | yes | yes | yes | yes | yes |
| insert a row id is generated for | yes | yes | yes | yes | yes | yes |
| patch with filters | yes | yes | yes | yes | yes | yes |
| upsert (merge-duplicates) | yes | yes | yes | yes | yes | yes |
| delete with filters | yes | yes | yes | yes | yes | yes |
| **Metadata** |  |  |  |  |  |  |
| OpenAPI document at / | yes | yes | yes | yes | yes | yes |
| routines (RPC) | yes | yes | yes | yes | yes | yes |
| set-returning routine | yes | no | no | no | yes | yes |
| **Explain** |  |  |  |  |  |  |
| explain (Accept: application/vnd.pgrst.plan) | no | no | no | no | no | no |
| explain analyze (options=analyze) | no | no | no | no | no | no |

<!-- compat-matrix:end -->

`no` on every engine (the **Explain** rows) means anygrest does not implement the
feature at all: PostgREST's query-plan media type `application/vnd.pgrst.plan`
(postgrest-js `explain()`, with or without `analyze`) is answered `406 PGRST107`
before any SQL runs.

```ts
import { connectDatabase } from 'anygrest';

const { knex, dialect } = connectDatabase({
  client: 'mssql',
  connection: { server: 'localhost', database: 'app', user: 'sa', password: '…', options: { trustServerCertificate: true } },
});
```

## JWT claims and request context

With `jwt`, anygrest authenticates exactly like PostgREST v14:

- **Token verification.** The `Authorization: Bearer` token must be a JWS whose `alg` is in the configured allow-list (`HS256/384/512` with `secret`, `RS*`/`ES*` with `publicKey`; override with `algorithms`). `alg: none` and unsigned tokens are always rejected — the algorithm is never taken from the token header alone. A `jwt` without `secret`, `publicKey` or `verifier` verifies nothing: a request that *sends* a token gets `500 PGRST300 "Server lacks JWT secret"`.
- **Anonymous access.** A request **without** a token, or with a token that has no `role` claim (`jwt-role-claim-key`, default `$.role`), runs as `anonymousRole` (`db-anon-role`). Without an `anonymousRole` it gets `401 PGRST302 "Anonymous access is disabled"` (`WWW-Authenticate: Bearer`) — it never falls back to the connecting role. `jwt.required: false` is the legacy switch that keeps the connecting role instead.
- **Claims.** `exp`/`nbf`/`iat` are numbers with PostgREST's 30 s clock skew; `aud` is only enforced when `audience` (`jwt-aud`) is set and accepts a string or an array. Failures are `PGRST303` with PostgREST's messages ("JWT expired", "JWT not yet valid", "JWT issued at future", "JWT not in audience", "The JWT 'exp' claim must be a number", …); token decoding failures (`Empty JWT is sent in Authorization header`, `Expected 3 parts in JWT; got N`, `No suitable key or wrong key type`, `Wrong or unsupported encoding algorithm`) are `PGRST301`. Both carry `WWW-Authenticate: Bearer error="invalid_token", error_description="…"`.

The role then becomes the `role` the request runs as, and the PostgREST variables are exposed to the database **inside a transaction**:

```ts
const anygrest = await createAnygrest(database, {
  jwt: {
    secret: process.env.JWT_SECRET,   // or publicKey: '-----BEGIN PUBLIC KEY-----…'
    audience: 'my-api',               // optional jwt-aud
    anonymousRole: 'anon',            // db-anon-role
    roleClaimKey: '$.role',           // jwt-role-claim-key (JSON path: $.a.b, $['x'], $.r[0])
  },
});
```

On PostgreSQL this is exactly what PostgREST does, so existing policies work unchanged:

```sql
-- available for every request, request-local (becomes '' after commit):
select current_setting('request.jwt.claims', true)::json -> 'email';
select current_setting('request.method', true);
select current_setting('request.path', true);
select current_setting('request.headers', true)::json -> 'user-agent';
select current_setting('request.cookies', true)::json -> 'sessionId';
```

Other engines cannot store arbitrary JSON in session variables, so each gets the closest equivalent — same values, same request-transaction, read with the matching helpers (`sql/*.sql`):

| Engine | Read the claims |
| --- | --- |
| MySQL / MariaDB | `select json_extract(@jwt_claims, '$.sub')` or `anygrest_claim('sub')` |
| MSSQL | `select json_value(session_context(N'jwt_claims'), '$.sub')` or `dbo.anygrest_claim('sub')` |
| Oracle | `select json_value(sys_context('anygrest', 'jwt_claims'), '$.sub')` |
| Redshift | `select anygrest_claim('sub')` (temp table `anygrest_ctx`) |
| CockroachDB | `select extensions.anygrest_claim('sub')` |

Operational notes:

- Only PostgreSQL holds the claims transaction-locally (`set_config(…, true)`). MySQL, MSSQL and Oracle keep them on the connection/session, so anygrest clears them before the transaction commits and the connection returns to the pool. Enable roles per connection (`SET ROLE`) rather than per user where possible.
- Oracle sets the client identifier through `DBMS_SESSION.SET_IDENTIFIER`, whose value is capped at 64 bytes. When the trusted package (`context.package`) cannot be resolved and the claims exceed that limit, the identifier is skipped rather than failing the request — the request still runs, but `sys_context('userenv', 'client_identifier')` holds nothing.
- MSSQL impersonates with `EXECUTE AS USER`, which requires `IMPERSONATE` on the target user; Oracle `SET ROLE` needs the role granted to the pool user.
- Redshift `SET SESSION AUTHORIZATION` requires a superuser; for least privilege, grant roles instead.
- SQLite has no variables, so `jwt` only performs authentication there — nothing is exposed to SQL.
- Without `jwt` (or with `jwt.required: false` and no token) the requests still run in the context transaction with empty claims, and the `request.method` / `request.path` / headers / cookies variables are always set.

## Using it from any framework

`createAnygrest()` returns `{ app, fetch, … }` where `app.fetch` (and the
identical `fetch`) is a plain **`(Request) => Response`** function — the app is
not tied to a router or web framework. Mount it anywhere a
`(Request) => Response` handler is accepted. Verified setups:

**Next.js (App Router, Node runtime)**

```ts
// app/api/anygrest/[[...path]]/route.ts
import { createAnygrest } from 'anygrest';
import { createSqliteKnex } from 'anygrest';

export const dynamic = 'force-dynamic';

let appPromise: ReturnType<typeof createAnygrest> | undefined;
const getApp = () => (appPromise ??= createAnygrest({ knex: createSqliteKnex('./app.db'), dialect: 'sqlite' }));

const MOUNT = '/api/anygrest';

async function handler(request: Request) {
  const { fetch } = await getApp();
  const url = new URL(request.url);
  const inner = new URL(url.pathname.slice(MOUNT.length) || '/', url.origin);
  inner.search = url.search;
  return fetch(new Request(inner, request));
}

export { handler as GET, handler as POST, handler as PATCH, handler as DELETE, handler as HEAD, handler as OPTIONS };
```

```ts
// next.config.ts — keep the DB drivers out of the bundle
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: ['knex', 'sqlite3', 'pg', 'mysql2'],
};
export default nextConfig;
```

**Express (or Fastify, or a bare `node:http` server)**

```ts
import express from 'express';
import { getRequestListener } from '@hono/node-server'; // `npm i @hono/node-server`
import { createAnygrest, createSqliteKnex } from 'anygrest';

const anygrest = await createAnygrest({ knex: createSqliteKnex('./app.db'), dialect: 'sqlite' });

const server = express();
server.use('/api', getRequestListener(anygrest.fetch)); // mount under a prefix
server.listen(3000);
```

### Ready-made examples

Every folder under [`examples/`](examples) is a runnable setup (dev script, config and all wiring):

| Target | Folder | Mount |
| --- | --- | --- |
| Hono (Node) | [`examples/hono`](examples/hono) | `app.all('/api/*', …)` + prefix strip |
| Plain `node:http` | [`examples/node-http`](examples/node-http) | `createServer(getRequestListener(...))` |
| Express 5 | [`examples/express`](examples/express) | `server.use('/api', getRequestListener(fetch))` |
| Fastify 5 | [`examples/fastify`](examples/fastify) | catch-all `'/api/*'` route |
| Next.js (App Router) | [`examples/nextjs`](examples/nextjs) | `app/api/anygrest/[[...path]]/route.ts` |
| AWS Lambda (API Gateway) | [`examples/aws-lambda`](examples/aws-lambda) | `handle()` from `hono/aws-lambda` + SAM template |
| Bun | [`examples/bun`](examples/bun) | `Bun.serve({ fetch: app.fetch })` |
| Deno | [`examples/deno`](examples/deno) | `Deno.serve({ fetch: app.fetch })` |
| Cloudflare Workers | [`examples/platforms/cloudflare-worker`](examples/platforms/cloudflare-worker) | `export default { fetch }` + `wrangler.toml` |
| Vercel (Function / Edge) | [`examples/platforms/vercel`](examples/platforms/vercel) | export `app.fetch` as the route handler |
| PostgreSQL + RLS + JWT | [`examples/postgres`](examples/postgres) | `DATABASE_URL=… JWT_SECRET=… npm run dev:postgres` (roles, policies and `request.jwt.claims`) |
| MySQL / MariaDB + JWT | [`examples/mysql`](examples/mysql) | `DATABASE_URL=… JWT_SECRET=… npm run dev:mysql` (roles, `@jwt_claims` and an ownership view) |

Run the end-to-end checks against the HTTP servers:

```bash
npm run test:examples   # starts hono, node-http, express, fastify and next build, then curls each
```

**Mounting semantics** — the handler always expects the path to start at the API root:

```
/api/posts?select=id,title   →  /posts?select=id,title     (strip the prefix)
```

Every framework strips the mount prefix itself (see `examples/*/server.ts`, and
`examples/_shared/mount.ts` for a reusable `mountAt`). In Hono there is no
`app.route()` shortcut anymore — `anygrest.app` is not a Hono instance — so a
catch-all route does it, and `/api` itself has to serve the OpenAPI document:

```ts
app.all('/api/*', (c) => {
  const url = new URL(c.req.url);
  url.pathname = url.pathname.slice('/api'.length) || '/';
  return anygrest.app.fetch(new Request(url, c.req.raw));
});
app.get('/api', (c) => c.json(anygrest.openapi));
```

### Caveats

- The app holds an open DB connection **and** the schema cache in memory, so create it once per process (module-level singleton) — not per request. On serverless, cache it across warm invocations.
- **Node runtime only** for databases that need sockets or native bindings (`sqlite3`, `pg`, `mysql2`). Edge runtimes only work with a HTTP-based driver (e.g. Neon, PlanetScale, Turso).
- The example folders resolve the library through `node_modules/anygrest`, which is a junction/symlink to the repository root. Recreate it after cloning if you run the examples or `test/frameworks.test.ts` from source:
  ```powershell
  New-Item -ItemType Junction -Path examples\nextjs\node_modules\anygrest  -Target <repo>
  New-Item -ItemType Junction -Path examples\express\node_modules\anygrest -Target <repo>
  ```
- Bundlers must not try to inline Knex's optional drivers → mark `knex` (+ your driver) as an external/server-external package.
- The handler expects a `Request` whose URL starts at the root path (`/posts?...`); strip your mount prefix as shown above.
- **Next.js 16** cannot resolve a symlinked `file:` package under Turbopack. The example therefore builds with webpack (`next build --webpack`) and marks `knex`/drivers as `serverExternalPackages`. Published installs from npm work with either bundler.
- **Cloudflare Workers** have no TCP/native SQLite — you need an HTTP driver (PlanetScale Serverless, Neon HTTP, Turso) and a Knex-compatible wrapper. The Worker example runs the routing layer with a stub to show the wiring.

### Process lifetime

An idle Knex pool would otherwise keep the process alive: tarn starts a reaping `setInterval` that is never unref'd. anygrest unrefs it automatically, so one-off scripts and test suites exit on their own; `await anygrest.close()` still destroys the pool for graceful shutdown.

## How it works

- **Schema cache** — tables, columns, primary keys and foreign keys are read once via `PRAGMA`, `information_schema`, `sys.columns` / `all_tab_columns` (MSSQL / Oracle) and cached. Each foreign key produces a forward (many-to-one) and a reverse (one-to-many) relation, so `select=posts(title)` vs `select=users(name)` resolve automatically.
- **No N+1** — embeds are resolved DataLoader-style: one `WHERE fk IN (…)` query per relation edge per level, then rows are grouped and stitched in memory.
- **Dialect handling** — `ilike` becomes `ILIKE` on the PostgreSQL family and `LOWER(x) LIKE LOWER(?)` elsewhere; `is.true` becomes `IS TRUE` on PostgreSQL and `= 1` on the other engines; engines without `RETURNING` (MySQL, MSSQL, Oracle) re-select the affected rows by primary key.
- **Request context** — each request runs in a transaction; the PostgREST variables and the role switch are applied before the handler (see [JWT claims and request context](#jwt-claims-and-request-context)).

## Project layout

```
examples/               one runnable setup per runtime/framework (see table above)
sql/                    database-side helpers per engine (claims functions, RLS examples)
├── postgres.sql        extensions.anygrest_claims() / anygrest_claim() / anygrest_role()
├── cockroachdb.sql     helpers that work with request.* and anygrest.* GUCs
├── mysql.sql           anygrest_claim() over @jwt_claims (JSON_EXTRACT)
sql/mssql.sql, sql/oracle.sql, sql/redshift.sql
src/
├── index.ts            public exports
├── app.ts              createAnygrest(): routes, JWT, request context, Prefer handling, OpenAPI
├── router.ts           the dependency-free router: 3 routes + 2 middleware (`app.fetch`)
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
│   │   └── views.ts    per-engine view/foreign-table discovery and DML capability
│   ├── session.ts      per-engine request context (claims, method, path, role switch)
│   ├── pool-timers.ts  unrefs tarn's reaping interval so idle pools don't pin the process
│   └── sqlite.ts       createSqliteKnex()
├── errors/
│   ├── mssql.ts        MSSQL error number → SQLSTATE
│   └── oracle.ts       ORA- code → SQLSTATE
├── http/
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
```

```bash
npm run dev            # demo server on :3000 with an in-memory SQLite seed
npm test               # parser, dialect, JWT, session-context and API integration tests
npm run typecheck      # tsc (strict, unused checks)
npm run build          # emit dist/
npm run test:examples  # end-to-end checks against the example servers
npm run test:all       # npm test + npm run test:examples
npm run test:integration # live databases from test/integration/docker-compose.yml
npm run dev:postgrest-spec # the server the upstream PostgREST spec suite runs against
npm run spec:cross     # replay the engine-independent upstream spec subset on all six engines
npm run compat:probe   # measure the per-engine feature matrix
npm run compat:doc     # regenerate docs/compatibility.md from that measurement
```

`npm run dev` also honours `DATABASE_URL` with `sqlite:./file.db`, `postgres://…`, `cockroachdb://…`, `mysql://…` or `mariadb://…`. For MSSQL and Oracle, call `connectDatabase({ client: 'mssql' | 'oracle', connection: {…} })` from your own entry point — their connection objects are richer than a URL.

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
serve (PostgreSQL-only operators such as full-text search, `explain()`, …)
are allowed to fail with a PostgREST error rather than fail the run; a 5xx
still fails.

### Continuous integration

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

`.github/workflows/release.yml` publishes to npm when a `v*` tag is pushed. It
checks that the tag matches `package.json`, re-runs build, typecheck and the
unit tests, then `npm publish --provenance`. Publishing needs an `NPM_TOKEN`
repository secret.

`package.json` and every `examples/*/package.json` pin `tar` to `^8.0.0` under
`overrides.sqlite3`. `tar` reaches the tree only through `sqlite3`, whose 7.x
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

The upstream PostgREST spec suite is deliberately not part of CI: the ported
Haskell specs need a built PostgREST checkout, a PostgreSQL with PostGIS and
pg-safeupdate, and the fixtures loaded into a `C`-collation database. The
whole recipe is in [test/postgrest-spec/README.md](test/postgrest-spec/README.md);
`examples/postgrest-spec/server.ts` configures anygrest the way
`nix/tools/withTools.nix` configures PostgREST (`npm run dev:postgrest-spec`).

## Limits and PostgREST differences

anygrest targets PostgREST v17's behaviour and is checked against upstream's own
Haskell suite, not just `QuerySpec`: `RpcSpec`, `InsertSpec`, `UpdateSpec`,
`UpsertSpec`, `DeleteSpec`, `SpreadQueriesSpec`, `RangeSpec`,
`AggregateFunctionsSpec`, `OpenApiSpec`, `AuthSpec`, `CorsSpec`,
`CustomMediaSpec`, `PlanSpec`, `MultipleSchemaSpec` and the embedding suites
all pass to zero failures on a correctly configured database. See
[test/postgrest-spec/README.md](test/postgrest-spec/README.md) for the database
the fixtures need.

That suite is PostgreSQL-only by construction, so conformance on the other
engines is measured separately: `npm run spec:cross` replays the 46 upstream
cases whose expected answer does not depend on PostgreSQL's type system or
catalog -- reads, aggregates, RPC and the write verbs -- and all six engines
match. See
[docs/compatibility.md](docs/compatibility.md) for both measurements per engine.

Everything below is a known difference, not an intended feature. Engine-specific
gaps are marked **ENGINE**: PostgREST itself would work there because it only
runs on PostgreSQL.

### API surface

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

### Query language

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

### Schema and metadata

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
  can replace the generated document.
- **RPC is served and documented**: `PGRST202` / `PGRST203` (overload
  resolution by parameter name) work, and each routine appears as a
  `POST /rpc/<name>` path with its arguments.

### Authentication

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

## License

MIT
