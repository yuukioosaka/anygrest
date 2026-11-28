// AWS Lambda (API Gateway HTTP API or Function URL, payload v2).
// `handle` from `hono/aws-lambda` converts APIGatewayProxyEventV2 <-> Request.
import { handle } from 'hono/aws-lambda';
import { Hono } from 'hono';
import { createDemoAnygrest, type Anygrest } from '../_shared/demo.ts';

const app = new Hono();
app.get('/health', (c) => c.json({ ok: true }));

// Module scope survives across warm invocations, so build the app once.
let anygrestPromise: Promise<Anygrest> | undefined;
const anygrest = (): Promise<Anygrest> => (anygrestPromise ??= createDemoAnygrest());

// Hono has no async route mounting, so dispatch through a single wildcard.
app.all('*', async (c) => (await anygrest()).app.fetch(c.req.raw));

export const handler = handle(app);

/**
 * Closes the pool. Lambda keeps the container (and this module) alive between
 * invocations, so call this from a shutdown hook or when you are done testing.
 */
export async function dispose(): Promise<void> {
  if (!anygrestPromise) return;
  const instance = await anygrestPromise;
  anygrestPromise = undefined;
  await instance.close();
}

export { app };
