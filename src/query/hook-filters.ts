/**
 * Filters a `hooks.beforeRead` callback adds to a table read or write, and the
 * logic that ANDs them onto the request's own filters (`query.filters`).
 *
 * Each entry is one filter written the way a query string writes it: a key
 * (`column`, `column::cast`, `data->>key`, `embed.column`) and a value
 * (`eq.1`, `in.(a,b)`, `is.null`, ...). The entries go through the same
 * parser as a request's filters, so operators, values and casts behave the
 * same, and they are validated against the schema cache like any other
 * filter: a callback naming a column the table lacks fails the request with
 * `PGRST204` instead of reaching the database.
 */
import type { FilterNode, QueryAST } from './ast.js';
import { parseFilters, splitCast, splitJsonPath, validateFilters } from './parser.js';
import type { FilterSchema } from './parser.js';
import type { SchemaCache } from '../db/schema.js';
import { AnygrestError } from '../errors.js';
import { relationMatcher, relationNameResolution } from './request.js';

/** One filter a `beforeRead` callback adds to the request's WHERE clause. */
export interface HookFilter {
  /** The filter key: a column, `column::cast`, a JSON path (`data->>key`) or `<embed>.<column>`. */
  column: string;
  /** The filter value, written like a query-string value (`eq.1`, `in.(a,b)`, `is.null`). */
  value: string;
}

/**
 * Turns a `beforeRead` result into `FilterNode`s and ANDs them onto
 * `query.filters`. A filter that does not parse is a `PGRST100` and a filter
 * naming a column the table lacks is a `PGRST204`, both raised before the
 * database is touched. A filter that tests an embedded resource as a whole
 * (`comments.is.null`) is refused: hook filters test the routed table's
 * columns, or an embed's columns through a dotted key.
 */
export function applyHookFilters(
  query: QueryAST,
  filters: readonly HookFilter[] | undefined,
  schema: SchemaCache,
): void {
  if (!filters || filters.length === 0) return;
  const dialect = schema.dialectName ?? schema.dialect;
  const added: FilterNode[] = [];
  for (const filter of filters) {
    const parsed = parseFilters(new URLSearchParams([[filter.column, filter.value]]));
    if (!parsed) continue;
    const node = resolveFilter(parsed);
    if (isWholeEmbedTest(node, query.table, schema)) {
      throw new AnygrestError(
        400,
        'PGRST100',
        `hook filter '${filter.column}=${filter.value}' names an embedded resource, not a column`,
        null,
        null,
      );
    }
    validateHookFilter(node, query.table, schema, dialect);
    added.push(node);
  }
  if (added.length === 0) return;
  const children: FilterNode[] = query.filters ? [query.filters, ...added] : [...added];
  query.filters = children.length === 1 ? children[0]! : { kind: 'logic', operator: 'and', negated: false, children };
}

/**
 * `parseFilters` leaves a JSON path and a cast on the condition's `column`
 * (the request parser splits them out afterwards): move them onto the
 * condition so the filter renders like the request's own
 * (`data ->> 'key' = 'a'`).
 */
function resolveFilter(node: FilterNode): FilterNode {
  if (node.kind === 'condition') {
    if (node.jsonPath !== undefined || node.cast !== undefined) return node;
    const { column: source, jsonPath } = splitJsonPath(node.column);
    const { column, cast } = splitCast(source);
    if (column === node.column && jsonPath === undefined && cast === undefined) return node;
    return {
      ...node,
      column,
      ...(jsonPath ? { jsonPath } : {}),
      ...(cast ? { cast } : {}),
    };
  }
  if (node.kind === 'not') return { ...node, child: resolveFilter(node.child) };
  if (node.kind === 'logic') return { ...node, children: node.children.map(resolveFilter) };
  return node;
}

/**
 * `<name>=is.null` on a plain column, which for a column of the routed table
 * is an ordinary NULL test and for an embed's name is the whole-embed test
 * `applyNullEmbedFilters` would make of a request filter. Only the latter is
 * refused here.
 */
function isWholeEmbedTest(node: FilterNode, table: string, schema: SchemaCache): boolean {
  if (node.kind === 'condition') {
    if (node.operator !== 'is' || node.value !== null) return false;
    if (node.jsonPath !== undefined || node.cast !== undefined) return false;
    const name = node.column;
    if (name.includes('->') || name.includes('.')) return false;
    return relationMatcher(table, schema)(name);
  }
  if (node.kind === 'not') return isWholeEmbedTest(node.child, table, schema);
  return false;
}

/**
 * Validates a hook filter against the schema cache. A dotted key naming a
 * relation of the routed table (`comments.body`) is checked against that
 * embed's table, like the request's own `<embed>.<column>` filter; every
 * other key is checked against the routed table.
 */
function validateHookFilter(node: FilterNode, table: string, schema: SchemaCache, dialect: string): void {
  const filterSchema = schema as unknown as FilterSchema;
  if (node.kind === 'logic') {
    for (const child of node.children) validateHookFilter(child, table, schema, dialect);
    return;
  }
  if (node.kind === 'not') {
    validateHookFilter(node.child, table, schema, dialect);
    return;
  }
  validateFilters(node, dottedRelation(node, table, schema) ?? table, filterSchema, dialect);
}

function dottedRelation(node: FilterNode, table: string, schema: SchemaCache): string | undefined {
  if (node.kind !== 'condition') return undefined;
  const dot = node.column.indexOf('.');
  if (dot === -1 || node.column.startsWith('"')) return undefined;
  const head = node.column.slice(0, dot);
  if (schema.table(table)?.columns.some((column) => column.name === head)) return undefined;
  if (relationMatcher(table, schema)(head)) return head;
  return relationNameResolution(schema, schema.table(table), head)?.table;
}
