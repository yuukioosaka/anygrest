// Deno: `Deno.serve` takes a fetch function, and Deno 2 installs npm packages
// through its built-in npm compatibility layer.
import { createAnygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const MOUNT = '/api';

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

Deno.serve({ port: Number(Deno.env.get('PORT') ?? 3000) }, (request) => {
  const reqUrl = new URL(request.url);
  if (reqUrl.pathname === MOUNT || reqUrl.pathname.startsWith(`${MOUNT}/`)) {
    reqUrl.pathname = reqUrl.pathname.slice(MOUNT.length) || '/';
    return anygrest.fetch(new Request(reqUrl, request));
  }
  return new Response('not found', { status: 404 });
});
