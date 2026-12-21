/**
 * The Node HTTP server anygrest ships with (`npm start`, `./server`): a small
 * bridge from `node:http` to the web `Request`/`Response` the handler speaks,
 * so serving anygrest needs no third-party HTTP framework.
 *
 * The request body is streamed to the handler as it arrives (the handler
 * enforces anygrest's `maxBodyBytes` limit on the stream, so an oversized
 * upload is refused with `413 PGRST113` without ever being held in memory as
 * a whole), the `Response` is streamed back, and the connection is kept alive.
 * The URL is built on a fixed local origin — the `Host` header is untrusted
 * input and never becomes part of it. Errors from the handler are answered
 * with an opaque `500` (no message, no stack) and logged to the console.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createAnygrest } from './app.js';
import { clientFromUrl, connectDatabase, type DatabaseConfig } from './db/knex.js';
import { createSqliteKnex } from './db/sqlite.js';
import { seedDemo } from './demo.js';

/** What `serve` accepts: the handler plus where to listen. */
export interface ServeOptions {
  /** The handler: `anygrest.fetch` or any `(Request) => Promise<Response>`. */
  fetch: (request: Request) => Response | Promise<Response>;
  /** Listen port (`0` picks a free one). Default `3000`. */
  port?: number;
  /** Bind address. Default `127.0.0.1` (loopback only); pass `'0.0.0.0'` to expose it. */
  hostname?: string;
  /** Time allowed to receive the request headers, in ms. Default `15000`; `0` disables it. */
  headersTimeout?: number;
  /** Time allowed to receive the whole request, in ms. Default `300000`; `0` disables it. */
  requestTimeout?: number;
}

/** Called once the server listens, with the bound port. */
export type ServeListener = (info: { port: number; hostname: string }) => void;

/** The server `serve` returns: a `node:http` server with its address typed. */
export type ServeServer = Server & { address(): AddressInfo | null };

/**
 * Serves a fetch handler over Node's `node:http`.
 *
 * ```ts
 * import { serve } from 'anygrest/server';
 * import { createAnygrest } from 'anygrest';
 *
 * const anygrest = await createAnygrest(database);
 * serve({ fetch: anygrest.fetch, port: 3000 });
 * ```
 */
export function serve(options: ServeOptions, listener?: ServeListener): ServeServer {
  const { fetch, port = 3000, hostname = '127.0.0.1', headersTimeout = DEFAULT_HEADERS_TIMEOUT, requestTimeout = DEFAULT_REQUEST_TIMEOUT } = options;
  const server = createServer((req, res) => {
    void handle(req, res, fetch);
  }) as ServeServer;
  server.headersTimeout = headersTimeout;
  server.requestTimeout = requestTimeout;
  if (listener) {
    server.once('listening', () => {
      const address = server.address();
      if (address !== null && typeof address !== 'string') {
        listener({ port: address.port, hostname: address.address });
      }
    });
  }
  server.listen(port, hostname);
  return server;
}

const DEFAULT_HEADERS_TIMEOUT = 15_000;
const DEFAULT_REQUEST_TIMEOUT = 300_000;
/** The origin every bridged request is built on; `Host` is never trusted for it. */
const LOCAL_ORIGIN = 'http://localhost';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  fetch: (request: Request) => Response | Promise<Response>,
): Promise<void> {
  try {
    const method = (req.method ?? 'GET').toUpperCase();
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      } else {
        headers.set(name, value);
      }
    }
    // The path is forwarded as written; the origin is fixed so a forged `Host`
    // header cannot shape the `Request.url` the handler parses.
    const rawUrl = req.url ?? '/';
    const path = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const request = new Request(`${LOCAL_ORIGIN}${path}`, {
      method,
      headers,
      ...(hasBody ? { body: toWebStream(req, res), duplex: 'half' } : {}),
    } as RequestInit & { duplex?: 'half' });
    const response = await fetch(request);
    if (res.destroyed) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    const responseHeaders: Record<string, string | string[]> = {};
    response.headers.forEach((value, name) => {
      if (HOP_BY_HOP.has(name.toLowerCase())) return;
      responseHeaders[name] = value;
    });
    // Multiple `Set-Cookie` headers survive only through the raw list.
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length > 0) responseHeaders['set-cookie'] = cookies;
    res.writeHead(response.status, response.statusText, responseHeaders);
    if (method === 'HEAD' || response.body === null) {
      res.end();
      return;
    }
    // Stream the body back chunk by chunk instead of materialising it.
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined || value.byteLength === 0) continue;
        if (res.destroyed) break;
        if (!res.write(value)) {
          await new Promise<void>((resolveDrain) => {
            const done = (): void => {
              res.off('drain', done);
              res.off('close', done);
              resolveDrain();
            };
            res.once('drain', done);
            res.once('close', done);
          });
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      if (!res.writableEnded) res.end();
    }
  } catch {
    // Never echo `error.message` to the client: it can carry SQL, paths or
    // stack details. Log it server-side and answer an opaque 500.
    console.error('anygrest: request failed');
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded) res.end('Internal Server Error');
  }
}

/**
 * The request body as a web `ReadableStream`, fed by the `node:http` request.
 * Nothing is buffered here: the handler reads (or refuses) the stream itself.
 * A client that disconnects mid-body errors the stream; an oversized body is
 * answered by the handler's own limit and the rest of the upload is discarded.
 */
function toWebStream(req: IncomingMessage, res: ServerResponse): ReadableStream<Uint8Array> {
  let onData: ((chunk: Buffer) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  let onClose: (() => void) | undefined;
  let closed = false;
  const detach = (): void => {
    if (closed) return;
    closed = true;
    if (onData !== undefined) req.off('data', onData);
    if (onEnd !== undefined) req.off('end', onEnd);
    if (onError !== undefined) req.off('error', onError);
    if (onClose !== undefined) req.off('close', onClose);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (chunk: Buffer): void => {
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          // The stream was cancelled or errored by the handler: stop reading.
          detach();
          req.pause();
          return;
        }
        if (controller.desiredSize !== null && controller.desiredSize <= 0) req.pause();
      };
      onEnd = (): void => {
        detach();
        try {
          controller.close();
        } catch {
          // Already closed or errored.
        }
      };
      onError = (error: Error): void => {
        detach();
        try {
          controller.error(error);
        } catch {
          // Already closed or errored.
        }
      };
      onClose = (): void => {
        // The connection went away before the body ended.
        detach();
        try {
          controller.error(new Error('request aborted'));
        } catch {
          // Already closed or errored.
        }
      };
      req.on('data', onData);
      req.once('end', onEnd);
      req.once('error', onError);
      res.once('close', onClose);
    },
    pull() {
      if (!closed) req.resume();
    },
    cancel() {
      detach();
      // The handler refused the body (e.g. 413): stop reading the rest of the
      // upload instead of draining an unbounded stream.
      req.pause();
      // An unread body makes the connection unusable for keep-alive, so the
      // response ends the connection rather than letting the next request
      // inherit the rest of this upload.
      res.setHeader('connection', 'close');
    },
  });
}

// Run directly (`npm start` / `npm run dev` / `node dist/src/server-node.js`):
// serve the database the environment names, with every option parsed strictly.
// A package user who only installs `anygrest` has this file and not the
// repository's Docker launcher (`docker/server.ts`).
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { parsePort, parseServerOptions } = await import('../docker/server-env.js');
  // Every setting is parsed strictly before anything connects: a malformed value
  // throws here (a `RangeError` naming the variable) and the process exits 1
  // with that message instead of starting with a silently wrong limit.
  const port = parsePort(process.env.PORT);
  const options = parseServerOptions(process.env);
  const databaseUrl = process.env.DATABASE_URL;

  function resolveDatabase(): ReturnType<typeof connectDatabase> {
    if (!databaseUrl || databaseUrl.startsWith('sqlite:')) {
      const filename = databaseUrl?.replace(/^sqlite:(\/\/)?/, '') || process.env.SQLITE_FILE || ':memory:';
      return { knex: createSqliteKnex(filename), dialect: 'sqlite' };
    }
    const client = clientFromUrl(databaseUrl);
    if (client !== undefined) {
      const config: DatabaseConfig = { client, connection: databaseUrl };
      return connectDatabase(config);
    }
    throw new Error(
      `Unsupported DATABASE_URL '${databaseUrl}'. Use sqlite:./file.db, postgres://..., cockroachdb://..., mysql://..., mariadb://..., sqlserver://... or oracle://...`,
    );
  }

  const database = resolveDatabase();
  const isMemorySqlite = database.dialect === 'sqlite' && (!databaseUrl || databaseUrl === ':memory:');

  if (isMemorySqlite) {
    await seedDemo(database.knex);
  }

  const anygrest = await createAnygrest(database, options);

  serve({ fetch: anygrest.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' }, (info) => {
    console.log(`anygrest listening on http://localhost:${info.port} (${database.dialect})`);
    if (isMemorySqlite) {
      console.log('Seeded demo data: tables users, posts, comments');
      console.log('Try: curl "http://localhost:' + info.port + '/posts?select=id,title,users(name),comments(body)"');
    }
  });
}
