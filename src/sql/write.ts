import { caseInsensitiveKeys, type DbHandle as DatabaseClient } from '../db/knex.js';
import type { SchemaCache, TableMeta } from '../db/schema.js';
import { AnygrestError, translateDbError } from '../errors.js';
import type { ColumnNode, FilterNode, OrderNode, PreferOptions, QueryAST, SelectNode } from '../query/ast.js';
import { applyFilters, filterForEntity } from './filters.js';
import { executeRead } from './read.js';
import {
  needsRowSelection,
  type RowSelection,
  type SelectionPredicate,
  selectMutationRows,
  selectionPredicate,
  whereSelection,
} from './rowselect.js';
import { assertIdentifier } from './select.js';

export type Missing = 'default' | 'null' | 'ignore';

export interface MutationResult {
  rows: Record<string, unknown>[];
  count: number | null;
}

export interface WriteContext {
  database: DatabaseClient;
  schema: SchemaCache;
  maxRows?: number;
}

/**
 * Inserts one or more rows.
 *
 * Dialect handling:
 * - PostgreSQL / SQLite (>= 3.35) use `RETURNING` when representation is
 *   requested, avoiding a second round trip.
 * - MySQL (and other engines without `RETURNING`) inserts, then re-selects the
 *   affected rows. SQLite/MySQL auto-increment ids are collected from the
 *   insert results.
 *
 * `Prefer: resolution=merge-duplicates|ignore-duplicates` turns the statement
 * into an upsert on the `?on_conflict=` columns (the primary key by default),
 * using `ON CONFLICT` where the engine has it and `MERGE` elsewhere.
 */
export async function insertRows(
  ctx: WriteContext,
  table: TableMeta,
  rows: Record<string, unknown>[],
  query: QueryAST,
  prefer: PreferOptions,
): Promise<MutationResult> {
  const { database } = ctx;
  const prepared = rows.map((row) => sanitizeWriteValues(table, row));
  // `Prefer: missing=` decides what a row omitting a column writes. The default
  // (`default`) leaves it out so the engine's `DEFAULT` applies (the constant
  // defaults are filled in for an upsert, which needs its target columns);
  // `null` sends `NULL`; `ignore` only keeps the columns every row carries.
  const missing = prefer.missing ?? query.missing ?? 'default';
  const written = prepared.map((row) => withMissing(table, row, missing));
  const wantsRepresentation = prefer.returnRepresentation;
  const batch = written;

  let insertedKeys: Array<string | number> = [];
  // The columns a resolution writes on conflict (`?on_conflict=`, or the
  // primary key); only the first identifies the rows read back.
  let upsertKeyColumns: string[] = [];
  // A skipped row (`ignore-duplicates`) wrote nothing, so its key is unknown;
  // the conflict target value the request sent is used instead.
  let payloadKeys: Record<string, unknown>[] | undefined;

  try {
    if (prefer.resolution) {
      const upsert = await upsertRows(database, table, written, prefer, query.onConflict, missing);
      insertedKeys = upsert.keys;
      upsertKeyColumns = upsert.targets;
      if (prefer.resolution === 'ignore-duplicates') payloadKeys = written;
    } else if (supportsReturning(database)) {
      // RETURNING also serves a representation-less request: the keys are
      // what Content-Range counts. PostgREST keeps a MySQL AUTO_INCREMENT
      // value too, which the count only needs when the key itself is missing.
      const keys = returningColumns(table);
      const result = await returningInsert(database, table, written, keys);
      insertedKeys = extractKeys(result, keys);
    } else {
      const result = await insertStatements(database, table, prepared);
      insertedKeys = extractKeys(result, primaryKeys(table));
    }
  } catch (error) {
    throw translateDbError(error, database.dialect);
  }

  // The count of a `204` (no `Prefer: return=representation`) is the number of
  // rows written, which the keys already enumerate; when they are unknown the
  // total is left out (`*`, as PostgREST does without the count).
  if (!wantsRepresentation) return { rows: [], count: prefer.count === 'exact' ? insertedKeys.length : null };
  // A resolution that wrote nothing (every row skipped) has no rows to return.
  if (prefer.resolution && insertedKeys.length === 0 && prefer.resolution !== 'ignore-duplicates') {
    return { rows: [], count: prefer.count === 'exact' ? 0 : null };
  }

  const keyColumn = upsertKeyColumns[0] ?? null;
  // A conflict target the engine skips when it writes (MSSQL `IDENTITY`) is
  // matched against the constant the request asked for, so a row found that way
  // has no key to read back with.
  const keyFilters = keyFilter(table, insertedKeys, keyColumn, payloadKeys, { defaulted: missing !== 'null' });
  if (!keyFilters) {
    return { rows: [], count: prefer.count === 'exact' ? 0 : null };
  }
  const selected = await executeRead(
    database,
    ctx.schema,
    table.name,
    { ...query, filters: null, orders: query.orders },
    {
      filters: keyFilters,
      // Only the rows written are returned; the request's paging does not apply.
      orders: [],
      count: prefer.count ?? undefined,
      // The representation is filtered by the conflict target, which the
      // request need not select.
      ...(keyColumn ? { extraColumns: [keyColumn] } : {}),
      ...(ctx.maxRows !== undefined ? { maxRows: ctx.maxRows } : {}),
    },
  );

  assertSelectedEmbeds(ctx.schema, table, query.select);
  return { rows: selected.rows, count: selected.count };
}

/**
 * Upsert for `Prefer: resolution=merge-duplicates|ignore-duplicates`.
 *
 * The conflict target is `?on_conflict=` (or the primary key). `ON CONFLICT` is
 * used on PostgreSQL, CockroachDB and SQLite; MySQL/MariaDB get
 * `ON DUPLICATE KEY UPDATE` / `INSERT IGNORE`; MSSQL and Oracle get `MERGE`.
 *
 * Returns the keys of the rows actually inserted (empty for the rows skipped
 * by `ignore-duplicates`).
 */
async function upsertRows(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  onConflict: string[] | undefined,
  missing: 'default' | 'null' | 'ignore',
): Promise<{ keys: Array<string | number>; targets: string[] }> {
  if (rows.length === 0) throw AnygrestError.badRequest('Insert body must not be empty');
  const targets = upsertTargets(table, onConflict, Object.keys(rows[0]!));
  if (targets.length === 0) {
    throw AnygrestError.badRequest(
      `Insert with resolution requires a unique key on '${table.name}'`,
      'Specify the conflict target with the on_conflict parameter',
    );
  }

  // Only the first conflict column is used to read the written rows back.
  const keys = await (async () => {
    switch (database.dialect) {
      case 'postgres':
      case 'cockroachdb':
      case 'redshift':
      case 'sqlite':
        return upsertWithOnConflict(database, table, rows, prefer, targets, missing);
      case 'mysql':
      case 'mariadb':
        return upsertWithMysql(database, table, rows, prefer, targets, missing);
      default:
        return upsertWithMerge(database, table, rows, prefer, targets, missing);
    }
  })();
  return { keys, targets };
}

/**
 * Columns that identify an existing row. `on_conflict` is validated against the
 * table like any other column (`PGRST204`), and only columns that every row
 * carries can be used to look the rows back up afterwards.
 */
function upsertTargets(table: TableMeta, onConflict: string[] | undefined, columns: string[]): string[] {
  const known = new Set(table.columns.map((column) => column.name));
  const requested = onConflict && onConflict.length > 0 ? onConflict : primaryKeys(table);
  const targets: string[] = [];
  for (const column of requested) {
    if (!known.has(column)) {
      // PostgREST lets the engine reject the unknown conflict target (`42703`).
      throw new AnygrestError(
        400,
        '42703',
        `column "${assertIdentifier(column)}" does not exist`,
      );
    }
    if (columns.includes(column)) targets.push(column);
  }
  return targets;
}

/**
 * Applies `Prefer: missing=` to a row: `default` fills the constant defaults in
 * (an upsert may be identified by such a column, which the payload alone does
 * not carry), `null` sets the omitted columns to `NULL`, and `ignore` is
 * handled by `alignColumns`.
 */
function withMissing(
  table: TableMeta,
  row: Record<string, unknown>,
  missing: Missing,
): Record<string, unknown> {
  if (missing === 'default') return withDefaultLiterals(table, row);
  if (missing === 'ignore') return row;
  const filled = { ...row };
  for (const column of table.columns) {
    if (filled[column.name] !== undefined) continue;
    // Neither a generated key nor a column with a default is written as `NULL`
    // (the default still applies, like PostgREST's insert does).
    if (column.isGenerated) continue;
    if (missing === 'null' && column.defaultValue !== null && column.defaultValue !== undefined) continue;
    filled[column.name] = null;
  }
  return filled;
}

/** `missing=ignore`: every row is reduced to the columns the whole batch has. */
function alignColumns(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (rows.length <= 1) return rows;
  const shared = new Set(Object.keys(rows[0]!));
  for (const row of rows) {
    for (const key of [...shared]) if (!(key in row)) shared.delete(key);
  }
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => shared.has(key))));
}

/**
 * Fills the columns the row leaves out with the constant a column default
 * supplies (PostgREST's `missing=default`, the insert default). An upsert may
 * be identified by such a column, which the payload alone does not carry.
 */
function withDefaultLiterals(
  table: TableMeta,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const filled = { ...row };
  for (const column of table.columns) {
    if (filled[column.name] !== undefined) continue;
    const literal = defaultLiteral(column.defaultValue);
    if (literal === undefined) continue;
    filled[column.name] = literal;
  }
  return filled;
}

/** A literal default (`0`, `'x'`), or `undefined` for an expression or none. */
function defaultLiteral(value: unknown): string | number | boolean | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const text = String(value).trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^true|false$/i.test(text)) return /^true$/i.test(text);
  const quoted = /^'(?:[^']|'')*'$/.test(text) ? text.slice(1, -1).replace(/''/g, "'") : undefined;
  return quoted;
}

function upsertWithOnConflict(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  targets: string[],
  missing: Missing,
): Promise<Array<string | number>> {
  const name = wrap(database, table.name);
  const keys = returningColumns(table);
  const sqlite = database.dialect === 'sqlite';
  // `sqlite3` treats a one-column `RETURNING` as the affected-row count and
  // never passes the old value back, so the upsert targets are asked for too
  // and the key of a matched row is read from them.
  const returningColumnsForUpsert = [...new Set([...keys, ...targets])];
  const returning = (sqlite ? returningColumnsForUpsert : keys)
    .map((key) => wrap(database, key))
    .join(', ');
  const conflict = targets.map((target) => wrap(database, target)).join(', ');
  const action = prefer.resolution === 'ignore-duplicates' ? 'do nothing' : 'do update set';

  return runPerRow(database, rows, (row) => {
    const entry = Object.entries(row);
    if (entry.length === 0) {
      return { sql: `insert into ${name} default values${sqlite ? ` returning ${returning}` : ''}`, binds: [] };
    }
    const columns = entry.map(([key]) => wrap(database, key)).join(', ');
    const values = entry.map(() => '?').join(', ');
    let statement = `insert into ${name} (${columns}) values (${values}) on conflict (${conflict}) ${action}`;
    if (action === 'do update set') {
      const assignments = entry
        .filter(([key]) => !targets.includes(key))
        .map(([key]) => {
          const column = wrap(database, key);
          return `${column} = excluded.${column}`;
        });
      // A row made only of conflict columns has nothing to update.
      if (assignments.length === 0) statement = `insert into ${name} (${columns}) values (${values}) on conflict (${conflict}) do nothing`;
      else statement += ` ${assignments.join(', ')}`;
    }
    if (!sqlite) statement += ` returning ${returning}`;
    return { sql: statement, binds: entry.map(([, value]) => value) };
  }).then(async (results) => {
    if (results.length === 0) return [];
    const returned = results.flatMap((result) => unwrapReturning(result));
    // `sqlite3`, MySQL/MariaDB and `MERGE` engines cannot (or do not) return
    // the written key; `DO NOTHING` returns nothing for a skipped row either, so
    // the rows are read back by their conflict target.
    if (sqlite || returned.length === 0) {
      return readKeyValues(database, table, rows, targets, keys, prefer, { defaulted: missing !== 'null' });
    }
    // SQLite always asks for the conflict targets too (see `returning` above),
    // while the other engines return the key columns only.
    return extractKeys(returned, sqlite ? returningColumnsForUpsert : keys);
  });
}

function upsertWithMysql(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  targets: string[],
  missing: Missing,
): Promise<Array<string | number>> {
  const name = wrap(database, table.name);
  const keys = returningColumns(table);

  return runPerRow(database, rows, (row) => {
    const entry = Object.entries(row);
    const columns = entry.map(([key]) => wrap(database, key)).join(', ');
    const values = entry.map(() => '?').join(', ');
    let statement = `insert into ${name} (${columns}) values (${values})`;
    if (prefer.resolution === 'ignore-duplicates') statement = `insert ignore into ${name} (${columns}) values (${values})`;
    else {
      const assignments = entry
        .filter(([key]) => !targets.includes(key))
        .map(([key]) => {
          const column = wrap(database, key);
          return `${column} = values(${column})`;
        });
      statement += assignments.length > 0
        ? ` on duplicate key update ${assignments.join(', ')}`
        : ` on duplicate key update ${wrap(database, targets[0]!)} = ${wrap(database, targets[0]!)}`;
    }
    return { sql: statement, binds: entry.map(([, value]) => value) };
  }).then(async (results) => {
    if (results.length === 0) return [];
    // Each statement reports its row count (a partial result on MariaDB, which
    // sends `affectedRows` as `affected`): skipped (`0`) or written (`1`/`2`).
    // Knex wraps the result in `[rows, fields]`, like every other raw call.
    const counts = results.map((result) => {
      // `[partial, fields]` (knex 3) or the partial itself; MariaDB reports the
      // row count as `affected` instead of `affectedRows`.
      const first = Array.isArray(result) ? (result as unknown[])[0] : result;
      const row = Array.isArray(first) ? (first as unknown[])[0] : first;
      const partial = row as { affectedRows?: unknown; affected?: unknown } | undefined;
      return Number(partial?.affectedRows ?? partial?.affected ?? 0);
    });
    const written = rows.filter((_, index) => counts[index]! > 0);
    return readKeyValues(database, table, written, targets, keys, prefer, { defaulted: missing !== 'null', sourceRows: rows });
  });
}

function upsertWithMerge(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  targets: string[],
  missing: Missing,
): Promise<Array<string | number>> {
  const name = wrap(database, table.name);
  const keys = returningColumns(table);

  return runPerRow(database, rows, (row) => {
    const entry = Object.entries(row);
    const generated = table.columns.find((column) => column.isGenerated)?.name;
    // MSSQL cannot write an `IDENTITY` column. The key still identifies the
    // row (it is matched and re-read), but it is only inserted for a new row.
    const writeKey = !(database.dialect === 'mssql' && generated && entry.some(([key]) => key === generated));
    const source = writeKey ? entry : entry.filter(([key]) => key !== generated);
    const columns = entry.map(([key]) => wrap(database, key)).join(', ');
    const values = entry.map(() => '?').join(', ');
    const updates = source.filter(([key]) => !targets.includes(key));
    const match = targets
      .map((target) => `target.${wrap(database, target)} = source.${wrap(database, target)}`)
      .join(' and ');
    const action = prefer.resolution === 'ignore-duplicates' || updates.length === 0
      ? 'then' // `WHEN NOT MATCHED` only: existing rows are left alone.
      : `then update set ${updates
          .map(([key]) => {
            const column = wrap(database, key);
            return `target.${column} = source.${column}`;
          })
          .join(', ')}`;
    // The insert lists the source values plus a placeholder for a generated
    // key it may not write.
    const writeColumns = source.map(([key]) => wrap(database, key)).join(', ');
    const writeValues = source
      .map(([key]) => `source.${wrap(database, key)}`)
      .join(', ');
    const rowBinds = entry.map(([, value]) => value);
    // Oracle rejects a `values (...)` row as the `USING` source (`ORA-38107`);
    // a one-row `select` names the same columns and runs everywhere else too.
    // Oracle's sources are named without the `as` keyword (it is reserved).
    const sourceAlias = database.dialect === 'oracle'
      ? `(select ${entry.map(([key], index) => `? as ${wrap(database, key)}`).join(', ')} from dual) source`
      : `(values (${values})) as source (${columns})`;
    // Oracle requires the condition to be parenthesized.
    const condition = database.dialect === 'oracle' ? `on (${match})` : `on ${match}`;
    // `MERGE` cannot return values on MSSQL, so the keys are re-read afterwards.
    return {
      sql:
        `merge into ${name}${database.dialect === 'oracle' ? ' target' : ' as target'} using ${sourceAlias} ${condition} ` +
        `when matched ${action} when not matched then insert (${writeColumns}) values (${writeValues})` +
        // MSSQL requires the statement to end with a semicolon.
        (database.dialect === 'mssql' ? ';' : ''),
      binds: rowBinds,
    };
  }).then((written) => (written.length === 0 ? [] : readKeyValues(database, table, rows, targets, keys, prefer, { defaulted: missing !== 'null' })));
}

/**
 * Runs one statement per row on a single connection and returns each
 * statement's raw result (row count or rows, depending on the engine).
 */
async function runPerRow(
  database: DatabaseClient,
  rows: Record<string, unknown>[],
  build: (row: Record<string, unknown>, start: number) => { sql: string; binds: unknown[] },
): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const row of rows) {
    const statement = build(row, 1);
    results.push(await rawQuery(database, statement.sql, statement.binds));
  }
  return results;
}

/**
 * Looks the upserted rows up by their conflict target so the representation
 * can be re-read on the engines without `RETURNING`.
 */
async function readKeyValues(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  targets: string[],
  keys: string[],
  prefer: PreferOptions,
  options: { defaulted: boolean; sourceRows?: Record<string, unknown>[] } = { defaulted: true },
): Promise<Array<string | number>> {
  // `ignore-duplicates` leaves the existing row alone, but its representation
  // is the row as it stands, so it is looked up even though nothing was
  // written. `merge-duplicates` writes every row it is given.
  if (prefer.resolution !== 'ignore-duplicates' && rows.length === 0) return [];
  const first = targets[0];
  if (!first) return [];
  // The rows the engine skipped still have their values in the payload.
  const source = rows.length > 0 ? rows : (options.sourceRows ?? rows);
  // When every skipped row agrees on the target value, that upsert left a row
  // it wrote (a match); a row is looked up for a representative request only.
  const distinct = new Set(source.map((row) => String(row[first])));
  if (rows.length === 0 && distinct.size > 1) return [];
  // The values are typed as `Date` too, so a timestamp key is not dropped.
  const values = source
    .map((row) => row[first])
    .filter((value) => value !== undefined && value !== null);
  if (values.length === 0) return [];
  const qb = database.knex(table.name).select(keys).whereIn(first, values);
  const found = (await qb) as Record<string, unknown>[];
  return extractKeys(found, keys);
}

/**
 * Updates the rows matching the filter. `RETURNING` is used on PostgreSQL and
 * SQLite; otherwise the matching rows are re-read afterwards.
 *
 * `limit`/`offset`/`order` bound the statement to an explicit row set (see
 * `rowselect.ts`), so a bounded `PATCH` touches exactly the rows a read of the
 * same query would return.
 */
export async function updateRows(
  ctx: WriteContext,
  table: TableMeta,
  patch: Record<string, unknown>,
  query: QueryAST,
  prefer: PreferOptions,
  // `Prefer: handling`/`max-affected` are delivered by g6 on `PreferOptions`;
  // the raw header is read here until app.ts passes them.
  preferHeader: string | null = null,
): Promise<MutationResult> {
  const { database } = ctx;
  const columns = table.columns.map((column) => column.name);
  const values = sanitizeWriteValues(table, patch);
  if (Object.keys(values).length === 0) {
    throw AnygrestError.badRequest('PATCH body must contain at least one column');
  }

  const filterColumns = new Set(columns);
  const filters = filterForEntity(query.filters, filterColumns);
  const keys = primaryKeys(table);
  const wantsRepresentation = prefer.returnRepresentation;
  const selectionOptions = { dialect: database.dialect, knex: database.knex };

  try {
    const selection = needsRowSelection(database, table, query)
      ? await selectMutationRows(database, table, filters, query)
      : null;
    if (needsRowSelection(database, table, query) && selection === null) {
      throw unsupportedBound();
    }
    const predicate = selection ? selectionPredicate(database, selection) : null;
    assertMaxAffected(affectedLimit(prefer, preferHeader), selection ? selection.rows.length : await countMatching(ctx, table, filters, predicate));

    if (wantsRepresentation && supportsReturning(database)) {
      const qb = database.knex(table.name);
      applyFilters(qb, filters, selectionOptions);
      whereSelection(qb, predicate);
      const result = await returningUpdate(database, qb, values, columns.length > 0 ? columns : ['*']);
      // `RETURNING` cannot join the embeds, so relation columns of the select
      // are validated and then dropped (PostgREST reads the row back and can
      // join them; anygrest does not).
      assertSelectedEmbeds(ctx.schema, table, query.select);
      const selected = result.map((row) => shapeSelected(row, query.select, new Set()));
      const keyColumn = primaryKeys(table)[0];
      // `RETURNING` only reports the patched columns and the filters; a select
      // naming others is read back by primary key, exactly like the engines
      // without `RETURNING` do.
      const projected = new Set(selected.flatMap((row) => Object.keys(row).map((key) => key.toLowerCase())));
      const wantsWholeRow = selectedColumns(query.select).length === 0;
      const complete = wantsWholeRow || selectedColumns(query.select).every((node) => projected.has(node.column.toLowerCase()));
      if (!keyColumn || complete) {
        return { rows: selected, count: prefer.count === 'exact' ? result.length : null };
      }
      const updated = result
        .map((row) => row[keyColumn])
        .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number');
      const read = await readReturnedRows(ctx, table, { ...query, filters: null }, updated);
      return { rows: read.rows, count: prefer.count === 'exact' ? read.count ?? result.length : null };
    }

    // Engines without `RETURNING` re-read the updated rows by the keys that
    // were selected before the statement (the columns may change, the keys not).
    let affectedKeys: Array<string | number> = [];
    if (keys.length > 0) {
      affectedKeys = selection ? selectedKeys(selection) : await selectKeys(database, table, filters, query.limit, query.orders);
    }

    const qb = database.knex(table.name).update(values);
    applyFilters(qb, filters, selectionOptions);
    whereSelection(qb, predicate);
    if (keys.length > 0 && affectedKeys.length > 0) {
      qb.whereIn(keys[0]!, affectedKeys);
    }
    await qb;

    if (!wantsRepresentation) return { rows: [], count: prefer.count === 'exact' ? affectedKeys.length : null };
    return readReturnedRows(ctx, table, query, affectedKeys);
  } catch (error) {
    throw translateWriteError(error, database.dialect);
  }
}

/**
 * Deletes the rows matching the filter. `limit`/`offset`/`order` bound the
 * statement to an explicit row set (see `rowselect.ts`), so a bounded `DELETE`
 * removes exactly the rows a read of the same query would return.
 */
export async function deleteRows(
  ctx: WriteContext,
  table: TableMeta,
  query: QueryAST,
  prefer: PreferOptions,
  // See `updateRows`: the raw header stands in for g6's parsed preference.
  preferHeader: string | null = null,
): Promise<MutationResult> {
  const { database } = ctx;
  const columns = table.columns.map((column) => column.name);
  const filters = filterForEntity(query.filters, new Set(columns));
  const keys = primaryKeys(table);
  const wantsRepresentation = prefer.returnRepresentation;
  const selectionOptions = { dialect: database.dialect, knex: database.knex };

  try {
    const bounded = needsRowSelection(database, table, query);
    const selection = bounded ? await selectMutationRows(database, table, filters, query) : null;
    if (bounded && selection === null) throw unsupportedBound();
    // The rows are read before the statement: `RETURNING` reports them on the
    // engines that have it, and the re-read below needs the keys otherwise.
    // PostgREST validates (and drops) embedded relation columns of the select.
    if (wantsRepresentation) assertSelectedEmbeds(ctx.schema, table, query.select);
    let deleted: Record<string, unknown>[] = [];
    if (wantsRepresentation && selection === null && keys.length > 0) {
      deleted = await readSelectedRows(ctx, table, query, filters);
    }

    // `max-affected` is a count of the rows the statement is about to touch.
    const predicate = selection ? selectionPredicate(database, selection) : null;
    assertMaxAffected(affectedLimit(prefer, preferHeader), selection ? selection.rows.length : await countMatching(ctx, table, filters, predicate));

    const qb = database.knex(table.name).delete();
    applyFilters(qb, filters, selectionOptions);
    whereSelection(qb, predicate);
    if (selection === null && keys.length > 0 && wantsRepresentation) {
      const deletedKeys = deleted
        .map((row) => row[keys[0]!])
        .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number');
      if (deletedKeys.length > 0) qb.whereIn(keys[0]!, deletedKeys);
    }
    // The driver's affected-row count (`RETURNING` is not usable here without a
    // result set), used when every row of the table was deleted.
    const taskCount = Math.max(0, Number(await qb) || 0);

    return awaitWithCount(ctx, table, query, deleted, prefer, wantsRepresentation, taskCount, selection);
  } catch (error) {
    throw translateWriteError(error, database.dialect);
  }
}

// ---------------------------------------------------------------------------

/** A bounded mutation of a table whose rows cannot be addressed. */
function unsupportedBound(): AnygrestError {
  return new AnygrestError(400, 'PGRST102', 'limit, offset and order on a table without a primary key are not supported by this engine');
}

/**
 * `Prefer: max-affected=N` is enforced only when the handling is `strict`,
 * which is PostgREST's default (`MainTx.hs:147-152`: the check runs for
 * `(Just (PreferMaxAffected n), Just Strict)`); the `PGRST124` text and details
 * are `Error.hs:197/216`.
 *
 * `handling`/`maxRows` are delivered by g6 on `PreferOptions`; they are read
 * through a cast so this file type-checks before that lands.
 */
function assertMaxAffected(limit: number | null, affected: number): void {
  if (limit === null || affected <= limit) return;
  // The transaction around the request rolls back when this throws, as
  // PostgREST's own failed check aborts its request transaction.
  throw new AnygrestError(
    400,
    'PGRST124',
    'Query result exceeds max-affected preference constraint',
    `The query affects ${affected} rows`,
  );
}

/**
 * The rows a request may affect under `Prefer: max-affected`; `null` when the
 * preference is absent or not strict. g6's parsed fields win; the raw header is
 * the fallback until app.ts passes them.
 */
function affectedLimit(prefer: PreferOptions, header: string | null): number | null {
  const { handling, maxRows } = prefer as PreferOptions & { handling?: 'strict' | 'lenient' };
  if (handling !== undefined) return handling === 'strict' && maxRows !== undefined ? maxRows : null;
  if (!header) return null;
  const parts = header.split(',').map((part) => part.trim().toLowerCase());
  if (!parts.includes('handling=strict')) return null;
  for (const part of parts) {
    if (!part.startsWith('max-affected=')) continue;
    const value = Number(part.slice('max-affected='.length));
    if (Number.isInteger(value) && value >= 0) return value;
  }
  return null;
}

/** The statement's own errors keep their code; only a driver failure is translated. */
function translateWriteError(error: unknown, dialect: DatabaseClient['dialect']): unknown {
  if (error instanceof AnygrestError) return error;
  return translateDbError(error, dialect);
}

/** Counts the rows a statement would touch (the filters plus the row set). */
async function countMatching(
  ctx: WriteContext,
  table: TableMeta,
  filters: FilterNode | null,
  predicate: SelectionPredicate | null,
): Promise<number> {
  const qb = ctx.database.knex(table.name).count<Array<Record<string, unknown>>>({ c: '*' });
  applyFilters(qb, filters, { dialect: ctx.database.dialect, knex: ctx.database.knex });
  whereSelection(qb, predicate);
  const [row] = await qb;
  const value = row ? (caseInsensitiveKeys(row) as { c?: number | string }).c : 0;
  return Number(value ?? 0);
}

/** The selected primary-key values, in key order. */
function selectedKeys(selection: RowSelection | null): Array<string | number> {
  if (!selection || selection.address.kind !== 'keys' || selection.address.columns.length !== 1) return [];
  return selection.rows
    .map((row) => row[0])
    .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number');
}

/** The rows a filter matches, read with the request's select (used before a delete). */
async function readSelectedRows(
  ctx: WriteContext,
  table: TableMeta,
  query: QueryAST,
  filters: FilterNode | null,
): Promise<Record<string, unknown>[]> {
  const select = query.select && query.select.length > 0 ? query.select : [{ kind: 'column' as const, column: '*', alias: '*' }];
  const selected = await executeRead(
    ctx.database,
    ctx.schema,
    table.name,
    { ...query, filters: null, select },
    { filters, orders: query.orders, ...(ctx.maxRows !== undefined ? { maxRows: ctx.maxRows } : {}) },
  );
  return selected.rows;
}

// ---------------------------------------------------------------------------

function supportsReturning(database: DatabaseClient): boolean {
  const family = database.dialect;
  return family === 'postgres' || family === 'cockroachdb' || family === 'redshift' || family === 'sqlite';
}

/**
 * `insert` without `RETURNING`. Oracle has no multi-row `VALUES`, so one
 * statement per row. MSSQL gets `OUTPUT INSERTED.<keys>` so the new keys can be
 * re-read (its identity values are otherwise lost in a multi-row insert).
 */
async function insertStatements(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
): Promise<unknown> {
  const keys = primaryKeys(table);
  if (database.dialect === 'mssql' && keys.length > 0) {
    const qb = database.knex(table.name).insert(rows.length === 1 ? rows[0]! : rows).returning(keys);
    const result = await qb;
    return result;
  }
  if (database.dialect === 'oracle') return oracleInserts(database, table, rows, keys);
  if (rows.length <= 1) return database.knex(table.name).insert(rows.length === 1 ? rows[0]! : rows);

  const results: unknown[] = [];
  for (const row of rows) results.push(await database.knex(table.name).insert(row));
  return results;
}

/**
 * Oracle has no multi-row `values`, so one statement per row. The identity key
 * is only known through `returning … into :out`.
 *
 * The statement goes through the driver connection directly: Knex's `?`
 * rewriting only treats the last binding as an OUT bind when the statement has
 * exactly one bind, so an insert with columns plus the OUT bind loses it.
 */
async function oracleInserts(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  keys: string[],
): Promise<unknown> {
  const name = wrap(database, table.name);
  const results: unknown[] = [];
  for (const row of rows) {
    const entry = Object.entries(row);
    const columns = entry.map(([key]) => wrap(database, key)).join(', ');
    const statement = entry.length > 0
      ? `insert into ${name} (${columns}) values (${entry.map(() => '?').join(', ')})`
      : `insert into ${name} default values`;
    if (keys.length === 0) {
      await rawQuery(database, statement, entry.map(([, value]) => value));
      results.push(row);
      continue;
    }
    // Inside a PL/SQL block the driver only numbers positional (`:1`) binds; a
    // `?` placeholder is not rewritten.
    const values = entry.map((_, index) => `:${index + 1}`).join(', ');
    const insert = entry.length > 0
      ? `insert into ${name} (${columns}) values (${values})`
      : `insert into ${name} default values`;
    const returning = keys.map((key) => wrap(database, key)).join(', ');
    const raw = await oracleExecute(
      database,
      `begin ${insert} returning ${returning} into :${entry.length + 1}; end;`,
      [...entry.map(([, value]) => value), null],
      keys[0]!,
    );
    const returned = unwrapReturning(raw);
    results.push(returned[0] ?? { [keys[0]!]: null });
  }
  return results;
}

/**
 * PostgreSQL-style `INSERT ... RETURNING`, built explicitly so the statement is
 * correct on every engine (Knex's `insert(rows, returning)` overload is not
 * available on all clients, and SQLite drops it for deletes).
 */
async function returningInsert(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  columns: string[],
): Promise<Record<string, unknown>[]> {
  const name = wrap(database, table.name);
  const returning = columns.map((column) => wrap(database, column)).join(', ');

  if (database.dialect === 'oracle') {
    // No multi-row VALUES: one statement per row, first row only is returned.
    const results: Record<string, unknown>[] = [];
    for (const row of rows) {
      const entry = Object.entries(row);
      if (entry.length === 0) continue;
      const values = entry.map(() => '?').join(', ');
      const raw = await rawQuery(
        database,
        `insert into ${name} (${entry.map(([key]) => wrap(database, key)).join(', ')}) values (${values}) returning ${returning} into ?`,
        [...entry.map(([, value]) => value), 'out'],
      );
      results.push(...unwrapReturning(raw));
    }
    return results;
  }

  const entry = Object.entries(rows[0] ?? {});
  if (entry.length === 0) {
    const raw = await database.knex.raw(`insert into ${name} default values returning ${returning}`);
    return unwrapReturning(raw);
  }

  const rowSql = `(${entry.map(() => '?').join(', ')})`;
  const values = rows.flatMap((row) => entry.map(([key]) => row[key] ?? null));
  const raw = await rawQuery(
    database,
    `insert into ${name} (${entry.map(([key]) => wrap(database, key)).join(', ')}) values ${rows.map(() => rowSql).join(', ')} returning ${returning}`,
    values,
  );
  return unwrapReturning(raw);
}

/** `UPDATE ... RETURNING` for the engines that support it. */
async function returningUpdate(
  database: DatabaseClient,
  qb: Parameters<typeof applyFilters>[0],
  values: Record<string, unknown>,
  columns: string[],
): Promise<Record<string, unknown>[]> {
  const { sql, bindings } = qb.update(values).toSQL();
  const returning = columns.length === 1 && columns[0] === '*' ? '*' : columns.map((column) => wrap(database, column)).join(', ');
  const raw = await rawQuery(database, `${sql} returning ${returning}`, bindings as unknown[]);
  return unwrapReturning(raw);
}

function rawQuery(database: DatabaseClient, sql: string, bindings: unknown[]): Promise<unknown> {
  return database.knex.raw(sql, bindings as Array<string | number | boolean | null>) as Promise<unknown>;
}

/**
 * Runs a PL/SQL block with OUT binds on an Oracle connection. The returned
 * shape matches `knex.raw`'s (`[[rows], fields]`), so `unwrapReturning` applies.
 */
async function oracleExecute(
  database: DatabaseClient,
  sql: string,
  binds: unknown[],
  key: string,
): Promise<unknown> {
  // The bind direction is a numeric constant in `oracledb`; the string form is
  // rejected with `NJS-013`.
  const oracledb = (await import('oracledb')).default;
  type OracleConnection = {
    executeAsync: (sql: string, binds: unknown, options?: unknown) => Promise<{ outBinds?: unknown[] }>;
  };
  const knex = database.knex as DatabaseClient['knex'] & {
    client: {
      acquireConnection: () => Promise<OracleConnection>;
      releaseConnection: (connection: OracleConnection) => Promise<void>;
    };
  };
  const connection = await knex.client.acquireConnection();
  try {
    const response = await connection.executeAsync(
      sql,
      [...binds.slice(0, -1), { dir: oracledb.BIND_OUT, type: oracledb.STRING }],
      { autoCommit: false },
    );
    const out = response.outBinds?.[0];
    return [[{ [key]: out }], []];
  } finally {
    await knex.client.releaseConnection(connection);
  }
}

function unwrapReturning(raw: unknown): Record<string, unknown>[] {
  // knex 3 wraps `db.raw()` results in `[[rows], fields]`; `pg` reports the
  // statement as an object, and MySQL/MSSQL report a row count (`OkPacket` /
  // `rowsAffected`), which has no rows to return.
  const outer = Array.isArray(raw) && Array.isArray(raw[0]) ? (raw[0] as unknown[]) : raw;
  const rows = Array.isArray(outer)
    ? outer
    : Array.isArray((outer as { rows?: unknown })?.rows)
      ? ((outer as { rows: unknown[] }).rows)
      : [];
  return (rows as Record<string, unknown>[]).map((row) => caseInsensitiveKeys(row) as Record<string, unknown>);
}

function wrap(database: DatabaseClient, identifier: string): string {
  return database.knex.client.wrapIdentifier(identifier);
}

/**
 * A `RETURNING` column list. `*` is spelled out on the engines whose drivers
 * report it as an affected-row count instead of the written columns (other
 * than SQLite, whose `RETURNING *` returns rows).
 */
function columnList(database: DatabaseClient, columns: string[], table?: TableMeta): string {
  if (columns.length === 1 && columns[0] === '*') {
    if (!table || database.dialect === 'sqlite') return '*';
    return table.columns.map((column) => wrap(database, column.name)).join(', ');
  }
  return columns.map((column) => wrap(database, column)).join(', ');
}

/**
 * Executes `DELETE ... RETURNING`.
 *
 * The sqlite3 dialect of Knex silently drops `RETURNING` for deletes, so the
 * statement is completed with raw SQL here. Identifiers are quoted through the
 * Knex client formatter, keeping dialect-specific quoting correct.
 */
async function deleteReturning(
  database: DatabaseClient,
  qb: Parameters<typeof applyFilters>[0],
  columns: string[],
  table: TableMeta,
): Promise<Record<string, unknown>[]> {
  const { sql, bindings } = qb.toSQL();
  // `columnize()` reads its first argument as the primary key and would turn
  // `['*']` into a bare `*`; every column is then spelled out instead.
  const raw = await database.knex.raw(`${sql} returning ${columnList(database, columns, table)}`, bindings as string[]);
  return unwrapReturning(raw);
}

/**
 * Keeps the explicitly selected columns of a returned row, in select order and
 * under their selected aliases (`select=name:` names a column `name`).
 */
function shapeSelected(
  row: Record<string, unknown>,
  select: SelectNode[] | undefined,
  hidden: ReadonlySet<string>,
): Record<string, unknown> {
  const entries = Object.entries(row).filter(([key]) => !hidden.has(key));
  if (!select || select.length === 0 || select.some((node) => node.kind === 'column' && node.column === '*')) {
    return Object.fromEntries(entries);
  }
  // A selected alias names the value of its column (`label:title` is `title`),
  // and an unaliased column keeps its own name (`node.alias` defaults to it).
  // A column the statement did not project (a `DELETE ... RETURNING` applies
  // its filter in a sub-select) is left out rather than written as `undefined`.
  const values = new Map(entries.map(([key, value]) => [key.toLowerCase(), value] as const));
  const shaped: Record<string, unknown> = {};
  for (const node of selectedColumns(select)) {
    const name = node.alias || node.column;
    if (Object.hasOwn(shaped, name)) continue;
    const source = values.has(node.column.toLowerCase()) ? node.column.toLowerCase() : name.toLowerCase();
    if (!values.has(source)) continue;
    shaped[name] = values.get(source);
  }
  return shaped;
}

/** The plain columns (and aliases) of a select tree; relation nodes are skipped. */
function selectedColumns(select: SelectNode[] | undefined): Array<ColumnNode & { alias?: string }> {
  return (select ?? []).filter(
    (node): node is ColumnNode => node.kind === 'column' && node.column !== '*' && node.alias !== '*',
  );
}

/**
 * Validates the relation columns of a select against the schema, like a read
 * does (`PGRST200` for an unknown relation). A write's response carries no
 * embeds, which is what PostgREST does for `DELETE`; the other kinds are
 * restricted to plain columns by `parseRequest`, so this only sees embeds there
 * when a write cannot follow through.
 */
function assertSelectedEmbeds(schema: SchemaCache, table: TableMeta, select: SelectNode[] | undefined): void {
  for (const node of select ?? []) {
    if (node.kind !== 'relation') continue;
    const child = schema.table(node.table);
    if (child) assertSelectedEmbeds(schema, child, node.children);
    const relation = schema.reference(table.name, node.table, node.hints, node.alias === node.table ? undefined : node.alias, node.cardinality);
    if (!relation) {
      throw new AnygrestError(
        400,
        'PGRST200',
        `Could not find a relationship between '${table.name}' and '${node.table}' in the schema cache`,
      );
    }
  }
}

function returningColumns(table: TableMeta): string[] {
  const keys = primaryKeys(table);
  return keys.length > 0 ? keys : table.columns.map((column) => column.name);
}

function primaryKeys(table: TableMeta): string[] {
  return table.primaryKey.length > 0 ? table.primaryKey : [];
}

function extractKeys(result: unknown, keys: string[]): Array<string | number> {
  // knex 3 wraps `db.raw()` (and multi-row `insert`) results in `[[rows], fields]`
  // and driver-specific shapes; normalise to the row list first.
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? (result[0] as unknown[]) : result;
  const list = Array.isArray(rows)
    ? rows
    : Array.isArray((rows as { rows?: unknown })?.rows)
      ? ((rows as { rows: unknown[] }).rows)
      : [];
  const values: Array<string | number> = [];
  for (const item of list) {
    if (typeof item === 'number' || typeof item === 'string') {
      values.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const key = keys.find((candidate) => candidate in record) ?? Object.keys(record)[0];
    if (!key) continue;
    const value = record[key];
    if (typeof value === 'string' || typeof value === 'number') values.push(value);
  }
  return values;
}

/** `column in (keys)`, or an always-false filter when no row was written. */
function keyFilter(
  table: TableMeta,
  keys: Array<string | number>,
  column?: string | null,
  payload?: Record<string, unknown>[],
  options: { defaulted?: boolean } = {},
): FilterNode | null {
  const pk = column ?? primaryKeys(table)[0];
  if (!pk) return null;
  // `missing=null` writes the conflict target as `NULL` when the payload omits
  // it, so a row matched by such a value cannot be told apart.
  if (keys.length === 0 && options.defaulted === false && !payload) return null;
  // A skipped `ignore-duplicates` row has no key yet; its conflict target value
  // is in the payload the request carried.
  if (keys.length === 0 && !payload) return null;
  const skipped = payload && keys.length > 0 && keys.every((key) => !payload.some((row) => String(row[pk]) === String(key)));
  const values = keys.length > 0 && !skipped
    ? keys.map((key) => String(key))
    : [...new Set(payload!.map((row) => row[pk]).filter((value) => value !== undefined && value !== null))]
      .map((value) => String(value));
  return {
    kind: 'condition',
    column: pk,
    operator: 'in',
    value: values,
    raw: values.join(','),
  };
}

function idFilter(
  qb: Parameters<typeof applyFilters>[0],
  database: DatabaseClient,
  table: TableMeta,
  filters: FilterNode | null,
  limit: number,
): void {
  const pk = primaryKeys(table)[0];
  if (!pk) return;
  const sub = database.knex(table.name).select(pk);
  applyFilters(sub, filters, { dialect: database.dialect, knex: database.knex });
  sub.limit(limit);
  qb.whereIn(pk, sub);
}

async function selectKeys(
  database: DatabaseClient,
  table: TableMeta,
  filters: FilterNode | null,
  limit: number | undefined,
  orders: OrderNode[] = [],
): Promise<Array<string | number>> {
  const pk = primaryKeys(table)[0];
  if (!pk) return [];
  const qb = database.knex(table.name).select(pk);
  applyFilters(qb, filters, { dialect: database.dialect, knex: database.knex });
  for (const order of orders) qb.orderBy(order.column, order.ascending ? 'asc' : 'desc');
  if (limit !== undefined) qb.limit(limit);
  const rows = (await qb) as Array<Record<string, unknown>>;

  return rows
    .map((row) => row[pk])
    .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number');
}

async function awaitWithCount(
  ctx: WriteContext,
  table: TableMeta,
  query: QueryAST,
  deleted: Record<string, unknown>[],
  prefer: PreferOptions,
  wantsRepresentation: boolean,
  taskCount: number,
  selection: RowSelection | null = null,
): Promise<MutationResult> {
  if (prefer.count !== 'exact') return { rows: deleted, count: null };
  // A bounded deletion affects exactly the rows of its selection.
  if (selection) return { rows: deleted, count: selection.rows.length };
  // Without a representation no rows are read back, and the driver's
  // affected-row count is the total.
  if (!wantsRepresentation) return { rows: deleted, count: taskCount };
  if (deleted.length > 0 || primaryKeys(table).length === 0) return { rows: deleted, count: deleted.length };
  const filters = filterForEntity(query.filters, new Set(table.columns.map((column) => column.name)));
  const qb = ctx.database.knex(table.name).count<Array<{ c: number | string }>>({ c: '*' });
  applyFilters(qb, filters, { dialect: ctx.database.dialect, knex: ctx.database.knex });
  const [row] = await qb;
  return { rows: deleted, count: Number((row && (caseInsensitiveKeys(row) as { c?: number | string }).c) ?? 0) };
}

async function readReturnedRows(
  ctx: WriteContext,
  table: TableMeta,
  query: QueryAST,
  keys?: Array<string | number>,
): Promise<MutationResult> {
  const pk = primaryKeys(table)[0];
  const filters = keys && keys.length > 0 && pk ? keyFilter(table, keys) : query.filters;
  return executeRead(
    ctx.database,
    ctx.schema,
    table.name,
    { ...query, filters: null },
    { filters, orders: query.orders, ...(ctx.maxRows !== undefined ? { maxRows: ctx.maxRows } : {}) },
  );
}

/**
 * Normalizes incoming values for the target column type:
 * - rejects unknown columns (PostgREST behaviour),
 * - drops generated/identity columns,
 * - converts ISO date strings to `Date` objects for date columns so MySQL works.
 */
function sanitizeWriteValues(table: TableMeta, row: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const column = table.columns.find((candidate) => candidate.name === key);
    if (!column) {
      throw new AnygrestError(
        400,
        'PGRST204',
        `Could not find the '${assertIdentifier(key)}' column of '${table.name}' in the schema cache`,
      );
    }
    if (column.isGenerated && value === undefined) continue;
    if (/date|time/i.test(column.dataType) && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
      output[key] = new Date(value);
      continue;
    }
    output[key] = value;
  }
  return output;
}

export type { FilterNode };
