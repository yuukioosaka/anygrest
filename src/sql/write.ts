import { caseInsensitiveKeys, defineSafeProperty, type DbHandle, type Dialect, type Database as DatabaseClient } from '../db/knex.js';
import { capabilitiesOf, specFor } from '../dialects/registry.js';
import type { SchemaCache, TableMeta } from '../db/schema.js';
import { AnygrestError, translateDbError } from '../errors.js';
import type { ColumnNode, FilterNode, OrderNode, PreferOptions, QueryAST, SelectNode } from '../query/ast.js';
import { applyFilters, filterForEntity, tableFilterOptions } from './filters.js';
import { serializeValue, serializeWrittenRow } from './serialize.js';
import { tableAllow } from '../http/response.js';
import { executeRead } from './read.js';
import { assertReplaceRequest, assertSingular } from './write-read.js';
import { tuplesOf, valueOf } from './values.js';
import {
  needsRowSelection,
  qualifySelection,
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
  /**
   * The write created rows (an insert that was not resolved into an existing
   * row): PostgREST answers `201` for it and `200` otherwise. Only
   * `insertRows`/`replaceRows` report it; a `PATCH`/`DELETE` never creates.
   */
  created?: boolean;
  /**
   * The `RETURNING` row of a write without a body: a `return=headers-only`
   * insert names its primary key in the `Location` from it
   * (`SqlFragment.hs:255-266`).
   */
  locationRow?: Record<string, unknown>;
}

/**
 * What a resolution wrote: the conflict target it merged on, the keys the
 * engine reported, the conflict target values that identify every row the
 * request touched (written or skipped), the rows an engine returned, and how
 * many rows were written.
 */
interface UpsertWritten {
  targets: string[];
  keys: unknown[][];
  tuples: unknown[][];
  values: Record<string, unknown>[];
  written: number;
  created?: boolean;
}

export interface WriteContext {
  database: DatabaseClient;
  schema: SchemaCache;
  // No `db-max-rows`: it caps the page a *read* answers with, and a mutation
  // has no page. Its `RETURNING` rows are every row it wrote, so a cap here
  // would drop written rows from the answer -- and, where the re-read names the
  // rows to act on, narrow the statement itself (`QueryLimitedSpec`
  // "max-rows=2 on mutations"). Upstream limits only `mainRead`
  // (`Query/Statements.hs`: `limitedQuery` has no other caller), and `mainWrite`
  // takes no `maxRows` at all.
  /**
   * Rows one insert statement writes (anygrest extension). A batch larger than
   * this is written in consecutive statements of at most this many rows: a
   * payload is bounded by the body limit, not by rows, so a million-row insert
   * would otherwise be one statement whose placeholder count, memory and
   * single-transaction work are unbounded. Unset: the whole payload is one
   * statement. PostgreSQL/SQLite also cap a statement at `MAX_BIND_PARAMS` bound
   * values, so a very wide row cannot exceed the engine's parameter limit.
   */
  maxInsertRows?: number;
  /** The plan media type: explain the write's statement instead of running it. */
  explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<unknown>;
  /** The result of the last `explain` call (set by the write layer). */
  lastExplain?: unknown;
}

/** PostgreSQL and SQLite allow 65535 bound parameters in one statement. */
const MAX_BIND_PARAMS = 65535;

/**
 * The rows of a batch that go into one statement: at most `maxRows` rows, and
 * at most `MAX_BIND_PARAMS` bound values (a row with no columns binds none, so
 * it does not count). `maxRows` undefined means "no row cap".
 */
function statementChunks<T>(rows: readonly T[], columnsPerRow: (row: T) => number, maxRows: number | undefined): T[][] {
  const cap = maxRows === undefined ? Number.POSITIVE_INFINITY : maxRows;
  const chunks: T[][] = [];
  let current: T[] = [];
  let params = 0;
  for (const row of rows) {
    const width = columnsPerRow(row);
    if (current.length > 0 && (current.length >= cap || (width > 0 && params + width > MAX_BIND_PARAMS))) {
      chunks.push(current);
      current = [];
      params = 0;
    }
    current.push(row);
    params += width;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The Allow header a refused write reports (	ableAllow). */
function allowOf(ctx: WriteContext, table: TableMeta): string {
  return tableAllow(ctx.schema, table.name);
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
/**
 * Refuses a write the relation does not support: PostgREST only planned the
 * writes its `OPTIONS` answer lists (`Response.hs:222-230`), so a write to a
 * materialised view or a non-updatable view is the same `PGRST117` as any
 * other method the path does not support.
 */
function assertWritable(
  table: TableMeta,
  action: 'insert' | 'update' | 'delete',
  allow: string,
): void {
  if (table.readOnly !== true) return;
  throw new AnygrestError(
    405,
    'PGRST117',
    `Unsupported HTTP method: ${action === 'insert' ? 'POST' : action === 'update' ? 'PATCH' : 'DELETE'}`,
    null,
    null,
    { allow },
  );
}

/**
 * The value `fillPayloadColumns` gives a column a row of a `?columns=` insert
 * leaves out. PostgREST names the column and binds `DEFAULT`
 * (`fromJsonBodyF`, `Query/SqlFragment.hs:341-352`, `unknownLiteral`'s
 * `DEFAULT`), which the statement renders as the keyword, so the write layers
 * treat the column as omitted (see `rawQuery`).
 */
export const DEFAULT_VALUE: Record<symbol, unknown> = Object.freeze({ [Symbol.for('anygrest.default')]: -1 });

/** `true` when a payload value is the `DEFAULT` placeholder. */
export function isDefaultValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const key = Object.getOwnPropertySymbols(value)[0];
  return key !== undefined
    && key === Symbol.for('anygrest.default')
    && (value as Record<symbol, unknown>)[key] === -1;
}

/**
 * `Prefer: missing=default` with `?columns=`: the columns the payload leaves
 * out take their defaults, while a column a row sends, `NULL` included, keeps
 * its value (`applyDefaults`, `Plan.hs:1150-1151`, `fromJsonBodyF`'s
 * `defsJsonb`, `Query/SqlFragment.hs:341-352`). The keys may then differ, so
 * the batch is not reduced to the columns every row carries.
 */
export function fillPayloadColumns(
  rows: Record<string, unknown>[],
  columns: string[],
  missing: string | undefined,
): Record<string, unknown>[] | null {
  if (missing !== 'default') return null;
  return rows.map((row) => {
    const filled = { ...row };
    // The payload's key is compared without regard to case: `?columns=` names
    // the column as the catalogue spells it (`ID` on Oracle), the body writes
    // it the way a request does (`id`).
    const written = new Set(Object.keys(filled).map((key) => key.toLowerCase()));
    for (const name of columns) {
      if (!written.has(name.toLowerCase())) defineSafeProperty(filled, name, DEFAULT_VALUE);
    }
    return filled;
  });
}

/** The `DEFAULT` keyword a `?columns=` insert binds for a column a row omits. */
const UNBOUND_DEFAULT = { unboundDefault: true } as const;

/**
 * The constant default of a column (`NULL` when it declares none, or when its
 * default is an expression).
 */
function constantDefault(table: TableMeta, name: string): unknown {
  const column = table.columns.find((candidate) => candidate.name === name);
  if (!column) return undefined;
  const literal = defaultLiteral(column.defaultValue);
  return literal === undefined ? null : literal;
}

/**
 * `?columns=` on an engine without `RETURNING`: the `DEFAULT` of a column a row
 * leaves out becomes the column's constant default, which the statement binds
 * as a value.
 */
function resolveDefaults(
  database: DatabaseClient,
  table: TableMeta,
  row: Record<string, unknown>,
): Record<string, unknown> {
  if (supportsReturning(database) || !Object.values(row).some(isDefaultValue)) return row;
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    defineSafeProperty(values, name, isDefaultValue(value) ? constantDefault(table, name) : value);
  }
  return values;
}

export async function insertRows(
  ctx: WriteContext,
  table: TableMeta,
  rows: Record<string, unknown>[],
  query: QueryAST,
  prefer: PreferOptions,
): Promise<MutationResult> {
  assertWritable(table, 'insert', allowOf(ctx, table));
  const { database } = ctx;
  if (ctx.explain !== undefined) {
    const compiled = database.knex(table.name).insert(rows.length === 1 ? rows[0]! : rows).toSQL();
    ctx.lastExplain = await ctx.explain({ sql: compiled.sql, bindings: compiled.bindings as readonly unknown[] });
    return { rows: [], count: null };
  }
  // A `?columns=` row leaves the columns it omits to their defaults; the
  // statement renders the `DEFAULT` it binds as the keyword (see
  // `fillPayloadColumns`). The engines without a `RETURNING` write the
  // constant default as the value instead (`resolveDefaults`).
  const sanitized = rows.map((row) => sanitizeWriteValues(table, row, database.dialect));
  const prepared = sanitized.map((row) => resolveDefaults(database, table, row));
  // `Prefer: missing=` decides what a row omitting a column writes. The default
  // (`default`) leaves it out so the engine's `DEFAULT` applies (the constant
  // defaults are filled in for an upsert, which needs its target columns);
  // `null` sends `NULL`; `ignore` only keeps the columns every row carries.
  // The explicit write columns of the statement: `?columns=` when given, the
  // payload's keys otherwise (`ListColumn`s, `QueryBuilder.hs:127-144`). A
  // resolution writes every column of its conflict target and inserts the
  // payload's own keys, so it keeps the latter (`Plan.hs` `mutatePlan`).
  let columns = query.columns ?? [];
  // The columns the payload names, a `DEFAULT` one included: they are the
  // written columns of the statement (`insertedColumns`, `Payload.hs:48-53`).
  let existingColumns = [...new Set(prepared.flatMap((row) => Object.keys(row)))];
  const missing = prefer.missing ?? query.missing ?? 'default';
  const written = prepared.map((row) => withMissing(table, row, missing));
  const wantsRepresentation = prefer.returnRepresentation;
  const batch = existingColumns;

  // The keys the engine reported: one tuple of every key column per row, so a
  // composite key is read back by all of its columns.
  let insertedKeyTuples: unknown[][] = [];
  // The single row a `return=headers-only` insert names in its `Location`
  // (`locationF` reads the first row of the insert's result set,
  // `SqlFragment.hs:255-266`); the body is empty, so it cannot come from
  // `rows`.
  let locationRow: Record<string, unknown> | undefined;
  let insertedTuples: unknown[][] = [];
  // `true` when the statement wrote a row without reporting one back (a
  // `RETURNING` the driver did not deliver), which is still a create.
  let wroteUnreported = false;
  // The rows the statement wrote (a `missing=ignore` row reduced to nothing is
  // not written), which is what `Content-Range` counts.
  let writtenCount: number | null = null;
  // A `resolution=` upsert that inserted, which decides the status (`201`).
  let upsertCreated = true;
  // The conflict target columns (`?on_conflict=`, or the primary key), and the
  // values of every row the request touched, which read the representation back
  // (a skipped `ignore-duplicates` row has no key of its own: its conflict
  // target values come from the payload).
  let conflictTarget: string[] = [];
  let targetTuples: unknown[][] | undefined;
  // On a PK-less table `RETURNING` is the only way to the written rows: no key
  // reads them back.
  let returnedRows: Record<string, unknown>[] | null = null;
  // A resolution on a PK-less table inserts plainly (`upsertWithoutTarget`): the
  // rows its `RETURNING` reported are the representation.
  let upsertRowsReturned: Record<string, unknown>[] | null = null;
  let upsertWithoutTargetQuery = false;
  try {
    if (prefer.resolution) {
      columns = existingColumns;
      // `ON CONFLICT` has no `DEFAULT` keyword, so a `?columns=` column the row
      // leaves out is written as its constant default there (the same rule
      // `resolveDefaults` applies on the engines without `RETURNING`). A column
      // whose default is an expression (`nextval`) has no constant: it is left
      // out, so the engine applies its own default.
      // On the engines without `RETURNING`, `resolveDefaults` has replaced the
      // `DEFAULT` of a column with an expression default (`nextval`, an
      // identity) by `null` before this point — a value bound into `MERGE`
      // fails the identity column (`cannot insert NULL`), where the column
      // has to be left out so the engine generates the key (`UpsertSpec.hs`
      // "INSERTs and UPDATEs rows with SERIAL surrogate primary keys using
      // Prefer: missing=default"). The resolution reads the rows before that
      // substitution.
      const resolutionSource = supportsReturning(database)
        ? written
        : sanitized.map((row) => withMissing(table, row, missing));
      const resolutionRows = resolutionSource.map((row) => {
        if (!Object.values(row).some(isDefaultValue)) return row;
        const values: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(row)) {
          if (!isDefaultValue(value)) {
            defineSafeProperty(values, name, value);
            continue;
          }
          const column = table.columns.find((candidate) => candidate.name === name);
          if (defaultLiteral(column?.defaultValue) !== undefined) {
            defineSafeProperty(values, name, constantDefault(table, name));
          }
        }
        return values;
      });
      const upsert = await upsertRows(ctx, table, resolutionRows, prefer, query.onConflict ?? table.primaryKey, missing);
      insertedKeyTuples = upsert.keys;
      insertedTuples = upsert.tuples;
      conflictTarget = upsert.targets;
      targetTuples = upsert.tuples;
      writtenCount = upsert.written;
      upsertWithoutTargetQuery = upsert.targets.length === 0;
      // A resolution with a conflict target on a PK-less table (`on_conflict=`
      // on a unique column) is read back by that target like any other; only a
      // resolution without one (the payload is the written rows) or one whose
      // engine returned the rows (`RETURNING`) has no read-back.
      if (primaryKeys(table).length === 0 && (upsert.targets.length === 0 || upsert.values.length > 0)) {
        upsertRowsReturned = upsert.values;
      }
      const resolutionCreated: boolean = upsert.created !== undefined ? upsert.created : false;
      upsertCreated = resolutionCreated;
    } else if (supportsReturning(database)) {
      // The keys the rows were written with (or the whole row, on a PK-less
      // table) come back from `RETURNING`, which the count uses too.
      const keys = returningColumns(table);
      const returned = await returningBatch(
        database,
        table,
        written,
        keys,
        ctx.schema,
        // Only PostgreSQL can name no column and still write a default row
        // (`json_to_record`, `fromJsonBodyF`); `returningColumns` is what that
        // statement names.
        prepareEmptyObject(database, table, prepared),
        ctx.maxInsertRows,
      );
      // A composite key needs every column, not only the first.
      insertedTuples = tuplesOf(returned.rows, keys).filter((tuple) => tuple.some((value) => value !== undefined));
      insertedKeyTuples = insertedTuples;
      if (returned.rows.length === 1) locationRow = returned.rows[0];
      // An empty payload writes one row of defaults; on a PK-less table that is
      // the one write `RETURNING` cannot report (`returningBatch` skips it).
      writtenCount = returned.written;
      wroteUnreported = returned.rows.length === 0 && returned.written > 0;
      if (primaryKeys(table).length === 0) returnedRows = returned.rows;
    } else if (primaryKeys(table).length === 0) {
      // No key reads the rows back: the body is empty, but the count is the
      // number of rows the engine wrote.
      await insertStatements(database, table, prepared);
      insertedKeyTuples = [];
      writtenCount = rows.length;
    } else {
      const result = await insertStatements(database, table, prepared);
      const keys = primaryKeys(table);
      // An explicitly keyed row leaves the engine nothing to report: MySQL
      // answers `insertId` 0 for an id the statement named, and a `0` is not a
      // key any row has. The payload carries the key there, so it is what
      // identifies the row to read back (`Key` is taken from the input for an
      // insert that names it).
      const reported = extractKeyTuples(result, keys);
      // MSSQL `OUTPUT` and Oracle `RETURNING` rows carry the payload's own
      // columns, so the key is matched by value when the driver returns the
      // rows in an order other than the payload's. Only rows with a single key
      // can be matched that way; without it the reported order is kept.
      const reportedOrder = matchReportedOrder(reported, written, keys);
      insertedKeyTuples = written.flatMap((row, index) => {
        const engineTuple = reported[reportedOrder[index]!];
        if (keys.length === 1) {
          const fromPayload = row[keys[0]!];
          const engineKey = engineTuple?.[0];
          // `0` only counts as unset when the payload named a key of its own;
          // an auto-increment insert never names one, so its `insertId` stands.
          const reportedUnset = engineKey === 0 && (typeof fromPayload === 'number' || typeof fromPayload === 'string');
          const value = reportedUnset ? fromPayload : (engineKey ?? fromPayload);
          return typeof value === 'string' || typeof value === 'number' ? [[value]] : [];
        }
        const tuple = keys.map((key) => row[key]);
        return tuple.some((value) => value !== undefined) ? [tuple] : [];
      });
      writtenCount = written.length;
      // Engines without `RETURNING` (MySQL/MariaDB, SQL Server, Oracle) report
      // the key per row; the representation is read back by it.
      insertedTuples = insertedKeyTuples;
    }
    // A resolution inserts its `DEFAULT` values with the statement, which
    // `ON CONFLICT` cannot (`fromJsonBodyF` reads them back, the effect of
    // `applyDefs`, `Plan.hs:1150-1151`): the columns it leaves out take their
    // default once its rows exist. A plain insert writes the keyword itself.
    if (columns.length > 0 && prefer.resolution !== null) {
      const identity = primaryKeys(table);
      const filled = await fillPlannedDefaults(
        database,
        table,
        columns.filter((column) => !existingColumns.includes(column)),
        keyFilter(table, insertedTuples, identity),
      );
      if (filled !== null) writtenCount = filled;
    }
  } catch (error) {
    throw translateDbError(error, database.dialect);
  }
  const total = writtenCount ?? insertedTuples.length;
  // `isInsertIfGTZero` (`Response.hs:113-118`): only a `merge-duplicates`
  // upsert that inserted nothing answers `200`; every other insert is `201`,
  // including an empty payload and an `ignore-duplicates` `DO NOTHING` of every
  // row (`UpsertSpec.hs` "succeeds if not a single resource is created"), which
  // `writeResponse` derives from this `false` and the resolution.
  let created = true;
  if (prefer.resolution === 'merge-duplicates') {
    // An empty payload inserts nothing (`UpsertSpec.hs` "succeeds when the
    // payload has no elements" answers `200`); a non-empty one inserts when
    // one of its rows did not match beforehand (`upsertRows`).
    created = rows.length > 0 && upsertCreated;
  }

  // The count of a representation-less write (a `204`, or an insert without
  // `return=representation`) is the number of rows written; when it is unknown
  // the total is left out (`*`, as PostgREST does without the count).
  // A singular request fails on any count but 1, whatever `return=` asks for,
  // so the check runs before the representation is chosen (`MainTx.hs:140-145`).
  assertSingular(prefer, total);
  // PostgREST enforces `max-affected` on inserts too (`MainTx.hs:147-152`).
  assertMaxAffected(affectedLimit(prefer, null), total);
  if (!wantsRepresentation) {
    // A `return=headers-only` insert still names its key in the `Location`,
    // which is the first row of the statement's result set
    // (`locationF`, `SqlFragment.hs:255-266`): the keys it returned travel
    // even though the body is empty. A `return=minimal` insert sends no
    // `Location` (`Response.hs`). The total is `shouldCount`'s
    // (`Preferences.hs:245-247`): an insert reports it only for
    // `count=exact|estimated`, so an insert without `count=` renders `*/*`
    // (`InsertSpec.hs:126-134`).
    return {
      rows: [],
      count: countsInsertTotal(prefer) ? total : null,
      created,
      ...(locationRow !== undefined ? { locationRow } : {}),
    };
  }
  // A resolution that wrote nothing has no rows to return: an empty payload, an
  // `ignore-duplicates` `DO NOTHING` of every row (`succeeds if not a single
  // resource is created`, `UpsertSpec.hs:362-374`), while a `merge-duplicates`
  // row that only updates is read back (`Response.hs:115-123`).
  if (prefer.resolution === 'ignore-duplicates' && total === 0) {
    return { rows: [], count: countsInsertTotal(prefer) ? 0 : null, created };
  }
  if (!upsertWithoutTargetQuery && total === 0) {
    return { rows: [], count: countsInsertTotal(prefer) ? 0 : null, created };
  }

  assertSelectedEmbeds(ctx.schema, table, query.select);
  if (primaryKeys(table).length === 0 && (returnedRows || upsertRowsReturned)) {
    // A PK-less table has no key to read the written rows back by; the rows the
    // statement returned are the representation, shaped by the request's select.
    // No key column can be added for a `PUT`, whose route (`?a=eq.x`) filters
    // the table the response is read from.
    const source = upsertRowsReturned ?? returnedRows ?? [];
    const shaped = source.map((row) => (query.select && query.select.length > 0
      ? shapeSelected(row, query.select, new Set())
      : pickSelected(row, query.select)));
    return { rows: shaped, count: countsInsertTotal(prefer) ? total : null, created };
  }
  // The representation is identified by the whole conflict target (every
  // `on_conflict=` column, or every primary key column): PostgREST merges on
  // the conflict target, so `on_conflict=email` reads by `email`, and a
  // composite key reads by all of its columns.
  const keyColumns = conflictTarget.length > 0 ? conflictTarget : primaryKeys(table);
  // A resolution reads its rows back by the conflict target of the payload; an
  // insert by the keys the engine reported. `$1` is the first row of the
  // insert's result set, so the representation keeps the payload's order
  // (`QueryBuilder.hs:60-82`).
  const tuplesByIdentity = targetTuples && targetTuples.length > 0 ? targetTuples : insertedTuples;
  const keyFilters = keyFilter(table, tuplesByIdentity, keyColumns);
  if (!keyFilters) {
    return { rows: [], count: 0, created };
  }
  const embeds = (query.select ?? []).some((node) => node.kind !== 'column');
  if (embeds) {
    // A select that embeds a resource cannot read its representation from the
    // statement's result set: it is read back by the keys the statement wrote,
    // keeping the request's `select`, its embed filters and its `order=`
    // (`UpsertSpec.hs` "works with batch upserts and embedded resource").
    const read = await readReturnedRows(
      ctx,
      table,
      query,
      insertedKeyTuples.length > 0 ? insertedKeyTuples : tuplesByIdentity.map((tuple) => [tuple[0]]),
      { count: prefer.count ?? undefined },
    );
    return { rows: read.rows, count: read.count, created };
  }
  const identity = new Map<string, number>();
  tuplesByIdentity.forEach((tuple, index) => {
    const key = JSON.stringify(tuple.map((value) => String(value)));
    if (!identity.has(key)) identity.set(key, index);
  });
  const selected = await executeRead(
    database,
    ctx.schema,
    table.name,
    { ...query, filters: null, orders: [] },
    {
      filters: keyFilters,
      // Only the rows written are returned; the request's paging does not apply.
      orders: [],
      count: prefer.count ?? undefined,
      // The representation is filtered by the conflict target, which the
      // request need not select.
      ...(keyColumns.length > 0 ? { extraColumns: keyColumns } : {}),
    },
  );

  // The rows come back in the payload's order: the order of the insert's
  // result set (`locationF` reads its first row).
  const ordered = prefer.resolution ? [...selected.rows].sort((left, right) => {
    const rank = (row: Record<string, unknown>): number => {
      const tuple = tuplesByIdentity.find((candidate) => keyColumns.every((column, index) => String(candidate[index]) === String(valueOf(row, column))));
      const key = JSON.stringify((tuple ?? keyColumns.map((column) => valueOf(row, column))).map((value) => String(value)));
      return identity.get(key) ?? identity.size;
    };
    return rank(left) - rank(right);
  }) : selected.rows;
  selected.rows.splice(0, selected.rows.length, ...ordered);
  // The `Location` names the created row, which PostgREST takes from the payload
  // (`locationF` reads the first row of the inserted CTE): a single-row request
  // whose select omits the key still gets one.
  const replaces = prefer.resolution === 'merge-duplicates' && (query.onConflict?.length ?? 0) > 0;
  // The read-back is the representation whenever it returned the rows: it
  // carries the columns the payload only named as `DEFAULT` (`?columns=`) and
  // the values the engine computed. The payload is the fallback for a select
  // that leaves the key out (`locationF`) or a read that found nothing.
  if (keyColumns.length === 0 || replaces || selected.rows.length > 0) {
    return { rows: selected.rows, count: selected.count, created };
  }
  if (selected.count === 0 && selected.rows.length === 0) {
    // A read-back that found nothing has no count either.
    return { rows: [], count: null, created };
  }
  // The payload of a multi-row insert names no single row.
  const row = written.length === 1 && rowCovers(written[0]!, keyColumns) ? written[0]! : null;
  if (!row) return { rows: selected.rows, count: selected.count, created };
  // The payload was sent as a JS value (`Date`, `Buffer`, …), so its values are
  // rendered from their text like the columns of a read.
  const serialized: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    // A `?columns=` column the row leaves out is the `DEFAULT` keyword, not a
    // value: its representation comes from the read-back row.
    if (isDefaultValue(value)) continue;
    const column = table.columns.find((candidate) => candidate.name === name);
    defineSafeProperty(serialized, name, serializeValue(column, value));
  }
  return { rows: [serialized], count: selected.count, created };
}

/**
 * The explicit write columns of a statement: the `?columns=` list when the
 * request gave one (`pRequestColumns`), the payload's keys otherwise. The order
 * follows the request.
 */
function statementColumns(list: string[], rows: Record<string, unknown>[]): string[] {
  const present = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) present.add(key);
  const named = list.filter((key) => present.has(key));
  const rest = rows.flatMap((row) => Object.keys(row)).filter((key) => !list.includes(key));
  return [...named, ...new Set(rest)];
}

/**
 * `Prefer: missing=default` with `?columns=`: the columns of the list a row of
 * the payload leaves out take their column default (`applyDefaults`,
 * `Plan.hs:1150-1151`, `fromJsonBodyF`'s `defsJsonb`, `Query/SqlFragment.hs:341-352`).
 * The default is the column's own default, a domain's default (the type is
 * resolved through `search_path`, `public` first as the spec connection runs),
 * or `NULL`. The payload rows are not extended (their keys stay the payload's);
 * the statement lists the columns instead (`fillPlannedDefaults`).
 */
function withPlannedDefaults(
  table: TableMeta,
  query: QueryAST,
  patch: Record<string, unknown>,
  prefer: PreferOptions,
  dialect?: Dialect,
): Record<string, unknown> {
  const values = sanitizeWriteValues(table, patch, dialect);
  if (!query.columns?.length || prefer.missing !== 'default') return values;
  const filled = { ...values };
  for (const column of table.columns) {
    if (!query.columns.includes(column.name) || Object.hasOwn(filled, column.name)) continue;
    defineSafeProperty(filled, column.name, plannedDefault(column));
  }
  return filled;
}

/**
 * A column default that is an expression (`now()`, `nextval(…)`) rather than a
 * constant. It cannot be bound as a value, so it is written into the statement
 * as SQL — the same way `UNBOUND_DEFAULT` becomes the `DEFAULT` keyword.
 *
 * The expression is server-created: `expressionDefaults` holds every instance
 * `plannedDefault` produced, so a client-supplied object of the same shape
 * (`{"sql":"pg_sleep(10)"}` in a JSON body) is never mistaken for one and is
 * always bound (or JSON-encoded) as a value instead.
 */
class ExpressionDefault {
  constructor(readonly sql: string) {}
}

const expressionDefaults = new WeakSet<ExpressionDefault>();

/** `true` when `value` is a server-created expression default, not client input. */
function isExpressionDefault(value: unknown): value is ExpressionDefault {
  return typeof value === 'object' && value !== null && expressionDefaults.has(value as ExpressionDefault);
}

/** The SQL of a server-created expression default, or `null` for any other value. */
export function expressionDefaultSql(value: unknown): string | null {
  return isExpressionDefault(value) ? value.sql : null;
}

/** The default a missing column takes (`NULL` when it declares none). */
export function plannedDefault(column: TableMeta['columns'][number]): unknown {
  const declared = column.defaultValue;
  if (declared === null || declared === undefined) return null;
  // A default that is no literal (`now()`, `nextval(…)`) is written as SQL. The
  // engine shows it with its typecasts (`'Default'::character varying`), which
  // PostgreSQL does not read back as a `SET` value, so the casts are dropped
  // (`Query/SqlFragment.hs:107-112` `pgFmtColumnDefaultValue`'s `removePgTypeCasts`).
  const text = String(declared).trim().replace(/::(?:\w+\.)?\w+(?:\s+varying)?(?:\[\])?/g, '');
  const literal = defaultLiteral(text);
  if (literal !== undefined) return literal;
  const expression = new ExpressionDefault(text);
  expressionDefaults.add(expression);
  return expression;
}

/**
 * Writes the columns of a `?columns=` list the payload leaves out with their
 * default, in one statement of its own rather than one per row (`INSERT INTO t
 * (id) SELECT 窶ｦ DEFAULT`, the effect of `fromJsonBodyF`'s `defsJsonb`,
 * `Query/SqlFragment.hs:341-352`): the insert lists the payload's columns and
 * `keyFilters` names the rows it wrote, which this `UPDATE` fills. `NULL` when
 * nothing is left out.
 */
async function fillPlannedDefaults(
  database: DatabaseClient,
  table: TableMeta,
  columns: string[],
  keyFilters: FilterNode | null,
): Promise<number | null> {
  if (!keyFilters) return null;
  const values: Record<string, unknown> = {};
  for (const name of columns) {
    const column = table.columns.find((candidate) => candidate.name === name);
    if (!column) continue;
    const value = plannedDefault(column);
    if (isExpressionDefault(value)) {
      throw new Error('expression defaults are not supported by fillPlannedDefaults');
    }
    defineSafeProperty(values, column.name, value);
  }
  if (Object.keys(values).length === 0) return null;
  const qb = database.knex(table.name).update(values);
  applyFilters(qb, keyFilters, tableFilterOptions(database, table));
  return Number(await qb) || 0;
}

/**
 * Narrows a returned row to the columns the request selects (a star, or no
 * select, keeps every column). A write has no paging, no embed and no filter
 * to apply: only the column list matters.
 */
function pickSelected(row: Record<string, unknown>, select: SelectNode[] | undefined): Record<string, unknown> {
  if (!select || select.length === 0) return row;
  const names = new Set<string>();
  for (const node of select) {
    if (node.kind !== 'column') return row;
    if (node.column === '*') return row;
    names.add(node.column);
  }
  if (names.size === 0) return row;
  const shaped: Record<string, unknown> = {};
  for (const name of names) {
    const value = valueOf(row, name);
    if (value !== undefined) defineSafeProperty(shaped, name, value);
  }
  return shaped;
}

/** `true` when `row` carries a value for every named column. */
function rowCovers(row: Record<string, unknown>, columns: string[]): boolean {
  return columns.every((column) => valueOf(row, column) !== undefined);
}

/**
 * Upsert for `Prefer: resolution=merge-duplicates|ignore-duplicates`.
 *
 * The conflict target is `?on_conflict=` (or the primary key). `ON CONFLICT` is
 * used on PostgreSQL, CockroachDB and SQLite; MySQL/MariaDB get
 * `ON DUPLICATE KEY UPDATE` / `INSERT IGNORE`; MSSQL and Oracle get `MERGE`.
 *
 * Returns what the resolution wrote (see `UpsertWritten`), and whether the
 * request created a row (`created` is `false` when a `merge-duplicates` row
 * updated an existing one).
 */
async function upsertRows(
  ctx: WriteContext,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  onConflict: string[] | undefined,
  missing: 'default' | 'null' | 'ignore',
): Promise<UpsertWritten & { created: boolean }> {
  const { database } = ctx;
  // An empty payload creates nothing; the response is the (empty) result of
  // the resolution's read (`UpsertSpec.hs` "succeeds when the payload has no
  // elements").
  if (rows.length === 0) return { targets: [], keys: [], tuples: [], values: [], written: 0, created: false };
  const targets = upsertTargets(database, table, onConflict, Object.keys(rows[0]!));
  // `upsertTargets` drops a target column a row omits (the clause matches on
  // the values it has), but a row can only be found again by its whole key: the
  // targets used to look rows up are the requested ones, when every row carries
  // them (`QueryBuilder.hs:644-668` builds the clause from `onConflict`).
  const shared = rows.reduce<string[]>(
    (common, row) => common.filter((name) => Object.prototype.hasOwnProperty.call(row, name)),
    Object.keys(rows[0]!),
  );
  const requested = onConflict ?? table.primaryKey;
  const resolved = requested.length > 0 && requested.every((key) => shared.includes(key))
    ? requested
    : targets;
  targets.splice(0, targets.length, ...resolved);
  // Without a key to conflict on there is nothing to resolve: the request is a
  // plain insert that ignores the preference (`UpsertSpec.hs` "succeeds and
  // ignores the Prefer: resolution header ... if the table has no PK").
  if (targets.length === 0) return upsertWithoutTarget(ctx, table, rows);

  // PostgREST answers `201` for a create and `200` for an update
  // (`Response.hs:115-123`), which is decided by whether the conflict target
  // matched a stored row *before* the statement ran: asking afterwards sees the
  // row the resolution just wrote. The targets are probed first, on the same
  // transaction, so the two cannot straddle a concurrent write either.
  const absent = rows.length;
  const existing = await probeTargets(prefer, database, table, rows, targets, missing);
  const stored = existing === null ? null : existing.filter(Boolean).length;
  const result = await (async () => {
    switch (specFor(database.dialect).family) {
      case 'postgres':
      case 'sqlite':
        return upsertWithOnConflictChunked(database, table, rows, prefer, targets, missing, ctx.maxInsertRows);
      case 'mysql':
        return upsertWithMysql(database, table, rows, prefer, targets, missing);
      default:
        return upsertWithMerge(database, table, rows, prefer, targets, missing, existing);
    }
  })();
  const answer: UpsertWritten & { created: boolean } = { ...result } as UpsertWritten & { created: boolean };
  // Without a preference every row is an insert; with one, a create is a row
  // the targets did not match beforehand.
  answer.created = prefer.resolution === null ? result.written > 0 : decideCreated(prefer, result.written, absent - (stored ?? 0));
  return answer;
}

/**
 * Which rows a resolution finds stored before it runs (one flag per payload
 * row), or `null` when the targets cannot be compared (a `missing=null` row set
 * `NULL`, which a unique index never matches).
 */
async function probeTargets(
  prefer: PreferOptions,
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  targets: string[],
  missing: Missing,
): Promise<boolean[] | null> {
  if (prefer.resolution === null) return null;
  return targetsExisting(database, table, rows, targets, missing);
}

/** PostgREST answers `201` for a create and `200` for an update. */
function decideCreated(prefer: PreferOptions, written: number, absent: number): boolean {
  if (prefer.resolution === null) return written > 0;
  return absent > 0;
}

/**
 * `shouldCount` (`Preferences.hs:245-247`) for an insert: only `count=exact` and
 * `count=estimated` report a total (`Response.hs:108-113`), unlike an update or
 * delete, whose `Content-Range` always names the rows it matched
 * (`Response.hs:132,168`). `count=planned` is not a `202` total for a write:
 * `Query.hs:63` only explains a read.
 */
function countsInsertTotal(prefer: PreferOptions): boolean {
  return prefer.count === 'exact' || prefer.count === 'estimated';
}

/**
 * A `resolution=` insert on a table with no key to conflict on: PostgREST plans
 * it as a plain insert (`Plan.hs` `confCols` is empty, and the `ON CONFLICT`
 * clause is then left out, `QueryBuilder.hs:644-668`), so every row is created.
 */
async function upsertWithoutTarget(
  ctx: WriteContext,
  table: TableMeta,
  rows: Record<string, unknown>[],
): Promise<UpsertWritten & { created: boolean }> {
  const { database } = ctx;
  const keys = primaryKeys(table);
  if (!capabilitiesOf(database.dialect).insertReturning) {
    // No `RETURNING` (Oracle's `returning … into` names one key, not the whole
    // row): a PK-less table's written rows are the payload itself (no key reads
    // them back). Oracle spells an unquoted column upper-case in its catalogue,
    // and the response names it the way a request does (lower-case).
    await insertStatements(database, table, rows);
    const named = specFor(database.dialect).family === 'oracle'
      ? rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) =>
          [/^[A-Za-z_][A-Za-z0-9_$]*$/.test(key) ? key.toLowerCase() : key, value])))
      : rows;
    return { targets: [], keys: [], tuples: [], values: named, written: rows.length, created: rows.length > 0 };
  }
  if (capabilitiesOf(database.dialect).outputInserted) {
    const result = await database.knex(table.name).insert(rows.length === 1 ? rows[0]! : rows).returning('*');
    const insertedRows = (Array.isArray(result) ? result : [result]) as Record<string, unknown>[];
    return { targets: [], keys: [], tuples: [], values: insertedRows, written: insertedRows.length, created: insertedRows.length > 0 };
  }
  const returned = await returningBatch(database, table, rows, returningColumns(table), ctx.schema, undefined, ctx.maxInsertRows);
  const insertedRows = returned.rows;
  return {
    targets: [],
    keys: keys.length > 0 ? extractKeyTuples(insertedRows, keys) : [],
    tuples: [],
    values: insertedRows,
    written: returned.written,
    created: returned.written > 0,
  };
}

/**
 * Which rows of an upsert exist now (the match the engine resolves the conflict
 * with), one flag per payload row. `null` when the target values cannot be
 * compared (a `missing=null` row set `NULL`, which a unique index never
 * matches).
 */
async function targetsExisting(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  targets: string[],
  missing: Missing,
): Promise<boolean[] | null> {
  const existing: boolean[] = [];
  for (const row of rows) {
    const values = targets.map((target) => row[target]);
    // A row without a target value matches nothing: a `missing=default` row
    // leaves its key to the engine (a generated key never conflicts — see
    // `upsertWithMerge`) and a `missing=null` row sets `NULL`, which a unique
    // index never matches. The other rows are still probed.
    if (values.some((value) => value === undefined || value === null)) {
      existing.push(false);
      continue;
    }
    const where = targets.map((target) => [wrap(database, target), ' = ?'].join('')).join(' and ');
    const probe = database.knex(table.name).whereRaw(where, values as never).count<Array<Record<string, unknown>>>({ cnt: '*' });
    // Knex types the non-`pg` drivers' result as one aggregate row, while
    // SQLite really answers a list of them.
    const found = (await probe) as unknown;
    const first = Array.isArray(found) ? (found as Array<Record<string, unknown>>)[0] : (found as Record<string, unknown>);
    const count = first ? (caseInsensitiveKeys(first) as { cnt?: number | string }) : undefined;
    existing.push(Number(count?.cnt ?? 0) > 0);
  }
  return existing;
}

/**
 * Columns that identify an existing row. `on_conflict` is validated against the
 * table like any other column (`PGRST204`), and only columns that every row
 * carries can be used to look the rows back up afterwards.
 */
export function upsertTargets(
  database: DatabaseClient,
  table: TableMeta,
  onConflict: string[] | undefined,
  columns: string[],
): string[] {
  // Oracle reports every unquoted name upper-case (`ID`), SQL Server follows its
  // collation and MySQL's `lower_case_table_names` folds too, so the request's
  // `?on_conflict=id` has to be matched the way the engine compares identifiers.
  // A case-sensitive engine (`postgres`) keeps the exact match.
  const fold = capabilitiesOf(database.dialect).caseInsensitiveNames ? (name: string): string => name.toLowerCase() : (name: string): string => name;
  const known = new Map(table.columns.map((column) => [fold(column.name), column.name]));
  const requested = onConflict && onConflict.length > 0 ? onConflict : primaryKeys(table);
  const targets: string[] = [];
  for (const column of requested) {
    const actual = known.get(fold(column));
    if (actual === undefined) {
      // PostgREST lets the engine reject the unknown conflict target (`42703`).
      throw new AnygrestError(
        400,
        '42703',
        `column "${assertIdentifier(column)}" does not exist`,
      );
    }
    // The catalogue's spelling is what the statement and the re-read use.
    if (columns.some((written) => fold(written) === fold(column))) targets.push(actual);
  }
  return targets;
}

/**
 * Applies `Prefer: missing=` to a row: `default` leaves the omitted columns to
 * their table default (PostgREST sends only the payload's keys), `null` sets
 * them to `NULL`, and `ignore` is handled by `alignColumns`.
 */
function withMissing(
  table: TableMeta,
  row: Record<string, unknown>,
  missing: Missing,
): Record<string, unknown> {
  if (missing === 'default') return row;
  if (missing === 'ignore') return row;
  const filled = { ...row };
  for (const column of table.columns) {
    if (filled[column.name] !== undefined) continue;
    // Neither a generated key nor a column with a default is written as `NULL`
    // (the default still applies, like PostgREST's insert does).
    if (column.isGenerated) continue;
    if (missing === 'null' && column.defaultValue !== null && column.defaultValue !== undefined) continue;
    defineSafeProperty(filled, column.name, null);
  }
  return filled;
}

/** A literal default (`0`, `'x'`), or `undefined` for an expression or none. */
export function defaultLiteral(value: unknown): string | number | boolean | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const text = String(value).trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^(?:true|false)$/i.test(text)) return /^true$/i.test(text);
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
): Promise<UpsertWritten> {
  const name = wrap(database, table.name);
  const keys = returningColumns(table);
  const sqlite = specFor(database.dialect).family === 'sqlite';
  // `sqlite3` treats a one-column `RETURNING` as the affected-row count and
  // never passes the old value back, so the upsert targets are asked for too
  // and the key of a matched row is read from them.
  const returningColumnsForUpsert = [...new Set([...keys, ...targets])];
  const returning = (sqlite ? returningColumnsForUpsert : keys)
    .map((key) => wrap(database, key))
    .join(', ');
  const conflict = targets.map((target) => wrap(database, target)).join(', ');
  const action = prefer.resolution === 'ignore-duplicates' ? 'do nothing' : 'do update set';
  // The `insert` arm filters by its primary key (`QueryBuilder.hs:645-668`), so
  // a `do nothing` row is only written when it holds the row's own key: a batch
  // may carry the next free key while the row it means already exists.
  const keyColumns = primaryKeys(table);
  const needsKeyFilter = action === 'do nothing'
    && !sqlite
    && keyColumns.length > 0
    && !keyColumns.some((key) => targets.includes(key));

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
      // A row made only of conflict columns still updates them with themselves
      // (`QueryBuilder.hs:154` names every written column, `pgrst_body`'s
      // included): a self-assignment marks the row written, so `RETURNING`
      // reports it and the create is counted, unlike `DO NOTHING` which would
      // drop it (`UpsertSpec.hs` "succeeds if the table has only PK cols and
      // no other cols" reads every payload row back and answers `201`).
      if (assignments.length === 0) {
        assignments.push(...[...new Set(targets)].map((target) => {
          const column = wrap(database, target);
          return `${column} = excluded.${column}`;
        }));
      }
      statement += ` ${assignments.join(', ')}`;
    }
    const binds = entry.map(([, value]) => value);
    if (needsKeyFilter) {
      const present = keyColumns.filter((key) => row[key] !== undefined);
      if (present.length > 0) {
        const matches = present.map((key) => `${wrap(database, key)} = anygrest_existing.${wrap(database, key)}`);
        statement += ` where exists (select 1 from ${name} anygrest_existing where ${matches.join(' and ')})`;
      }
    }
    statement += ` returning ${returning}`;
    return { sql: statement, binds };
  }).then(async (results): Promise<UpsertWritten> => {
    if (results.length === 0) return { targets, keys: [], tuples: [], values: [], written: 0 };
    const returned = results.flatMap((result) => unwrapReturning(result));
    if (sqlite) {
      // SQLite runs one statement per row, so its results are in payload order:
      // a `DO NOTHING` statement returns no row for a skipped one, which is how
      // a skipped row is told apart from a written one.
      const written = results.reduce<number>((count, result) => count + (unwrapReturning(result).length > 0 ? 1 : 0), 0);
      const tuples = returned.length > 0 ? tuplesOf(returned, targets) : tuplesOf(rows, targets);
      return { targets, keys: extractKeyTuples(returned, returningColumnsForUpsert), tuples, values: returned, written };
    }
    // A `DO NOTHING` row reports nothing, so the rows `RETURNING` did report are
    // the ones the statement inserted (`affected_rows_f`,
    // `QueryBuilder.hs:143-153`): the representation is built from them alone
    // (`UpsertSpec.hs:216-231`).
    if (action === 'do nothing') {
      return { targets, keys: extractKeyTuples(returned, keys), tuples: tuplesOf(returned, targets), values: returned, written: returned.length };
    }
    // `MERGE` engines return nothing; the rows are then read back by their
    // conflict target, and every payload row is assumed written.
    if (returned.length === 0) {
      return { targets, keys: [], tuples: tuplesOf(rows, targets), values: [], written: rows.length };
    }
    const written = returned.length > 0 ? returned.length : rows.length;
    return { targets, keys: extractKeyTuples(returned, keys), tuples: tuplesOf(returned, targets), values: returned, written };
  });
}

/**
 * `upsertWithOnConflict` for a batch larger than one statement may carry (see
 * `WriteContext.maxInsertRows`): the rows are written in consecutive chunks,
 * each chunk as its own `ON CONFLICT` statement inside the same transaction.
 * Every chunk reports its own rows, so the counts and the returned rows are
 * summed in payload order.
 */
async function upsertWithOnConflictChunked(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  targets: string[],
  missing: Missing,
  maxRows: number | undefined,
): Promise<UpsertWritten> {
  const total: UpsertWritten = { targets, keys: [], tuples: [], values: [], written: 0 };
  for (const chunk of statementChunks(rows, (row) => Object.keys(row).length, maxRows)) {
    const part = await upsertWithOnConflict(database, table, chunk, prefer, targets, missing);
    total.keys.push(...part.keys);
    total.tuples.push(...part.tuples);
    total.values.push(...part.values);
    total.written += part.written;
  }
  return total;
}

function upsertWithMysql(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  targets: string[],
  missing: Missing,
): Promise<UpsertWritten> {
  const name = wrap(database, table.name);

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
  }).then(async (results): Promise<UpsertWritten> => {
    if (results.length === 0) return { targets, keys: [], tuples: [], values: [], written: 0 };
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
    // Neither MySQL nor MariaDB returns a row: the representation is read back
    // by the conflict target, of the rows the engine reported written (a
    // skipped `insert ignore` row is still read back, as it stands). A row
    // that leaves its key to the engine (`missing=default` omits a serial or
    // identity column) has no target value to read back by: the statement
    // reports the key it generated as `insertId` (`UpsertSpec.hs` "INSERTs and
    // UPDATEs rows with SERIAL surrogate primary keys using Prefer:
    // missing=default").
    const insertIds = results.map((result) => {
      const first = Array.isArray(result) ? (result as unknown[])[0] : result;
      const row = Array.isArray(first) ? (first as unknown[])[0] : first;
      return Number((row as { insertId?: unknown } | undefined)?.insertId ?? 0);
    });
    const tuples = rows.map((row, index) => {
      const tuple = targets.map((target) => valueOf(row, target));
      if (tuple.every((value) => value !== undefined && value !== null)) return tuple;
      const generated = insertIds[index] ?? 0;
      return targets.length === 1 && generated > 0 ? [generated] : tuple;
    });
    const writtenTuples = tuples.filter((_, index) => counts[index]! > 0);
    // Only the rows the engine wrote are read back by their primary key; a
    // skipped `insert ignore` row (or a row whose key the engine generated and
    // did not report) is read back by its conflict target instead.
    const keys: unknown[][] = [];
    for (let index = 0; index < rows.length; index += 1) {
      if (counts[index]! <= 0) continue;
      const row = rows[index]!;
      const tuple = table.primaryKey.map((key) => valueOf(row, key));
      if (tuple.length === 1 && tuple[0] === undefined && targets.length === 1 && (insertIds[index] ?? 0) > 0) {
        // A generated primary key the payload omitted is reported as `insertId`.
        keys.push([insertIds[index]]);
        continue;
      }
      if (tuple.length > 0 && tuple.every((value) => value !== undefined && value !== null)) {
        keys.push(tuple);
        continue;
      }
      // A row the engine updated rather than inserted reports no `insertId` and
      // has no primary key in the payload: its conflict target still finds it.
      const fallback = tuples[index]!;
      if (fallback.length > 0 && fallback.every((value) => value !== undefined && value !== null)) keys.push(fallback);
    }
    return {
      targets,
      keys,
      tuples: writtenTuples.length > 0 ? writtenTuples : tuples,
      values: [],
      written: written.length,
    };
  });
}

function upsertWithMerge(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  prefer: PreferOptions,
  targets: string[],
  missing: Missing,
  existing: boolean[] | null,
): Promise<UpsertWritten> {
  const name = wrap(database, table.name);
  // A row that omits a target column (`missing=default` leaves a generated
  // key to the engine) can match no stored row — a NULL key never conflicts —
  // so it is a plain insert. `MERGE` reports no key on either engine, so the
  // plain insert is the one statement that does (`RETURNING`/`OUTPUT`, and
  // Oracle's `returning … into` inside the PL/SQL block).
  const omitsTarget = (row: Record<string, unknown>): boolean =>
    targets.some((target) => valueOf(row, target) === undefined);
  const mergeRows = rows.filter((row) => !omitsTarget(row));
  const insertOnly = rows.filter(omitsTarget);

  return runPerRow(database, mergeRows, (row) => {
    const entry = Object.entries(row);
    const generated = table.columns.find((column) => column.isGenerated)?.name;
    // MSSQL cannot write an `IDENTITY` column. The key still identifies the
    // row (it is matched and re-read), but it is only inserted for a new row.
    const writeKey = !(specFor(database.dialect).family === 'mssql' && generated && entry.some(([key]) => key === generated));
    const source = writeKey ? entry : entry.filter(([key]) => key !== generated);
    const columns = entry.map(([key]) => wrap(database, key)).join(', ');
    const values = entry.map(() => '?').join(', ');
    const updates = source.filter(([key]) => !targets.includes(key));
    // A row that leaves its key to the engine (`missing=default` omits an
    // identity column) carries no target value to match: the source has no
    // such column, and the row is an insert that matches nothing — the
    // `ON CONFLICT` rule of a NULL key (`UpsertSpec.hs` "INSERTs and UPDATEs
    // rows with SERIAL surrogate primary keys using Prefer: missing=default").
    const match = targets
      .map((target) => (entry.some(([key]) => key === target)
        ? `target.${wrap(database, target)} = source.${wrap(database, target)}`
        : '1 = 0'))
      .join(' and ');
    // `MERGE` rejects an empty `WHEN MATCHED THEN`, and Oracle refuses to
    // update a column its `ON` clause references (`ORA-38104`), so a payload
    // carrying only the key columns (or an ignore-duplicates resolution) omits
    // the matched branch: an existing row is left as it stands.
    const assigned = updates.length > 0 && prefer.resolution !== 'ignore-duplicates'
      ? updates.map(([key]) => key)
      : [];
    const matched = assigned.length === 0
      ? ''
      : `when matched then update set ${assigned
          .map((key) => {
            const column = wrap(database, key);
            return `target.${column} = source.${column}`;
          })
          .join(', ')} `;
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
    const sourceAlias = specFor(database.dialect).family === 'oracle'
      ? `(select ${entry.map(([key], index) => `? as ${wrap(database, key)}`).join(', ')} from dual) source`
      : `(values (${values})) as source (${columns})`;
    // Oracle requires the condition to be parenthesized.
    const condition = specFor(database.dialect).family === 'oracle' ? `on (${match})` : `on ${match}`;
    // `MERGE` cannot return values on MSSQL, so the keys are re-read afterwards.
    return {
      sql:
        `merge into ${name}${specFor(database.dialect).family === 'oracle' ? ' target' : ' as target'} using ${sourceAlias} ${condition} ` +
        `${matched}when not matched then insert (${writeColumns}) values (${writeValues})` +
        // MSSQL requires the statement to end with a semicolon.
        (specFor(database.dialect).family === 'mssql' ? ';' : ''),
      binds: rowBinds,
    };
  }).then(async (written): Promise<UpsertWritten> => {
    // The keys of the plainly inserted rows (one key tuple per row, in the
    // payload order of `insertOnly`), paired back to the payload rows below.
    const generated: unknown[][] = [];
    if (insertOnly.length > 0) {
      if (specFor(database.dialect).family === 'oracle') {
        const inserted = (await oracleInserts(database, table, insertOnly, targets)) as Record<string, unknown>[];
        const key = targets[0]!;
        for (const row of inserted) generated.push([valueOf(row, key)]);
      } else {
        for (const row of insertOnly) {
          const result = await database.knex(table.name).insert(row).returning(targets);
          const rowsBack = Array.isArray(result) ? result : [result];
          const first = rowsBack[0] as Record<string, unknown> | undefined;
          generated.push(targets.map((target) => valueOf(first ?? {}, target)));
        }
      }
    }
    // `MERGE` reports no row: an `ignore-duplicates` row the conflict matched
    // was skipped (the matched branch is omitted), which the targets say
    // before the statement runs; every other payload row was written.
    const tuples: unknown[][] = [];
    const keys: unknown[][] = [];
    let insertedIndex = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      if (omitsTarget(row)) {
        const tuple = generated[insertedIndex] ?? [];
        tuples.push(tuple);
        keys.push(table.primaryKey.map((key) => { const value = valueOf(row, key); return value !== undefined ? value : tuple[targets.indexOf(key)]; }));
        insertedIndex += 1;
        continue;
      }
      if (prefer.resolution === 'ignore-duplicates' && existing !== null && existing[index] === true) continue;
      tuples.push(targets.map((target) => valueOf(row, target)));
      keys.push(table.primaryKey.map((key) => valueOf(row, key)));
    }
    const writtenRows = prefer.resolution === 'ignore-duplicates' && existing !== null
      ? rows.filter((_, index) => existing[index] !== true)
      : rows;
    return {
      targets,
      keys,
      tuples,
      values: [],
      written: written.length === 0 && insertOnly.length === 0 ? 0 : writtenRows.length,
    };
  });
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
  // The columns the payload named (`insertColumns`); a patch that names none is
  // PostgREST's `null uCols`.
  patchColumns: string[] = Object.keys(patch),
): Promise<MutationResult> {
  assertWritable(table, 'update', allowOf(ctx, table));
  const { database } = ctx;
  const columns = table.columns.map((column) => column.name);
  // `?columns=` with `Prefer: missing=default` applies the defaults of the
  // named columns the payload leaves out (`applyDefs`, `Plan.hs:1150-1151`);
  // they join the SET clause with their own default value.
  const values = withPlannedDefaults(table, query, patch, prefer, database.dialect);
  // A domain column with a `json -> <domain>` representation is parsed by that
  // function on the payload's JSON, exactly as an insert's payload is
  // (`withJsonParse` + `fromJsonBodyF`, `Plan.hs:374-386`,
  // `Query/SqlFragment.hs:342-360`), so the statement reads the parsed values
  // from `json_to_record` rather than binding them (`UpdateSpec.hs` "Data
  // representations" sends `"#221100"` for `color`).
  //
  // The parsed columns are read before `?columns=` narrows the ones to write: a
  // column it leaves out is still formatted in the representation (`Plan.hs`
  // `withOutputFormat`), and one it omits from the payload is not "enterable"
  // while the one it receives parses the text form (`UpdateSpec.hs` "ignores
  // json keys not included in ?columns" gets `"#000100"` for `label_color` and
  // `"#000080"` for the computed `dark_color`).
  const loaders = jsonLoaders(ctx.schema, table, Object.keys(values), (identifier) => wrap(database, identifier));
  // No columns is no statement: PostgREST selects the (empty) result set from
  // the table instead, answering `204` (or an empty `return=representation`
  // body) with the count of the rows the request matched
  // (`QueryBuilder.hs:679-694`).
  if (patchColumns.length === 0) {
    return updateWithoutColumns(ctx, table, query, prefer);
  }

  const filterColumns = new Set(columns);
  const filters = filterForEntity(query.filters, filterColumns);
  const keys = primaryKeys(table);
  const wantsRepresentation = prefer.returnRepresentation;
  const selectionOptions = tableFilterOptions(database, table);

  try {
    const selection = needsRowSelection(database, table, query)
      ? await selectMutationRows(database, table, filters, query)
      : null;
    if (needsRowSelection(database, table, query) && selection === null) {
      throw unsupportedBound();
    }
    const predicate = selection ? selectionPredicate(database, selection) : null;
    if (ctx.explain !== undefined) {
      const qb = database.knex(table.name).update(values);
      applyFilters(qb, filters, selectionOptions);
      whereSelection(qb, predicate);
      const compiled = qb.toSQL();
      ctx.lastExplain = await ctx.explain({ sql: compiled.sql, bindings: compiled.bindings as readonly unknown[] });
      return { rows: [], count: null };
    }
    assertMaxAffected(affectedLimit(prefer, preferHeader), selection ? selection.rows.length : await countMatching(ctx, table, filters, predicate));

    if (wantsRepresentation && supportsReturning(database)) {
      const qb = database.knex(table.name);
      applyFilters(qb, filters, loaders === null ? selectionOptions : { ...selectionOptions, prefix: UPDATE_ALIAS });
      whereSelection(qb, predicate, loaders === null ? undefined : UPDATE_ALIAS);
      // The rows the filter matched before the statement. UPDATE writes the ones
      // that also satisfy the payload (`fromJsonBodyF`, `QueryBuilder.hs:162-180`,
      // re-selects the CTE), so a matched row it leaves out is a row the
      // statement's result set drops, and the total is 0 rather than its size.
      const matched = selection ? selection.rows.length : await countMatching(ctx, table, filters, predicate);
      const result = await returningUpdate(
        database,
        qb,
        values,
        columns.length > 0 ? columns : ['*'],
        loaders,
        ctx.schema.schema,
        table.name,
        table,
        ctx.schema,
      );
      // `RETURNING` reads the columns as text (see `applyPostgresTextParsers`),
      // so the values are converted like a read's before they are rendered.
      for (const row of result) serializeWrittenRow(database, table, row);
      // `RETURNING` cannot join the embeds, so a select that names a relation
      // is always served from a read-back of the updated rows, like a select
      // naming a column `RETURNING` did not project.
      assertSelectedEmbeds(ctx.schema, table, query.select);
      const selected = result.map((row) => shapeSelected(row, query.select, new Set()));
      const keyColumns = primaryKeys(table);
      // `RETURNING` only reports the patched columns and the filters; a select
      // naming others is read back by primary key, exactly like the engines
      // without `RETURNING` do.
      const projected = new Set(selected.flatMap((row) => Object.keys(row)));
      const wantsWholeRow = selectedColumns(query.select).length === 0;
      const wantsEmbed = (query.select ?? []).some((node) => node.kind !== 'column');
      const complete = wantsWholeRow
        || (!wantsEmbed && selectedColumns(query.select).every((node) => projected.has(node.alias || node.column)));
      const count = result.length < matched ? 0 : result.length;
      // A singular request fails on any count but 1, before the row is turned
      // into a representation (`MainTx.hs:140-145`).
      assertSingular(prefer, count);
      // `Content-Range` only reports the total when `count=` was asked for
      // (`Response.hs:130-131` `shouldCount`); the count itself still bounds the
      // singular check and names the rows it wrote.
      // `order=` is honoured by the read plan, which `mainWrite` applies to the
      // rows the mutation returned (`WITH source AS (UPDATE ... RETURNING)
      // SELECT ... FROM source`). `RETURNING` itself yields them in whatever
      // order the statement happened to write them, so an ordered request is
      // always read back rather than handed the raw result
      // (`QueryLimitedSpec` "max-rows=2 on mutations" orders by `last_name`).
      if (keyColumns.length === 0 || (complete && query.orders.length === 0)) return { rows: selected, count };
      const updated = result.map((row) => {
        const folded = caseInsensitiveKeys(row) as Record<string, unknown>;
        return keyColumns.map((key) => (Object.hasOwn(row, key) ? row[key] : folded[key.toLowerCase()]));
      }).filter((tuple) => tuple.some((value) => value !== undefined));
      // No updated row means nothing to read back. `readReturnedRows` reads
      // the whole table when its key list is empty, which answered a PATCH
      // that matched no row with every row of the table.
      if (updated.length === 0) return { rows: [], count };
      // A select naming a relation is read back whole: `RETURNING` reported only
      // the columns it projected, so the row is read with every column and the
      // relation's embed is filled in from it.
      const read = await readReturnedRows(ctx, table, { ...query, filters: null }, updated);
      assertSingular(prefer, read.count ?? count);
      return { rows: read.rows, count };
    }

    // Engines without `RETURNING` re-read the updated rows by the keys that
    // were selected before the statement (the columns may change, the keys not).
    let affectedKeys: unknown[][] = [];
    if (keys.length > 0) {
      affectedKeys = selection ? selectedKeyTuples(selection) : await selectKeys(database, table, filters, query.limit, query.orders);
    }

    const qb = database.knex(table.name);
    // The payload joins the target as `pgrst_body` (see `updateStatement`), so
    // the filters name the target's own columns through its alias.
    applyFilters(qb, filters, loaders === null ? selectionOptions : { ...selectionOptions, prefix: UPDATE_ALIAS });
    whereSelection(qb, predicate, loaders === null ? undefined : UPDATE_ALIAS);
    if (keys.length > 0 && affectedKeys.length > 0) {
      if (keys.length === 1) {
        // With the payload joined, the key is named through the target's alias,
        // as a raw identifier: Knex would read a dotted name as a qualifier of the
        // alias it derived the rest of the statement with (`update "t" as
        // "pgrst_tbl"`), which the relation does not have.
        qb.whereIn(
          (loaders === null ? keys[0]! : database.knex.raw('??', [`${UPDATE_ALIAS}.${keys[0]!}`])) as string,
          affectedKeys.map((tuple) => tuple[0]) as never[],
        );
      } else {
        const predicate = selectionPredicate(database, { address: { kind: 'keys', columns: keys }, rows: affectedKeys });
        (qb as unknown as { whereRaw(sql: string, bindings?: unknown[]): void }).whereRaw(qualifySelection(predicate, loaders === null ? undefined : UPDATE_ALIAS, database.dialect), predicate.bindings as unknown[]);
      }
    }
    const updated = await runUpdate(database, qb, values, loaders, ctx.schema.schema, table.name);

    // The count of the rows the statement touched: the selection when the
    // request bounded it, otherwise the key list, or the driver's affected-row
    // count (a table without a primary key has no key list to read back).
    const affected = selection ? selection.rows.length : Math.max(affectedKeys.length, updated);
    if (!wantsRepresentation) {
      // A singular request fails on any count but 1, even without a body
      // (`MainTx.hs:140-145`, "raises an error regardless of return=minimal").
      assertSingular(prefer, affected);
      return { rows: [], count: affected };
    }
    // An empty key list means the statement matched nothing; reading back
    // would return the whole table (see the `RETURNING` branch above).
    if (keys.length > 0 && affectedKeys.length === 0) return { rows: [], count: 0 };
    // A table without a key to read the rows back by is read by the statement's
    // own filter instead, the way a `DELETE` without `RETURNING` reports its
    // rows (`UpdateSpec.hs` "with ordering on top-level resource" reads the
    // updated `no_pk` rows with the request's `order=`).
    // A payload that writes the primary key itself moves the row to a new key:
    // reading back by the old key finds nothing (`UpdateSpec.hs` "can provide a
    // representation" patches `id=1` to `id=99`), so the new key is read back.
    // A row that moves to a new key carries every key column in the payload.
    const writtenKey = keys.length > 0 && keys.every((key) => Object.prototype.hasOwnProperty.call(values, key))
      && (keys.length > 1
        ? keys.every((key) => values[key] !== undefined && values[key] !== null)
        : typeof values[keys[0]!] === 'string' || typeof values[keys[0]!] === 'number')
      ? [keys.map((key) => values[key])]
      : null;
    const readKeys = writtenKey ?? (keys.length > 0 ? affectedKeys : undefined);
    const written = await readReturnedRows(ctx, table, query, readKeys);
    return { rows: written.rows, count: affected };
  } catch (error) {
    throw translateWriteError(error, database.dialect);
  }
}

/** The answer of a `PATCH` that names no column (see `updateRows`). */
async function updateWithoutColumns(
  ctx: WriteContext,
  table: TableMeta,
  query: QueryAST,
  prefer: PreferOptions,
): Promise<MutationResult> {
  // The payload is dropped, so what is left of the request is its own filters.
  const filters = filterForEntity(query.filters, new Set(table.columns.map((column) => column.name)));
  // A singular request still fails unless exactly one row matched; the select
  // writes nothing, so the filter's count is the query total (`MainTx.hs:140-145`).
  assertSingular(prefer, await countMatching(ctx, table, filters, null));
  // The statement is `SELECT … FROM t WHERE false` (QueryBuilder.hs): it
  // matches nothing, so its representation is empty and the range is `*/*`
  // (`UpdateSpec.hs` "makes no updates and returns 200 with return=rep").
  return { rows: [], count: null };
}

/**
 * Insert-or-replace (`PUT`, PostgREST's `MutationSingleUpsert`,
 * `Plan.hs:1104-1133`): the row is inserted, or the row its primary key
 * identifies is replaced by the payload.
 *
 * Only the first row of the payload is written (`UpsertSpec.hs` "succeeds if
 * the payload has more than one row, but it only puts the first element"), the
 * filters must name exactly the primary key columns (`assertReplaceRequest`:
 * `PGRST105`/`PGRST114`/`PGRST115`), and the write is an upsert on the
 * primary key with `resolution=merge-duplicates`: every column of the payload
 * is written (the columns it omits are left to their default, per `missing`),
 * so the row is replaced rather than patched.
 *
 * The response is `201` when the row was inserted and `200` when it replaced
 * one (`Response.hs:148-164`, the `PUT` arm).
 */
export async function replaceRows(
  ctx: WriteContext,
  table: TableMeta,
  rows: Record<string, unknown>[],
  query: QueryAST,
  prefer: PreferOptions,
): Promise<MutationResult> {
  assertReplaceRequest(table, query, rows, capabilitiesOf(ctx.database.dialect).caseInsensitiveNames);
  if (wantsEmbeddedRepresentation(query, prefer)) return replaceRowsReadBack(ctx, table, rows, query, prefer);
  const request: QueryAST = { ...query, onConflict: primaryKeys(table) };
  const single = rows.slice(0, 1);
  // A `?select=` that leaves out the key still gets a `Location` when the row
  // was inserted (`InsertSpec.hs` "should not throw and return location header
  // when selecting without PK"); the extras are dropped from the body again.
  const columns = (query.select ?? []).filter((node) => node.kind === 'column');
  const star = columns.length === 0 || columns.some((node) => node.column === '*');
  const selected = new Set(keysOf(query.select));
  const idColumns = table.primaryKey.filter((key) => !selected.has(key));
  const select = columns.length > 0
    ? [...columns, ...idColumns.map((column) => ({ kind: 'column' as const, column, alias: column }))]
    : query.select;
  const outcome = await insertRows(ctx, table, single, {
    ...request,
    ...(select ? { select } : {}),
  }, { ...prefer, resolution: 'merge-duplicates' });
  const keep = star || columns.length === 0
    ? outcome.rows
    : outcome.rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => selected.has(name))));
  return { ...outcome, rows: keep, created: outcome.created === true };
}

/** `true` for a write whose `return=representation` reads an embedded resource. */
function wantsEmbeddedRepresentation(query: QueryAST, prefer: PreferOptions): boolean {
  return (prefer.returnRepresentation ?? false)
    && (query.select ?? []).some((node) => node.kind !== 'column');
}

/**
 * Insert-or-replace with a select that embeds a resource. `RETURNING` cannot
 * join the embed, so the row is written and then read back by its primary key,
 * the way an insert's representation is (`insertRows`), keeping the request's
 * `select`, its embed filters and its `order` (`UpsertSpec.hs` "works with
 * request method PUT and embedded resource").
 *
 * The request is the one `replaceRows` builds for the plain case: a
 * `merge-duplicates` upsert on the primary key (the only way a PUT can replace
 * the row its filter names, `Plan.hs:1127`).
 */
async function replaceRowsReadBack(
  ctx: WriteContext,
  table: TableMeta,
  rows: Record<string, unknown>[],
  query: QueryAST,
  prefer: PreferOptions,
): Promise<MutationResult> {
  const single = rows.slice(0, 1);
  const written = await insertRows(
    ctx,
    table,
    single,
    { ...query, onConflict: primaryKeys(table) },
    { ...prefer, resolution: 'merge-duplicates', returnRepresentation: false },
  );
  const keys = primaryKeys(table);
  const tuple = keys.map((name) => valueOf(single[0] ?? {}, name));
  if (tuple.length === 0 || tuple.some((value) => value === undefined)) {
    // Nothing names the row to read: the response is the write's own (empty)
    // rows, with its status.
    return { ...written, rows: [], created: written.created === true };
  }
  const read = await readReturnedRows(ctx, table, { ...query, filters: null }, [tuple]);
  return { rows: read.rows, count: read.count, created: written.created === true };
}

/** The output names of a select (an alias, or the column's own), without `*`. */
function keysOf(select: SelectNode[] | undefined): string[] {
  return (select ?? [])
    .filter((node): node is ColumnNode => node.kind === 'column' && node.column !== '*')
    .map((node) => node.alias || node.column);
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
  assertWritable(table, 'delete', allowOf(ctx, table));
  const { database } = ctx;
  const columns = table.columns.map((column) => column.name);
  const filters = filterForEntity(query.filters, new Set(columns));
  const keys = primaryKeys(table);
  const wantsRepresentation = prefer.returnRepresentation;
  const selectionOptions = tableFilterOptions(database, table);

  try {
    const bounded = needsRowSelection(database, table, query);
    const selection = bounded ? await selectMutationRows(database, table, filters, query) : null;
    if (bounded && selection === null) throw unsupportedBound();
    // The rows are read before the statement: `RETURNING` reports them on the
    // engines that have it, and the re-read below needs the keys otherwise.
    // PostgREST validates (and drops) embedded relation columns of the select.
    if (wantsRepresentation) assertSelectedEmbeds(ctx.schema, table, query.select);
    // The rows are read before the statement whenever a representation is
    // wanted, bounded or not: `RETURNING` cannot report them once they are
    // gone, and a bounded delete carries only keys in its selection, not the
    // selected columns. `order=` (`order=last_name`) bounds the statement, so
    // gating this re-read on `selection === null` answered every ordered delete
    // with an empty body (`QueryLimitedSpec` "max-rows=2 on mutations").
    let deleted: Record<string, unknown>[] = [];
    if (wantsRepresentation) {
      deleted = await readSelectedRows(ctx, table, query, filters);
    }

    // `max-affected` is a count of the rows the statement is about to touch.
    const predicate = selection ? selectionPredicate(database, selection) : null;
    assertMaxAffected(affectedLimit(prefer, preferHeader), selection ? selection.rows.length : await countMatching(ctx, table, filters, predicate));

    const qb = database.knex(table.name).delete();
    applyFilters(qb, filters, selectionOptions);
    whereSelection(qb, predicate);
    if (ctx.explain !== undefined) {
      const compiled = qb.toSQL();
      ctx.lastExplain = await ctx.explain({ sql: compiled.sql, bindings: compiled.bindings as readonly unknown[] });
      return { rows: [], count: null };
    }
    if (selection === null && keys.length > 0 && wantsRepresentation) {
      const deletedTuples = deleted
        .map((row) => {
          const folded = caseInsensitiveKeys(row) as Record<string, unknown>;
          return keys.map((key) => (Object.hasOwn(row, key) ? row[key] : folded[key.toLowerCase()]));
        })
        .filter((tuple) => tuple.every((value) => value !== undefined));
      if (deletedTuples.length > 0) {
        if (keys.length === 1) {
          qb.whereIn(keys[0]!, deletedTuples.map((tuple) => tuple[0]) as never[]);
        } else {
          const predicate = selectionPredicate(database, { address: { kind: 'keys', columns: keys }, rows: deletedTuples });
          (qb as unknown as { whereRaw(sql: string, bindings?: unknown[]): void }).whereRaw(predicate.sql, predicate.bindings as unknown[]);
        }
      }
    }
    // The driver's affected-row count (`RETURNING` is not usable here without a
    // result set), used when every row of the table was deleted.
    const taskCount = Math.max(0, Number(await qb) || 0);

    // Every branch below then turns the count into an answer; a singular
    // request fails unless it is exactly 1, however `return=` is set
    // (`MainTx.hs:140-145`). The rows the statement touched are the driver's
    // count (or the selection's), which is the number of rows it deleted: a
    // count of the filters after the statement cannot see them any more.
    const matched = selection ? selection.rows.length : taskCount;
    assertSingular(prefer, matched);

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
 * preference is absent or lenient. An omitted `handling=` is the strict default,
 * so `Prefer: max-affected=N` alone is enforced. The parsed fields win; the raw
 * header is the fallback until app.ts passes them.
 */
function affectedLimit(prefer: PreferOptions, header: string | null): number | null {
  if (prefer.maxAffected !== undefined) {
    return prefer.handling === 'lenient' ? null : prefer.maxAffected;
  }
  if (!header) return null;
  const parts = header.split(',').map((part) => part.trim().toLowerCase());
  if (parts.includes('handling=lenient')) return null;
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
  applyFilters(qb, filters, tableFilterOptions(ctx.database, table));
  whereSelection(qb, predicate);
  const [row] = await qb;
  const value = row ? (caseInsensitiveKeys(row) as { c?: number | string }).c : 0;
  return Number(value ?? 0);
}

/** The selected primary-key tuples, in key order. */
function selectedKeyTuples(selection: RowSelection | null): unknown[][] {
  if (!selection || selection.address.kind !== 'keys') return [];
  return selection.rows.map((row) => [...row]);
}

/**
 * The rows a mutation is about to touch, read with the request's select. This
 * is how a delete names the rows to remove and how an update keeps the order
 * `order=` asked for, so `db-max-rows` must not apply: the page cap belongs to
 * the answer the request returns, not to the set of rows the statement acts on
 * (`QueryLimitedSpec` "max-rows=2 on mutations" asserts all three written rows
 * come back; upstream never limits a mutation, `limitedQuery` is reached only
 * from `mainRead`).
 */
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
    { filters, orders: query.orders },
  );
  return selected.rows;
}

// ---------------------------------------------------------------------------

function supportsReturning(database: DatabaseClient): boolean {
  return capabilitiesOf(database.dialect).insertReturning;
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
  // An empty array is no row, not a row of defaults (`SqlFragment.hs:362-367`
  // `fromJsonBodyF` reads an array body through `json_to_recordset`, which
  // yields no row for `[]`; only the `{}` object form yields the one row).
  if (rows.length === 0) return [];
  const keys = primaryKeys(table);
  if (capabilitiesOf(database.dialect).outputInserted && keys.length > 0) {
    const qb = database.knex(table.name).insert(rows.length === 1 ? rows[0]! : rows).returning(keys);
    const result = await qb;
    return result;
  }
  if (specFor(database.dialect).family === 'oracle') return oracleInserts(database, table, rows, keys);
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
  // An empty array is no row (`SqlFragment.hs:362-367`), never `default values`.
  if (rows.length === 0) return results;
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
/** `true` when the column's PostgreSQL type is `json` or `jsonb`. */
function isJsonColumn(column: Pick<TableMeta['columns'][number], 'dataType'> | undefined): boolean {
  if (!column) return false;
  return /^(json|jsonb)$/i.test(column.dataType.trim());
}

/**
 * The text a data representation's parser reads out of a body value: what
 * `json_to_record` yields for it, i.e. the JSON document's scalar content
 * (`"#001100"` → `#001100`, `12` → `12`) — `color($1 #>> '{}')`,
 * `Query/SqlFragment.hs:342-360`.
 */
function jsonScalarText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  // `sanitizeWriteValues` turns an ISO string into a `Date` before it reaches
  // here; the parser reads the timestamp the client sent, not a re-rendered one.
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * The columns an empty-object insert names: each primary key column lists no
 * value, so `json_to_record('{}')` makes it a `NULL` the column default fills
 * (`fromJsonBodyF`'s `emptyFieldsSource`). `null` on the engines without
 * that, which fall back to a `default values` insert.
 */
function prepareEmptyObject(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
): Array<{ key: string; dataType: string; definition: unknown }> | undefined {
  if (specFor(database.dialect).name !== 'postgres') return undefined;
  if (!rows.every((row) => Object.keys(row).length === 0)) return undefined;
  // A PK-less table names no column, and `json_to_record('{}') as _()` is a
  // syntax error: `default values` is what writes its default row.
  if (primaryKeys(table).length === 0) return undefined;
  return primaryKeys(table).map((key) => {
    const column = table.columns.find((candidate) => candidate.name === key);
    return { key, dataType: column?.dataType ?? 'text', definition: column?.defaultValue ?? null };
  });
}
async function returningInsert(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  columns: string[],
  schema: SchemaCache,
  /**
   * PostgreSQL: also write an empty object as one row of defaults via
   * `json_to_record`, which names the primary key without naming a column
   * (`fromJsonBodyF`, `Query/SqlFragment.hs:342-395`).
   */
  emptyObject?: Array<{ key: string; dataType: string; definition: unknown }>,
  /** Rows one statement writes (see `WriteContext.maxInsertRows`). */
  maxRows?: number,
): Promise<Record<string, unknown>[]> {
  const name = wrap(database, table.name);
  const returning = columns.map((column) => wrap(database, column)).join(', ');

  // An empty array is no row, not `insert … default values` (`SqlFragment.hs:362-367`).
  if (rows.length === 0) return [];

  if (specFor(database.dialect).family === 'oracle') {
    // No multi-row VALUES: one statement per row, first row only is returned.
    // Every row is bound by name here, so no statement can exceed the
    // parameter limit; the chunking is only the row cap.
    const results: Record<string, unknown>[] = [];
    for (const chunk of statementChunks(rows, () => 0, maxRows)) {
      for (const row of chunk) {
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
    }
    return results;
  }

  // An empty payload writes nothing, so the empty-object path below cannot
  // take it (`InsertSpec.hs` "returns empty array when no items inserted").
  if (rows.every((row) => Object.keys(row).length === 0)) {
    // `json_to_record('{}')` names no column and still yields one row, which is
    // how PostgREST inserts an empty object (`fromJsonBodyF`'s
    // `emptyFieldsSource`); a `default values` insert cannot also `RETURNING`
    // the key it generated.
    // Each entry is one primary key column of a `json_to_record('{}')` row,
    // which is `NULL` without a matching key, so the `coalesce` restores the
    // column default the empty object would have taken.
    const named = emptyObject
      ? emptyObject.map((entry) => `coalesce(${wrap(database, entry.key)}, ${entry.definition}) as ${wrap(database, entry.key)}`).join(', ')
      : null;
    const keys = emptyObject ? emptyObject.map((entry) => wrap(database, entry.key)).join(', ') : '';
    const types = emptyObject ? emptyObject.map((entry) => `${wrap(database, entry.key)} ${entry.dataType}`).join(', ') : '';
    const statement = named !== null && specFor(database.dialect).name === 'postgres'
      ? `insert into ${name} (${keys}) select ${named} from json_to_record('{}'::json) as _(${types}) returning ${returning}`
      : `insert into ${name} default values returning ${returning}`;
    const raw = await database.knex.raw(statement);
    return unwrapReturning(raw);
  }
  // A domain column that a data representation maps from JSON is written
  // through its parser (`pgFmtCoerceNamed`, `Query/SqlFragment.hs:299-301`):
  // PostgREST reads the body with `json_to_record(... ) AS _(col <cfIRType>)`
  // and then applies the parser to that value, so `"#001100"` in the body
  // reaches `color` as the text `#001100`. The parser is called on the text
  // directly here: `json_to_record` yields the domain's base type, and
  // `color(CAST($1 AS json))` would resolve to the wrong overload — the value
  // is the JSON text's content, which is what the `text -> <domain>`
  // representation takes.
  // A row may omit a column another row of the batch sends, so the placeholder
  // list the values are flattened against is the batch's.
  const batchEntry = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  // How a column's value is bound: a domain with a `json -> <domain>` parser
  // calls it on the value's JSON text (`fmt(<json>)`); a `json`/`jsonb` column
  // takes the JSON text as well, because `pg` sends a JavaScript array as
  // PostgreSQL's array literal otherwise (`[1,2,3]` would arrive as
  // `{1,2,3}`, which `json` rejects); every other column binds the value as is.
  const parsers = batchEntry.map((key) =>
    schema.jsonParser(table.columns.find((candidate) => candidate.name === key) ?? { dataType: '' }),
  );
  const isJson = batchEntry.map((key) => isJsonColumn(table.columns.find((candidate) => candidate.name === key)));
  const placeholders = batchEntry.map((key, index) => {
    // `DEFAULT` is a keyword, not a value: a cast would make it
    // `DEFAULT::json`, which PostgreSQL rejects (`?columns=` on a column the
    // row leaves out).
    if (parsers[index] !== null) return `${parsers[index]}(CAST(? AS text))`;
    return isJson[index] ? '?::json' : '?';
  });
  const rowSql = `(${placeholders.join(', ')})`;
  const valuesOf = (group: Record<string, unknown>[]): unknown[] => group.flatMap((row) =>
    batchEntry.map((key, index) => {
      const value = row[key];
      if (isDefaultValue(value)) return UNBOUND_DEFAULT;
      if (parsers[index] !== null) return jsonScalarText(value);
      return isJson[index] ? JSON.stringify(value ?? null) : (value ?? null);
    }),
  );
  const statement = (group: Record<string, unknown>[]): string =>
    `insert into ${name} (${batchEntry.map((key) => wrap(database, key)).join(', ')}) values ${group.map(() => rowSql).join(', ')} returning ${returning}`;
  // `DEFAULT` names a column the row leaves out, which PostgreSQL only allows
  // in a `VALUES` list every row gives the same columns: PostgREST names no
  // column at all and lets `json_to_record` fill the default
  // (`fromJsonBodyF`, `Query/SqlFragment.hs:342-360`), so a row that omits one
  // is written by its own statement. A payload of rows with the same columns is
  // one statement, as before.
  // Groups are written in the order of their first row. The map keeps that
  // order, and the first-row index is recorded when the group is made:
  // `rows.indexOf` inside the sort was a scan per comparison (O(n^2) for a
  // payload of many distinct shapes).
  const groups = new Map<string, { rows: Record<string, unknown>[]; first: number }>();
  for (const [index, row] of rows.entries()) {
    const shape = JSON.stringify(Object.keys(row).sort());
    const group = groups.get(shape);
    if (group) group.rows.push(row);
    else groups.set(shape, { rows: [row], first: index });
  }
  const ordered = [...groups.values()].sort((left, right) => left.first - right.first);
  const returned: Record<string, unknown>[] = [];
  for (const { rows: group } of ordered) {
    // One statement per shape group, itself split at the row cap and the
    // engine's parameter limit; the engine still writes the whole batch in the
    // request's transaction, so a failure rolls all of it back.
    for (const chunk of statementChunks(group, () => batchEntry.length, maxRows)) {
      const raw = await rawQuery(database, statement(chunk), valuesOf(chunk));
      returned.push(...unwrapReturning(raw));
    }
  }
  return returned;
}

/**
 * `returningInsert` over a batch: one statement for the whole payload (a
 * failing row is the engine's error), so its rows come back in payload order.
 * Oracle has no multi-row `VALUES`; its rows are written one by one.
 * `written` is how many rows of the payload write a row.
 */
async function returningBatch(
  database: DatabaseClient,
  table: TableMeta,
  rows: Record<string, unknown>[],
  columns: string[],
  schema: SchemaCache,
  emptyObject?: Array<{ key: string; dataType: string; definition: unknown }>,
  /** Rows one statement writes (see `WriteContext.maxInsertRows`). */
  maxRows?: number,
): Promise<{ rows: Record<string, unknown>[]; written: number }> {
  // An empty object is one row of defaults, which `json_to_record` writes
  // (`fromJsonBodyF`'s `emptyFieldsSource`); it names no column, so counting
  // the rows that do would report no write for it.
  const written = emptyObject !== undefined
    ? rows.length
    : rows.reduce<number>((count, row) => count + (Object.keys(row).length > 0 ? 1 : 0), 0);
  if (specFor(database.dialect).family === 'oracle') {
    const returned: Record<string, unknown>[] = [];
    for (const row of rows) returned.push(...(await returningInsert(database, table, [row], columns, schema, emptyObject)));
    return { rows: returned, written };
  }
  return { rows: await returningInsert(database, table, rows, columns, schema, emptyObject, maxRows), written };
}

/** `UPDATE ... RETURNING` for the engines that support it. */
async function returningUpdate(
  database: DatabaseClient,
  qb: Parameters<typeof applyFilters>[0],
  values: Record<string, unknown>,
  columns: string[],
  loaders: ReturnType<typeof jsonLoaders> | null = null,
  servedSchema = '',
  schemaTable = '',
  table?: TableMeta,
  schema?: SchemaCache,
): Promise<Record<string, unknown>[]> {
  const { sql, bindings } = await updateStatement(qb, values, loaders, servedSchema, schemaTable);
  // A `RETURNING` column is rendered the way a selected column of the table is
  // (`Plan.hs` `withOutputFormat`, `pgFmtTableCoerce` `SqlFragment.hs:295-301`):
  // a domain through its `json` representation (`"#221100"` rather than the
  // base value `2232576`, `UpdateSpec.hs` "Data representations"), an array
  // through `to_jsonb` (whose text form the driver cannot read). Without the
  // output function the whole target is returned (`pgrst_tbl.*`), and with the
  // payload joined every column is named through the target's alias so that it
  // stays unambiguous.
  // Without a joined payload the statement names no relation, so its columns
  // are spelled bare; with one they take the target's alias.
  const qualify = (column: string): string => (loaders === null ? wrap(database, column) : `${UPDATE_ALIAS}.${wrap(database, column)}`);
  const rendered = (column: string): string => {
    const reference = qualify(column);
    const meta = table?.columns.find((candidate) => candidate.name === column);
    const representation = schema === undefined || meta === undefined ? null : schema.jsonRenderer(meta);
    if (representation !== null) return `${representation}(${reference}) AS ${wrap(database, column)}`;
    if (meta !== undefined && isArrayType(meta.dataType)) return `to_jsonb(${reference}) AS ${wrap(database, column)}`;
    return reference;
  };
  const returning = columns.length === 1 && columns[0] === '*'
    ? (loaders === null ? '*' : `${UPDATE_ALIAS}.*`)
    : columns.map(rendered).join(', ');
  const raw = await rawQuery(database, `${sql} returning ${returning}`, bindings as unknown[]);
  return unwrapReturning(raw);
}

/** Whether a catalogue type name is an array type (`text[]`, `_int4`). */
function isArrayType(dataType: string | undefined): boolean {
  return dataType !== undefined && (dataType.endsWith('[]') || dataType.startsWith('_'));
}

/** The alias the `UPDATE` target takes once its payload joins it. */
const UPDATE_ALIAS = 'pgrst_tbl';

/** The alias of the parsed payload row the `UPDATE` assigns from. */
const PAYLOAD_ALIAS = 'pgrst_body';

/**
 * The parsed payload columns of a write: `fromJsonBodyF`'s
 * `json_to_record(payload) AS _(col json)` and its `LATERAL (SELECT
 * color(label_color) AS label_color ...)`, which parses a domain through its
 * `json -> <domain>` representation (`Query/SqlFragment.hs:342-360`,
 * `pgFmtCoerceNamed` `:299-301`). A PATCH of such a column sends JSON
 * (`UpdateSpec.hs` "Data representations"), and typing the column as the domain
 * in `json_to_record` would bypass the parser, so the column is typed `json`
 * and the parser is called on it.
 *
 * `null` for a payload that names no such column, which the caller writes as
 * before.
 */
function jsonLoaders(
  schema: SchemaCache,
  table: TableMeta,
  columns: string[],
  wrap: (identifier: string) => string,
): { record: string; select: string; entries: Array<{ column: string; parser: string }>; names: Set<string> } | null {
  const entries = columns.flatMap((column) => {
    const meta = table.columns.find((candidate) => candidate.name === column);
    const parser = meta ? schema.jsonParser(meta) : null;
    return parser === null || meta === undefined ? [] : [{ column, parser }];
  });
  if (entries.length === 0) return null;
  const quoted = entries.map(({ column, parser }) => ({ name: wrap(column), parser }));
  // The record is the `FROM` of the same lateral join, which is how
  // PostgreSQL accepts it: a set-returning function cannot be a select item.
  const record = 'pgrst_fields';
  return {
    record: `json_to_record(pgrst_payload.json_data) AS ${record}(${quoted.map(({ name }) => `${name} json`).join(', ')})`,
    select: quoted.map(({ name, parser }) => `${parser}(${record}.${name}) AS ${name}`).join(', '),
    entries,
    names: new Set(entries.map(({ column }) => column)),
  };
}

/**
 * The `UPDATE` statement. The columns `loaders` parses are assigned from the
 * lateral join it describes, which reads the payload's JSON; every other column
 * keeps its own value.
 */
async function updateStatement(
  qb: Parameters<typeof applyFilters>[0],
  values: Record<string, unknown>,
  loaders: ReturnType<typeof jsonLoaders> | null,
  servedSchema = '',
  schemaTable = '',
): Promise<{ sql: string; bindings: unknown[] }> {
  if (loaders === null) {
    const { sql, bindings } = qb.update(values).toSQL();
    return { sql, bindings: bindings as unknown[] };
  }
  const parsed: Record<string, unknown> = {};
  const bound: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(values)) {
    defineSafeProperty(loaders.names.has(column) ? parsed : bound, column, value);
  }
  // `SET` cannot name the update's own table once the payload joins it, so both
  // sides of the statement use an alias for the target.
  const assignments: Record<string, unknown> = {};
  for (const column of Object.keys(parsed)) {
    defineSafeProperty(assignments, column, qb.client.raw('(?)', [qb.client.raw('??', [`${PAYLOAD_ALIAS}.${column}`])]));
  }
  const json = JSON.stringify(
    Object.fromEntries(Object.entries(parsed).map(([column, value]) => [column, jsonScalarText(value)])),
  );
  // The statement keeps its `set` list, its `where` and its `returning`. The
  // payload is joined beside the target rather than to it: PostgreSQL refuses a
  // joined `UPDATE` whose `WHERE` names the update's own table.
  // `Object.assign` (not a spread) so a `ExpressionDefault` class instance
  // stays a class instance (a spread copies it into a plain `{ sql }` object,
  // which `isExpressionDefault` would no longer recognize).
  qb.update(Object.assign(bound, assignments));
  const { sql, bindings } = qb.toSQL();
  const payload = ` (SELECT ?::json AS json_data) pgrst_payload, LATERAL (SELECT ${loaders.select} FROM ${loaders.record}) pgrst_body`;
  const quote = (value: string): string =>
    (qb.client as unknown as { wrapIdentifier: (name: string) => string }).wrapIdentifier(value);
  const target = servedSchema === '' ? quote(schemaTable) : `${quote(servedSchema)}.${quote(schemaTable)}`;
  const update = /^update (.*?) set /i.exec(sql) ?? /^update (.*?) as (.*?) set /i.exec(sql);
  const rewritten = update === null
    ? sql
    : `${sql.slice(0, update.index)}update ${target} ${UPDATE_ALIAS} set ${sql.slice(update.index + update[0].length)}`;
  const where = rewritten.search(/ where /i);
  const returning = rewritten.search(/ returning /i);
  const split = where === -1 ? returning : where;
  // The `WHERE` names the target's columns, which the join made ambiguous, so
  // each parenthesized condition names them through the target's alias (the
  // payload is the only other relation, and it is addressed by its own alias).
  const qualifier = (_match: string, quote: string, column: string): string =>
    column.startsWith(PAYLOAD_ALIAS) ? _match : `(${UPDATE_ALIAS}.${quote}${column}${quote}`;
  const formatted = split === -1
    ? `${rewritten} from${payload}`
    : `${rewritten.slice(0, split).replace(/\(("?)([^")]+)\1/g, qualifier)} from${payload}${rewritten.slice(split)}`;
  return { sql: formatted, bindings: [json, ...(bindings as unknown[])] };
}

/**
 * Replaces the bind of an omitted `?columns=` column with the `DEFAULT`
 * keyword: PostgREST calls the insert's function with `DEFAULT`, which
 * `Query/SqlFragment.hs:341-352` renders as the keyword, not as a value.
 *
 * An expression default (`now()`, `nextval(…)`) is `DEFAULT (…)` upstream and
 * is likewise inlined rather than bound — a bound one would be stored as text.
 */
function renderDefaults(sql: string, bindings: unknown[]): { sql: string; bindings: unknown[] } {
  if (!bindings.some((binding) => binding === UNBOUND_DEFAULT || isExpressionDefault(binding))) {
    return { sql, bindings };
  }
  const parts = sql.split('?');
  let rendered = parts[0] ?? '';
  const kept: unknown[] = [];
  for (let index = 0; index < bindings.length; index++) {
    const binding = bindings[index];
    if (binding === UNBOUND_DEFAULT) {
      // `DEFAULT` is a keyword, so a cast the placeholder carried
      // (`?::json`) must not stay on it: `DEFAULT::json` is a syntax error.
      rendered += 'DEFAULT';
      const rest = (parts[index + 1] ?? '').replace(/^::?\s*[A-Za-z_][\w ]*/u, '');
      parts[index + 1] = rest;
    } else if (isExpressionDefault(binding)) {
      // An `UPDATE … SET` has no `DEFAULT (…)` form (`col = DEFAULT (0)` is a
      // syntax error), so the expression stands in as the value itself.
      rendered += `(${binding.sql})`;
    } else {
      rendered += '?';
      kept.push(binding);
    }
    rendered += parts[index + 1] ?? '';
  }
  return { sql: rendered, bindings: kept };
}

function rawQuery(database: DatabaseClient, sql: string, bindings: unknown[]): Promise<unknown> {
  ({ sql, bindings } = renderDefaults(sql, bindings));
  return database.knex.raw(sql, bindings as Array<string | number | boolean | null>) as Promise<unknown>;
}

/**
 * Runs an `UPDATE` so that an expression default (see `plannedDefault`)
 * renders as SQL instead of being bound: awaiting the builder directly would
 * make Knex send `{ sql: 'now()' }` as a JSON object and store its text, which
 * is what a `Prefer: missing=default` update used to do. `toSQL` is the only
 * way to keep the filters Knex already compiled.
 */
async function runUpdate(
  database: DatabaseClient,
  qb: Parameters<typeof applyFilters>[0],
  values: Record<string, unknown>,
  loaders: ReturnType<typeof jsonLoaders> | null = null,
  servedSchema = '',
  schemaTable = '',
): Promise<number> {
  if (!Object.values(values).some(isExpressionDefault) && loaders === null) {
    return Number(await qb.update(values)) || 0;
  }
  const { sql, bindings } = await updateStatement(qb, values, loaders, servedSchema, schemaTable);
  const result = await rawQuery(database, sql, bindings as unknown[]);
  // `knex.raw` answers `[rows, fields]`; a driver may also expose `rowCount`.
  const first = Array.isArray(result) ? (result[0] as unknown) : undefined;
  const count = Array.isArray(first) ? first.length : Number((result as { rowCount?: number })?.rowCount ?? 0);
  return count;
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
  const shaped: Record<string, unknown> = {};
  const folded = caseInsensitiveKeys(row) as Record<string, unknown>;
  for (const node of selectedColumns(select)) {
    const name = node.alias || node.column;
    if (Object.hasOwn(shaped, name)) continue;
    // An unaliased column is read under its own name; a rename needs the value
    // of a column the statement projected, so the alias is looked for too. The
    // driver folds a `RETURNING` column's name, so it is matched without case.
    const projected = Object.hasOwn(folded, node.column) || Object.hasOwn(folded, name);
    if (!projected) continue;
    defineSafeProperty(shaped, name, Object.hasOwn(folded, name) ? folded[name] : folded[node.column]);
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
  // A multi-row write without `RETURNING` is one statement per row
  // (`insertStatements`), so the result is a list of driver results that each
  // still have to be unwrapped: MySQL reports `insertId`, and reading only the
  // first element loses every key but the first row's.
  // One statement per row makes the result a list of per-row answers, and each
  // of those is itself a list (`[[1], [2]]` for two `insertId`s). A single
  // statement's `[[rows], fields]` is the same shape, so the two are told apart
  // by whether every element is a scalar-free list: only the per-row form has
  // more than one element to flatten.
  const perRow = Array.isArray(result) && result.length > 1 && result.every((item) => Array.isArray(item));
  const rows = Array.isArray(result) && !perRow && Array.isArray(result[0]) ? (result[0] as unknown[]) : result;
  const list = Array.isArray(rows)
    ? rows.flatMap((item) => {
      const wrapped = (item as { rows?: unknown })?.rows;
      if (Array.isArray(wrapped)) return wrapped;
      return Array.isArray(item) ? (item as unknown[]) : [item];
    })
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
    // Drivers differ in the case they report a column name in (Oracle and MSSQL
    // upper-case an unquoted one), so the key is matched case-insensitively.
    const lower = Object.fromEntries(Object.entries(record).map(([name, value]) => [name.toLowerCase(), value]));
    const key = keys.find((candidate) => Object.hasOwn(lower, candidate.toLowerCase()));
    if (!key) continue;
    const value = lower[key.toLowerCase()];
    if (typeof value === 'string' || typeof value === 'number') values.push(value);
  }
  return values;
}

/**
 * The per-row items a driver result carries. The drivers without `RETURNING`
 * answer one result per row (MySQL `insertId`, Oracle `outBinds`, MSSQL
 * `OUTPUT` rows); knex may wrap each in `[row, fields]` or `[rows, fields]`.
 * A `[[rows], fields]` single statement is told apart by its second element
 * holding no key columns.
 */
function keyResultRows(result: unknown): unknown[] {
  if (!Array.isArray(result)) {
    const wrapped = (result as { rows?: unknown } | null | undefined)?.rows;
    return Array.isArray(wrapped) ? wrapped : [];
  }
  const isRowObject = (item: unknown): boolean => item !== null && typeof item === 'object' && !Array.isArray(item);
  const isFieldList = (item: unknown): boolean => Array.isArray(item) && item.every(isRowObject);
  const isScalar = (item: unknown): boolean => typeof item === 'number' || typeof item === 'string';
  // A knex `[rows, fields]` wrapper: the second element is field metadata and
  // the first is a row list or a single row object.
  if (result.length === 2 && isFieldList(result[1])) {
    const [first] = result as [unknown, unknown[]];
    if (Array.isArray(first) && first.every((row) => isRowObject(row) || Array.isArray(row))) return first;
    if (isRowObject(first)) return [first];
  }
  // A bare list of scalars: `[insertId, insertId]`.
  if (result.every(isScalar)) return result;
  // One result per row: each is a scalar, a row object, or a row array.
  if (result.every((item) => isScalar(item) || isRowObject(item) || Array.isArray(item))) {
    return result.map((item) => (Array.isArray(item) ? item[0] : item));
  }
  return unwrapReturning(result);
}

/**
 * The index in `reported` of the key each payload row produced, or the
 * positional order when the reported rows cannot be matched by key value (a
 * single key column, every payload row carrying it, and the same number of
 * reported rows with distinct keys).
 */
function matchReportedOrder(reported: unknown[][], written: Record<string, unknown>[], keys: string[]): number[] {
  const positional = written.map((_, index) => index);
  if (keys.length !== 1 || reported.length !== written.length) return positional;
  const key = keys[0]!;
  const payloadKeys = written.map((row) => {
    const value = valueOf(row, key);
    return value === undefined || value === null ? null : String(value);
  });
  if (payloadKeys.some((value) => value === null)) return positional;
  const reportedKeys = reported.map((tuple) => {
    const value = tuple[0];
    return value === undefined || value === null ? null : String(value);
  });
  if (reportedKeys.some((value) => value === null)) return positional;
  if (new Set(reportedKeys).size !== reportedKeys.length || new Set(payloadKeys).size !== payloadKeys.length) {
    return positional;
  }
  const byKey = new Map(reportedKeys.map((value, index) => [value!, index]));
  return payloadKeys.map((value) => byKey.get(value!) ?? positional[payloadKeys.indexOf(value)]!);
}

function extractKeyTuples(result: unknown, keys: string[]): unknown[][] {
  const rows = keyResultRows(result);
  const tuples: unknown[][] = [];
  for (const item of rows) {
    if (typeof item === 'number' || typeof item === 'string') {
      tuples.push([item]);
      continue;
    }
    if (Array.isArray(item)) {
      if (item.length === keys.length) tuples.push([...item]);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const lower = Object.fromEntries(Object.entries(row).map(([name, value]) => [name.toLowerCase(), value]));
    const tuple = keys.map((key) => (Object.hasOwn(row, key) ? row[key] : lower[key.toLowerCase()]));
    if (tuple.every((value) => value === undefined)) continue;
    tuples.push(tuple);
  }
  return tuples;
}

/**
 * The filter that identifies the rows just written, by the conflict target
 * (`on_conflict=` columns, or the primary key):
 * - one column: `column in (values)` (typed like the column);
 * - several columns (a composite key or conflict target): one `or` of `and`ed
 *   equality conditions per distinct tuple, which is PostgREST reading a
 *   composite key back with all of its columns, not only the first.
 *
 * Returns `null` when no row can be identified, which leaves an empty
 * representation.
 */
function keyFilter(table: TableMeta, tuples: unknown[][], columns: string[]): FilterNode | null {
  const target = columns.filter((column) => table.columns.some((meta) => meta.name === column));
  if (target.length === 0) return null;
  return equalityFilter(table, target, tuples);
}

/** `column in (...)` for one column, or an `or` of equality tuples for several. */
function equalityFilter(table: TableMeta, columns: string[], tuples: unknown[][]): FilterNode | null {
  const values = tuples.filter((tuple) => tuple.every((value) => value !== undefined && value !== null));
  if (values.length === 0) return null;
  if (columns.length === 1) {
    const column = columns[0]!;
    const text = [...new Set(values.map((tuple) => String(tuple[0])))];
    return { kind: 'condition', column, operator: 'in', value: text, raw: text.join(',') };
  }
  const same = (left: unknown, right: unknown): boolean => String(left) === String(right);
  const distinct: unknown[][] = [];
  for (const tuple of values) {
    if (!distinct.some((seen) => seen.every((value, index) => same(value, tuple[index])))) distinct.push(tuple);
  }
  const children: FilterNode[] = distinct.map((tuple) => ({
    kind: 'logic' as const,
    operator: 'and' as const,
    negated: false,
    children: columns.map((column, index) => {
      const meta = table.columns.find((candidate) => candidate.name === column);
      const value = tuple[index];
      // A `boolean` column is written as a boolean, which the filter keeps.
      if (/bool/i.test(meta?.dataType ?? '') && typeof value === 'boolean') {
        return { kind: 'condition', column, operator: 'eq', value, raw: String(value) } as FilterNode;
      }
      return { kind: 'condition', column, operator: 'eq', value: String(value), raw: String(value) } as FilterNode;
    }),
  }));
  if (children.length === 1) return children[0]!;
  return { kind: 'logic', operator: 'or', negated: false, children };
}

async function selectKeys(
  database: DatabaseClient,
  table: TableMeta,
  filters: FilterNode | null,
  limit: number | undefined,
  orders: OrderNode[] = [],
): Promise<unknown[][]> {
  const keys = primaryKeys(table);
  if (keys.length === 0) return [];
  const qb = database.knex(table.name).select(keys);
  applyFilters(qb, filters, tableFilterOptions(database, table));
  for (const order of orders) qb.orderBy(order.column, order.ascending ? 'asc' : 'desc');
  if (limit !== undefined) qb.limit(limit);
  const rows = (await qb) as Array<Record<string, unknown>>;

  return rows.map((row) => {
    const lower = caseInsensitiveKeys(row) as Record<string, unknown>;
    return keys.map((key) => (Object.hasOwn(row, key) ? row[key] : lower[key.toLowerCase()]));
  });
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
  // A delete always renders a `Content-Range`: `Response.hs:168` puts
  // `contentRangeH 1 0 (Just rsQueryTotal)` in the header list unconditionally,
  // so the total travels whether or not a count was asked for (`DeleteSpec.hs:52`).
  // A bounded deletion affects exactly the rows of its selection.
  if (selection) return { rows: deleted, count: selection.rows.length };
  // Without a representation no rows are read back, and the driver's
  // affected-row count is the total.
  if (!wantsRepresentation) return { rows: deleted, count: taskCount };
  if (deleted.length > 0 || primaryKeys(table).length === 0) {
    return { rows: deleted, count: deleted.length };
  }
  const filters = filterForEntity(query.filters, new Set(table.columns.map((column) => column.name)));
  const qb = ctx.database.knex(table.name).count<Array<{ c: number | string }>>({ c: '*' });
  applyFilters(qb, filters, tableFilterOptions(ctx.database, table));
  const [row] = await qb;
  const found = Number((row && (caseInsensitiveKeys(row) as { c?: number | string }).c) ?? 0);
  return { rows: deleted, count: found };
}

async function readReturnedRows(
  ctx: WriteContext,
  table: TableMeta,
  query: QueryAST,
  keys?: unknown[][],
  /**
   * The count the request asked for (`count=exact`), which the read-back
   * reports instead of the `null` an unbounded read leaves out.
   */
  options: { count?: 'exact' | 'planned' | 'estimated' } = {},
): Promise<MutationResult> {
  const pks = primaryKeys(table);
  const usableKeys = (keys ?? []).filter((tuple) =>
    tuple.length === pks.length && tuple.every((value) => value !== undefined && value !== null));
  const keyed = pks.length > 0 && usableKeys.length > 0 ? keyFilter(table, usableKeys, pks) : null;
  if (keys !== undefined && pks.length > 0 && keyed === null) {
    // A key list was given but none of it addresses a row: nothing to read back
    // (reading by the request filter or with no filter could return rows the
    // write never touched, or the whole table).
    return { rows: [], count: null };
  }
  const filters = keyed ?? query.filters;
  // The rows come back in the order a read of the same query gives: the
  // request's own `order=` (`UpsertSpec.hs` "works with batch upserts and
  // embedded resource"), with the primary key appended as its tie-break
  // (`Order.hs:42-46`). Without one, the key list arrives ascending (it is read
  // with an `ORDER BY` of its own), so a select without `order=` reports the
  // rows in primary-key order, which an `IN` list does not.
  const orders = pks.length === 0
    ? query.orders
    : [...query.orders, ...pks.map((pk) => ({ column: pk, ascending: true, sourceStart: 0 }))];
  // The paging of the request is dropped: `limit`/`offset` decided *which* rows
  // the statement wrote, and that is already settled by the key filter above.
  // Carrying them here paged the answer, so an offset beyond the rows it read
  // back answered nothing (`write-bounded.test.ts` W7).
  const { limit: _limit, offset: _offset, ...unpaged } = query;
  return executeRead(
    ctx.database,
    ctx.schema,
    table.name,
    { ...unpaged, filters: null },
    {
      filters,
      orders,
      ...(options.count !== undefined ? { count: options.count } : {}),
    },
  );
}

/**
 * Normalizes incoming values for the target column type:
 * - rejects unknown columns (PostgREST behaviour),
 * - drops generated/identity columns,
 * - converts ISO date strings to `Date` objects for date columns so MySQL works.
 */
function sanitizeWriteValues(table: TableMeta, row: Record<string, unknown>, dialect?: Dialect): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    // A column the row leaves to its default (`fillPayloadColumns`) stays in
    // the statement as the `DEFAULT` keyword.
    if (isDefaultValue(value)) {
      const named = table.columns.find((candidate) => candidate.name === key) ?? (dialect !== undefined && capabilitiesOf(dialect).caseInsensitiveNames
        ? table.columns.find((candidate) => candidate.name.toLowerCase() === key.toLowerCase())
        : undefined);
      // A generated column takes `DEFAULT` as well: PostgREST sends the
      // keyword for every column `applyDefaults` names (`Plan.hs:1150-1151`),
      // which is how a `?columns=` insert leaves an identity key to the engine
      // (`InsertSpec.hs` "inserts a default on a generated by default as
      // identity column").
      if (!named) {
        throw new AnygrestError(
          400,
          'PGRST204',
          `Could not find the '${assertIdentifier(key)}' column of '${table.name}' in the schema cache`,
        );
      }
      defineSafeProperty(output, named.name, value);
      continue;
    }
    // The payload names a column as the client writes it, which on an engine
    // that folds identifiers (`isCaseInsensitive`) may differ in case from the
    // catalog's spelling: Oracle reports `OWNER` for a request's `owner`.
    const column = table.columns.find((candidate) => candidate.name === key) ??
      (dialect !== undefined && capabilitiesOf(dialect).caseInsensitiveNames
        ? table.columns.find((candidate) => candidate.name.toLowerCase() === key.toLowerCase())
        : undefined);
    if (!column) {
      throw new AnygrestError(
        400,
        'PGRST204',
        `Could not find the '${assertIdentifier(key)}' column of '${table.name}' in the schema cache`,
      );
    }
    // A generated column cannot be written: the engine refuses a non-default
    // value (`428C9`, `InsertSpec.hs` "fails with a good error message on
    // generated always columns"), and a sent `null`/missing key writes nothing
    // so the default applies.
    if (column.isGenerated) {
      if (value !== null && value !== undefined) defineSafeProperty(output, column.name, value);
      continue;
    }
    if (/date|time/i.test(column.dataType) && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
      // A timestamp the engine accepts but `Date` cannot parse (`+00` without
      // minutes, `2021-01-01 00:00:00+02`) is left to the engine as text: an
      // invalid `Date` would be written as `NULL` (`InsertSpec.hs` "Data
      // representations" sends `2018-01-03T11:00:00+00`).
      const parsed = new Date(value);
      defineSafeProperty(output, column.name, Number.isNaN(parsed.getTime()) ? value : parsed);
      continue;
    }
    // A form body carries every value as text (`application/x-www-form-urlencoded`),
    // which PostgreSQL coerces on its way into the column (`json_to_record`'s
    // input function) while MySQL, Oracle and SQL Server reject `'false'` for a
    // boolean-spelled column (`InsertSpec.hs` "from an html form, accepts
    // disparate json types"): the text is read the way PostgreSQL's `boolin`
    // reads it.
    if (
      (dialect !== undefined && capabilitiesOf(dialect).formTextCoercion)
      && typeof value === 'string'
      // MySQL's catalogue reports a boolean column's `tinyint(1)` as plain `tinyint`.
      && /^(bool|boolean|bit|tinyint|number\(1\))$/i.test(column.dataType.trim())
    ) {
      const text = value.trim().toLowerCase();
      const parsed = text === 'true' || text === 't' || text === '1'
        ? true
        : text === 'false' || text === 'f' || text === '0' ? false : null;
      if (parsed !== null) {
        const numeric = capabilitiesOf(dialect!).numericBooleans;
        defineSafeProperty(output, column.name, numeric ? (parsed ? 1 : 0) : parsed);
        continue;
      }
    }
    // The same text coercion for a numeric column: a form body's `integer=13`
    // is the number `13`, as PostgreSQL's input function reads it. The engine
    // would store the string all the same, but the key it reports back
    // (`insertId` 0 for a key the statement named) is taken from a numeric
    // payload value, so `where integer = '13'` is what reads the written row
    // back (`InsertSpec.hs` "from an html form, accepts disparate json types").
    if (
      (dialect !== undefined && capabilitiesOf(dialect).formTextCoercion)
      && typeof value === 'string'
      && /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|number|number\([^)]*\)|smallmoney|money|binary_float|binary_double)$/i
        .test(column.dataType.trim())
      && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())
    ) {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed)) {
        defineSafeProperty(output, column.name, parsed);
        continue;
      }
    }
    // A JSON column takes the document's text on the engines whose driver
    // cannot bind a JavaScript object (Oracle, SQL Server); PostgreSQL and
    // MySQL bind it themselves.
    if (
      dialect !== undefined
      && !capabilitiesOf(dialect).jsonColumnBinding
      && isJsonColumn(column)
      && typeof value === 'object'
      && value !== null
    ) {
      defineSafeProperty(output, column.name, JSON.stringify(value));
      continue;
    }
    defineSafeProperty(output, column.name, value);
  }
  return output;
}

export type { FilterNode };

