/**
 * The value of `name` in `row`: the key as stored, else the key that differs
 * only in case.
 *
 * A row a write reads back names its columns the way the engine reports them —
 * `RETURNING` keeps the declared case, Oracle and MSSQL upper-case an unquoted
 * one — so a name has to be matched leniently. The exact name wins first, so
 * two columns that differ only in case are not confused.
 */
export function valueOf(row: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(row, name)) return row[name];
  const lower = name.toLowerCase();
  const key = Object.keys(row).find((candidate) => candidate.toLowerCase() === lower);
  return key === undefined ? undefined : row[key];
}

/**
 * The values of `columns` in each row, in column order. A row that carries no
 * such column contributes `undefined`, which the caller drops.
 */
export function tuplesOf(rows: Record<string, unknown>[], columns: string[]): unknown[][] {
  return rows.map((row) => columns.map((column) => valueOf(row, column)));
}
