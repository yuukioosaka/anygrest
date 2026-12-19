/**
 * anygrest against MySQL / MariaDB.
 *
 *   mysql -u root -p < examples/mysql/schema.sql
 *   DATABASE_URL=mysql://authenticator:authenticator@localhost/app \
 *   JWT_SECRET="$(openssl rand -hex 32)" npm run dev:mysql
 *
 * `JWT_SECRET` is required. There is deliberately no default: a well-known
 * fallback would let anyone mint tokens (e.g. `role: 'web_user'`). Generate a
 * random dev secret as shown above and never reuse it in production.
 *
 * The query syntax is the same as on PostgreSQL. What differs is where the
 * request state lives: MySQL has no custom GUCs, so anygrest sets
 * `@jwt_claims`, `@request_method`, `@request_path`, `@request_headers` and
 * `@request_cookies` on the connection (`sql/mysql.sql`), and switches role
 * with `SET ROLE`.
 *
 *   TOKEN=$(node -e "…")  # any HS256 token, see below
 *   curl -H "Authorization: Bearer $TOKEN" \
 *     "http://localhost:3000/my_posts?select=id,title"
 */
import { serve } from '@hono/node-server';
import { createAnygrest, type Anygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const url =
  process.env.DATABASE_URL ?? 'mysql://authenticator:authenticator@localhost/app';

const secret = process.env.JWT_SECRET;
if (!secret) {
  throw new Error(
    'JWT_SECRET is required (e.g. JWT_SECRET="$(openssl rand -hex 32)" npm run dev:mysql). ' +
      'There is no default: a well-known secret lets anyone forge tokens.',
  );
}

// The database is the schema on MySQL (`PGRST_DB_SCHEMAS` equivalent).
const database = new URL(url).pathname.replace(/^\//, '') || 'app';

const { knex, dialect } = connectDatabase({ client: 'mysql', connection: url });

const anygrest: Anygrest = await createAnygrest(
  { knex, dialect },
  {
    context: { schema: database },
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
  console.log('  user:  curl -H "Authorization: Bearer $TOKEN" "http://localhost:%d/my_posts"', info.port);
});

export { anygrest };
