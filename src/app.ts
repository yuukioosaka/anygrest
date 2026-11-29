import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  anonymousClaims,
  claimsWithRole,
  createJwtVerifier,
  decodeJwt,
  JwtAuthError,
  jwtRejected,
  jwtSecretMissing,
  jwtTokenRequired,
  requestRole,
  type Claims,
  type JwtVerifier,
  type JwtVerifierOptions,
} from './auth/jwt.js';
import type { Database as DatabaseClient, DbHandle, Dialect } from './db/knex.js';
import { unrefPoolInterval } from './db/pool-timers.js';
import { introspectSchema, type SchemaCache, type TableMeta } from './db/schema.js';
import {
  parseCookies,
  sessionFor,
  supportsSessionContext,
  withRequestContext,
  type ContextOptions,
  type DialectSession,
  type RequestContext,
} from './db/session.js';
import { AnygrestError, translateDbError } from './errors.js';
import {
  JSON_CONTENT_TYPE,
  SINGULAR_JSON_CONTENT_TYPE,
  TABLE_ALLOW,
  contentLocation,
  contentRangeH,
  contentTypeOf,
  csvResponse,
  finish,
  headResponse,
  infoResponse,
  jsonResponse,
  isPreflight,
  methodNotAllowed,
  negotiateMediaType,
  negotiatedByProfile,
  pageWindow,
  parseRangeHeader,
  rangeStatus,
  rpcAllow,
  tableAllow,
  JSON_MEDIA_TYPES,
  SCALAR_MEDIA_TYPES,
  stripNulls,
  type CorsOptions,
  type MediaType,
  type ProtocolOptions,
} from './http/response.js';
import type { PreferOptions, QueryAST } from './query/ast.js';
import { QueryParseError } from './query/ast.js';
import { parsePrefer } from './query/parser.js';
import {
  legacyTargetNameWarning,
  legacyTargetNames,
  parseReadQuery,
  parseRequest,
  rawRequestPath,
  searchParamsOf,
} from './query/request.js';
import { executeRead, type ReadResult } from './sql/read.js';
import { callFunction } from './sql/rpc.js';
import { assertIdentifier } from './sql/select.js';
import { deleteRows, insertRows, replaceRows, updateRows } from './sql/write.js';
import { writeResponse, type WriteResponse } from './sql/write-read.js';

/** JWT authentication settings (the subset of PostgREST's auth options). */
export interface JwtOptions {
  /** HS* shared secret (`jwt-secret`). */
  secret?: string;
  /** PEM public key for RS-xx / ES-xx tokens. */
  publicKey?: string;
  /** Accepted algorithms. Default: HS256/384/512 (or RS256/384/512 with a public key). */
  algorithms?: Array<'HS256' | 'HS384' | 'HS512' | 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512'>;
  /** Required `aud` claim (`jwt-aud`). */
  audience?: string | string[];
  /**
   * Role assumed when the request carries no token or the token has no role
   * claim (`db-anon-role`). Without it such requests are rejected with
   * 401 PGRST302 "Anonymous access is disabled" (`Auth/Jwt.hs:119-121`); the
   * connecting role is never used as a fallback.
   */
  anonymousRole?: string;
  /**
   * Roles the token may ask for (`db-pre-request` / role switch). An entry maps
   * the claim value to the database role, e.g. `{ anon: 'c##anon' }` on Oracle,
   * whose common roles must carry the `C##` prefix.
   */
  roles?: Record<string, string>;
  /** JSON path of the role claim (`jwt-role-claim-key`, default `$.role`). */
  roleClaimKey?: string;
  /** `true` (default) keeps PostgREST's rules; `false` lets requests without a usable token run as the connecting role. */
  required?: boolean;
  /** Use a custom verifier instead of `secret` / `publicKey`. */
  verifier?: JwtVerifier;
}

export interface AnygrestOptions {
  /** Expose the schema cache over `GET /` as OpenAPI. Default: true. */
  openapi?: boolean;
  /**
   * Tables that may be exposed. Defaults to every table found by
   * introspection. Useful to hide internal tables.
   */
  tables?: string[] | ((table: TableMeta) => boolean);
  /** Upper bound for `limit` (PostgREST `db-max-rows`). */
  maxRows?: number;
  /** Called for every request; return `false` to reject with 401. */
  authenticate?: (request: Request) => boolean | Promise<boolean>;
  /**
   * JWT authentication. Claims are exposed to the database for every request
   * (`request.jwt.claims`, `role`, `request.method`, …) and the request runs as
   * the token's role. Only available on engines with session variables.
   */
  jwt?: JwtOptions;
  /** Database-side names for the request context (Oracle namespace, Redshift table…). */
  context?: ContextOptions;
  /**
   * SQL function run inside every request's transaction before the request
   * itself (PostgREST `db-pre-request`). It sees the request variables
   * (`request.jwt.claims`, …) and may raise an error to reject the request.
   */
  preRequest?: string;
  /** Emit `console.error` for unexpected failures. */
  debug?: boolean;
  /**
   * PostgREST `url-use-legacy-target-names` (default `true`): an embedded
   * resource may be named by its relation name in a control even when the
   * `select` aliased it (`tasks.order` on `the_tasks:tasks`). Allowed, the
   * request answers with `Warning: 299`; disabled, it is `400 PGRST108`
   * (`Plan.hs:1094-1108` `matchTarget` / `findLegacyUsage`).
   */
  urlUseLegacyTargetNames?: boolean;
  /**
   * CORS policy (PostgREST `server-cors-allowed-origins`, `Cors.hs`). Applied
   * to every response that carries an `Origin` request header. The default,
   * `*`, allows any origin.
   */
  cors?: CorsOptions;
}

export interface Anygrest {
  app: Hono<any>;
  schema: SchemaCache;
  /** The schema this instance serves (`Accept-Profile` / `Content-Profile`). */
  readonly schemaName: string;
  /** OpenAPI document, or `null` when `options.openapi === false`. */
  openapi: Record<string, unknown> | null;
  /** Re-reads table metadata from the database. */
  reload(): Promise<void>;
  /** Destroys the Knex pool so the process can exit (tests, graceful shutdown). */
  close(): Promise<void>;
}

/**
 * Builds a Hono application exposing the PostgREST-compatible REST API for the
 * given database connection.
 */
export async function createAnygrest(
  database: DatabaseClient,
  options: AnygrestOptions = {},
): Promise<Anygrest> {
  // An idle connection pool must not keep short-lived processes alive.
  database.knex.on('query', () => unrefPoolInterval(database.knex));
  database.knex.on('query-response', () => unrefPoolInterval(database.knex));

  let schema = await loadSchema(database, options);
  unrefPoolInterval(database.knex);

  const session = createSession(database, options);
  const verifier = createVerifier(options.jwt);

  const app = new Hono<{ Variables: { claims: Claims; schemaName: string; dialect?: Dialect; profile: boolean } }>();

  app.use('*', async (c, next) => {
    // `errorResponse` needs the dialect to read `mssql`/`oracle` error numbers.
    c.set('dialect', database.dialect);
    // anygrest serves one schema, so `Content-Profile` is only sent when the
    // request negotiated it with a profile header (`ApiRequest.hs:210-227`).
    c.set('profile', negotiatedByProfile(c.req.method, c.req.raw.headers, [schema.schema]));
    if (options.authenticate) {
      const allowed = await options.authenticate(c.req.raw);
      if (!allowed) return errorResponse(c, jwtTokenRequired(), false);
    }

    // Resolve the token before routing so 401s never touch the database.
    c.set('claims', authenticateRequest(c.req.raw, options.jwt, verifier));
    c.set('schemaName', schema.schema);
    await next();
    // Every response carries the CORS policy, `Vary` and — when the request
    // negotiated one — `Content-Profile`.
    if (c.finalized) c.res = finish(c.req.raw, c.res, protocolFor(c, schema, options));
  });

  // A CORS preflight is answered before the request reaches a route, so it
  // never 401s (auth) or 404s (an unknown table or path).
  app.use('*', async (c, next) => {
    if (!isPreflight(c.req.raw)) return next();
    return infoResponse(c.req.raw, TABLE_ALLOW, protocolFor(c, schema, options));
  });

  app.on(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'], '/:table', async (c) => {
    // The table is the first segment of the request path (`ApiRequest.hs:177-185`,
    // `getResource [table]`), see `requestPathSegments`.
    const [table = ''] = requestPathSegments(c.req.raw);
    if (!session) return handleRequest(c, database, schema, table, options, protocolFor(c, schema, options));

    // PostgREST runs every request in a transaction and applies the request
    // variables inside it, so the role switch and claims are request-local.
    const context = buildRequestContext(c, options.jwt);
    return withRequestContext(database.knex, session, context, (trx) =>
      withDebugTrace(trx, options.debug === true, () =>
        withPreRequest(trx, database.dialect, options.preRequest, () =>
          handleRequest(c, { knex: trx, dialect: database.dialect }, schema, table, options, protocolFor(c, schema, options)),
        ),
      ),
    );
  });

  // Every method is routed: an unsupported one must reach `callFunction` to
  // answer `405 PGRST101` (`ApiRequest.hs:183-196`), not Hono's 404.
  app.all('/rpc/:name', async (c) => {
    const [, name = ''] = requestPathSegments(c.req.raw);
    if (!session) return handleRpc(c, database, schema, name, protocolFor(c, schema, options));

    const context = buildRequestContext(c, options.jwt);
    return withRequestContext(database.knex, session, context, (trx) =>
      withPreRequest(trx, database.dialect, options.preRequest, () =>
        handleRpc(c, { knex: trx, dialect: database.dialect }, schema, name, protocolFor(c, schema, options)),
      ),
    );
  });

  if (options.openapi !== false) {
    app.get('/', (c) =>
      jsonResponse(buildOpenApi(schema), { status: 200, headers: { 'content-type': JSON_CONTENT_TYPE } }),
    );
  }

  // Hono's `c.json` sends a bare `application/json`; every JSON body here is the
  // PostgREST one, with the charset and an explicit byte length.
  //
  // The root, `/<table>` and `/rpc/<name>` all have routes, so a request that
  // reaches this handler has a path `getResource` cannot serve. The root is one
  // of PostgREST's resources (`ApiRequest.hs:177-184`), but anygrest's router
  // matches it itself, so what lands here is a depth-2-or-greater path — the
  // `_ -> Left InvalidResourcePath` case — and it answers `PGRST125`
  // (`Error.hs:124,171,198`).
  app.notFound((c) =>
    jsonResponse(
      { code: 'PGRST125', details: null, hint: null, message: 'Invalid path specified in request URL' },
      { status: 404, headers: { 'content-type': JSON_CONTENT_TYPE } },
    ),
  );

  app.onError((error, c) => errorResponse(c, error, options.debug === true));

  return {
    app,
    get schema() {
      return schema;
    },
    get schemaName() {
      return schema.schema;
    },
    get openapi() {
      return options.openapi === false ? null : buildOpenApi(schema);
    },
    async reload() {
      schema = await loadSchema(database, options);
    },
    async close() {
      await database.knex.destroy();
    },
  };
}

/**
 * The segments of the request path, each percent-decoded on its own.
 *
 * wai splits the path *before* decoding it (`ApiRequest.hs:113` passes
 * `pathInfo req` to `getResource`), so `/Escap3e%3B%20Workaround2` names one
 * segment — the table `Escap3e; Workaround2` — and a `%2F` stays inside the name
 * it was written in.
 *
 * The path itself comes from `rawRequestPath`: `new URL(request.url).pathname`
 * is the wrong text to split, because the `URL` parser turns `%2F` into a
 * separator and re-encodes what it does not allow. A path a server hands over
 * already decoded (`/a b/c`) has no escape left to protect and splits at its
 * `/` like any other.
 *
 * Only the table is read this way. The routes match on Hono's own decoded path
 * (`/:table`, `/rpc/:name`), and the query string goes to `searchParamsOf`.
 */
function requestPathSegments(request: Request): string[] {
  const trimmed = rawRequestPath(request).replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed === '' ? [] : trimmed.split('/').map(decodePathSegment);
}

/** One path segment: `%XX` read back alone, so a stray `%` cannot break the path. */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The media type an `Accept` header asks for on a table route. */
function responseMediaType(c: Context): MediaType {
  return negotiateMediaType(c.req.raw.headers.get('accept'), JSON_MEDIA_TYPES);
}

/**
 * The protocol options of this request: a server that exposes more than one
 * schema always names the negotiated one (`ApiRequest.hs:216`), a
 * single-schema server only does so once the request asked for its profile.
 */
function protocolFor(c: Context, schema: SchemaCache, options: AnygrestOptions): ProtocolOptions {
  return {
    schemaName: schema.schema,
    ...(options.cors ? { cors: options.cors } : {}),
    negotiatedByProfile: (c.get('profile') as boolean | undefined) === true,
  };
}

/**
 * `debug: true` logs the SQL a transaction issues, which is what a failing
 * request needs; the rows themselves are not logged. Knex shares the pool's
 * event emitter with the transaction, so the listener sees only this request.
 */
async function withDebugTrace<T>(trx: unknown, enabled: boolean, work: () => Promise<T>): Promise<T> {
  const client = (trx as { client?: { on?: unknown; removeListener?: unknown } }).client;
  const on = client?.on;
  const remove = client?.removeListener;
  if (!enabled || typeof on !== 'function' || typeof remove !== 'function') return work();
  const listener = (value: unknown): void => {
    const { sql, bindings } = value as { sql?: string; bindings?: unknown };
    console.error('[sql]', sql, bindings);
  };
  (on as (event: string, listener: (value: unknown) => void) => void).call(client, 'query', listener);
  try {
    return await work();
  } finally {
    (remove as (event: string, listener: (value: unknown) => void) => void).call(client, 'query', listener);
  }
}

/**
 * Runs the configured `db-pre-request` hook inside the request transaction, so
 * it sees the request variables and its error aborts the whole request.
 *
 * Engines that cannot call a function from a bare statement (MySQL, MariaDB,
 * SQLite) skip the hook; PostgreSQL/CockroachDB and MS SQL take a source
 * function, Oracle takes a PL/SQL procedure or a function.
 */
async function withPreRequest<T>(trx: unknown, dialect: Dialect, name: string | undefined, work: () => Promise<T>): Promise<T> {
  if (!name) return work();
  const raw = (trx as { raw?: (sql: string) => Promise<unknown> }).raw;
  if (typeof raw !== 'function') return work();
  const routine = quoteRoutine(dialect, name);
  let statement: string | null;
  switch (dialect) {
    case 'postgres':
    case 'cockroachdb':
    case 'redshift':
      statement = `select * from ${routine}()`;
      break;
    case 'mssql':
      statement = `exec ${routine}`;
      break;
    case 'oracle':
      statement = `begin ${routine}; end;`;
      break;
    default:
      statement = null;
  }
  if (statement === null) return work();
  try {
    await raw.call(trx, statement);
  } catch (error) {
    throw translateDbError(error, dialect);
  }
  return work();
}

/** Oracle stores unquoted names upper-case, so the hook is quoted the same way. */
function wrap(dialect: Dialect, name: string): string {
  return dialect === 'oracle' ? `"${name.toUpperCase()}"` : `"${name}"`;
}

/**
 * `db-pre-request` names a routine like PostgREST's `db-pre-request`, which is
 * resolved through `search_path` (`test.load_safeupdate` in the spec fixtures).
 * Each part is quoted on its own so a schema-qualified name is one identifier
 * per part rather than one literal name.
 */
function quoteRoutine(dialect: Dialect, name: string): string {
  return name.split('.').map((part) => wrap(dialect, assertIdentifier(part))).join('.');
}

async function loadSchema(database: DatabaseClient, options: AnygrestOptions): Promise<SchemaCache> {
  const schema = await introspectSchema(database.knex, database.dialect, { schema: options.context?.schema });
  if (!options.tables) return schema;

  const predicate =
    typeof options.tables === 'function'
      ? options.tables
      : (table: TableMeta) => (options.tables as string[]).includes(table.name);

  for (const [name, table] of [...schema.tables]) {
    if (!predicate(table)) schema.tables.delete(name);
  }
  for (const table of schema.tables.values()) {
    table.forward = table.forward.filter((relation) => schema.tables.has(relation.targetTable));
    table.reverse = table.reverse.filter((relation) => schema.tables.has(relation.sourceTable));
  }
  return schema;
}

async function handleRequest(
  c: Context,
  database: DbHandle,
  schema: SchemaCache,
  tableName: string,
  options: AnygrestOptions,
  protocol: ProtocolOptions,
): Promise<Response> {
  const table = schema.table(tableName);
  const method = c.req.method.toUpperCase();

  if (method === 'OPTIONS') return tableInfo(c, database, schema, tableName, protocol);

  if (!table) throw AnygrestError.notFound(tableName, schema.schema);
  if (method !== 'GET' && method !== 'HEAD' && !WRITE_METHODS.has(method)) {
    throw methodNotAllowed(c.req.raw, tableAllow(schema, tableName));
  }

  // PostgREST parses the *raw* query string and decodes every name and value
  // on its own (`QueryParams.hs:179`), so a pair with a stray `%` or a repeated
  // `select` still reaches the parser as it was written.
  const search = searchParamsOf(new URL(c.req.url).search);

  try {
    if (method === 'GET' || method === 'HEAD') {
      assertProfile(c.req.raw.headers, schema.schema, 'accept-profile');
      const query = parseReadQuery(tableName, search, c.req.raw.headers, schema);
      rejectInvalidPreferences(query);
      // With `url-use-legacy-target-names` off, naming an aliased embed by its
      // relation name is `PGRST108` (`Plan.hs:1105-1108` `findLegacyUsage`).
      if (options.urlUseLegacyTargetNames === false) {
        const legacy = legacyTargetNames(query.select, query.embeddings ?? []);
        if (legacy[0]) throw legacyTargetNameDisabled(legacy[0]);
      }
      // `Range` restricts the requested page exactly like `limit`/`offset`
      // (PostgREST `ApiRequest.hs:230-246`), only for `GET`.
      const range = parseRangeHeader(c.req.raw);
      const paged = range.lower !== null || query.limit !== undefined || query.offset !== undefined;
      const window = pageWindow(range, query.limit, query.offset);
      const result = await executeRead(database, schema, tableName, query, {
        maxRows: options.maxRows,
        offset: window.offset,
        ...(window.limit !== undefined ? { limit: window.limit } : {}),
        ...(query.ambientFilters ? { ambientFilters: query.ambientFilters } : {}),
        ...(query.ambientFilterPaths ? { ambientFilterPaths: query.ambientFilterPaths } : {}),
      });
      return readResponse(c, result, window.offset, paged, method === 'HEAD', {
        legacyNames: legacyTargetNames(query.select, query.embeddings ?? []),
        useLegacyTargetNames: options.urlUseLegacyTargetNames !== false,
      });
    }

    assertProfile(c.req.raw.headers, schema.schema, 'content-profile');
    const body = await readJsonBody(c);
    const { mutation } = parseRequest(tableName, method, search, c.req.raw.headers, body, schema);
    if (!mutation) {
      throw methodNotAllowed(c.req.raw, tableAllow(schema, tableName));
    }
    rejectInvalidPreferences(mutation.base.prefer);

    const query: QueryAST = {
      table: tableName,
      select: mutation.base.select,
      filters: mutation.base.filters,
      orders: mutation.base.orders,
      missing: mutation.base.prefer.missing,
      ...(mutation.base.prefer.count ? { count: mutation.base.prefer.count } : {}),
      ...(mutation.base.limit !== undefined ? { limit: mutation.base.limit } : {}),
      ...(mutation.base.offset !== undefined ? { offset: mutation.base.offset } : {}),
      ...(mutation.base.embeddings.length > 0 ? { embeddings: mutation.base.embeddings } : {}),
      ...(mutation.base.onConflict ? { onConflict: mutation.base.onConflict } : {}),
      ...(mutation.base.columns && mutation.base.columns.length > 0
        ? { columns: mutation.base.columns }
        : {}),
    };
    const maximum = options.maxRows;

    if (mutation.kind === 'insert') {
      const result = await insertRows(
        { database, schema, ...(maximum !== undefined ? { maxRows: maximum } : {}) },
        table,
        mutation.rows ?? [],
        query,
        mutation.base.prefer,
      );
      const status = mutation.base.prefer.resolution === 'merge-duplicates' ? 200 : 201;
      return mutationResponse(c, result, mutation.base.prefer, status, responseMediaType(c));
    }

    if (mutation.kind === 'update') {
      const result = await updateRows(
        { database, schema, ...(maximum !== undefined ? { maxRows: maximum } : {}) },
        table,
        mutation.patch ?? {},
        query,
        mutation.base.prefer,
        // `Prefer: handling`/`max-affected` until g6 parses them.
        c.req.raw.headers.get('prefer'),
      );
      return mutationResponse(c, result, mutation.base.prefer, 200, responseMediaType(c));
    }

    if (mutation.kind === 'replace') {
      const result = await replaceRows(
        { database, schema, ...(maximum !== undefined ? { maxRows: maximum } : {}) },
        table,
        mutation.rows ?? [],
        query,
        mutation.base.prefer,
      );
      // `201` when the row was inserted, `200` when it replaced one
      // (`Response.hs:148-164`, the `PUT` arm).
      const written = writeResponse({
        kind: 'replace',
        table,
        prefer: mutation.base.prefer,
        outcome: { rows: result.rows, count: result.count ?? null, created: result.created === true },
        dialect: database.dialect,
        search,
      });
      return mutationResponse(c, result, mutation.base.prefer, written.status, responseMediaType(c), written);
    }

    const result = await deleteRows(
      { database, schema, ...(maximum !== undefined ? { maxRows: maximum } : {}) },
      table,
      query,
      mutation.base.prefer,
      // `Prefer: handling`/`max-affected` until g6 parses them.
      c.req.raw.headers.get('prefer'),
    );
    return mutationResponse(c, result, mutation.base.prefer, 200, responseMediaType(c));
  } catch (error) {
    // The parser reports PostgREST error codes itself (`PGRST100`, `PGRST123`,
    // `PGRST200`); anything else is a driver failure.
    if (error instanceof AnygrestError) throw error;
    if (error instanceof QueryParseError) {
      throw new AnygrestError(error.status, error.code, error.message, error.details);
    }
    throw translateDbError(error, database.dialect, tableName);
  }
}

/**
 * `handling=strict` refuses the tokens of `Prefer` PostgREST does not know:
 * `400 PGRST122` with the invalid tokens joined in `details`
 * (`ApiRequest.hs:122-125`, `Error.hs` `InvalidPreferences`). Without
 * `handling=strict` they are ignored, which is the default.
 */
function rejectInvalidPreferences(prefer: { handling?: 'strict' | 'lenient'; invalidPreferences?: string[] }): void {
  if (prefer.handling !== 'strict' || !prefer.invalidPreferences?.length) return;
  throw new AnygrestError(
    400,
    'PGRST122',
    'Invalid preferences given with handling=strict',
    `Invalid preferences: ${prefer.invalidPreferences.join(', ')}`,
  );
}

/**
 * The body of an `/rpc/:name` call: JSON is parsed, form-urlencoded is kept as a
 * string for `callFunction` to read as arguments, and anything else is passed
 * through as the bare text of a single unnamed argument (`RpcBody`).
 */
async function rpcBody(contentType: string | null, text: string | null): Promise<unknown> {
  if (text === null) return null;
  const media = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (media === 'application/x-www-form-urlencoded') return text;
  if (media === 'text/plain' || (media !== '' && media !== 'application/json' && !media.endsWith('+json'))) {
    return text;
  }
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AnygrestError(400, 'PGRST102', 'Failed to parse request body as JSON');
  }
}

/**
 * `GET|POST /rpc/:name` — calls a database function (Supabase `supabase.rpc()`).
 */
async function handleRpc(
  c: Context,
  database: DbHandle,
  schema: SchemaCache,
  name: string,
  protocol: ProtocolOptions,
): Promise<Response> {
  const method = c.req.method.toUpperCase();
  // PostgREST answers `OPTIONS /rpc/:name` without calling the routine.
  if (method === 'OPTIONS') return infoResponse(c.req.raw, rpcAllow(schema, name), protocol);

  const url = new URL(c.req.url);
  const search = searchParamsOf(url.search);
  // A routine call takes a JSON, form-urlencoded or bare text body
  // (`callFunction` parses all three), so the raw text is passed through.
  const contentType = c.req.raw.headers.get('content-type');
  const preferHeader = parsePrefer(c.req.raw.headers.get('prefer'));
  // A routine answers JSON only; an `Accept` naming any other type is a `406`
  // (`Plan/Negotiate.hs`, `SchemaCache.hs:1005-1013`).
  const mediaType = negotiateMediaType(c.req.raw.headers.get('accept'), SCALAR_MEDIA_TYPES);
  const singular = mediaType === 'singular-json' || mediaType === 'singular-json-strip';
  const text = method === 'POST' ? await c.req.text() : null;
  const body = method === 'POST' ? await rpcBody(contentType, text) : null;
  const result = await callFunction(database, schema, name, search, body, method, {
    ...(contentType !== null ? { contentType } : {}),
    ...(text !== null ? { text } : {}),
    ...(preferHeader ? { count: preferHeader.count } : {}),
    ...(singular ? { object: true } : {}),
  });

  // The `Content-Range` of a function result follows the same rule as a read
  // (PostgREST `Response.hs` `CallReadPlan`), with the total the routine
  // reports when `count=` was asked for.
  // A table function's result is a page of a larger set, so it is a `206`; a
  // scalar routine answers the whole result (`Response.hs` `CallReadPlan`).
  const setReturning = !result.scalar && (result.total !== null || search.has('limit')
    || search.has('offset'));
  const status = setReturning ? 206 : 200;
  const start = Number(search.get('offset') ?? 0);
  const contentRange = contentRangeH(start, start + result.rows.length - 1, result.total ?? result.rows.length);
  const headers = new Headers({
    'content-type': contentTypeOf(mediaType),
    'content-range': contentRange,
  });
  const payload = result.scalar ? scalarValue(result.rows[0]) : result.rows;
  // A routine's body is a JSON document too, so `nulls=stripped` applies.
  const stripped = mediaType === 'array-json-strip' || mediaType === 'singular-json-strip';
  const response = jsonResponse(stripped ? stripNulls(payload) : payload, { status, headers });
  return method === 'HEAD' ? headResponse(response) : response;
}

/** The `Allow` methods of a table route; any other method is a `PGRST117`. */
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/**
 * The PostgREST version anygrest answers as (`postgrest.cabal:3` `version: 17`),
 * which the suite builds its `Warning: 299` agent from (`QuerySpec.hs:1340`).
 */
const POSTGREST_VERSION = '17';

/**
 * `PostgRESTvX.Y` for the `Warning: 299` agent, derived like `Version.hs`
 * `prettyVersion`: the first two version components joined by `.`, plus
 * ` (pre-release)` when there is only one component (`isPreRelease`). `App.hs:294`
 * then drops every space, so a pre-release is `PostgRESTv17(pre-release)`.
 */
function warningAgent(version: string): string {
  const parts = version.split('.');
  const pretty = parts.length === 1 ? `${parts[0]} (pre-release)` : parts.slice(0, 2).join('.');
  return `PostgRESTv${pretty.replaceAll(' ', '')}`;
}

const WARNING_AGENT = warningAgent(POSTGREST_VERSION);

/**
 * `PGRST108` for a legacy target name when `url-use-legacy-target-names` is
 * off (`Plan.hs:1105-1108` `findLegacyUsage`, `QuerySpec.hs:1960-1970`).
 */
function legacyTargetNameDisabled(name: { written: string; alias: string }): AnygrestError {
  return new AnygrestError(
    400,
    'PGRST108',
    `'${name.written}' is not an embedded resource in this request`,
    'Target names are not allowed in filters if they have an alias',
    `Change '${name.written}' to '${name.alias}' in filters, orders or limits.`,
  );
}

/**
 * `OPTIONS /:table` — PostgREST's INFO answer (`Response.hs:238`): `200` with
 * `Allow` and `Access-Control-Allow-Origin: *`, for any table name. An unknown
 * table is a `404 PGRST205` once the schema cache is available.
 */
async function tableInfo(
  c: Context,
  database: DbHandle,
  schema: SchemaCache,
  tableName: string,
  protocol: ProtocolOptions,
): Promise<Response> {
  void database;
  if (!schema.table(tableName)) throw AnygrestError.notFound(tableName, schema.schema);
  return infoResponse(c.req.raw, tableAllow(schema, tableName), protocol);
}

/** A scalar function's single column, without its name. */
function scalarValue(row: Record<string, unknown> | undefined): unknown {
  if (!row) return null;
  const values = Object.values(row);
  return values.length > 0 ? values[0] : null;
}

/**
 * Builds the request state stored in the database. Without `jwt` options the
 * connecting role is used and the claims are empty (PostgREST's anon request).
 */
function buildRequestContext(c: Context, jwt: JwtOptions | undefined): RequestContext {
  const headers = headerObject(c.req.raw.headers);
  const claims = (c.get('claims') as Claims | undefined) ?? {};
  const requested = typeof claims.role === 'string' ? claims.role : undefined;
  const role = requested ? (jwt?.roles?.[requested] ?? requested) : undefined;
  const url = new URL(c.req.url);
  const timezone = readTimezone(c.req.raw.headers.get('prefer'));

  return {
    claims: role ? claimsWithRole(claims, role) : claims,
    role: role ?? undefined,
    method: c.req.method.toUpperCase(),
    path: `${url.pathname}${url.search}`,
    headers,
    cookies: parseCookies(headers),
    ...(timezone ? { timezone } : {}),
  };
}

function createSession(database: DatabaseClient, options: AnygrestOptions): DialectSession | null {
  if (!supportsSessionContext(database.dialect)) return null;
  return sessionFor(database.dialect, options.context ?? {});
}

function createVerifier(jwt: JwtOptions | undefined): JwtVerifier | null {
  if (!jwt) return null;
  if (jwt.verifier) return jwt.verifier;
  // Without a secret or public key no token can be verified; requests that
  // send one get PGRST300 (PostgREST's `JwtSecretMissing`) from
  // `authenticateRequest`.
  if (!jwt.secret && !jwt.publicKey) return null;
  return createJwtVerifier(verifierOptions(jwt));
}

/** The verifier settings for a `jwt` option (`jwt-aud`, `jwt-secret`, role claim). */
function verifierOptions(jwt: JwtOptions): JwtVerifierOptions {
  return {
    ...(jwt.secret ? { secret: jwt.secret } : {}),
    ...(jwt.publicKey ? { publicKey: jwt.publicKey } : {}),
    ...(jwt.algorithms ? { algorithms: jwt.algorithms } : {}),
    // `aud` is opt-in: enforced only when `jwt-aud` is configured (`Config.hs:79`).
    ...(jwt.audience ? { audience: jwt.audience } : {}),
  };
}

/**
 * Returns the verified claims for the request, throwing the PostgREST errors
 * for a request that lacks a JWT secret (PGRST300), a token (PGRST302) or a
 * valid token (PGRST301/PGRST303). The claims always carry the role the request
 * runs as (`request.jwt.claims.role`, `Auth/Jwt.hs:122-130`).
 */
function authenticateRequest(request: Request, jwt: JwtOptions | undefined, verifier: JwtVerifier | null): Claims {
  if (!jwt) return {};

  const header = request.headers.get('authorization') ?? '';
  const lower = header.toLowerCase();
  if (!lower.startsWith('bearer')) {
    // No bearer token (no header, or a non-Bearer scheme): anonymous request.
    return anonymousClaims(jwt.anonymousRole, jwt.required);
  }
  // A bare `Authorization: Bearer` carries an empty token (`Auth/Jwt.hs:90`).
  const token = header.trim().toLowerCase() === 'bearer' ? '' : header.slice(6).trim();
  const claims = verifyToken(token, jwt, verifier);
  const role = requestRole(claims, jwt.roleClaimKey ?? '$.role', jwt.anonymousRole);
  return claimsWithRole(claims, role);
}

/**
 * The verified claims of a token. Without a key no token can be verified, so
 * any token is PGRST300 (`Auth/JwtCache.hs:62-63`). `jwt.required === false`
 * is the legacy "do not require a token" switch: a rejected token then yields
 * no claims (the request runs as the connecting role) instead of a 401.
 */
function verifyToken(token: string, jwt: JwtOptions, verifier: JwtVerifier | null): Claims {
  if (!verifier) {
    if (jwt.required === false) return {};
    throw jwtSecretMissing();
  }

  // The custom verifier checks the signature (PostgREST's decoding and claim
  // validation still apply); the built-in one verifies against secret/publicKey.
  const result = decodeJwt(token, verifierOptions(jwt), jwt.verifier);
  if ('error' in result) {
    if (jwt.required === false) return {};
    throw jwtRejected(result.error);
  }
  return result.claims;
}

function headerObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function readTimezone(prefer: string | null): string | undefined {
  if (!prefer) return undefined;
  for (const part of prefer.split(',')) {
    const [key, value] = part.split('=');
    if (key?.trim().toLowerCase() === 'timezone' && value) return value.trim();
  }
  return undefined;
}

async function readJsonBody(c: Context): Promise<unknown> {
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE' || method === 'OPTIONS') return null;
  const text = await c.req.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AnygrestError(400, 'PGRST102', 'Failed to parse request body as JSON');
  }
}

/**
 * Rejects a request that names another schema than the one this instance
 * serves. Only PostgreSQL-style servers expose several, anygrest serves one;
 * the header is optional and a matching value changes nothing.
 */
function assertProfile(headers: Headers, served: string, name: 'accept-profile' | 'content-profile'): void {
  const profile = headers.get(name);
  if (profile === null || profile.trim() === '' || profile.trim() === served) return;
  throw AnygrestError.unknownProfile([served]);
}

function readResponse(
  c: Context,
  result: ReadResult,
  offset: number,
  partial: boolean,
  head: boolean,
  legacy?: { legacyNames: Array<{ written: string; alias: string }>; useLegacyTargetNames: boolean },
): Response {
  // `Accept` decides the shape of a read (`Plan/Negotiate.hs`): JSON or one
  // object, and a table read may also be `text/csv` (`Query/SqlFragment.hs:208`,
  // the CSV handler `SchemaCache.hs:1005-1013` adds to every relation). No
  // acceptable type is a `406 PGRST107`.
  const mediaType = responseMediaType(c);
  const single = mediaType === 'singular-json' || mediaType === 'singular-json-strip';
  const csv = mediaType === 'csv';
  const headers = new Headers({ 'content-type': contentTypeOf(mediaType) });
  // A legacy target name (`tasks.order` on `the_tasks:tasks`) is allowed with a
  // `Warning: 299` (`Plan.hs:1099-1108`, `Response.hs`); the config disables it.
  const warning = legacy ? legacyTargetNameWarning(legacy.legacyNames, WARNING_AGENT) : undefined;
  if (warning !== undefined) headers.set('warning', warning);
  // Every read carries `Content-Range`; it is only fully known with a count.
  const { status, contentRange } = rangeStatus(offset, result.rows.length, result.count, partial);
  headers.set('content-range', contentRange);
  // `Content-Location` names the resource the page was read from
  // (`Response.hs:69-77`), with the query string canonicalised.
  const url = new URL(c.req.url);
  headers.set('content-location', contentLocation(url.pathname, url.searchParams));

  // `nulls=stripped` drops every `null` field before the document is written
  // (`NullsStripSpec.hs`).
  const rows = mediaType === 'array-json-strip' ? (stripNulls(result.rows) as Record<string, unknown>[]) : result.rows;
  const response = csv
    ? csvResponse(result.rows, { status, headers })
    : single
      ? result.rows.length === 0
        ? jsonResponse(singularNoRows(), { status: 406, headers })
        : result.rows.length > 1
          ? jsonResponse(singularMultiple(result.rows.length), { status: 406, headers })
          : jsonResponse(
              mediaType === 'singular-json-strip' ? stripNulls(result.rows[0]) : result.rows[0],
              { status, headers },
            )
      : jsonResponse(rows, { status, headers });
  return head ? headResponse(response) : response;
}

function mutationResponse(
  c: Context,
  result: { rows: Record<string, unknown>[]; count: number | null },
  prefer: {
    returnRepresentation: boolean;
    count: 'exact' | 'planned' | 'estimated' | null;
    resolution?: 'merge-duplicates' | 'ignore-duplicates' | null;
  },
  status: number,
  mediaType: MediaType = 'json',
  written?: WriteResponse,
): Response {
  const head = c.req.method.toUpperCase() === 'HEAD';
  const singular = mediaType === 'singular-json' || mediaType === 'singular-json-strip';
  const csv = mediaType === 'csv';
  // `nulls=stripped` drops every `null` field of the written rows too
  // (`NullsStripSpec.hs`).
  const rows = mediaType === 'array-json-strip' ? (stripNulls(result.rows) as Record<string, unknown>[]) : result.rows;
  // The answer keeps the negotiated type even when no representation is sent.
  const headers = new Headers({ 'content-type': contentTypeOf(mediaType) });
  // A `PUT` decides its own status, headers and body (`write-read.ts`).
  if (written) {
    if (written.contentLocation) headers.set('content-location', written.contentLocation);
    if (written.location) headers.set('location', written.location);
    if (written.contentRange) headers.set('content-range', written.contentRange);
    if (written.preferenceApplied) headers.set('preference-applied', written.preferenceApplied);
    if (!written.sendBody) return new Response(null, { status: written.status, headers });
    const payload = singular ? result.rows[0] : rows;
    const body = singular && mediaType === 'singular-json-strip' && payload !== undefined
      ? stripNulls(payload)
      : payload;
    const response = csv
      ? csvResponse(result.rows, { status: written.status, headers })
      : jsonResponse(body ?? null, { status: written.status, headers });
    return head ? headResponse(response) : response;
  }
  if (prefer.count) {
    // PostgREST renders an empty range as `*` (e.g. `*/*` or `*/0`); a
    // representation-less response (204) always has the empty range and reports
    // the affected row count as its total.
    const range = result.rows.length === 0 ? '*' : `0-${result.rows.length - 1}`;
    const total = result.count === null ? '*' : String(result.count);
    headers.set('content-range', `${range}/${total}`);
  }
  if (prefer.returnRepresentation) headers.set('preference-applied', 'return=representation');
  if (prefer.resolution) {
    // PostgREST lists the resolved preference first:
    // `resolution=merge-duplicates, return=representation`.
    const applied = `resolution=${prefer.resolution}`;
    const current = headers.get('preference-applied');
    headers.set('preference-applied', current ? `${applied}, ${current}` : applied);
  }

  // PostgREST reads a singular `Accept` after the write too and answers with
  // the single written row (`PGRST116` when there is none, `PGRST116` when
  // several), even without `Prefer: return=representation`. A `text/csv`
  // `Accept` renders the written rows as CSV.
  const response = singular
    ? result.rows.length === 0
      ? jsonResponse(singularNoRows(), { status: 406, headers })
      : result.rows.length > 1
        ? jsonResponse(singularMultiple(result.rows.length), { status: 406, headers })
        : jsonResponse(
            mediaType === 'singular-json-strip' ? stripNulls(result.rows[0]) : result.rows[0],
            { status, headers },
          )
    : prefer.returnRepresentation
      ? csv
        ? csvResponse(result.rows, { status, headers })
        : jsonResponse(rows, { status, headers })
      : new Response(null, { status: 204, headers });
  return head ? headResponse(response) : response;
}

function singularNoRows(): Record<string, unknown> {
  return {
    code: 'PGRST116',
    details: 'The result contains 0 rows',
    hint: null,
    message: 'Cannot coerce the result to a single JSON object',
  };
}

function singularMultiple(rows: number): Record<string, unknown> {
  return {
    code: 'PGRST116',
    details: `The result contains ${rows} rows`,
    hint: null,
    message: 'Cannot coerce the result to a single JSON object',
  };
}

function errorResponse(c: Context, error: unknown, debug: boolean): Response {
  if (error instanceof AnygrestError) {
    // `Allow` on a 405, `Content-Range` on a 416, `WWW-Authenticate` on a 401
    // (PostgREST `Error.hs`); the headers are post-processed so the protocol
    // layer (`Vary`, CORS) still merges into them.
    const headers = new Headers({ 'content-type': JSON_CONTENT_TYPE, ...error.headers });
    const response = jsonResponse(error.toJSON(), { status: error.status, headers });
    return c.req.method.toUpperCase() === 'HEAD' ? headResponse(response) : response;
  }
  // A query-string parse error carries PostgREST's own code and status
  // (`PGRST100` and friends); the parser throws it before a handler wraps it
  // (`/rpc/:name` parses its parameters in `callFunction`).
  if (error instanceof QueryParseError || (error instanceof Error && error.name === 'QueryParseError')) {
    const parseError = error as QueryParseError;
    const body = { code: parseError.code, details: parseError.details, hint: null, message: parseError.message };
    return jsonResponse(body, { status: parseError.status, headers: { 'content-type': JSON_CONTENT_TYPE } });
  }
  if (debug) console.error(error);
  // A driver failure that escaped a handler is translated like any other, so a
  // known SQLSTATE keeps its code and the statement is never echoed. Anything
  // else is PostgREST's opaque 500 (`Error.hs:490-500`).
  const translated = isDbError(error) ? translateDbError(error, dialectOf(c)) : null;
  if (translated) {
    return jsonResponse(translated.toJSON(), {
      status: translated.status,
      headers: { 'content-type': JSON_CONTENT_TYPE, ...translated.headers },
    });
  }
  return jsonResponse(
    { code: 'PGRST500', details: null, hint: null, message: 'Internal server error' },
    { status: 500, headers: { 'content-type': JSON_CONTENT_TYPE } },
  );
}

/** True for an error that came from a driver/knex, not from anygrest itself. */
function isDbError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; errno?: unknown; number?: unknown; errorNum?: unknown };
  return (
    typeof err.code === 'string' ||
    typeof err.errno === 'number' ||
    typeof err.number === 'number' ||
    typeof err.errorNum === 'number'
  );
}

/** The dialect stashed on the context by the routing middleware. */
function dialectOf(c: Context): Dialect {
  return ((c.get as (key: string) => unknown)('dialect') as Dialect | undefined) ?? 'postgres';
}

function buildOpenApi(schema: SchemaCache): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const paths: Record<string, unknown> = {};

  for (const table of schema.tables.values()) {
    const columns: Record<string, unknown> = {};
    for (const column of table.columns) {
      columns[column.name] = {
        type: mapOpenApiType(column.dataType),
        ...(column.nullable ? { nullable: true } : {}),
      };
    }
    properties[table.name] = {
      type: 'object',
      properties: columns,
      required: table.columns.filter((column) => !column.nullable).map((column) => column.name),
    };
    paths[`/${table.name}`] = {
      get: { operationId: `get${table.name}`, responses: { 200: { description: 'OK' } } },
      post: { operationId: `post${table.name}`, responses: { 201: { description: 'Created' } } },
      patch: { operationId: `patch${table.name}`, responses: { 204: { description: 'No Content' } } },
      delete: { operationId: `delete${table.name}`, responses: { 204: { description: 'Deleted' } } },
    };
  }

  return {
    openapi: '3.0.3',
    info: { title: 'anygrest', version: '0.1.0' },
    paths,
    components: { schemas: properties },
  };
}

function mapOpenApiType(dataType: string | null | undefined): string {
  const type = (dataType ?? '').toLowerCase();
  if (/int|serial/.test(type)) return 'integer';
  if (/real|float|double|numeric|decimal/.test(type)) return 'number';
  if (/bool/.test(type)) return 'boolean';
  if (/json/.test(type)) return 'object';
  if (/date|time/.test(type)) return 'string';
  if (/blob|binary|bytea/.test(type)) return 'string';
  return 'string';
}
