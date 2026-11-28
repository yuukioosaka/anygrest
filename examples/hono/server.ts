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
app.route(MOUNT, anygrest.app);

// Hono's `route()` does not map `/` onto the mount point, so serve the
// OpenAPI document at both `/api` and `/api/`.
app.get(MOUNT, (c) => c.json(anygrest.openapi!));

/** Closes the sqlite pool (tests / graceful shutdown). */
export const dispose = (): Promise<void> => anygrest.close();

export { app };

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  const { serve } = await import('@hono/node-server');
  serve({ fetch: app.fetch, port });
  console.log(`hono + anygrest on http://localhost:${port}${MOUNT}/posts`);
}

export type { Anygrest };
