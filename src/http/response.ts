import type { SchemaCache } from '../db/schema.js';
import { defineSafeProperty } from '../db/knex.js';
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
  /** The schema this instance serves (`Content-Profile`). */
  schemaName: string;
  /**
   * `true` when the response should carry `Content-Profile` — PostgREST's
   * `vNegotiatedByProfile` (`ApiRequest.hs:106`): the request chose the schema
   * with `Accept-Profile` / `Content-Profile`, or the server exposes more than
   * one schema so the default one counts as negotiated
   * (`ApiRequest.hs:210-227`). A single-schema server sends no profile header.
   */
  negotiatedByProfile?: boolean;
  /** `server-timing` (PostgREST `server-timing-enabled`, on by default). */
  serverTiming?: boolean;
}

/**
 * Whether this request produced a `Content-Profile` (PostgREST `getSchema`,
 * `ApiRequest.hs:210-227`): a `GET`/`HEAD`/`OPTIONS` reads `Accept-Profile`,
 * a write reads `Content-Profile`, and only a profile that names an exposed
 * schema counts. With several exposed schemas an absent header means "the
 * default was negotiated", which also answers `true`.
 */
export function negotiatedByProfile(
  method: string,
  headers: Headers,
  servedSchemas: readonly string[],
): boolean {
  const upper = method.toUpperCase();
  const name = upper === 'POST' || upper === 'PATCH' || upper === 'PUT' || upper === 'DELETE'
    ? 'content-profile'
    : 'accept-profile';
  const profile = headers.get(name)?.trim();
  if (profile) return servedSchemas.some((schema) => schema === profile);
  return servedSchemas.length !== 1;
}

/** PostgREST `corsMethods` (`Cors.hs`) — wai-cors adds `HEAD` from `simpleMethods`. */
const CORS_METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'];
/** `simpleMethods` of wai-cors, unioned into the advertised method list. */
const CORS_SIMPLE_METHODS = ['GET', 'HEAD', 'POST'];
/**
 * `simpleHeaders` of wai-cors as PostgREST unions them into
 * `Access-Control-Allow-Headers`: `Cors.hs`'s `union` is `Data.List.union` over
 * `Data.CaseInsensitive` keys, so a requested `Content-Type` is compared
 * case-insensitively and never appears twice (`CorsSpec.hs`).
 */
const CORS_SIMPLE_HEADERS = ['Accept', 'Accept-Language', 'Content-Language'];
/** PostgREST `corsRequestHeaders` (`Cors.hs`: `"Authorization" : accHeaders`). */
const CORS_REQUEST_HEADERS = ['Authorization'];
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
 * The body is passed as bytes, not as a string: a `Response` built from a
 * string body replaces the `Content-Type` with its own
 * (`text/plain; charset=UTF-8`), so a string would lose the JSON media type and
 * its charset.
 */
export function jsonResponse(
  value: unknown,
  init: { status: number; headers?: HeadersInit; statusText?: string },
): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const headers = new Headers(init.headers);
  headers.set('content-length', String(bytes.byteLength));
  // A custom `RAISE sqlstate 'PGRST'` may name its own status text
  // (`status_text`, `Error.hs:482-490`).
  return new Response(bytes, {
    status: init.status,
    ...(init.statusText === undefined ? {} : { statusText: init.statusText }),
    headers,
  });
}

/**
 * A read rendered as CSV, in the shape PostgREST builds in SQL (`asCsvF`,
 * `Query/SqlFragment.hs:208-222`): a header line naming the keys of the first
 * row, then one line per row holding the row's values.
 *
 * PostgREST keeps the header, drops the braces of each `row_to_json` text and
 * lets PostgreSQL's `COPY ... CSV` quoting stand (a string is quoted, an inner
 * quote doubled), so the fields follow that quoting here. An empty result is
 * only the header line plus its newline (`string_agg` of no row is empty).
 */
export function csvBody(rows: ReadonlyArray<Record<string, unknown>>): string {
  const header = rows.length === 0 ? '' : Object.keys(rows[0]!).map(csvField).join(',');
  const lines = rows.map((row) => Object.values(row).map(csvField).join(','));
  return `${header}\n${lines.join('\n')}`;
}

/**
 * One value as PostgreSQL's `COPY ... CSV` writes it: `"` around the text when
 * it holds a comma, a quote or a line break, and every `"` inside it doubled.
 */
function csvField(value: unknown): string {
  const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** The same body typed `text/csv; charset=utf-8` (`MediaType.toContentType`). */
export function csvResponse(rows: ReadonlyArray<Record<string, unknown>>, init: { status: number; headers?: HeadersInit }): Response {
  const bytes = new TextEncoder().encode(csvBody(rows));
  const headers = new Headers(init.headers);
  headers.set('content-type', CSV_CONTENT_TYPE);
  headers.set('content-length', String(bytes.byteLength));
  return new Response(bytes, { status: init.status, headers });
}

/**
 * A bodiless answer (`Response.hs` `contentLengthHeader`): the headers are the
 * response's own, so a write can state the `Content-Length: 0` an empty `201`
 * carries, which a `Response` built from a null body never reports.
 */
export function emptyResponse(status: number, headers: Headers): Response {
  return new Response(null, { status, headers });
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
 * Header values for a CORS policy (`Cors.hs` handing off to wai-cors).
 *
 * `Cors.hs` only yields a policy when the request carries `Origin`; every other
 * request bypasses the middleware, so nothing is attached. The
 * `Access-Control-Allow-Origin: *` an `OPTIONS` answer always sends is not CORS
 * at all — PostgREST writes it into the INFO response itself
 * (`Response.hs:238-240`), which {@link infoResponse} does.
 *
 * With no allowed origins listed the policy allows any origin and answers `*`;
 * otherwise a listed origin is echoed back with `Access-Control-Allow-Credentials`
 * and an unlisted one gets no CORS headers at all (`corsIgnoreFailures`).
 */
export function corsHeaders(request: Request, cors: CorsOptions | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const origin = request.headers.get('origin');
  if (origin === null) return out;

  const allowed = cors?.allowedOrigins ?? [];
  let allowOrigin: string | null = null;
  if (allowed.length === 0) allowOrigin = '*';
  else if (allowed.some((entry) => entry === '*')) allowOrigin = origin;
  else if (allowed.includes(origin)) allowOrigin = origin;
  if (allowOrigin === null) return out;
  out.set('access-control-allow-origin', allowOrigin);
  if (allowed.length > 0) out.set('access-control-allow-credentials', 'true');

  // A preflight is answered by the middleware with the policy headers only; a
  // real request is passed through and gets the exposed-header list.
  if (request.method.toUpperCase() === 'OPTIONS') {
    out.set('access-control-allow-methods', joinHeaders(unionHeaders(CORS_METHODS, CORS_SIMPLE_METHODS)));
    const requested = request.headers.get('access-control-request-headers');
    if (requested !== null) {
      const parsed = requested.split(',').map((name) => name.trim()).filter((name) => name !== '');
      out.set(
        'access-control-allow-headers',
        joinHeaders(unionHeaders(unionHeaders(CORS_REQUEST_HEADERS, parsed), CORS_SIMPLE_HEADERS)),
      );
    }
    out.set('access-control-max-age', String(cors?.maxAge ?? CORS_MAX_AGE));
  } else {
    out.set('access-control-expose-headers', CORS_EXPOSED_HEADERS);
  }
  return out;
}

/** wai-cors `union` on case-insensitive header names: the left side's spelling, then the new ones. */
function unionHeaders(left: readonly string[], right: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of [...left, ...right]) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function joinHeaders(names: readonly string[]): string {
  return names.join(', ');
}

/**
 * The `Server-Timing` phases, in the order PostgREST renders them
 * (`Performance.hs` `Metric`: `Jwt`, `Parse`, `Plan`, `Transaction`, `Response`).
 */
export const SERVER_TIMING_PHASES = ['jwt', 'parse', 'plan', 'transaction', 'response'] as const;

export type ServerTimingPhase = (typeof SERVER_TIMING_PHASES)[number];

/**
 * The `Server-Timing` phases that ran, in `Metric` order, as `[name, ms]` pairs.
 *
 * `Performance.hs` sorts by the metric's tag, so the phases come out in
 * `jwt, parse, plan, transaction, response` regardless of the order they were
 * measured in, and only the phases that actually ran are reported.
 */
export function serverTimings(
  timings: Partial<Record<ServerTimingPhase, number>>,
): Array<[ServerTimingPhase, number]> {
  return SERVER_TIMING_PHASES.flatMap((phase) => {
    const duration = timings[phase];
    return duration === undefined ? [] : [[phase, duration] as [ServerTimingPhase, number]];
  });
}

/**
 * Applies the finishing headers every response carries: the CORS policy,
 * `Vary: Accept, Prefer, Range` unless already present, and `Content-Profile`.
 */
export function finish(
  request: Request,
  response: Response,
  options: ProtocolOptions,
  extra: {
    corsAlways?: boolean;
    serverTiming?: ReadonlyArray<[string, number]>;
    /** `server-trace-header` (`Config.hs` `configServerTraceHeader`). */
    traceHeader?: string;
  } = {},
): Response {
  const headers = new Headers(response.headers);  // The INFO answer carries its own `*` (`Response.hs`), which a CORS policy
  // never replaces: several `Access-Control-Allow-Origin` values are invalid,
  // so a reflected origin wins and `*` is only kept when nothing else sets it.
  if (extra.corsAlways && !headers.has('access-control-allow-origin')) {
    headers.set('access-control-allow-origin', '*');
  }
  for (const [name, value] of corsHeaders(request, options.cors)) {
    headers.set(name, value);
  }
  if (!headers.has('vary')) headers.set('vary', VARY);
  if (!headers.has('content-profile') && options.schemaName && options.negotiatedByProfile === true) {
    headers.set('content-profile', options.schemaName);
  }
  // `server-trace-header` echoes the request's own id (`ObservabilitySpec.hs`);
  // a request without it gets no header.
  if (extra.traceHeader) {
    const trace = request.headers.get(extra.traceHeader);
    if (trace !== null) headers.set(extra.traceHeader, trace);
  }
  // `Server-Timing: jwt;dur=0.42` (`App.hs` `serverTimingHeader`): the measured
  // phase durations, in milliseconds.
  if (options.serverTiming !== false && extra.serverTiming && extra.serverTiming.length > 0) {
    headers.set(
      'server-timing',
      extra.serverTiming.map(([name, duration]) => `${name};dur=${duration.toFixed(3)}`).join(', '),
    );
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** A media type an answer can be rendered in (`MediaType.hs:38-53`). */
export type MediaType =
  | 'json'
  | 'singular-json'
  | 'singular-json-strip'
  | 'array-json-strip'
  | 'csv'
  /** A routine's own `text`/`xml`/`bytea` value, returned as the body itself. */
  | 'text'
  | 'xml'
  | 'octet-stream'
  /**
   * The OpenAPI document `GET /` serves (`MediaType.hs` `MTOpenAPI`): the root
   * answers `application/openapi+json` whatever `Accept` carried.
   */
  | 'openapi';

export const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';
export const JSON_STRIP_CONTENT_TYPE = 'application/vnd.pgrst.array+json;nulls=stripped; charset=utf-8';
export const SINGULAR_JSON_STRIP_CONTENT_TYPE = 'application/vnd.pgrst.object+json;nulls=stripped; charset=utf-8';

/** `MediaType.toContentType`: the mime type, then `; charset=utf-8`. */
export function contentTypeOf(mediaType: MediaType): string {
  switch (mediaType) {
    case 'singular-json':
      return 'application/vnd.pgrst.object+json; charset=utf-8';
    case 'singular-json-strip':
      return SINGULAR_JSON_STRIP_CONTENT_TYPE;
    case 'array-json-strip':
      return JSON_STRIP_CONTENT_TYPE;
    case 'csv':
      return CSV_CONTENT_TYPE;
    case 'text':
      return 'text/plain; charset=utf-8';
    case 'xml':
      return 'text/xml; charset=utf-8';
    case 'octet-stream':
      return 'application/octet-stream';
    case 'openapi':
      return 'application/openapi+json; charset=utf-8';
    default:
      return 'application/json; charset=utf-8';
  }
}

/**
 * The media type a request asks for, chosen from `Accept` the way PostgREST's
 * content negotiation does it (`Plan/Negotiate.hs` `negotiateContent`,
 * `ApiRequest.hs:138`).
 *
 * - The header is split with WAI's `parseHttpAccept` rules: the entries are
 *   ranked by their `q` value (default 1), and a tie keeps the header order, so
 *   the first acceptable entry in that order wins.
 * - Each entry is read with `MediaType.decodeMediaType` (`MediaType.hs:151-186`):
 *   `application/json` and `application/vnd.pgrst.array[+json]` (also the
 *   any-type) are the array document, `application/vnd.pgrst.object[+json]` the
 *   single one, and `text/csv` CSV; the `nulls=stripped` parameter is a type of
 *   its own for both PGRST vendor types.
 * - A type this endpoint cannot produce is skipped, and no acceptable entry is
 *   `406 PGRST107` (`Error.hs:104,184`), listing the entries as they were sent.
 *
 * An absent `Accept` header asks for the any-type.
 */
export function negotiateMediaType(
  accept: string | null,
  available: readonly MediaType[] = JSON_MEDIA_TYPES,
): MediaType {
  const entries = parseHttpAccept(accept);
  for (const entry of entries) {
    const type = decodeMediaType(entry);
    if (type !== null && available.includes(type)) return type;
  }
  throw unsupportedAccept(entries);
}

/**
 * The media type an `Accept` names, whatever it is: `null` when it names none.
 * A routine that answers its own `text`/`xml`/`bytea` value is negotiated
 * against the media type of its return type (`SchemaCache.hs:996-1002`
 * `initialMediaHandlers`), so the `Accept` is decoded before choosing.
 */
export function acceptMediaType(accept: string | null): MediaType | null {
  for (const entry of parseHttpAccept(accept)) {
    const type = decodeMediaType(entry);
    if (type !== null) return type;
  }
  return null;
}


/** The media types a table endpoint produces: JSON in both shapes, and CSV. */
export const JSON_MEDIA_TYPES: readonly MediaType[] = [
  'json',
  'singular-json',
  'singular-json-strip',
  'array-json-strip',
  'csv',
];

/**
 * The media types an `/rpc` call produces. A call's rows are a JSON document
 * (`application/json` and the PGRST vendor types of `initialMediaHandlers`,
 * `SchemaCache.hs:1006-1012`) or CSV; a routine that returns `text`, `xml` or
 * `bytea` answers the raw value in its own type (`Plan/Negotiate.hs`).
 */
export const SCALAR_MEDIA_TYPES: readonly MediaType[] = [
  'json',
  'singular-json',
  'singular-json-strip',
  'array-json-strip',
  'csv',
  'text',
  'xml',
  'octet-stream',
];

/** The `406 PGRST107` of an `Accept` nothing matches (`Error.hs:104,184`). */
function unsupportedAccept(entries: string[]): AnygrestError {
  const listed = entries.length === 0 ? ['*/*'] : entries;
  return new AnygrestError(406, 'PGRST107', `None of these media types are available: ${listed.join(', ')}`);
}

/** `Accept` values in rank order, highest `q` first, ties in header order. */
function parseHttpAccept(accept: string | null): string[] {
  if (accept === null || accept.trim() === '') return ['*/*'];
  const entries = accept
    .split(',')
    .map((raw) => raw.trim())
    .filter((raw) => raw !== '')
    .map((raw, index) => ({ raw, index, q: qualityOf(raw) }));
  entries.sort((left, right) => right.q - left.q || left.index - right.index);
  return entries.map((entry) => entry.raw);
}

function qualityOf(entry: string): number {
  const match = /;\s*q\s*=\s*([0-9.]+)\s*(?:;|$)/i.exec(entry);
  if (!match) return 1;
  const q = Number(match[1]);
  return Number.isFinite(q) ? q : 1;
}

/**
 * `MediaType.decodeMediaType` (`MediaType.hs:151-186`), `null` when the request
 * names a type anygrest never produces.
 */
function decodeMediaType(entry: string): MediaType | null {
  const [type] = entry.split(';');
  const [mainType, subType] = (type ?? '').trim().toLowerCase().split('/');
  if (subType === undefined) return null;
  // `decodeMediaType` (`MediaType.hs:151-186`): the media types a routine or
  // relation can produce with their own content (`text/plain`, `text/xml`,
  // `application/octet-stream`) come back as themselves.
  switch (`${mainType}/${subType}`) {
    case 'text/plain':
      return 'text';
    case 'text/xml':
      return 'xml';
    case 'application/octet-stream':
      return 'octet-stream';
  }
  const stripped = isStripped(entry);
  switch (`${mainType}/${subType}`) {
    case 'application/openapi+json':
    case 'application/openapi':
      return 'openapi';
    case 'application/json':
    case 'application/vnd.pgrst.array+json':
    case 'application/vnd.pgrst.array':
    case '*/*':
      return stripped && mainType === 'application' ? 'array-json-strip' : 'json';
    case 'application/vnd.pgrst.object+json':
    case 'application/vnd.pgrst.object':
      return stripped ? 'singular-json-strip' : 'singular-json';
    case 'text/csv':
      return 'csv';
    default:
      return null;
  }
}

function isStripped(entry: string): boolean {
  return /;\s*nulls\s*=\s*"?stripped"?/i.test(entry);
}

/**
 * The same document with every `null` field removed (`nulls=stripped`,
 * `NullsStripSpec.hs`). PostgREST does it while building the row
 * (`NullsStripped`, `Json.hs`), recursively, so an embedded object loses its
 * own `null` fields too.
 */
export function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (inner !== null) defineSafeProperty(out, key, stripNulls(inner));
  }
  return out;
}
/**
 * The canonical `Content-Location` of a read (`Response.hs:71-77`): the path,
 * then `?` plus the query string rebuilt from `searchParams` with the keys
 * sorted alphabetically — no `?` at all when there is no parameter
 * (`qsCanonical`, `ApiRequest/QueryParams.hs:181-186`). Only a read (or the
 * INFO answer of a table) carries it; a mutation answers `Location` instead
 * (`Response.hs:99-107`).
 */
export function contentLocation(pathname: string, search: URLSearchParams): string {
  const pairs = [...search.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (pairs.length === 0) return pathname;
  return `${pathname}?${pairs.map((key) => `${key}=${search.get(key) ?? ''}`).join('&')}`;
}

/**
 * PostgREST's INFO answer for `OPTIONS` on a path it knows (`Response.hs:238`):
 * `Content-Length: 0`, `Access-Control-Allow-Origin: *` and `Allow`.
 */
export function infoResponse(request: Request, allow: string, options: ProtocolOptions): Response {
  const headers = new Headers({
    'content-type': JSON_CONTENT_TYPE,
    'content-length': '0',
    'access-control-allow-origin': '*',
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
/**
 * The `Allow` list a read-only server advertises (`db-read-only`): the read
 * methods whatever the table itself could do.
 */
export function readOnlyAllow(schema: SchemaCache): string {
  void schema;
  return 'OPTIONS,GET,HEAD';
}

export function tableAllow(schema: SchemaCache, tableName: string): string {
  const table = schema.table(tableName);
  if (!table) return TABLE_ALLOW;
  const methods = ['OPTIONS,GET,HEAD'];
  if (table.readOnly !== true) {
    if (table.insertable !== false) methods.push('POST');
    // `PUT` needs INSERT and UPDATE (`Plan.hs` `MutationSingleUpsert`) and a
    // key to address the row: the primary key, or — for an auto-updatable view,
    // which has none — the columns of the payload (`SchemaCache.hs`
    // `tablePKCols` is empty for a view; `OptionsSpec.hs:34-37`).
    if (
      table.insertable !== false &&
      table.updatable !== false &&
      (table.primaryKey.length > 0 || table.autoUpdatable === true)
    ) {
      methods.push('PUT');
    }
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
 * `rangeStatusHeader` (`RangeQuery.hs:96-113`): `206` when the returned page
 * is shorter than the table total, `416` when the page starts past the end,
 * `200` otherwise -- and `200` whenever the total is unknown (`rangeStatus _
 * _ Nothing = status200`).
 *
 * Only the table total decides: `partial` is the top-level `Range`/`limit`/
 * `offset` intersection PostgREST keeps as `vTopLevelRange`, which the status
 * never consults (it stays in the signature because callers build it for the
 * rest of the read: the window, the 416 check). `total` is `rsTableTotal`,
 * whose `Nothing` means no count was asked for (`countF`,
 * `SqlFragment.hs:521-532`): a bare `?limit=1` answers `200` with
 * `Content-Range: 0-0/*`, not `206`. Query totals are never substituted for
 * it, so an embedded request with a limit is `200` too.
 */
export function rangeStatus(lower: number, rows: number, total: number | null, partial: boolean): ReadStatus {
  void partial;
  const upper = lower + rows - 1;
  if (total !== null && lower > total) throw invalidRange(lower, total);
  const contentRange = contentRangeH(lower, upper, total);
  if (total === null) return { status: 200, contentRange, lower };
  const status = rows < total ? 206 : 200;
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

/**
 * `rangeStatusHeader` (`RangeQuery.hs:96-111`, PostgREST 12.1+) over the whole
 * result: the page starts at the request's offset (`vTopLevelRange`,
 * `ApiRequest.hs:262-273`), and a page that is not the whole set is a `206`.
 * Unlike a table read, the total passed here is the one `count=` reported or, a
 * routine being called as a whole, the number of rows it returned
 * (`Response.hs` `CallReadPlan`), so `rows <= total` always holds.
 */
export function wholeRangeStatus(lower: number, rows: number, total: number | null): ReadStatus {
  const contentRange = contentRangeH(lower, lower + rows - 1, total);
  return rows < (total ?? rows) ? { status: 206, contentRange, lower } : { status: 200, contentRange, lower };
}
