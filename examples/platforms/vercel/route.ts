// Vercel (Node runtime): the Vercel-native alternative to the Next.js example - it works for
// any project deployed on Vercel, not only Next.js.
//
// anygrest's app is a plain `(Request) => Response` handler, i.e. a Vercel
// route handler already; no adapter is needed.
import { createAnygrest } from '../../../src/app.ts';
import { connectDatabase } from '../../../src/db/knex.ts';

export const runtime = 'nodejs'; // pg uses sockets; Edge would not work
export const dynamic = 'force-dynamic';

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
const { fetch } = (
  await createAnygrest(
    { knex, dialect },
    {
      jwt: { secret, roleClaimKey: '$.role' },
      cors: {
        allowedOrigins: [
          'http://localhost:3000',
        ],
      },
    },
  )
).app;

export const GET = fetch;
export const POST = fetch;
export const PATCH = fetch;
export const DELETE = fetch;
export const HEAD = fetch;
export const OPTIONS = fetch;
