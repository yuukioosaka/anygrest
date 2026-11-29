import type { SchemaCache } from '../db/schema.js';
import { AnygrestError } from '../errors.js';

/**
 * HTTP protocol layer: CORS, `Vary`, `Allow`/`OPTIONS`, and the
 * `Range` / `Content-Range` / 206 / 416 paging of reads (PostgREST v12).
 *
 * Every response leaving `createAnygrest` — success, error or 404 — goes
 * through {@link finish}, the equivalent of PostgREST's `Cors.hs` middleware
 * plus the `Vary` header added by `App.hs:281`.
 */

/** PostgREST `server-cors-allowed-origins`; `[]` allows any origin (`*`). */
export interface CorsOptions {
  /** Origins allowed to read responses. `[]` (default) allows any origin. */
  allowedOrigins?: string[];
  /** `Access-Control-Max-Age` in seconds. Default: 86400 (`Cors.hs`). */
  maxAge?: number;
}

export interface ProtocolOptions {
  cors?: CorsOptions;
  /** The schema this instance serves (`Content-Profile` on every response). */
  schemaName: string;
}

/** PostgREST `corsMethods` (`Cors.hs`). */
const CORS_METHODS = 'GET, POST, PATCH, PUT, DELETE, OPTIONS, HEAD';
/** PostgREST `corsRequestHeaders` prepended to the requested headers (`Cors.hs`). */
const CORS_REQUEST_HEADERS = ['Authorization', 'Accept', 'Accept-Language', 'Content-Language'];
/** PostgREST `corsExposedHeaders` (`Cors.hs`). */
const CORS_EXPOSED_HEADERS =
  'Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit';
const CORS_MAX_AGE = 60 * 60 * 24;

/** `OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE` — PostgREST `OptionsSpec.hs` "allow header". */
export const TABLE_ALLOW = 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE';
/** PostgREST answers `OPTIONS /rpc/:name` with the stable-function list unless the routine is volatile. */
export const RPC_ALLOW = 'OPTIONS,GET,HEAD,POST';
/** A volatile function, which can only be called with `POST` (PostgREST `OptionsSpec.hs`). */
export const RPC_POST_ALLOW = 'OPTIONS,POST';

/** PostgREST's `Vary` header (`App.hs:283-284`). */
export const VARY = 'Accept, Prefer, Range';

/**
 * The `Content-Type` every JSON body carries: PostgREST sends
 * `application/json; charset=utf-8` (`ApiRequest.hs` `contentTypeH`), and a
 * singular answer carries the charset on its own media type too.
 */
export const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
export const SINGULAR_JSON_CONTENT_TYPE = 'application/vnd.pgrst.object+json; charset=utf-8';

/**
 * A JSON response: `JSON.stringify(value)` with the given status and headers,
 * carrying an explicit `Content-Length` in **bytes** — PostgREST always knows
 * the length of the JSON it renders and never answers chunked
 * (`Response.hs` `jsonResponse`).
 *
 * The body is passed as bytes, not as a string: Hono's `Context` replaces the
 * `Content-Type` of a string body with its own (`text/plain; charset=UTF-8`),
 * so a string would lose the JSON media type and its charset.
 */
export function jsonResponse(value: unknown, init: { status: number; headers?: HeadersInit }): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const headers = new Headers(init.headers);
  headers.set('content-length', String(bytes.byteLength));
  return new Response(bytes, { status: init.status, headers });
}

/**
 * The same body, status and headers without the body: a `HEAD` answer repeats
 * the headers of the `GET` it mirrors, except `Content-Length` and the framing
 * headers, which describe a payload that is not sent (PostgREST answers a
 * `HEAD` with no body and no `Transfer-Encoding`, i.e. Node's implicit
 * `Content-Length: 0`).
 */
export function headResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(null, { status: response.status, headers });
}

/**
 * Header values for a CORS policy (Wai `middleware.cors`) attached to a
 * response. Nothing is attached unless the request carries `Origin`
 * (`Cors.hs`: `corsPolicy` returns `Nothing` without it), or the caller forces
 * it with `always` (an INFO/`OPTIONS` answer always sends `*`,
 * `Response.hs:238-240`).
 */
export function corsHeaders(request: Request, cors: CorsOptions | undefined, always = false): Map<string, string> {
  const out = new Map<string, string>();
  const origin = request.headers.get('origin');
  if (origin === null && !always) return out;

  const allowed = cors?.allowedOrigins ?? [];
  let allowOrigin: string | null = null;
  if (allowed.length === 0) allowOrigin = '*';
  else if (origin !== null) {
    const wildcard = allowed.some((entry) => entry === '*');
    if (wildcard || allowed.includes(origin)) allowOrigin = origin;
  }
  // Like Wai, a disallowed origin gets no CORS headers at all (`corsIgnoreFailures`).
  if (allowOrigin === null) return out;
  out.set('access-control-allow-origin', allowOrigin);
  if (allowed.length > 0) out.set('access-control-allow-credentials', 'true');

  out.set('access-control-expose-headers', CORS_EXPOSED_HEADERS);
  if (request.method.toUpperCase() === 'OPTIONS') {
    out.set('access-control-allow-methods', CORS_METHODS);
    const requested = request.headers.get('access-control-request-headers');
    const names = requested
      ? [...CORS_REQUEST_HEADERS, ...requested.split(',').map((name) => name.trim())]
      : [...CORS_REQUEST_HEADERS];
    // De-duplicated case-insensitively, first spelling wins.
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (name === '' || seen.has(key)) continue;
      seen.add(key);
      unique.push(name);
    }
    out.set('access-control-allow-headers', unique.join(', '));
    out.set('access-control-max-age', String(cors?.maxAge ?? CORS_MAX_AGE));
  }
  return out;
}

/**
 * Applies the finishing headers every response carries: the CORS policy,
 * `Vary: Accept, Prefer, Range` unless already present, and `Content-Profile`.
 */
export function finish(
  request: Request,
  response: Response,
  options: ProtocolOptions,
  extra: { corsAlways?: boolean } = {},
): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of corsHeaders(request, options.cors, extra.corsAlways)) {
    headers.set(name, value);
  }
  if (!headers.has('vary')) headers.set('vary', VARY);
  if (!headers.has('content-profile') && options.schemaName) headers.set('content-profile', options.schemaName);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** PostgREST's INFO answer for `OPTIONS` on a path it knows (`Response.hs:238`). */
export function infoResponse(request: Request, allow: string, options: ProtocolOptions): Response {
  const headers = new Headers({
    'content-type': JSON_CONTENT_TYPE,
    'content-length': '0',
    allow,
  });
  return finish(request, new Response(null, { status: 200, headers }), options, { corsAlways: true });
}

/**
 * `true` when the request is a CORS preflight (an `OPTIONS` carrying `Origin`):
 * it must be answered without authentication and never as a 401/404.
 */
export function isPreflight(request: Request): boolean {
  return request.method.toUpperCase() === 'OPTIONS' && request.headers.get('origin') !== null;
}

/**
 * The `Allow` list for `OPTIONS /:table` (PostgREST `Response.hs:222-230`):
 * `OPTIONS,GET,HEAD`, then `POST`/`PUT`/`PATCH`/`DELETE` for the writes the
 * relation supports. `PUT` needs an insertable and updatable relation with a
 * primary key. A relation the engine calls read-only lists none of the writes.
 */
export function tableAllow(schema: SchemaCache, tableName: string): string {
  const table = schema.table(tableName);
  if (!table) return TABLE_ALLOW;
  const methods = ['OPTIONS,GET,HEAD'];
  if (table.readOnly !== true) {
    if (table.insertable !== false) methods.push('POST');
    if (table.insertable !== false && table.updatable !== false && table.primaryKey.length > 0) methods.push('PUT');
    if (table.updatable !== false) methods.push('PATCH');
    if (table.deletable !== false) methods.push('DELETE');
  }
  return methods.join(',');
}

/** The `Allow` list for `OPTIONS /rpc/:name` (volatile functions: `OPTIONS,POST`). */
export function rpcAllow(schema: SchemaCache, name: string): string {
  const candidates = schema.functionCandidates(name);
  if (candidates.length === 0) return RPC_ALLOW;
  return candidates.every((routine) => routine.volatile) ? RPC_POST_ALLOW : RPC_ALLOW;
}

/**
 * `405` for a method the path does not support. PostgREST raises
 * `PGRST117 UnsupportedMethod` for a table (`Error.hs:117,163`) and
 * `PGRST101 InvalidRpcMethod` for `/rpc` (`Error.hs:108,147`); both carry the
 * `Allow` header of the path.
 */
export function methodNotAllowed(request: Request, allow: string, rpc = false): AnygrestError {
  const method = request.method.toUpperCase();
  return rpc
    ? new AnygrestError(405, 'PGRST101', `Cannot use the ${method} method on RPC`, null, null, { allow })
    : new AnygrestError(405, 'PGRST117', `Unsupported HTTP method: ${method}`, null, null, { allow });
}

/**
 * `416` for a range that starts past the end of the table; the body is the
 * `PGRST103` payload PostgREST builds in `Response.hs` (`InvalidRange`).
 * `total === null` means the total is unknown, so no `Content-Range` is sent.
 */
export function invalidRange(offset: number, total: number | null): AnygrestError {
  const count = total === null ? '0' : String(total);
  return new AnygrestError(
    416,
    'PGRST103',
    `Requested range not satisfiable`,
    `An offset of ${offset} was requested, but there are only ${count} rows.`,
    null,
    total === null ? {} : { 'content-range': `*/${total}` },
  );
}

/** A page range: inclusive `lower`..`upper`, both `null` for "all rows". */
export interface PageRange {
  lower: number | null;
  upper: number | null;
}

const ALL: PageRange = { lower: null, upper: null };

/**
 * `Range` request header (`RangeQuery.hs:rangeParse`): only `GET` honours it
 * (`ApiRequest.hs:238`), a malformed value is ignored (`allRange`), and an
 * upper bound below its lower bound is a `PGRST103` (`NegativeLimit`).
 */
export function parseRangeHeader(request: Request): PageRange {
  if (request.method.toUpperCase() !== 'GET') return ALL;
  const raw = request.headers.get('range');
  if (raw === null) return ALL;
  const match = /^([0-9]+)-([0-9]*)$/.exec(raw.trim());
  if (!match) return ALL;
  const lower = Number(match[1]);
  const upper = match?.[2] === '' || match?.[2] === undefined ? null : Number(match[2]);
  if (!Number.isSafeInteger(lower) || (upper !== null && !Number.isSafeInteger(upper))) return ALL;
  if (upper !== null && lower > upper) {
    throw new AnygrestError(
      416,
      'PGRST103',
      'Requested range not satisfiable',
      'The lower bound of the range is greater than the upper bound.',
    );
  }
  return { lower, upper };
}

export interface PageWindow {
  offset: number;
  limit: number | undefined;
}

/**
 * Turns `Range` and `limit`/`offset` into the SQL window PostgREST uses
 * (`ApiRequest.hs:230-246`): the `Range` header and `limit` intersect, and the
 * offset is the start of that intersection.
 */
export function pageWindow(range: PageRange, limit: number | undefined, offset: number | undefined): PageWindow {
  const base: PageWindow = { offset: offset ?? 0, limit };
  if (range.lower === null) return base;
  const rangeLimit = range.upper === null ? undefined : range.upper - range.lower + 1;
  if (rangeLimit === undefined) return base;
  return { offset: base.offset + range.lower, limit: Math.min(base.limit ?? rangeLimit, rangeLimit) };
}

export interface ReadStatus {
  status: number;
  contentRange: string;
  /** The offset the page starts at. */
  lower: number;
}

/**
 * `rangeStatusHeader` (`RangeQuery.hs:105-130`): `206` when the returned page
 * is shorter than the table total, `416` when the page starts past the end,
 * `200` otherwise. `partial` marks a request whose page can legitimately be a
 * slice of the table (a `limit`/`offset`/`Range` was asked for). A page of
 * unknown total (no `count=`) is `206`: PostgREST's `queryTotal` is the page
 * itself, so `0 + rows - 1 < tableTotal` when the total is not known.
 */
export function rangeStatus(lower: number, rows: number, total: number | null, partial: boolean): ReadStatus {
  const upper = lower + rows - 1;
  if (total !== null && lower > total) throw invalidRange(lower, total);
  const contentRange = contentRangeH(lower, upper, total);
  if (total === null) return { status: partial ? 206 : 200, contentRange, lower };
  const status = rows < total && partial ? 206 : 200;
  return { status, contentRange, lower };
}

/**
 * `contentRangeH` (`RangeQuery.hs:132-142`): `*` for the range unless the page
 * is non-empty over a non-empty table; `*` for an unknown total.
 */
export function contentRangeH(lower: number, upper: number, total: number | null): string {
  const fromInRange = total !== 0 && lower <= upper;
  const rangeString = fromInRange ? `${lower}-${upper}` : '*';
  const totalString = total === null ? '*' : String(total);
  return `${rangeString}/${totalString}`;
}
