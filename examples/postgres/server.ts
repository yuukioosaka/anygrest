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
 */
import { serve } from '@hono/node-server';
import { createAnygrest, type Anygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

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
    jwt: {
      secret,
      anonymousRole: 'anon',
      roleClaimKey: '$.role',
      // Like PostgREST, a token is optional: without one the request runs as
      // `anon`. Set `required: true` to reject anonymous calls.
      required: false,
    },
  },
);

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: anygrest.fetch, port }, (info) => {
  console.log(`anygrest (${dialect}) on http://localhost:${info.port}`);
  console.log('  anon:  curl "http://localhost:%d/posts?select=id,title"', info.port);
  console.log('  user:  curl -H "Authorization: Bearer $TOKEN" "http://localhost:%d/posts"', info.port);
});

export { anygrest };
