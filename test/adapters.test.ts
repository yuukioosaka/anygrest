/**
 * Platform adapter tests.
 *
 * Each test imports the exact entry point the platform invokes (Lambda handler,
 * Workers `default.fetch`, Vercel route exports, Express/Fastify servers) and
 * checks that a standard request reaches anygrest and comes back intact.
 *
 * `npm run test:examples` additionally boots the real servers of the Node
 * examples; wrangler / vercel / bun / deno need their own CLI and are covered
 * here through the same entry points.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';

// Examples start their own server unless this is set; the adapter tests import
// them and listen on port 0 instead.
process.env.ANYGREST_SERVE = 'false';

type LambdaHandler = (event: unknown, context?: unknown) => Promise<{ statusCode: number; body: string }>;

function apiGatewayEvent(path: string, search = ''): unknown {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: search,
    headers: { host: 'example.com' },
    requestContext: {
      accountId: 'test',
      apiId: 'test',
      domainName: 'example.com',
      http: { method: 'GET', path, protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'node-test' },
      requestId: 'test',
      routeKey: '$default',
      stage: '$default',
      time: new Date().toISOString(),
      timeEpoch: Date.now(),
    },
    isBase64Encoded: false,
  };
}

describe('AWS Lambda adapter (hono/aws-lambda)', () => {
  // Warm Lambda containers keep the module (and its connection pool) alive.
  after(async () => {
    const { dispose } = await import('../examples/aws-lambda/handler.ts');
    await dispose();
  });

  it('serves API Gateway payload v2 events', async () => {
    const { handler } = (await import('../examples/aws-lambda/handler.ts')) as unknown as {
      handler: LambdaHandler;
    };
    const result = await handler(apiGatewayEvent('/posts', 'select=id,title&order=id&limit=1'));
    assert.equal(result.statusCode, 200);
    assert.equal(JSON.parse(result.body)[0]?.title, 'Intro to PostgREST');
  });

  it('returns PostgREST errors for unknown tables', async () => {
    const { handler } = (await import('../examples/aws-lambda/handler.ts')) as unknown as {
      handler: LambdaHandler;
    };
    const result = await handler(apiGatewayEvent('/missing'));
    assert.equal(result.statusCode, 404);
    assert.equal(JSON.parse(result.body).code, 'PGRST205');
  });
});

describe('Cloudflare Worker adapter', () => {
  it('serves its own routes', async () => {
    const worker = (await import('../examples/platforms/cloudflare-worker/src/index.ts')).default;

    const health = await worker.fetch(new Request('https://worker.example/health'), {} as never);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  });

  it('forwards /api/* to anygrest and reports driver misconfiguration', async () => {
    const worker = (await import('../examples/platforms/cloudflare-worker/src/index.ts')).default;

    // The example deliberately has no Workers-compatible driver configured, so
    // Hono's default error handler answers 500 with a plain status text.
    const forwarded = await worker.fetch(new Request('https://worker.example/api/posts'), {} as never);
    assert.equal(forwarded.status, 500);
  });
});

describe('Vercel route handler exports', () => {
  it('exposes the HTTP methods Hono needs', async () => {
    const route = await import('../examples/platforms/vercel/route.ts');
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      assert.equal(typeof (route as Record<string, unknown>)[method], 'function', `missing ${method}`);
    }
    assert.equal(route.runtime, 'nodejs');
  });
});

describe('Express 5 adapter', () => {
  it('serves anygrest through getRequestListener', async () => {
    const { server, dispose, MOUNT } = await import('../examples/express/server.ts');
    const httpServer = server.listen(0);
    try {
      await new Promise<void>((resolve) => httpServer.once('listening', () => resolve()));
      const { port } = httpServer.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}${MOUNT}/posts?select=id,title&order=id&limit=1`);
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { title: string }[])[0]?.title, 'Intro to PostgREST');
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await dispose();
    }
  });
});

describe('Fastify 5 adapter', () => {
  it('serves anygrest through a catch-all route', async () => {
    const { server, dispose } = await import('../examples/fastify/server.ts');
    try {
      const response = await (server as unknown as {
        inject: (opts: { method: string; url: string }) => Promise<{ statusCode: number; json: () => any }>;
      }).inject({ method: 'GET', url: '/api/posts?select=id,title&order=id&limit=1' });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json()[0]?.title, 'Intro to PostgREST');
    } finally {
      await dispose();
    }
  });
});

describe('fetch-handler mount semantics (Bun / Deno / Workers)', () => {
  it('strips the mount prefix and keeps the query string', async () => {
    const { mountAt, rebaseRequest } = await import('../examples/_shared/mount.ts');
    const { createDemoApp } = await import('../examples/_shared/demo.ts');

    const app = await createDemoApp();
    const response = await mountAt(app.fetch, { prefix: '/api' })(
      new Request('http://localhost/api/posts?select=id&order=id&limit=1'),
    );
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { id: number }[])[0]?.id, 1);

    const rebased = rebaseRequest(new Request('http://localhost/api/?select=id', { method: 'POST' }), {
      prefix: '/api',
    });
    assert.equal(new URL(rebased.url).pathname, '/');
    assert.equal(new URL(rebased.url).search, '?select=id');
    assert.equal(rebased.method, 'POST');
  });

  it('leaves paths outside the prefix untouched', async () => {
    const { mountAt } = await import('../examples/_shared/mount.ts');
    const seen: string[] = [];
    const handler = mountAt(
      (request) => {
        seen.push(new URL(request.url).pathname);
        return new Response('ok');
      },
      { prefix: '/api' },
    );
    await handler(new Request('http://localhost/health'));
    await handler(new Request('http://localhost/api/posts'));
    assert.deepEqual(seen, ['/health', '/posts']);
  });
});
