import knex, { type Knex } from 'knex';
import { createRequire } from 'node:module';
import { Pool } from 'pg';
import { guardDisposedConnections } from './session.js';

/**
 * Database engines anygrest can talk to through Knex.
 *
 * `mariadb` is an alias for `mysql` (Knex uses the same `mysql2` driver);
 * `cockroachdb` is an alias for `postgres` (same wire protocol, with a few
 * capability differences, see `dialectCapabilities`).
 */

/**
 * Writes `key` on `target` as an own data property, never through the prototype
 * chain (`js/prototype-polluting-assignment`).
 *
 * A column, alias, JSON leaf, aggregate or header name is chosen by the request
 * and written onto an object built for the response: `target[key] = value`
 * would reach the setter `Object.prototype.__proto__` and swap that object's
 * (and so every plain object's) prototype for the value the request rendered
 * there, and could shadow `constructor`/`prototype` for code that reads them off
 * a row (`js/prototype-polluting-assignment`). PostgREST renders own fields
 * only: its encoder walks a `Value` and never writes into a JS object, which is
 * what `defineProperty` produces.
 *
 * No name reachable through a request is lost by writing it as an own key: a
 * PostgreSQL identifier is at most 63 bytes of `NAMEDATALEN` and the parser
 * reads `__proto__` as an ordinary identifier, yet a row that carries that name
 * already answers the accessor rather than the column when read back (`o[name]`
 * with `name === "__proto__"`), so the two spellings are indistinguishable to
 * every consumer of the payload.
 */
export function defineSafeProperty(target: object, key: string, value: unknown): void {
  // An inherited accessor (a base class's `__proto__` setter) runs even when
  // `defineProperty` has just added the property, because it lands on the
  // existing one; making `key` an own data property first makes the write a
  // plain [[Set]] that never consults the prototype.
  if (!Object.hasOwn(target, key)) {
    Object.defineProperty(target, key, { value: undefined, writable: true, enumerable: true, configurable: true });
  }
  Reflect.set(target, key, value);
}

export type Dialect =
  | 'sqlite'
  | 'postgres'
  | 'cockroachdb'
  | 'mysql'
  | 'mariadb'
  | 'mssql'
  | 'oracle';

/** Families that share SQL syntax, introspection and transaction semantics. */
export type DialectFamily = 'sqlite' | 'postgres' | 'mysql' | 'mssql' | 'oracle';

export interface DatabaseConfig {
  client: Dialect;
  /** SQLite file path, or `:memory:` (only used when `client` is `sqlite`). */
  filename?: string;
  /** Knex connection object for every server-based engine. */
  connection?: Knex.Config['connection'];
  pool?: Knex.PoolConfig;
  /** Search path / schema to introspect. PostgreSQL: `search_path`. */
  schema?: string;
  /** Extra options merged into the Knex config (e.g. `client: 'mssql'` options). */
  options?: Record<string, unknown>;
  /** SQLite only: application-defined functions fed the request context. */
  sqliteFunctions?: SqliteFunctions;
}

/**
 * SQLite: registers application-defined SQL functions on each driver connection
 * (`db.function(name, fn)`). anygrest calls `context` before every request
 * with the request's claims and role, so a view or trigger can read them
 * through a 0-argument function such as `app_user()`.
 */
export interface SqliteFunctions {
  /**
   * Registers the functions on a raw SQLite driver connection (as
   * `sqlite3`/`better-sqlite3`'s `Database`), e.g.
   * `connection.function('app_user', () => currentUser)`.
   */
  define(connection: unknown): void;
  /**
   * Runs before every request that reaches the database (SQLite has no
   * request transaction), with the request's claims/role and the connection's
   * current user value (the `sub` claim, or `null` without one).
   */
  context(context: { claims: Record<string, unknown>; role?: string; user: string | null }): void;
}

/** Dialect plus an optional CockroachDB marker (needed by the introspection SQL). */
export type DialectInfo = Dialect | { dialect: Dialect; cockroach?: boolean };

export interface Database {
  knex: Knex;
  dialect: Dialect;
  /** SQLite only: application-defined functions fed the request context. */
  sqliteFunctions?: SqliteFunctions;
}

/**
 * The handle used for one operation: the shared pool by default, or the
 * per-request transaction that carries the session context.
 */
export type DbHandle = Pick<Database, 'dialect'> & { knex: Knex | Knex.Transaction };

export interface ConnectedDatabase extends Database {
  /** True when the server is CockroachDB (detected automatically for PostgreSQL). */
  cockroach?: boolean;
}

export const DIALECT_ALIASES: Record<string, Dialect> = {
  postgres: 'postgres',
  postgresql: 'postgres',
  pg: 'postgres',
  cockroachdb: 'cockroachdb',
  cockroach: 'cockroachdb',
  'cockroach-db': 'cockroachdb',
  mysql: 'mysql',
  mysql2: 'mysql',
  mariadb: 'mariadb',
  mssql: 'mssql',
  sqlserver: 'mssql',
  'sql-server': 'mssql',
  oracle: 'oracle',
  oracledb: 'oracle',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
};

/** Normalizes a user supplied dialect name; returns `undefined` if unknown. */
export function normalizeDialect(name: string): Dialect | undefined {
  return DIALECT_ALIASES[name.toLowerCase()];
}

/**
 * The Knex client a `DATABASE_URL` scheme names, for the engines that are
 * reached over the network. `sqlite:` has no server and is handled by the
 * caller. `undefined` is a scheme no engine reads.
 */
export function clientFromUrl(url: string): Dialect | undefined {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  if (scheme === undefined) return undefined;
  return {
    postgres: 'postgres',
    postgresql: 'postgres',
    mysql: 'mysql',
    mariadb: 'mariadb',
    cockroachdb: 'cockroachdb',
    cockroach: 'cockroachdb',
    sqlserver: 'mssql',
    mssql: 'mssql',
    oracle: 'oracle',
  }[scheme] as Dialect | undefined;
}

export function dialectFamily(dialect: Dialect): DialectFamily {
  switch (dialect) {
    case 'sqlite':
      return 'sqlite';
    case 'postgres':
    case 'cockroachdb':
      return 'postgres';
    case 'mysql':
    case 'mariadb':
      return 'mysql';
    case 'mssql':
      return 'mssql';
    case 'oracle':
      return 'oracle';
  }
}

export function isCockroach(dialect: DialectInfo): boolean {
  return typeof dialect === 'string' ? dialect === 'cockroachdb' : dialect.cockroach === true || dialect.dialect === 'cockroachdb';
}

function toKnexClient(dialect: Dialect): string {
  switch (dialect) {
    case 'sqlite':
      return 'sqlite3';
    case 'postgres':
    case 'cockroachdb':
      return 'pg';
    case 'mysql':
    case 'mariadb':
      return 'mysql2';
    case 'mssql':
      return 'mssql';
    case 'oracle':
      return 'oracledb';
  }
}

export function connectDatabase(config: DatabaseConfig | Knex): ConnectedDatabase {
  if (isKnexInstance(config)) {
    const dialect = detectDialect(config);
    return { knex: config, dialect };
  }
  const sqliteFunctions = config.sqliteFunctions;

  const dialect = normalizeDialect(config.client);
  if (!dialect) {
    throw new Error(
      `unsupported client '${config.client}' (expected one of: sqlite, postgres, cockroachdb, mysql, mariadb, mssql, oracle)`,
    );
  }

  const base: Record<string, unknown> =
    dialect === 'sqlite'
      ? {
          client: 'sqlite3',
          connection: { filename: config.filename ?? ':memory:' },
          useNullAsDefault: true,
        }
      : {
          client: toKnexClient(dialect),
          ...(dialect === 'cockroachdb' && connectionStringOf(config.connection)
            ? // `connectionPool` and `connection` are mutually exclusive in Knex.
              cockroachConfig(config)
            : { connection: normalizeConnection(dialect, config.connection) }),
          ...(config.pool ? { pool: config.pool } : {}),
          ...(dialect === 'oracle' ? oracleIdentifying() : {}),
          ...(config.options ?? {}),
        };

  const poolConnections = dialect === 'postgres' || dialect === 'cockroachdb'
    ? applyPostgresTextParsers(base)
    : false;
  const instance = knex(base as Knex.Config);
  if (poolConnections) patchPoolConnections(instance);
  if (dialect === 'cockroachdb') neutralizeVersionCheck(instance);
  guardPool(instance);
  if (dialect === 'sqlite' && sqliteFunctions) registerSqliteFunctions(instance, sqliteFunctions);
  return { knex: instance, dialect, ...(dialect === 'sqlite' && sqliteFunctions ? { sqliteFunctions } : {}) };
}

/**
 * Registers the application-defined functions on every SQLite connection the
 * pool opens (`acquireRawConnection` is the driver's `Database`). A Knex
 * instance the caller built themselves is not patched; `createSqliteKnex`
 * accepts the same option.
 */
export function registerSqliteFunctions(instance: Knex, functions: SqliteFunctions): void {
  const knexClient = instance.client as unknown as {
    acquireRawConnection?: () => Promise<unknown>;
    _acquireOnlyConnection?: () => Promise<unknown> | unknown;
  };
  const wrap = <T>(acquire: (() => Promise<T>) | undefined): (() => Promise<T>) | undefined => {
    if (typeof acquire !== 'function') return undefined;
    return async () => {
      const connection = await acquire.call(knexClient);
      functions.define(connection);
      return connection;
    };
  };
  const raw = knexClient.acquireRawConnection;
  if (raw) knexClient.acquireRawConnection = wrap(raw)!;
  const only = knexClient._acquireOnlyConnection as (() => Promise<unknown>) | undefined;
  if (only) knexClient._acquireOnlyConnection = wrap(only)!;
}

/**
 * OIDs of the PostgreSQL-family types whose raw text is handed to
 * `src/sql/serialize.ts` instead of being parsed by the `pg` driver.
 * `json`/`jsonb` (114/380), `bool` (16) and everything else keep the driver's
 * parser: they already arrive as the value PostgREST sends.
 *
 * - `int8` + `int8[]` (20, 1016) — the driver returns a string;
 * - `numeric` + `numeric[]` (1700, 1231) — a string, from which the exact value
 *   cannot be told apart from a rounded one;
 * - `timestamptz` + `_timestamptz` (1184, 1185), `timestamp` + `_timestamp`
 *   (1114, 1115), `date` + `_date` (1082, 1182), `time` + `_time` (1083,
 *   1183), `timetz` + `_timetz` (1266, 1270) — a `Date` would be re-written as
 *   `…Z`;
 * - `bytea` + `_bytea` (17, 1001) — a `Buffer`, which is not JSON.
 *
 * The raw text is what PostgreSQL produced, which is what PostgREST sends
 * (`Query/QueryBuilder.hs` lets the database render the row with `to_json`).
 */
const PG_TEXT_TYPE_OIDS: readonly number[] = [
  20, 1016, // int8, _int8
  1700, 1231, // numeric, _numeric
  1184, 1185, // timestamptz, _timestamptz
  1114, 1115, // timestamp, _timestamp
  1082, 1182, // date, _date
  1083, 1183, // time, _time
  1266, 1270, // timetz, _timetz
  17, 1001, // bytea, _bytea
];

/**
 * A `pg` client class whose connections read `PG_TEXT_TYPE_OIDS` as their raw
 * text.
 *
 * `connection.client` is the only way to give Knex's `pg` configuration a
 * driver class (`Client_PG._acquireOnlyConnection` → `new
 * this.driver.Client(connectionSettings)`), and `Client#setTypeParser` cascades
 * into per-client `TypeOverrides`, so the shared `pg-types` registry an
 * application uses for its own `pg` queries is left untouched.
 *
 * Why an instance patch and not only the subclass: Knex copies the
 * `connection` object with `cloneDeepWith` for its `connectionSettings`, and a
 * `function` value is not preserved (lodash keeps class *instances*, not class
 * *constructors*), so the `client` key is silently dropped. The configuration
 * object handed to `knex()` keeps it, which is what the patch below reads.
 */
function textParsingClient(pg: typeof import('pg')): typeof import('pg').Client {
  class AnygrestClient extends pg.Client {
    constructor(config?: string | import('pg').ClientConfig) {
      super(config);
      readTypesAsText(this);
    }
  }
  return AnygrestClient;
}

/** `true` when `setTypeParser` exists on the connection (a `pg` client). */
function readTypesAsText(connection: unknown): void {
  const client = connection as { setTypeParser?: (oid: number, parse: (text: string) => string) => void };
  if (typeof client.setTypeParser !== 'function') return;
  for (const oid of PG_TEXT_TYPE_OIDS) client.setTypeParser(oid, (text) => text);
}

/**
 * Makes every connection Knex opens under `instance` read `PG_TEXT_TYPE_OIDS`
 * as their raw text (see `textParsingClient`).
 *
 * - an external `connectionPool` (`pg.Pool`, used by CockroachDB) is replaced
 *   by a pool of `textParsingClient`;
 * - otherwise `connection.client` is the connection's driver class (Knex drops
 *   it from its own copy of the object, but `pg` reads it from the same object
 *   `knex()` was given) and the Knex pool is wrapped so that every connection it
 *   creates also gets the parsers, whatever class it was built with.
 *
 * Returns `true` when the pool connections need the wrap.
 */
function applyPostgresTextParsers(base: Record<string, unknown>): boolean {
  let pg: typeof import('pg');
  try {
    pg = require('pg') as typeof import('pg');
  } catch {
    // `pg` is an optional dependency; Knex reports a missing driver itself.
    return false;
  }
  const client = textParsingClient(pg);
  const connection = base.connection as Record<string, unknown> | string | undefined;
  if (typeof connection !== 'string' && connection) connection.client = client;

  const pool = base.connectionPool as Pool | undefined;
  if (pool) {
    base.connectionPool = new Pool({ ...(pool.options as object), ...({ client } as object) });
    return false;
  }
  return true;
}

/**
 * Makes the Knex pool destroy a connection marked `__knex__disposed` on its
 * next acquire (see `guardDisposedConnections`). A connection is marked when
 * the request session could not revert its role/session state, so it must not
 * serve another request.
 */
function guardPool(instance: Knex): void {
  const pool = (instance.client as unknown as { pool?: Parameters<typeof guardDisposedConnections>[0] }).pool;
  if (pool) guardDisposedConnections(pool);
}

/** Wraps the Knex pool so each new `pg` connection reads the raw-text types. */
function patchPoolConnections(instance: Knex): void {
  const knexClient = instance.client as unknown as {
    acquireRawConnection?: () => Promise<unknown>;
    _acquireOnlyConnection?: () => Promise<unknown> | unknown;
  };
  // Knex opens a connection through `acquireRawConnection` (the pool's
  // `create`), or through `_acquireOnlyConnection` directly (query
  // cancellation); both end in the driver's `Client`.
  const wrap = <T>(acquire: (() => Promise<T>) | undefined): (() => Promise<T>) | undefined => {
    if (typeof acquire !== 'function') return undefined;
    return async () => {
      const connection = await acquire.call(knexClient);
      readTypesAsText(connection);
      return connection;
    };
  };
  const raw = knexClient.acquireRawConnection;
  if (raw) knexClient.acquireRawConnection = wrap(raw)!;
  const only = knexClient._acquireOnlyConnection as (() => Promise<unknown>) | undefined;
  if (only) knexClient._acquireOnlyConnection = wrap(only)!;
}

/** `require` of an optional CommonJS dependency (Knex loads `pg` the same way). */
function require(id: string): unknown {
  return createRequire(import.meta.url)(id);
}

/**
 * Oracle folds every unquoted identifier to upper case, so an unquoted
 * `create table posts` is stored (and must be referenced) as `POSTS`. Knex
 * quotes every identifier verbatim instead, which makes `"posts"` a lookup for
 * a lower-case table that does not exist (ORA-00942). anygrest keeps table and
 * column names lower-case, so Oracle identifiers are upper-cased on the way
 * out; the driver then returns upper-case result keys, which
 * `caseInsensitiveKeys` normalises back.
 */
function oracleIdentifying(): Record<string, unknown> {
  return {
    wrapIdentifier: (value: string, origImpl: (v: string) => string) => {
      if (value === '*') return origImpl(value);
      // Only a name Oracle itself folds -- one it stores upper-case because it
      // is plain and unquoted -- is upper-cased. A quoted name keeps the
      // spelling it was created with, and mixed case or any character an
      // unquoted identifier cannot hold (`field-with_sep`, `myId`) means it
      // was quoted, so it is passed through as written.
      const plain = /^[A-Za-z_][A-Za-z0-9_$#]*$/.test(value);
      const folded = value === value.toUpperCase() || value === value.toLowerCase();
      return origImpl(plain && folded ? value.toUpperCase() : value);
    },
  };
}

/**
 * Oracle reports unquoted identifiers upper-case, so every result key is folded
 * back to lower case (the spelling anygrest uses) — but only on the rows the
 * query returned, never on the result array Knex wraps them in: an empty
 * result is `[]`, and turning it into `{}` hides the rows.
 */
export function caseInsensitiveKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(caseInsensitiveKeys);
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      defineSafeProperty(out, key.toLowerCase(), caseInsensitiveKeys(entry));
    }
    return out;
  }
  return value;
}

/**
 * Knex's `pg` dialect calls `select version()` on every new connection and parses
 * the answer with `/^PostgreSQL (.*?)( |$)/`. CockroachDB answers
 * `CockroachDB CCL v24.1.0 …`, so that parser dereferences `null` and throws
 * from inside the `pg` callback — outside Knex's `try`, which would otherwise
 * swallow it. The version is only used for optional feature checks, so it is
 * pre-seeded here and the query is skipped.
 */
function neutralizeVersionCheck(instance: Knex): void {
  const client = instance.client as unknown as { version?: string };
  client.version = '13.0.0';
}

/**
 * `mysql2` has no `connectionString` option: it silently ignores it and falls
 * back to `localhost:3306`, which surfaces as a connection timeout. Parse the
 * URL into the options the driver wants.
 */
function normalizeConnection(dialect: Dialect, connection: Knex.Config['connection']): Knex.Config['connection'] {
  if (dialect === 'mssql') return mssqlConnection(connection);
  if (dialect !== 'mysql' && dialect !== 'mariadb') return connection;

  // `mysql2` hands `DECIMAL`/`NUMERIC` back as a string unless this is set.
  // PostgREST lets the database render the row, so a `numeric` leaves as a
  // JSON number (`"sum":8800`, `"invoice_total":100`); a string here would
  // be a conformance difference no other engine has. An object connection
  // keeps whatever the caller chose.
  const decimal = { decimalNumbers: true, typeCast: booleanTypeCast } as const;

  const url = connectionStringOf(connection);
  if (url === undefined) {
    return typeof connection === 'object' && connection !== null
      ? { ...(connection as object), ...decimal } as Knex.Config['connection']
      : connection;
  }

  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  const ssl = (parsed.searchParams.get('ssl') ?? '').toLowerCase();
  return {
    host: parsed.hostname || 'localhost',
    port: Number(parsed.port || 3306),
    user: decodeURIComponent(parsed.username) || undefined,
    password: decodeURIComponent(parsed.password) || undefined,
    ...(database ? { database } : {}),
    // libpq-style modes: `require`/`true` encrypts without verifying the
    // server certificate (what `sslmode=require` means); `verify-ca` and
    // `verify-full` verify it (`rejectUnauthorized: true`). `false`/`disable`
    // leaves TLS off.
    ...(ssl === 'verify-ca' || ssl === 'verify-full'
      ? { ssl: { rejectUnauthorized: true } }
      : ssl === 'true' || ssl === 'required' || ssl === 'require'
        ? { ssl: { rejectUnauthorized: false } }
        : {}),
    ...decimal,
  };
}

/**
 * `tedious` wants `{ server, options: { port, database } }` and rejects a URL
 * string outright ("config.options.port property must be of type number"), so
 * a `sqlserver://` URL is parsed into that shape. `!` in a password is legal in
 * a URL path but not unencoded, so the parts are always percent-decoded.
 */
function mssqlConnection(connection: Knex.Config['connection']): Knex.Config['connection'] {
  const url = connectionStringOf(connection);
  if (url === undefined) {
    return typeof connection === 'object' && connection !== null ? connection : connection;
  }
  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  // `Knex.Config['connection']` is typed as the string form; `tedious` takes
  // this object shape, so the cast is the same one the MySQL branch makes.
  return {
    server: parsed.hostname || 'localhost',
    user: decodeURIComponent(parsed.username) || undefined,
    password: decodeURIComponent(parsed.password) || undefined,
    options: {
      port: Number(parsed.port || 1433),
      ...(database ? { database } : {}),
      encrypt: parsed.searchParams.get('encrypt') !== 'false',
      trustServerCertificate: parsed.searchParams.get('trustServerCertificate') !== 'false',
    },
  } as unknown as Knex.Config['connection'];
}

/**
 * `mysql2` reports `TINYINT(1)` as a number, so a `boolean` column leaves the
 * driver as `0`/`1` and the row it fills differs from every other engine's
 * (`{"done":0}` where PostgREST writes `{"done":false}`). `BOOLEAN` is this
 * engine's alias for `TINYINT(1)`, so the column name is the only signal the
 * statement carries. A `boolean` keeps the driver's own `typeCast` (as in
 * CockroachDB, a boolean compares and renders as a real boolean).
 */
export function booleanTypeCast(field: { type: string; length: number }, next: () => unknown): unknown {
  if (field.type === 'TINY' && field.length === 1) {
    const value = next();
    return value === null || value === undefined ? value : value === 1;
  }
  return next();
}

function connectionStringOf(connection: Knex.Config['connection']): string | undefined {
  if (typeof connection === 'string') return connection;
  if (connection && typeof connection === 'object') {
    const value = (connection as { connectionString?: unknown }).connectionString;
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function isKnexInstance(value: unknown): value is Knex {
  return typeof value === 'function' && typeof (value as Knex).client === 'object';
}

/**
 * Knex's `pg` dialect runs `select version()` on every new connection and
 * expects `PostgreSQL x.y`; CockroachDB answers `CockroachDB CCL v24.1.0 …`,
 * which makes that parser throw (`null` match on the release regex).
 *
 * `connectionPool` bypasses the hand-off because Knex only checks the version
 * inside `wrapNativePool` (and swallows the failure). A native `pg.Pool` is
 * passed as an instance: Knex adapts native driver pools itself.
 */
function cockroachConfig(config: DatabaseConfig): Record<string, unknown> {
  return { connectionPool: cockroachPool(config), pool: { destroyTimeoutMillis: 5000 } };
}

/**
 * A native `pg.Pool` for CockroachDB (see `cockroachConfig`). Knex adapts it
 * through `wrapNativePool`.
 *
 * The pool is `allowExitOnIdle`, so an idle connection never holds the process
 * open (a script or a test run that forgets `knex.destroy()` still exits).
 * Tarns's `destroyTimeoutMillis` bounds `knex.destroy()`: CockroachDB often does
 * not answer the terminating `pg` handshake, and a pool that waits for every
 * socket would restart `destroy()` forever.
 */
function cockroachPool(config: DatabaseConfig): Pool {
  const settings = config.pool ?? {};
  return new Pool({
    connectionString: connectionStringOf(config.connection),
    min: settings.min ?? 2,
    max: settings.max ?? 10,
    idleTimeoutMillis: typeof settings.idleTimeoutMillis === 'number' ? settings.idleTimeoutMillis : 60000,
    allowExitOnIdle: true,
  });
}

function detectDialect(instance: Knex): Dialect {
  const name = String((instance.client.config as { client?: string }).client ?? '').toLowerCase();
  if (name.includes('oracle')) return 'oracle';
  if (name.includes('mssql') || name.includes('tedious')) return 'mssql';
  if (name.includes('mysql') || name.includes('mariadb')) return name.includes('mariadb') ? 'mariadb' : 'mysql';
  if (name.includes('pg') || name.includes('postgres') || name.includes('cockroach')) {
    return name.includes('cockroach') ? 'cockroachdb' : 'postgres';
  }
  return 'sqlite';
}

export interface DialectCapabilities {
  /** Supports `ILIKE` natively (PostgreSQL family). */
  nativeIlike: boolean;
  /** Supports `INSERT ... RETURNING` (not MySQL, MSSQL or Oracle). */
  insertReturning: boolean;
  /** Boolean literals render as `TRUE`/`FALSE` instead of `1`/`0`. */
  booleanLiterals: boolean;
  /** Upsert support (`ON CONFLICT` / `ON DUPLICATE KEY` / `MERGE`). */
  upsert: boolean;
  /**
   * `EXPLAIN (FORMAT JSON)` is available, which is how `count=planned` reads
   * the planner's estimate. CockroachDB has `EXPLAIN` but not the `FORMAT
   * JSON` option, and every other engine has neither.
   */
  explainJson: boolean;
  /**
   * `ORDER BY x NULLS FIRST|LAST` is part of the grammar. Only the PostgreSQL
   * family and Oracle have it; MySQL, MariaDB, SQL Server and SQLite sort NULLs
   * as the smallest value, so an explicit nulls order has to be written as a
   * leading `x IS NULL` term instead.
   */
  nullsOrdering: boolean;
}

export function dialectCapabilities(dialect: DialectInfo): DialectCapabilities {
  const name = typeof dialect === 'string' ? dialect : dialect.dialect;
  const postgres = name === 'postgres' || name === 'cockroachdb';
  return {
    nativeIlike: postgres,
    insertReturning: postgres || name === 'sqlite',
    booleanLiterals: postgres,
    upsert: name !== 'mssql' && name !== 'oracle',
    explainJson: name === 'postgres',
    nullsOrdering: postgres || name === 'oracle',
  };
}

/** Compiles the dialect into a shape usable by the introspection layer. */
export function dialectInfo(database: { dialect: Dialect; cockroach?: boolean }): DialectInfo {
  return database.cockroach ? { dialect: database.dialect, cockroach: true } : database.dialect;
}
