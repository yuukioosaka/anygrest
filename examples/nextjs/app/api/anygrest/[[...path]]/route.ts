// Anygrest served from a Next.js App Router catch-all route handler.
//   GET/POST/PATCH/DELETE /api/anygrest/:table
//
// The route delegates to `anygrestRequest()` so the exact same logic is covered
// by `test/frameworks.test.ts` without booting Next.js.
import { anygrestRequest } from '../../../../lib/anygrest';

// anygrest needs Node APIs (sockets, native drivers) and a persistent cache.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handler(request: Request): Promise<Response> {
  return anygrestRequest(request);
}

export {
  handler as GET,
  handler as POST,
  handler as PATCH,
  handler as DELETE,
  handler as HEAD,
  handler as OPTIONS,
};
