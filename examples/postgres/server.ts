/**
 * anygrest against PostgreSQL with the PostgREST role/RLS model.
 *
 *   createdb app && psql -d app -f examples/postgres/schema.sql
 *   DATABASE_URL=postgres://authenticator:authenticator@localhost/app \
 *   JWT_SECRET="$(openssl rand -hex 32)" npm run dev:postgres
 *
 * `JWT_SECRET` is required. There is deliberately no default: a well-known
 * fallback would let anyone mint tokens (e.g. `role: 'web_user'`). Generate a
 * random dev secret as shown above and never reuse it in production.
 *
 * Every request runs as the role from the JWT (`set local role`), with
 * `request.jwt.claims` available to policies, exactly like PostgREST.
 *
 * `anygrest` comes from the npm package (`npm install anygrest knex pg`).
 */
import { serve } from '@hono/node-server';
import { connectDatabase, createAnygrest, type Anygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for).
const PREFIX = ['rest', 'v1'];
const MOUNT = `/${PREFIX.join('/')}`;

const url =
  process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';

const secret = process.env.JWT_SECRET;
if (!secret) {
  throw new Error(
    'JWT_SECRET is required (e.g. JWT_SECRET="$(openssl rand -hex 32)" npm run dev:postgres). ' +
      'There is no default: a well-known secret lets anyone forge tokens.',
  );
}

const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });

const anygrest: Anygrest = await createAnygrest(
  { knex, dialect },
  {
    pathPrefix: PREFIX,
    jwt: {
      secret,
      roleClaimKey: '$.role',
      // No `anonymousRole`: like PostgREST, tokenless requests are rejected
      // (401 PGRST302). Add one (e.g. `'anon'`) to allow anonymous reads.
    },
    cors: {
      allowedOrigins: [
        'http://localhost:3000',
      ],
    },
  },
);

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: anygrest.fetch, port, hostname: '127.0.0.1' }, (info) => {
  console.log(`anygrest (${dialect}) on http://localhost:${info.port}`);
  console.log('  curl -H "Authorization: Bearer $TOKEN" "http://localhost:%d%s/posts?select=id,title"', info.port, MOUNT);
});

export { anygrest };
