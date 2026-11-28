/**
 * anygrest against PostgreSQL with the PostgREST role/RLS model.
 *
 *   createdb app && psql -d app -f examples/postgres/schema.sql
 *   DATABASE_URL=postgres://authenticator:authenticator@localhost/app \
 *   JWT_SECRET=potato npm run dev:postgres
 *
 * Every request runs as the role from the JWT (`set local role`), with
 * `request.jwt.claims` available to policies, exactly like PostgREST.
 */
import { serve } from '@hono/node-server';
import { createAnygrest, type Anygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const url =
  process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';

const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });

const anygrest: Anygrest = await createAnygrest(
  { knex, dialect },
  {
    jwt: {
      secret: process.env.JWT_SECRET ?? 'potato',
      anonymousRole: 'anon',
      roleClaimKey: '$.role',
      // Like PostgREST, a token is optional: without one the request runs as
      // `anon`. Set `required: true` to reject anonymous calls.
      required: false,
    },
  },
);

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: anygrest.app.fetch, port }, (info) => {
  console.log(`anygrest (${dialect}) on http://localhost:${info.port}`);
  console.log('  anon:  curl "http://localhost:%d/posts?select=id,title"', info.port);
  console.log('  user:  curl -H "Authorization: Bearer $TOKEN" "http://localhost:%d/posts"', info.port);
});

export { anygrest };
