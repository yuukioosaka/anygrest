// Bun: Bun.serve accepts a fetch function directly, so anygrest needs no adapter.
import { createDemoApp } from '../_shared/demo.ts';

export const MOUNT = '/api';
const anygrest = await createDemoApp();

const fetch = (request: Request): Response | Promise<Response> => {
  const url = new URL(request.url);
  if (url.pathname === MOUNT || url.pathname.startsWith(`${MOUNT}/`)) {
    url.pathname = url.pathname.slice(MOUNT.length) || '/';
    return anygrest.fetch(new Request(url, request));
  }
  return new Response('not found', { status: 404 });
};

export const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  hostname: process.env.HOST ?? '127.0.0.1',
  fetch,
});

console.log(`bun + anygrest on http://localhost:${server.port}${MOUNT}/posts`);
