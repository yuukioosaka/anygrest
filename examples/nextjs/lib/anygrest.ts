// Next.js cannot resolve modules outside its project root, so this example uses
// the package entry points (`npm install anygrest knex pg`).
import type { Knex } from 'knex';
import { connectDatabase, createAnygrest, type Anygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for) by the
// catch-all route `app/rest/v1/[[...path]]/route.ts`.
export const PREFIX = ['rest', 'v1'];
export const MOUNT = `/${PREFIX.join('/')}`;

export type { Anygrest, Knex };

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

// Hardening for a local example: CORS is limited to local origins (the default
// allows any). `GET /` (OpenAPI) is off by default.
const OPTIONS = {
  pathPrefix: PREFIX,
  jwt: { secret, roleClaimKey: '$.role' },
  cors: {
    allowedOrigins: [
      'http://localhost:3000',
    ],
  },
};

// Route handlers are invoked per request, but the connection must live for the
// whole process.
let instance: Promise<{ anygrest: Anygrest; db: Knex }> | undefined;

function getInstance(): Promise<{ anygrest: Anygrest; db: Knex }> {
  instance ??= (async () => {
    const { knex: db, dialect } = connectDatabase({ client: 'postgres', connection: url });
    const anygrest = await createAnygrest({ knex: db, dialect }, OPTIONS);
    return { anygrest, db };
  })();
  return instance;
}

/**
 * Dispatches a Next.js route request to the anygrest app. The route lives at
 * `/rest/v1/...`, which is the prefix the app itself serves (`pathPrefix`), so
 * the request is passed through as it is.
 */
export async function anygrestRequest(request: Request): Promise<Response> {
  const { anygrest } = await getInstance();
  return anygrest.app.fetch(request);
}

/** Releases the database pool (used by tests and graceful shutdown). */
export async function closeAnygrest(): Promise<void> {
  if (!instance) return;
  const { anygrest } = await instance;
  instance = undefined;
  await anygrest.close();
}
