// Hono itself: compose anygrest with your own routes.
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { createAnygrest, type Anygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

export const MOUNT = '/api';

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

const app = new Hono();
app.use('*', logger());

// Your own routes can live next to the generated API.
app.get('/health', (c) => c.json({ ok: true }));

const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
const anygrest: Anygrest = await createAnygrest(
  { knex, dialect },
  {
    jwt: { secret, roleClaimKey: '$.role' },
    cors: {
      allowedOrigins: [
        'http://localhost:3000',
      ],
    },
  },
);

// `anygrest.app` is a plain `(Request) => Response` handler, not a Hono
// instance, so it is mounted the way any other fetch handler is: strip the
// prefix from the URL, then dispatch.
app.all(`${MOUNT}/*`, (c) => {
  const reqUrl = new URL(c.req.url);
  reqUrl.pathname = reqUrl.pathname.slice(MOUNT.length) || '/';
  return anygrest.app.fetch(new Request(reqUrl, c.req.raw));
});

/** Closes the database pool (tests / graceful shutdown). */
export const dispose = (): Promise<void> => anygrest.close();

export { app };

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  const { serve } = await import('@hono/node-server');
  serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' });
  console.log(`hono + anygrest on http://localhost:${port}${MOUNT}/posts`);
}

export type { Anygrest };
