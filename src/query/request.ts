import { QueryParseError } from './ast.js';
import type {
  ColumnNode,
  FilterNode,
  LogicGroup,
  QueryAST,
  RelationNode,
  SelectNode,
} from './ast.js';
import type { SchemaCache, TableMeta } from '../db/schema.js';
import { filterForEntity, filtersFromParams } from '../sql/filters.js';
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
  const prefer = parsePrefer(preferHeaderValue(headers));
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
    const rows = prefer.missingIgnore || prefer.missing === 'ignore' ? alignInsertColumns(source) : source;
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
  // `PUT` is PostgREST's insert-or-replace of the single row its primary key
  // filters name (`ApiRequest.hs` `MutationSingleUpsert`, `Plan.hs:1104-1133`).
  if (upper === 'PUT') {
    const rows = bodyRows(body);
    return {
      query: null,
      mutation: { kind: 'replace', table, rows, base: { ...mutationBase, columns: insertColumns(rows) } },
      prefer,
    };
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
  // After the selects are parsed, so a term is matched against real columns.
  applyLogicGroups(query.select, embeddings, schema);
  const prefer = parsePrefer(preferHeaderValue(headers));
  const withCount = prefer.count ? { ...query, count: prefer.count } : query;
  const { filters: ambient, logic: ambientLogic } = parseAmbientFiltersWithLogic(search, table, schema);
  const ast: QueryAST = {
    ...withCount,
    ...(prefer.handling ? { handling: prefer.handling } : {}),
    ...(prefer.invalidPreferences ? { invalidPreferences: prefer.invalidPreferences } : {}),
    table,
    embeddings,
    ...(ambient.size > 0 ? { ambientFilters: ambient } : {}),
    ...(ambientLogic.size > 0 ? { ambientLogic } : {}),
  };
  // PostgREST plans every filter (root and embedded) before building SQL, so an
  // unknown column or a duplicated key is refused there too.
  validateFilterRequest(ast, search, schema);
  return ast;
}

/**
 * Every `Prefer` header of the request, in order: Node collapses repeated
 * headers into one comma-joined value (`a, b`), which is what PostgREST's own
 * parser concatenates before applying first-wins (`Preferences.hs:153-154`).
 */
function preferHeaderValue(headers: Headers | undefined): string | null {
  if (!headers) return null;
  const raw = headers as Headers & { getSetCookie?: unknown; raw?: () => Record<string, string[]> };
  const all = typeof raw.raw === 'function' ? (raw.raw()['prefer'] ?? []) : [];
  if (all.length > 0) return all.join(',');
  return headers.get('prefer');
}

/**
 * A top-level key that is a filter of the routed table (`?id=eq.1`).
 */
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
    // The cache's `table()` reports the computed columns too, which a filter or
    // an order may name (`QuerySpec.hs:587-600`).
    validateFilters(entry.filters ?? null, entry.table, schema as unknown as FilterSchema, dialect);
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
        // A bare table name is not a relation: `fts(<config>).<query>` reads
        // like `schema.table`, so only names the routed table can embed count.
        isRelation: relationMatcher(table, schema),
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
  return parseAmbientFiltersWithLogic(search, table, schema).filters;
}

/**
 * Same split as `parseAmbientFilters`, keeping the logic groups
 * (`comments.or=(...)`) apart, one `FilterNode` per repeated parameter, so
 * none of them is overwritten.
 */
export function parseAmbientFiltersWithLogic(
  search: URLSearchParams,
  table: string,
  schema?: Pick<SchemaCache, 'table'>,
): { filters: Map<string, FilterNode>; logic: Map<string, FilterNode[]> } {
  const ambient = new Map<string, FilterNode>();
  const ambientLogic = new Map<string, FilterNode[]>();
  if (!schema) return { filters: ambient, logic: ambientLogic };
  const root = schema.table(table);
  if (!root) return { filters: ambient, logic: ambientLogic };

  const reachable = reachableTables(root, schema);
  const params = new Map<string, Record<string, string>>();
  for (const [key, value] of search.entries()) {
    const dot = key.indexOf('.');
    if (dot === -1) continue;
    const name = key.slice(0, dot);
    const rest = key.slice(dot + 1);
    // `not` starts a top-level negation; controls never use a nested name.
    if (name === 'not') continue;
    const meta = schema.table(name);
    if (!meta || meta.name === root.name || !reachable.has(meta.name)) continue;
    // A table that is never embedded in this request is `PGRST108`, raised when
    // the controls are applied (`buildEmbeddedFilterMap`).
    if (rest === 'or' || rest === 'and' || rest === 'not.or' || rest === 'not.and') {
      // The groups are applied to the embed by `applyLogicGroups`; parsing them
      // here would turn a term of another embed (`comments.id.eq.2`) into a
      // column filter of this one.
      continue;
    }
    // `comments.select` and friends are controls, not filters.
    if (CONTROL_PARAMS.has(rest)) continue;
    // A two-segment key (`posts.comments.id`) names an embed of this embed.
    if (rest.includes('.')) continue;
    const controls = params.get(name) ?? {};
    // A repeated key is reported by `buildEmbeddedFilterMap`.
    if (!(rest in controls)) controls[rest] = value;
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
        // A repeated key keeps its first value; `parseEmbeddings` reports it.
        if (!(term.key in controls)) controls[term.key] = `${negated ? 'not.' : ''}${term.value}`;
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
  return { filters: ambient, logic: ambientLogic };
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
  /** Every `or=` / `and=` group, in URL order (a repeated group is not lost). */
  logic: LogicGroup[];
  /**
   * Filter keys as written. A repeated key keeps its first value here;
   * `buildEmbeddedFilterMap` reports the repetition (`400 PGRST100`).
   */
  filters: Record<string, string>;
  /** Filter keys written more than once (`id=eq.1&id=eq.2`). */
  duplicateKeys?: string[];
}

export function parseEmbeddings(search: URLSearchParams): EmbeddedControl[] {
  const controls = new Map<string, EmbeddedControl>();

  for (const [key, value] of search.entries()) {
    const dot = key.indexOf('.');
    if (dot === -1) continue;
    const table = key.slice(0, dot);
    const rest = key.slice(dot + 1);
    if (table === 'not') continue;

    const control = controls.get(table) ?? { table, filters: {}, logic: [] };
    if (rest === 'select') control.select = value;
    else if (rest === 'order') control.order = value;
    else if (rest === 'limit') control.limit = value;
    else if (rest === 'offset') control.offset = value;
    else if (LOGIC_PARAMS.has(rest)) {
      control.logic.push({ key: rest as EmbeddedControl['logic'][number]['key'], value });
    } else if (rest in control.filters) {
      control.duplicateKeys = [...(control.duplicateKeys ?? []), rest];
    } else control.filters[rest] = value;
    controls.set(table, control);
  }

  // The ambient pass only keeps the first value of a repeated key, so detect
  // the repetitions it hid on the whole query string.
  for (const control of controls.values()) {
    const counts = new Map<string, number>();
    for (const [key] of search.entries()) {
      if (!key.startsWith(`${control.table}.`)) continue;
      const rest = key.slice(control.table.length + 1);
      if (CONTROL_PARAMS.has(rest) || LOGIC_PARAMS.has(rest) || rest.includes('.')) continue;
      counts.set(rest, (counts.get(rest) ?? 0) + 1);
    }
    const repeated = [...counts].filter(([, count]) => count > 1).map(([rest]) => rest);
    if (repeated.length === 0) continue;
    control.duplicateKeys = [...new Set([...(control.duplicateKeys ?? []), ...repeated])];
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
      `Could not find a relationship between '${parent?.name ?? path[path.length - 1] ?? table}' and '${name}' in the schema cache`,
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
  /** `&offset=n`: rows of the bounded mutation to skip, parsed like a read's. */
  offset?: number;
  onConflict?: string[];
  columns?: string[];
  embeddings: EmbeddedControl[];
  prefer: ReturnType<typeof parsePrefer>;
}

export interface MutationRequest {
  kind: 'insert' | 'update' | 'delete' | 'replace';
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
  applyLogicGroups(select, embeddings, schema);
  // An update returns the written rows; a joined embed cannot be read back with
  // `RETURNING`, so the select is restricted to plain columns (PostgREST reads
  // the row back through a CTE and can join them).
  if (!embeds) restrictToColumns(select);

  const limit = search.get('limit');
  const offset = search.get('offset');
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
    // PostgREST holds `offset` as a range parameter and applies a mutation's
    // range to the key selection, not to the statement (`Plan.hs` `addRanges`
    // skips `ActRelationMut`), so it bounds the rows the write may touch.
    ...mutationOffset(offset),
    ...(onConflict ? { onConflict: splitList(onConflict) } : {}),
  };
}

/** `&offset=n` of a mutation, parsed like a read's (`parseNonNegativeInt`). */
function mutationOffset(input: string | null): { offset?: number } {
  const value = parseNonNegativeInt(input, 'offset');
  return value === undefined ? {} : { offset: value };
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

/** The rows of a write payload; a bare object is a one-row payload. */
function bodyRows(body: unknown): Record<string, unknown>[] {
  return (Array.isArray(body) ? body : [body]).map((row) => assertObject(row));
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

/**
 * Resolves the logic groups of the query string onto the embed they name: one
 * `RelationNode.filters` per embed, every group AND-ed, so a repeated
 * `comments.or=(…)&comments.or=(…)` is two trees in PostgREST, not a last-wins
 * replacement.
 *
 * A term naming another embed (`tasks.or=(projects.id.eq.1)`) is not a filter
 * on `tasks`: that term moves to the embed it names, which is what the logic
 * tree of the embedded resource means.
 */
export function applyLogicGroups(
  nodes: SelectNode[],
  controls: EmbeddedControl[],
  schema?: Pick<SchemaCache, 'table'>,
): void {
  // A term naming another embed arrives as `filterKey.operator` — `term` is
  // `key`, not a column — from the ambient pass (`posts.or=(comments.id.eq.2)`
  // -> `comments => id.eq.2`). Only a key that is not a column of the control's
  // submit and whose value is an operator can be such a term.
  const moved = new Map<string, string[]>();
  for (const control of controls) {
    const node = findRelation(nodes, control.table);
    const columns = node ? embedColumns(schema, node.table) : undefined;
    for (const [key, value] of Object.entries(control.filters)) {
      if (!value.includes('.')) continue;
      const operator = value.slice(0, value.indexOf('.'));
      if (columns?.has(key) || !SEPARATOR_OPERATORS.has(operator)) continue;
      delete control.filters[key];
      moved.set(key, [...(moved.get(key) ?? []), `${control.table}.${key}.${value}`]);
    }
  }

  for (const control of controls) {
    let groups = control.logic ?? [];
    const foreign = moved.get(control.table);
    if (foreign && foreign.length > 0) {
      // The terms belong to the embeds they name, not to this embed's logic.
      groups = groups.filter((group) => !foreignTerms(group.value).some((table) => table === control.table));
      for (const term of foreign) {
        const embed = term.slice(0, term.indexOf('.'));
        if (embed === control.table) continue;
        let target = controls.find((other) => other.table === embed);
        if (!target) {
          target = { table: embed, filters: {}, logic: [] };
          controls.push(target);
        }
        target.logic.push({ key: 'or', value: `(${term.slice(embed.length + 1)})` });
      }
    }
    if (groups.length === 0) continue;
    const relation = findRelation(nodes, control.table);
    // A control naming no embed of a select is not this function's error
    // (`PGRST108` comes from `buildEmbeddedFilterMap` for reads).
    if (!relation) continue;
    const columns = embedColumns(schema, relation.table);
    for (const group of groups) {
      // A term naming another embed (`posts.or=(comments.id.eq.2)`) cannot be
      // parsed as a filter of this one; without a schema to tell them apart it
      // is left to the embed it names.
      if (!columns && foreignTerms(group.value).some((table) => table !== control.table)) continue;
      const filter = localFilter(group, columns, relation.table, schema);
      if (!filter) continue;
      relation.filters = relation.filters
        ? { kind: 'logic', operator: 'and', negated: false, children: [relation.filters, filter] }
        : filter;
    }
  }
}

/** Operators that make `key=term.op.value` a re-targeted embed term. */
const SEPARATOR_OPERATORS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch',
  'in', 'is', 'isdistinct', 'fts', 'plfts', 'phfts', 'wfts', 'cs', 'cd', 'ov',
  'sl', 'sr', 'nxr', 'nxl', 'adj', 'not',
]);

/** Embeds a logic value names (`(comments.id.eq.2,id.eq.3)` -> `comments`). */
function foreignTerms(value: string): string[] {
  return embeddedParams(value).map((term) => term.table);
}

/**
 * A group with the terms that belong to the embed the node stands for, the
 * others left out. `null` when nothing is left, or when there is no schema to
 * tell (`undefined` columns keeps every term).
 */
function localFilter(
  group: LogicGroup,
  columns: Set<string> | undefined,
  table: string,
  schema?: Pick<SchemaCache, 'table'>,
): FilterNode | null {
  // `isRelation` makes the parser drop a term naming a nested embed
  // (`or=(comments.id.eq.2,id.eq.1)`) from this embed's tree.
  const filter = parseFilters(new URLSearchParams([[group.key, group.value]]), {
    isRelation: (name) => name !== table && schema?.table(name) !== undefined,
  });
  if (!filter || !columns) return filter;
  return filterForEntity(filter, columns);
}

/** Columns an embed can be filtered on, from the schema (`undefined` without one). */
function embedColumns(schema: Pick<SchemaCache, 'table'> | undefined, table: string): Set<string> | undefined {
  const meta = schema?.table(table);
  return meta ? new Set(meta.columns.map((column) => column.name)) : undefined;
}

/** The embed a table name / alias resolves to, depth first. */
export function findRelation(nodes: SelectNode[], name: string): RelationNode | undefined {
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    if (node.alias === name || node.table === name) return node;
    const nested = findRelation(node.children, name);
    if (nested) return nested;
  }
  return undefined;
}

export type { ColumnNode, SelectNode }
