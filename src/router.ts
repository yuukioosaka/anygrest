/**
 * The router: three routes and two middleware, with no dependencies.
 *
 * It reproduces what Hono's `use('*')`, `on([…], '/:table')`, `all('/rpc/:name')`
 * and `get('/')` gave the app, in the same order:
 *
 * 1. the middleware that learns the dialect, profile and claims — a rejection
 *    there is final (401 before routing) — then finishes the response (`Vary`,
 *    CORS, `Content-Profile`).
 * 2. the CORS preflight short-circuit, before any route (so `OPTIONS` never
 *    401s or 404s).
 * 3. `/<table>` for the table methods.
 * 4. `/rpc/<name>` for every method, so an unsupported one reaches the routine
 *    handler and answers `405 PGRST101` instead of a 404.
 * 5. `/` for the OpenAPI document, unless `options.openapi === false`.
 * 6. otherwise `PGRST125`.
 *
 * Two different paths are in play and must not be conflated. Routing matches on
 * `decodedRoutePath(request)`, which is Hono's own text (`decodeURI` applied to
 * the raw path, `%2F` kept escaped, a malformed `%` kept as written); the table
 * and routine names are read from `requestPathSegments` by the caller, which
 * splits the raw path *before* decoding it.
 */
/**
 * The request being routed, with room for the state the middleware hooks pass
 * along. `response` is the response a middleware set itself, which is final.
 */
export interface RouterRequest {
  request: Request;
  response?: Response;
}

/** The paths a decoded route path is split into: `''` and `'/'` have none. */
function routeSegments(path: string): string[] {
  const trimmed = path.startsWith('/') ? path.slice(1) : path;
  return trimmed === '' ? [] : trimmed.split('/');
}

/**
 * The sub-path of a request under a configured prefix, or `null` when the
 * request is not under it. `/rest/v1/posts` under `['rest', 'v1']` is `/posts`.
 *
 * A client that is handed a bare origin and appends its own prefix needs this:
 * `supabase-js` builds its REST URL as `new URL('rest/v1', baseUrl)`, so it
 * asks for `/rest/v1/posts` no matter what origin it was given.
 */
export function stripRoutePrefix(path: string, prefix: string[]): string | null {
  if (prefix.length === 0) return path;
  const segments = routeSegments(path);
  if (segments.length < prefix.length) return null;
  for (let i = 0; i < prefix.length; i++) {
    if (segments[i] !== prefix[i]) return null;
  }
  const rest = segments.slice(prefix.length).join('/');
  return rest === '' ? '/' : `/${rest}`;
}

/**
 * `decodeURI` applied the way Hono applies it: `%25` stays escaped so a
 * later decoding of a parameter cannot turn `%2525` back into `%25`, and a
 * malformed escape is kept as written instead of throwing.
 */
function decodeRouteUri(raw: string): string {
  if (!raw.includes('%')) return raw;
  const preserved = raw.includes('%25') ? raw.replace(/%25/g, '%2525') : raw;
  try {
    return decodeURI(preserved);
  } catch {
    const escaped = raw.replace(/%(?![0-9A-Fa-f]{2})/g, '%25');
    try {
      return decodeURI(escaped.includes('%25') ? escaped.replace(/%25/g, '%2525') : escaped);
    } catch {
      return escaped;
    }
  }
}

/** The path routes match on: the raw path of the request, decoded like Hono's `getPath`. */
export function decodedRoutePath(request: Request): string {
  const url = request.url;
  const start = url.charCodeAt(0) === 47 ? 0 : url.indexOf('/', url.indexOf(':') + 4);
  const end = url.slice(start).search(/[?#]/);
  return decodeRouteUri(end === -1 ? url.slice(start) : url.slice(start, start + end));
}

/**
 * `Request` → `Response`, the shape every host ultimately needs. `app.fetch` and
 * `anygrest.fetch` are this.
 */
export type RequestListener = (request: Request) => Promise<Response>;

/** The methods `/<table>` answers (`app.on([…], '/:table')`). */
const TABLE_METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']);

/** `HEAD` is the body-less form of `GET`; every other method stands alone. */
function routeMethod(method: string): string {
  return method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
}

function headOnly(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(null, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Builds the `fetch` of the app. `c` carries the request and whatever state the
 * middleware hooks put on it; the route handlers are handed the `Request`.
 */
export function createFetch(call: RouterCall): (c: RouterRequest) => Promise<Response> {
  return async (c: RouterRequest): Promise<Response> => {
    try {
      // Middleware 1: dialect, profile, `authenticate`, claims. A response here
      // (a refused `authenticate`) is final, as `return errorResponse(...)` was
      // in a Hono `use('*')` — and, like every response, it is finished.
      if (!(await call.before(c))) return await call.finish(c, c.response!);
      // Every response of a request that got past the first middleware carries
      // the CORS policy, `Vary` and — when negotiated — `Content-Profile`. As
      // Hono's `c.res` write-back did, this also finishes the `PGRST125` an
      // empty route would have answered, because any response replaces it.
      return await call.finish(c, await route(c, call));
    } catch (error) {
      // A response the middleware already set is final, an error is mapped.
      // An error never reaches `Response.actionResponse`, so it reports no
      // `response` phase (`ServerTimingSpec.hs:157-164`).
      return await call.finish(c, c.response ?? call.error(c, error), { failed: true });
    }
  };
}

async function route(c: RouterRequest, call: RouterCall): Promise<Response> {
  const method = c.request.method.toUpperCase();
  const own = decodedRoutePath(c.request);
  // A request that does not sit under the prefix is not routed at all: it is
  // not the path of this app, and `null` must not collapse into the root.
  const path = call.pathPrefix.length === 0 ? own : stripRoutePrefix(own, call.pathPrefix);
  if (path === null) return call.notFound(c);

  // Middleware 2: a CORS preflight is answered before any route, so it never
  // 401s or 404s.
  const preflight = await call.preflight(c);
  if (preflight) return preflight;

  // Custom routes (`options.routes`, an anygrest extension) are matched before
  // the generated ones, so a host can extend the API without shadowing.
  if (call.route) {
    const custom = await call.route(c, path);
    if (custom) return custom;
  }

  const segments = routeSegments(path);

  if (segments.length === 1 && TABLE_METHODS.has(method)) {
    return call.table(c);
  }

  if (segments.length === 2 && segments[0] === 'rpc') {
    return call.rpc(c);
  }

  if (segments.length === 0 && routeMethod(method) === 'GET' && call.openapi) {
    const response = await call.root(c);
    return method === 'HEAD' ? headOnly(response) : response;
  }

  // `OPTIONS /` is the schema's info response (`Plan.hs:198` `ActSchemaInfo`
  // → `Response.hs:234`), so it is served with the document enabled or not.
  if (segments.length === 0 && method === 'OPTIONS') {
    return call.rootInfo(c);
  }

  return call.notFound(c);
}

/** What the router needs from the app. */
interface RouterCall {
  /** The `use('*')` that learns the request; `false` when it answered a 401. */
  before: (c: RouterRequest) => Promise<boolean>;
  /** The `use('*')` that answers a CORS preflight; `null` for any other request. */
  preflight: (c: RouterRequest) => Promise<Response | null>;
  /** Custom routes (`options.routes`): `null` when no route matches, so routing continues. */
  route?: (c: RouterRequest, path: string) => Promise<Response | null>;
  table: (c: RouterRequest) => Promise<Response>;
  rpc: (c: RouterRequest) => Promise<Response>;
  root: (c: RouterRequest) => Response | Promise<Response>;
  /** `OPTIONS /`: the schema's info response. */
  rootInfo: (c: RouterRequest) => Response;
  openapi: boolean;
  /** Path segments every route sits under (`['rest', 'v1']`), empty by default. */
  pathPrefix: string[];
  notFound: (c: RouterRequest) => Response;
  error: (c: RouterRequest, error: unknown) => Response;
  finish: (c: RouterRequest, response: Response, path?: { failed?: boolean }) => Response | Promise<Response>;
}
