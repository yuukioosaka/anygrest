import {
  QueryParseError,
  type ColumnNode,
  type ConditionNode,
  type EmbeddedControl,
  type FilterNode,
  type FilterOperator,
  type JsonPath,
  type LogicGroup,
  type LogicNode,
  type OrderNode,
  type PreferOptions,
  type QueryAST,
  type RelationNode,
  type SelectNode,
} from './ast.js';

const FILTER_OPERATORS: ReadonlySet<string> = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'ilike',
  'match',
  'imatch',
  'isdistinct',
  'in',
  'is',
  'not.eq',
  'not.neq',
  'not.gt',
  'not.gte',
  'not.lt',
  'not.lte',
  'not.like',
  'not.ilike',
  'not.match',
  'not.imatch',
  'not.isdistinct',
  'not.in',
  'not.is',
  /** `like(anyof)` / `like(allof)` and their case-insensitive twins. */
  'like(anyof)',
  'like(allof)',
  'ilike(anyof)',
  'ilike(allof)',
  'not.like(anyof)',
  'not.like(allof)',
  'not.ilike(anyof)',
  'not.ilike(allof)',
  /** Full-text search (`fts` / `plfts` / `phfts` / `wfts`, optional `(config)`). */
  'fts',
  'plfts',
  'phfts',
  'wfts',
  'fts(english)',
  'plfts(english)',
  'phfts(english)',
  'wfts(english)',
  'not.fts',
  'not.plfts',
  'not.phfts',
  'not.wfts',
  'not.fts(english)',
  'not.plfts(english)',
  'not.phfts(english)',
  'not.wfts(english)',
]);

const RESERVED_PARAMS = new Set([
  'select',
  'order',
  'limit',
  'offset',
  'on_conflict',
  'columns',
  'and',
  'or',
  'not.and',
  'not.or',
]);

/** Prefix of a placeholder column that re-enters `parseConditionWithPath` later. */
const JSON_PATH_MARKER = 'anygrest-json:';

export interface ParseOptions {
  /**
   * `false` inside a logic tree: the tree is a comma separated list, so an
   * unquoted JSON access (`data->>name.eq.x`) would be split at the wrong dot.
   * Such terms are left to the SQL side via a `JSON_PATH_MARKER` placeholder.
   */
  colonSeparated?: boolean;
  /** Table name used to validate relation names (unknown relations are pass-through filters). */
  isRelation?: (name: string) => boolean;
  /**
   * Nesting-aware variant: `comments` is embeddable from `posts` at depth 1.
   * Returns `false` only when the name is known to be a table that is not a
   * relation of the parent at that depth (so `a->>b` JSON paths still parse).
   */
  isRelationDepth?: (name: string, depth: number) => boolean;
  /** Nesting depth of the node being parsed (0 = routed table's select). */
  depth?: number;
}

export function parseQuery(search: URLSearchParams, options: ParseOptions = {}): QueryAST {
  const select = parseSelect(search.get('select') ?? '*', options);
  const filters = parseFilters(search, options);
  const orders = parseOrder(search.get('order'));
  const limit = parseNonNegativeInt(search.get('limit'), 'limit');
  const offset = parseNonNegativeInt(search.get('offset'), 'offset');
  const columns = parseOptionalList(search.get('columns'));

  return {
    table: '',
    select,
    filters,
    orders,
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(columns ? { columns } : {}),
  };
}

/** Splits `a,b,c` at top level, ignoring commas nested in parentheses. */
export function splitTopLevel(input: string, separator = ','): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (quote) {
      current += char;
      if (char === quote && input[i - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.length > 0 || parts.length === 0) parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

// ---------------------------------------------------------------------------
// select
// ---------------------------------------------------------------------------

export function parseSelect(input: string, options: ParseOptions = {}): SelectNode[] {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed === '*') {
    return [{ kind: 'column', column: '*', alias: '*' }];
  }

  const explicitColumns = splitTopLevel(trimmed);
  const nodes = explicitColumns.map((entry) => parseSelectItem(entry, options));

  // PostgREST always returns relation embeds in addition to the listed columns
  // only when `*` is requested; here `*` simply means "all columns".
  if (nodes.some((node) => node.kind === 'column' && node.column === '*')) {
    return nodes.filter((node) => node.kind === 'relation' || node.column === '*');
  }
  return nodes;
}

function parseSelectItem(entry: string, options: ParseOptions): SelectNode {
  // Only the literal `count()` is an aggregate in PostgREST v12 (in an embed).
  // `alias:count()` is rejected there with `PGRST123`, like other aggregates.
  if (entry.trim() === 'count()') return parseColumnItem('count');
  const braceIndex = findEmbedBrace(entry);
  if (braceIndex !== -1 && entry.endsWith(')')) {
    return parseRelationItem(entry.slice(0, braceIndex), entry.slice(braceIndex + 1, -1), options);
  }
  return parseColumnItem(entry);
}

/**
 * Index of the `:` that separates `alias:column`, ignoring the pairs that make
 * up a cast (`id::text` has an alias only when written as `x:id::text`).
 */
function aliasSeparator(input: string): number {
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] !== ':') continue;
    if (input[i + 1] === ':') {
      i += 1;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * Splits `column::type` into the column and the first cast. PostgreSQL compiles
 * only that one (`id::text::int` is `id::text`) and the type name reaches the
 * engine as written, so an unknown type is the engine's own error (`42704`).
 */
export function splitCast(input: string): { column: string; cast?: string } {
  const start = input.indexOf('::');
  if (start === -1) return { column: input };
  const column = input.slice(0, start);
  const rest = input.slice(start + 2);
  const next = rest.indexOf('::');
  const cast = (next === -1 ? rest : rest.slice(0, next)).trim();
  return { column, ...(cast ? { cast } : {}) };
}

/**
 * Splits the first JSON access out of a column item (`data->>name`).
 *
 * PostgREST compiles only one level: a second access is applied to the result of
 * the first (`data->>a->>b` becomes `(data->>a) ->> b`). The key is emitted as
 * written and reaches the engine, so an unknown key is not an error.
 */
export function splitJsonPath(input: string): { column: string; jsonPath?: JsonPath } {
  const arrow = input.indexOf('->');
  if (arrow === -1) return { column: input };
  const column = input.slice(0, arrow);
  const rest = input.slice(arrow + (input[arrow + 2] === '>' ? 3 : 2));
  // The key ends at the next access or at the cast that follows it.
  const end = rest.search(/->|::/);
  const key = end === -1 ? rest : rest.slice(0, end);
  if (key === '') {
    throw new QueryParseError(`failed to parse JSON path in '${input}'`);
  }
  return { column, jsonPath: { kind: input[arrow + 2] === '>' ? 'text' : 'json', key } };
}

function parseColumnItem(entry: string): ColumnNode {
  let rest = entry;
  let alias: string | undefined;
  const colon = aliasSeparator(rest);
  if (colon !== -1) {
    alias = rest.slice(0, colon).trim();
    rest = rest.slice(colon + 1).trim();
  }

  // `count()` is the only aggregate form PostgREST v12 accepts (inside an
  // embed). A dotted name (`col.count()`) is not an aggregate and not a column.
  const { column: source, jsonPath } = splitJsonPath(rest);
  const { column, cast } = splitCast(source);
  if (column.indexOf('.') !== -1) {
    throw new QueryParseError('Use of aggregate functions is not allowed', 400, 'PGRST123');
  }
  const aggregate: 'count' | undefined = rest === 'count' ? 'count' : undefined;

  if (rest === '' || column === '') {
    throw new QueryParseError(`failed to parse select parameter: '${entry}'`);
  }

  return {
    kind: 'column',
    column,
    alias: alias ?? (aggregate ? 'count' : jsonPath ? jsonPath.key : column),
    ...(aggregate ? { aggregate } : {}),
    ...(jsonPath ? { jsonPath } : {}),
    ...(cast ? { cast } : {}),
  };
}

function parseRelationItem(head: string, body: string, options: ParseOptions): RelationNode {
  let rest = head.trim();
  let alias: string | undefined;
  const colon = rest.indexOf(':');
  if (colon !== -1) {
    alias = rest.slice(0, colon).trim();
    rest = rest.slice(colon + 1).trim();
  }

  let joinType: 'inner' | 'left' = 'left';
  let cardinality: 'one' | 'many' | undefined;
  const hints: string[] = [];
  const hintIndex = rest.indexOf('!');
  if (hintIndex !== -1) {
    const hint = rest.slice(hintIndex + 1).trim();
    for (const part of hint.split('!').filter((value) => value !== '')) {
      if (part === 'inner') joinType = 'inner';
      else if (part === 'left') joinType = 'left';
      else if (part === 'one') cardinality = 'one';
      else if (part === 'many') cardinality = 'many';
      else hints.push(part);
    }
    rest = rest.slice(0, hintIndex).trim();
  }

  if (rest === '') {
    throw new QueryParseError(`failed to parse relation in select: '${head}'`);
  }

  const table = rest;
  if (table.indexOf('.') !== -1) {
    // `col.count()` is not a PostgREST aggregate and does not name a relation.
    throw new QueryParseError('Use of aggregate functions is not allowed', 400, 'PGRST123');
  }
  // `parseSelect` starts at 0, so the relation itself is one level below its
  // parent (`posts` at 1 inside `users(...)`, `comments` at 2).
  const depth = options.depth ?? 0;
  const isRelation = options.isRelationDepth
    ? options.isRelationDepth(table, depth) !== false
    : options.isRelation
      ? options.isRelation(table)
      : true;
  if (!isRelation) {
    throw new QueryParseError(
      `Could not find a relationship between the requested and embedded resource '${table}'`,
      400,
      'PGRST200',
    );
  }
  const children = parseSelect(body, { ...options, depth: depth + 1, colonSeparated: true });
  const aggregates = children.filter((node) => node.kind === 'column' && node.aggregate).length;
  if (aggregates > 0 && (aggregates > 1 || children.some((node) => node.kind === 'relation'))) {
    // PostgREST's aggregate is a single `count(*)`: a nested embed or a second
    // aggregate in the same embed does not parse.
    throw new QueryParseError('Use of aggregate functions is not allowed', 400, 'PGRST123');
  }

  return {
    kind: 'relation',
    alias: alias ?? table,
    table,
    children,
    joinType,
    ...(cardinality ? { cardinality } : {}),
    orders: [],
    ...(hints.length > 0 ? { hints } : {}),
  };
}

function stripOuterParens(input: string): string {
  if (!(input.startsWith('(') && input.endsWith(')'))) return input;
  // Only strip when the first `(` matches the final `)`.
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0 && i !== input.length - 1) return input;
    }
  }
  return input.slice(1, -1).trim();
}

/**
 * Index of the first `target`, as written in the query.
 *
 * The logic parser (`or=(a.eq.1,…)`) slices its argument at the first `(` on
 * purpose, so this must stay a plain lookup.
 */
function findTopLevel(input: string, target: string): number {
  return input.indexOf(target);
}

/**
 * Index of the embed's own opening `(` in `alias:table(cols)`.
 *
 * `findTopLevel` would stop at a nested `(`
 * (`comments(body.count())`, `posts(or=(a.eq.1,b.eq.2))`), which turns the head
 * into `comments(body.count`.
 */
function findEmbedBrace(input: string): number {
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (quote) {
      if (char === quote && input[i - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(') return i;
  }
  return -1;
}
// ---------------------------------------------------------------------------
// filters
// ---------------------------------------------------------------------------

export function parseFilters(search: URLSearchParams, options: ParseOptions = {}): FilterNode | null {
  const conditions: FilterNode[] = [];
  const isRelation = options.isRelation;

  for (const [key, rawValue] of search.entries()) {
    if (RESERVED_PARAMS.has(key)) {
      // A logic term over an embedded column (`or=(comments.body.eq.x)`) belongs
      // to the embedded resource, not to the routed table.
      if (referencesEmbedded(rawValue, isRelation)) continue;
      if (key === 'and' || key === 'or') {
        const node = parseLogicNode(key, rawValue, false, options);
        if (node) conditions.push(node);
      } else if (key === 'not.and' || key === 'not.or') {
        const node = parseLogicNode(key.slice(4), rawValue, true, options);
        if (node) conditions.push(node);
      }
      continue;
    }
    if (key.includes('.')) continue; // embedded relation parameter, handled separately
    if (!rawValue.includes('.')) continue; // not a filter (e.g. ?foo=bar)
    const { column: source, jsonPath } = splitJsonPath(key);
    const { column, cast } = splitCast(source);
    const condition = parseCondition(column, rawValue);
    conditions.push({
      ...condition,
      ...(jsonPath ? { jsonPath } : {}),
      ...(cast ? { cast } : {}),
    });
  }

  if (conditions.length === 0) return null;
  if (conditions.length === 1) return conditions[0]!;
  return { kind: 'logic', operator: 'and', negated: false, children: conditions };
}

function parseLogicNode(operator: string, rawValue: string, negated: boolean, options: ParseOptions): FilterNode | null {
  let rest = rawValue.trim();
  let innerNegated = negated;

  // `not.and=(...)` arrives as `not.(...)` and is handled as a negated node.
  if (rest.startsWith('not.')) {
    innerNegated = !innerNegated;
    rest = rest.slice(4).trim();
  }

  // Strip redundant outer parentheses: `((a.eq.1,b.eq.2))`.
  const outer = stripOuterParens(rest);

  if (!rest.startsWith('(') || !rest.endsWith(')')) {
    throw new QueryParseError(`failed to parse logic tree (\`${operator}=${rawValue}\`)`);
  }

  const inner = outer.startsWith('(') ? stripOuterParens(outer) : outer;

  const childOptions: ParseOptions = { ...options, colonSeparated: false };
  const children = splitTopLevel(inner).map((entry) => parseLogicChild(entry, childOptions));
  if (children.length === 0) {
    throw new QueryParseError(`empty ${operator} expression: '${rawValue}'`);
  }
  // Embedded-only terms are compiled against their own resource.
  const kept = children.filter((child): child is FilterNode => child !== null);
  if (kept.length === 0) return null;

  return { kind: 'logic', operator: operator as 'and' | 'or', negated: innerNegated, children: kept };
}

function parseLogicChild(entry: string, options: ParseOptions): FilterNode | null {
  const dot = findTopLevel(entry, '.');
  if (dot === -1) {
    throw new QueryParseError(`failed to parse logic tree element '${entry}'`);
  }
  const key = entry.slice(0, dot);
  const value = entry.slice(dot + 1).trim();

  if (key === 'and' || key === 'or') return parseLogicNode(key, value, false, options);
  if (key === 'not') {
    const child = parseLogicNodeOrLeaf(value, options);
    return { kind: 'not', child };
  }

  // Defensive: `or=(...)` inside a logic tree arrives as `or=(`, `and=(`, ...
  const equals = key.indexOf('=');
  if (equals !== -1 && (key.slice(0, equals) === 'and' || key.slice(0, equals) === 'or')) {
    return parseLogicNode(key.slice(0, equals), `${key.slice(equals + 1)}.${value}`, false, options);
  }

  if (options.colonSeparated === false && key.includes('->')) {
    return {
      kind: 'condition',
      column: `${JSON_PATH_MARKER}${key}`,
      operator: 'eq',
      value,
      raw: `${key}=${value}`,
    };
  }
  return parseLogicTerm(key, value, options);
}

/**
 * A logic term over an embedded column (`comments.body.eq.x`) is compiled by the
 * SQL side against the embedded resource; returning `null` leaves it out of the
 * routed table's filter tree.
 */
function parseLogicTerm(key: string, value: string, options: ParseOptions): FilterNode | null {
  const name = key.slice(0, key.indexOf('.'));
  if (referencesEmbedded(`${name}.${key}.`, options.isRelation)) return null;
  return parseConditionWithPath(key, value);
}

/** Re-parses a term the logic tree could not split (`data->>name` + `eq.x`). */
export function resolvePlaceholder(node: FilterNode): FilterNode {
  if (node.kind === 'condition' && node.column.startsWith(JSON_PATH_MARKER)) {
    // The placeholder kept the text before the split dot (`data->>name`) and the
    // `eq.x` part as its value.
    return parseConditionWithPath(node.column.slice(JSON_PATH_MARKER.length), String(node.value));
  }
  if (node.kind === 'not') return { kind: 'not', child: resolvePlaceholder(node.child) };
  if (node.kind === 'logic') return { ...node, children: node.children.map((child) => resolvePlaceholder(child) ?? child) };
  if (node.kind === 'condition') return node;
  return node;
}

function parseConditionWithPath(key: string, value: string): ConditionNode {
  const { column, jsonPath } = splitJsonPath(key);
  const condition = parseCondition(column, value);
  return jsonPath ? { ...condition, jsonPath } : condition;
}

function parseLogicNodeOrLeaf(value: string, options: ParseOptions): FilterNode {
  const dot = findTopLevel(value, '.');
  if (dot === -1) throw new QueryParseError(`failed to parse not() expression '${value}'`);
  const key = value.slice(0, dot);
  if (key === 'and' || key === 'or') {
    const lazy = lazyLogic(key, value.slice(dot + 1).trim(), options);
    if (lazy) return lazy;
  }
  return parseLogicTerm(key, value.slice(dot + 1).trim(), options) ?? parseConditionWithPath(key, value.slice(dot + 1).trim());
}

/**
 * `not.(comments.body.eq.x)`: the whole tree belongs to the embedded resource,
 * so nothing is left for this level.
 */
function lazyLogic(operator: string, value: string, options: ParseOptions): FilterNode | null {
  return parseLogicNode(operator, value, false, options);
}

/** Parses `column=op.value`, where the caller already stripped the `column=` part. */
export function parseCondition(column: string, rawValue: string, operatorOverride?: FilterOperator): ConditionNode {
  let rest = rawValue;
  let operator = operatorOverride;

  if (!operator) {
    const parsed = splitOperator(rest);
    if (!parsed) {
      throw new QueryParseError(`failed to parse filter (${column}=${rawValue})`);
    }
    operator = parsed.operator;
    rest = parsed.rest;
  }

  if (!FILTER_OPERATORS.has(operator)) {
    throw new QueryParseError(
      `failed to parse filter (${column}=${rawValue}): unknown operator '${operator}'`,
      400,
      'PGRST100',
    );
  }

  const { value, raw } = parseValue(operator, rest);
  return { kind: 'condition', column, operator, value, raw };
}

/**
 * Splits `op.value` at the first top-level dot, keeping the `anyof|allof`
 * suffix attached to its operator (`like(anyof)` contains no dot but does
 * contain parentheses, which end the operator).
 */
function splitOperator(input: string): { operator: FilterOperator; rest: string } | null {
  // `fts(english)` carries a text-search configuration, `like(anyof)` a suffix.
  const match = /^(not\.)?[a-z_]+(?:\((?:anyof|allof|[A-Za-z_][\w ]*)\))?\./i.exec(input);
  if (!match) return null;
  return { operator: match[0].slice(0, -1) as FilterOperator, rest: input.slice(match[0].length) };
}

function parseValue(
  operator: FilterOperator,
  rest: string,
): { value: ConditionNode['value']; raw: string } {
  const anyof = operator.endsWith('(anyof)') || operator.endsWith('(allof)');
  if (operator === 'in' || operator === 'not.in' || anyof) {
    if (!rest.startsWith('(') || !rest.endsWith(')')) {
      throw new QueryParseError(`failed to parse in filter, expected (...) but got '${rest}'`);
    }
    const items = splitTopLevel(rest.slice(1, -1)).map((item) => unquote(item));
    return { value: items, raw: rest };
  }

  if (operator === 'is' || operator === 'not.is') {
    const normalized = rest.trim().toLowerCase();
    if (normalized === 'null') return { value: null, raw: rest };
    if (normalized === 'true') return { value: true, raw: rest };
    if (normalized === 'false') return { value: false, raw: rest };
    throw new QueryParseError(`failed to parse is filter, expected null/true/false but got '${rest}'`);
  }

  return { value: unquote(rest), raw: rest };
}

export function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// order
// ---------------------------------------------------------------------------

export function parseOrder(input: string | null | undefined): OrderNode[] {
  if (!input) return [];
  return splitTopLevel(input).map((entry) => parseOrderEntry(entry, undefined));
}

function parseOrderEntry(entry: string, foreignTable: string | undefined): OrderNode {
  const parts = entry.split('.');
  const column = parts[0]?.trim() ?? '';
  if (column === '') {
    throw new QueryParseError(`failed to parse order parameter: '${entry}'`);
  }

  let ascending = true;
  let nulls: 'first' | 'last' | undefined;

  for (const part of parts.slice(1)) {
    const token = part.trim().toLowerCase();
    if (token === 'asc') ascending = true;
    else if (token === 'desc') ascending = false;
    else if (token === 'nullsfirst') nulls = 'first';
    else if (token === 'nullslast') nulls = 'last';
    else throw new QueryParseError(`failed to parse order parameter, unknown modifier '${part}'`);
  }

  return { column, ascending, ...(nulls ? { nulls } : {}), ...(foreignTable ? { foreignTable } : {}) };
}

// ---------------------------------------------------------------------------
// embedded relation controls
// ---------------------------------------------------------------------------

export function parseEmbeddings(search: URLSearchParams): EmbeddedControl[] {
  const controls = new Map<string, EmbeddedControl>();

  for (const [key, value] of search.entries()) {
    const dot = key.indexOf('.');
    if (dot === -1) continue;
    const table = key.slice(0, dot);
    const rest = key.slice(dot + 1);
    if (table === 'not') continue;

    const control: EmbeddedControl = controls.get(table) ?? { table, filters: {}, logic: [] };
    if (rest === 'select') control.select = value;
    else if (rest === 'order') control.order = value;
    else if (rest === 'limit') control.limit = value;
    else if (rest === 'offset') control.offset = value;
    // A repeated `or=` group is kept, not overwritten (`H4`).
    else if (LOGIC_PARAMS.has(rest)) {
      control.logic = [...(control.logic ?? []), { key: rest as LogicGroup['key'], value }];
    } else control.filters[rest] = value;
    controls.set(table, control);
  }

  return [...controls.values()];
}

export function applyEmbeddings(nodes: SelectNode[], controls: EmbeddedControl[]): void {
  for (const control of controls) {
    for (const node of nodes) {
      if (node.kind !== 'relation') continue;
      const matches = node.alias === control.table || node.table === control.table;
      if (!matches) continue;

      if (control.select) node.children = parseSelect(control.select, {});
      node.orders = parseOrder(control.order);
      const limit = parseNonNegativeInt(control.limit, 'limit');
      const offset = parseNonNegativeInt(control.offset, 'offset');
      if (limit !== undefined) node.limit = limit;
      if (offset !== undefined) node.offset = offset;
    }
  }
}

export function parseEmbeddedFilters(control: EmbeddedControl): FilterNode | null {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(control.filters)) params.append(key, value);
  for (const { key, value } of control.logic ?? []) params.append(key, value);
  params.delete('select');
  params.delete('order');
  params.delete('limit');
  params.delete('offset');
  return parseFilters(params);
}

const LOGIC_PARAMS = new Set(['or', 'and', 'not.or', 'not.and']);

/** True when a logic value references an embedded column (`comments.body.eq.x`). */
export function referencesEmbedded(value: string, isRelation: ((name: string) => boolean) | undefined): boolean {
  if (!isRelation) return false;
  for (const name of dottedPrefixes(value)) {
    // A JSON path (`data->>name`) is not a relation, but the column before it
    // must be one for the term to belong to an embed.
    const column = name.split('->')[0] ?? name;
    if (isRelation(column)) return true;
  }
  return false;
}

/**
 * A logic tree term naming an embed (`comments.body.eq.x`) re-read as the
 * parameter it stands for (`comments.body=eq.x`), so the resolve phase can apply
 * it to the embed instead of dropping it.
 */
export function embeddedTermParam(entry: string): { table: string; key: string; value: string } | null {
  const dot = findTopLevel(entry, '.');
  if (dot === -1) return null;
  const head = entry.slice(0, dot);
  const next = findTopLevel(entry.slice(dot + 1), '.');
  // Only `table.column.op.value` names an embed column.
  if (next === -1) return null;
  return {
    table: head,
    key: entry.slice(dot + 1, dot + 1 + next),
    value: entry.slice(dot + 1 + next + 1).trim(),
  };
}

/** `comments.body.eq.x` -> `comments.body` + `eq.x` (`not.or` trees included). */
export function embeddedParams(
  value: string,
): Array<{ table: string; key: string; value: string; negated: boolean }> {
  const found: Array<{ table: string; key: string; value: string; negated: boolean }> = [];
  const visit = (inner: string, negated: boolean): void => {
    for (const piece of inner.split(',')) {
      const term = piece.trim();
      if (term === '') continue;
      if (term.startsWith('not.')) {
        visit(term.slice(4), !negated);
        continue;
      }
      const param = embeddedTermParam(term);
      if (param) {
        found.push({ ...param, negated });
        continue;
      }
      const open = term.indexOf('(');
      if (open !== -1 && term.endsWith(')')) visit(term.slice(open + 1, -1), negated);
    }
  };
  const trimmed = value.trim();
  const open = trimmed.indexOf('(');
  if (open !== -1 && trimmed.endsWith(')')) visit(trimmed.slice(open + 1, -1), false);
  return found;
}

/** Every `prefix` of a `prefix.column` occurrence found in a logic value. */
function dottedPrefixes(value: string): Set<string> {
  const names = new Set<string>();
  for (const match of value.matchAll(/(?:^|[,(])([A-Za-z_][\w]*(?:::[\w\s\[\]]+)?)\.([A-Za-z_][\w]*)\./g)) {
    names.add(match[1]!);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Prefer header
// ---------------------------------------------------------------------------

/** Every `Prefer` token PostgREST recognizes, by the field it sets. */
const PREFER_VALUES = {
  return: ['representation', 'minimal', 'headers-only'],
  count: ['exact', 'planned', 'estimated'],
  // PostgREST v12 accepts only `default` and `null` (`Preferences.hs:145-151`);
  // `ignore` is not applied here but kept working for existing clients and
  // reported as invalid (P5).
  missing: ['default', 'null'],
  resolution: ['merge-duplicates', 'ignore-duplicates'],
  handling: ['strict', 'lenient'],
  tx: ['commit', 'rollback'],
} as const;

type PreferField = keyof typeof PREFER_VALUES;

/**
 * PostgREST's `timezone=` and `max-affected=` are accepted whenever they carry
 * these prefixes, whatever their value (`Preferences.hs:162-166`), so they are
 * never reported as invalid.
 */
const PREFER_PREFIXES = ['timezone=', 'max-affected='];

/**
 * Parses the `Prefer` header with PostgREST's rules
 * (`C:\repo\postgrest\src\library\PostgREST\ApiRequest\Preferences.hs`):
 *
 * - a token is `key=value`; only the values in `PREFER_VALUES` are applied,
 *   the others (and unknown keys) are collected in `invalidPreferences`
 *   (`Preferences.hs:162-166`);
 * - the **first** occurrence of a preference wins, so
 *   `count=exact,count=planned` counts exact (`Preferences.hs:167-169`);
 * - `handling=` is only a preference: the *caller* decides to enforce it.
 *   PostgREST rejects invalid preferences unless `handling=lenient` was sent
 *   (`ApiRequest.hs:122`, strict by default), so an unsent `handling` means
 *   strict.
 */
export function parsePrefer(header: string | null | undefined): PreferOptions {
  const prefer: PreferOptions = {
    returnRepresentation: false,
    returnMinimal: false,
    returnHeadersOnly: false,
    count: null,
    missing: 'default',
    resolution: null,
    handling: 'lenient',
  };

  if (!header) return prefer;

  const seen = new Set<PreferField>();
  const invalid: string[] = [];
  let maxAffectedSeen = false;

  for (const rawPart of header.split(',')) {
    const part = rawPart.trim().toLowerCase();
    // PostgREST keeps the token verbatim (only surrounding space is stripped),
    // so an unknown token is reported as sent (`invalidPrefs = filter isUnacceptable prefs`).
    if (part === '') continue;
    if (PREFER_PREFIXES.some((prefix) => part.startsWith(prefix))) {
      if (part.startsWith('max-affected=') && !maxAffectedSeen) {
        maxAffectedSeen = true;
        const value = Number(part.slice('max-affected='.length));
        if (Number.isInteger(value) && value >= 0) prefer.maxAffected = value;
      }
      continue;
    }
    const equals = part.indexOf('=');
    const key = equals === -1 ? '' : part.slice(0, equals);
    const value = equals === -1 ? '' : part.slice(equals + 1);
    const accepted = Object.hasOwn(PREFER_VALUES, key)
      ? (PREFER_VALUES[key as PreferField] as readonly string[])
      : null;
    if (accepted === null || !accepted.includes(value)) {
      invalid.push(part);
      // `missing=ignore` is not PostgREST's accepted set (`Preferences.hs:145`),
      // but an existing anygrest client uses it to align a batch; it is applied
      // anyway (and still reported, so strict mode can refuse it).
      if (key === 'missing' && value === 'ignore') applyPrefer(prefer, 'missing', value);
      continue;
    }
    // A second occurrence of a preference is dropped, not an error.
    if (seen.has(key as PreferField)) continue;
    seen.add(key as PreferField);
    applyPrefer(prefer, key as PreferField, value);
  }

  if (invalid.length > 0) prefer.invalidPreferences = invalid;
  return prefer;
}

function applyPrefer(prefer: PreferOptions, key: PreferField, value: string): void {
  switch (key) {
    case 'return':
      prefer.returnRepresentation = value === 'representation';
      prefer.returnMinimal = value === 'minimal';
      prefer.returnHeadersOnly = value === 'headers-only';
      prefer.returnPreference = value as PreferOptions['returnPreference'];
      return;
    case 'count':
      prefer.count = value as PreferOptions['count'];
      return;
    case 'missing':
      prefer.missingPreference = value as 'default' | 'null' | 'ignore';
      // `missing=ignore` is not PostgREST's (it is reported invalid): it keeps
      // the pre-existing batch alignment instead of a write mode.
      if (value === 'ignore') prefer.missingIgnore = true;
      else prefer.missing = value as PreferOptions['missing'];
      return;
    case 'resolution':
      prefer.resolution = value as PreferOptions['resolution'];
      return;
    case 'handling':
      prefer.handling = value as 'strict' | 'lenient';
      return;
    default:
      // `tx=` is accepted by PostgREST but has no counterpart here.
      return;
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function parseNonNegativeInt(input: string | null | undefined, name: string): number | undefined {
  if (input === null || input === undefined || input.trim() === '') return undefined;
  const value = Number(input);
  if (!Number.isInteger(value) || value < 0) {
    throw new QueryParseError(`failed to parse ${name} parameter: '${input}'`);
  }
  return value;
}

function parseOptionalList(input: string | null): string[] | undefined {
  if (!input) return undefined;
  const items = splitTopLevel(input).map((item) => unquote(item));
  return items.length > 0 ? items : undefined;
}
