# Deployment

`createAnygrest()` returns `{ app, fetch, … }` where `app.fetch` (and the
identical `fetch`) is a plain **`(Request) => Response`** function — the app is
not tied to a router or web framework. Mount it anywhere a
`(Request) => Response` handler is accepted.

## Mounting semantics

The handler always expects the path to start at the API root:

```
/api/posts?select=id,title   →  /posts?select=id,title     (strip the prefix)
```

Every framework strips the mount prefix itself (see `examples/*/server.ts`, and
`examples/_shared/mount.ts` for a reusable `mountAt`). In Hono there is no
`app.route()` shortcut — `anygrest.app` is not a Hono instance — so a
catch-all route does it, and `/api` itself has to serve the OpenAPI document:

```ts
app.all('/api/*', (c) => {
  const url = new URL(c.req.url);
  url.pathname = url.pathname.slice('/api'.length) || '/';
  return anygrest.app.fetch(new Request(url, c.req.raw));
});
app.get('/api', async (c) => c.json(await anygrest.openapiAsync()));
```

Alternatively, `pathPrefix` serves the API under a prefix inside the handler:
`pathPrefix: ['rest', 'v1']` serves `/rest/v1/posts` and `/rest/v1/rpc/<name>`
(what `supabase-js` asks for).

## Ready-made examples

Every folder under [`examples/`](../examples) is a runnable setup (dev script,
config and all wiring):

| Target | Folder | Mount |
| --- | --- | --- |
| Hono (Node) | [`examples/hono`](../examples/hono) | `app.all('/api/*', …)` + prefix strip |
| Plain `node:http` | [`examples/node-http`](../examples/node-http) | `createServer(getRequestListener(...))` |
| Express 5 | [`examples/express`](../examples/express) | `server.use('/api', getRequestListener(fetch))` |
| Fastify 5 | [`examples/fastify`](../examples/fastify) | catch-all `'/api/*'` route |
| Next.js (App Router) | [`examples/nextjs`](../examples/nextjs) | `app/api/anygrest/[[...path]]/route.ts` |
| AWS Lambda (API Gateway) | [`examples/aws-lambda`](../examples/aws-lambda) | Plain `handler(event)` (no framework) + SAM template |
| Bun | [`examples/bun`](../examples/bun) | `Bun.serve({ fetch: app.fetch })` |
| Deno | [`examples/deno`](../examples/deno) | `Deno.serve({ fetch: app.fetch })` |
| Cloudflare Workers | [`examples/platforms/cloudflare-worker`](../examples/platforms/cloudflare-worker) | `export default { fetch }` + `wrangler.toml` |
| Vercel (Function / Edge) | [`examples/platforms/vercel`](../examples/platforms/vercel) | export `app.fetch` as the route handler |
| PostgreSQL + RLS + JWT | [`examples/postgres`](../examples/postgres) | `DATABASE_URL=… JWT_SECRET=… npm run dev:postgres` |
| MySQL / MariaDB + JWT | [`examples/mysql`](../examples/mysql) | `DATABASE_URL=… JWT_SECRET=… npm run dev:mysql` |

Run the end-to-end checks against the HTTP servers:

```bash
npm run test:examples   # starts hono, node-http, express, fastify and next build, then curls each
```

## Next.js (App Router, Node runtime)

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

## Express (or Fastify, or a bare `node:http` server)

```ts
import express from 'express';
import { getRequestListener } from '@hono/node-server'; // `npm i @hono/node-server`
import { createAnygrest, createSqliteKnex } from 'anygrest';

const anygrest = await createAnygrest({ knex: createSqliteKnex('./app.db'), dialect: 'sqlite' });

const server = express();
server.use('/api', getRequestListener(anygrest.fetch)); // mount under a prefix
server.listen(3000);
```

With no framework at all, `anygrest/server` ships a small `node:http` server
that needs no extra dependency:

```ts
import { serve } from 'anygrest/server'; // `serve({ fetch, port, hostname })`
import { createAnygrest, createSqliteKnex } from 'anygrest';

const anygrest = await createAnygrest({ knex: createSqliteKnex('./app.db'), dialect: 'sqlite' });
serve({ fetch: anygrest.fetch, port: 3000 });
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
- The example folders resolve the library through `node_modules/anygrest`,
  which is a junction/symlink to the repository root. Recreate it after cloning
  if you run the examples or `test/frameworks.test.ts` from source:
  ```powershell
  New-Item -ItemType Junction -Path examples\nextjs\node_modules\anygrest  -Target <repo>
  New-Item -ItemType Junction -Path examples\express\node_modules\anygrest -Target <repo>
  ```
- Bundlers must not try to inline Knex's optional drivers → mark `knex`
  (+ your driver) as an external/server-external package.
- The handler expects a `Request` whose URL starts at the root path
  (`/posts?...`); strip your mount prefix as shown above.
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
