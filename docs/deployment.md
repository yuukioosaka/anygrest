# Deployment

`createAnygrest()` returns `{ app, fetch, … }` where `app.fetch` (and the
identical `fetch`) is a plain **`(Request) => Response`** function — the app is
not tied to a router or web framework. Mount it anywhere a
`(Request) => Response` handler is accepted.

## Mounting semantics

The handler expects the path to start at the API root, unless `pathPrefix`
moves it:

```
/rest/v1/posts?select=id,title   →  /posts?select=id,title     (pathPrefix: ['rest', 'v1'])
/posts?select=id,title           →  /posts?select=id,title     (no prefix)
```

`pathPrefix: ['rest', 'v1']` is what the examples use: the routes themselves sit
under `/rest/v1`, so `/rest/v1/posts`, `/rest/v1/rpc/<name>` and the OpenAPI
document at `/rest/v1/` are served as they are, and the framework just hands
the request over. `supabase-js` builds its REST URL as `<url>/rest/v1`, so it
works against the same origin with no proxy in front.

```ts
const anygrest = await createAnygrest(database, { pathPrefix: ['rest', 'v1'] });
app.all('/rest/v1/*', (c) => anygrest.app.fetch(c.req.raw));
```

When a framework already routed the request under a prefix the app does not
know about (a catch-all mounted at `/api`, a proxy that adds a base path), strip
that prefix before dispatching — `examples/_shared/mount.ts` has a reusable
`mountAt`:

```ts
app.all('/api/*', (c) => {
  const url = new URL(c.req.url);
  url.pathname = url.pathname.slice('/api'.length) || '/';
  return anygrest.app.fetch(new Request(url, c.req.raw));
});
app.get('/api', async (c) => c.json(await anygrest.openapiAsync()));
```

Without either, a request outside the prefix is `404 PGRST125`.

## Ready-made examples

Every folder under [`examples/`](../examples) is a runnable setup (dev script,
config and all wiring):

| Target | Folder | Mount |
| --- | --- | --- |
| Hono (Node) | [`examples/hono`](../examples/hono) | `pathPrefix: ['rest', 'v1']`, `app.all('/rest/v1/*', …)` |
| Plain `node:http` | [`examples/node-http`](../examples/node-http) | `pathPrefix: ['rest', 'v1']`, `createServer(getRequestListener(...))` |
| Express 5 | [`examples/express`](../examples/express) | `pathPrefix: ['rest', 'v1']`, `server.use('/rest/v1', getRequestListener(fetch))` |
| Fastify 5 | [`examples/fastify`](../examples/fastify) | `pathPrefix: ['rest', 'v1']`, catch-all `'/rest/v1/*'` route |
| Next.js (App Router) | [`examples/nextjs`](../examples/nextjs) | `pathPrefix: ['rest', 'v1']`, `app/rest/v1/[[...path]]/route.ts` |
| AWS Lambda (API Gateway) | [`examples/aws-lambda`](../examples/aws-lambda) | `pathPrefix: ['rest', 'v1']`, `handle()` from `@hono/aws-lambda` + SAM template |
| Bun | [`examples/bun`](../examples/bun) | `pathPrefix: ['rest', 'v1']`, `Bun.serve({ fetch: app.fetch })` |
| Deno | [`examples/deno`](../examples/deno) | `pathPrefix: ['rest', 'v1']`, `Deno.serve({ fetch: app.fetch })` |
| Cloudflare Workers | [`examples/platforms/cloudflare-worker`](../examples/platforms/cloudflare-worker) | `pathPrefix: ['rest', 'v1']`, `export default { fetch }` + `wrangler.toml` |
| Vercel (Function / Edge) | [`examples/platforms/vercel`](../examples/platforms/vercel) | `pathPrefix: ['rest', 'v1']`, export `app.fetch` as the route handler |
| PostgreSQL + RLS + JWT | [`examples/postgres`](../examples/postgres) | `pathPrefix: ['rest', 'v1']`, `DATABASE_URL=… JWT_SECRET=… npm run dev:postgres` |
| MySQL / MariaDB + JWT | [`examples/mysql`](../examples/mysql) | `pathPrefix: ['rest', 'v1']`, `DATABASE_URL=… JWT_SECRET=… npm run dev:mysql` |
| PostgREST spec server | [`examples/postgrest-spec`](../examples/postgrest-spec) | root paths (no `pathPrefix`: the upstream suite expects PostgREST's own URLs) |

Run the end-to-end checks against the HTTP servers:

```bash
npm run test:examples   # starts hono, node-http, express, fastify and next build, then curls each
```

## Next.js (App Router, Node runtime)

```ts
// app/rest/v1/[[...path]]/route.ts
import { createAnygrest } from 'anygrest';
import { createSqliteKnex } from 'anygrest';

export const dynamic = 'force-dynamic';

let appPromise: ReturnType<typeof createAnygrest> | undefined;
const getApp = () =>
  (appPromise ??= createAnygrest(
    { knex: createSqliteKnex('./app.db'), dialect: 'sqlite' },
    { pathPrefix: ['rest', 'v1'] },
  ));

async function handler(request: Request) {
  const { fetch } = await getApp();
  return fetch(request);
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

## Express (or Fastify, or a bare `node:http` server)

```ts
import express from 'express';
import { getRequestListener } from '@hono/node-server'; // `npm i @hono/node-server`
import { createAnygrest, createSqliteKnex } from 'anygrest';

const anygrest = await createAnygrest(
  { knex: createSqliteKnex('./app.db'), dialect: 'sqlite' },
  { pathPrefix: ['rest', 'v1'] },
);

const server = express();
server.use('/rest/v1', getRequestListener(anygrest.fetch));
server.listen(3000);
```

With no framework at all, `anygrest/server` ships a small `node:http` server
that needs no extra dependency:

```ts
import { serve } from 'anygrest/server'; // `serve({ fetch, port, hostname, headersTimeout, requestTimeout })`
import { createAnygrest, createSqliteKnex } from 'anygrest';

const anygrest = await createAnygrest(
  { knex: createSqliteKnex('./app.db'), dialect: 'sqlite' },
  { pathPrefix: ['rest', 'v1'] },
);
serve({ fetch: anygrest.fetch, port: 3000 }); // binds 127.0.0.1; pass hostname: '0.0.0.0' to expose it
```

## Exposing the API to the internet

Mounting the handler is only half of a deployment: the app-level settings
(`jwt`, `readOnly`, `tables`, `cors`, limits, `openapi`) and the network
boundary (TLS at a proxy, private bind address, rate limiting) are covered in
[Hardening for internet exposure](hardening.md).

## Caveats

- The app holds an open DB connection **and** the schema cache in memory, so
  create it once per process (module-level singleton) — not per request. On
  serverless, cache it across warm invocations.
- **Node runtime only** for databases that need sockets or native bindings
  (`sqlite3`, `pg`, `mysql2`). Edge runtimes only work with a HTTP-based driver
  (e.g. Neon, PlanetScale, Turso).
- The examples import `anygrest` like an npm install
  (`import { createAnygrest } from 'anygrest'`); their `package.json` points
  the dependency at this repository (`"anygrest": "file:../.."`), so run
  `npm install` in the example folder and `npm run build` in the repository
  first. `test/frameworks.test.ts` and the examples resolve the package through
  `examples/*/node_modules/anygrest` (CI links it into every example folder that
  has a `package.json`).
  With a published install, `npm install anygrest knex pg` in your own project
  is all that is needed.
- Bundlers must not try to inline Knex's optional drivers → mark `knex`
  (+ your driver) as an external/server-external package.
- The handler expects a `Request` whose URL starts at the root path
  (`/posts?...`), or under `pathPrefix` when one is configured; a request
  outside it is `404 PGRST125`.
- **Next.js 16** cannot resolve a symlinked `file:` package under Turbopack.
  The example therefore builds with webpack (`next build --webpack`) and marks
  `knex`/drivers as `serverExternalPackages`. Published installs from npm work
  with either bundler.
- **Cloudflare Workers** have no TCP/native SQLite — you need an HTTP driver
  (PlanetScale Serverless, Neon HTTP, Turso) and a Knex-compatible wrapper.
  The Worker example runs the routing layer with a stub to show the wiring.

## Process lifetime

An idle Knex pool would otherwise keep the process alive: tarn starts a
reaping `setInterval` that is never unref'd. anygrest unrefs it automatically,
so one-off scripts and test suites exit on their own; `await anygrest.close()`
still destroys the pool for graceful shutdown.
