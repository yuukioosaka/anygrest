// Next.js cannot resolve modules outside its project root, so this example uses
// the package entry points instead of the `examples/_shared` helpers.
import type { Knex } from 'knex';
import { connectDatabase, createAnygrest, type Anygrest } from 'anygrest';

/** URL prefix this example is mounted on (see `app/api/anygrest/[[...path]]`). */
export const MOUNT = '/api/anygrest';

export type { Anygrest, Knex };

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

// Hardening for a local example: CORS is limited to local origins (the default
// allows any). `GET /` (OpenAPI) is off by default.
const OPTIONS = {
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
 * Routes match from the root, so the mount prefix has to be removed before
 * dispatching (the route lives at `app/api/anygrest/[[...path]]`).
 */
function rebaseRequest(request: Request): Request {
  const reqUrl = new URL(request.url);
  if (!reqUrl.pathname.startsWith(MOUNT)) return request;
  const inner = new URL(reqUrl.pathname.slice(MOUNT.length) || '/', reqUrl.origin);
  inner.search = reqUrl.search;
  return new Request(inner, request);
}

/** Dispatches a Next.js route request to the anygrest app. */
export async function anygrestRequest(request: Request): Promise<Response> {
  const { anygrest } = await getInstance();
  return anygrest.app.fetch(rebaseRequest(request));
}

/** Releases the database pool (used by tests and graceful shutdown). */
export async function closeAnygrest(): Promise<void> {
  if (!instance) return;
  const { anygrest } = await instance;
  instance = undefined;
  await anygrest.close();
}
