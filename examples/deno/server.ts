// Deno: `Deno.serve` takes a fetch function, and Deno 2 installs npm packages
// through its built-in npm compatibility layer (`npm install anygrest knex pg`).
import { connectDatabase, createAnygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for).
const PREFIX = ['rest', 'v1'];
const MOUNT = `/${PREFIX.join('/')}`;

const url = Deno.env.get('DATABASE_URL') ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = Deno.env.get('JWT_SECRET');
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

Deno.serve({ port: Number(Deno.env.get('PORT') ?? 3000) }, (request) => anygrest.fetch(request));
console.log(`deno + anygrest on http://localhost:${Deno.env.get('PORT') ?? 3000}${MOUNT}/posts`);
