/**
 * Oracle `ORA-` numbers mapped to the PostgreSQL SQLSTATE anygrest reports, so
 * a client that branches on `error.code` behaves the same on Oracle.
 *
 * `oracledb` reports the *number* (`errorNum: 904` for `ORA-00904`, `errorNum:
 * 1` for `ORA-00001`) and the full `"ORA-00001: ..."` text in `code`; either
 * source is read, so a driver that fills only one still translates.
 */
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
