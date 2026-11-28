// Next.js cannot resolve modules outside its project root, so this example uses
// the package entry points instead of the `examples/_shared` helpers.
import type { Knex } from 'knex';
import type { Hono } from 'hono';
import { createAnygrest, createSqliteKnex, type Anygrest } from 'anygrest';
import { seedDemo } from './seed';

/** URL prefix this example is mounted on (see `app/api/anygrest/[[...path]]`). */
export const MOUNT = '/api/anygrest';

export type { Anygrest, Hono, Knex };

// Route handlers are invoked per request, but the connection and schema cache
// must live for the whole process.
let instance: Promise<{ anygrest: Anygrest; db: Knex }> | undefined;

function getInstance(): Promise<{ anygrest: Anygrest; db: Knex }> {
  instance ??= (async () => {
    const db = createSqliteKnex();
    await seedDemo(db);
    const anygrest = await createAnygrest({ knex: db, dialect: 'sqlite' });
    return { anygrest, db };
  })();
  return instance;
}

/**
 * Hono matches from the root, so the mount prefix has to be removed before
 * dispatching (the route lives at `app/api/anygrest/[[...path]]`).
 */
function rebaseRequest(request: Request): Request {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(MOUNT)) return request;
  const inner = new URL(url.pathname.slice(MOUNT.length) || '/', url.origin);
  inner.search = url.search;
  return new Request(inner, request);
}

/** Dispatches a Next.js route request to the anygrest Hono app. */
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
