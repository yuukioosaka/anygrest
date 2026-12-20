/**
 * A `Request` → `Response` handler, i.e. the shape every framework ultimately
 * needs. Anygrest exposes this as `anygrest.app.fetch` (and `anygrest.fetch`).
 */
export type FetchHandler = (request: Request) => Response | Promise<Response>;

export interface MountOptions {
  /** URL prefix the handler is mounted on, e.g. `/rest/v1`. */
  prefix?: string;
  /** Rewrite the request URL so the app sees its own root routes (`/posts`). */
  stripPrefix?: boolean;
}

/**
 * When the app itself owns the prefix, `pathPrefix: ['rest', 'v1']` is the
 * simpler way (see `createAnygrest`): the routes sit under the prefix and the
 * request is passed through untouched. This helper is for the other case, where
 * a framework already routed the request under a prefix the app does not know
 * about (a catch-all mounted at `/api`, a proxy that adds a base path, …): the
 * prefix is removed from the URL before dispatching.
 */
export function rebaseRequest(request: Request, options: MountOptions = {}): Request {
  const { prefix = '', stripPrefix = true } = options;
  if (!stripPrefix || prefix === '') return request;

  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix)) return request;
  const rest = url.pathname.slice(prefix.length);
  if (rest !== '' && !rest.startsWith('/')) return request;
  url.pathname = rest || '/';
  return new Request(url, request);
}

/** Wraps a fetch handler so it accepts requests mounted under `prefix`. */
export function mountAt(handler: FetchHandler, options: MountOptions = {}): FetchHandler {
  return (request) => handler(rebaseRequest(request, options));
}

/** Lazily creates a single app instance per process (connections are expensive). */
export function singleton<T>(factory: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => (promise ??= factory());
}
