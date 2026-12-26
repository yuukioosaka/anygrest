/**
 * SQLSTATE translation helpers for the engines whose drivers do not report a
 * PostgreSQL SQLSTATE directly.
 *
 * PostgreSQL (and CockroachDB) put a five-character SQLSTATE in `code`, which
 * the generic path in `src/errors.ts` reads as-is. SQL Server reports a numeric
 * `number` and Oracle an `ORA-nnnnn` string, so each dialect module supplies a
 * `sqlState` mapper built from the tables here.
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

/** The quoted identifier of an `ORA-00904` (`invalid identifier`) message. */
export function matchOracleColumn(text: string): { table: null; column: string } | null {
  const match = /ORA-00904: "?([^":\s]+)"?: invalid identifier/i.exec(text);
  return match ? { table: null, column: String(match[1]) } : null;
}

/** `errorNum` when it carries the full number, else the `ORA-nnnnn` in `code`. */
function oracleNumber(error: { errorNum?: unknown; code?: unknown }): number {
  const num = Number(error.errorNum);
  const fromCode = /^ORA-(\d+)/i.exec(typeof error.code === 'string' ? error.code : '');
  const fromMessage = /ORA-(\d+)/i.exec(typeof error === 'string' ? error : '');
  if (Number.isFinite(num) && num > 0) return num;
  if (fromCode) return Number(fromCode[1]);
  return fromMessage ? Number(fromMessage[1]) : 0;
}

export function oracleSqlState(error: { errorNum?: unknown; code?: unknown }): string | null {
  switch (oracleNumber(error)) {
    case 1: // ORA-00001 unique constraint violated
      return '23505';
    case 2291: // ORA-02291 parent key not found
    case 2292: // ORA-02292 child record found
      return '23503';
    case 1400: // ORA-01400 cannot insert NULL
    case 1407: // ORA-01407 cannot update to NULL
      return '23502';
    case 2290: // ORA-02290 check constraint violated
      return '23514';
    case 1722: // ORA-01722 invalid number
    case 1858: // ORA-01858 non-numeric character where a numeric was expected
      return '22P02';
    case 12899: // ORA-12899 value too large for column
      return '22001';
    case 1438: // ORA-01438 value larger than the column precision
      return '22003';
    case 904: // ORA-00904 invalid identifier (unknown column)
      return '42703';
    case 942: // ORA-00942 table or view does not exist
      return '42P01';
    case 1031: // ORA-01031 insufficient privileges
    case 28115: // ORA-28115 policy with check option violation (VPD WITH CHECK)
      return '42501';
    case 8177: // ORA-08177 can't serialize access for this transaction
      return '40001';
    case 60: // ORA-00060 deadlock detected
    case 4021: // ORA-04021 timeout while waiting to lock object
      return '40P01';
    default:
      return null;
  }
}
