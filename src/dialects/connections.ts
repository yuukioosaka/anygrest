/**
 * Connection-string parsing for the drivers that do not read a URL themselves
 * (`tedious` takes an options object, `mysql2` silently ignores a string).
 */
import type { Knex } from 'knex';
import { DEFAULT_DIALECT, type Dialect } from './names.js';
import { SPECS } from './registry.js';

function connectionStringOf(connection: Knex.Config['connection']): string | undefined {
  if (typeof connection === 'string') return connection;
  if (connection && typeof connection === 'object') {
    const value = (connection as { connectionString?: unknown }).connectionString;
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** MySQL/MariaDB: parse a `mysql://` URL into the options `mysql2` reads, with `decimalNumbers` on. */
export function mysqlConnection(connection: Knex.Config['connection']): Knex.Config['connection'] {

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


export function mssqlConnection(connection: Knex.Config['connection']): Knex.Config['connection'] {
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
      // Verify the server certificate unless explicitly opted out.
      trustServerCertificate: parsed.searchParams.get('trustServerCertificate') === 'true',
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


/**
 * Resolves a URL (or the empty default) to the file-backed dialect and its
 * filename, or `undefined` when the URL names a network backend.
 */
export function fileUrlTarget(url: string | undefined): { dialect: Dialect; filename: string } | undefined {
  for (const spec of Object.values(SPECS)) {
    if (spec.connection?.kind !== 'file') continue;
    const scheme = `${spec.name}:`;
    if (url === undefined || url === '' || url.startsWith(scheme)) {
      const filename = url?.slice(scheme.length).replace(/^\/\//, '') ?? '';
      return { dialect: spec.name, filename };
    }
  }
  return undefined;
}

/** True when the URL points at an in-memory (non-persistent) file backend. */
export function isMemoryUrl(url: string | undefined): boolean {
  return url === undefined || url === '' || url === ':memory:';
}

/** The dialect that owns the file-backed URL scheme (SQLite). */
export function fileBackendDialect(): Dialect {
  for (const spec of Object.values(SPECS)) {
    if (spec.connection?.kind === 'file') return spec.name;
  }
  return DEFAULT_DIALECT;
}
