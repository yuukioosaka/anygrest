/**
 * Lifecycle hooks and custom routes: an anygrest extension with no PostgREST
 * counterpart (`db-pre-request` is a database-side SQL hook only).
 *
 * Hooks are plain async functions the host provides; the app awaits them at
 * fixed points of a request, in one documented order:
 *
 *   beforeRequest -> (JWT / profile / route / parse) -> beforeRead
 *   -> beforeWrite / afterRead -> afterWrite -> afterResponse
 *
 * A hook that throws aborts the request with that error (an `AnygrestError`
 * keeps its status and code, a thrown `Response` is answered as is), so
 * validation, rate limiting and masking need no database triggers.
 * `afterResponse` is the exception: it observes the finished response and
 * cannot replace it.
 */
import type { Claims } from './auth/jwt.js';
import type { DbHandle, Dialect } from './db/knex.js';
import type { SchemaCache } from './db/schema.js';
import { AnygrestError } from './errors.js';
import type { QueryAST } from './query/ast.js';
import type { HookFilter } from './query/hook-filters.js';

export type { HookFilter };

/** The row shape hooks and custom routes pass around. */
export type Row = Record<string, unknown>;

/**
 * What a table write carries into `beforeWrite` and back out: the rows of an
 * insert/replace/upsert (`rows`) or the patch of an update (`patch`). A hook
 * may replace either; the statement then runs with what it returned.
 */
export interface WritePayload {
  op: 'insert' | 'update' | 'upsert' | 'replace' | 'delete';
  /** The rows an insert/upsert/replace writes. */
  rows?: Row[];
  /** The columns an update sets. */
  patch?: Row;
}

/**
 * What every hook receives: the request being served and what anygrest has
 * learned about it by the time the hook runs.
 *
 * `database` is the request's transaction (`DbHandle`, carrying the request
 * role and context): a hook that writes through it is committed or rolled
 * back together with the request itself. `query`/`body` are only present for
 * hooks that run after the request was parsed.
 */
export interface HookContext {
  /** The incoming `Request`. */
  request: Request;
  /** Upper-case HTTP method (`GET`, `POST`, ...). */
  method: string;
  /** The path the router matched, without the path prefix (`/posts`, `/rpc/f`). */
  path: string;
  /** The table or routine name the path addressed, when there is one. */
  resource?: string;
  /** `table` for `/<table>`, `rpc` for `/rpc/<name>`, `root` for `/`. */
  kind?: 'table' | 'rpc' | 'root' | 'route';
  /** The schema served for this request (after `Accept-Profile`/`Content-Profile`). */
  schema?: string;
  /** The verified JWT claims, when the request carried a token. */
  claims?: Claims;
  /** The role the request's transaction runs as (`claims.role` or the anonymous role). */
  role?: string;
  /** The request's transaction; the same handle the read/write uses. */
  database: DbHandle;
  /** The schema cache of the served schema. */
  schemaCache?: SchemaCache;
  /**
   * Parsed `select`/filter query of a table request, when the hook runs after
   * parsing. For `beforeRead` it is the `QueryAST` the read or write will
   * run (`filters`, `select`, `orders`, ...); `afterRead` and `afterWrite` see
   * the same object after the read/write.
   */
  query?: unknown;
  /** The JSON body of a write or routine call, when the hook runs after parsing. */
  body?: unknown;
}

/** The hook map accepted by `AnygrestOptions.hooks`. */
export interface Hooks {
  /**
   * Runs before authentication, before the route is planned and before the
   * transaction opens. Return a `Response` to short-circuit (e.g. 401/429), or
   * throw to refuse. `context.database` is the un-transacted connection.
   */
  beforeRequest?: (context: HookContext) => void | Response | Promise<void | Response>;
  /**
   * Runs on a table request (read or write) after the query was parsed and
   * the JWT verified, before the statement runs. `context.query` is the
   * parsed `QueryAST`; return filters to AND onto its `WHERE` clause (and the
   * filters of the write, e.g. `{ column: 'sales_rep', value: 'eq.' + sub }`).
   * They go through the request's filter grammar and are validated against the
   * schema cache (`PGRST100`/`PGRST204`), so `count`, `limit`/`offset`,
   * embeds and `PATCH`/`DELETE` row selection all see them. Return nothing to
   * leave the query as it was; throw to refuse the request.
   */
  beforeRead?: (context: HookContext, query: QueryAST) => void | HookFilter[] | Promise<void | HookFilter[]>;
  /**
   * Runs on a table read inside the request's transaction, after the rows
   * were fetched and before the response is rendered. Return the rows to
   * serve (filter, mask, add computed fields); a thrown error aborts the read.
   */
  afterRead?: (context: HookContext, rows: Row[]) => Row[] | Promise<Row[]>;
  /**
   * Runs on a table write (insert/update/upsert/delete) inside the request's
   * transaction, before the statement runs, with the parsed payload. Return
   * the payload to write; throw to reject (e.g. a validation `AnygrestError`).
   */
  beforeWrite?: (context: HookContext, payload: WritePayload) => WritePayload | Promise<WritePayload>;
  /**
   * Runs on a table write after the statement ran, inside the same
   * transaction, with the written rows. Return the rows to serve.
   */
  afterWrite?: (context: HookContext, rows: Row[]) => Row[] | Promise<Row[]>;
  /**
   * Runs on the finished response (including errors) before it is handed
   * back. Return the `Response` to send; this cannot throw — an exception is
   * ignored and the original response is sent.
   */
  afterResponse?: (context: HookContext, response: Response) => Response | Promise<Response>;
}

/**
 * A custom route handler: anygrest extension endpoints served beside the
 * generated REST API, under the same `pathPrefix`, with the same CORS,
 * `Vary`, `Content-Profile`, JWT and error handling.
 *
 * The route's database handle is the request's transaction, so writes through
 * it roll back with a failed request.
 */
export type RouteHandler = (context: HookRouteContext) => Response | Promise<Response>;

/** What a custom route receives. */
export interface HookRouteContext extends HookContext {
  /** The path parameters named in the route pattern (`/custom/:id` -> `{ id }`). */
  params: Record<string, string>;
  /** The URL's query string. */
  search: URLSearchParams;
}

/**
 * One custom route: `'GET /custom/search'`, `'POST /tags/:id'`, ... The method
 * is any HTTP method (or `*`); a request with another method on the same path
 * is not matched.
 */
export type Routes = Record<string, RouteHandler>;

/** The `routes` option after parsing: method and segments split. */
export interface CompiledRoute {
  method: string;
  segments: string[];
  handler: RouteHandler;
}

/** Parses `'GET /custom/search'` into method and path segments. */
function parseRouteKey(key: string): { method: string; segments: string[] } | null {
  const trimmed = key.trim();
  const match = /^(\*|[A-Za-z]+)\s+(\/.*)$/.exec(trimmed);
  if (!match) return null;
  const method = (match[1] ?? '').toUpperCase();
  const path = (match[2] ?? '/').replace(/\/+$/, '') || '/';
  const segments = path === '/' ? [] : path.slice(1).split('/').filter((segment) => segment !== '');
  return { method, segments };
}

/** Compiles the `routes` map into matchable entries, in declaration order. */
export function compileRoutes(routes: Routes | undefined): CompiledRoute[] {
  const compiled: CompiledRoute[] = [];
  for (const [key, handler] of Object.entries(routes ?? {})) {
    const parsed = parseRouteKey(key);
    if (!parsed) {
      throw new Error(`anygrest: routes: '${key}' is not '<METHOD> <path>' (e.g. 'GET /custom/search')`);
    }
    compiled.push({ method: parsed.method, segments: parsed.segments, handler });
  }
  return compiled;
}

/**
 * Matches a request against the compiled routes. A pattern segment starting
 * with `:` captures the request segment into `params`. `HEAD` matches a `GET`
 * route (the caller turns its body into a head-only response).
 */
export function matchRoute(
  routes: readonly CompiledRoute[],
  method: string,
  path: string,
): { route: CompiledRoute; params: Record<string, string> } | null {
  const segments = path === '/' ? [] : path.slice(1).split('/').filter((segment) => segment !== '');
  const wanted = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  for (const route of routes) {
    if (route.method !== '*' && route.method !== wanted) continue;
    if (route.segments.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < route.segments.length; i++) {
      const pattern = route.segments[i]!;
      const actual = segments[i]!;
      if (pattern.startsWith(':')) {
        params[pattern.slice(1)] = actual;
      } else if (pattern !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params };
  }
  return null;
}

/**
 * An error a hook throws to refuse the request: the body carries `code` as
 * written (any string, not only a PostgREST code — `PGRST` codes and 5-character
 * SQLSTATEs are the ones PostgREST itself raises), with `status`, `message`,
 * `details` and `hint` like any other error response.
 */
export function hookError(
  status: number,
  code: string,
  message: string,
  details: string | null = null,
  hint: string | null = null,
): AnygrestError {
  const error = new AnygrestError(status, code, message, details, hint);
  error.customCode = code;
  return error;
}

/** `true` when the thrown value is a `Response` a hook chose to answer with. */
export function isResponse(value: unknown): value is Response {
  return value instanceof Response;
}

/** The error type a hook may throw to abort with a PostgREST-shaped error. */
export type HookAbort = AnygrestError;

/** The dialect a hook's `database` handle runs on, for hosts that build SQL. */
export type HookDialect = Dialect;
