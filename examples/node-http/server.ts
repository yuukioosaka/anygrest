// Plain Node.js HTTP server — no framework at all.
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createDemoAnygrest } from '../_shared/demo.ts';

export const MOUNT = '';

const anygrest = await createDemoAnygrest();

// `getRequestListener` adapts `app.fetch` to `(IncomingMessage, ServerResponse)`.
export const server = createServer(getRequestListener(anygrest.app.fetch));

/** Closes the sqlite pool (tests / graceful shutdown). */
export const dispose = (): Promise<void> => anygrest.close();

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  // Local-only by default (Node's `listen(port)` binds every interface).
  server.listen(port, process.env.HOST ?? '127.0.0.1', () => {
    console.log(`node:http + anygrest on http://localhost:${port}${MOUNT}/posts`);
  });
}
