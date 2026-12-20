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
 *     "http://localhost:3000/rest/v1/my_posts?select=id,title"
 *
 * `anygrest` comes from the npm package (`npm install anygrest knex mysql2`).
 */
import { serve } from '@hono/node-server';
import { connectDatabase, createAnygrest, type Anygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for).
const PREFIX = ['rest', 'v1'];
const MOUNT = `/${PREFIX.join('/')}`;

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
    pathPrefix: PREFIX,
    context: { schema: database },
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
  console.log('  curl -H "Authorization: Bearer $TOKEN" "http://localhost:%d%s/my_posts"', info.port, MOUNT);
});

export { anygrest };
