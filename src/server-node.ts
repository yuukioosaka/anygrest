/**
 * The Node HTTP server anygrest ships with (`npm start`, `./server`): a small
 * bridge from `node:http` to the web `Request`/`Response` the handler speaks,
 * so serving anygrest needs no third-party HTTP framework.
 *
 * The whole request body is read before the handler runs (anygrest's body
 * limit reads it anyway), the `Response` is streamed back, and the connection
 * is kept alive.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What `serve` accepts: the handler plus where to listen. */
export interface ServeOptions {
  /** The handler: `anygrest.fetch` or any `(Request) => Promise<Response>`. */
  fetch: (request: Request) => Response | Promise<Response>;
  /** Listen port (`0` picks a free one). Default `3000`. */
  port?: number;
  /** Bind address. Default all interfaces (`0.0.0.0` / `::`). */
  hostname?: string;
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
  const { fetch, port = 3000, hostname } = options;
  const server = createServer((req, res) => {
    void handle(req, res, fetch);
  }) as ServeServer;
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
    const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`;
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
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
    const request = new Request(url, {
      method,
      headers,
      ...(body !== undefined ? { body: body as unknown as BodyInit } : {}),
    });
    const response = await fetch(request);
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
    const buffer = Buffer.from(await response.arrayBuffer());
    res.end(buffer);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    }
    res.end(`Internal Server Error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
