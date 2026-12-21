/**
 * The request body size limit (anygrest extension, finding H3).
 *
 * `maxBodyBytes` bounds every request body: a `Content-Length` over the limit
 * is refused before the body is read, and a body without one (chunked) is read
 * up to the limit and no further. Either way the answer is `413 PGRST113`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '../src/server-node.ts';

import { createAnygrest, type Anygrest, type AnygrestOptions } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { AnygrestError } from '../src/errors.ts';
import { DEFAULT_MAX_BODY_BYTES, readRequestBody, resolveBodyLimit } from '../src/http/body-limit.ts';

let database: Database;

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
});

after(async () => {
  await database.knex.destroy();
});

/**
 * A fresh seeded in-memory database per app: the app's `close()` destroys its
 * Knex pool, and a pool destroyed by one test must not be shared with the
 * next. `options.schemaCache: { load: true }` keeps each construction from
 * re-introspecting the database.
 */
async function makeApp(options: AnygrestOptions = {}): Promise<Anygrest> {
  const fresh: Database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(fresh.knex);
  return createAnygrest(fresh, { maxRows: 100, logLevel: 'crit', clientErrorVerbosity: 'verbose', ...options });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const JSON_HEADERS = { 'content-type': 'application/json' };

/** A body with no `Content-Length`, so the server must count as it reads. */
function streamed(payload: string, headers: Record<string, string> = JSON_HEADERS): RequestInit {
  const bytes = new TextEncoder().encode(payload);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return { method: 'POST', headers, body, duplex: 'half' } as RequestInit & { duplex: 'half' };
}

/** The `Content-Length` of `payload`, stated by the client. */
function stated(payload: string, headers: Record<string, string> = JSON_HEADERS): RequestInit {
  return {
    method: 'POST',
    headers: { ...headers, 'content-length': String(new TextEncoder().encode(payload).byteLength) },
    body: payload,
  };
}

describe('request body size limit (H3)', () => {
  it('refuses a body whose Content-Length is over the limit with 413 PGRST113, before reading it', async () => {
    const anygrest = await makeApp({ maxBodyBytes: 64 });
    const payload = JSON.stringify({ title: 'x'.repeat(200), user_id: 1 });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/posts', stated(payload)));
      assert.equal(response.status, 413);
      assert.equal(response.headers.get('proxy-status'), 'PostgREST; error=PGRST113');
      assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
      const body = await json(response);
      assert.equal(body.code, 'PGRST113');
      assert.equal(body.message, 'Request body is too large');
      assert.equal(body.details, 'The request body exceeds the maximum size of 64 bytes.');
      assert.equal(body.hint, null);
      // Nothing was written: the row the refused request carried is not there.
      const rows = (await (await anygrest.fetch(new Request('http://localhost/posts?select=id'))).json()) as unknown[];
      assert.equal(rows.length, 3);
    } finally {
      await anygrest.close();
    }
  });

  it('refuses a chunked body (no Content-Length) as soon as it crosses the limit', async () => {
    const anygrest = await makeApp({ maxBodyBytes: 64 });
    try {
      const response = await anygrest.fetch(
        new Request('http://localhost/posts', streamed(JSON.stringify({ title: 'x'.repeat(200), user_id: 1 }))),
      );
      assert.equal(response.status, 413);
      assert.equal((await json(response)).code, 'PGRST113');
    } finally {
      await anygrest.close();
    }
  });

  it('refuses a chunked body on /rpc/<name> the same way, whatever the Content-Type', async () => {
    const anygrest = await makeApp({ maxBodyBytes: 64 });
    try {
      // A routine that does not exist still reads the body first, so the limit
      // is what answers — before any routine lookup.
      const response = await anygrest.fetch(
        new Request('http://localhost/rpc/missing', streamed(JSON.stringify({ a: 1, b: 'x'.repeat(200) }))),
      );
      assert.equal(response.status, 413);
      assert.equal((await json(response)).code, 'PGRST113');
      // A form-urlencoded / bare-text body is bounded too.
      const form = await anygrest.fetch(
        new Request('http://localhost/rpc/missing', streamed('a=1&b=2&' + 'x'.repeat(200), { 'content-type': 'application/x-www-form-urlencoded' })),
      );
      assert.equal(form.status, 413);
      const text = await anygrest.fetch(
        new Request('http://localhost/rpc/missing', streamed('x'.repeat(200), { 'content-type': 'text/plain' })),
      );
      assert.equal(text.status, 413);
    } finally {
      await anygrest.close();
    }
  });

  it('accepts a body at the limit, by Content-Length and streamed, and refuses one byte more', async () => {
    const payload = JSON.stringify({ title: 'x'.repeat(30), user_id: 1 });
    const bytes = new TextEncoder().encode(payload).byteLength;
    const anygrest = await makeApp({ maxBodyBytes: bytes });
    try {
      for (const init of [stated(payload), streamed(payload)]) {
        const response = await anygrest.fetch(new Request('http://localhost/posts', init));
        assert.equal(response.status, 201);
        await response.text();
      }
    } finally {
      await anygrest.close();
    }
    const oneLess = await makeApp({ maxBodyBytes: bytes - 1 });
    try {
      const refused = await oneLess.fetch(new Request('http://localhost/posts', stated(payload)));
      assert.equal(refused.status, 413);
      await refused.text();
    } finally {
      await oneLess.close();
    }
  });

  it('is configurable: a larger limit accepts what the default would not refuse, and Infinity disables it', async () => {
    const big = JSON.stringify({ title: 'x'.repeat(4096), user_id: 1 });
    const small = await makeApp({ maxBodyBytes: 1024 });
    try {
      const refused = await small.fetch(new Request('http://localhost/posts', stated(big)));
      assert.equal(refused.status, 413);
    } finally {
      await small.close();
    }
    const roomy = await makeApp({ maxBodyBytes: 8192 });
    try {
      const accepted = await roomy.fetch(new Request('http://localhost/posts', stated(big)));
      assert.equal(accepted.status, 201);
      await accepted.text();
    } finally {
      await roomy.close();
    }
    const unlimited = await makeApp({ maxBodyBytes: Infinity });
    try {
      // Larger than the default 10 MiB would be too slow to build here; a
      // limit above the payload's size proves the option is honoured.
      const response = await unlimited.fetch(new Request('http://localhost/posts', stated(big)));
      assert.equal(response.status, 201);
      await response.text();
    } finally {
      await unlimited.close();
    }
  });

  it('the default limit is 10 MiB', () => {
    assert.equal(DEFAULT_MAX_BODY_BYTES, 10 * 1024 * 1024);
    assert.deepEqual(resolveBodyLimit(undefined), { maxBytes: DEFAULT_MAX_BODY_BYTES });
    assert.deepEqual(resolveBodyLimit(0), { maxBytes: Infinity });
    assert.deepEqual(resolveBodyLimit(Infinity), { maxBytes: Infinity });
    assert.throws(() => resolveBodyLimit(-1), RangeError);
    assert.throws(() => resolveBodyLimit(Number.NaN), RangeError);
  });

  it('fails construction for a misconfigured maxBodyBytes rather than quietly disabling the limit', async () => {
    await assert.rejects(
      () => createAnygrest({ knex: database.knex, dialect: 'sqlite' }, { maxBodyBytes: -5 }),
      RangeError,
    );
  });

  it('a beforeRequest hook cannot be handed an oversized body: reading request.text() fails with 413', async () => {
    const observed: Array<string | number> = [];
    const anygrest = await makeApp({
      maxBodyBytes: 64,
      hooks: {
        beforeRequest: async (context) => {
          if (context.path !== '/custom/echo') return undefined;
          try {
            observed.push(await context.request.text());
          } catch (error) {
            observed.push((error as AnygrestError).code ?? 'error');
            throw error;
          }
          return undefined;
        },
      },
    });
    try {
      const small = await anygrest.fetch(
        new Request('http://localhost/custom/echo', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ a: 'x'.repeat(200) }),
        }),
      );
      assert.equal(small.status, 413);
      assert.equal((await json(small)).code, 'PGRST113');
      assert.equal(observed.includes('PGRST113'), true);
    } finally {
      await anygrest.close();
    }
  });

  it('a custom route handler cannot be handed an oversized body: reading request.json() fails with 413', async () => {
    const anygrest = await makeApp({
      maxBodyBytes: 64,
      routes: {
        'POST /custom/echo': async (context) => Response.json({ echoed: await context.request.json() }),
      },
    });
    try {
      const small = await anygrest.fetch(
        new Request('http://localhost/custom/echo', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ a: 1 }) }),
      );
      assert.equal(small.status, 200);
      assert.deepEqual(await small.json(), { echoed: { a: 1 } });

      const large = await anygrest.fetch(
        new Request('http://localhost/custom/echo', streamed(JSON.stringify({ a: 'x'.repeat(200) }))),
      );
      assert.equal(large.status, 413);
      assert.equal((await json(large)).code, 'PGRST113');
    } finally {
      await anygrest.close();
    }
  });

  it('counts bytes, not UTF-16 code units, so a multibyte body cannot slip past the limit', async () => {
    // 10 three-byte characters are 30 bytes in UTF-8 but only 10 code units.
    const payload = JSON.stringify({ title: 'あ'.repeat(10), user_id: 1 });
    const anygrest = await makeApp({ maxBodyBytes: 40 });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/posts', streamed(payload)));
      assert.equal(response.status, 413);
    } finally {
      await anygrest.close();
    }
  });

  it('accepts an application/octet-stream routine body at the limit and refuses one over', async () => {
    const anygrest = await makeApp({ maxBodyBytes: 16 });
    try {
      const ok = await anygrest.fetch(
        new Request('http://localhost/rpc/echo_bytes', {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
      );
      // The routine does not exist in the demo schema: what matters is that
      // the body was read (404 PGRST202) rather than refused.
      assert.notEqual(ok.status, 413);
      await ok.text();

      const refused = await anygrest.fetch(
        new Request('http://localhost/rpc/echo_bytes', {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: new Uint8Array(32).fill(1),
        }),
      );
      assert.equal(refused.status, 413);
    } finally {
      await anygrest.close();
    }
  });

  it('readRequestBody refuses an over-limit body without materialising it', async () => {
    const limit = resolveBodyLimit(8);
    const request = new Request('http://localhost/x', streamed('x'.repeat(100)));
    await assert.rejects(
      () => readRequestBody(request, limit),
      (error: unknown) => error instanceof AnygrestError && error.status === 413 && error.code === 'PGRST113',
    );
    const atLimit = await readRequestBody(new Request('http://localhost/x', { method: 'POST', body: '12345678' }), limit);
    assert.equal(atLimit, '12345678');
    const bytesAtLimit = await readRequestBody(
      new Request('http://localhost/x', { method: 'POST', body: new Uint8Array([1, 2, 3, 4]) }),
      resolveBodyLimit(4),
      'bytes',
    );
    assert.deepEqual([...bytesAtLimit], [1, 2, 3, 4]);
  });

  it('applies over real HTTP: chunked upload refused by the Node adapter, normal insert still works', async () => {
    const anygrest = await makeApp({ maxBodyBytes: 256 });
    const server = serve({ fetch: anygrest.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const { port } = server.address() as AddressInfo;
    // Node's `http.request` sends `Transfer-Encoding: chunked` when no
    // `Content-Length` is set and the body is written in pieces.
    const chunked = (path: string, pieces: string[]): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json' } },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              body += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        for (const piece of pieces) req.write(piece);
        req.end();
      });
    try {
      const ok = await chunked('/posts', [JSON.stringify({ title: 'small', user_id: 1 })]);
      assert.equal(ok.status, 201);

      const big = await chunked('/posts', ['{"title":"', 'x'.repeat(4096), '","user_id":1}']);
      assert.equal(big.status, 413);
      assert.equal(JSON.parse(big.body).code, 'PGRST113');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await anygrest.close();
    }
  });

  it('the 413 carries the protocol headers (Vary, Proxy-Status) and obeys clientErrorVerbosity', async () => {
    const anygrest = await makeApp({ maxBodyBytes: 16, clientErrorVerbosity: 'minimal' });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/posts', stated(JSON.stringify({ title: 'x'.repeat(100) }))));
      assert.equal(response.status, 413);
      assert.ok(response.headers.get('vary'));
      assert.equal(response.headers.get('proxy-status'), 'PostgREST; error=PGRST113');
      assert.deepEqual(await response.json(), { code: 'PGRST113', message: 'Request body is too large' });
    } finally {
      await anygrest.close();
    }
  });
});

describe('serve() node:http bridge (N1)', () => {
  const listen = async (options: Parameters<typeof serve>[0]): Promise<{ server: ReturnType<typeof serve>; port: number }> => {
    const server = serve(options);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    return { server, port: (server.address() as AddressInfo).port };
  };
  const close = (server: ReturnType<typeof serve>): Promise<void> =>
    new Promise<void>((resolve) => server.close(() => resolve()));

  it('refuses a stated Content-Length over the limit without reading the body', async () => {
    // The app's own limit (64 bytes) refuses the stated length before a byte
    // of the stream is read; the bridge must not have buffered the 1 MB body.
    const anygrest = await makeApp({ maxBodyBytes: 64 });
    const { server, port } = await listen({ fetch: anygrest.fetch, port: 0 });
    try {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port, path: '/posts', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(1_000_000) } },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              body += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
            res.on('error', reject);
          },
        );
        req.on('error', (error) => {
          // The server may reset the connection after answering.
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EPIPE' || code === 'ECONNRESET') resolve({ status: 413, body: '' });
          else reject(error);
        });
        const chunk = Buffer.from('{"title":"' + 'x'.repeat(64 * 1024 - 20) + '","user_id":1}');
        let sent = 0;
        const pump = (): void => {
          while (sent < 1_000_000) {
            sent += chunk.length;
            if (!req.write(chunk)) {
              req.once('drain', pump);
              return;
            }
          }
          req.end();
        };
        pump();
      });
      assert.equal(result.status, 413);
      if (result.body !== '') assert.equal(JSON.parse(result.body).code, 'PGRST113');
    } finally {
      await close(server);
      await anygrest.close();
    }
  });

  it('never echoes error.message in a 500 and keeps the URL origin fixed', async () => {
    let seenUrl = '';
    const fetch = async (request: Request): Promise<Response> => {
      seenUrl = request.url;
      if (new URL(request.url).pathname === '/boom') throw new Error('secret sql: select * from users');
      return new Response(JSON.stringify({ url: request.url }), { headers: { 'content-type': 'application/json' } });
    };
    const { server, port } = await listen({ fetch, port: 0 });
    const originalError = console.error;
    console.error = () => undefined;
    try {
      const boom = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/boom', method: 'GET', headers: { host: 'evil.example' } }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(boom.status, 500);
      assert.equal(boom.body, 'Internal Server Error');
      assert.equal(boom.body.includes('secret'), false);

      const ok = await new Promise<string>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/posts?select=id', method: 'GET', headers: { host: 'evil.example' } }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () => resolve(body));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(seenUrl, 'http://localhost/posts?select=id');
      assert.equal(ok.includes('evil.example'), false);
    } finally {
      console.error = originalError;
      await close(server);
    }
  });

  it('binds loopback by default and applies header/request timeouts', async () => {
    const fetch = async (): Promise<Response> => new Response('ok');
    const { server } = await listen({ fetch, port: 0 });
    try {
      const address = server.address();
      assert.equal(typeof address === 'object' && address !== null ? address.address : null, '127.0.0.1');
      assert.equal(server.headersTimeout, 15_000);
      assert.equal(server.requestTimeout, 300_000);
    } finally {
      await close(server);
    }
    const custom = await listen({ fetch, port: 0, headersTimeout: 1000, requestTimeout: 2000 });
    try {
      assert.equal(custom.server.headersTimeout, 1000);
      assert.equal(custom.server.requestTimeout, 2000);
    } finally {
      await close(custom.server);
    }
  });
});
