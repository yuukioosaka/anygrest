// Plain Node.js HTTP server — no framework at all.
// `anygrest` comes from the npm package (`npm install anygrest knex pg`);
// `getRequestListener` from `@hono/node-server` adapts the fetch handler.
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { connectDatabase, createAnygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for).
export const PREFIX = ['rest', 'v1'];
export const MOUNT = `/${PREFIX.join('/')}`;

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
const anygrest = await createAnygrest(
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

// `getRequestListener` adapts `app.fetch` to `(IncomingMessage, ServerResponse)`.
export const server = createServer(getRequestListener(anygrest.app.fetch));

/** Closes the database pool (tests / graceful shutdown). */
export const dispose = (): Promise<void> => anygrest.close();

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  // Local-only by default (Node's `listen(port)` binds every interface).
  server.listen(port, process.env.HOST ?? '127.0.0.1', () => {
    console.log(`node:http + anygrest on http://localhost:${port}${MOUNT}/posts`);
  });
}
