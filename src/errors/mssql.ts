/**
 * SQL Server error numbers that have an unambiguous PostgreSQL SQLSTATE
 * equivalent, so anygrest answers the same `code` and status as PostgREST
 * would on PostgreSQL.
 *
 * `number` is what the `tedious`/`mssql` driver reports.
 */
export function mssqlSqlState(error: { number?: unknown }): string | null {
  const number = Number(error.number);
  if (!Number.isFinite(number)) return null;
  switch (number) {
    case 2601: // Cannot insert duplicate key row in object ... with unique index
    case 2627: // Violation of PRIMARY KEY / UNIQUE KEY constraint
      return '23505';
    case 547: // INSERT/UPDATE/DELETE conflicted with REFERENCE constraint
      return '23503';
    case 515: // Cannot insert the value NULL into column
    case 544: // Cannot insert explicit value for identity column
    case 245: // Conversion failed when converting ... to a NOT NULL column
      return '23502';
    case 8114: // Error converting data type
    case 241: // Conversion failed when converting date and/or time
    case 242: // Conversion of a ... type to a ... type resulted in an out-of-range value
      return '22P02';
    case 8152: // String or binary data would be truncated
    case 2628: // String or binary data would be truncated in table
      return '22001';
    case 8115: // Arithmetic overflow error converting expression
    case 232: // Arithmetic overflow error for type
    case 234: // Arithmetic overflow error converting ... to money
      return '22003';
    case 207: // Invalid column name
      return '42703';
    case 208: // Invalid object name
      return '42P01';
    case 229: // SELECT/INSERT/UPDATE/DELETE permission was denied
    case 230: // column-level permission was denied
    case 262: // CREATE permission denied in database
    case 300: // VIEW permission denied
    case 33504: // security policy block predicate rejects the row (row-level security WITH CHECK)
      return '42501';
    case 1205: // deadlock victim
      return '40P01';
    case 3960: // snapshot isolation conflict / update conflict
      return '40001';
    case 121: // semaphore timeout (network)
    case 233: // connection forcibly closed
      return '08006';
    default:
      return null;
  }
}
