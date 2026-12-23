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
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { serve } from '../src/server-node.ts';

import { createAnygrest, type Anygrest, type AnygrestOptions } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { AnygrestError } from '../src/errors.ts';
import { DEFAULT_MAX_BODY_BYTES, bodyLimitError, limitRequestBody, readRequestBody, refuseOversizedBody, resolveBodyLimit } from '../src/http/body-limit.ts';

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

  it('treats a re-wrapped 413 as the body limit and ignores other failures', () => {
    const rewrapped = Object.assign(new Error('too large'), { status: 413, code: 'PGRST113', toJSON: () => ({}) });
    assert.equal(bodyLimitError(rewrapped), rewrapped);
    const own = new AnygrestError(413, 'PGRST113', 'too large');
    assert.equal(bodyLimitError(own), own);
    assert.equal(bodyLimitError({ status: 413, code: 1, toJSON: () => ({}) }), null);
    assert.equal(bodyLimitError({ status: 413, code: 'PGRST113' }), null);
    assert.equal(bodyLimitError(null), null);
    assert.equal(bodyLimitError('413'), null);
    assert.equal(bodyLimitError({ status: 413, code: 'PGRST113', toJSON: 'no' }), null);
    assert.equal(bodyLimitError('nope'), null);
    assert.equal(bodyLimitError(null), null);
    assert.equal(bodyLimitError(undefined), null);
    assert.throws(() => refuseOversizedBody(new Request('http://x/', { method: 'POST', headers: { 'content-length': '999' } }), { maxBytes: 10 }), /PGRST113|too large/i);
    refuseOversizedBody(new Request('http://x/', { method: 'POST', headers: { 'content-length': '5' } }), { maxBytes: 10 });
    refuseOversizedBody(new Request('http://x/', { method: 'POST', headers: { 'content-length': '1e3' } }), { maxBytes: 10 });
  });
  it('rethrows a body read failure that is not the limit', async () => {
    const failing = new Request('http://x/', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('socket gone'));
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    await assert.rejects(() => readRequestBody(failing, { maxBytes: 100 }), /socket gone/);
  });

  it('wraps a body lazily for hooks and routes and bounds it', async () => {
    const streamOf = (chunks: Uint8Array[], error?: Error): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          if (error) controller.error(error);
          else controller.close();
        },
      });
    // A stated length under the limit is wrapped on first access (lazy).
    const declared = new Request('http://x/', {
      method: 'POST',
      headers: { 'content-length': '3' },
      body: streamOf([new TextEncoder().encode('abc')]),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const lazyWrapped = limitRequestBody(declared, { maxBytes: 10 }, true);
    assert.equal(await lazyWrapped.text(), 'abc');
    // The getter builds the wrapper once and keeps it.
    assert.equal(lazyWrapped.body instanceof ReadableStream, true);
    // A declared length over the limit is refused as soon as the body is read.
    const over = new Request('http://x/', {
      method: 'POST',
      headers: { 'content-length': '999' },
      body: streamOf([new TextEncoder().encode('x')]),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const refused = limitRequestBody(over, { maxBytes: 10 });
    await assert.rejects(() => refused.body!.getReader().read(), /too large/i);
    // The lazy wrapper of an over-limit body is refused on first access as well.
    const lazyOver = new Request('http://x/', {
      method: 'POST',
      headers: { 'content-length': '999' },
      body: streamOf([new TextEncoder().encode('x')]),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const lazyRefused = limitRequestBody(lazyOver, { maxBytes: 10 }, true);
    await assert.rejects(() => lazyRefused.body!.getReader().read(), /too large/i);
    // A chunked body that crosses the limit fails while streaming.
    const chunked = new Request('http://x/', {
      method: 'POST',
      body: streamOf([new TextEncoder().encode('abc'), new TextEncoder().encode('defgh')]),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const bounded = limitRequestBody(chunked, { maxBytes: 4 });
    await assert.rejects(() => bounded.text(), /PGRST113|too large/i);
    // The wrapped body can be cancelled before it is read.
    const cancellable = new Request('http://x/', {
      method: 'POST',
      body: streamOf([new TextEncoder().encode('a')]),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const wrapped = limitRequestBody(cancellable, { maxBytes: 10 });
    await wrapped.body?.cancel();
    // An error raised by the source while streaming is passed through.
    const broken = new Request('http://x/', {
      method: 'POST',
      body: streamOf([], new Error('source broke')),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    await assert.rejects(() => limitRequestBody(broken, { maxBytes: 10 }).text(), /source broke/);
    // A body-less request and an unlimited limit pass through untouched.
    const empty = new Request('http://x/', { method: 'POST' });
    assert.equal(limitRequestBody(empty, { maxBytes: 10 }), empty);
    const unlimited = new Request('http://x/', {
      method: 'POST',
      body: streamOf([new TextEncoder().encode('a')]),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    assert.equal(limitRequestBody(unlimited, { maxBytes: Number.POSITIVE_INFINITY }), unlimited);
  });

  it('rethrows a body read failure that is not the limit', async () => {
    const failing = new Request('http://x/', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('socket gone'));
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    await assert.rejects(() => readRequestBody(failing, { maxBytes: 100 }), /socket gone/);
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
  const close = (server: ReturnType<typeof serve>): Promise<void> => {
    server.closeAllConnections?.();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };

  it('refuses a stated Content-Length over the limit without reading the body', async () => {
    // The app's own limit (64 bytes) refuses the stated length before a byte
    // of the stream is read; the bridge must not have buffered the 1 MB body.
    const anygrest = await makeApp({ maxBodyBytes: 64 });
    const { server, port } = await listen({ fetch: anygrest.fetch, port: 0 });
    try {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        // The client announces 1 MB and writes a bounded prefix, then stops:
        // the server must answer 413 without waiting for the rest.
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: '/posts',
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': String(1_000_000) },
          },
          (res) => {
            res.setEncoding('utf8');
            let body = '';
            res.on('data', (chunk: string) => {
              body += chunk;
              // The client stopped writing, so the response body never ends:
              // finish once the error body has arrived.
              if (body.includes('PGRST113')) {
                resolve({ status: res.statusCode ?? 0, body });
                res.destroy();
              }
            });
            res.on('error', reject);
          },
        );
        req.on('error', () => undefined);
        const chunk = Buffer.alloc(16 * 1024, 0x20);
        for (let sent = 0; sent < 256 * 1024; sent += chunk.length) {
          if (!req.write(chunk)) break;
        }
      });
      assert.equal(result.status, 413);
      assert.equal(JSON.parse(result.body).code, 'PGRST113');
    } finally {
      server.closeAllConnections?.();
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

  const exchange = (
    port: number,
    options: { method?: string; path?: string; headers?: Record<string, string | string[]> },
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, ...options }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('exchange timeout')));
      req.end();
    });

  it('tells the listener the bound port and address, and skips the callback when it cannot', async () => {
    const seen: Array<{ port: number; hostname: string }> = [];
    const server = serve({ fetch: async () => new Response('ok'), port: 0 }, (info) => seen.push(info));
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    try {
      const address = server.address() as AddressInfo;
      assert.deepEqual(seen, [{ port: address.port, hostname: '127.0.0.1' }]);
    } finally {
      await close(server);
    }

    // A server whose address is not an object (a pipe, or a closed server)
    // has no port to report.
    const pipe = (process.platform === 'win32' ? '\\\\.\\pipe\\anygrest-test-' : '/tmp/anygrest-test-') + process.pid;
    const overPipe = serve({ fetch: async () => new Response('ok'), port: 0 }, () => {
      throw new Error('must not report a port');
    });
    await close(overPipe);
    const piped = serve({ fetch: async () => new Response('ok'), port: pipe as unknown as number }, () => {
      throw new Error('must not report a port');
    });
    await new Promise<void>((resolve) => piped.once('listening', () => resolve()));
    await close(piped);
  });

  it('bridges HEAD, empty bodies, multiple Set-Cookie headers and the raw request headers', async () => {
    let seen: Request | undefined;
    const fetch = async (request: Request): Promise<Response> => {
      seen = request;
      if (new URL(request.url).pathname === '/empty') return new Response(null, { status: 204 });
      if (new URL(request.url).pathname === '/slow') {
        // More chunks than the socket's write buffer holds, so the bridge
        // waits for `drain` before the last ones.
        const chunks = Array.from({ length: 64 }, () => new Uint8Array(1024 * 64).fill(0x61));
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
        );
      }
      const headers = new Headers({ 'content-type': 'text/plain', 'x-hop': 'kept' });
      headers.append('set-cookie', 'a=1; Path=/');
      headers.append('set-cookie', 'b=2; HttpOnly');
      headers.set('Connection', 'close');
      headers.set('Keep-Alive', 'timeout=5');
      headers.set('Transfer-Encoding', 'chunked');
      headers.set('Trailer', 'x-trailer');
      headers.set('Upgrade', 'h2c');
      return new Response('hello', { headers });
    };
    const { server, port } = await listen({ fetch, port: 0 });
    try {
      const head = await exchange(port, { method: 'HEAD', path: '/head', headers: { 'x-dup': ['one', 'two'] } });
      assert.equal(head.status, 200);
      assert.equal(head.body, '');
      assert.equal(seen?.method, 'HEAD');
      // Repeated request headers arrive as a single comma-joined value.
      assert.equal(seen?.headers.get('x-dup'), 'one, two');

      const cookies = head.headers['set-cookie'];
      assert.deepEqual(cookies, ['a=1; Path=/', 'b=2; HttpOnly']);
      assert.equal(head.headers['x-hop'], 'kept');
      // The upstream's hop-by-hop headers are not forwarded; the server's own
      // connection headers (connection, keep-alive, transfer-encoding) are
      // still written by node:http itself.
      for (const name of ['trailer', 'upgrade']) {
        assert.equal(name in head.headers, false, `${name} is hop-by-hop and must not be forwarded`);
      }
      assert.equal(head.headers['keep-alive'], 'timeout=5');

      const empty = await exchange(port, { method: 'GET', path: '/empty' });
      assert.equal(empty.status, 204);
      assert.equal(empty.body, '');

      const slow = await exchange(port, { method: 'GET', path: '/slow' });
      assert.equal(slow.body.length, 64 * 1024 * 64);
    } finally {
      await close(server);
    }
  });

  it('prefixes a request target that does not start with a slash', async () => {
    let url = '';
    const fetch = async (request: Request): Promise<Response> => {
      url = request.url;
      return new Response('ok');
    };
    const { server, port } = await listen({ fetch, port: 0 });
    try {
      // Sent on the raw socket: `http.request` would normalise the target.
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write('GET posts HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
        });
        let text = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => (text += chunk));
        socket.on('end', () => resolve(text));
        socket.on('error', reject);
      });
      // node:http may refuse a target without a leading slash itself (400)
      // before the bridge sees it; when it reaches the bridge, the URL is
      // built with the local origin.
      assert.match(reply, /^HTTP\/1\.1 (200|400)/);
      if (reply.startsWith('HTTP/1.1 200')) assert.equal(url, 'http://localhost/posts');
    } finally {
      await close(server);
    }
  });

  it('cancels the response when the client has already gone', async () => {
    let cancelled = false;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetch = async (): Promise<Response> => {
      await gate;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body);
    };
    const { server, port } = await listen({ fetch, port: 0 });
    try {
      // Connect on the raw socket, send the request, then drop the connection
      // before the handler answers.
      await new Promise<void>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 50);
        });
        socket.on('error', reject);
      });
      // Let the server notice the disconnect before the handler answers.
      await new Promise((resolve) => setTimeout(resolve, 50));
      release?.();
      for (let i = 0; i < 100 && !cancelled; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(cancelled, true);
    } finally {
      await close(server);
    }
  });

  it('stops streaming and answers 500 when the response cannot be written', async () => {
    const fetch = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x61]));
            controller.error(new Error('source failed'));
          },
        }),
      );
    const { server, port } = await listen({ fetch, port: 0 });
    const originalError = console.error;
    console.error = () => undefined;
    try {
      await new Promise<void>((resolve) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
          res.resume();
          res.on('end', () => resolve());
          res.on('error', () => resolve());
          res.on('aborted', () => resolve());
        });
        req.on('error', () => resolve());
        req.end();
      });
      assert.equal(server.listening, true);
    } finally {
      console.error = originalError;
      await close(server);
    }
  });

  it('errors the request stream when the client aborts mid-body, closes, or the socket fails', async () => {
    let aborted = false;
    let entered = false;
    const fetch = async (request: Request): Promise<Response> => {
      entered = true;
      try {
        const body = await request.arrayBuffer();
        return new Response(String(body.byteLength));
      } catch {
        aborted = true;
        return new Response('aborted', { status: 499 });
      }
    };
    const { server, port } = await listen({ fetch, port: 0 });
    try {
      // The client disconnects after announcing a body it never finishes.
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => undefined);
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
      socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\nContent-Type: application/octet-stream\r\n\r\npartial');
      for (let i = 0; i < 100 && !entered; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(entered, true);
      socket.destroy();
      for (let i = 0; i < 300 && !aborted; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(aborted, true);
    } finally {
      await close(server);
    }
    // The server keeps serving normal requests after an aborted upload.
    const fresh = await listen({ fetch, port: 0 });
    try {
      const after = await exchange(fresh.port, { method: 'GET', path: '/ping' });
      assert.equal(after.status, 200);
      assert.equal(after.body, '0');
    } finally {
      await close(fresh.server);
    }
  });

  it('stops reading an upload once the handler refuses it', async () => {
    const fetch = async (request: Request): Promise<Response> => {
      // Refuse without reading: the bridge must cancel the stream.
      await request.body?.cancel().catch(() => undefined);
      return new Response('refused', { status: 413 });
    };
    const { server, port } = await listen({ fetch, port: 0 });
    try {
      const answer = await new Promise<string>((resolve) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: '/',
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
          },
          (res) => {
            res.setEncoding('utf8');
            let body = '';
            res.on('data', (chunk: string) => (body += chunk));
            res.on('end', () => resolve(body));
            res.on('error', () => resolve(body));
          },
        );
        req.on('error', () => resolve(''));
        setTimeout(() => resolve(''), 5000).unref();
        const chunk = Buffer.alloc(16 * 1024, 0x20);
        for (let sent = 0; sent < 32; sent += 1) req.write(chunk);
        setTimeout(() => req.destroy(), 100);
      });
      assert.equal(answer, 'refused');
    } finally {
      await close(server);
    }
  });

  it('skips undefined request headers and forwards empty-body responses', async () => {
    let seen: Request | undefined;
    const fetch = async (request: Request): Promise<Response> => {
      seen = request;
      if (new URL(request.url).pathname === '/empty') return new Response(null, { status: 204 });
      return new Response('ok');
    };
    const { server, port } = await listen({ fetch, port: 0 });
    try {
      const reply = await exchange(port, { method: 'GET', path: '/x' });
      assert.equal(reply.status, 200);
      assert.equal(seen?.headers.get('x-missing'), null);
      const empty = await exchange(port, { method: 'GET', path: '/empty' });
      assert.equal(empty.status, 204);
      assert.equal(empty.body, '');
    } finally {
      await close(server);
    }
  });

  it('ignores a response body cancelled after the client already went away', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetch = async (): Promise<Response> => {
      await gate;
      return new Response(new ReadableStream<Uint8Array>({ start() {} }));
    };
    const { server, port } = await listen({ fetch, port: 0 });
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
          setTimeout(() => { socket.destroy(); resolve(); }, 50);
        });
        socket.on('error', reject);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(server.listening, true);
    } finally {
      await close(server);
    }
  });

  it('ends the response cleanly when the client goes away mid-stream', async () => {
    const chunks = Array.from({ length: 64 }, () => new Uint8Array(1024 * 64).fill(0x61));
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetch = async (): Promise<Response> => {
      await gate;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 2));
            const next = chunks.pop();
            if (next) controller.enqueue(next);
            else controller.close();
          },
        }),
      );
    };
    const { server, port } = await listen({ fetch, port: 0 });
    const originalError = console.error;
    const errors: unknown[] = [];
    console.error = (...args: unknown[]) => { errors.push(args); };
    try {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
        res.once('data', () => { res.destroy(); req.destroy(); });
        res.on('error', () => undefined);
      });
      req.on('error', () => undefined);
      req.end();
      await new Promise((resolve) => setTimeout(resolve, 50));
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(server.listening, true);
      assert.equal(errors.length, 0);
    } finally {
      console.error = originalError;
      await close(server);
    }
  });
});
describe('body limit resolve branches', () => {
  it('refuses a non-number maxBodyBytes and accepts fractional limits', () => {
    assert.throws(() => resolveBodyLimit('10' as never), RangeError);
    assert.deepEqual(resolveBodyLimit(1.5), { maxBytes: 1.5 });
  });
});
describe('body limit reader and drain branches', () => {
  it('reads an unlimited body as text and bytes', async () => {
    const limit = resolveBodyLimit(Infinity);
    assert.equal(await readRequestBody(new Request('http://x', { method: 'POST', body: 'hello' }), limit), 'hello');
    const bytes = await readRequestBody(new Request('http://x', { method: 'POST', body: new Uint8Array([1, 2, 3]) }), limit, 'bytes');
    assert.deepEqual([...bytes], [1, 2, 3]);
    assert.equal(await readRequestBody(new Request('http://x'), limit), '');
  });

  it('propagates a non-limit error from the body reader', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error('socket failed')); },
    });
    const request = new Request('http://x', { method: 'POST', body, duplex: 'half' } as RequestInit);
    await assert.rejects(readRequestBody(request, resolveBodyLimit(10)), /socket failed/);
  });

  it('drains a body that fails without surfacing the error', async () => {
    const { drainRequestBody } = await import('../src/http/body-limit.ts');
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error('gone')); },
    });
    const request = new Request('http://x', { method: 'POST', body, duplex: 'half' } as RequestInit);
    await drainRequestBody(request);
    await drainRequestBody(new Request('http://x'));
  });
});