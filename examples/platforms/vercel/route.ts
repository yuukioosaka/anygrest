// Vercel (Node runtime): `handle` from `hono/vercel` adapts Node req/res.
// This is the Vercel-native alternative to the Next.js example - it works for
// any project deployed on Vercel, not only Next.js.
import { handle } from 'hono/vercel';
import { createDemoApp } from '../../_shared/demo.ts';

export const runtime = 'nodejs'; // sqlite3 is a native module; Edge would not work
export const dynamic = 'force-dynamic';

const anygrest = await createDemoApp();

export const GET = handle(anygrest);
export const POST = handle(anygrest);
export const PATCH = handle(anygrest);
export const DELETE = handle(anygrest);
export const HEAD = handle(anygrest);
export const OPTIONS = handle(anygrest);
