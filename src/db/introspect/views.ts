/**
 * View and materialised-view introspection (items K7/K8/K9 read half).
 *
 * PostgREST exposes every relation whose `pg_class.relkind` is one of
 * `r`, `p`, `v`, `m`, `f` (`src/library/PostgREST/SchemaCache.hs:700`) and
 * records per-relation insert/update/delete capability from
 * `pg_relation_is_updatable` (`SchemaCache.hs:666-693`); materialised views
 * are never writable. This module reports the same facts for the other
 * engines so `GET /<view>` resolves instead of 404 `PGRST205`.
 *
 * Every query aliases its columns the way `schema.ts` does, so the shared
 * `normalizeBooleans` / `makeColumn` normalisation applies unchanged.
 */
import { specFor } from '../../dialects/registry.js';
import type { RelationKind, TableCapabilities } from '../schema.js';

/** Row of a per-engine catalogue query: an exposed relation and its kind. */
export interface RelationRow {
  name: string;
  kind: RelationKind;
  /** `'Y'`/`'N'`, `1`/`0` or a boolean, depending on the engine. */
  insertable?: unknown;
  updatable?: unknown;
  deletable?: unknown;
  /** A view the database rewrites itself, so `PUT` needs no primary key. */
  autoUpdatable?: unknown;}

export interface ViewCatalog {
  /** Catalogue query listing tables and views (one statement). */
  relationsSql: string;
  /** Bindings for `relationsSql`; `?` is the schema when provided. */
  relationsBindings?: (schema: string) => string[];
  /** Column query covering tables and views; defaults to the engine's table query. */
  columnsSql?: string;
  columnsBindings?: (schema: string) => string[];
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'Y' || value === 'y';
}

/** Turns a catalogue row into the additive `TableMeta` facts. */
export function relationCapabilities(row: RelationRow): { kind: RelationKind; capabilities: TableCapabilities } {
  if (row.kind === 'materialized view') return { kind: row.kind, capabilities: { readOnly: true } };
  if (row.kind === 'table') return { kind: row.kind, capabilities: {} };
  // Plain views and foreign tables: PostgREST asks pg_relation_is_updatable and
  // lets the query itself fail (`SchemaCache.hs:666-693`); the same is true for
  // every other engine, whose per-verb capability is reported here. A view with
  // no verb at all is flagged `readOnly` so the write path can refuse it.
  const insertable = truthy(row.insertable);
  const updatable = truthy(row.updatable);
  const deletable = truthy(row.deletable);
  const capabilities: TableCapabilities = { insertable, updatable, deletable };
  if (row.autoUpdatable !== undefined) capabilities.autoUpdatable = truthy(row.autoUpdatable);
  if (!insertable && !updatable && !deletable) capabilities.readOnly = true;
  return { kind: row.kind, capabilities };
}

// ---------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------

/** `sqlite_master` lists views next to tables. */
export const SQLITE_RELATIONS_SQL = `
  SELECT name,
         CASE type WHEN 'view' THEN 'view' ELSE 'table' END AS kind
  FROM sqlite_master
  WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
  ORDER BY name
`;

/** PRAGMAs take no bind parameters, so the caller quotes the identifier. */
export function quoteSqlite(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export const sqliteTableInfoSql = (name: string): string => `PRAGMA table_info(${quoteSqlite(name)})`;
export const sqliteIndexListSql = (name: string): string => `PRAGMA index_list(${quoteSqlite(name)})`;
export const sqliteIndexInfoSql = (name: string): string => `PRAGMA index_info(${quoteSqlite(name)})`;
export const sqliteForeignKeyListSql = (name: string): string => `PRAGMA foreign_key_list(${quoteSqlite(name)})`;

// ---------------------------------------------------------------------------
// MySQL / MariaDB
// ---------------------------------------------------------------------------

/*
 * `information_schema.TABLES` reports `VIEW` for views over tables and views,
 * `BASE TABLE` otherwise. Neither `TABLES` nor `VIEWS` carries an updatability
 * flag (`IS_UPDATABLE` is ODBC result-set metadata, not a catalogue column —
 * MySQL 8.4 rejects it as unknown), so the bits are left to the server: every
 * view is reported as allowing DML and MySQL refuses what it cannot update.
 */
export const MYSQL_RELATIONS_SQL = `
  SELECT t.TABLE_NAME AS \`table\`,
         CASE t.TABLE_TYPE WHEN 'VIEW' THEN 'view' ELSE 'table' END AS kind,
         1 AS insertable,
         1 AS updatable,
         1 AS deletable
  FROM information_schema.TABLES t
  WHERE t.TABLE_SCHEMA = DATABASE()
    AND t.TABLE_TYPE IN ('BASE TABLE', 'VIEW')
  ORDER BY t.TABLE_NAME
`;

// ---------------------------------------------------------------------------
// MSSQL
// ---------------------------------------------------------------------------

/*
 * `sys.objects` type `U` is a user table, `V` a view. There is no catalogue
 * flag equivalent to `pg_relation_is_updatable`: SQL Server accepts DML on a
 * single-table view directly and only needs an INSTEAD OF trigger on a join or
 * aggregate. Views are therefore reported as writable (the driver answers),
 * except when an INSTEAD OF trigger exists but does not handle the verb —
 * `sys.triggers.type` bits: 1 = INSERT, 8 = DELETE, 16 = UPDATE.
 */
export const MSSQL_RELATIONS_SQL = `
  SELECT o.name AS "table",
         CASE WHEN RTRIM(o.type) = 'V' THEN 'view' ELSE 'table' END AS kind,
         CAST(CASE WHEN EXISTS (
           SELECT 1 FROM sys.triggers tr
           WHERE tr.parent_id = o.object_id AND tr.is_instead_of_trigger = 1
         ) AND NOT EXISTS (
           SELECT 1 FROM sys.triggers tr
           WHERE tr.parent_id = o.object_id AND tr.is_instead_of_trigger = 1 AND (tr.type & 1) <> 0
         ) THEN 0 ELSE 1 END AS bit) AS insertable,
         CAST(CASE WHEN EXISTS (
           SELECT 1 FROM sys.triggers tr
           WHERE tr.parent_id = o.object_id AND tr.is_instead_of_trigger = 1
         ) AND NOT EXISTS (
           SELECT 1 FROM sys.triggers tr
           WHERE tr.parent_id = o.object_id AND tr.is_instead_of_trigger = 1 AND (tr.type & 16) <> 0
         ) THEN 0 ELSE 1 END AS bit) AS updatable,
         CAST(CASE WHEN EXISTS (
           SELECT 1 FROM sys.triggers tr
           WHERE tr.parent_id = o.object_id AND tr.is_instead_of_trigger = 1
         ) AND NOT EXISTS (
           SELECT 1 FROM sys.triggers tr
           WHERE tr.parent_id = o.object_id AND tr.is_instead_of_trigger = 1 AND (tr.type & 8) <> 0
         ) THEN 0 ELSE 1 END AS bit) AS deletable
  FROM sys.objects o
  WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
  ORDER BY o.name
`;

/** Columns of tables and views alike (`sys.columns` covers both). */
export const MSSQL_OBJECT_COLUMNS_SQL = `
  SELECT o.name AS "table",
         c.name AS "name",
         LOWER(ty.name) AS "dataType",
         c.is_nullable AS "nullable",
         dc.definition AS "defaultValue",
         c.is_identity AS "isGenerated",
         CAST(CASE WHEN pk.column_id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS "isPrimaryKey",
         CAST(CASE WHEN uq.column_id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS "isUnique"
  FROM sys.objects o
  JOIN sys.columns c ON c.object_id = o.object_id
  JOIN sys.types ty ON ty.user_type_id = c.user_type_id
  LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
  LEFT JOIN (
    SELECT ic.object_id, ic.column_id
    FROM sys.indexes i
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
    WHERE i.is_primary_key = 1
  ) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id
  LEFT JOIN (
    SELECT ic.object_id, ic.column_id
    FROM sys.indexes i
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
    WHERE i.is_unique = 1 AND i.is_primary_key = 0
  ) uq ON uq.object_id = c.object_id AND uq.column_id = c.column_id
  WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
  ORDER BY o.name, c.column_id
`;

// ---------------------------------------------------------------------------
// Oracle
// ---------------------------------------------------------------------------

/** `?` is the owning schema (upper-case); an empty string means the current one. */
export const ORACLE_SCOPE = `COALESCE(NULLIF(?, ''), SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'))`;

/*
 * `all_tables` UNION `all_views` (materialised views are listed in
 * `all_views` and again in `all_mviews`). `all_views.read_only` is Oracle's own
 * verdict: `'Y'` means no DML through the view.
 */
const oracleScope = `COALESCE(NULLIF(?, ''), SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'))`;

/**
 * Knex counts every `?` in a raw statement, so the bindings array is sized from
 * the text itself; each one gets the same schema name.
 */
function bindEachPlaceholder(sql: string): (schema: string) => string[] {
  return (schema) => Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => schema);
}

export const ORACLE_RELATIONS_SQL = `
  WITH
    tables AS (
      SELECT t.table_name AS name, t.owner
      FROM all_tables t
      WHERE t.owner = ${oracleScope}
    ),
    views AS (
      SELECT v.view_name AS name, v.owner, v.read_only
      FROM all_views v
      WHERE v.owner = ${oracleScope}
    ),
    mviews AS (
      SELECT m.mview_name AS name, m.owner
      FROM all_mviews m
      WHERE m.owner = ${oracleScope}
    ),
    relations AS (
      SELECT t.name, t.owner,
             CASE
               WHEN mv.name IS NOT NULL THEN 'materialized view'
               WHEN v.name IS NOT NULL THEN 'view'
               ELSE 'table'
             END AS kind,
             CASE WHEN v.read_only = 'N' THEN 1 ELSE 0 END AS writable
      FROM tables t
      LEFT JOIN views v ON v.owner = t.owner AND v.name = t.name
      LEFT JOIN mviews mv ON mv.owner = t.owner AND mv.name = t.name
      UNION
      SELECT v.name, v.owner,
             CASE WHEN mv.name IS NOT NULL THEN 'materialized view' ELSE 'view' END AS kind,
             CASE WHEN v.read_only = 'N' THEN 1 ELSE 0 END AS writable
      FROM views v
      LEFT JOIN tables t ON t.owner = v.owner AND t.name = v.name
      LEFT JOIN mviews mv ON mv.owner = v.owner AND mv.name = v.name
      WHERE t.name IS NULL
    )
  SELECT r.name AS "table",
         r.kind AS kind,
         CASE WHEN r.kind IN ('view', 'foreign table') AND r.writable = 1 THEN 1 ELSE 0 END AS insertable,
         CASE WHEN r.kind IN ('view', 'foreign table') AND r.writable = 1 THEN 1 ELSE 0 END AS updatable,
         CASE WHEN r.kind IN ('view', 'foreign table') AND r.writable = 1 THEN 1 ELSE 0 END AS deletable
  FROM relations r
  ORDER BY r.name
`;

/**
 * Columns of tables, views and materialised views: `all_tab_cols` already spans
 * all three, so the old `NOT EXISTS all_views` filter (which hid every view
 * column) is gone.
 *
 * A `number` column keeps its precision, the way `oracleTypeName` spells an
 * argument type: Oracle has no boolean type, so a boolean is a `number(1)`, and
 * that precision is all the serializer has to recognise it by (`sql/serialize.ts`).
 */
export const ORACLE_OBJECT_COLUMNS_SQL = `
  SELECT c.table_name AS "table",
         c.column_name AS "name",
         CASE
           WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL THEN
             CASE WHEN NVL(c.data_scale, 0) = 0
               THEN 'number(' || c.data_precision || ')'
               ELSE 'number(' || c.data_precision || ',' || c.data_scale || ')'
             END
           ELSE LOWER(c.data_type)
         END AS "dataType",
         CASE c.nullable WHEN 'Y' THEN 1 ELSE 0 END AS "nullable",
         c.data_default AS "defaultValue",
         CASE WHEN ic.column_name IS NOT NULL OR c.virtual_column = 'YES' THEN 1 ELSE 0 END AS "isGenerated",
         CAST(CASE WHEN pk.column_name IS NULL THEN 0 ELSE 1 END AS NUMBER(1)) AS "isPrimaryKey",
         CAST(0 AS NUMBER(1)) AS "isUnique"
  FROM all_tab_cols c
  LEFT JOIN all_tab_identity_cols ic
    ON ic.owner = c.owner AND ic.table_name = c.table_name AND ic.column_name = c.column_name
  LEFT JOIN (
    SELECT acc.owner, acc.table_name, acc.column_name
    FROM all_constraints ac
    JOIN all_cons_columns acc
      ON acc.owner = ac.owner AND acc.constraint_name = ac.constraint_name AND acc.table_name = ac.table_name
    WHERE ac.constraint_type = 'P'
  ) pk ON pk.owner = c.owner AND pk.table_name = c.table_name AND pk.column_name = c.column_name
  WHERE c.owner = ${ORACLE_SCOPE}
    AND c.hidden_column = 'NO'
  ORDER BY c.table_name, c.column_id
`;

/** The catalogue for an engine (SQLite and PostgreSQL are handled in `schema.ts`). */
export function viewCatalog(dialect: string): ViewCatalog | undefined {
  switch (specFor(dialect).family) {
    case 'mysql':
      return { relationsSql: MYSQL_RELATIONS_SQL };
    case 'mssql':
      return { relationsSql: MSSQL_RELATIONS_SQL, columnsSql: MSSQL_OBJECT_COLUMNS_SQL };
    case 'oracle':
      return {
        relationsSql: ORACLE_RELATIONS_SQL,
        relationsBindings: bindEachPlaceholder(ORACLE_RELATIONS_SQL),
        columnsSql: ORACLE_OBJECT_COLUMNS_SQL,
        columnsBindings: (schema) => [schema],
      };
    default:
      return undefined;
  }
}

function normaliseKind(value: unknown): RelationKind {
  switch (String(value ?? 'table').toLowerCase()) {
    case 'view':
      return 'view';
    case 'materialized view':
    case 'materialised view':
      return 'materialized view';
    case 'foreign table':
      return 'foreign table';
    default:
      return 'table';
  }
}

/** Runs the catalogue query; `query` is `schema.ts`'s driver wrapper. */
export async function readRelations(
  query: (sql: string, bindings?: string[]) => Promise<Record<string, unknown>[]>,
  catalog: ViewCatalog,
  schema: string,
): Promise<RelationRow[]> {
  const rows = await query(catalog.relationsSql, catalog.relationsBindings?.(schema));
  // Oracle returns unpadded CHAR/VARCHAR values; any other engine may fold the
  // aliased keys (`kind`) differently, so both spellings are accepted.
  return rows.map((row) => ({
    name: String(row.name ?? row.table ?? row.TABLE ?? ''),
    kind: normaliseKind(row.kind ?? row.KIND),
    insertable: row.insertable ?? row.INSERTABLE,
    updatable: row.updatable ?? row.UPDATABLE,
    deletable: row.deletable ?? row.DELETABLE,
  }));
}
