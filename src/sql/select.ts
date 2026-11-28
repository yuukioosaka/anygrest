import type { Knex as KnexInstance } from 'knex';
import type { ColumnMeta, TableMeta } from '../db/schema.js';
import { AnygrestError } from '../errors.js';
import type { ColumnNode, JsonPath, SelectNode } from '../query/ast.js';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

export function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw AnygrestError.badRequest(
      `invalid identifier '${name}'`,
      'Identifiers must match [A-Za-z_$][A-Za-z0-9_$]*',
    );
  }
  return name;
}

/**
 * Renders `expr::type` for the engine. SQLite has no `::` and only a handful of
 * type names (its columns are dynamically typed anyway), so the cast becomes
 * `CAST(expr AS type)`. Every other engine accepts PostgreSQL's syntax.
 */
export function castExpression(knex: KnexInstance, expression: string, type: string): string {
  const dialect = (knex.client as unknown as { dialect?: string }).dialect ?? '';
  if (dialect.startsWith('sqlite') || dialect.startsWith('better-sqlite')) {
    if (!SQLITE_TYPES.has(type.toLowerCase())) {
      throw new AnygrestError(400, '42704', `type "${type}" does not exist`);
    }
    return `CAST(${expression} AS ${type.toLowerCase()})`;
  }
  return `${expression}::${type}`;
}

/** SQLite type names usable with `CAST` (https://sqlite.org/lang_expr.html). */
const SQLITE_TYPES = new Set(['text', 'integer', 'real', 'numeric', 'blob']);

export function findColumn(table: TableMeta, name: string): ColumnMeta {
  const column = table.columns.find((candidate) => candidate.name === name);
  if (!column) {
    throw new AnygrestError(400, '42703', `column ${table.name}.${name} does not exist`);
  }
  return column;
}

/**
 * A private alias for a hidden copy of an already-projected column. Rows are
 * shaped afterwards, so the exact name only has to be unique per statement and
 * a valid identifier.
 */
function renamedProjection(name: string, list: Array<string | KnexInstance.Raw>): string {
  const taken = new Set(list.map((item) => projectedAlias(item)));
  let candidate = `__anygrest_${name}`;
  for (let index = 2; taken.has(candidate); index += 1) candidate = `__anygrest_${name}_${index}`;
  return candidate;
}

/**
 * Renders the JSON access of a column (`data->>name`). PostgreSQL, MySQL /
 * MariaDB, SQL Server and Oracle all accept `->` / `->>`, so no dialect
 * rewriting is needed. SQLite has the operators but not for this purpose (its
 * `->` is a pointer access), so the engine reports it.
 */
export function jsonExpression(knex: KnexInstance, source: string, path: JsonPath): string {
  // `source` is already quoted by the caller unless it is qualified.
  const arrow = path.kind === 'text' ? '->>' : '->';
  const key = path.key.replace(/'/g, "''");
  const text = `${source} ${arrow} '${key}'`;
  if (isSqlite(knex)) {
    // SQLite has `->` / `->>`, but its `->` is a pointer operator that only
    // accepts JSON array indexes, so both forms go through `json_extract`.
    return `json_extract(${source}, '$.${key}')`;
  }
  return text;
}

function isSqlite(knex: KnexInstance): boolean {
  const dialect = (knex.client as unknown as { dialect?: string }).dialect ?? '';
  return dialect.startsWith('sqlite');
}

/** The alias `name`, or a numbered variant when the select already uses it. */
function uniqueAlias(name: string, list: Array<string | KnexInstance.Raw>): string {
  const taken = list.map((item) => projectedAlias(item));
  if (!taken.includes(name)) return name;
  let candidate = `${name}_1`;
  for (let index = 2; taken.includes(candidate); index += 1) candidate = `${name}_${index}`;
  return candidate;
}

/** The alias a compiled select item projects (`... as <alias>`). */
function projectedAlias(item: string | KnexInstance.Raw): string | null {
  const raw = item as { toSQL?: () => { sql: string } };
  const sql = typeof raw.toSQL === 'function' ? raw.toSQL().sql : String(item);
  const match = /\s+as\s+[\`"\[]?([A-Za-z0-9_$]+)[\`"\]]?$/.exec(sql);
  return match ? match[1]! : null;
}

/**
 * Builds the SQL select list for one table.
 *
 * `requiredColumns` (join keys used for stitching embeds) are always included,
 * even when the query selects an explicit column list.
 */
export function buildSelectList(
  table: TableMeta,
  select: SelectNode[],
  knex: KnexInstance,
  prefix?: string,
  requiredColumns: string[] = [],
  /** Aggregates are compiled separately by the dialect (see `read.ts`). */
  ignoreAggregates = false,
): Array<string | KnexInstance.Raw> {
  const list: Array<string | KnexInstance.Raw> = [];
  const seen = new Set<string>();
  const wantsAllColumns =
    select.length === 0 ||
    select.some((node) => node.kind === 'column' && (node.column === '*' || node.aggregate === 'count'));

  if (wantsAllColumns) {
    // Expanded explicitly (instead of `*`) so required join keys can be added.
    for (const column of table.columns) {
      seen.add(column.name);
      list.push(prefix ? `${prefix}.${column.name}` : column.name);
    }
  } else {
    for (const node of select) {
      if (node.kind !== 'column' || node.column === '*') continue;
      if (node.aggregate) {
        if (ignoreAggregates) continue;
        // `count` is the only aggregate anygrest serves; the count itself is
        // fetched by a dedicated query, the placeholder keeps the row shape.
        const alias = node.alias || 'count';
        list.push(knex.raw('0 as ??', [alias]));
        continue;
      }
      const column = findColumn(table, node.column);
      const seenKey = `${column.name}::${node.cast ?? ''}::${node.jsonPath ? `${node.jsonPath.kind}${node.jsonPath.key}` : ''}`;
      if (seen.has(seenKey)) continue;
      seen.add(seenKey);
      const source = prefix ? `${prefix}.${column.name}` : column.name;
      const aliased = node.alias && node.alias !== column.name ? { alias: node.alias } : null;
      if (node.jsonPath) {
        // PostgREST names the projected value after the key (`data->>name` is
        // `name`) and always aliases it: the expression has no usable name.
        const expression = jsonExpression(knex, source, node.jsonPath);
        const name = aliased?.alias ?? node.alias ?? node.jsonPath.key;
        list.push(knex.raw('?? as ??', [knex.raw(expression), uniqueAlias(name, list)]));
        continue;
      }
      if (node.cast) {
        // A cast expression would be named after the SQL text, so it is always
        // given the column's own name (what PostgREST returns).
        const expression = castExpression(knex, knex.client.wrapIdentifier(source, {}), node.cast);
        // Some drivers (SQL Server) keep the last duplicate of a repeated
        // column name as an array; a name already projected is only aliased.
        const duplicate = list.some((item) => projectedAlias(item) === column.name);
        list.push(
          knex.raw(`?? as ??`, [
            knex.raw(expression),
            aliased?.alias ?? (duplicate ? renamedProjection(column.name, list) : column.name),
          ]),
        );
        continue;
      }
      const projected = prefix ? `${prefix}.${column.name}` : column.name;
      const repeated = list.some((item) => projectedAlias(item) === (aliased?.alias ?? column.name));
      if (aliased) {
        list.push(knex.raw('?? as ??', [source, aliased.alias]));
      } else if (repeated) {
        // `select=id,title` plus an internal `title` join key: the driver would
        // fold both into an array under `title` (SQL Server), so the hidden copy
        // is given a private name and stripped from the row afterwards.
        list.push(knex.raw('?? as ??', [source, renamedProjection(column.name, list)]));
      } else {
        list.push(projected);
      }
    }
  }

  for (const required of requiredColumns) {
    if (seen.has(required)) continue;
    // A cast can project a column under its own name (`id::text`), which the
    // stitcher must not overwrite with the raw join key.
    if (list.some((item) => projectedAlias(item) === required)) continue;
    seen.add(required);
    list.push(prefix ? `${prefix}.${required}` : required);
  }

  return list;
}

/** Columns referenced by a select clause, used for validation and column hints. */
export function selectedColumnNames(select: SelectNode[]): string[] {
  const names: string[] = [];
  for (const node of select) {
    if (node.kind === 'column' && node.column !== '*') names.push(node.column);
  }
  return names;
}

/**
 * Splits a select tree into the `count` aggregates it requests.
 *
 * PostgREST turns such a select into a `count(*) [as alias]` (with the parent
 * join keys added by the embed) and, outside an embed, refuses it with
 * `PGRST123`. The caller decides which of the two to do.
 */
export function splitAggregates(select: SelectNode[]): { counts: ColumnNode[]; rest: SelectNode[] } {
  const counts: ColumnNode[] = [];
  const rest: SelectNode[] = [];
  for (const node of select) {
    if (node.kind === 'column' && node.aggregate === 'count') counts.push(node);
    else rest.push(node);
  }
  return { counts, rest };
}
