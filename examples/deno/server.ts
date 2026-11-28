// Deno: `Deno.serve` takes a fetch function, and Deno 2 installs npm packages
// through its built-in npm compatibility layer.
import { createDemoApp } from '../_shared/demo.ts';

const MOUNT = '/api';
const anygrest = await createDemoApp();

Deno.serve({ port: Number(Deno.env.get('PORT') ?? 3000) }, (request) => {
  const url = new URL(request.url);
  if (url.pathname === MOUNT || url.pathname.startsWith(`${MOUNT}/`)) {
    url.pathname = url.pathname.slice(MOUNT.length) || '/';
    return anygrest.fetch(new Request(url, request));
  }
  return new Response('not found', { status: 404 });
});
