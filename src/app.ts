import {
  anonymousClaims,
  claimsWithRole,
  createJwtVerifier,
  createKeySet,
  decodeJwt,
  JwtAuthError,
  jwtRejected,
  jwtSecretMissing,
  jwtTokenRequired,
  JwtCache,
  requestRole,
  unauthorized,
  validateClaims,
  type Claims,
  type JwtVerifier,
  type JwtVerifierOptions,
  type KeySet,
} from './auth/jwt.js';
import { defineSafeProperty, dialectFamily, type Database as DatabaseClient, type DbHandle, type Dialect } from './db/knex.js';
import { capabilitiesOf, specFor } from './dialects/registry.js';
import { explainFor, type ExplainResult } from './db/explain.js';
import { decodePlanMediaType, planContentType, type PlanRequest } from './http/plan-media.js';
import { unrefPoolInterval } from './db/pool-timers.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileRoutes,
  isResponse,
  matchRoute,
  type CompiledRoute,
  type HookContext,
  type HookFilter,
  type HookRouteContext,
  type Hooks,
  type Routes,
  type Row,
} from './hooks.js';
import { applyHookFilters } from './query/hook-filters.js';
import {
  DEFAULT_SCHEMA,
  assertOracleIdentifier,
  deserializeSchemaCaches,
  introspectSchema,
  serializeSchemaCaches,
  type LegacyHandler,
  type SchemaCache,
  type TableMeta,
} from './db/schema.js';
import {
  parseCookies,
  sessionFor,
  supportsSessionContext,
  withRequestContext,
  type ContextOptions,
  type DialectSession,
  type GucOverrides,
  type RequestContext,
  type TransactionMode,
} from './db/session.js';
import { AnygrestError, errorResponseInit, errorVerbosity, translateDbError, type ErrorVerbosity } from './errors.js';
import {
  drainRequestBody,
  limitRequestBody,
  readRequestBody,
  refuseOversizedBody,
  resolveBodyLimit,
  type BodyLimit,
} from './http/body-limit.js';
import { applyGucHeaders, applyGucStatus, decodeGucHeaders, decodeGucStatus } from './http/guc.js';
import {
  apacheTimestamp,
  clientAddress,
  httpVersionOf,
  logAccess,
  parseLogLevel,
  stderrLogger,
  type LogLevel,
  type Logger,
} from './log.js';
import {
  JSON_CONTENT_TYPE,
  SINGULAR_JSON_CONTENT_TYPE,
  TABLE_ALLOW,
  contentLocation,
  contentTypeOf,
  csvResponse,
  customHandlerOf,
  emptyResponse,
  finish,
  headResponse,
  infoResponse,
  invalidRange,
  jsonResponse,
  isPreflight,
  methodNotAllowed,
  negotiateHandler,
  negotiateMediaType,
  negotiatedByProfile,
  pageWindow,
  parseRangeHeader,
  rangeStatus,
  rpcAllow,
  acceptMediaType,
  wholeRangeStatus,
  serverTimings,
  readOnlyAllow,
  tableAllow,
  JSON_MEDIA_TYPES,
  sameMediaType,
  stripNulls,
  parseHttpAccept,
  type CorsOptions,
  type MediaType,
  type PageRange,
  type ProtocolOptions,
  type ServerTimingPhase,
} from './http/response.js';
import { createFetch, stripRoutePrefix, type RequestListener, type RouterRequest } from './router.js';
import {
  DEFAULT_OPENAPI_CACHE_MAX_ENTRIES,
  OPENAPI_CONTENT_TYPE,
  OpenApiCache,
  buildOpenApi,
  emptySchema,
  loadOpenApiMeta,
  normalizedRootSpec,
  openApiCacheKey,
  openApiDisabled,
  openApiModeOf,
  openApiRoute,
  runRootSpec,
  visibleSchema,
  type OpenApiMode,
} from './openapi.js';
import type { PreferOptions, QueryAST } from './query/ast.js';
import { QueryParseError } from './query/ast.js';
import { hasLimitZero, parsePrefer, parameterRange, rangeIsEmpty } from './query/parser.js';
import {
  legacyTargetNameWarning,
  legacyTargetNames,
  parseReadQuery,
  parseRequest,
  rawRequestPath,
  searchParamsOf,
} from './query/request.js';
import { executeRead, handlerStatement, type ReadResult } from './sql/read.js';
import { callFunction } from './sql/rpc.js';
import { bodyArguments, mediaOf, rpcQueryParameters, routineTxMode } from './sql/rpc-read.js';
import { assertIdentifier } from './sql/select.js';
import { deleteRows, insertRows, replaceRows, updateRows, type WriteContext } from './sql/write.js';
import { insertLocation, singularityError, writeResponse, type WriteResponse } from './sql/write-read.js';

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
   * Renames a verified token's role claim before it is used as the database
   * role, e.g. `{ anon: 'c##anon' }` for Oracle's `C##` common roles. This is
   * a transform, not an allow-list: a claim value that is not a key of the map
   * is used verbatim as the database role, exactly like PostgREST uses the
   * `role` claim (`jwt-role-claim-key`). The token issuer thus chooses the
   * role; the database's grants and row-level security decide what it may do.
   */
  roles?: Record<string, string>;
  /** JSON path of the role claim (`jwt-role-claim-key`, default `$.role`). */
  roleClaimKey?: string;
  /**
   * `true` (default) keeps PostgREST's rules: a request without a usable role
   * claim runs as `anonymousRole`, or answers 401 PGRST302 when none is set.
   * `false` is anygrest's legacy switch that lets a request with *no* token
   * run as the connecting role when no `anonymousRole` is set. A token that
   * is sent is always verified: an invalid, malformed or expired one is 401
   * PGRST301/PGRST303 whatever this flag says.
   */
  required?: boolean;
  /** Use a custom verifier instead of `secret` / `publicKey`. */
  verifier?: JwtVerifier;
  /**
   * Tokens whose claims are remembered for the life of the process
   * (`jwt-cache-max-entries`). Caching is opt-in: `0`/absent verifies every
   * request, which is what a spec run with a small cache expects.
   */
  cacheMaxEntries?: number;
}

export interface AnygrestOptions {
  /**
   * Expose the schema cache over `GET /` as OpenAPI. Default: false.
   * `GET /` is unauthenticated and publishes the schema, so it is opt-in.
   */
  openapi?: boolean;
  /**
   * Provider tool layer that stands in front of PostgREST and caches failing
   * requests (`Config.hs` `Proxy`, `PGRST_OPENAPI_SERVER_PROXY_URI`). When set,
   * the document's `host`/`basePath`/`schemes` describe the proxy instead of
   * this server (`Response/OpenAPI.hs` `proxyUri`).
   */
  openApiServerProxyUri?: string;
  /**
   * `openapi-mode` (`PGRST_OPENAPI_MODE`, `Config.hs:158-165`): `follow-privileges`
   * (default) lists only the tables and routines the request's role may use,
   * `ignore-privileges` lists every relation of the served schema, and
   * `disabled` answers the root with `404 PGRST126`.
   */
  openApiMode?: OpenApiMode;
  /**
   * Entries of the generated-OpenAPI-document cache (anygrest extension;
   * PostgREST rebuilds the document on every `GET /`). The cache is keyed by
   * the schema cache's content digest and the role the document was filtered
   * for, so `reload()` and a different role's request rebuild rather than
   * read a stale or over-broad document. Default: 32 entries; `0` (or a
   * negative value) disables the cache and restores the per-request rebuild.
   */
  openApiCacheMaxEntries?: number;
  /**
   * Serve `GET /` with `security` / `securityDefinitions` pointing at the JWT
   * header (`Config.hs` `configOpenApiSecurityActive`, `PGRST_OPENAPI_SECURITY_ACTIVE`).
   */
  openApiSecurityActive?: boolean;
  /**
   * A routine whose single-row result replaces the generated document at `/`
   * (`db-root-spec`, `PGRST_DB_ROOT_SPEC`; `ApiRequest.hs:180-183`). The
   * routine is resolved like `db-pre-request`, through `search_path`.
   */
  rootSpec?: string;
  /**
   * The API title of `GET /`. Default: the served schema's `COMMENT ON SCHEMA`,
   * else the table name in capitals (`Response/OpenAPI.hs` `postgrestSpec`,
   * `schemaDescription`).
   */
  openApiTitle?: string;
  /**
   * The API description of `GET /`. Default: the served schema's
   * `COMMENT ON SCHEMA`, else `This is a dynamic API generated by anygrest`.
   */
  openApiDescription?: string;
  /**
   * The release whose `info.version` and documentation URL the document
   * reports (`Version.hs` `prettyVersion`/`docsVersion`). Defaults to the
   * `package.json` version; a one-component value (`17`) is a pre-release and
   * links the `latest` documentation.
   */
  openApiVersion?: string;
  /**
   * Tables that may be exposed. Defaults to every table found by
   * introspection. Useful to hide internal tables.
   */
  tables?: string[] | ((table: TableMeta) => boolean);
  /** Upper bound for `limit` (PostgREST `db-max-rows`). */
  maxRows?: number;
  /**
   * Serve aggregate selects (`count()`, `col.sum()`, …) — PostgREST
   * `db-aggregates-enabled`, off by default; a request using one is then
   * `PGRST123`.
   */
  dbAggregates?: boolean;
  /**
   * Offer the query-plan media type `application/vnd.pgrst.plan`
   * (PostgREST `db-plan-enabled`, off by default). With it off the plan media
   * type is not offered and the request answers `406 PGRST107`.
   */
  dbPlanEnabled?: boolean;
  /**
   * Send `Server-Timing` with the measured phases (PostgREST
   * `server-timing-enabled`, on by default).
   */
  serverTiming?: boolean;
  /**
   * `client-error-verbosity` (`Config.hs` `Verbosity`): `minimal` (the default,
   * unlike PostgREST) answers an error with only `code` and `message`;
   * `normal`/`verbose` add `details` and `hint`.
   */
  clientErrorVerbosity?: ErrorVerbosity;
  /**
   * Largest request body accepted, in bytes (anygrest extension; PostgREST has
   * no body limit). Default: 10 MiB (`DEFAULT_MAX_BODY_BYTES`), the size a
   * common reverse proxy allows by default. A `Content-Length` over the limit
   * is refused before the body is read; a body without one (chunked) is read
   * up to the limit and no further. Either way the answer is
   * `413 PGRST113 "Request body is too large"`, and it applies to every route:
   * table writes (JSON, CSV, form-urlencoded), `/rpc/<name>` (JSON, form, bare
   * text, `application/octet-stream`) and the `Request` a `beforeRequest` hook
   * or a custom route receives. `0` or `Infinity` disables the limit.
   */
  maxBodyBytes?: number;
  /**
   * Rows one insert statement writes (anygrest extension). A payload larger
   * than this is written in consecutive statements of at most this many rows,
   * inside the request's single transaction (so a failing row still rolls the
   * whole batch back). PostgreSQL/SQLite also cap a statement at the engine's
   * 65535 bound parameters, which a row wider than a few columns reaches long
   * before the default 10 MiB body limit does. Unset: the whole payload is one
   * statement, up to that parameter limit. Must be a positive integer.
   */
  maxInsertRows?: number;
  /**
   * Roll every request's transaction back unless it asked for `Prefer:
   * tx=commit` (PostgREST `db-tx-rollback-all`). The suite runs its write
   * specs this way so the fixtures do not drift (`MainTx.hs`
   * `rollbackRequested`).
   */
  txRollbackAll?: boolean;
  /**
   * Honour `Prefer: tx=commit` / `Prefer: tx=rollback` (PostgREST
   * `db-tx-allow-override`, default `true`). With it off, `tx=` is not a
   * preference at all: it is neither applied nor echoed back, and only
   * `txRollbackAll` decides (`Preferences.hs:135` `fromHeaders`).
   *
   * PostgREST spells the two switches as one `db-tx-end`
   * (`commit | commit-allow-override | rollback | rollback-allow-override`,
   * `Config.hs` `TxEnd`): `commit` and `rollback` each turn the override *off*.
   * The spec suite runs that mode (`start-worker.ps1 -NoRollbackOverride`), so
   * `UpdateSpec.hs:131` "can update multiple items" sends `Prefer: tx=commit`
   * without expecting it back.
   */
  txAllowOverride?: boolean;
  /** Called for every request; return `false` to reject with 401. */
  authenticate?: (request: Request) => boolean | Promise<boolean>;
  /**
   * JWT authentication. Claims are exposed to the database for every request
   * (`request.jwt.claims`, `role`, `request.method`, …) and the request runs as
   * the token's role. Only available on engines with session variables.
   */
  jwt?: JwtOptions;
  /** Database-side names for the request context (Oracle namespace, package…). */
  context?: ContextOptions;
  /**
   * SQL function run inside every request's transaction before the request
   * itself (PostgREST `db-pre-request`). It sees the request variables
   * (`request.jwt.claims`, …) and may raise an error to reject the request.
   */
  preRequest?: string;
  /**
   * Diagnostic logging to stderr, off by default. On, every transaction's SQL
   * is logged together with its bound values (request data, JWT-derived
   * claims, PII) and unexpected failures are logged in full. Enable it for a
   * debugging session only; never in a server that handles real users' data.
   */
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
   * Schemas served at once (PostgREST `db-schemas`). `context.schema` is the
   * first when given, `public` otherwise. A request picks one with
   * `Accept-Profile` (reads) or `Content-Profile` (writes); without a profile
   * header the first schema is used. A profile naming a schema not in this list
   * is `406 PGRST106`, exactly as PostgREST answers for a schema it does not
   * expose.
   *
   * Every schema is introspected at construction, so `PGRST106` covers the
   * whole list even before a request names one.
   */
  schemas?: string[];
  /**
   * Refuse every write (PostgREST `db-read-only`, a runtime-read setting).
   * A `POST` / `PATCH` / `PUT` / `DELETE` on a table or a routine is then
   * `405 PGRST117` with a read-only `Allow` list, before the database is
   * touched. Reads are unaffected.
   */
  readOnly?: boolean;
  /**
   * The `Cache-Control` a response carries when it sets none of its own
   * (anygrest extension; PostgREST sends none). Default: `no-store`, so a
   * shared cache never keeps an authenticated answer. A string sends that
   * value instead (e.g. `'private, max-age=60'`); `null` sends nothing (the
   * PostgREST behaviour). A `response.headers` GUC or a routine's own
   * `Cache-Control` still wins over this.
   */
  cacheControl?: string | null;
  /**
   * Trust `X-Forwarded-For` for the client address (PostgREST
   * `server-trusted-proxies` in its simplest form: every proxy is trusted).
   * The leftmost entry becomes `X-Real-IP` in the headers the database sees,
   * which is what PostgREST exposes to `request.headers` and to
   * `current_setting('request.headers')`. Without it the header is passed
   * through exactly as the client sent it, and a forged value is believed —
   * which is why it is off by default.
   */
  trustForwardedFor?: boolean;
  /**
   * Path segments every route sits under, without slashes: `['rest', 'v1']`
   * serves the same API at `/rest/v1/posts` and `/rest/v1/rpc/<name>`.
   *
   * This exists for clients that append their own prefix to the origin they are
   * given. `supabase-js` builds its REST URL as `new URL('rest/v1', baseUrl)`,
   * so it always asks for `/rest/v1/...` however the origin is written; leaving
   * this unset means such a request is `PGRST125`. Requests that do not carry
   * the prefix are not routed either, so it narrows the app rather than adding
   * an alias. PostgREST itself has no equivalent: it is mounted at the root.
   */
  pathPrefix?: string[];
  /**
   * CORS policy (PostgREST `server-cors-allowed-origins`, `Cors.hs`). Applied
   * to every response that carries an `Origin` request header. The default,
   * `*`, allows any origin.
   */
  cors?: CorsOptions;
  /**
   * Lowest level that is logged (PostgREST `log-level`, `Logger.hs
   * logWithZTime`). `crit` logs nothing, `error` only unexpected failures,
   * `warn` also refused requests (`4xx`) and `info` every request; the default
   * `error` is PostgREST's. The per-request access line is written for every
   * response at `info` and `debug` (`shouldLogResponse`, `Logger.hs:53-58`).
   *
   * A test that does not want server output passes `'crit'`.
   */
  logLevel?: LogLevel;
  /**
   * Where the access lines go. Default: one line per request on stderr
   * (`stderrLogger`), which keeps a piped stdout — the startup banner, and
   * `node --test`'s own stream — free of request lines. Pass
   * `process.stdout.write` for PostgREST's stream (`Logger.hs` `putStr $
   * apacheFormat …`), or your own sink for a file, a collector, or a test.
   */
  logger?: Logger;
  /**
   * Answer with `X-Request-Id: <value of this request header>` when the
   * request carries one (PostgREST `server-trace-header`), so a client can
   * correlate its own id with the logs. Unset by default.
   */
  traceHeader?: string;
  /**
   * Save the introspection result to a JSON file at build time and serve
   * requests from it without introspecting the database again. This is an
   * anygrest extension: PostgREST has no on-disk schema cache.
   */
  schemaCache?: SchemaCacheOptions;
  /**
   * Lifecycle hooks in TypeScript (anygrest extension; PostgREST only has the
   * database-side `db-pre-request`). `beforeRequest` runs before auth and
   * routing, `afterRead`/`beforeWrite`/`afterWrite` run inside the request's
   * transaction, `afterResponse` sees the finished response.
   */
  hooks?: Hooks;
  /**
   * Custom endpoints served beside the generated REST API (anygrest
   * extension), keyed by `'<METHOD> <path>'` (e.g. `'GET /custom/search'`;
   * `:param` segments capture parameters). They sit under `pathPrefix` and
   * share CORS, profiles, JWT and error handling with the generated routes.
   */
  routes?: Routes;
}

/** Where the introspection result is saved and loaded (`AnygrestOptions.schemaCache`). */
export interface SchemaCacheOptions {
  /**
   * JSON file the snapshot is written to and read from: a path or a `URL`
   * (`new URL('./schema-cache.json', import.meta.url)` locates a snapshot
   * shipped beside the module that loads it). A `URL` is read as a `file:`
   * URL. Unset, the snapshot is `schema-cache.json` in the current directory.
   */
  path?: string | URL;
  /**
   * Read the snapshot from `path` instead of introspecting the database.
   * Default: `false`. A missing file, a different dialect, another format
   * version or a snapshot written by another anygrest release leaves a
   * warning and falls back to introspection. `reload()` always introspects.
   */
  load?: boolean;
  /**
   * Write the snapshot to `path` after introspection. Default: `false`.
   * Applied to the startup introspection only; `reload()` does not write.
   */
  save?: boolean;
  /**
   * Serve from a snapshot that ships beside the calling module without naming
   * its path: `schemaCache.json` next to the module that calls
   * `createAnygrest` (the entry the bundler/`build` produced, e.g.
   * `dist/server.js`), then `schema-cache.json` beside it. Searched only when
   * that module is a real file on disk; otherwise the caller's stack is
   * skipped and `cwd`'s names are tried. Equivalent to `load: true` with
   * automatic path resolution. `save` still honours `path`.
   */
  bundled?: boolean;
}

/**
 * The request being served plus what the routing middleware learned about it:
 * the verified claims, the served schema, the dialect and whether the request
 * negotiated the profile with a header. This is the router's per-request state.
 */
interface RequestState extends RouterRequest {
  vars: {
    claims?: Claims;
    schemaName?: string;
    dialect?: Dialect;
    profile?: boolean;
    /** Whether the request ran as `db-anon-role` (`anonymous`) or authenticated. */
    claimsRole?: 'anonymous' | 'authenticated';
    /** `Server-Timing` phases recorded so far (`Performance.hs` `Metric`). */
    timings?: Partial<Record<ServerTimingPhase, number>>;
    /** Roll the request's transaction back instead of committing it. */
    rollback?: boolean;
    /** The `tx=` preference the request applied, for `Preference-Applied`. */
    txApplied?: 'commit' | 'rollback';
    /** The `count=` preference the request applied, for `Preference-Applied`. */
    countApplied?: 'exact' | 'planned' | 'estimated';
    /** `db-tx-allow-override`: whether `Prefer: tx=` is read for this request. */
    txAllowOverride?: boolean;
    /** `server-timing-enabled=false`: record no phase. */
    timingsDisabled?: boolean;
    /** Whether the request addresses the root (`/`), which is not a resource. */
    root?: boolean;
    /** `client-error-verbosity` (`Config.hs` `Verbosity`) for this server. */
    errorVerbosity?: ErrorVerbosity;
    /**
     * The role the request's transaction ran as, for the access log
     * (`ResponseObs`, `App.hs:200-204`).
     */
    role?: string;
    /**
     * `response.headers` / `response.status` as the `db-pre-request` hook left
     * them (`Response.hs:242-258`), read before the transaction ended.
     */
    guc?: GucOverrides;
    /** `server-trusted-proxies`: whether `X-Forwarded-For` names the client. */
    trustForwardedFor?: boolean;
  };
}

/**
 * The app as a host mounts it: a `Request` → `Response` function, i.e. what
 * `serve({ fetch })`, Bun, Deno, Cloudflare Workers and Lambda's `handle` take.
 * It is not a Hono instance, so a Hono host mounts it by stripping the prefix
 * from the request (see `examples/hono`).
 */
export interface AnygrestApp {
  fetch: RequestListener;
}

export interface Anygrest {
  /** Dispatch a request: the same function as {@link Anygrest.fetch}. */
  app: AnygrestApp;
  /** Dispatch a request, for `serve(app)`-style hosts that take a function. */
  fetch: RequestListener;
  schema: SchemaCache;
  /** The schema this instance serves (`Accept-Profile` / `Content-Profile`). */
  readonly schemaName: string;
  /** OpenAPI document, or `null` unless `options.openapi === true`. */
  openapi: Record<string, unknown> | null;
  /** Re-reads table metadata from the database. */
  reload(): Promise<void>;
  /**
   * The OpenAPI document `GET /` serves, comments included. The synchronous
   * {@link Anygrest.openapi} getter can only read what the first request
   * loaded, so a host that needs the document up front awaits this.
   */
  openapiAsync(): Promise<Record<string, unknown> | null>;
  /**
   * Entries currently held by the generated-OpenAPI-document cache (anygrest
   * extension). Each entry is one serialized document per (schema cache, role).
   */
  readonly openapiCacheSize: number;
  /** Destroys the Knex pool so the process can exit (tests, graceful shutdown). */
  close(): Promise<void>;
}

/**
 * Builds the PostgREST-compatible REST API for the given database connection.
 */
export async function createAnygrest(
  database: DatabaseClient,
  options: AnygrestOptions = {},
): Promise<Anygrest> {
  // An idle connection pool must not keep short-lived processes alive.
  database.knex.on('query', () => unrefPoolInterval(database.knex));
  database.knex.on('query-response', () => unrefPoolInterval(database.knex));

  // `db-schemas`: every exposed schema is introspected up front, so a request
  // that names one is served without another round trip and `PGRST106` can be
  // answered from the list. `context.schema` is the first, `public` otherwise.
  const declared = exposedSchemas(options);
  // The schema names become SQL identifiers for the database engine: an Oracle
  // identifier cannot be bound at all, so a configured name that is not a plain
  // identifier fails the start here rather than being written into SQL.
  if (specFor(database.dialect).validateSchemaName !== undefined) {
    for (const name of declared) assertOracleIdentifier(name, 'schema');
    for (const name of options.context?.extraSearchPath ?? []) assertOracleIdentifier(name, 'extra search path schema');
  }
  const caches = new Map<string, SchemaCache>();
  const snapshot = resolveSchemaCacheSnapshot(options.schemaCache);
  const loadedCaches = snapshot.snapshot !== undefined
    ? deserializeSchemaCaches(snapshot.snapshot, database.dialect, declared, database.knex)
    : { caches: new Map<string, SchemaCache>(), problems: [] };
  if (loadedCaches.problems.length > 0) {
    process.stderr.write(`anygrest: schemaCache: ignoring part of the snapshot (${loadedCaches.problems.join('; ')})\n`);
  }
  const startupIntrospected: string[] = [];
  for (const name of declared) {
    const loaded = loadedCaches.caches.get(name);
    if (loaded) {
      caches.set(name, applyTableFilter(loaded, options));
    } else {
      caches.set(name, await loadSchema(database, options, name));
      startupIntrospected.push(name);
    }
  }
  if (options.schemaCache?.save && snapshot.path !== undefined) {
    // Only a start that had to introspect writes: a usable snapshot is left as it is.
    const fresh = declared.some((name) => startupIntrospected.includes(name));
    if (fresh) writeSchemaCacheSnapshot(snapshot.path, caches.values());
  }
  // An engine may name the schema it introspected differently from the option
  // (`main` on SQLite, the default on others); the exposed list stays what the
  // caller asked for, so a profile header is matched against that.
  const schemaNames = [...caches.values()].map((cache) => cache.schema);
  unrefPoolInterval(database.knex);
  // `caches` is keyed by the declared name so a lookup never misses on an
  // engine that spells the schema differently; `schemaNames` is what profiles
  // and `Content-Profile` use.
  let schema = caches.get(declared[0]!)!;

  // `options.routes` is parsed once; a malformed key fails the start.
  const compiledRoutes: CompiledRoute[] = compileRoutes(options.routes);
  const hooks = options.hooks ?? {};
  // The request body limit: a misconfigured value fails the start rather than
  // quietly leaving bodies unbounded.
  const bodyLimit: BodyLimit = resolveBodyLimit(options.maxBodyBytes);
  if (
    options.maxInsertRows !== undefined &&
    (!Number.isInteger(options.maxInsertRows) || options.maxInsertRows < 1)
  ) {
    throw new Error(`anygrest: maxInsertRows must be a positive integer (got ${String(options.maxInsertRows)})`);
  }
  if (
    options.openApiCacheMaxEntries !== undefined &&
    !Number.isInteger(options.openApiCacheMaxEntries)
  ) {
    throw new Error(
      `anygrest: openApiCacheMaxEntries must be an integer (got ${String(options.openApiCacheMaxEntries)})`,
    );
  }

  /**
   * The context a hook sees for this request. `handle` is the transaction a
   * read/write runs in; outside one it is the plain connection.
   */
  const hookContextFor = (
    state: RequestState,
    handle: DbHandle,
    kind?: HookContext['kind'],
    resource?: string,
  ): HookContext => {
    const segments = selectedPathSegments(state.request, pathPrefix);
    const path = segments.length === 0 ? '/' : `/${segments.join('/')}`;
    const cache = schemaFor(state);
    const claims = state.vars.claims;
    // The role the request runs as: the mapped role once the transaction
    // resolved it, otherwise the claim through `jwt.roles` (a hook may run
    // before the transaction captured it).
    const claimed = typeof claims?.role === 'string' ? claims.role : undefined;
    const role = state.vars.role ?? (claimed ? (options.jwt?.roles?.[claimed] ?? claimed) : undefined);
    return {
      request: state.request,
      method: state.request.method.toUpperCase(),
      path,
      ...(resource !== undefined ? { resource } : {}),
      ...(kind !== undefined ? { kind } : {}),
      schema: cache.schema,
      ...(claims !== undefined ? { claims } : {}),
      ...(role !== undefined ? { role } : {}),
      database: handle,
      schemaCache: cache,
    };
  };

  /** The cache a request's profile names, or the default when it names none. */
  const schemaFor = (state: RequestState): SchemaCache => {
    const requested = state.vars.schemaName;
    if (requested === undefined) return schema;
    const byDeclared = caches.get(requested);
    if (byDeclared) return byDeclared;
    for (const cache of caches.values()) if (cache.schema === requested) return cache;
    throw AnygrestError.unknownProfile([...schemaNames], requested);
  };

  const session = createSession(database, options);
  const verifier = createVerifier(options.jwt);
  // The built-in key set is loaded once (a JWK/JWKSet is parsed here, not on
  // every authenticated request).
  const builtinKeys = verifier && !options.jwt?.verifier ? createKeySet(verifierOptions(options.jwt!)) : {};
  // PostgREST writes the line a request produced at `info`/`debug` and drops it
  // below (`Logger.hs` `ResponseObs`); the level and the sink are the caller's.
  const logAt = parseLogLevel(options.logLevel);
  const logger: Logger | null = options.logLevel === 'crit' ? null : (options.logger ?? stderrLogger);

  const stateOf = (c: RouterRequest): RequestState => c as RequestState;

  // `db-root-spec` (`PGRST_DB_ROOT_SPEC`): serve a routine's result instead of
  // the generated document. Normalised like a config value, so a blank env var
  // is "unset".
  const rootSpec = normalizedRootSpec(options.rootSpec);
  // The generated document is cached per role (anygrest extension; PostgREST
  // rebuilds it on every `GET /`). `follow-privileges` lists what *this*
  // request's role may reach (`MainTx.hs:286-300` runs the privilege queries
  // inside the request's transaction), so the role is part of the key and a
  // document is never shared across roles. The key also carries the schema
  // cache's content digest, so `reload()` installs a fresh key.
  const openApiCache = new OpenApiCache(
    options.openApiCacheMaxEntries === undefined
      ? DEFAULT_OPENAPI_CACHE_MAX_ENTRIES
      : options.openApiCacheMaxEntries,
  );
  // The role a request runs as, from its verified claims: the role claim
  // (`jwt.roles` mapping applied) or `db-anon-role`; `null` without a role
  // (a server without `jwt` runs as the connecting role).
  const requestRoleOf = (state: RequestState): string | null => {
    const claims = state.vars.claims;
    if (!options.jwt || claims === undefined) return null;
    const claimed = typeof claims.role === 'string' ? claims.role : undefined;
    return claimed ? (options.jwt.roles?.[claimed] ?? claimed) : null;
  };
  const openApiFor = async (
    state: RequestState,
    cache: SchemaCache,
    key: string,
  ): Promise<Record<string, unknown>> => {
    const cached = openApiCache.get(key);
    if (cached !== undefined) return cached;
    const meta = await loadOpenApiMeta(database, cache);
    const visible = await visibleSchema(
      database,
      cache,
      openApiModeOf(options.openApiMode),
      (work) => inTransaction(state, (handle) => work(handle)),
      { tables: options.tables, debug: options.debug === true },
    );
    const document = buildOpenApi(visible, meta, options);
    openApiCache.set(key, document);
    return document;
  };

  const protocol = (state: RequestState): ProtocolOptions =>
    protocolFor(state, schemaFor(state), options);


  // Runs the request inside PostgREST's transaction, with the request variables,
  // the `db-pre-request` hook and — with `debug` — the SQL log. `rollback`
  // discards the work instead of committing it (`db-tx-rollback-all`).
  // The `transaction` phase is what `Server-Timing` reports for it
  // (`Performance.hs` `Metric`).
  const inTransaction = <T>(
    state: RequestState,
    work: (database: DbHandle) => Promise<T>,
    // `db-tx-rollback-all`, or the transaction the plan asked for
    // (`MainTx.hs:183` `planTxMode`).
    planOptions: { rollback?: boolean; mode?: TransactionMode } = {},
  ): Promise<T> => timed(state, 'transaction', async () => {
    const rollback = planOptions.rollback ?? state.vars.rollback === true;
    if (!session) return work(database);
    const context = buildRequestContext(state, options.jwt, options.trustForwardedFor === true);
    const run = (trx: DbHandle['knex']): Promise<T> =>
      withDebugTrace(trx, options.debug === true, () =>
        // The hook runs inside the request's role, so a request that has none
        // (no `jwt`, or a JWT server without `db-anon-role`) skips it.
        withPreRequest(trx, database.dialect, options.preRequest, context.role !== undefined, () =>
          work({ knex: trx, dialect: database.dialect }),
        ),
      );
    return withRequestContext(database.knex, session, context, run, {
      rollback,
      ...(planOptions.mode !== undefined ? { mode: planOptions.mode } : {}),
      deferredConstraints: dialectChecksDeferred(database.dialect),
      // A `response.*` GUC lives only inside the transaction (`Response.hs`
      // `overrideStatusHeaders`), so it is copied out before the transaction ends.
      capture: (overrides) => {
        state.vars.guc = overrides;
        if (context.role) state.vars.role = context.role;
      },
      // A `42501` is 401 for an anonymous request and 403 for an authenticated
      // one (`Error.hs:583-586` reads the request's role), so the transaction
      // scope is where the status is decided.
    }).catch((error: unknown) => {
      throw unauthorizedWhenAnonymous(state, error);
    });
  });

  // The routing middleware reads the request and carries its state on it;
  // `dispatch` is the router's `fetch`.
  const pathPrefix = normalizePathPrefix(options.pathPrefix);
  const dispatch: (c: RouterRequest) => Promise<Response> = createFetch({
    // Middleware 1: `errorResponse` needs the dialect to read `mssql`/`oracle`
    // error numbers.
    async before(c) {
      const state = c as RequestState;
      state.vars = {};
      state.vars.dialect = database.dialect;
      state.vars.errorVerbosity = errorVerbosity(options.clientErrorVerbosity);
      state.vars.trustForwardedFor = options.trustForwardedFor === true;
      // `Server-Timing` phases (`Performance.hs` `Metric`): `jwt` is recorded by
      // the auth step, `parse` around request parsing, `plan` around building the
      // SQL and `transaction` around the database work, so an error still reports
      // the phases that ran before it. `response` is added when the answer is
      // rendered. A disabled timer records nothing (`NoTimer`).
      state.vars.timings = {};
      if (options.serverTiming === false) state.vars.timingsDisabled = true;
      // The openapi document (`/`) is not a resource: it carries no table
      // metadata, and the spec suites read it as their first request.
      state.vars.root = new URL(c.request.url).pathname === '/';
      // The request body limit (anygrest extension) runs before anything else
      // reads the request: a `Content-Length` over the limit is refused here,
      // before a byte is read and before auth, profile or routing looks at it.
      // A body without a length (or an understated one) is held to the limit
      // by every reader (`readRequestBody` for the app's own routes) and, for
      // the `Request` a hook or a custom route receives, by the lazy wrapper
      // installed next. `c.request` becomes that wrapped copy so the router,
      // every handler and the `finish` code that reads the method see it.
      try {
        refuseOversizedBody(c.request, bodyLimit);
      } catch (error) {
        c.response = errorResponse(state, error, options.debug === true);
        return false;
      }
      c.request = limitRequestBody(c.request, bodyLimit, true);
      state.request = c.request;
      // `hooks.beforeRequest` runs before auth, profile and routing: it may
      // answer the request itself (a returned `Response`) or refuse it by
      // throwing. Its database handle is the plain connection, not a
      // transaction.
      if (hooks.beforeRequest) {
        const plain: DbHandle = { knex: database.knex, dialect: database.dialect };
        try {
          const answer = await hooks.beforeRequest(hookContextFor(state, plain));
          if (isResponse(answer)) {
            c.response = answer;
            return false;
          }
        } catch (error) {
          if (isResponse(error)) {
            c.response = error;
            return false;
          }
          throw error;
        }
      }
      // `db-schemas`: a profile header picks the schema, and the answer states
      // it (`ApiRequest.hs:210-227`). With more than one exposed schema the
      // negotiated name is sent even without a profile header, because the
      // client cannot otherwise tell which one answered.
      // An unknown profile is refused before anything is planned
      // (`ApiRequest.hs` `getSchemaName`, `Error.hs` `SchemaNotExposed`); on a
      // single-schema server only the served name is accepted.
      assertProfile(c.request.headers, schemaNames, profileHeaderName(c.request.method));
      const requested = resolveProfile(c.request.headers, schemaNames, c.request.method);
      state.vars.schemaName = requested;
      // With one exposed schema `Content-Profile` is only sent when the request
      // negotiated it (`ApiRequest.hs:210-216`: `Nothing ->
      // Right (defaultSchema, length configDbSchemas /= 1)`); with several it is
      // always sent so the client knows which schema answered.
      state.vars.profile =
        schemaNames.length > 1 || negotiatedByProfile(c.request.method, c.request.headers, schemaNames);
      if (options.authenticate) {
        const allowed = await options.authenticate(c.request);
        if (!allowed) {
          c.response = errorResponse(state, jwtTokenRequired(), false);
          return false;
        }
      }

      // Resolve the token before routing so 401s never touch the database.
      const jwtStartedAt = performance.now();
      // PostgREST answers 401 PGRST302 before it looks for the resource when
      // the server has no `db-anon-role` and the request sent no token
      // (`ApiRequest.hs:199-201`), so a table is never disclosed. The openapi
      // document (`/`) is not a resource and is served either way — the spec
      // suites read it as their first request.
      if (!state.vars.root && skipsAnonymous(c.request, options.jwt)) throw anonymousAccessDisabled();
      let claims: Claims;
      try {
        claims = authenticateRequest(c.request, options.jwt, verifier, builtinKeys);
      } finally {
        // `Server-Timing: jwt;dur=…` measures the token's verification, cache
        // hits included (`App.hs:176-178`), and a token that fails it reports
        // only that phase (`ServerTimingSpec.hs:129-137`).
        markPhase(state, 'jwt', performance.now() - jwtStartedAt);
      }
      state.vars.claims = claims;
      // The `parse` phase covers reading the request (the path, the query
      // string, the body); it is added by the route that reads it.
      // A `42501` answers 401 for an anonymous request and 403 for one that
      // authenticated (`Error.hs:583-586`). A token that resolves to
      // `db-anon-role` runs as the anonymous role too, so `AuthSpec.hs:136-145`
      // (a JWT with no `role` claim) is 401, not 403. A request without a `jwt`
      // runs as the connecting role and is never the anonymous one.
      if (!options.jwt) {
        state.vars.claimsRole = undefined;
      } else if (options.jwt.required === false) {
        // The legacy switch is the one place a tokenless request keeps the
        // connecting role (not authenticated, not `db-anon-role`), so a
        // claims `role` alone does not say which role the transaction ran as.
        state.vars.claimsRole = ranAsAnonymous(c.request, claims, verifier, options.jwt) ? 'anonymous' : 'authenticated';
      } else {
        state.vars.claimsRole = hasBearer(c.request) && claims.role !== options.jwt.anonymousRole ? 'authenticated' : 'anonymous';
      }
      // `db-tx-rollback-all` / `db-tx-allow-override` (`MainTx.hs:164-171`
      // `rollbackRequested`, `Preferences.hs` `fromHeaders`): a request keeps its
      // write when it asked to commit, or only when `txRollbackAll` is off.
      const tx = applyTransactionPreference(options, c.request.headers.get('prefer'));
      state.vars.rollback = tx.rollback;
      if (tx.applied) state.vars.txApplied = tx.applied;
      state.vars.txAllowOverride = options.txAllowOverride !== false;
      return true;
    },
    // Middleware 2: a CORS preflight is answered before the request reaches a
    // route, so it never 401s (auth) or 404s (an unknown table or path).
    async preflight(c) {
      if (!isPreflight(c.request)) return null;
      // A preflight advertises only the methods the path supports: the
      // relation's own `Allow` when the first segment is a known table, and
      // none for a path that is not a resource (a deeper path, an unknown
      // table, or `/_root`): the answer never lists every method
      // unconditionally. `/rpc/<name>` is answered by the `rpc` route's own
      // `OPTIONS` arm (its routine's `Allow`).
      const state = stateOf(c);
      const selected = selectedPathSegments(state.request, pathPrefix);
      let allow: string | null = null;
      if (selected.length === 1) {
        const schema = schemaFor(state);
        if (schema.table(selected[0]!) !== undefined) {
          allow = options.readOnly === true ? readOnlyAllow(schema) : tableAllow(schema, selected[0]!);
        }
      }
      return infoResponse(c.request, allow, protocol(state));
    },
    async table(c) {
      const state = stateOf(c);
      const selected = selectedPathSegments(state.request, pathPrefix);
      if (selected.length !== 1) return invalidPathResponse(state);
      // The table is the first segment of the request path (`ApiRequest.hs:177-185`,
      // `getResource [table]`), see `requestPathSegments`.
      const table = selected[0]!;
      return handleRequest(state, database, schemaFor(state), table, options, protocol(state), inTransaction, hookContextFor, bodyLimit);
    },
    async rpc(c) {
      const state = stateOf(c);
      const selected = selectedPathSegments(state.request, pathPrefix);
      if (selected.length !== 2 || selected[0] !== 'rpc') return invalidPathResponse(state);
      const routine = selected[1]!;
      // A routine is called by `POST`, which `db-read-only` refuses; `GET` on a
      // stable one is a read and is allowed.
      assertWritableReadAllowed(state.request.method.toUpperCase(), options, readOnlyAllow(schema));
      return handleRpc(
        state,
        schemaFor(state),
        routine,
        protocol(state),
        inTransaction,
        hookContextFor,
        options.hooks,
        bodyLimit,
        options.maxRows,
        options.dbPlanEnabled === true,
        options.dbAggregates,
      );
    },
    // A bare `application/json` body would lose its charset; every JSON body
    // here is the PostgREST one, with the charset and an explicit byte length.
    // The document is planned before it is served, and serves no transaction.
    root: async (c) => {
      const measured = stateOf(c);
      const route = openApiRoute(options, rootSpec);
      // `db-root-spec` with `openapi-mode: disabled`: `getResource` reads
      // `OADisabled` first, so the root is refused whatever resource it would
      // have been (`ApiRequest.hs:180-183`) — `404 PGRST126`, body emptied by
      // the router for `HEAD`.
      if (route.mode === 'disabled' || options.openapi !== true) {
        return errorResponse(measured, openApiDisabled(), options.debug === true);
      }
      // `getAction` maps `GET`/`HEAD` of the schema to `ActSchemaRead`
      // (`ApiRequest.hs:203-204`); every other method, `POST /` included, is
      // `UnsupportedMethod`, but the router only routes `GET`/`HEAD`/`OPTIONS`
      // here (the latter is the info response).
      // `[]` — a `db-root-spec` routine — answers the document type
      // (`Response.hs:215-218`); the generated one needs an OpenAPI `Accept`.
      if (route.rootSpec === null && refusesRootAccept(measured.request.headers.get('accept'))) {
        throw new AnygrestError(
          406,
          'PGRST107',
          `None of these media types are available: ${measured.request.headers.get('accept') ?? '*/*'}`,
        );
      }
      return timed(measured, 'plan', async () => {
        markPhase(measured, 'parse');
        markPhase(measured, 'transaction');
        const cache = schemaFor(measured);
        // `db-root-spec`: the routine answers the document instead of the
        // generated one (`getResource []` is `ResourceRoutine qi`, and
        // `MainTx.hs`'s `openApiBody` runs it like any other `/rpc` read).
        const mode = openApiModeOf(options.openApiMode);
        const body = route.rootSpec
          ? await runRootSpec(
              route.rootSpec,
              (handle, routineSchema, routineName, query, body, method) =>
                callFunction(handle, routineSchema, routineName, query, body, method),
              (work) => inTransaction(measured, (handle) => work(handle)),
              cache,
            )
          : await openApiFor(measured, cache, openApiCacheKey(cache, requestRoleOf(measured), mode));
        return jsonResponse(body, {
          status: 200,
          headers: {
            // `db-root-spec` makes the root a routine (`getResource` returns
            // `ResourceRoutine`), whose answer is negotiated like any other
            // read; the generated document is `MTOpenAPI`, which
            // `Response.hs:217` sends whatever `Accept` carried (a non-OpenAPI
            // `Accept` is refused above).
            'content-type': route.rootSpec ? rootSpecContentType(measured) : OPENAPI_CONTENT_TYPE,
            // The document describes the profile's schema (`MultipleSchemaSpec`
            // reads `definitions` per `Accept-Profile`), so the answer names it
            // like any other negotiated response.
            ...(protocol(measured).negotiatedByProfile ? { 'content-profile': cache.schema } : {}),
          },
        });
      });
    },
    rootInfo: (c) => {
      const measured = stateOf(c);
      markPhase(measured, 'parse');
      markPhase(measured, 'plan');
      markPhase(measured, 'transaction');
      return infoResponse(measured.request, 'OPTIONS,GET,HEAD', protocol(measured), true);
    },
    // Custom routes (`options.routes`): matched before the generated routes,
    // inside the request's transaction so the handler runs under the request's
    // role and its writes roll back with a failed response.
    route: compiledRoutes.length === 0 ? undefined : async (c, path) => {
      const state = stateOf(c);
      const matched = matchRoute(compiledRoutes, state.request.method, path);
      if (!matched) return null;
      // A read-only server refuses a mutating custom route like any write.
      assertWritableReadAllowed(state.request.method.toUpperCase(), options, readOnlyAllow(schemaFor(state)));
      const search = new URL(state.request.url).searchParams;
      return inTransaction(state, async (handle) => {
        const context: HookRouteContext = {
          ...hookContextFor(state, handle, 'route'),
          params: matched.params,
          search,
        };
        const response = await matched.route.handler(context);
        return state.request.method.toUpperCase() === 'HEAD' ? headResponse(response) : response;
      });
    },
    // `POST /` is not a route (`_ -> Left InvalidResourcePath`), and without
    // `openapi` the root is not served at all; both are `PGRST125`.
    openapi: options.openapi === true,
    pathPrefix,
    // The root, `/<table>` and `/rpc/<name>` all have routes, so a request that
    // reaches this answer has a path `getResource` cannot serve — a
    // depth-2-or-greater path, the `_ -> Left InvalidResourcePath` case — and
    // it answers `PGRST125` (`Error.hs:124,171,198`).
    notFound: (c) => invalidPathResponse(stateOf(c)),
    error: (c, error) => errorResponse(stateOf(c), error, options.debug === true),
    finish: async (c, response, outcome) => {
      const state = stateOf(c);
      // `response` measures turning the result into a body (`App.hs:266-273`,
      // `Response.actionResponse`). It only exists for a result that got past
      // the transaction: a failure before it ends the request with the phases
      // recorded so far (`ServerTimingSpec.hs:157-164`).
      if (outcome?.failed !== true) markPhase(state, 'response');
      const serverTiming = serverTimings(state.vars.timings ?? {});
      // A malformed `response.headers`/`response.status` GUC is the request's
      // failure (`PGRST111`/`PGRST112`, `Response.hs:242-258`), so it replaces
      // the response instead of escaping the hook.
      let gucd: Response;
      try {
        gucd = applyGucs(response, state.vars.guc);
      } catch (gucError) {
        gucd = errorResponse(state, gucError, options.debug === true);
      }
      const applied = preferenceApplied(gucd, { tx: state.vars.txApplied, count: state.vars.countApplied });
      if (logger !== null) writeAccessLine(logger, logAt, c.request, state, applied);
      const finished = finish(c.request, applied, protocol(state), {
        ...(serverTiming.length > 0 ? { serverTiming } : {}),
        ...(options.traceHeader ? { traceHeader: options.traceHeader } : {}),
      });
      // `hooks.afterResponse` sees the finished response (headers, `Vary`,
      // `Content-Profile` already applied) and may replace it. A hook that
      // throws is ignored: the response is already built.
      if (hooks.afterResponse) {
        try {
          const plain: DbHandle = { knex: database.knex, dialect: database.dialect };
          const hooked = await hooks.afterResponse(hookContextFor(state, plain), finished);
          if (isResponse(hooked)) return hooked;
        } catch {
          // The response is already finished; an observer cannot fail it.
        }
      }
      return finished;
    },
  });

  const app: AnygrestApp = {
    fetch: async (request) => {
      const response = await dispatch({ request });
      // A refused request (an oversized body, a 401 that arrived with one) may
      // still have an unread body: consume and discard what is already in
      // flight before answering, so the response can be written and a proxy in
      // between does not reset the connection. The app's own readers already
      // consumed what they read; a request that was refused before reading
      // (the `Content-Length` check, auth, routing) is the one this drains.
      // The drain runs in the background: a client that stopped sending (or
      // never sends the rest) must not hold the error response back.
      if (response.status >= 400 && request.body !== null && !request.bodyUsed) {
        void drainRequestBody(request).catch(() => undefined);
      }
      return response;
    },
  };

  return {
    app,
    fetch: app.fetch,
    get schema() {
      return schema;
    },
    get schemaName() {
      return schema.schema;
    },
    get openapi() {
      // The synchronous getter cannot run the `follow-privileges` queries, so
      // it never reports the unfiltered cache in the default mode: it serves an
      // empty document (no tables, no routines) and `openapiAsync()` / `GET /`
      // return the filtered one. In `ignore-privileges` mode it reports the
      // cache as is, with the `tables` allowlist applied by `buildOpenApi`.
      if (options.openapi !== true) return null;
      void loadOpenApiMeta(database, schema);
      if (openApiModeOf(options.openApiMode) === 'follow-privileges') {
        return buildOpenApi(emptySchema(schema), null, options);
      }
      return buildOpenApi(schema, null, options);
    },
    get openapiCacheSize() {
      return openApiCache.size;
    },
    async openapiAsync() {
      if (options.openapi !== true) return null;
      const mode = openApiModeOf(options.openApiMode);
      // No request is in scope here, so the privilege checks run as the
      // connection's role (and fail closed if the query errors). `tables`
      // applies in both modes. Cached under the same key `GET /` uses for a
      // request without a role.
      const key = openApiCacheKey(schema, null, mode);
      const cached = openApiCache.get(key);
      if (cached !== undefined) return cached;
      const meta = await loadOpenApiMeta(database, schema);
      const visible = await visibleSchema(
        database,
        schema,
        mode,
        (work) => work({ knex: database.knex }),
        { tables: options.tables, debug: options.debug === true },
      );
      const document = buildOpenApi(visible, meta, options);
      openApiCache.set(key, document);
      return document;
    },
    async reload() {
      // Every exposed schema is re-read, so `db-schemas` reloads as one unit.
      for (const [name, cache] of [...caches]) {
        const fresh = await loadSchema(database, options, name);
        caches.set(name, fresh);
        if (cache === schema) schema = fresh;
      }
      // The cache keys carry the schema digest, so the old documents are
      // unreachable; clear them so the memory is released as well.
      openApiCache.clear();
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
 * The path itself comes from `rawRequestPath`, *not* from
 * `new URL(request.url).pathname`: the `URL` parser turns a `%2F` back into a
 * separator and re-encodes what it does not allow, so `odd%2Fname` would split
 * into two segments. A path a server hands over already decoded (`/a b/c`) has
 * no escape left to protect and splits at its `/` like any other.
 *
 * Only the table and routine names are read this way. The routes match on
 * `decodedRoutePath` in `router.ts`, and the query string goes to
 * `searchParamsOf`.
 */
/**
 * The configured `pathPrefix`, split and cleaned: each entry may carry slashes
 * (`'rest/v1'`), a leading or trailing slash is redundant, and empty segments
 * are dropped, so the caller cannot accidentally build a prefix no path has.
 */
function normalizePathPrefix(prefix: string[] | undefined): string[] {
  if (!prefix || prefix.length === 0) return [];
  return prefix
    .flatMap((entry) => entry.split('/'))
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '');
}

function requestPathSegments(request: Request): string[] {
  const trimmed = rawRequestPath(request).replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed === '' ? [] : trimmed.split('/').map(decodePathSegment);
}

/**
 * The segments of the request path among the ones a route matched: the raw path
 * split the way `decodedRoutePath` splits it, each segment decoded on its own.
 *
 * The route decides on the decoded path (`/<table>`), where a `%2F` is a
 * separator; the name has to come from the raw path, where it is still one
 * segment. The two only differ on the name itself, so a path whose raw shape
 * does not fit the route (`/a%2Fb` is `/a/b` to the router and `/a%2Fb` here)
 * cannot be served: it is not the route it seemed to be.
 */
function selectedPathSegments(request: Request, prefix: string[] = []): string[] {
  const raw = rawRequestPath(request);
  // The name is read from the raw path, so the prefix has to come off it too.
  const own = prefix.length === 0 ? raw : (stripRoutePrefix(raw, prefix) ?? raw);
  const trimmed = own.replace(/^\/+/, '');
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
function responseMediaType(state: RequestState): MediaType {
  return negotiateMediaType(state.request.headers.get('accept'), JSON_MEDIA_TYPES);
}

/**
 * The plan media type an `Accept` asks for (`MTVndPlan`, `MediaType.hs`), or
 * `null` when the request does not ask for one. With the plan disabled the
 * type is not offered, so a request naming only it is `406 PGRST107` here.
 */
function planRequestOf(accept: string | null, enabled: boolean): PlanRequest | null {
  for (const entry of parseHttpAccept(accept)) {
    const plan = decodePlanMediaType(entry);
    if (plan !== null) {
      if (!enabled) throw AnygrestError.unsupportedMediaType([entry]);
      return plan;
    }
  }
  return null;
}

/**
 * Explains the statement a read would run and returns the plan result (the
 * explainer's body plus the `Content-Type` metadata).
 */
async function explainStatement(
  handle: DbHandle,
  schema: SchemaCache,
  tableName: string,
  query: QueryAST,
  plan: PlanRequest,
  readOptions: Parameters<typeof executeRead>[4],
): Promise<{ plan: PlanRequest; result: ExplainResult }> {
  const explainer = explainFor(handle.dialect);
  if (explainer === null) throw AnygrestError.unsupportedMediaType([`application/vnd.pgrst.plan+${plan.format}`]);
  const result = await executeRead(handle, schema, tableName, query, {
    ...readOptions,
    explain: (statement) => explainer.explain(handle, statement, plan),
  });
  return { plan, result: (result.plan as ExplainResult | undefined) ?? { format: plan.format, body: [] } };
}

/** Runs a statement through the dialect explainer. */
async function explainWith(
  handle: DbHandle,
  statement: { sql: string; bindings?: readonly unknown[] },
  plan: PlanRequest,
): Promise<ExplainResult> {
  const explainer = explainFor(handle.dialect);
  if (explainer === null) throw AnygrestError.unsupportedMediaType([`application/vnd.pgrst.plan+${plan.format}`]);
  return explainer.explain(handle, statement, plan);
}

/** The HTTP response of a query plan: the plan `Content-Type` and body. */
function planResponse(state: RequestState, explained: { plan: PlanRequest; result: ExplainResult }, head: boolean): Response {
  const headers = new Headers({ 'content-type': planContentType(explained.plan) });
  const body = explained.result.body;
  const response =
    explained.plan.format === 'json'
      ? jsonResponse(body, { status: 200, headers })
      : textPlanResponse(typeof body === 'string' ? body : Array.isArray(body) ? body.map((line) => String(line)).join('\n') : String(body), headers);
  return head ? headResponse(response) : response;
}

function textPlanResponse(text: string, headers: Headers): Response {
  const bytes = new TextEncoder().encode(text);
  headers.set('content-length', String(bytes.byteLength));
  return new Response(bytes, { status: 200, headers });
}

/**
 * `ResourceSchema` answers only `application/openapi+json` (and the any-type):
 * `getAction` has no other media type for `ActSchemaRead`, so any other `Accept`
 * is `406 PGRST107` (`Error.hs:104,184`). The check runs here because
 * `decodeMediaType` does not name the OpenAPI type (`MediaType.hs` has no
 * `MTOpenAPI` case for a request's `Accept`).
 */
function refusesRootAccept(accept: string | null): boolean {
  if (accept === null || accept.trim() === '') return false;
  return !accept.split(',').some((entry) => {
    const type = (entry.split(';')[0] ?? '').trim().toLowerCase();
    return type === 'application/openapi+json' || type === 'application/openapi' || type === '*/*' || type === 'application/*';
  });
}

/**
 * The `Content-Type` a `db-root-spec` routine's answer carries: the request's
 * `Accept` when it names JSON, else the OpenAPI type (`RootSpec.hs` reads both
 * `application/json` and `application/openapi+json`).
 */
function rootSpecContentType(state: RequestState): string {
  const accept = state.request.headers.get('accept') ?? '';
  const accepted = accept.split(',').map((entry) => (entry.split(';')[0] ?? '').trim().toLowerCase());
  return accepted.includes('application/json') ? 'application/json; charset=utf-8' : OPENAPI_CONTENT_TYPE;
}

/**
 * The protocol options of this request: a server that exposes more than one
 * schema always names the negotiated one (`ApiRequest.hs:216`), a
 * single-schema server only does so once the request asked for its profile.
 */
function protocolFor(state: RequestState, schema: SchemaCache, options: AnygrestOptions): ProtocolOptions {
  return {
    schemaName: schema.schema,
    ...(options.cors ? { cors: options.cors } : {}),
    negotiatedByProfile: state.vars.profile === true,
    ...(options.serverTiming === false ? { serverTiming: false } : {}),
    ...(options.cacheControl === null
      ? { cacheControl: null }
      : options.cacheControl !== undefined
        ? { cacheControl: options.cacheControl }
        : {}),
  };
}

/**
 * The answer to a path no route serves. The root, `/<table>` and `/rpc/<name>`
 * all have routes, so what lands here has a path `getResource` cannot serve — a
 * depth-2-or-greater path, the `_ -> Left InvalidResourcePath` case — and it
 * answers `PGRST125` (`Error.hs:124,171,198`).
 */
function invalidPathResponse(state?: RequestState): Response {
  const error = new AnygrestError(404, 'PGRST125', 'Invalid path specified in request URL');
  return jsonResponse(error.toJSON(errorVerbosity(state?.vars.errorVerbosity)), errorResponseInit(error));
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
 *
 * A request that runs as the connecting role — a server with no `jwt`, so
 * there is no request role to swap to (`Auth/Auth.hs:11-18`) — never runs the
 * hook: it would otherwise answer with its own `42501` for the connecting role
 * instead of the request's error. A JWT server without a token does have one:
 * a verified request runs as `db-anon-role`, and one that has none never
 * reaches here, because `before` answers 401 PGRST302 first (`NoAnonSpec.hs`).
 */
async function withPreRequest<T>(
  trx: unknown,
  dialect: Dialect,
  name: string | undefined,
  hasRequestRole: boolean,
  work: () => Promise<T>,
): Promise<T> {
  if (!hasRequestRole || !name) return work();
  const raw = (trx as { raw?: (sql: string) => Promise<unknown> }).raw;
  if (typeof raw !== 'function') return work();
  const routine = quoteRoutine(dialect, name);
  let statement: string | null;
  switch (specFor(dialect).family) {
    case 'postgres':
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
    throw markHookError(translateDbError(error, dialect));
  }
  return work();
}

/**
 * Marks an error the `db-pre-request` hook raised, so it is answered as the
 * hook's decision rather than as a denial of the request's own role. The
 * `AnygrestError` keeps its status, code, details and hint; only `origin`
 * (never part of the body, `Error.hs:636-697`) says where it came from. The
 * message is carried over by hand: `Error`'s `message` is not enumerable.
 */
function markHookError(error: unknown): unknown {
  if (!(error instanceof AnygrestError)) return error;
  const marked = Object.assign(Object.create(Object.getPrototypeOf(error)) as AnygrestError, error);
  marked.message = error.message;
  marked.origin = 'hook';
  return marked;
}

/** Oracle stores unquoted names upper-case, so the hook is quoted the same way. */
function wrap(dialect: Dialect, name: string): string {
  const spec = specFor(dialect);
  return spec.validateSchemaName !== undefined ? `"${name.toUpperCase()}"` : `"${name}"`;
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

async function loadSchema(
  database: DatabaseClient,
  options: AnygrestOptions,
  schemaName?: string,
): Promise<SchemaCache> {
  const schema = await introspectSchema(database.knex, database.dialect, {
    schema: schemaName ?? options.context?.schema,
    extraSearchPath: options.context?.extraSearchPath,
  });
  return applyTableFilter(schema, options);
}

/** Applies `options.tables` to a freshly introspected or loaded cache. */
function applyTableFilter(schema: SchemaCache, options: AnygrestOptions): SchemaCache {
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

/**
 * Resolves where the snapshot lives and reads it when it should be loaded.
 * A `URL` path is read as a `file:` URL; `bundled` looks beside the module
 * that called `createAnygrest` first.
 */
function resolveSchemaCacheSnapshot(options: SchemaCacheOptions | undefined): { path?: string; snapshot?: unknown } {
  if (!options) return {};
  const explicit = options.path instanceof URL ? fileURLToPath(options.path) : options.path;
  let path = explicit;
  if (options.bundled && path === undefined) path = bundledSnapshotPath();
  if (path === undefined && (options.load || options.save)) path = DEFAULT_SNAPSHOT_FILE;
  if (!options.load && !options.bundled) return { path };
  if (path === undefined) return {};
  const snapshot = readSchemaCacheSnapshot(path);
  return { path, ...(snapshot === undefined ? {} : { snapshot }) };
}

/** Default file name when `path` is unset: `schema-cache.json` in the working directory. */
const DEFAULT_SNAPSHOT_FILE = 'schema-cache.json';

/** The names searched for a snapshot shipped beside the calling module. */
const BUNDLED_SNAPSHOT_NAMES = ['schemaCache.json', 'schema-cache.json'] as const;

/**
 * The snapshot shipped beside the module that called `createAnygrest`: the
 * first of `BUNDLED_SNAPSHOT_NAMES` that exists next to the caller's file.
 * The caller is the first stack frame outside this module, which resolves to
 * the built entry (e.g. `dist/server.js`) the snapshot was emitted beside.
 */
function bundledSnapshotPath(): string | undefined {
  // The calling module's own file: the deepest frame that is a real file on
  // disk. Frames in this package (`replace`, `createAnygrest`, the `app.ts`
  // tests import) are skipped by checking the file exists and is not ours.
  const frames = new Error('anygrest: schemaCache').stack ?? '';
  const ours = new Set([fileURLToPath(import.meta.url), fileURLToPath(import.meta.url).replace(/\.[mc]?js$/, '.ts')]);
  for (const line of frames.split(/\r?\n/)) {
    const match = /^(?:at\s+)?(?:[^(]+\(|\()?((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^)]+\.(?:m?js|cjs|ts))(?::\d+:\d+)?\)?$/.exec(line.trim());
    if (!match) continue;
    const raw = match[1] ?? '';
    const file = raw.startsWith('file://') ? fileURLToPath(raw) : raw;
    if (ours.has(file)) continue;
    for (const name of BUNDLED_SNAPSHOT_NAMES) {
      const candidate = join(dirname(file), name);
      if (existsSync(candidate)) return candidate;
    }
  }
  for (const name of BUNDLED_SNAPSHOT_NAMES) {
    if (existsSync(name)) return name;
  }
  return undefined;
}

/** Reads a saved snapshot, or `undefined` when unreadable; the warning is written to stderr. */
function readSchemaCacheSnapshot(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`anygrest: schemaCache: cannot read ${path}: ${detail}\n`);
    return undefined;
  }
}

/**
 * Writes every served schema as one document. `path` is created with its
 * parent directory; a write failure warns rather than failing startup.
 */
function writeSchemaCacheSnapshot(path: string, caches: Iterable<SchemaCache>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(serializeSchemaCaches([...caches]), null, 2)}\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`anygrest: schemaCache: cannot write ${path}: ${detail}\n`);
  }
}

/**
 * Records a `Server-Timing` phase with a measured duration (`Performance.hs`
 * `timed`).
 */
function markPhase(state: RequestState, phase: ServerTimingPhase, duration?: number): void {
  if (state.vars.timingsDisabled === true) return;
  state.vars.timings = { ...state.vars.timings, [phase]: duration ?? 0 };
}

/** Measures one `Server-Timing` phase (`Performance.hs` `timed`). */
function timed<T>(state: RequestState, phase: ServerTimingPhase, work: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  return work().finally(() => {
    markPhase(state, phase, performance.now() - startedAt);
  });
}

/**
 * Runs `work` inside the request's transaction; `rollback` discards its effect
 * (`db-tx-rollback-all`, `MainTx.hs` `rollbackRequested`).
 */
type InTransaction = <T>(
  state: RequestState,
  work: (database: DbHandle) => Promise<T>,
  planOptions?: { rollback?: boolean; mode?: TransactionMode },
) => Promise<T>;

/** Builds the context a lifecycle hook sees for one request. */
type HookContextFor = (
  state: RequestState,
  handle: DbHandle,
  kind?: HookContext['kind'],
  resource?: string,
) => HookContext;

async function handleRequest(
  state: RequestState,
  database: DbHandle,
  schema: SchemaCache,
  tableName: string,
  options: AnygrestOptions,
  protocol: ProtocolOptions,
  inTransaction: InTransaction,
  hookContextFor: HookContextFor,
  bodyLimit: BodyLimit,
): Promise<Response> {
  const table = schema.table(tableName);
  const method = state.request.method.toUpperCase();
  const preferOptions = { allowTxOverride: options.txAllowOverride !== false };

  if (method === 'OPTIONS') {
    // A table `OPTIONS` reads no arguments, so its `parse` phase is only the
    // path and it plans nothing (`Plan.hs:191-198` `ActRelationInfo`).
    markPhase(state, 'parse');
    markPhase(state, 'plan');
    markPhase(state, 'transaction');
    return tableInfo(state, database, schema, tableName, protocol, options.readOnly === true);
  }

  if (!table) throw AnygrestError.notFound(tableName, schema.schema);
  if (method !== 'GET' && method !== 'HEAD' && !WRITE_METHODS.has(method)) {
    throw methodNotAllowed(state.request, tableAllow(schema, tableName));
  }
  assertWritableReadAllowed(method, options, readOnlyAllow(schema));

  // PostgREST parses the *raw* query string and decodes every name and value
  // on its own (`QueryParams.hs:179`), so a pair with a stray `%` or a repeated
  // `select` still reaches the parser as it was written.
  const search = searchParamsOf(new URL(state.request.url).search);

  try {
    if (method === 'GET' || method === 'HEAD') {
      const query = parseReadQuery(tableName, search, state.request.headers, schema, {
        ...preferOptions,
        ...(options.dbAggregates !== undefined ? { dbAggregates: options.dbAggregates } : {}),
      });
      rejectInvalidPreferences(query);
      // With `url-use-legacy-target-names` off, naming an aliased embed by its
      // relation name is `PGRST108` (`Plan.hs:1105-1108` `findLegacyUsage`).
      if (options.urlUseLegacyTargetNames === false) {
        const legacy = legacyTargetNames(query.select, query.embeddings ?? []);
        if (legacy[0]) throw legacyTargetNameDisabled(legacy[0]);
      }
      // `Range` restricts the requested page exactly like `limit`/`offset`
      // (PostgREST `ApiRequest.hs:230-246`), only for `GET`.
      const range = parseRangeHeader(state.request);
      const paged = range.lower !== null || query.limit !== undefined || query.offset !== undefined;
      const window = pageWindow(range, query.limit, query.offset);
      // `vTopLevelRange` is the `Range`/`limit`/`offset` intersection
      // (`ApiRequest.hs:236-246`); the status and the 416 check use the start
      // of that whole range (`RangeQuery.hs:96-111` `rangeOffset`), which is
      // also where the statement reads from. A `Range` header with a lower
      // bound replaces the root's `range_` (`Plan.hs:1044-1052`), so its lower
      // bound is the offset the response reports.
      const lower = range.lower ?? window.offset;
      // `vTopLevelRange == emptyRange` is refused before anything runs
      // (`ApiRequest.hs:232`: `InvalidRange … NegativeLimit`), the only allowed
      // empty range being `limit=0` (`hasLimitZero`, `ApiRequest.hs:245`). A
      // mutation never reaches this check (`Plan.hs:549-551`, `addRanges`), and
      // a non-integer `limit` is not a range at all.
      const topLevel = parameterRange(search.get('limit'), search.get('offset'));
      if (rangeIsEmpty(topLevel) && !hasLimitZero(topLevel)) {
        throw new AnygrestError(416, 'PGRST103', 'Requested range not satisfiable', 'Limit should be greater than or equal to zero.', null);
      }
      markPhase(state, 'parse');
      if (query.count) state.vars.countApplied = query.count;
      // The plan media type (`application/vnd.pgrst.plan`, `db-plan-enabled`):
      // the statement is explained instead of executed, and the response is
      // the plan body with the plan `Content-Type`.
      const planRequest = planRequestOf(state.request.headers.get('accept'), options.dbPlanEnabled === true);
      // `hooks.beforeRead`: the verified claims are known and the query is
      // parsed, so the hook may AND extra filters (e.g. from `claims.sub`)
      // onto `query.filters` before the plan, the `count` and the page see it.
      if (options.hooks?.beforeRead) {
        const hookContext = hookContextFor(state, { knex: database.knex, dialect: database.dialect }, 'table', tableName);
        const added = await options.hooks.beforeRead({ ...hookContext, query }, query);
        applyHookFilters(query, added as HookFilter[] | undefined, schema);
      }
      if (planRequest !== null) {
        return inTransaction(state, async (handle) => {
          markPhase(state, 'plan');
          markPhase(state, 'transaction');
          const plan = await explainStatement(handle, schema, tableName, query, planRequest, {
            maxRows: options.maxRows,
            ...(options.dbAggregates !== undefined ? { dbAggregates: options.dbAggregates } : {}),
            offset: window.offset,
            ...(window.limit !== undefined ? { limit: window.limit } : {}),
          });
          return planResponse(state, plan, method === 'HEAD');
        }, { mode: 'read' });
      }
      return inTransaction(state, async (handle) => {
        markPhase(state, 'plan');
        markPhase(state, 'transaction');
        const result = await executeRead(handle, schema, tableName, query, {
          maxRows: options.maxRows,
          ...(query.filters ? { parentFilters: query.filters } : {}),
          ...(options.dbAggregates !== undefined ? { dbAggregates: options.dbAggregates } : {}),
          offset: window.offset,
          ...(window.limit !== undefined ? { limit: window.limit } : {}),
          ...(query.ambientFilters ? { ambientFilters: query.ambientFilters } : {}),
          ...(query.ambientFilterPaths ? { ambientFilterPaths: query.ambientFilterPaths } : {}),
        });
        // `hooks.afterRead` sees the fetched rows inside the transaction, so it
        // can mask or reshape them (and read more data under the same role).
        if (options.hooks?.afterRead) {
          const context = hookContextFor(state, handle, 'table', tableName);
          const hooked = await options.hooks.afterRead({ ...context, query }, result.rows);
          result.rows = hooked;
        }
        return readResponse(
          state,
          result,
          lower,
          paged,
          method === 'HEAD',
          { database: handle, schema, query, search },
          {
            legacyNames: legacyTargetNames(query.select, query.embeddings ?? []),
            useLegacyTargetNames: options.urlUseLegacyTargetNames !== false,
          },
        );
      }, { mode: 'read' });
    }

    const body = await readJsonBody(state, bodyLimit);
    const { mutation } = parseRequest(tableName, method, search, state.request.headers, body, schema, { ...preferOptions, dialect: database.dialect });
    if (!mutation) {
      throw methodNotAllowed(state.request, tableAllow(schema, tableName));
    }
    // `ApiRequest.hs` reads `pMedia` from the request's `Accept` and
    // `MainTx.hs:140-145` fails a write whose query total is not 1; the write
    // layer enforces it (`write-read.ts` `assertSingular`) in every branch,
    // `return=minimal` included.
    try {
      const accept = acceptMediaType(state.request.headers.get('accept'));
      if (accept === 'singular-json' || accept === 'singular-json-strip') {
        mutation.base.prefer.acceptSingular = accept === 'singular-json-strip' ? 'singular-strip' : 'singular';
      }
    } catch {
      // An unacceptable `Accept` is a `406 PGRST107` that `responseMediaType`
      // raises once the write is done; the singular check is skipped here.
    }
    rejectInvalidPreferences(mutation.base.prefer);
    markPhase(state, 'parse');
    const writePlanRequest = planRequestOf(state.request.headers.get('accept'), options.dbPlanEnabled === true);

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
    // `hooks.beforeRead` also covers writes: the same filters bound the rows
    // a `PATCH`/`DELETE` may touch (and are validated before the write runs).
    // A `PUT` names its row by primary key only (`PGRST105`), so it gets the
    // hook's filters on its read-back query, not on its key selection.
    if (options.hooks?.beforeRead) {
      const hookContext = hookContextFor(state, { knex: database.knex, dialect: database.dialect }, 'table', tableName);
      const added = await options.hooks.beforeRead({ ...hookContext, query }, query);
      applyHookFilters(query, added as HookFilter[] | undefined, schema);
      if (mutation.kind !== 'replace') mutation.base.filters = query.filters;
    }
    const maximum = options.maxRows;
    // With `db-tx-allow-override` off, `tx=` is accepted but never read
    // (`Preferences.hs:135`), so it must not reach `Preference-Applied`.
    const txAllowOverride = state.vars.txAllowOverride !== false;
    const prefer = txAllowOverride
      ? mutation.base.prefer
      : { ...mutation.base.prefer, transaction: undefined };
    // `Plan.hs:191-198`: a plan over a relation or a routine is `Db`, so it
    // needs no transaction of its own before its statement runs.
    markPhase(state, 'plan');

    const write = <T>(statement: (handle: DbHandle) => Promise<T>): Promise<T> => inTransaction(state, statement);
    // The context an insert or replace runs with: the row cap for one
    // statement (`maxInsertRows`) travels with the database handle, so a
    // payload is written in chunks of at most that many rows (and never past
    // the engine's bound-parameter limit).
    const writeContext = (handle: DbHandle): WriteContext => ({
      database: handle,
      schema,
      ...(maximum !== undefined ? { maxRows: maximum } : {}),
      ...(options.maxInsertRows !== undefined ? { maxInsertRows: options.maxInsertRows } : {}),
      ...(writePlanRequest !== null
        ? { explain: (statement: { sql: string; bindings: readonly unknown[] }) => explainWith(handle, statement, writePlanRequest) }
        : {}),
    });

    // The status of an insert is the create (`201`) or, for a
    // `merge-duplicates` upsert whose every row already existed, the update
    // (`200`); the rest of the response is a write's (`write-read.ts`).
    const writePlan = (
      result: {
        rows: Record<string, unknown>[];
        count: number | null;
        created?: boolean;
        locationRow?: Record<string, unknown>;
      },
      kind: 'insert' | 'replace',
    ): WriteResponse => {
      const written = writeResponse({
        kind,
        table,
        prefer,
        ...(mutation.base.onConflict ? { onConflict: mutation.base.onConflict } : {}),
        outcome: {
          rows: result.rows,
          count: result.count ?? null,
          ...(result.created !== undefined ? { created: result.created } : {}),
          ...(result.locationRow !== undefined ? { locationRow: result.locationRow } : {}),
        },
        dialect: database.dialect,
        search,
      });
      // The primary key identifies the row of a `Location` the select may
      // have left out (`Query/Statements.hs:65-78`, `InsertSpec.hs`
      // `should not throw and return location header when selecting without PK`).
      if (kind === 'insert' && mutation.base.prefer.returnPreference === 'headers-only' && !written.location) {
        return {
          ...written,
          location: insertLocation(
            table,
            result.locationRow ? [result.locationRow] : result.rows,
            database.dialect,
          ),
        };
      }
      return written;
    };
    const insertResponse = (result: {
      rows: Record<string, unknown>[];
      count: number | null;
      created?: boolean;
    }): Response => {
      const written = writePlan(result, mutation.kind === 'replace' ? 'replace' : 'insert');
      return mutationResponse(state, result, responseMediaType(state), written);
    };

    // A read of the written rows is planned with the write's statement (the
    // checks after it, `MainTx.hs` `resultSteps`), so it rejects the
    // preferences it does not apply, like any read does.
    if (state.request.headers.get('prefer')) {
      const accepted = parsePrefer(state.request.headers.get('prefer'), {
        allowTxOverride: state.vars.txAllowOverride !== false,
      });
      rejectInvalidPreferences(accepted);
    }

    if (mutation.kind === 'insert') {
      const prepare = async (handle: DbHandle): Promise<Response> => {
        let rows: Record<string, unknown>[] = mutation.rows ?? [];
        if (options.hooks?.beforeWrite) {
          const context = hookContextFor(state, handle, 'table', tableName);
          const payload = await options.hooks.beforeWrite(
            { ...context, query, body: mutation.rows ?? [] },
            { op: mutation.base.onConflict ? 'upsert' : 'insert', rows },
          );
          rows = payload.rows ?? rows;
        }
        const writeCtx = writeContext(handle);
        const result = await insertRows(
          writeCtx,
          table,
          rows,
          query,
          mutation.base.prefer,
        );
        if (writePlanRequest !== null) {
          return planResponse(state, { plan: writePlanRequest, result: (writeCtx.lastExplain as ExplainResult | undefined) ?? { format: writePlanRequest.format, body: [] } }, false);
        }
        if (options.hooks?.afterWrite) {
          const context = hookContextFor(state, handle, 'table', tableName);
          result.rows = await options.hooks.afterWrite({ ...context, query }, result.rows);
        }
        return insertResponse(result);
      };
      return inTransaction(state, prepare);
    }

    if (mutation.kind === 'update') {
      let patch: Record<string, unknown> = mutation.patch ?? {};
      const result = await write(async (handle: DbHandle) => {
        if (options.hooks?.beforeWrite) {
          const context = hookContextFor(state, handle, 'table', tableName);
          const payload = await options.hooks.beforeWrite({ ...context, query, body: patch }, { op: 'update', patch });
          patch = payload.patch ?? patch;
        }
        const updateCtx: { database: DbHandle; schema: SchemaCache; maxRows?: number; explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<ExplainResult>; lastExplain?: ExplainResult } = {
          database: handle,
          schema,
          ...(maximum !== undefined ? { maxRows: maximum } : {}),
          ...(writePlanRequest !== null
            ? { explain: (statement: { sql: string; bindings: readonly unknown[] }) => explainWith(handle, statement, writePlanRequest) }
            : {}),
        };
        const written = await updateRows(
          updateCtx,
          table,
          patch,
          query,
          mutation.base.prefer,
          // `Prefer: handling`/`max-affected` until g6 parses them.
          state.request.headers.get('prefer'),
          Object.keys(patch),
        );
        if (writePlanRequest !== null) {
          return { ...written, planResult: updateCtx.lastExplain };
        }
        if (options.hooks?.afterWrite) {
          const context = hookContextFor(state, handle, 'table', tableName);
          written.rows = await options.hooks.afterWrite({ ...context, query }, written.rows);
        }
        return written;
      });
      if (writePlanRequest !== null) {
        return planResponse(state, { plan: writePlanRequest, result: ((result as unknown as { planResult?: ExplainResult }).planResult) ?? { format: writePlanRequest.format, body: [] } }, false);
      }
      const written = writeResponse({
        kind: 'update',
        table,
        prefer,
        // A patch that names no column selects `WHERE false` (`QueryBuilder.hs:181-196`).
        ...(Object.keys(patch).length > 0 ? {} : { wroteColumns: false }),
        outcome: { rows: result.rows, count: result.count ?? null },
        dialect: database.dialect,
      });
      return mutationResponse(state, result, responseMediaType(state), written);
    }

    if (mutation.kind === 'replace') {
      const result = await write(async (handle: DbHandle) => {
        let rows: Record<string, unknown>[] = mutation.rows ?? [];
        if (options.hooks?.beforeWrite) {
          const context = hookContextFor(state, handle, 'table', tableName);
          const payload = await options.hooks.beforeWrite(
            { ...context, query, body: rows },
            { op: 'replace', rows },
          );
          rows = payload.rows ?? rows;
        }
        const replaceCtx: { database: DbHandle; schema: SchemaCache; maxInsertRows?: number; explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<unknown>; lastExplain?: unknown } = { ...writeContext(handle), ...(writePlanRequest !== null ? { explain: (statement: { sql: string; bindings: readonly unknown[] }) => explainWith(handle, statement, writePlanRequest) } : {}) };
        const written = await replaceRows(
          replaceCtx,
          table,
          rows,
          query,
          mutation.base.prefer,
        );
        if (writePlanRequest !== null) {
          return { ...written, planResult: replaceCtx.lastExplain };
        }
        if (options.hooks?.afterWrite) {
          const context = hookContextFor(state, handle, 'table', tableName);
          written.rows = await options.hooks.afterWrite({ ...context, query }, written.rows);
        }
        return written;
      });
      if (writePlanRequest !== null) {
        return planResponse(state, { plan: writePlanRequest, result: ((result as unknown as { planResult?: ExplainResult }).planResult) ?? { format: writePlanRequest.format, body: [] } }, false);
      }
      // `201` when the row was inserted, `200` when it replaced one
      // (`Response.hs:148-164`, the `PUT` arm).
      return insertResponse(result);
    }

    const result = await write(async (handle: DbHandle) => {
      if (options.hooks?.beforeWrite) {
        const context = hookContextFor(state, handle, 'table', tableName);
        await options.hooks.beforeWrite({ ...context, query, body: {} }, { op: 'delete' });
      }
      const deleteCtx: { database: DbHandle; schema: SchemaCache; maxRows?: number; explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<ExplainResult>; lastExplain?: ExplainResult } = {
        database: handle,
        schema,
        ...(maximum !== undefined ? { maxRows: maximum } : {}),
        ...(writePlanRequest !== null
          ? { explain: (statement: { sql: string; bindings: readonly unknown[] }) => explainWith(handle, statement, writePlanRequest) }
          : {}),
      };
      const written = await deleteRows(
        deleteCtx,
        table,
        query,
        mutation.base.prefer,
        // `Prefer: handling`/`max-affected` until g6 parses them.
        state.request.headers.get('prefer'),
      );
      if (writePlanRequest !== null) {
        return { ...written, planResult: deleteCtx.lastExplain };
      }
      if (options.hooks?.afterWrite) {
        const context = hookContextFor(state, handle, 'table', tableName);
        written.rows = await options.hooks.afterWrite({ ...context, query }, written.rows);
      }
      return written;
    });
    if (writePlanRequest !== null) {
      return planResponse(state, { plan: writePlanRequest, result: ((result as unknown as { planResult?: ExplainResult }).planResult) ?? { format: writePlanRequest.format, body: [] } }, false);
    }
    const written = writeResponse({
      kind: 'delete',
      table,
      prefer,
      outcome: { rows: result.rows, count: result.count ?? null },
      dialect: database.dialect,
    });
    return mutationResponse(state, result, responseMediaType(state), written);
  } catch (error) {
    // A `400` from `parseRequest` is a failure of the `parse` phase, and the
    // transaction never opened, so the header reports `jwt, parse` only
    // (`ServerTimingSpec.hs:143-150`).
    if (error instanceof QueryParseError) markPhase(state, 'parse');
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
 * `Preference-Applied` (`Preferences.hs:174-192` `prefAppliedHeader`), in the
 * order the header lists its values, for one this code did not need to build
 * itself: `count=` and `tx=` a read or a routine call applied. A
 * write builds its own (`write-read.ts`). Nothing is applied to an error,
 * which answers before the transaction's preference is reached.
 */
function preferenceApplied(
  response: Response,
  applied: { tx?: 'commit' | 'rollback'; count?: string },
): Response {
  if (response.status >= 400) return response;
  const parts: string[] = [];
  // `count` precedes `tx` in PostgREST's order (`Preferences.hs:180-186`).
  if (applied.count) parts.push(`count=${applied.count}`);
  if (applied.tx) parts.push(`tx=${applied.tx}`);
  // A write already stated every preference it applied, `tx=` among them, so
  // only a value it did not report is appended here.
  const existing = response.headers.get('preference-applied') ?? '';
  const missing = parts.filter((part) => !existing.split(',').some((each) => each.trim() === part));
  if (missing.length === 0) return response;
  const add = (headers: Headers): void => {
    const current = headers.get('preference-applied');
    headers.set('preference-applied', current ? `${current}, ${missing.join(', ')}` : missing.join(', '));
  };
  // A saved response forgets its headers, so an empty body has to be saved too.
  if (response.body === null) {
    const headers = new Headers(response.headers);
    add(headers);
    return emptyResponse(response.status, headers);
  }
  const headers = new Headers(response.headers);
  add(headers);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * How the request's transaction ends (`MainTx.hs:164-171` `rollbackRequested`):
 * `tx=rollback` aborts it, `tx=commit` keeps it, and without either only
 * `db-tx-rollback-all` decides. `db-tx-allow-override` off makes `tx=` no
 * preference at all (`Preferences.hs` `fromHeaders`), so neither the decision
 * nor `Preference-Applied` sees it. A failed request always aborts, whatever
 * this says.
 */
export function applyTransactionPreference(
  options: Pick<AnygrestOptions, 'txRollbackAll' | 'txAllowOverride'>,
  preferHeader: string | null | undefined,
): { rollback: boolean; applied?: 'commit' | 'rollback' } {
  const rollbackAll = options.txRollbackAll === true;
  const tx = parsePrefer(preferHeader, { allowTxOverride: options.txAllowOverride !== false }).transaction;
  if (tx === 'rollback') return { rollback: true, applied: tx };
  if (tx === 'commit') return { rollback: false, applied: tx };
  return { rollback: rollbackAll };
}

/**
 * `true` for the engines that check a deferred constraint at `SET CONSTRAINTS
 * ALL IMMEDIATE`. CockroachDB answers "unimplemented: this syntax" to it, so
 * the check is only asked for where it exists.
 */
function dialectChecksDeferred(dialect: Dialect): boolean {
  return capabilitiesOf(dialect).deferredConstraints;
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
 * `iColumns` for `POST /rpc/:name` (`Plan.hs:217`, `ApiRequest.hs:116-137`):
 * the `?columns=` list, and for a form body also the body's own keys, which
 * `getPayload` folds into `columns` (`Payload.hs:60-61` parses a form body as
 * query parameters). A JSON body's keys are added by `resolveFunction` itself.
 * A query-string filter such as `id=gt.1` is never an argument key — it filters
 * the result — while a `GET`/`HEAD` passes every query-string key, which
 * `undefined` lets `rpcQueryParameters` decide.
 */
function routineArgumentKeys(
  search: URLSearchParams,
  method: string,
  contentType: string | null,
  body: string | null,
): { keys: string[]; columnKeys?: string[] } | undefined {
  if (method !== 'POST') return undefined;
  const columns = search.get('columns');
  // `?columns=` decides the argument keys by itself; a body key of its own is
  // then not an argument (`Payload.hs:43-48` makes such a body `RawJSON`, so
  // only the listed columns are parsed out of it).
  const keys: string[] = [];
  if (columns !== null) {
    for (const column of columns.split(',')) {
      const name = column.trim().toLowerCase();
      if (name !== '' && !keys.includes(name)) keys.push(name);
    }
  }
  const restrict = columns !== null;
  if (body !== null && (contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded')) {
    for (const key of new URLSearchParams(body).keys()) {
      const name = key.toLowerCase();
      if (!keys.includes(name)) keys.push(name);
    }
  }
  // `iColumns` is `?columns=` when the request has it and the body's keys
  // otherwise (`Payload.hs:43-48`); the matching keys are that list, and the
  // body's own keys are only named in the error.
  return { keys, columnKeys: restrict ? keys : undefined };
}

/**
 * `GET|POST /rpc/:name` — calls a database function (Supabase `supabase.rpc()`).
 */
async function handleRpc(
  state: RequestState,
  schema: SchemaCache,
  name: string,
  protocol: ProtocolOptions,
  inTransaction: InTransaction,
  hookContextFor: HookContextFor,
  hooks: Hooks | undefined,
  bodyLimit: BodyLimit,
  maxRows: number | undefined,
  dbPlanEnabled = false,
  dbAggregates?: boolean,
): Promise<Response> {
  const method = state.request.method.toUpperCase();
  // PostgREST answers `OPTIONS /rpc/:name` without calling the routine, so it
  // reports only the `jwt`, `parse` and `response` phases (`Performance.hs`).
  if (method === 'OPTIONS') {
    markPhase(state, 'parse');
    return infoResponse(state.request, rpcAllow(schema, name), protocol, true);
  }

  const url = new URL(state.request.url);
  const search = searchParamsOf(url.search);
  // A routine call takes a JSON, form-urlencoded or bare text body
  // (`callFunction` parses all three), so the raw text is passed through.
  const contentType = state.request.headers.get('content-type');
  const preferHeader = parsePrefer(state.request.headers.get('prefer'), {
    allowTxOverride: state.vars.txAllowOverride !== false,
  });
  // A call answers JSON, and CSV once it yields rows (`Plan/Negotiate.hs`); a
  // routine whose return type is `text`, `xml` or `bytea` also offers that type
  // as itself (`SchemaCache.hs:996-1002`). The return type is only known after
  // the call, so the `Accept` is negotiated once its result is in.
  const accept = state.request.headers.get('accept');
  // `vnd.pgrst.object+json` is a singular result whatever the routine returns.
  const wantsObject = (() => {
    try {
      const type = acceptMediaType(accept);
      return type === 'singular-json' || type === 'singular-json-strip';
    } catch {
      return false;
    }
  })();
  // An `octet-stream` body is bytes, not text (`Payload.hs:66`: `RawPay reqBody`
  // keeps the request's own `ByteString`, which `singleParameter`
  // (`SqlFragment.hs:159-166`) binds as a `bytea` value). Decoding it as UTF-8
  // would reject `0x00` and rewrite every non-ASCII byte.
  const payload: string | Uint8Array | null =
    method !== 'POST'
      ? null
      : mediaOf(contentType ?? null) === 'bytea'
        ? await readRequestBody(state.request, bodyLimit, 'bytes')
        : await readRequestBody(state.request, bodyLimit);
  const text = typeof payload === 'string' ? payload : null;
  const body = method === 'POST' ? await rpcBody(contentType, text) : null;
  // `Payload.hs:41-63`: with `Prefer: params=single-object` the body is the
  // routine's one argument whatever its media type (`Query.hs:68` sends it as
  // `JsonArgs` and `singleParameter` binds it as written), so it is not parsed.
  const singleObjectBody = preferHeader.singleObject === true && method === 'POST' && text !== null;
  // `Plan.hs:217`: `paramKeys` is `iColumns` for `POST /rpc/:name`, i.e. the
  // `?columns=` list, and the query-string keys for `GET`/`HEAD` (a POST filter
  // such as `id=gt.1` is never an argument key of an invoke).
  const argumentKeys = routineArgumentKeys(search, method, contentType, text);
  // `vTopLevelRange` is the `Range`/`limit`/`offset` intersection of a `GET`
  // (`ApiRequest.hs:230-246`); a routine's rows are paged by it exactly like a
  // table's, and the header carries its offset (`Response.hs` `CallReadPlan`).
  const range = parseRangeHeader(state.request);
  const window = pageWindow(range, routineNumber(search, 'limit'), routineNumber(search, 'offset'));
  // A routine call reads no `limit`/`offset` of its own (`qsRanges` belong to
  // the rows the call yields), so only the `Range` header can name its range,
  // and `parseRangeHeader` already refused an offside one (`ApiRequest.hs:232`).
  markPhase(state, 'parse');
  const planRequest = planRequestOf(accept, dbPlanEnabled);
  markPhase(state, 'plan');
  if (preferHeader.count) state.vars.countApplied = preferHeader.count;
  // A routine call is `ActRoutine`, which is always a database action
  // (`Plan.hs:191-198` `actionPlan`).
  // `planTxMode` (`MainTx.hs:209-211`): a read runs `READ ONLY`, and so does an
  // invoke of a `stable`/`immutable` routine, so a routine that writes is
  // refused by PostgreSQL (`25006`) instead of taking effect. The plan is
  // computed before the transaction it describes opens, as upstream builds it.
  const txMode = routineTxMode({
    schema,
    name,
    query: rpcQueryParameters(search, method !== 'POST', schema, name),
    // The raw body, not `rpcBody`'s parsed document: the mode only needs the
    // keys `findProc` matches on, which `bodyArguments` reads the same way.
    body: bodyArguments(payload, mediaOf(contentType ?? null)),
    media: mediaOf(contentType ?? null),
    method,
    ...(singleObjectBody ? { singleObject: true } : {}),
    ...(argumentKeys !== undefined ? { argumentKeys: argumentKeys.keys } : {}),
      ...(argumentKeys?.columnKeys !== undefined ? { columnKeys: argumentKeys.columnKeys } : {}),
  });
  const dbgArgs = { schema, name, query: search.toString(), body, method };
  const result = await inTransaction(state, async (handle) => {
    const called = await callFunction(
      handle,
      schema,
      name,
      search,
      singleObjectBody ? text : body,
      method,
      {
        ...(contentType !== null ? { contentType } : {}),
        ...(payload !== null ? { text: payload } : {}),
        ...(preferHeader ? { count: preferHeader.count } : {}),
        ...(wantsObject ? { object: true } : {}),
        ...(preferHeader.singleObject === true ? { singleObject: true } : {}),
        // The `Range` header names the page of a routine call (`qsRanges` is
        // empty for one, `ApiRequest.hs:230-246`), and `pageWindow` has already
        // intersected it with any `limit`/`offset`.
        ...(window.offset !== 0 ? { offset: window.offset } : {}),
        ...(window.limit !== undefined ? { limit: window.limit } : {}),
        ...(maxRows !== undefined ? { maxRows } : {}),
        ...(argumentKeys !== undefined ? { argumentKeys: argumentKeys.keys } : {}),
        ...(dbAggregates !== undefined ? { dbAggregates } : {}),
        ...(planRequest !== null ? { explain: (statement: { sql: string; bindings: readonly unknown[] }) => explainWith(handle, statement, planRequest) } : {}),
      },
    );
    // `hooks.afterRead` also sees the rows a routine call returned, inside the
    // same transaction.
    if (hooks?.afterRead && !called.void && !called.scalar) {
      const context = hookContextFor(state, handle, 'rpc', name);
      called.rows = await hooks.afterRead({ ...context, query: search, body }, called.rows);
    }
    return called;
  }, { mode: txMode });
  if (planRequest !== null) {
    return planResponse(state, { plan: planRequest, result: (result.plan as ExplainResult | undefined) ?? { format: planRequest.format, body: [] } }, method === 'HEAD');
  }
  // The routine's result is negotiated like a table's (`Plan/Negotiate.hs:56-85`):
  // its rows under the relation they are read from, a scalar under the domain
  // type it returns. A composite result answers rows, so it only offers JSON,
  // CSV and its relation's handlers — the raw types are the scalar's
  // (`SchemaCache.hs:996-1060`, `Plan.hs:230-249`).
  const mediaType = negotiateHandler(accept, schema, {
    ...(result.negotiation?.relation !== undefined ? { relation: result.negotiation.relation } : {}),
    ...(result.scalar && result.setScalar !== true && result.negotiation?.returnType !== undefined
      ? { returnType: result.negotiation.returnType, function: name }
      : {}),
    defaultSelect: result.negotiation?.defaultSelect !== false,
  });
  // `funcReturnsVoid`: a `void` routine answers `204` with no body and no
  // `Content-Type` (`Response.hs` `CallReadPlan` → `204`), which the spec's
  // `reset_sequence` helpers assert (`InsertSpec.hs:225-235`).
  if (result.void) {
    const headers = new Headers({ 'content-location': contentLocation(url.pathname, url.searchParams) });
    return new Response(null, { status: 204, headers });
  }
  if (mediaType === null) {
    const entries = (accept ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    throw AnygrestError.unsupportedMediaType(entries.length === 0 ? ['*/*'] : entries);
  }
  // `MainTx.hs:140-145` (`CallReadPlan`): a singular request whose query total
  // is not 1 fails, whatever the routine returns. `callFunction` already
  // enforces it for the composite and set-returning paths; the derived-table
  // (column-returning) shape read the filters before this check existed, so it
  // is repeated here on the call's own total.
  if (wantsObject && result.scalar !== true && result.rows.length > 1) {
    throw singularityError(result.rows.length);
  }
  // The routine answers its own `text`, `xml` or `bytea` value when its return
  // type offers that media type and the `Accept` names it
  // (`SchemaCache.hs:996-1002`, `Plan/Negotiate.hs:140-152`). A
  // `setof <domain>` has no such handler — the function-handler arm is
  // `NOT proretset` (`SchemaCache.hs:1064-1080`) — so its rows stay JSON and
  // `text/plain` is a `406`.
  const raw =
    result.media !== undefined &&
    result.setScalar !== true &&
    sameMediaType(mediaType, { other: result.media });
  // A function result is answered like a read (`Response.hs` `CallReadPlan`).
  // The `count=` total only fills the denominator of `Content-Range`, and only
  // when the request asked to count (`Response.hs:109`; `RpcSpec.hs:125-145`
  // expects `0-0/1` with a `200`). A page that starts past the end is a `416`
  // whose body is the `PGRST103` payload, not the routine rows. A page shorter
  // than the whole set is a `206` (`RangeQuery.hs:96-111`), but a routine that
  // answers a single row reports its page count as `1` (`pageCountSelectF`,
  // `Query/SqlFragment.hs:534-538`), so its page is never partial.
  const total = preferHeader?.count ? (result.total ?? null) : null;
  const { status, contentRange } = wholeRangeStatus(window.offset, result.rows.length, total, result.single);
  if (status === 416) throw invalidRange(window.offset, total);
  const headers = new Headers({
    'content-type': contentTypeOf(mediaType),
    'content-range': contentRange,
  });
  headers.set('content-location', contentLocation(url.pathname, url.searchParams));
  // A custom handler renders the whole result set, so it needs the rows of the
  // query — a scalar call has none to aggregate (`handlerF`,
  // `Query/SqlFragment.hs:627-635`).
  const relation = result.negotiation?.relation;
  const handled =
    relation !== undefined &&
    (typeof mediaType === 'object' || mediaType === 'json' || mediaType === 'csv' || mediaType === 'geojson')
      ? customHandlerOf(schema, relation, mediaType)
      : undefined;
  let response: Response;
  if (raw) {
    response = rawResponse(result.rows, mediaType);
  } else if (handled !== undefined) {
    // The handler's own statement runs against the served schema, whose domain
    // names its body references resolve only while the schema is on
    // `search_path` — so it runs in a request transaction like the call did.
    response = await inTransaction(state, (handle) =>
      customHandlerResponse(
        handle,
        schema,
        relation!,
        handled.handler,
        url.searchParams,
        mediaType,
        headers,
        handled.anyElement,
        handled.jsonbBody,
      ),
    );
  } else if (typeof mediaType === 'object') {
    throw AnygrestError.unsupportedMediaType([contentTypeOf(mediaType)]);
  } else {
    // A routine's body is a JSON document too, so `nulls=stripped` applies.
    const stripped = mediaType === 'array-json-strip' || mediaType === 'singular-json-strip';
    // A singular request renders the call's row as one object, not an array,
    // except a scalar routine, whose one value is the document (`Response.hs`
    // `CallReadPlan`, `SingularSpec.hs` "returns a single object for json proc");
    // the 406 for any other row count comes from `callFunction`
    // (`MainTx.hs:140-145`).
    // `funcReturnsSingle` (`Catalog/Routine.hs:109-112`) renders one object
    // whatever the `Accept` says (`asJsonSingleF`, `Query/SqlFragment.hs:232-236`):
    // a row of `OUT` parameters or a one-column `RETURNS TABLE` is
    // `{"num":3}`, not `[{"num":3}]`.
    const singularOutput = result.single;
    const payload =
      result.scalar && result.setScalar !== true
        ? scalarValue(result.rows[0])
        : singularOutput
          ? (result.rows[0] ?? null)
          : result.rows.map((row) => (result.scalar ? row.t : row));
    response =
      mediaType === 'csv'
        ? csvResponse(result.rows, { status, headers })
        : jsonResponse(stripped ? stripNulls(payload) : payload, { status, headers });
  }
  return method === 'HEAD' ? headResponse(response) : response;
}

/**
 * The statement a custom handler runs (`handlerF`,
 * `Query/SqlFragment.hs:627-635`): the request's own query of the relation,
 * aggregated by the handler's state function. The function is called
 * schema-qualified (`fromQi`) so it resolves inside the transaction's
 * `search_path`; a builtin handler never reaches here.
 */
function customHandlerStatement(
  database: DbHandle,
  schema: SchemaCache,
  relation: string,
  handler: LegacyHandler,
  search: URLSearchParams,
  anyElement = false,
): { sql: string; bindings: never[] } {
  const query = parseReadQuery(relation, search, undefined, schema, { dbAggregates: false });
  const quote = (name: string): string => String(database.knex.client.wrapIdentifier(name, {}));
  const handlerSql =
    handler.kind === 'json' || handler.kind === 'csv' || handler.kind === 'geojson' ? '' : `${quote(handler.schema)}.${quote(handler.name)}`;
  return handlerStatement(database, schema, relation, handlerSql, query, {
    builtin: handler.kind,
    anyElement,
  });
}

/**
 * The body of a relation rendered by an aggregate (`handlerF`,
 * `Query/SqlFragment.hs:627-635`): `SELECT <handler>(<relation>)` over the rows
 * of the same query the request reads (`Plan.hs` `ReadPlan`), so the filters
 * and the page apply. An empty result renders nothing, like the `string_agg`
 * of no row.
 */
function customHandlerResponse(
  database: DbHandle,
  schema: SchemaCache,
  relation: string,
  handler: LegacyHandler,
  search: URLSearchParams,
  mediaType: MediaType,
  headers: Headers,
  anyElement = false,
  jsonbBody = false,
): Promise<Response> {
  const compiled = customHandlerStatement(database, schema, relation, handler, search, anyElement);
  return Promise.resolve(database.knex.raw(compiled.sql, compiled.bindings) as unknown).then((result) => {
    // `db.raw` resolves to the driver's result, whose `rows` hold the one row
    // the aggregate produced; a driver that answers the rows themselves is
    // flattened to the same shape.
    const answer = result as { rows?: unknown[] } | unknown[];
    const rows = (Array.isArray(answer) ? answer : (answer.rows ?? [])) as unknown[];
    const flat = rows.flat() as unknown[];
    const first = flat[0];
    const raw = Array.isArray(first) ? first[0] : typeof first === 'object' && first !== null
      ? Object.values(first as Record<string, unknown>)[0]
      : first;
    // The driver hands a `bytea` over as a `Buffer`, a domain it does not know
    // as hex text, and a byte array as a list of numbers.
    const hex = typeof raw === 'string' && raw.startsWith('\\x') ? raw.slice(2) : null;
    const body: Uint8Array<ArrayBuffer> =
      raw === undefined || raw === null
        ? new Uint8Array(0)
        : hex !== null
          ? Uint8Array.from(Buffer.from(hex, 'hex'))
          : typeof raw === 'string'
            ? new TextEncoder().encode(raw)
            : ArrayBuffer.isView(raw)
              ? Uint8Array.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
              : Array.isArray(raw) && raw.every((byte) => typeof byte === 'number')
                ? Uint8Array.from(raw as number[])
                : typeof raw === 'object'
                  ? // A `json`-typed aggregate result: the driver parsed it.
                    new TextEncoder().encode(JSON.stringify(raw))
                  : new TextEncoder().encode(String(raw));
    // A handler over a `jsonb` domain answers the `jsonb` binary
    // representation, whose version byte PostgREST writes out as the body's
    // first byte (`\x01`, the `SOH` the custom media specs expect).
    const bodyBytes = jsonbBody ? Uint8Array.from([1, ...body]) : body;
    headers.set('content-length', String(bodyBytes.byteLength));
    return new Response(bodyBytes, { status: 200, headers });
  });
}

/**
 * The body of a routine that returns its value as itself: the scalar's text, or
 * its bytes for `application/octet-stream`. An empty result answers no body at
 * all, like the `null` of a scalar call (`Response.hs` `CallReadPlan`).
 */
function rawResponse(rows: ReadonlyArray<Record<string, unknown>>, mediaType: MediaType): Response {
  const value = rows.length === 0 ? undefined : scalarValue(rows[0]);
  // A `bytea` reaches the driver as hex text (`\x616e79`) for a domain the
  // driver does not know, so it is decoded back to its bytes.
  const hex = typeof value === 'string' && value.startsWith('\\x') ? value.slice(2) : null;
  const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : String(value);
  const bytes =
    hex !== null
      ? Uint8Array.from(Buffer.from(hex, 'hex'))
      : typeof mediaType === 'object' && mediaType.other === 'application/octet-stream'
        ? Uint8Array.from(Buffer.from(text, 'utf8'))
        : new TextEncoder().encode(text);
  const headers = new Headers({ 'content-type': contentTypeOf(mediaType), 'content-length': String(bytes.byteLength) });
  return new Response(bytes, { status: 200, headers });
}

/**
 * The number of rows a `Range` header asks for: its `upper - lower + 1`
 * (`rangeStatus`'s `rangeSize`). An open range has no length, and `undefined`
 * reads every row left rather than none.
 */
function rangeLength(range: PageRange): number | undefined {
  return range.upper === null || range.lower === null ? undefined : range.upper - range.lower + 1;
}

/**
 * The `limit`/`offset` of a routine's query string. A malformed one is
 * `PGRST100` (`QueryParams.hs`), which `callFunction` would reject anyway; the
 * page window only needs a usable one, so an unparsable value is ignored here.
 */
function routineNumber(search: URLSearchParams, name: 'limit' | 'offset'): number | undefined {
  const raw = search.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** The `Allow` methods of a table route; any other method is a `PGRST117`. */
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/**
 * PostgREST `db-read-only`: a write is refused with `405 PGRST117` and the
 * read-only `Allow` list, before any statement runs (`ApiRequest.hs`
 * `readOnlyRequest`, `Error.hs:117`). A routine is refused the same way, since
 * a `POST` there is the only way to call it.
 */
function assertWritableReadAllowed(method: string, options: AnygrestOptions, allow: string): void {
  if (options.readOnly !== true) return;
  if (!WRITE_METHODS.has(method)) return;
  throw new AnygrestError(405, 'PGRST117', `Unsupported HTTP method: ${method}`, null, null, { allow });
}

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
  state: RequestState,
  database: DbHandle,
  schema: SchemaCache,
  tableName: string,
  protocol: ProtocolOptions,
  readOnly = false,
): Promise<Response> {
  void database;
  if (!schema.table(tableName)) throw AnygrestError.notFound(tableName, schema.schema);
  // A read-only server advertises the methods a request may actually use.
  return infoResponse(state.request, readOnly ? readOnlyAllow(schema) : tableAllow(schema, tableName), protocol, true);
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
function buildRequestContext(
  state: RequestState,
  jwt: JwtOptions | undefined,
  trustForwardedFor = false,
): RequestContext {
  const headers = headerObject(state.request.headers, trustForwardedFor);
  const claims = state.vars.claims ?? {};
  const requested = typeof claims.role === 'string' ? claims.role : undefined;
  const role = requested ? (jwt?.roles?.[requested] ?? requested) : undefined;
  const timezone = readTimezone(state.request.headers.get('prefer'));

  return {
    claims: role ? claimsWithRole(claims, role) : claims,
    role: role ?? undefined,
    method: state.request.method.toUpperCase(),
    // `request.path` is `rawPathInfo` (`ApiRequest.hs:146`): the path alone. The
    // query string is not part of it, which a `db-pre-request` hook relies on
    // (`test.custom_headers` matches `/items` on `PATCH /items?id=eq.1`).
    path: rawRequestPath(state.request),
    headers,
    cookies: parseCookies(headers),
    ...(timezone ? { timezone } : {}),
    // `db-schemas`: the session's `search_path` leads with the schema this
    // request negotiated, so an unqualified table resolves there.
    ...(state.vars.schemaName ? { schema: state.vars.schemaName } : {}),
  };
}

function createSession(database: DatabaseClient, options: AnygrestOptions): DialectSession | null {
  if (!supportsSessionContext(database.dialect)) return null;
  return sessionFor(database.dialect, options.context ?? {});
}

function createVerifier(jwt: JwtOptions | undefined): JwtVerifier | null {
  if (!jwt) return null;
  if (jwt.verifier) return jwt.verifier;
  // Without a secret (or public key) no token can be verified; requests that
  // send one get PGRST300 (PostgREST's `JwtSecretMissing`) from
  // `authenticateRequest`.
  if (!jwt.secret && !jwt.publicKey) return null;
  const verifier = createJwtVerifier(verifierOptions(jwt));
  // `jwt-cache-max-entries`: a repeated token skips the signature check.
  return jwt.cacheMaxEntries && jwt.cacheMaxEntries > 0
    ? new JwtCache(verifier, jwt.cacheMaxEntries)
    : verifier;
}

/**
 * The verifier settings for a `jwt` option (`jwt-aud`, `jwt-secret` role claim).
 * A `jwt-secret` that is a JWK or a JWKSet is asymmetric key material, which
 * `createJwtVerifier` detects on its own (`Config.hs` `parseSecret`).
 */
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
 * Whether the request runs with no role at all: a JWT server started without
 * `db-anon-role` and without a token to take a role claim from. Its answer is
 * 401 PGRST302 before routing (`ApiRequest.hs:199-201`), so the resource is
 * never disclosed. A request that *did* send a token goes through
 * `authenticateRequest`, which decides on the token's own errors; a legacy
 * `required: false` server lets a tokenless request keep the connecting role
 * (with or without a key).
 */
function skipsAnonymous(request: Request, jwt: JwtOptions | undefined): boolean {
  if (!jwt || jwt.anonymousRole) return false;
  // A legacy `required: false` server never skips the request: a tokenless one
  // keeps the connecting role, and one that carries a token is still verified
  // (PGRST300 without a key, PGRST301/PGRST303 when invalid).
  if (jwt.required === false) return false;
  // With the default (`required: true`), only a request without a bearer token
  // is the anonymous one; a request with a token goes through
  // `authenticateRequest`, which answers PGRST300 (no key), PGRST301/PGRST303
  // (invalid token) or resolves the token's role.
  return !hasBearer(request);
}

function anonymousAccessDisabled(): JwtAuthError {
  return jwtTokenRequired();
}

/**
 * Returns the verified claims for the request, throwing the PostgREST errors
 * for a request that lacks a JWT secret (PGRST300), a token (PGRST302) or a
 * valid token (PGRST301/PGRST303). The claims always carry the role the request
 * runs as (`request.jwt.claims.role`, `Auth/Jwt.hs:122-130`).
 */
function authenticateRequest(
  request: Request,
  jwt: JwtOptions | undefined,
  verifier: JwtVerifier | null,
  builtinKeys: KeySet,
): Claims {
  if (!jwt) return {};

  const header = request.headers.get('authorization') ?? '';
  const lower = header.toLowerCase();
  if (!lower.startsWith('bearer')) {
    // No bearer token (no header, or a non-Bearer scheme): anonymous request.
    return anonymousClaims(jwt.anonymousRole, jwt.required, verifier !== null);
  }
  // A bare `Authorization: Bearer` carries an empty token (`Auth/Jwt.hs:90`);
  // an empty token is a decoding error (PGRST301), never an anonymous request.
  const token = header.slice(6).trim();
  // The built-in verification uses the key set loaded once at startup (a
  // JWK/JWKSet is not reparsed per request); a custom verifier keeps its own.
  const claims = verifyToken(token, jwt, verifier, builtinKeys);
  // The claims always carry the role the request runs as: from the token or
  // from `db-anon-role` (`Auth/Jwt.hs:115-121`), and 401 PGRST302 when neither
  // names one. The exception is a tokenless request on a legacy
  // `required: false` server, which keeps the connecting role.
  if (!verifier && !jwt.anonymousRole) return claims;
  // `jwt-aud`: a token whose `aud` does not include the configured audience is
  // 401 PGRST303 (`Auth/Jwt.hs:75-89` `checkClaims`), checked before the role
  // is resolved so an audience-less token never reaches the database.
  rejectWrongAudience(claims, jwt.audience);
  return claimsWithRole(claims, requestRole(claims, jwt.roleClaimKey ?? '$.role', jwt.anonymousRole));
}

/**
 * 401 PGRST303 "JWT not in audience" when a `jwt-aud` is configured and the
 * token's `aud` is a string or an array that does not match it (`ErrorSpec.hs`
 * expects 401, never a 403 from the database denying the role).
 */
function rejectWrongAudience(claims: Claims, audience: string | string[] | undefined): void {
  if (audience === undefined) return;
  const failure = validateClaims({ aud: claims.aud }, audience, Number.POSITIVE_INFINITY);
  if (failure !== null) throw jwtRejected({ code: 'PGRST303', details: null, message: failure });
}

/**
 * The verified claims of a token. Without a key no token can be verified, so
 * any token is PGRST300 (`Auth/JwtCache.hs:62-63`), whatever `jwt.required`
 * says. A token that was sent and cannot be decoded, verified or has invalid
 * claims is always 401 PGRST301/PGRST303 — `jwt.required: false` only affects a
 * request that sent *no* token, which `authenticateRequest` resolves through
 * `anonymousClaims` before ever getting here.
 */
function verifyToken(token: string, jwt: JwtOptions, verifier: JwtVerifier | null, keys: KeySet): Claims {
  // A server without `jwt-secret` answers 500 PGRST300 to any token
  // (`Auth/JwtCache.hs:62-63`, `NoJwtSecretSpec.hs:29-36`).
  if (!verifier) throw jwtSecretMissing();

  // The custom verifier checks the signature (PostgREST's decoding and claim
  // validation still apply); the built-in one verifies against secret/publicKey.
  const result = decodeJwt(token, verifierOptions(jwt), jwt.verifier, keys);
  // A broken token is the request's error (401), with `db-anon-role` or not.
  if ('error' in result) throw jwtRejected(result.error);
  return result.claims;
}

/** Exported for the routing tests: the derivation is PostgREST's `setClientIp`. */
export function headerObject(headers: Headers, trustForwardedFor = false): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    defineSafeProperty(out, key.toLowerCase(), value);
  });
  if (trustForwardedFor) {
    // `X-Forwarded-For` is a comma-separated chain; the leftmost entry is the
    // client. PostgREST surfaces it as `X-Real-IP` (`ApiRequest.hs`
    // `setClientIp`), which is what a database reads for the caller.
    const forwarded = headers.get('x-forwarded-for');
    const client = forwarded?.split(',')[0]?.trim();
    if (client) defineSafeProperty(out, 'x-real-ip', client);
  }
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

async function readJsonBody(state: RequestState, bodyLimit: BodyLimit): Promise<unknown> {
  const method = state.request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE' || method === 'OPTIONS') return null;
  // Read through the body limit (anygrest extension), never `request.text()`
  // directly: that would materialise an unbounded body first.
  const text = await readRequestBody(state.request, bodyLimit);
  // An empty body is no JSON document (`ApiRequest.hs` `pRequestJson`:
  // `Empty or invalid json`), for every write.
  if (text.trim() === '') throw invalidJson();
  const contentType = (state.request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (contentType === 'application/x-www-form-urlencoded') {
    return formBodyRows(text);
  }
  if (contentType === 'text/csv' || contentType === 'application/csv') {
    return csvBodyRows(text);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw invalidJson();
  }
}

/** `PGRST102` of a body that is not JSON (`Error.hs` `RequestBodyError`). */
function invalidJson(): AnygrestError {
  return new AnygrestError(400, 'PGRST102', 'Empty or invalid json');
}

/**
 * An `application/x-www-form-urlencoded` body is one row of text values
 * (`ApiRequest.hs` `pRequestSelect`'s form branch), whatever the method.
 */
function formBodyRows(text: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(text).entries());
}

/**
 * A `text/csv` body: the first line names the columns, every other line is a
 * row, and `NULL` is the `null` value (`ApiRequest.hs` `pRequestSelect`,
 * `insertBody`'s CSV decoder). A line of another width is refused.
 */
function csvBodyRows(text: string): Record<string, unknown>[] {
  const lines = text.split(/\r?\n/).filter((line, index, all) => !(index === all.length - 1 && line === ''));
  const [header, ...records] = lines;
  if (header === undefined) throw invalidJson();
  const columns = csvFields(header);
  return records.map((line) => {
    const fields = csvFields(line);
    if (fields.length !== columns.length) {
      throw new AnygrestError(400, 'PGRST102', 'All lines must have same number of fields');
    }
    return Object.fromEntries(columns.map((column, index) => [column, fields[index] === 'NULL' ? null : fields[index]]));
  });
}

/** One CSV line's fields; a quoted field may hold a comma. */
function csvFields(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Rejects a request that names another schema than the one this instance
 * serves. Only PostgreSQL-style servers expose several, anygrest serves one;
 * the header is optional and a matching value changes nothing.
 */
function assertProfile(
  headers: Headers,
  served: readonly string[],
  name: 'accept-profile' | 'content-profile',
): void {
  const profile = headers.get(name);
  if (profile === null || profile.trim() === '') return;
  if (served.includes(profile.trim())) return;
  // `Error.hs`'s `SchemaNotExposed` names the requested schema in the message
  // and lists the served ones in the hint (`MultipleSchemaSpec` pins both).
  throw AnygrestError.unknownProfile([...served], profile.trim());
}

/**
 * The schema a request is served from: the one its profile header names, or
 * the first exposed one. A profile the server does not expose is collected here
 * and answered by `PGRST106` from `assertProfile`, which cannot run yet because
 * the profile header of a `POST`/`PATCH` is only read with the body.
 */
/** The profile header a method negotiates its schema with (`ApiRequest.hs:210-227`). */
function profileHeaderName(method: string): 'accept-profile' | 'content-profile' {
  const upper = method.toUpperCase();
  return upper === 'POST' || upper === 'PATCH' || upper === 'PUT' || upper === 'DELETE'
    ? 'content-profile'
    : 'accept-profile';
}

function resolveProfile(
  headers: Headers,
  served: readonly string[],
  method: string,
): string | undefined {
  const profile = headers.get(profileHeaderName(method))?.trim();
  if (!profile) return served[0];
  return served.includes(profile) ? profile : served[0];
}

/** `db-schemas` with `context.schema` first: `context.schema`, then the rest. */
function exposedSchemas(options: AnygrestOptions): string[] {
  const declared = options.schemas ?? [];
  const first = options.context?.schema;
  const names = first ? [first, ...declared.filter((name) => name !== first)] : declared;
  return names.length > 0 ? names : [DEFAULT_SCHEMA];
}

/**
 * `hasDefaultSelect` (`Plan.hs:257-259`): a custom handler renders the whole
 * result set, so PostgREST only offers one when the projection is every column.
 */
function isDefaultSelect(query: QueryAST): boolean {
  const select = query.select;
  if (select.length === 0) return true;
  if (select.length > 1) return false;
  const node = select[0];
  return node?.kind === 'column' && node.column === '*';
}

function readResponse(
  state: RequestState,
  result: ReadResult,
  offset: number,
  partial: boolean,
  head: boolean,
  /** The relation, its read and handlers a custom body is rendered with (`handlerF`). */
  custom: {
    database: DbHandle;
    schema: SchemaCache;
    query: QueryAST;
    search: URLSearchParams;
  },
  legacy?: { legacyNames: Array<{ written: string; alias: string }>; useLegacyTargetNames: boolean },
): Response | Promise<Response> {
  // `Accept` decides the shape of a read (`Plan/Negotiate.hs:56-85`): JSON or
  // one object, and a relation read may also be `text/csv` or any media type
  // of an aggregate over its row type (`SchemaCache.hs:996-1060`). No
  // acceptable type is a `406 PGRST107`.
  const mediaType = negotiateHandler(state.request.headers.get('accept'), custom.schema, {
    relation: custom.query.table,
    // `hasDefaultSelect rPlan` (`Plan.hs:257-259`): a custom aggregate is only
    // offered when the projection covers the whole result set.
    defaultSelect: isDefaultSelect(custom.query),
  });
  if (mediaType === null) {
    const entries = (state.request.headers.get('accept') ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    throw AnygrestError.unsupportedMediaType(entries.length === 0 ? ['*/*'] : entries);
  }
  // A custom handler renders the whole result, so its response is built by the
  // handler query instead of the rows this read already fetched. GeoJSON is
  // included because a schema may override the builtin one for a relation
  // (`dbMediaHandlers`, `SchemaCache.hs:996-1080`).
  const handler =
    typeof mediaType === 'object' || mediaType === 'json' || mediaType === 'csv' || mediaType === 'geojson'
      ? customHandlerOf(custom.schema, custom.query.table, mediaType)
      : undefined;
  if (handler !== undefined) {
    const headers = new Headers({ 'content-type': contentTypeOf(mediaType) });
    const { status, contentRange } = rangeStatus(offset, result.rows.length, result.count, partial);
    headers.set('content-range', contentRange);
    const url = new URL(state.request.url);
    headers.set('content-location', contentLocation(url.pathname, url.searchParams));
    return Promise.resolve(
      customHandlerResponse(
        custom.database,
        custom.schema,
        custom.query.table,
        handler.handler,
        custom.search,
        mediaType,
        headers,
        handler.anyElement,
        handler.jsonbBody,
      ),
    ).then((response) => (head ? headResponse(response) : response));
  }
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
  const url = new URL(state.request.url);
  headers.set('content-location', contentLocation(url.pathname, url.searchParams));

  // `nulls=stripped` drops every `null` field before the document is written
  // (`NullsStripSpec.hs`).
  const rows = mediaType === 'array-json-strip' ? (stripNulls(result.rows) as Record<string, unknown>[]) : result.rows;
  const response = csv
    ? csvResponse(result.rows, { status, headers })
    : single
      ? result.rows.length === 0
        ? singularityResponse(singularNoRows(errorVerbosity(state.vars.errorVerbosity)), headers)
        : result.rows.length > 1
          ? singularityResponse(singularMultiple(result.rows.length, errorVerbosity(state.vars.errorVerbosity)), headers)
          : jsonResponse(
              mediaType === 'singular-json-strip' ? stripNulls(result.rows[0]) : result.rows[0],
              { status, headers },
            )
      : jsonResponse(rows, { status, headers });
  return head ? headResponse(response) : response;
}

/**
 * The answer of a mutation, from what the write layer decided (`write-read.ts`
 * `WriteResponse`: status, `Content-Range`, `Preference-Applied`, `Location`).
 * PostgREST builds it per mutation kind in `Response.hs` (`actionResponse`,
 * `Response.hs:88-215`).
 */
function mutationResponse(
  state: RequestState,
  result: { rows: Record<string, unknown>[]; count: number | null },
  mediaType: MediaType,
  written: WriteResponse,
): Response {
  const head = state.request.method.toUpperCase() === 'HEAD';
  const singular = mediaType === 'singular-json' || mediaType === 'singular-json-strip';
  const csv = mediaType === 'csv';
  // `nulls=stripped` drops every `null` field of the written rows too
  // (`NullsStripSpec.hs`).
  const rows = mediaType === 'array-json-strip' ? (stripNulls(result.rows) as Record<string, unknown>[]) : result.rows;
  const headers = new Headers({ 'content-type': contentTypeOf(mediaType) });
  if (written.contentLocation) headers.set('content-location', written.contentLocation);
  if (written.location) headers.set('location', written.location);
  if (written.contentRange) headers.set('content-range', written.contentRange);
  if (written.preferenceApplied) headers.set('preference-applied', written.preferenceApplied);
  // A bodiless answer carries no `Content-Type`. An insert answers with an
  // explicit `Content-Length: 0` and every other write omits it, as their
  // `Response.hs` arms do.
  if (!written.sendBody) {
    headers.delete('content-type');
    if (written.status === 201) headers.set('content-length', '0');
    return head ? headResponse(emptyResponse(written.status, headers)) : emptyResponse(written.status, headers);
  }
  let response: Response;
  if (singular) {
    response = result.rows.length === 0
      ? singularityResponse(singularNoRows(errorVerbosity(state.vars.errorVerbosity)), headers)
      : result.rows.length > 1
        ? singularityResponse(singularMultiple(result.rows.length, errorVerbosity(state.vars.errorVerbosity)), headers)
        : jsonResponse(
            mediaType === 'singular-json-strip' ? stripNulls(result.rows[0]) : result.rows[0],
            { status: written.status, headers },
          );
  } else {
    response = csv
      ? csvResponse(result.rows, { status: written.status, headers })
      : jsonResponse(rows, { status: written.status, headers });
  }
  return head ? headResponse(response) : response;
}

function singularNoRows(verbosity: ErrorVerbosity): Record<string, unknown> {
  return { ...singularityError(0).toJSON(verbosity) };
}

function singularMultiple(rows: number, verbosity: ErrorVerbosity): Record<string, unknown> {
  return { ...singularityError(rows).toJSON(verbosity) };
}

/**
 * The 406 of a singular request whose result has no or several rows: an error
 * response, so its body is `application/json` whatever the request accepted
 * (`Error.hs` `errorResponseFor`, which answers every error as JSON).
 */
function singularityResponse(body: Record<string, unknown>, headers: Headers): Response {
  const errorHeaders = new Headers(headers);
  errorHeaders.set('content-type', JSON_CONTENT_TYPE);
  return jsonResponse(body, { status: 406, headers: errorHeaders });
}

/**
 * `42501` (insufficient privilege) is 401 `WWW-Authenticate: Bearer` when the
 * request ran as the anonymous role and 403 otherwise: PostgREST compares the
 * transaction's role with `db-anon-role` (`Error.hs:583-586`), so the same
 * denial asks the caller to authenticate when they could still do so.
 */
function unauthorizedWhenAnonymous(state: RequestState, error: unknown): unknown {
  const raised = asPostgrestError(error);
  if (raised === null || raised.code !== '42501' || raised.status !== 403) return error;
  if (!isRequestRoleDenial(raised)) return error;
  return anonymousRequest(state) ? unauthorized(raised) : error;
}

/**
 * Whether the request ran as PostgREST's anonymous role. PostgREST compares the
 * transaction role with `db-anon-role` (`Error.hs:583-586`), so a token is not
 * what decides it: a request without a `jwt` runs as the connecting role and is
 * authenticated, and a token that names `db-anon-role` is anonymous.
 */
function anonymousRequest(state: RequestState): boolean {
  return state.vars.claimsRole === 'anonymous';
}

/**
 * A `42501` the request's own role hit. The transaction applies the request
 * context (claims, headers, `search_path`) before the `db-pre-request` hook, so
 * the hook can answer with a `42501` of its own, and that one is the hook's
 * decision — it carries no table (`Error.hs:583-586` restricts itself to
 * PostgreSQL's relation form) and must not be turned into a 401.
 */
function isRequestRoleDenial(error: AnygrestError): boolean {
  return error.origin !== 'hook';
}

/** A request that carries a (possibly empty) `Bearer` token. */
function hasBearer(request: Request): boolean {
  return (request.headers.get('authorization') ?? '').trim().toLowerCase().startsWith('bearer');
}

/**
 * The role a request on a legacy `required: false` server runs as: a request
 * without a token keeps the connecting role unless `anonymousRole` is set, and
 * an authenticated token resolves to its own role claim (or `anonymousRole`
 * when the claim is absent). An invalid token never reaches here — it is 401.
 */
function ranAsAnonymous(request: Request, claims: Claims, verifier: JwtVerifier | null, jwt: JwtOptions): boolean {
  if (!jwt.anonymousRole) return false;
  const tokenIgnored = verifier === null || (hasBearer(request) && claims.role === undefined);
  return tokenIgnored || claims.role === jwt.anonymousRole;
}

/**
 * The one line a request logs (`ResponseObs`, `App.hs:200-204` -> `Logger.hs`
 * `apacheFormat`): client, role, time, method, raw path with query, HTTP
 * version, status and body length in bytes. The body length is the one sent,
 * so a bodied answer reports its `Content-Length` and no-body answers `-`.
 */
function writeAccessLine(
  logger: Logger,
  level: LogLevel,
  request: Request,
  state: RequestState,
  response: Response,
): void {
  logAccess(logger, level, {
    remoteAddress: clientAddress(request, state.vars.trustForwardedFor === true, '-'),
    role: state.vars.role,
    timestamp: apacheTimestamp(new Date()),
    method: request.method.toUpperCase(),
    path: rawPathWithQuery(request),
    httpVersion: httpVersionOf((request as { raw?: { httpVersion?: string } }).raw),
    status: response.status,
    contentLength: bodyLength(response),
    referer: request.headers.get('referer'),
    userAgent: request.headers.get('user-agent'),
  });
}

/** The body length the response states, or `null` when it carried none. */
function bodyLength(response: Response): number | null {
  if (response.body === null) return null;
  const stated = response.headers.get('content-length');
  return stated === null ? null : Number(stated);
}

/**
 * The request target as the client wrote it: the raw path (a `%2F` kept
 * escaped, like PostgREST's `rawPathInfo`) and the raw query string.
 */
function rawPathWithQuery(request: Request): string {
  const url = request.url;
  // `rawRequestPath` stops at the `?`; the query string is appended as written.
  const start = url.indexOf('?');
  if (start === -1) return rawRequestPath(request);
  const end = url.indexOf('#', start);
  return `${rawRequestPath(request)}${end === -1 ? url.slice(start) : url.slice(start, end)}`;
}

/**
 * The `response.headers` / `response.status` a `db-pre-request` hook set
 * (`Response.hs:241-258` `overrideStatusHeaders`): a malformed document or
 * status is the `500 PGRST111`/`PGRST112` it would be upstream. The overrides
 * do not apply to a `401`/`403` answered before a transaction (there is no GUC
 * then).
 */
function applyGucs(response: Response, guc: GucOverrides | undefined): Response {
  if (!guc || (guc.headers === undefined && guc.status === undefined)) return response;
  const headers = decodeGucHeaders(guc.headers);
  const status = decodeGucStatus(guc.status);
  const withHeaders = applyGucHeaders(response, headers);
  return status === null ? withHeaders : applyGucStatus(withHeaders, status);
}

function errorResponse(state: RequestState, error: unknown, debug: boolean): Response {
  const request = state.request;
  // `client-error-verbosity` (`Config.hs` `Verbosity`): `minimal` hides
  // `details` and `hint` on every error, as `errorPayload` does.
  const verbosity = errorVerbosity(state.vars.errorVerbosity);
  // The state exists from the first middleware on; a request that failed
  // before it (never the case today) still gets a response.
  // The request transaction translates a driver failure before it leaves
  // `inTransaction`, and `unauthorizedWhenAnonymous` turns an anonymous `42501`
  // into a 401, so a PostgREST error class is decided by the shape it has, not
  // by `instanceof` alone.
  const raised = asPostgrestError(error);
  if (raised !== null) {
    // A `42501` is 401 for an anonymous request and 403 for an authenticated
    // one (`Error.hs:583-586`); decided here, where the error is rendered, so
    // it applies however the driver error reached this point.
    // `Allow` on a 405, `Content-Range` on a 416, `WWW-Authenticate` on a 401
    // (PostgREST `Error.hs`), and `Proxy-Status: PostgREST; error=<code>` on
    // every error (`Error.hs:88-90`); the headers are post-processed so the
    // protocol layer (`Vary`, CORS) still merges into them.
    const mapped = unauthorizedWhenAnonymous(state, raised) as AnygrestError;
    const response = jsonResponse(mapped.toJSON(verbosity), errorResponseInit(mapped, verbosity));
    return request.method.toUpperCase() === 'HEAD' ? headResponse(response) : response;
  }
  // A query-string parse error carries PostgREST's own code and status
  // (`PGRST100` and friends); the parser throws it before a handler wraps it
  // (`/rpc/:name` parses its parameters in `callFunction`).
  if (error instanceof QueryParseError || (error instanceof Error && error.name === 'QueryParseError')) {
    const parseError = error as QueryParseError;
    // A parse error is an `AnygrestError` elsewhere, so it carries the same
    // `Proxy-Status` and verbosity as one; `minimal` drops `details` too.
    const parseFailure = new AnygrestError(parseError.status, parseError.code, parseError.message, parseError.details);
    return jsonResponse(parseFailure.toJSON(verbosity), errorResponseInit(parseFailure, verbosity));
  }
  if (debug) console.error(error);
  // A driver failure that escaped a handler is translated like any other, so a
  // known SQLSTATE keeps its code and the statement is never echoed. Anything
  // else is PostgREST's opaque 500 (`Error.hs:490-500`).
  const translated = isDbError(error) ? translateDbError(error, dialectOf(state)) : null;
  if (translated) {
    // `unauthorizedWhenAnonymous` also covers the failure that left a
    // transaction already translated into an `AnygrestError`.
    const mapped = unauthorizedWhenAnonymous(state, translated) as AnygrestError;
    return jsonResponse(mapped.toJSON(verbosity), errorResponseInit(mapped, verbosity));
  }
  const opaque = new AnygrestError(500, 'PGRST500', 'Internal server error');
  return jsonResponse(opaque.toJSON(verbosity), errorResponseInit(opaque, verbosity));
}

/**
 * An error rendered as a PostgREST body. It is an `AnygrestError` unless two
 * copies of the module see different class objects, so a value that carries the
 * class's body (a `code` and `status` and its `toJSON`) is accepted as well.
 */
function asPostgrestError(error: unknown): AnygrestError | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as Partial<AnygrestError>;
  if (typeof candidate.code !== 'string' || typeof candidate.status !== 'number') return null;
  if (error instanceof AnygrestError || typeof candidate.toJSON === 'function') return candidate as AnygrestError;
  // A copy from a second module instance still has the class's fields.
  if (typeof candidate.errorCode !== 'function' || !('details' in candidate) || !('hint' in candidate)) return null;
  return Object.assign(new AnygrestError(candidate.status, candidate.code, candidate.message ?? ''), candidate, {
    message: candidate.message ?? '',
  });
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
function dialectOf(state: RequestState): Dialect {
  return state.vars.dialect ?? 'postgres';
}
