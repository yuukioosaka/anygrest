/**
 * The values of `columns` in each row, in column order. A row that carries no
 * such column contributes `undefined`, which the caller drops.
 */
export function tuplesOf(rows: Record<string, unknown>[], columns: string[]): unknown[][] {
  return rows.map((row) => {
    const lower = Object.fromEntries(Object.entries(row).map(([name, value]) => [name.toLowerCase(), value]));
    return columns.map((column) => lower[column.toLowerCase()]);
  });
}
