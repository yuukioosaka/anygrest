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
  /**
   * `like(anyof)` / `like(allof)` and their case-insensitive twins.
   * `(any)` / `(all)` are the quantifier spelling postgrest-js sends
   * (`.likeAnyOf`), parsed into the same operators.
   */
  'like(anyof)',
  'like(allof)',
  'ilike(anyof)',
  'ilike(allof)',
  'not.like(anyof)',
  'not.like(allof)',
  'not.ilike(anyof)',
  'not.ilike(allof)',
  'like(any)',
  'like(all)',
  'ilike(any)',
  'ilike(all)',
  'not.like(any)',
  'not.like(all)',
  'not.ilike(any)',
  'not.ilike(all)',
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
  /**
   * Maps a relation name that is not a table of the schema (a foreign key
   * constraint, an fk column, a junction table) to the table it relates to and
   * the hint that selects it.
   */
  resolveTable?: (name: string, depth: number) => { table: string; hints?: string[] } | undefined;
  /** Nesting depth of the node being parsed (0 = routed table's select). */
  depth?: number;
  /**
   * Names the request planned as embedding controls (`the_tasks.order` on
   * `the_tasks:tasks`): their dotted keys are controls, not filters, even when
   * the name resolves to a different table than the embed's alias.
   */
  isControlName?: (name: string) => boolean;
  /**
   * Keys the request planned as embedding controls, matched whole
   * (`the_tasks.order=body.desc` on `the_tasks:comments`). Their values are
   * control arguments, not filter values.
   */
  isControlKey?: (key: string) => boolean;
  /**
   * The whole request's control names, for keys outside the select tree (a
   * top-level `or=` term): `the_tasks.order` is not a column condition there.
   */
  isRequestControl?: (key: string) => boolean;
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
  // `id::text=eq.1` arrives whole from the query string: the value is not part
  // of the column's cast.
  if (input.includes('::')) {
    const equal = input.indexOf('=');
    if (equal !== -1 && input.indexOf('::') < equal) input = input.slice(0, equal);
  }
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
  // A relation name borrowed from the schema is not the embedded table: the
  // embed selects the related table's columns (`?select=projects(*)` beside
  // `projects_client_id_fkey`, `Plan.hs` legacy target names).
  const related = isRelation && options.resolveTable ? options.resolveTable(table, depth) : undefined;
  if (!isRelation) {
    throw new QueryParseError(
      `Could not find a relationship between the requested and embedded resource '${table}'`,
      400,
      'PGRST200',
    );
  }
  const relatedTable = related?.table ?? table;
  const relatedHints = related?.hints ?? hints;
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
    table: relatedTable,
    children,
    joinType,
    ...(cardinality ? { cardinality } : {}),
    orders: [],
    ...(relatedHints.length > 0 ? { hints: relatedHints } : {}),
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

/**
 * A logic modifier on a key rather than a column (`?not=and=(…)`), as PostgREST
 * splits a trailing `and`/`or` off every filter key.
 */
export function isLogicKey(key: string): boolean {
  return /^(?:not\.)*(?:and|or)$/.test(key);
}

/** A control parameter of the routed table or of an embed (`order`, `comments.limit`). */
export function isControlKey(key: string, isRelation?: (name: string) => boolean): boolean {
  if (RESERVED_PARAMS.has(key)) return true;
  const dot = key.indexOf('.');
  if (dot === -1) return false;
  // `not.and` / `not.or` are reserved as a whole, before the embed check.
  if (key === 'not.and' || key === 'not.or') return true;
  const head = key.slice(0, dot);
  // A dotted key that names an embed, or a logic group of an embed
  // (`comments.not.or`, whose whole head is `comments.not`), is its control;
  // anything else (`data.x`) is a filter key on a column, whatever the column
  // is called.
  const rest = key.slice(dot + 1);
  if (!isRelation) return false;
  return isRelation(head) || (LOGIC_PARAMS.has(rest) && isRelation(logicHead(head)));
}

/** The name a control key starts with: `the_tasks.order` -> `the_tasks`. */
function controlHead(key: string): string {
  const dot = key.indexOf('.');
  return key.slice(0, dot === -1 ? key.length : dot);
}

/** The relation a logic-group key names: `comments.not` -> `comments`. */
function logicHead(head: string): string {
  return head.slice(0, head.length - '.not'.length).trim();
}

/** Rejects the second occurrence of a key PostgREST parses only once. */
function assertNotRepeated(key: string, seen: Set<string>, shown = key): void {
  if (seen.has(key)) {
    throw new QueryParseError(
      `failed to parse filter (${shown}): the '${key}' parameter is repeated`,
    );
  }
  seen.add(key);
}

export function parseFilters(search: URLSearchParams, options: ParseOptions = {}): FilterNode | null {
  const conditions: FilterNode[] = [];
  const isRelation = options.isRelation;
  const isControlName = options.isControlName;
  const isPlannedControl = options.isControlKey;
  // A control of an embed carries the name the request planned
  // (`my_projects.name.eq.Engines` is `my_projects.or=`'s term).
  const controlsEmbedded = (name: string): boolean =>
    isRelation !== undefined && (isRelation(name) || (isControlName !== undefined && isControlName(name)));
  // PostgREST answers `PGRST100` when the same key is sent twice (the query
  // string parser keeps a list, the plan builder a single filter per key),
  // instead of AND-ing both filters. Repeated reserved parameters are ignored
  // the same way PostgREST does (`order=` keeps the last value).
  const seen = new Set<string>();

  for (const [key, rawValue] of search.entries()) {
    if (RESERVED_PARAMS.has(key)) {
      // A logic term over an embedded column (`or=(comments.body.eq.x)`) belongs
      // to the embedded resource, not to the routed table.
      if (referencesEmbedded(rawValue, controlsEmbedded)) continue;
      // A logic group of an aliased embed (`or=(the_tasks.order.asc)`) is the
      // embed's control, planned with the embed.
      if (isControlName !== undefined && referencesControl(rawValue, isControlName)) continue;
      if (key === 'and' || key === 'or') {
        // PostgREST applies every `or=`/`and=` parameter, so repeated trees are
        // AND-ed together instead of replacing each other.
        const node = parseLogicNode(key, rawValue, false, options);
        if (node) conditions.push(node);
      } else if (key === 'not.and' || key === 'not.or') {
        assertNotRepeated(key, seen);
        const node = parseLogicNode(key.slice(4), rawValue, true, options);
        if (node) conditions.push(node);
      }
      continue;
    }
    // A control of an embed (`comments.order`, `x.select`); validated with the
    // embed itself.
    if (isControlKey(key, isRelation) || (isPlannedControl !== undefined && isPlannedControl(key))) continue;
    // `apikey` is carried by clients such as supabase-js on every request; an
    // instance that does not authenticate from it ignores the parameter.
    if (key === 'apikey' && !rawValue.includes('.')) continue;
    // PostgREST always parses the value of every non-reserved key as a filter
    // (`pRequestFilter`), so `?bio=Analytical` or `?id` is `PGRST100`, never a
    // filter that is silently dropped (which would make a PATCH hit every row).
    if (rawValue === '' || (!rawValue.toLowerCase().startsWith('not.') && !splitOperator(rawValue))) {
      throw new QueryParseError(`failed to parse filter (${key}=${rawValue})`);
    }
    assertNotRepeated(key, seen, `${key}=${rawValue}`);
    const { column: source, jsonPath } = splitJsonPath(key);
    const { column, cast } = splitCast(source);
    const condition = parseCondition(column, rawValue, operatorOverride(key));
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
  // `key` is `embed.column` here, so the name counts when it is an embed or an
  // embed the request planned under an alias (`my_projects:projects(...)`).
  if (options.isRelation?.(name) || options.isControlName?.(name)) return null;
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
/**
 * The operator written with the column (`id::int.eq.1`, PostgREST's
 * `pRequestFilter` casting form): the value is what follows the operator.
 * Without it the whole key is the column (`data.a=eq.x`).
 */
function operatorOverride(key: string): FilterOperator | undefined {
  if (!key.includes('::')) return undefined;
  const dot = key.indexOf('.');
  if (dot === -1) return undefined;
  const operator = key.slice(dot + 1);
  return FILTER_OPERATORS.has(operator) ? (operator as FilterOperator) : undefined;
}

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

  if (isPatternList(operator) && !/^[({].*[)}]$/.test(rest)) {
    throw new QueryParseError(
      `failed to parse filter (${column}=${rawValue}): expected (...) or {...} but got '${rest}'`,
    );
  }

  const { value, raw } = parseValue(operator, rest);
  // `like` / `ilike` read `*` as the SQL wildcard (`%`); a `%` the client sent
  // stays one, so only `*` is rewritten (SqlFragment.hs:429-430,455).
  return { kind: 'condition', column, operator, value: applyStarWildcard(operator, value), raw };
}

function isPatternList(operator: FilterOperator): boolean {
  return operator.endsWith('(anyof)') || operator.endsWith('(allof)');
}

/** PostgREST maps `*` to `%` in every `like` / `ilike` operand. */
const PATTERN_OPERATOR = /^(?:not\.)?i?like(?:\((?:anyof|allof|any)\))?$/;

function applyStarWildcard(
  operator: FilterOperator,
  value: ConditionNode['value'],
): ConditionNode['value'] {
  if (!PATTERN_OPERATOR.test(operator)) return value;
  const swap = (item: string): string => item.replace(/\*/g, '%');
  if (Array.isArray(value)) return value.map((item) => (item === null ? null : swap(item)));
  return typeof value === 'string' ? swap(value) : value;
}

/**
 * Splits `op.value` at the first top-level dot, keeping the `anyof|allof`
 * suffix attached to its operator (`like(anyof)` contains no dot but does
 * contain parentheses, which end the operator).
 */
function splitOperator(input: string): { operator: FilterOperator; rest: string } | null {
  // `fts(english)` carries a text-search configuration, `like(anyof)` a suffix.
  const match = /^(not\.)?[a-z_]+(?:\((?:anyof|allof|any|all|[A-Za-z_][\w ]*)\))?\./i.exec(input);
  if (!match) return null;
  return { operator: normalizeOperator(match[0].slice(0, -1)), rest: input.slice(match[0].length) };
}

/** `like(any)` / `ilike(all)` are the quantifier spelling of `(anyof)` / `(allof)`. */
function normalizeOperator(operator: string): FilterOperator {
  return operator.replace(/\((any|all)\)$/, (_all, quantifier: string) =>
    quantifier.toLowerCase() === 'any' ? '(anyof)' : '(allof)',
  ) as FilterOperator;
}

function parseValue(
  operator: FilterOperator,
  rest: string,
): { value: ConditionNode['value']; raw: string } {
  const anyof = operator.endsWith('(anyof)') || operator.endsWith('(allof)');
  if (operator === 'in' || operator === 'not.in' || anyof) {
    // PostgREST's `pSingleVal` takes the rest of the value as is; for the
    // pattern lists a PostgreSQL array literal (`{a,b}`, what postgrest-js
    // sends) means the same as the documented `(a,b)` list.
    const braces = rest.startsWith('{') && rest.endsWith('}');
    if (anyof && braces) {
      const items = splitTopLevel(rest.slice(1, -1)).map((item) => unquote(item));
      return { value: items, raw: rest };
    }
    if (!rest.startsWith('(') || !rest.endsWith(')')) {
      const expected = anyof ? '(...) or {...}' : '(...)';
      throw new QueryParseError(`failed to parse in filter, expected ${expected} but got '${rest}'`);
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
    // `<embed>.not.or` names the embed with its first two segments.
    let table = key.slice(0, dot);
    let rest = key.slice(dot + 1);
    if (table === 'not') continue;
    if (rest.startsWith('not.')) {
      table = key.slice(0, key.indexOf('.', dot + 1));
      if (table === 'not' || LOGIC_PARAMS.has(table.slice(table.lastIndexOf('.') + 1))) {
        // Not an embed: a column named like a logic keyword (`not.order=...`).
        table = key.slice(0, dot);
        rest = key.slice(dot + 1);
      } else {
        rest = key.slice(table.length + 1);
      }
    }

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

export function applyEmbeddings(
  nodes: SelectNode[],
  controls: EmbeddedControl[],
  options: {
    isRelationDepth?: ParseOptions['isRelationDepth'];
    startDepth?: number;
    resolveTable?: ParseOptions['resolveTable'];
  } = {},
): void {
  for (const control of controls) {
    for (const node of nodes) {
      if (node.kind !== 'relation') continue;
      const matches = node.alias === control.table || node.table === control.table;
      if (!matches) continue;

      if (control.select) {
        // The control's own select nests from the embed it shapes, which may
        // carry its own relations (`users.select=tasks(projects(*))`).
        node.children = parseSelect(control.select, {
          colonSeparated: false,
          ...(options.isRelationDepth ? { isRelationDepth: options.isRelationDepth } : {}),
          ...(options.startDepth !== undefined ? { depth: options.startDepth } : {}),
          ...(options.resolveTable ? { resolveTable: options.resolveTable } : {}),
        });
      }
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
/** Whether a logic tree names a control of an embed (`the_tasks.order`). */
function referencesControl(value: string, isControl: (name: string) => boolean): boolean {
  for (const name of dottedPrefixes(value)) {
    if (isControl(name)) return true;
  }
  return false;
}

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

// ---------------------------------------------------------------------------
// filter validation against the schema cache
// ---------------------------------------------------------------------------

/** A column of an entity: its type and whether it stores JSON. */
interface FilterColumn {
  dataType: string;
  json: boolean;
}

/** The schema cache, as far as filter validation needs it. */
export interface FilterSchema {
  table(name: string): { columns: ReadonlyArray<{ name: string; dataType: string }> } | undefined;
}

function columnsOf(entity: string, schema: FilterSchema): Map<string, FilterColumn> | undefined {
  const meta = schema.table(entity);
  if (!meta) return undefined;
  const columns = new Map<string, FilterColumn>();
  for (const column of meta.columns) {
    const dataType = String(column.dataType ?? '').toLowerCase();
    columns.set(column.name.toLowerCase(), { dataType, json: /^(json|jsonb)$/.test(dataType) });
  }
  return columns;
}

/** `comments.body` names the column `body` of the embed `comments`. */
function splitFilterKey(
  key: string,
  table: string,
  schema: FilterSchema,
): { path: string[]; column: string } {
  const segments = key.split('.').map((segment) => segment.trim());
  const column = segments.pop() ?? key;
  const path: string[] = [];
  let current = table;
  for (const segment of segments) {
    if (columnsOf(current, schema)?.has(segment.toLowerCase())) {
      // Past a column: the rest is one (dotted) name, not an embed path.
      return { path, column: [...segments.slice(path.length), column].join('.') };
    }
    path.push(segment);
    current = segment;
  }
  return { path, column };
}

/** SQLite column affinities (https://sqlite.org/datatype3.html#determination_of_column_affinity). */
type Affinity = 'integer' | 'real' | 'numeric' | 'text' | 'blob';

function affinityOf(dataType: string): Affinity {
  if (/int/.test(dataType)) return 'integer';
  if (/char|clob|text/.test(dataType)) return 'text';
  if (/blob|^$/.test(dataType)) return 'blob';
  if (/real|floa|doub/.test(dataType)) return 'real';
  return 'numeric';
}

const COMPARISONS: Record<string, string> = {
  eq: 'equal',
  neq: 'not equal',
  gt: 'greater',
  gte: 'greater or equal',
  lt: 'less',
  lte: 'less or equal',
  in: 'in',
  isdistinct: 'distinct from',
};

/** A value PostgreSQL casts to a date/time: UTC or numeric-offset, not a bare date. */
const ISO_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/;

function isDateTimeType(dataType: string): boolean {
  return /date|time/.test(dataType);
}

function isValidDateTime(literal: string): boolean {
  const [date, time] = literal.split(/[T ]/);
  const [year, month, day] = (date ?? '').split('-').map(Number);
  if (!year || !month || month < 1 || month > 12 || !day || day < 1) return false;
  // Rejects `2024-02-31`: the day must exist in the month.
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return false;
  if (time === undefined) return true;
  const [clock, offset] = time.split(/(?=[Z+-])/);
  const parts = (clock ?? '').split(':').map(Number);
  const [hours = 0, minutes = 0, seconds = 0] = parts;
  if (parts.length < 2 || hours > 23 || minutes > 59 || seconds > 59) return false;
  return offset === undefined || offset === 'Z' || /^[+-]\d{2}(?::?\d{2})?$/.test(offset);
}

/**
 * SQLite turns a literal compared with a numeric or date column into `0`
 * (`?id=lt.abc`, `?created_at=lt.notadate`), so `?id=lt.abc` matched every
 * row. PostgreSQL rejects the cast (`22P02`) and MySQL / SQL Server raise their
 * own conversion error; on SQLite the literal is checked here and refused with
 * `PGRST100` instead of returning rows.
 */
function assertComparableLiteral(
  condition: ConditionNode,
  entity: string,
  column: string,
  meta: FilterColumn,
): void {
  const { operator, value } = condition;
  const comparison = COMPARISONS[operator.replace(/^not\./, '')];
  if (!comparison) return;
  const numeric = ['integer', 'real', 'numeric'].includes(affinityOf(meta.dataType));
  const temporal =
    !numeric && isDateTimeType(meta.dataType) && !/interval/.test(meta.dataType);
  if (!numeric && !temporal) return;
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (item === null || typeof item === 'boolean') continue;
    const literal = item.trim();
    if (literal === '') continue;
    const valid = numeric
      ? Number.isFinite(Number(literal))
      : ISO_DATE_TIME.test(literal) && isValidDateTime(literal);
    if (valid) continue;
    throw new QueryParseError(
      `failed to parse filter (${column}=${condition.operator}.${condition.raw}): ` +
        `invalid input syntax for type ${meta.dataType || 'numeric'}: "${literal}"`,
    );
  }
}

function visitFilters(node: FilterNode, visit: (condition: ConditionNode) => void): void {
  if (node.kind === 'condition') {
    // A placeholder (`anygrest-json:…`) is re-parsed by the SQL builder.
    if (!node.column.startsWith(JSON_PATH_MARKER)) visit(node);
    return;
  }
  if (node.kind === 'not') {
    visitFilters(node.child, visit);
    return;
  }
  for (const child of node.children) visitFilters(child, visit);
}

/**
 * Resolves every filter against the schema cache before any SQL is built, the
 * way PostgREST plans filters (`QueryParams.hs:255-271`, `Plan.hs:906-919`):
 *
 * - A key that is not a column of the routed table, or not a column of the
 *   embed it names (`comments.body`), is `PGRST204` — PostgREST's
 *   "Could not find the '<col>' column of '<table>' in the schema cache". On
 *   PostgreSQL its own engine answers `42703`; SQLite only says
 *   `no such column`, which reached the client as `PGRST102` with the SQL text.
 * - On SQLite a literal that cannot be compared with a numeric column is
 *   refused here, because SQLite coerces it to `0` instead of failing.
 */
export function validateFilters(
  filters: FilterNode | null,
  table: string,
  schema: FilterSchema | undefined,
  dialect: string,
): void {
  if (!filters || !schema) return;
  visitFilters(filters, (condition) => {
    const { path, column } = splitFilterKey(condition.column, table, schema);
    const entity = path.length === 0 ? table : path[path.length - 1]!;
    const columns = columnsOf(entity, schema);
    if (!columns) return;
    const json = condition.jsonPath !== undefined || column.includes('->');
    const name = (json ? column.split('->')[0]! : column).replace(/::[\w\s[\]]+$/, '').trim();
    const meta = columns.get(name.toLowerCase());
    if (!meta) {
      throw new QueryParseError(
        `Could not find the '${name}' column of '${entity}' in the schema cache`,
        400,
        'PGRST204',
      );
    }
    if (dialect === 'sqlite' && !json && condition.cast === undefined) {
      assertComparableLiteral(condition, entity, name, meta);
    }
  });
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
