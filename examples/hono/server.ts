// Hono itself: compose anygrest with your own routes.
// `anygrest` comes from the npm package (`npm install anygrest knex pg`); the
// example's `package.json` points it at this repository (`file:../..`).
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { connectDatabase, createAnygrest, type Anygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for).
export const PREFIX = ['rest', 'v1'];
export const MOUNT = `/${PREFIX.join('/')}`;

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
    pathPrefix: PREFIX,
    jwt: { secret, roleClaimKey: '$.role' },
    cors: {
      allowedOrigins: [
        'http://localhost:3000',
      ],
    },
  },
);

// `anygrest.app` is a plain `(Request) => Response` handler, not a Hono
// instance. The prefix is part of the routes (`pathPrefix`), so the request
// is handed over as it is, with no rewriting.
app.all(`${MOUNT}/*`, (c) => anygrest.app.fetch(c.req.raw));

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
