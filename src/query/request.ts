import { QueryParseError } from './ast.js';
import type {
  ColumnNode,
  FilterNode,
  QueryAST,
  SelectNode,
} from './ast.js';
import type { SchemaCache, TableMeta } from '../db/schema.js';
import { filtersFromParams } from '../sql/filters.js';
import {
  embeddedParams,
  isControlKey,
  isLogicKey,
  parseEmbeddedFilters,
  parseFilters,
  parseNonNegativeInt,
  parseOrder,
  parsePrefer,
  parseQuery,
  parseSelect,
  validateFilters,
} from './parser.js';
import type { FilterSchema, ParseOptions } from './parser.js';

/**
 * Reads a PostgREST style request (method + URL search + headers + body) into
 * the AST consumed by the SQL builder.
 */
export function parseRequest(
  table: string,
  method: string,
  search: URLSearchParams,
  headers: Headers,
  body: unknown,
  schema?: SchemaCache,
): { query: QueryAST | null; mutation: MutationRequest | null; prefer: ReturnType<typeof parsePrefer>; insertedColumns?: string[] } {
  const prefer = parsePrefer(headers.get('prefer'));
  const upper = method.toUpperCase();

  if (upper === 'GET' || upper === 'HEAD') {
    return {
      query: parseReadQuery(table, search, headers, schema),
      mutation: null,
      prefer,
    };
  }

  const mutationBase = parseMutationBase(search, prefer, table, schema, upper !== 'PATCH');
  // `Prefer: resolution=...` only applies to inserts; on other methods the
  // parser drops it so `Preference-Applied` is not echoed back.
  if (upper !== 'POST') mutationBase.prefer.resolution = null;

  if (upper === 'POST') {
    const source = normalizeInsertBody(body);
    // `Prefer: ignore-missing`: a row is reduced to the columns the whole batch
    // carries, so a column only some rows name is left to its default.
    const rows = prefer.missing === 'ignore' ? alignInsertColumns(source) : source;
    return {
      query: null,
      // Columns written by the insert become the ones read back by the
      // representation (PostgREST puts them on the AST as `columns`).
      mutation: { kind: 'insert', table, rows, base: { ...mutationBase, columns: insertColumns(rows) } },
      prefer,
      insertedColumns: insertColumns(source),
    };
  }
  if (upper === 'PATCH') {
    return {
      query: null,
      mutation: { kind: 'update', table, patch: normalizePatchBody(body), base: mutationBase },
      prefer,
    };
  }
  if (upper === 'DELETE') {
    return { query: null, mutation: { kind: 'delete', table, base: mutationBase }, prefer };
  }

  return { query: null, mutation: null, prefer };
}

export function parseReadQuery(
  table: string,
  search: URLSearchParams,
  headers?: Headers,
  schema?: Pick<SchemaCache, "table">,
): QueryAST {
  const { options, applyControls } = selectOptions(table, schema);
  const query = parseQuery(search, options);
  const embeddings = parseEmbeddings(search);
  applyControls(query.select, embeddings);
  const prefer = parsePrefer(headers?.get('prefer') ?? null);
  const withCount = prefer.count ? { ...query, count: prefer.count } : query;
  const ambient = parseAmbientFilters(search, table, schema);
  const ambientFilters = ambient.size > 0 ? { ambientFilters: ambient } : {};
  const ast: QueryAST = { ...withCount, table, embeddings, ...ambientFilters };
  // PostgREST plans every filter (root and embedded) before building SQL, so an
  // unknown column or a duplicated key is refused there too.
  validateFilterRequest(ast, search, schema);
  return ast;
}

/** A top-level key that is a filter of the routed table (`?id=eq.1`). */
function isRootFilterKey(key: string, isRelation: (name: string) => boolean): boolean {
  if (key === 'apikey' || isLogicKey(key) || isControlKey(key, isRelation)) return false;
  return true;
}

/**
 * Checks the filters of a query against the schema cache: the routed table's
 * own filters and every embed named by a control (`comments.body=eq.x`).
 */
function validateFilterRequest(
  query: QueryAST,
  search: URLSearchParams,
  schema?: Pick<SchemaCache, 'table'>,
): void {
  if (!schema) return;
  const dialect = (schema as { dialect?: string }).dialect ?? 'postgres';
  const isRelation = relationMatcher(query.table, schema);
  const entityFilters: Array<{ table: string; filters: FilterNode | null }> = [
    { table: query.table, filters: query.filters },
  ];
  // An ambient filter (`comments.body=eq.x` applied to the embed) fails on the
  // table it lands on; without an embed it is the routed table that answers.
  const seen = new Set<string>();
  for (const [key, value] of search.entries()) {
    if (!isRootFilterKey(key, isRelation)) continue;
    const root = filtersFromParams({ [key]: value }, new Set<string>());
    const target = relationForFilterKey(key, query.table, schema, isRelation);
    entityFilters.push({ table: target ?? query.table, filters: root });
  }
  for (const control of query.embeddings ?? []) {
    for (const key of Object.keys(control.filters)) {
      if (seen.has(`${control.table}.${key}`)) {
        throw new QueryParseError(`failed to parse filter (${key}): the '${key}' parameter is repeated`);
      }
      seen.add(`${control.table}.${key}`);
    }
    const filters = parseEmbeddedFilters(control);
    if (filters) entityFilters.push({ table: control.table, filters });
  }
  for (const [table, filters] of query.ambientFilters ?? []) {
    entityFilters.push({ table, filters });
  }
  for (const entry of entityFilters) {
    validateFilters(entry.filters ?? null, entry.table, schema as FilterSchema, dialect);
  }
}

/** The embed a dotted filter key targets, if the key names a reachable relation. */
function relationForFilterKey(
  key: string,
  table: string,
  schema: Pick<SchemaCache, 'table'>,
  isRelation: (name: string) => boolean,
): string | undefined {
  const dot = key.indexOf('.');
  if (dot === -1) return undefined;
  const head = key.slice(0, dot);
  // A key that is a column of the routed table (`posts.title`) stays on it.
  if (schema.table(table)?.columns.some((column) => column.name === head)) return undefined;
  return isRelation(head) ? head : undefined;
}

/**
 * Parser options for a select: a relation name resolves against the schema, and
 * its embedding controls (`comments.select=...`) nest from that relation.
 */
function selectOptions(
  table: string,
  schema?: Pick<SchemaCache, 'table'>,
): { options: ParseOptions; applyControls: (nodes: SelectNode[], controls: EmbeddedControl[], startPath?: string[]) => void } {
  let path = [table];
  const options: ParseOptions = schema
    ? {
        colonSeparated: false,
        // Nested relations may be named by a top-level logic tree
        // (`or=(comments.body.eq.x,...)`); the matcher uses the routed table.
        isRelation: (name: string) =>
          relationMatcher(table, schema)(name) || schema.table(name) !== undefined,
        isRelationDepth: relationDepthMatcher(
          table,
          schema,
          () => path,
          (next) => {
            path = next;
          },
        ),
      }
    : {};
  const applyControls = (nodes: SelectNode[], controls: EmbeddedControl[], startPath?: string[]): void => {
    // The embedding of `comments` lives at `path`, so its own select nests from
    // there (`comments.select=posts(...)`), not from the route.
    const depth = startPath && startPath.length > 1 ? startPath.length : undefined;
    applyEmbeddings(nodes, controls, {
      ...(options.isRelationDepth ? { isRelationDepth: options.isRelationDepth } : {}),
      ...(depth !== undefined ? { startDepth: depth } : {}),
    });
  };
  return { options, applyControls };
}

/**
 * Parameters that name a table any level of the embed tree can reach
 * (`comments.author_id=eq.1` on `posts`). PostgREST applies them to every such
 * embed and keeps them out of `LogicTreeRoot`, so they are parsed apart from the
 * routed entity's filters.
 */
export function parseAmbientFilters(
  search: URLSearchParams,
  table: string,
  schema?: Pick<SchemaCache, 'table'>,
): Map<string, FilterNode> {
  const ambient = new Map<string, FilterNode>();
  if (!schema) return ambient;
  const root = schema.table(table);
  if (!root) return ambient;

  const reachable = reachableTables(root, schema);
  const params = new Map<string, Record<string, string>>();
  for (const [key, value] of search.entries()) {
    const dot = key.indexOf('.');
    if (dot === -1) continue;
    const name = key.slice(0, dot);
    const rest = key.slice(dot + 1);
    // `not` starts a top-level negation; controls never use a nested name.
    if (name === 'not') continue;
    // `comments.select` and friends are controls, not filters.
    if (CONTROL_PARAMS.has(rest) || LOGIC_PARAMS.has(rest)) continue;
    const meta = schema.table(name);
    if (!meta || meta.name === root.name || !reachable.has(meta.name)) continue;
    // A table that is never embedded in this request is `PGRST108`, raised when
    // the controls are applied (`buildEmbeddedFilterMap`).
    const controls = params.get(name) ?? {};
    controls[rest] = value;
    params.set(name, controls);
  }

  // A logic term naming an embed column (`or=(comments.body.ilike.x,id.eq.9)`)
  // is dropped from the root filter tree and re-applied to its embed. A
  // `not.or` / `not.and` tree keeps its `not.` prefix on the term.
  for (const key of LOGIC_PARAMS) {
    const negateKey = key.startsWith('not.');
    for (const value of search.getAll(key)) {
      for (const term of embeddedParams(value)) {
        const meta = schema.table(term.table);
        if (!meta || meta.name === root.name || !reachable.has(meta.name)) continue;
        const controls = params.get(term.table) ?? {};
        const negated = negateKey !== term.negated;
        controls[term.key] = `${negated ? 'not.' : ''}${term.value}`;
        params.set(term.table, controls);
      }
    }
  }

  for (const [name, controls] of params) {
    const meta = schema.table(name);
    if (!meta) continue;
    const columns = new Set(meta.columns.map((column) => column.name));
    const filters = filtersFromParams(controls, columns);
    if (filters) ambient.set(name, filters);
  }
  return ambient;
}

const CONTROL_PARAMS = new Set(['select', 'order', 'limit', 'offset']);
const LOGIC_PARAMS = new Set(['or', 'and', 'not.or', 'not.and']);

/** Tables an embed tree rooted at `table` can reach, through any number of hops. */
function reachableTables(root: TableMeta, schema: Pick<SchemaCache, 'table'>): Set<string> {
  const seen = new Set<string>([root.name]);
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const relation of [...current.forward, ...current.reverse]) {
      const next = relation.sourceTable === current.name ? relation.targetTable : relation.sourceTable;
      if (seen.has(next)) continue;
      seen.add(next);
      const meta = schema.table(next);
      if (meta) queue.push(meta);
    }
  }
  return seen;
}

// ---------------------------------------------------------------------------
// embedded relation controls (`comments.order=...`, `comments.body=eq.x`)
// ---------------------------------------------------------------------------

export interface EmbeddedControl {
  table: string;
  select?: string;
  order?: string;
  limit?: string;
  offset?: string;
  filters: Record<string, string>;
  logic: Record<string, string>;
}

export function parseEmbeddings(search: URLSearchParams): EmbeddedControl[] {
  const controls = new Map<string, EmbeddedControl>();

  for (const [key, value] of search.entries()) {
    const dot = key.indexOf('.');
    if (dot === -1) continue;
    const table = key.slice(0, dot);
    const rest = key.slice(dot + 1);
    if (table === 'not') continue;

    const control = controls.get(table) ?? { table, filters: {}, logic: {} };
    if (rest === 'select') control.select = value;
    else if (rest === 'order') control.order = value;
    else if (rest === 'limit') control.limit = value;
    else if (rest === 'offset') control.offset = value;
    else if (rest === 'or' || rest === 'and' || rest === 'not.or' || rest === 'not.and') {
      control.logic[rest] = value;
    } else control.filters[rest] = value;
    controls.set(table, control);
  }

  return [...controls.values()];
}

export interface ApplyEmbeddingsOptions {
  /** Resolves the embeds of a control's own `select` (`comments.select=users(name)`). */
  isRelationDepth?: (name: string, depth: number) => boolean;
  /** Relation path of the first segment being walked (see `relationDepthMatcher`). */
  startPath?: string[];
  /** Nesting depth of the controlled embed (`comments.select` parses at its depth). */
  startDepth?: number;
}

export function applyEmbeddings(
  nodes: SelectNode[],
  controls: EmbeddedControl[],
  options: ApplyEmbeddingsOptions = {},
): void {
  for (const control of controls) {
    for (const node of nodes) {
      if (node.kind !== 'relation') continue;
      if (node.alias !== control.table && node.table !== control.table) continue;

      if (control.select) {
        // A control's select is relative to the embed's own entity, so the
        // depth matcher continues from the relation instead of the route.
        const depth = options.startDepth ?? options.startPath?.length;
        node.children = parseSelect(control.select, {
          colonSeparated: false,
          ...(options.isRelationDepth ? { isRelationDepth: options.isRelationDepth } : {}),
          ...(depth !== undefined ? { depth } : {}),
        });
      }
      node.orders = parseOrder(control.order);
      // `comments.limit=1.0` is ignored, like `?limit=1.0` (PostgREST compares it
      // back to its own rendering of the integer).
      const limit = parseNonNegativeInt(control.limit, 'limit');
      const offset = parseNonNegativeInt(control.offset, 'offset');
      if (limit !== undefined) node.limit = limit;
      if (offset !== undefined) node.offset = offset;
    }
  }
}


/**
 * Validates embeds while `select` is parsed: PostgREST resolves every segment
 * against the previous segment, so `users(posts(...))` nests `posts` under
 * `users`. A name that is a column of the parent segment's entity (or that is
 * not a table at all) is not an embed and is let through untouched.
 */
export function relationDepthMatcher(
  table: string,
  schema: Pick<SchemaCache, 'table'>,
  getPath: () => string[] = () => [table],
  setPath: (path: string[]) => void = () => {},
): (name: string, depth: number) => boolean {
  return (name, depth) => {
    const path = getPath();
    while (path.length > depth + 1) path.pop();
    const parent = schema.table(path[path.length - 1] ?? table);

    const related =
      parent !== undefined &&
      [...parent.forward, ...parent.reverse].some((rel) =>
        rel.sourceTable === parent.name ? rel.targetTable === name : rel.sourceTable === name,
      );
    if (related) {
      path.push(name);
      setPath(path);
      return true;
    }

    const isColumn =
      parent !== undefined && parent.columns.some((column) => column.name === name.toLowerCase());
    if (isColumn || depth === 0) {
      // A column on the parent, or a filter-like name at the top level.
      path.push(name);
      setPath(path);
      return true;
    }

    throw new QueryParseError(
      `Could not find a relationship between the requested and embedded resource '${name}'`,
      400,
      'PGRST200',
    );
  };
}

/** True for the target table name of a relation the routed entity can embed. */
export function relationMatcher(
  table: string,
  schema: Pick<SchemaCache, "table">,
): (name: string) => boolean {
  return (name) => {
    const meta = schema.table(table);
    if (!meta) return false;
    return [...meta.forward, ...meta.reverse].some((rel) =>
      rel.sourceTable === meta.name ? rel.targetTable === name : rel.sourceTable === name,
    );
  };
}

// ---------------------------------------------------------------------------
// mutations
// ---------------------------------------------------------------------------

export interface MutationBase {
  filters: FilterNode | null;
  select: SelectNode[];
  orders: ReturnType<typeof parseOrder>;
  limit?: number;
  onConflict?: string[];
  columns?: string[];
  embeddings: EmbeddedControl[];
  prefer: ReturnType<typeof parsePrefer>;
}

export interface MutationRequest {
  kind: 'insert' | 'update' | 'delete';
  table: string;
  base: MutationBase;
  rows?: Record<string, unknown>[];
  patch?: Record<string, unknown>;
}

function parseMutationBase(
  search: URLSearchParams,
  prefer: MutationBase['prefer'],
  table: string,
  schema: Pick<SchemaCache, "table"> | undefined,
  /** `false` for an update: only plain columns and aliases can be selected. */
  embeds = true,
): MutationBase {
  const embeddings = parseEmbeddings(search);
  const { options, applyControls } = selectOptions(table, schema);
  const select = parseSelect(search.get('select') ?? '*', options);
  applyControls(select, embeddings);
  // An update returns the written rows; a joined embed cannot be read back with
  // `RETURNING`, so the select is restricted to plain columns (PostgREST reads
  // the row back through a CTE and can join them).
  if (!embeds) restrictToColumns(select);

  const limit = search.get('limit');
  const onConflict = search.get('on_conflict');
  const filters = parseFilters(search, {
    isRelation: schema === undefined ? undefined : relationMatcher(table, schema),
  });

  // A PATCH/DELETE filters the rows it writes: the filters are resolved before
  // the statement is built, so a key that is not a column cannot reach the
  // whole table (PostgREST plans the mutation's filters too, `Plan.hs:906-919`).
  if (schema) {
    validateFilters(filters, table, schema, (schema as { dialect?: string }).dialect ?? 'postgres');
  }

  return {
    filters,
    select,
    orders: parseOrder(search.get('order')),
    embeddings,
    prefer,
    ...(limit !== null && limit !== '' ? { limit: Number(limit) } : {}),
    ...(onConflict ? { onConflict: splitList(onConflict) } : {}),
  };
}

/** Keeps the column nodes of a select, in place (relations and aggregates go). */
function restrictToColumns(nodes: SelectNode[]): void {
  const kept = nodes.filter((node): node is ColumnNode => node.kind === 'column' && !node.aggregate);
  nodes.splice(0, nodes.length, ...kept);
}

function splitList(input: string): string[] {
  return input
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function normalizeInsertBody(body: unknown): Record<string, unknown>[] {
  const list = Array.isArray(body) ? body : [body];
  if (list.length === 0) {
    throw new Error('POST body must not be an empty array');
  }
  return list.map((row) => assertObject(row));
}

function assertObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('request body must be a JSON object or an array of objects');
  }
  return value as Record<string, unknown>;
}

function normalizePatchBody(body: unknown): Record<string, unknown> {
  const rows = (Array.isArray(body) ? body : [body]).map((row) => assertObject(row));
  const merged: Record<string, unknown> = {};
  for (const row of rows) Object.assign(merged, row);
  return merged;
}

/** `missing=ignore`: every row keeps only the columns the whole batch carries. */
function alignInsertColumns(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (rows.length <= 1) return rows;
  const shared = new Set(Object.keys(rows[0]!));
  for (const row of rows) {
    for (const key of [...shared]) if (!(key in row)) shared.delete(key);
  }
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => shared.has(key))));
}

/** Columns the insert writes, in the order they first appear. */
function insertColumns(rows: Record<string, unknown>[]): string[] {
  const columns: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  }
  return columns;
}

export type { ColumnNode, SelectNode };
