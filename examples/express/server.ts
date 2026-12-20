// Express 5: anygrest mounted as middleware under /rest/v1.
// `anygrest` comes from the npm package (`npm install anygrest knex pg`).
import express from 'express';
import { getRequestListener } from '@hono/node-server';
import { connectDatabase, createAnygrest, type Anygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for).
export const PREFIX = ['rest', 'v1'];
export const MOUNT = `/${PREFIX.join('/')}`;

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

let instance: Promise<Anygrest> | undefined;
function getInstance(): Promise<Anygrest> {
  instance ??= (async () => {
    const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
    return createAnygrest(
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
  })();
  return instance;
}

/** Closes the underlying database pool (tests / graceful shutdown). */
export async function dispose(): Promise<void> {
  if (!instance) return;
  const anygrest = await instance;
  instance = undefined;
  await anygrest.close();
}

const app = express();

// `getRequestListener` converts Node's IncomingMessage/ServerResponse into the
// standard Request/Response pair `app.fetch` takes. Everything below
// the mount point is handed over untouched (no express.json(), no routing).
app.use(
  MOUNT,
  getRequestListener(async (request) => {
    // `app.use(MOUNT, ...)` strips the mount prefix from `request.url`; put
    // it back, as raw text, so the app sees the `/rest/v1` its routes are
    // defined under (the app matches on the raw path, not the parsed URL).
    const url = request.url;
    const pathStart = url.indexOf('/', url.indexOf('://') + 3);
    const restored = `${url.slice(0, pathStart)}${MOUNT}${url.slice(pathStart)}`;
    return (await getInstance()).app.fetch(new Request(restored, request));
  }),
);

export const server = app;

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  // Local-only by default (Node's `listen(port)` binds every interface).
  app.listen(port, process.env.HOST ?? '127.0.0.1', () => {
    console.log(`express + anygrest on http://localhost:${port}${MOUNT}/posts`);
  });
}
