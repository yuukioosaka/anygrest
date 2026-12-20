// Cloudflare Workers: the Hono app's fetch handler is the default export.
//
// Workers have no Node `net`/`fs`, so the `pg` driver used by the other
// examples cannot run here. Use a Workers-compatible driver instead:
//   * D1 through Kysely's D1 adapter (or `kysely-d1`),
//   * Postgres/MySQL over HTTP: Neon serverless driver, `@planetscale/database`,
//   * or a proxy to a Node service.
// `createKnex` below is the only function that has to change.
import type { Knex } from 'knex';
import { Hono } from 'hono';
import { createAnygrest, type Anygrest } from '../../../../src/app.ts';

export interface Env {
  /** Bind your database here (see wrangler.toml). */
  DB?: unknown;
}

const app = new Hono();

// Workers reuse isolates, so build the connection and schema cache once.
let instance: Promise<{ anygrest: Anygrest; knex: Knex }> | undefined;

async function createKnex(_env: Env): Promise<Knex> {
  // Example only: swap in a Workers-reachable database.
  throw new Error(
    'Configure a Workers-compatible database driver (D1 / Neon / PlanetScale) in createKnex(). ' +
      'The Node pg driver cannot run inside workerd.',
  );
}

function getInstance(env: Env): Promise<{ anygrest: Anygrest; knex: Knex }> {
  instance ??= (async () => {
    const knex = await createKnex(env);
    const anygrest = await createAnygrest(
      { knex, dialect: 'postgres' },
      {
        cors: {
          allowedOrigins: [
            'http://localhost:3000',
          ],
        },
      },
    );
    return { anygrest, knex };
  })();
  return instance;
}

/** Anything under /api/* is handed to anygrest. */
app.all('/api/*', async (c) => {
  const { anygrest } = await getInstance(c.env as Env);
  // Strip the mount prefix so the app sees `/posts`.
  const url = new URL(c.req.url);
  url.pathname = url.pathname.slice('/api'.length) || '/';
  return anygrest.app.fetch(new Request(url, c.req.raw));
});

app.get('/health', (c) => c.json({ ok: true }));

// The default export is what Workers actually invokes.
export default {
  fetch: app.fetch,
};

export { app };
