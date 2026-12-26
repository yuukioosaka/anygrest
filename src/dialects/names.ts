/**
 * The vocabulary of database engines anygrest can talk to: the `Dialect` and
 * `DialectFamily` unions and the helpers that turn driver names, URL schemes
 * and a Knex instance into one of them.
 *
 * Every other file in `src/dialects/` describes one engine; this file names
 * them all.
 */

/**
 * Database engines anygrest can talk to through Knex.
 *
 * `mariadb` is an alias for `mysql` (Knex uses the same `mysql2` driver);
 * `cockroachdb` is an alias for `postgres` (same wire protocol, with a few
 * capability differences, see `dialectCapabilities`).
 */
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

/** The dialect assumed when none is given (the reference engine, PostgreSQL). */
export const DEFAULT_DIALECT: Dialect = 'postgres';

/** Dialect plus an optional CockroachDB marker (needed by the introspection SQL). */
export type DialectInfo = Dialect | { dialect: Dialect; cockroach?: boolean };

/** The Knex client name of each dialect (the driver package Knex loads). */
export const KNEX_CLIENTS: Record<Dialect, string> = {
  sqlite: 'sqlite3',
  postgres: 'pg',
  cockroachdb: 'pg',
  mysql: 'mysql2',
  mariadb: 'mysql2',
  mssql: 'mssql',
  oracle: 'oracledb',
};

/** Driver names and aliases accepted by `normalizeDialect` / `DATABASE_URL`. */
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

/** URL schemes accepted by `DATABASE_URL` / `clientFromUrl`. */
export const URL_SCHEMES: Record<string, Dialect> = {
  postgres: 'postgres',
  postgresql: 'postgres',
  mysql: 'mysql',
  mariadb: 'mariadb',
  cockroachdb: 'cockroachdb',
  cockroach: 'cockroachdb',
  sqlserver: 'mssql',
  mssql: 'mssql',
  oracle: 'oracle',
};

/** Normalizes a user supplied dialect name; returns `undefined` if unknown. */
export function normalizeDialect(name: string): Dialect | undefined {
  return DIALECT_ALIASES[name.toLowerCase()];
}

/** Whether a dialect name (or alias) is one anygrest knows. */
export function isKnownDialect(name: string): boolean {
  return normalizeDialect(name) !== undefined;
}

/**
 * The Knex client a `DATABASE_URL` scheme names, for the engines that are
 * reached over the network. `sqlite:` has no server and is handled by the
 * caller. `undefined` is a scheme no engine reads.
 */
export function clientFromUrl(url: string): Dialect | undefined {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  if (scheme === undefined) return undefined;
  return URL_SCHEMES[scheme];
}

/** The SQL family a dialect belongs to (PostgreSQL, MySQL, …). */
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

/** The dialect name behind a `DialectInfo` (`{ dialect, cockroach }` or a bare name). */
export function dialectName(dialect: DialectInfo | string): Dialect {
  return (typeof dialect === 'string' ? dialect : dialect.dialect) as Dialect;
}

/**
 * Knex's `pg` client name detection: a `pg` instance connected to CockroachDB
 * reports the driver string `pg`, so a `Knex` instance alone cannot tell them
 * apart. Used by `connectDatabase`.
 */
export function detectDialectFromKnexClient(client: string): Dialect {
  const name = client.toLowerCase();
  if (name.includes('oracle')) return 'oracle';
  if (name.includes('mssql') || name.includes('tedious')) return 'mssql';
  if (name.includes('mysql') || name.includes('mariadb')) return name.includes('mariadb') ? 'mariadb' : 'mysql';
  if (name.includes('pg') || name.includes('postgres') || name.includes('cockroach')) {
    return name.includes('cockroach') ? 'cockroachdb' : 'postgres';
  }
  return 'sqlite';
}
