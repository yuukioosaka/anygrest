// Vercel (Node runtime): `handle` from `hono/vercel` adapts Node req/res.
// This is the Vercel-native alternative to the Next.js example - it works for
// any project deployed on Vercel, not only Next.js.
//
// anygrest's app is a plain `(Request) => Response` handler, i.e. a Vercel
// route handler already; no adapter is needed.
import { createDemoAnygrest } from '../../_shared/demo.ts';

export const runtime = 'nodejs'; // sqlite3 is a native module; Edge would not work
export const dynamic = 'force-dynamic';

const { fetch } = (await createDemoAnygrest()).app;

export const GET = fetch;
export const POST = fetch;
export const PATCH = fetch;
export const DELETE = fetch;
export const HEAD = fetch;
export const OPTIONS = fetch;
