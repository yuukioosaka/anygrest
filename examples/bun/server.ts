// Bun: Bun.serve accepts a fetch function directly, so anygrest needs no adapter.
import { createAnygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

export const MOUNT = '/api';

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

const fetch = (request: Request): Response | Promise<Response> => {
  const reqUrl = new URL(request.url);
  if (reqUrl.pathname === MOUNT || reqUrl.pathname.startsWith(`${MOUNT}/`)) {
    reqUrl.pathname = reqUrl.pathname.slice(MOUNT.length) || '/';
    return anygrest.fetch(new Request(reqUrl, request));
  }
  return new Response('not found', { status: 404 });
};

export const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  hostname: process.env.HOST ?? '127.0.0.1',
  fetch,
});

console.log(`bun + anygrest on http://localhost:${server.port}${MOUNT}/posts`);
