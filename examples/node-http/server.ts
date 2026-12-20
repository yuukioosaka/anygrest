// Plain Node.js HTTP server — no framework at all.
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createAnygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

export const MOUNT = '';

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
const anygrest = await createAnygrest(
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
