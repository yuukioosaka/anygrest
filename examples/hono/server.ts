// Hono itself: compose anygrest with your own routes.
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { createDemoAnygrest, type Anygrest } from '../_shared/demo.ts';

export const MOUNT = '/api';

const app = new Hono();
app.use('*', logger());

// Your own routes can live next to the generated API.
app.get('/health', (c) => c.json({ ok: true }));

const anygrest = await createDemoAnygrest();

// `anygrest.app` is a plain `(Request) => Response` handler, not a Hono
// instance, so it is mounted the way any other fetch handler is: strip the
// prefix from the URL, then dispatch.
app.all(`${MOUNT}/*`, (c) => {
  const url = new URL(c.req.url);
  url.pathname = url.pathname.slice(MOUNT.length) || '/';
  return anygrest.app.fetch(new Request(url, c.req.raw));
});

// Hono's `/api/*` does not match `/api` itself, so serve the OpenAPI document
// at the mount point too. `openapiAsync()` applies the same privilege
// filtering as `GET /`; the synchronous `openapi` getter cannot.
app.get(MOUNT, async (c) => c.json(await anygrest.openapiAsync()));

/** Closes the sqlite pool (tests / graceful shutdown). */
export const dispose = (): Promise<void> => anygrest.close();

export { app };

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  const { serve } = await import('@hono/node-server');
  serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' });
  console.log(`hono + anygrest on http://localhost:${port}${MOUNT}/posts`);
}

export type { Anygrest };
