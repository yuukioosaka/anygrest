/**
 * Environment parsing for the `anygrest` launcher (`src/server.ts`).
 *
 * The launcher is a module with top-level side effects (it connects, seeds and
 * listens), so the parsing lives here: pure functions over the raw env strings
 * that the launcher — and the tests — can call without starting a server.
 *
 * Every value is parsed strictly. A malformed setting fails the start with a
 * `RangeError` that names the variable and shows the offending value, rather
 * than being coerced into something that looks plausible: `Number('abc')` is
 * `NaN` (which would silently disable a limit), `Number('')` is `0`, and
 * `Number('1e3')` is `1000` — none of those is what an operator meant to type.
 */

/**
 * How a setting is spelled in the environment when it is off. `ANYGREST_DEBUG`
 * follows the `true`/`false` string booleans of the other `ANYGREST_*`/`PGRST_*`
 * flags (`ANYGREST_DEBUG=true` in `examples/postgrest-spec/server.ts`); a bare
 * `1`/`0` is accepted too, the way shell scripts and container envs write them.
 */
export type EnvBoolean = boolean;

/** The canonical decimal form of a non-negative integer: digits only, no sign, no exponent, no `.` */
const DECIMAL_INTEGER = /^\d+$/;

function describe(value: string): string {
  return JSON.stringify(value);
}

/**
 * A port number from `PORT`: an integer from `1` to `65535` (`0` would bind an
 * ephemeral port the banner could not advertise; `65536` is not a port).
 * Unset keeps `fallback`. Whitespace around the digits is tolerated.
 */
export function parsePort(raw: string | undefined, fallback = 3000): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!DECIMAL_INTEGER.test(trimmed)) {
    throw new RangeError(`anygrest: PORT must be an integer from 1 to 65535 (got ${describe(raw)})`);
  }
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`anygrest: PORT must be an integer from 1 to 65535 (got ${describe(raw)})`);
  }
  return port;
}

/**
 * `ANYGREST_DEBUG`: turns on the `debug` option (`false` by default).
 *
 * With `debug` on, `createAnygrest` writes to stderr the SQL a transaction
 * issued together with its bound values, and logs unexpected failures in full.
 * Bound values are the request's data — JWT-derived claims, row values, PII —
 * so the launcher must not turn it on for the operator: it is opt-in per run.
 *
 * Accepted: unset/empty → `false`; `true`/`false`, `1`/`0` (case-insensitive,
 * whitespace trimmed). Anything else is a typo that fails the start instead of
 * being read as `false` (or worse, truthy).
 */
export function parseDebug(raw: string | undefined): EnvBoolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'false' || value === '0') return false;
  if (value === 'true' || value === '1') return true;
  throw new RangeError(`anygrest: ANYGREST_DEBUG must be true/false or 1/0 (got ${describe(raw)})`);
}

/**
 * `MAX_BODY_BYTES`: the launcher's `maxBodyBytes` (the request body size limit,
 * an anygrest extension). Unset keeps the `createAnygrest` default (10 MiB).
 *
 * Accepted: a positive safe integer in plain decimal — digits only, no sign,
 * no `.`, no exponent — or the literal `Infinity` to lift the limit, the same
 * spelling `maxBodyBytes: Infinity` uses in code. `0` is refused: in code it
 * means unlimited, and an env var that reads `0` is far more likely to be a
 * missing count or an unset template than a deliberate "no limit"; write
 * `Infinity` for that. Negative, NaN, fractional (`1.5`), exponential (`1e3`)
 * and non-numeric values all throw.
 */
export function parseMaxBodyBytes(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  const invalid = (): RangeError =>
    new RangeError(
      `anygrest: MAX_BODY_BYTES must be a positive integer number of bytes, or Infinity to lift the limit (got ${describe(raw)})`,
    );
  if (!DECIMAL_INTEGER.test(value)) throw invalid();
  const bytes = Number(value);
  // `0` is "unlimited" in code, never what an env var means; a value past
  // `Number.MAX_SAFE_INTEGER` would silently round to a different limit.
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw invalid();
  return bytes;
}

/**
 * `MAX_ROWS`: the launcher's `maxRows` (`db-max-rows`). Unset keeps the
 * launcher's long-standing default of 1000. Accepted: a non-negative safe
 * integer in plain decimal (`0` caps every read at zero rows, which is a
 * deliberate PostgREST setting). Negative, fractional and non-numeric values
 * throw.
 */
export function parseMaxRows(raw: string | undefined, fallback = 1000): number {
  if (raw === undefined) return fallback;
  const value = raw.trim();
  const invalid = (): RangeError =>
    new RangeError(`anygrest: MAX_ROWS must be a non-negative integer (got ${describe(raw)})`);
  if (!DECIMAL_INTEGER.test(value)) throw invalid();
  const rows = Number(value);
  if (!Number.isSafeInteger(rows)) throw invalid();
  return rows;
}

/**
 * A required JWT secret (`JWT_SECRET`). The launcher never invents a default:
 * a well-known fallback would let anyone mint tokens.
 */
export function parseJwtSecret(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    throw new RangeError('anygrest: JWT_SECRET is required when JWT authentication is configured (set JWT_SECRET)');
  }
  return raw;
}

/** A PEM public key from the environment; `\n` escapes (single-line secrets) become newlines. */
export function parseJwtPublicKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  return raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
}

/** Accepted JWT algorithms (`JWT_ALGORITHMS`, comma-separated). */
const JWT_ALGORITHMS = ['HS256', 'HS384', 'HS512', 'RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512'] as const;
export type JwtAlgorithmName = (typeof JWT_ALGORITHMS)[number];

export function parseJwtAlgorithms(raw: string | undefined): JwtAlgorithmName[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const values = raw.split(',').map((v) => v.trim()).filter((v) => v !== '');
  const invalid = (): RangeError =>
    new RangeError(
      `anygrest: JWT_ALGORITHMS must be a comma-separated list of ${JWT_ALGORITHMS.join('/')} (got ${describe(raw)})`,
    );
  if (values.length === 0) throw invalid();
  for (const value of values) {
    if (!(JWT_ALGORITHMS as readonly string[]).includes(value)) throw invalid();
  }
  return values as JwtAlgorithmName[];
}

/** A required integer setting (e.g. `JWT_CACHE_MAX_ENTRIES`), with a lower bound. */
export function parseEnvInt(
  raw: string | undefined,
  name: string,
  options: { min: number; fallback?: number },
): number | undefined {
  if (raw === undefined || raw.trim() === '') return options.fallback;
  const value = raw.trim();
  const invalid = (): RangeError =>
    new RangeError(`anygrest: ${name} must be an integer >= ${options.min} (got ${describe(raw)})`);
  if (!/^-?\d+$/.test(value)) throw invalid();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < options.min) throw invalid();
  return parsed;
}

/** A positive integer setting, or `Infinity` (`0` is refused like `MAX_BODY_BYTES`). */
export function parseEnvPositiveIntOrInfinity(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = raw.trim();
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  const invalid = (): RangeError =>
    new RangeError(`anygrest: ${name} must be a positive integer, or Infinity to lift the limit (got ${describe(raw)})`);
  if (!DECIMAL_INTEGER.test(value)) throw invalid();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw invalid();
  return parsed;
}

/** A boolean flag: `true`/`false`, `1`/`0` (case-insensitive), `fallback` when unset/empty. */
export function parseEnvBoolean(raw: string | undefined, name: string, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new RangeError(`anygrest: ${name} must be true/false or 1/0 (got ${describe(raw)})`);
}

/** A comma-separated list of non-empty strings; unset/empty is `undefined`. */
export function parseEnvList(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const values = raw.split(',').map((v) => v.trim()).filter((v) => v !== '');
  return values.length === 0 ? undefined : values;
}

/** An enum setting (`name` lists the accepted values). */
export function parseEnvEnum<T extends string>(
  raw: string | undefined,
  name: string,
  allowed: readonly T[],
  fallback?: T,
): T | undefined {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim();
  if (!(allowed as readonly string[]).includes(value)) {
    throw new RangeError(`anygrest: ${name} must be one of ${allowed.join(', ')} (got ${describe(raw)})`);
  }
  return value as T;
}

/**
 * Parses the environment into the `createAnygrest` options the launcher sets.
 * Pure over the env object so the launcher and the tests share one mapping.
 */
export function parseServerOptions(env: Record<string, string | undefined>): import('../src/app.js').AnygrestOptions {
  const options: import('../src/app.js').AnygrestOptions = {};

  const debug = parseDebug(env.ANYGREST_DEBUG);
  const maxRows = parseMaxRows(env.MAX_ROWS);
  options.debug = debug;
  options.maxRows = maxRows;

  const maxBodyBytes = parseMaxBodyBytes(env.MAX_BODY_BYTES);
  if (maxBodyBytes !== undefined) options.maxBodyBytes = maxBodyBytes;

  const maxInsertRows = parseEnvInt(env.MAX_INSERT_ROWS, 'MAX_INSERT_ROWS', { min: 1 });
  if (maxInsertRows !== undefined) options.maxInsertRows = maxInsertRows;

  const schema = env.ANYGREST_SCHEMA?.trim();
  if (schema) options.context = { ...options.context, schema };
  const extraSearchPath = parseEnvList(env.ANYGREST_EXTRA_SEARCH_PATH);
  if (extraSearchPath) options.context = { ...options.context, extraSearchPath };

  if (env.PGRST_DB_TX_ROLLBACK_ALL === 'true') options.txRollbackAll = true;
  if (env.PGRST_DB_TX_ALLOW_OVERRIDE === 'false') options.txAllowOverride = false;

  // JWT: only when any JWT setting is present, so the zero-config SQLite demo
  // (no JWT) still runs with the connecting role.
  const jwtSecret = env.JWT_SECRET;
  const jwtPublicKey = parseJwtPublicKey(env.JWT_PUBLIC_KEY);
  const hasJwt = jwtSecret !== undefined || jwtPublicKey !== undefined || env.JWT_ANONYMOUS_ROLE !== undefined
    || env.JWT_ROLE_CLAIM_KEY !== undefined || env.JWT_AUDIENCE !== undefined || env.JWT_ALGORITHMS !== undefined
    || env.JWT_ROLES !== undefined || env.JWT_REQUIRED !== undefined || env.JWT_CACHE_MAX_ENTRIES !== undefined;
  if (hasJwt) {
    const jwt: NonNullable<import('../src/app.js').AnygrestOptions['jwt']> = {};
    if (jwtSecret !== undefined) jwt.secret = parseJwtSecret(jwtSecret);
    if (jwtPublicKey !== undefined) jwt.publicKey = jwtPublicKey;
    const algorithms = parseJwtAlgorithms(env.JWT_ALGORITHMS);
    if (algorithms) jwt.algorithms = algorithms;
    const audience = parseEnvList(env.JWT_AUDIENCE);
    if (audience) jwt.audience = audience.length === 1 ? audience[0] : audience;
    const anonymousRole = env.JWT_ANONYMOUS_ROLE?.trim();
    if (anonymousRole) jwt.anonymousRole = anonymousRole;
    const roleClaimKey = env.JWT_ROLE_CLAIM_KEY?.trim();
    if (roleClaimKey) jwt.roleClaimKey = roleClaimKey;
    if (env.JWT_REQUIRED !== undefined) jwt.required = parseEnvBoolean(env.JWT_REQUIRED, 'JWT_REQUIRED', true);
    const cacheMaxEntries = parseEnvInt(env.JWT_CACHE_MAX_ENTRIES, 'JWT_CACHE_MAX_ENTRIES', { min: 0 });
    if (cacheMaxEntries !== undefined) jwt.cacheMaxEntries = cacheMaxEntries;
    if (env.JWT_ROLES !== undefined) {
      const roles: Record<string, string> = {};
      for (const entry of (env.JWT_ROLES ?? '').split(',')) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0 || eq === trimmed.length - 1) {
          throw new RangeError(`anygrest: JWT_ROLES must be comma-separated claim=role pairs (got ${describe(env.JWT_ROLES)})`);
        }
        roles[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
      if (Object.keys(roles).length > 0) jwt.roles = roles;
    }
    options.jwt = jwt;
  }

  if (env.ANYGREST_OPENAPI !== undefined) options.openapi = parseEnvBoolean(env.ANYGREST_OPENAPI, 'ANYGREST_OPENAPI', false);
  const openApiMode = parseEnvEnum(env.ANYGREST_OPENAPI_MODE, 'ANYGREST_OPENAPI_MODE', ['follow-privileges', 'ignore-privileges', 'disabled'] as const);
  if (openApiMode !== undefined) options.openApiMode = openApiMode;
  const openApiServerProxyUri = env.ANYGREST_OPENAPI_SERVER_PROXY_URI?.trim();
  if (openApiServerProxyUri) options.openApiServerProxyUri = openApiServerProxyUri;
  const openApiCacheMaxEntries = parseEnvInt(env.ANYGREST_OPENAPI_CACHE_MAX_ENTRIES, 'ANYGREST_OPENAPI_CACHE_MAX_ENTRIES', { min: Number.MIN_SAFE_INTEGER });
  if (openApiCacheMaxEntries !== undefined) options.openApiCacheMaxEntries = openApiCacheMaxEntries;
  if (env.ANYGREST_OPENAPI_SECURITY_ACTIVE !== undefined) {
    options.openApiSecurityActive = parseEnvBoolean(env.ANYGREST_OPENAPI_SECURITY_ACTIVE, 'ANYGREST_OPENAPI_SECURITY_ACTIVE', false);
  }
  const rootSpec = env.ANYGREST_ROOT_SPEC?.trim();
  if (rootSpec) options.rootSpec = rootSpec;
  const openApiTitle = env.ANYGREST_OPENAPI_TITLE?.trim();
  if (openApiTitle) options.openApiTitle = openApiTitle;
  const openApiDescription = env.ANYGREST_OPENAPI_DESCRIPTION?.trim();
  if (openApiDescription) options.openApiDescription = openApiDescription;
  const openApiVersion = env.ANYGREST_OPENAPI_VERSION?.trim();
  if (openApiVersion) options.openApiVersion = openApiVersion;

  const tables = parseEnvList(env.ANYGREST_TABLES);
  if (tables) options.tables = tables;

  if (env.ANYGREST_DB_AGGREGATES !== undefined) {
    options.dbAggregates = parseEnvBoolean(env.ANYGREST_DB_AGGREGATES, 'ANYGREST_DB_AGGREGATES', false);
  }
  if (env.ANYGREST_DB_PLAN_ENABLED !== undefined) {
    options.dbPlanEnabled = parseEnvBoolean(env.ANYGREST_DB_PLAN_ENABLED, 'ANYGREST_DB_PLAN_ENABLED', false);
  }
  if (env.ANYGREST_SERVER_TIMING !== undefined) {
    options.serverTiming = parseEnvBoolean(env.ANYGREST_SERVER_TIMING, 'ANYGREST_SERVER_TIMING', true);
  }
  const clientErrorVerbosity = parseEnvEnum(env.ANYGREST_CLIENT_ERROR_VERBOSITY, 'ANYGREST_CLIENT_ERROR_VERBOSITY', ['minimal', 'normal', 'verbose'] as const);
  if (clientErrorVerbosity !== undefined) options.clientErrorVerbosity = clientErrorVerbosity;

  const preRequest = env.ANYGREST_PRE_REQUEST?.trim();
  if (preRequest) options.preRequest = preRequest;

  if (env.ANYGREST_URL_USE_LEGACY_TARGET_NAMES !== undefined) {
    options.urlUseLegacyTargetNames = parseEnvBoolean(env.ANYGREST_URL_USE_LEGACY_TARGET_NAMES, 'ANYGREST_URL_USE_LEGACY_TARGET_NAMES', true);
  }

  const schemas = parseEnvList(env.ANYGREST_SCHEMAS);
  if (schemas) options.schemas = schemas;

  if (env.ANYGREST_READ_ONLY !== undefined) {
    options.readOnly = parseEnvBoolean(env.ANYGREST_READ_ONLY, 'ANYGREST_READ_ONLY', false);
  }

  if (env.ANYGREST_CACHE_CONTROL !== undefined) {
    const value = env.ANYGREST_CACHE_CONTROL.trim();
    options.cacheControl = value === 'none' || value === 'null' ? null : value;
  }

  if (env.ANYGREST_TRUST_FORWARDED_FOR !== undefined) {
    options.trustForwardedFor = parseEnvBoolean(env.ANYGREST_TRUST_FORWARDED_FOR, 'ANYGREST_TRUST_FORWARDED_FOR', false);
  }

  const pathPrefix = parseEnvList(env.ANYGREST_PATH_PREFIX);
  if (pathPrefix) options.pathPrefix = pathPrefix;

  const allowedOrigins = parseEnvList(env.CORS_ALLOWED_ORIGINS);
  const corsMaxAge = parseEnvInt(env.CORS_MAX_AGE, 'CORS_MAX_AGE', { min: 0 });
  if (allowedOrigins || corsMaxAge !== undefined) {
    options.cors = {};
    if (allowedOrigins) options.cors.allowedOrigins = allowedOrigins;
    if (corsMaxAge !== undefined) options.cors.maxAge = corsMaxAge;
  }

  const logLevel = parseEnvEnum(env.ANYGREST_LOG_LEVEL, 'ANYGREST_LOG_LEVEL', ['crit', 'error', 'warn', 'info', 'debug'] as const);
  if (logLevel !== undefined) options.logLevel = logLevel;

  const traceHeader = env.ANYGREST_TRACE_HEADER?.trim();
  if (traceHeader) options.traceHeader = traceHeader;

  // schemaCache: load/save from disk (path defaults to ./schema-cache.json).
  const schemaCachePath = env.ANYGREST_SCHEMA_CACHE_PATH?.trim();
  const schemaCacheLoad = env.ANYGREST_SCHEMA_CACHE_LOAD !== undefined
    ? parseEnvBoolean(env.ANYGREST_SCHEMA_CACHE_LOAD, 'ANYGREST_SCHEMA_CACHE_LOAD', false)
    : undefined;
  const schemaCacheSave = env.ANYGREST_SCHEMA_CACHE_SAVE !== undefined
    ? parseEnvBoolean(env.ANYGREST_SCHEMA_CACHE_SAVE, 'ANYGREST_SCHEMA_CACHE_SAVE', false)
    : undefined;
  if (schemaCachePath !== undefined || schemaCacheLoad !== undefined || schemaCacheSave !== undefined) {
    options.schemaCache = {};
    if (schemaCachePath !== undefined) options.schemaCache.path = schemaCachePath;
    if (schemaCacheLoad !== undefined) options.schemaCache.load = schemaCacheLoad;
    if (schemaCacheSave !== undefined) options.schemaCache.save = schemaCacheSave;
  }

  return options;
}