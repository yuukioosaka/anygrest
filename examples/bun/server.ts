// Bun: Bun.serve accepts a fetch function directly, so anygrest needs no adapter.
// `anygrest` comes from the npm package (`npm install anygrest knex pg`).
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

export const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  hostname: process.env.HOST ?? '127.0.0.1',
  fetch: anygrest.fetch,
});

console.log(`bun + anygrest on http://localhost:${server.port}${MOUNT}/posts`);
