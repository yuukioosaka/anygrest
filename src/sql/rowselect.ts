import type { Knex } from 'knex';
import type { DbHandle } from '../db/knex.js';
import type { FilterNode, QueryAST } from '../query/ast.js';
import type { TableMeta } from '../db/schema.js';
import { applyFilters, tableFilterOptions } from './filters.js';

/**
 * The rows a bounded mutation may touch.
 *
 * `PATCH`/`DELETE` with `limit`, `offset` or `order` act on an explicit set of
 * rows: a sub-query selects their address (every primary-key column, composite
 * keys included) with `ORDER BY`/`OFFSET`/`LIMIT`, and the statement is
 * restricted to that set, because most engines reject `LIMIT` on
 * `UPDATE`/`DELETE`. Selecting by the whole key is what keeps a `limit=1` from
 * touching every row that shares the first key column — the data loss this
 * module exists to prevent.
 *
 * A table without a primary key has no key to address its rows by, so the
 * engine's physical row identifier is used instead (`rowid` on SQLite, `ctid`
 * on PostgreSQL, `ROWID` on Oracle).
 *
 * PostgREST: `ApiRequest/QueryParams.hs:163` (a mutation's `limit`/`offset` are
 * ordinary filters there), `Query/Plan.hs:559,1044` (`addRanges` and
 * `treeRestrictRange` skip mutations, so the range belongs to the selection)
 * and `Query/QueryBuilder.hs` (`mutatePlanToQuery`).
 */
export type SelectionAddress = { kind: 'keys'; columns: string[] } | { kind: 'rowid'; expression: string };

/** The rows a bounded mutation is allowed to touch. */
export interface RowSelection {
  /** How a row is addressed in the `WHERE` clause. */
  address: SelectionAddress;
  /** The address values of the selected rows, each in `address` column order. */
  rows: Array<Array<unknown>>;
}

/**
 * Engines where `order`, `offset` and the address sub-query apply to mutations.
 * MySQL/MariaDB and SQL Server cannot bound a mutation by a row set, so a
 * bounded write there is refused rather than applied to the rows the filters
 * match.
 */
const BOUNDED_ENGINES = new Set(['sqlite', 'postgres', 'cockroachdb', 'oracle', 'mysql', 'mariadb', 'mssql']);

/** A mutation is bounded by `limit`, `offset` or `order`. */
export function boundsMutation(query: QueryAST): boolean {
  return query.limit !== undefined || query.offset !== undefined || query.orders.length > 0;
}

/**
 * How the rows of `table` are addressed: the primary key, else the engine's
 * physical row id. `null` when neither exists, and a bounded mutation of such
 * a table is refused rather than applied unbounded.
 */
export function selectionAddress(database: DbHandle, table: TableMeta): SelectionAddress | null {
  if (table.primaryKey.length > 0) return { kind: 'keys', columns: [...table.primaryKey] };
  // `rowid` is SQLite's physical row identifier; it exists on every ordinary
  // table (only `WITHOUT ROWID` tables lack one).
  if (database.dialect === 'sqlite') return { kind: 'rowid', expression: 'rowid' };
  // PostgreSQL's `ctid` addresses a row version; it is stable while the one
  // statement that updates or deletes the rows selected before it runs.
  if (database.dialect === 'postgres' || database.dialect === 'cockroachdb') {
    return { kind: 'rowid', expression: 'ctid' };
  }
  if (database.dialect === 'oracle') return { kind: 'rowid', expression: 'ROWID' };
  return null;
}

/**
 * Whether the statement must be restricted to a computed row set. Without
 * `limit`/`offset`/`order` the mutation keeps its own `WHERE` (an unbounded
 * write).
 */
export function needsRowSelection(database: DbHandle, table: TableMeta, query: QueryAST): boolean {
  if (!boundsMutation(query)) return false;
  if (!BOUNDED_ENGINES.has(database.dialect)) return false;
  return selectionAddress(database, table) !== null;
}

/** The columns a selection reads for `address`. */
function addressColumns(address: SelectionAddress): string[] {
  return address.kind === 'keys' ? address.columns : [address.expression];
}

/**
 * Selects the address of each matching row, bounded by the request's `order`,
 * `offset` and `limit`. Runs before the mutation, in the same transaction, so
 * the statement sees the same snapshot.
 */
export async function selectMutationRows(
  database: DbHandle,
  table: TableMeta,
  filters: FilterNode | null,
  query: QueryAST,
): Promise<RowSelection | null> {
  const address = selectionAddress(database, table);
  if (!address) return null;

  const columns = addressColumns(address);
  const qb = database.knex(table.name);
  applyFilters(qb, filters, tableFilterOptions(database, table));
  qb.select(columns);
  for (const order of query.orders) qb.orderBy(order.column, order.ascending ? 'asc' : 'desc');
  if (query.offset !== undefined) qb.offset(query.offset);
  if (query.limit !== undefined) qb.limit(query.limit);

  const found = (await qb) as Array<Record<string, unknown>>;
  const rows = found.map((row) =>
    columns.map((column) => {
      // Oracle and other upper-casing engines report the columns in upper case.
      if (Object.hasOwn(row, column)) return row[column];
      const key = Object.keys(row).find((name) => name.toLowerCase() === column.toLowerCase());
      return key === undefined ? undefined : row[key];
    }),
  );
  return { address, rows };
}

/** The `WHERE` clause that restricts a statement to a selection. */
export interface SelectionPredicate {
  sql: string;
  bindings: Array<string | number | boolean | null>;
}

/**
 * The predicate restricting a statement to `selection`. An empty selection
 * matches nothing, so the statement becomes a no-op rather than touching the
 * rows its own filters match.
 *
 * A composite key needs `(a, b) in ((1, 'x'), (2, 'y'))`, which the filter AST
 * cannot express, so the predicate is raw SQL in every case.
 */
export function selectionPredicate(database: DbHandle, selection: RowSelection): SelectionPredicate {
  if (selection.rows.length === 0) return { sql: '1 = 0', bindings: [] };

  if (selection.address.kind === 'rowid') {
    // PostgreSQL reports `ctid` as text; it is only comparable with a cast to
    // `tid`. SQLite and Oracle compare the value directly.
    const cast = database.dialect === 'postgres' || database.dialect === 'cockroachdb' ? '::tid' : '';
    const placeholders = selection.rows.map(() => `?${cast}`).join(', ');
    return {
      sql: `${selection.address.expression} in (${placeholders})`,
      bindings: selection.rows.map((row) => asBinding(row[0])),
    };
  }

  const wrap = (identifier: string): string => database.knex.client.wrapIdentifier(identifier);
  const columns = selection.address.columns;
  if (columns.length === 1) {
    const placeholders = selection.rows.map(() => '?').join(', ');
    return { sql: `${wrap(columns[0]!)} in (${placeholders})`, bindings: selection.rows.map((row) => asBinding(row[0])) };
  }
  const tuples = selection.rows.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
  if (database.dialect === 'mssql') {
    // SQL Server has no row-valued `IN`: the tuple list becomes an `OR` of the
    // row's own equalities (`An expression of non-boolean type ... near ','`).
    const groups = selection.rows
      .map((row) => `(${columns.map((column) => `${wrap(column)} = ?`).join(' and ')})`)
      .join(' or ');
    return {
      sql: `(${groups})`,
      bindings: selection.rows.flatMap((row) => row.map(asBinding)),
    };
  }
  return {
    sql: `(${columns.map(wrap).join(', ')}) in (${tuples})`,
    bindings: selection.rows.flatMap((row) => row.map(asBinding)),
  };
}

/**
 * The predicate's SQL with every column named through `prefix`, the table the
 * columns belong to in a statement that joins another relation.
 *
 * The columns are the predicate's own quoted names (or its `ctid` expression),
 * and only the name a `(` introduces is qualified: a group of them is
 * `("a", "b")`, so the closing parenthesis is found rather than assumed.
 */
export function qualifySelection(
  predicate: SelectionPredicate,
  prefix: string | undefined,
  dialect?: DbHandle['dialect'],
): string {
  if (prefix === undefined) return predicate.sql;
  // SQL Server's composite form is `(a = ? and b = ?) or (a = ? and b = ?)`:
  // every column there is an equality operand, so qualify each one.
  if (dialect === 'mssql' && / = \?/.test(predicate.sql)) {
    return predicate.sql.replace(/(^|[\s(])(\[[^\]]+\]|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?= = \?)/g, (_match, lead: string, column: string) => `${lead}${prefix}.${column}`);
  }
  let sql = '';
  let index = 0;
  while (index < predicate.sql.length) {
    const open = predicate.sql.indexOf('(', index);
    if (open === -1) return sql + predicate.sql.slice(index);
    sql += predicate.sql.slice(index, open + 1);
    const close = predicate.sql.indexOf(')', open);
    const group = close === -1 ? predicate.sql.slice(open + 1) : predicate.sql.slice(open + 1, close);
    const columns = group.split(',').map((column) => column.trim());
    const qualified = columns.every((column) => /^"?[^"()\s.]+"?$/.test(column));
    sql += qualified ? columns.map((column) => `${prefix}.${column}`).join(', ') : group;
    index = close === -1 ? predicate.sql.length : close;
  }
  return sql;
}

/**
 * Applies a selection predicate to a statement. `prefix` names the table the
 * columns belong to, which a statement that joins another relation needs.
 */
export function whereSelection(qb: Knex.QueryBuilder, predicate: SelectionPredicate | null, prefix?: string): void {
  if (!predicate) return;
  qb.whereRaw(qualifySelection(predicate, prefix), predicate.bindings);
}

function asBinding(value: unknown): string | number | boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  return String(value);
}
