/**
 * A `Request` → `Response` handler, i.e. the shape every framework ultimately
 * needs. Anygrest exposes this as `anygrest.app.fetch` (and `anygrest.fetch`).
 */
export type FetchHandler = (request: Request) => Response | Promise<Response>;

export interface MountOptions {
  /** URL prefix the handler is mounted on, e.g. `/api/anygrest`. */
  prefix?: string;
  /** Rewrite the request URL so the app sees its own root routes (`/posts`). */
  stripPrefix?: boolean;
}

/**
 * The app routes match from the root, so when it is mounted below a prefix
 * (Next.js route handlers, Express `server.use('/api', ...)`, a Hono
 * `app.all('/api/*')`, …) the prefix has to be removed from the URL before
 * dispatching.
 */
export function rebaseRequest(request: Request, options: MountOptions = {}): Request {
  const { prefix = '', stripPrefix = true } = options;
  if (!stripPrefix || prefix === '') return request;

  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix)) return request;

  const inner = new URL(url.pathname.slice(prefix.length) || '/', url.origin);
  inner.search = url.search;
  return new Request(inner, request);
}

/** Wraps a fetch handler so it can be mounted under `prefix`. */
export function mountAt(handler: FetchHandler, options: MountOptions = {}): FetchHandler {
  return (request) => handler(rebaseRequest(request, options));
}

/** Lazily creates a single app instance per process (connections are expensive). */
export function singleton<T>(factory: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => (promise ??= factory());
}
