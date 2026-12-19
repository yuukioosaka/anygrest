// Express 5: anygrest mounted as middleware under /api.
import express from 'express';
import { getRequestListener } from '@hono/node-server';
import { createDemoAnygrest, type Anygrest } from '../_shared/demo.ts';

export const MOUNT = '/api';

let instance: Promise<Anygrest> | undefined;
function getInstance(): Promise<Anygrest> {
  instance ??= createDemoAnygrest();
  return instance;
}

/** Closes the underlying sqlite pool (tests / graceful shutdown). */
export async function dispose(): Promise<void> {
  if (!instance) return;
  const anygrest = await instance;
  instance = undefined;
  await anygrest.close();
}

const app = express();

// `getRequestListener` converts Node's IncomingMessage/ServerResponse into the
// standard Request/Response pair `app.fetch` takes. Everything below
// the mount point is handed over untouched (no express.json(), no routing).
app.use(
  MOUNT,
  getRequestListener(async (request) => (await getInstance()).app.fetch(request)),
);

export const server = app;

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  // Local-only by default (Node's `listen(port)` binds every interface).
  app.listen(port, process.env.HOST ?? '127.0.0.1', () => {
    console.log(`express + anygrest on http://localhost:${port}${MOUNT}/posts`);
  });
}
