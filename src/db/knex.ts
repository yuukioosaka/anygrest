import knex, { type Knex } from 'knex';
import { Pool } from 'pg';

/**
 * Database engines anygrest can talk to through Knex.
 *
 * `mariadb` is an alias for `mysql` (Knex uses the same `mysql2` driver);
 * `cockroachdb` and `redshift` are aliases for `postgres` (same wire protocol,
 * with a few capability differences, see `dialectCapabilities`).
 */
export type Dialect =
  | 'sqlite'
  | 'postgres'
  | 'cockroachdb'
  | 'redshift'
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
}

/** Dialect plus an optional CockroachDB marker (needed by the introspection SQL). */
export type DialectInfo = Dialect | { dialect: Dialect; cockroach?: boolean };

export interface Database {
  knex: Knex;
  dialect: Dialect;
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
  redshift: 'redshift',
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

export function dialectFamily(dialect: Dialect): DialectFamily {
  switch (dialect) {
    case 'sqlite':
      return 'sqlite';
    case 'postgres':
    case 'cockroachdb':
    case 'redshift':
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
    case 'redshift':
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

  const dialect = normalizeDialect(config.client);
  if (!dialect) {
    throw new Error(
      `unsupported client '${config.client}' (expected one of: sqlite, postgres, cockroachdb, redshift, mysql, mariadb, mssql, oracle)`,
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

  const instance = knex(base as Knex.Config);
  if (dialect === 'cockroachdb') neutralizeVersionCheck(instance);
  return { knex: instance, dialect };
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
    wrapIdentifier: (value: string, origImpl: (v: string) => string) =>
      origImpl(value === '*' ? value : value.toUpperCase()),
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
      out[key.toLowerCase()] = caseInsensitiveKeys(entry);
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
  if (dialect !== 'mysql' && dialect !== 'mariadb') return connection;

  const url = connectionStringOf(connection);
  if (url === undefined) return connection;

  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  const ssl = parsed.searchParams.get('ssl');
  return {
    host: parsed.hostname || 'localhost',
    port: Number(parsed.port || 3306),
    user: decodeURIComponent(parsed.username) || undefined,
    password: decodeURIComponent(parsed.password) || undefined,
    ...(database ? { database } : {}),
    ...(ssl === 'true' || ssl === 'required' ? { ssl: { rejectUnauthorized: false } } : {}),
  };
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
}

export function dialectCapabilities(dialect: DialectInfo): DialectCapabilities {
  const name = typeof dialect === 'string' ? dialect : dialect.dialect;
  const postgres = name === 'postgres' || name === 'cockroachdb' || name === 'redshift';
  return {
    nativeIlike: postgres,
    insertReturning: postgres || name === 'sqlite',
    booleanLiterals: postgres,
    upsert: name !== 'mssql' && name !== 'oracle',
  };
}

/** Compiles the dialect into a shape usable by the introspection layer. */
export function dialectInfo(database: { dialect: Dialect; cockroach?: boolean }): DialectInfo {
  return database.cockroach ? { dialect: database.dialect, cockroach: true } : database.dialect;
}
