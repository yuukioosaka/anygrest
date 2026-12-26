import {
  QueryParseError,
  type ColumnNode,
  type ConditionNode,
  type EmbeddedControl,
  type FilterNode,
  type FilterOperator,
  type JsonOperand,
  type JsonPath,
  jsonPathLastKey,
  type LogicGroup,
  type LogicNode,
  type OrderNode,
  type PreferOptions,
  type AggregateFunction,
  type QueryAST,
  type RelationNode,
  type SelectNode,
} from './ast.js';

/**
 * Upper bounds that keep the parser from recursing or scanning without a
 * limit on request-controlled input.
 *
 * The query parser walks logic trees and embed selects recursively, and the
 * `select` parser re-scans its input at every embed level. A request with
 * thousands of nested `or=(or=(...))` groups or `a(a(a(...)))` embeds would
 * otherwise overflow the call stack or burn CPU before validation can reject
 * it; a request is refused with the same `400 PGRST100` as any other parse
 * error once it nests deeper than these limits. They are far above what a
 * real query nests, so PostgREST-compatible requests are unaffected.
 */
export const MAX_LOGIC_DEPTH = 32;
export const MAX_SELECT_DEPTH = 32;
/** Upper bound on the total items a single select may produce (any depth). */
export const MAX_SELECT_NODES = 1000;
/** Upper bound on the terms/condition nodes one logic tree may hold. */
export const MAX_LOGIC_TERMS = 1000;

/** Parser state shared by the select parser of one `parseSelect` call. */
interface ParseBudget {
  selectDepth: number;
  selectNodes: number;
}

function newBudget(): ParseBudget {
  return { selectDepth: 0, selectNodes: 0 };
}

/**
 * Counts the condition nodes of a logic tree against `MAX_LOGIC_TERMS`.
 *
 * `embeddedParams` and `parseFilters` re-split each group body with
 * `splitTopLevel` (linear in the group's length), so a parameter with tens of
 * thousands of terms costs quadratic time in the parser and the planner before
 * the SQL builder's own nesting check runs. Refusing a tree with more terms
 * than `MAX_LOGIC_TERMS` keeps that work bounded; the tree depth is already
 * bounded by `MAX_LOGIC_DEPTH`, so the walk here is iterative over siblings.
 */
function assertLogicTerms(children: FilterNode[], writtenKey: string): void {
  let count = 0;
  const stack: FilterNode[] = [...children];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.kind === 'condition') {
      count += 1;
    } else if (node.kind === 'not') {
      stack.push(node.child);
    } else if (node.kind === 'logic') {
      stack.push(...node.children);
    }
    if (count > MAX_LOGIC_TERMS) {
      // The value is not echoed: it is request-controlled and can be huge.
      throw new QueryParseError(
        `failed to parse logic tree (\`${writtenKey}=…\`): more than ${MAX_LOGIC_TERMS} terms ` +
          `(nesting is limited to ${MAX_LOGIC_DEPTH} levels)`,
        400,
        'PGRST100',
        `the logic tree of '${writtenKey}' holds more than ${MAX_LOGIC_TERMS} terms ` +
          `(max nesting depth ${MAX_LOGIC_DEPTH})`,
      );
    }
  }
}

function logicDepthError(): QueryParseError {
  return new QueryParseError(
    `failed to parse logic tree: nesting is deeper than the limit of ${MAX_LOGIC_DEPTH} levels`,
  );
}

function selectDepthError(): QueryParseError {
  return new QueryParseError(
    `failed to parse select parameter: nesting is deeper than the limit of ${MAX_SELECT_DEPTH} levels`,
  );
}

function selectNodesError(): QueryParseError {
  return new QueryParseError(
    `failed to parse select parameter: more than ${MAX_SELECT_NODES} items`,
  );
}

/**
 * Operators that take an `(any)` / `(all)` quantifier, in the order PostgREST
 * tries them (`QueryParams.hs:227-238`, `quantOperator`).
 */
const QUANTIFIED_OPERATORS = ['eq', 'gte', 'gt', 'lte', 'lt', 'like', 'ilike', 'match', 'imatch'] as const;

/** `eq(any)` / `gt(all)` / `not.like(all)`: a quantified single-value operator. */
const QUANTIFIED_OPERATOR = /^(not\.)?(?:eq|gte|gt|lte|lt|like|ilike|match|imatch)\((?:any|all)\)$/;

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
   * Range / array operators (`simpleOperator`, QueryParams.hs:215-225): they
   * take the rest of the value as one literal, so `cs.{2}` keeps its braces.
   */
  'cs',
  'cd',
  'ov',
  'sl',
  'sr',
  'nxr',
  'nxl',
  'adj',
  'not.cs',
  'not.cd',
  'not.ov',
  'not.sl',
  'not.sr',
  'not.nxr',
  'not.nxl',
  'not.adj',
  /**
   * PostgREST's `(any)` / `(all)` quantifiers on a single-value operator
   * (`QueryParams.hs:227-238,696-699`): `id=eq(any).{1,2}` is
   * `id = ANY(ARRAY[1,2])` (`SqlFragment.hs:427-458`), not a list of ORs.
   */
  ...QUANTIFIED_OPERATORS.flatMap((op) => [`${op}(any)`, `${op}(all)`, `not.${op}(any)`, `not.${op}(all)`] as FilterOperator[]),
  /** Full-text search (`fts` / `plfts` / `phfts` / `wfts`, optional `(config)`). */
  'fts',
  'plfts',
  'phfts',
  'wfts',
  'not.fts',
  'not.plfts',
  'not.phfts',
  'not.wfts',
]);

/**
 * A text-search operator and its dictionary: `phfts(german)`,
 * `not.wfts(english)`. Nothing else may carry a `(config)` suffix, which is
 * what keeps `eq(any)`/`eq(all)` from being read as one.
 */
const TEXT_SEARCH_OPERATOR = /^(not\.)?(?:fts|plfts|phfts|wfts)(\([A-Za-z0-9_$]+\))?$/;

/**
 * `cs` / `cd` / `ov` / `sl` / `sr` / `nxr` / `nxl` / `adj`, with or without
 * `not.` (`simpleOperator` in QueryParams.hs:215-225).
 */
const RANGE_OPERATOR = /^(?:not\.)?(?:cs|cd|ov|sl|sr|nxr|nxl|adj)$/;

/**
 * A quoted operand of `in.("…")` / `in.("a","b")`: the opening quote, the
 * content (a `"` ends it unless a backslash precedes it) and the closing quote.
 * It is what tells an `in` list from a logic group of the same text: PostgREST
 * parses a quoted value *before* a logic tree (`pOpExpr pLogicSingleVal`,
 * QueryParams.hs:679-683,870), so `or=(name.in.("a,b",c))` is one `in` term,
 * even though the quoted comma sits at the top level.
 */
function quotedOperandAt(input: string, index: number, end: number): number {
  if (input[index] !== '"') return -1;
  for (let i = index + 1; i < end; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input[i] === '"') return i;
  }
  return -1;
}

/** The operators `pOpExpr` reads after a term's key (`QueryParams.hs:685-717`). */
const LOGIC_OPERATOR_NAMES =
  'in|is|isdistinct|fts|plfts|phfts|wfts|eq|neq|gt|gte|lt|lte|like|ilike|match|imatch|cs|cd|ov|sl|sr|nxr|nxl|adj';

/**
 * The index of the dot that ends a term's key in a logic tree, or `-1`.
 *
 * A term is `pField` then `pOpExpr` (`pLogicFilter`, `QueryParams.hs:870`):
 * the key is a quoted name read whole, else every segment up to the operator
 * (`pField`, `QueryParams.hs:475-476`). The operator is a `pOpExpr` word,
 * `not.`-prefixed or not and followed by its `(…)` (`fts(english)`,
 * `eq(any)`), and it is followed by `.` or ends the term
 * (`arr.cs.{1,2}`, `id.in.(1,2)`). A JSON path (`data->>name`) or a cast
 * (`name::text`) is part of the key, so a term like `data->>name.eq.x` keeps
 * its path: `pSingleVal` reads a dotted operand to the end of the term.
 *
 * An embed term (`comments.body.eq.x`) is read the same way, so its key is
 * `comments.body` and `parseLogicTerm` drops it from this level.
 */
function keyDot(entry: string): number {
  let start = 0;
  if (entry.startsWith('"')) {
    const close = quotedOperandAt(entry, 0, entry.length);
    if (close !== -1) start = close + 1;
  }
  const operator = new RegExp(`((?:not\\.)*)(?:${LOGIC_OPERATOR_NAMES}|fts\\([^)]*\\)|plfts\\([^)]*\\)|phfts\\([^)]*\\)|wfts\\([^)]*\\))(?=\\.|$)`, 'i');
  for (let i = start; i < entry.length; i += 1) {
    if (entry[i] !== '.') continue;
    if (!operator.test(entry.slice(i))) continue;
    return i;
  }
  return -1;
}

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
  /**
   * Set when a control replaces the select of a spread embed (`...projects`),
   * whose columns are lifted onto its parent's row rather than nested.
   */
  spread?: boolean;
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
  /**
   * `true` when the name is a column of the table the embed resolves to. It
   * separates an aggregate shorthand (`comments(count)`) from a real column.
   */
  isColumn?: (table: string, name: string) => boolean;
  /** `true` when the name is a table of the served schema. */
  hasTable?: (name: string) => boolean;
  /** The table a top-level select reads, for the `isColumn` check. */
  table?: string;
  /**
   * Whether aggregate selects are served (`db-aggregates-enabled`, off by
   * default). With it off the select parser refuses `count()`, `col.sum()`, …
   * with `PGRST123` before any filter or column is validated, so the feature
   * stays off even for a request that is also invalid elsewhere.
   */
  dbAggregates?: boolean;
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
  /**
   * The embed path of a logic-group key, dropped before the group's tree is
   * read: `children.and=(…)` is read as `and=(…)` (`pLogicPath`).
   */
  stripControlPath?: (key: string) => string;
}

export function parseQuery(search: URLSearchParams, options: ParseOptions = {}): QueryAST {
  const select = parseSelect(search.get('select') ?? '*', options);
  const filters = parseFilters(search, options);
  const orders = parseOrder(search.get('order'));
  // `?limit`/`?offset` are ranges, not integers the reader validates: a value
  // that is not an integer is ignored, and a negative `limit` is refused by the
  // caller as `PGRST103` (`QueryParams.hs:182-213`, `ApiRequest.hs:232-245`).
  const { limit, offset } = levelWindow(parameterRange(search.get('limit'), search.get('offset')));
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
  return splitValues(input, separator, undefined);
}

/**
 * The values of a logic group's body (`pLogicTree`'s `sepBy1`,
 * `QueryParams.hs:861`).
 *
 * `self` is the depth of the body's own parentheses, so a comma ends a value
 * wherever it sits shallower than that. An `in.(…)` list and a `{…}` array
 * literal stay inside one value: `pLogicSingleVal` reads an operand to the
 * next `,` or `)` at the body's depth (`QueryParams.hs:910-922`).
 */
function splitValues(input: string, separator: string, self: number | undefined): string[] {
  const parts: string[] = [];
  let depth = 0;
  let braces = 0;
  let current = '';

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    // PostgREST only quotes inside a filter value (`pQuotedValue`); it never
    // reads `'` as a quote. A `"…"` is one operand, an `in.(…)` list may hold
    // any comma (`pListElement` reads up to `,` or `)`), and a range literal
    // (`cs.{a, b}`, `pIdentifier` accepts spaces) too.
    if (char === '"') {
      const close = quotedOperandAt(input, i, input.length);
      if (close !== -1) {
        current += input.slice(i, close + 1);
        i = close;
        continue;
      }
    }
    // A `(` opens a group or an `in.(…)` list, a `{` an array literal: their
    // commas are below the top level, or below the body's own for `self`.
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === '{') braces += 1;
    if (char === '}') braces -= 1;
    if (char === separator && (self === undefined ? depth === 0 : depth < self) && braces === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0 || parts.length === 0) parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}


// ---------------------------------------------------------------------------
// select
// ---------------------------------------------------------------------------

export function parseSelect(input: string, options: ParseOptions = {}): SelectNode[] {
  const trimmed = input.trim();
  // An empty `select` (or a `*`) asks for every column. Only a parenthesised
  // embed can ask for none (`name()`).
  if (trimmed === '') return [{ kind: 'column', column: '*', alias: '*' }];
  // The budget covers this select and every embed below it: each embed level
  // is one step of `selectDepth`, and the items of all levels together are
  // counted against `selectNodes`, so one request cannot shed the limits by
  // nesting again at every level.
  return parseSelectNodes(trimmed, options, newBudget());
}

/**
 * The select list of a parenthesised embed: `name()` selects nothing, and its
 * children are an empty list, which PostgREST renders as no key at all
 * (`Plan.hs:735-746` `rsEmptyEmbed`).
 */
function parseSelectChildren(input: string, options: ParseOptions, budget: ParseBudget): SelectNode[] {
  const trimmed = input.trim();
  if (trimmed === '') return [];
  return parseSelectNodes(trimmed, options, budget);
}

function parseSelectNodes(trimmed: string, options: ParseOptions, budget: ParseBudget): SelectNode[] {
  if (trimmed === '*') {
    return [{ kind: 'column', column: '*', alias: '*' }];
  }

  const explicitColumns = splitTopLevel(trimmed);
  // Wide lists are counted as they are split: `splitTopLevel` scans the whole
  // list once (`O(n)`), and each item is then parsed; a request that hands in
  // tens of thousands of items is refused before that work starts.
  if (budget.selectNodes + explicitColumns.length > MAX_SELECT_NODES) throw selectNodesError();
  budget.selectNodes += explicitColumns.length;
  // Every embed item opens one more level of nesting, however it is written
  // (`rel(...)`, `rel!hint(...)`, `...rel(...)`). The check runs before the
  // items are parsed, so a deeply nested request is refused before the parser
  // recurses into its body; only an item with a real embed body (`( … )`
  // closed by the end of the item) counts as an embed, so a column such as
  // `alias:col->key` or an aggregate's `count()` does not spend a level.
  const embeds = explicitColumns.map((entry) => opensEmbed(entry, options));
  const opens = embeds.some(Boolean);
  if (opens) {
    if (budget.selectDepth + 1 > MAX_SELECT_DEPTH) throw selectDepthError();
    budget.selectDepth += 1;
  }
  const nodes = explicitColumns.map((entry, index) =>
    parseSelectItem(entry, options, budget, embeds[index] === true),
  );
  if (opens) budget.selectDepth -= 1;

  // PostgREST always returns relation embeds in addition to the listed columns
  // only when `*` is requested; here `*` simply means "all columns".
  if (nodes.some((node) => node.kind === 'column' && node.column === '*')) {
    return nodes.filter((node) => node.kind === 'relation' || node.column === '*');
  }
  return nodes;
}

function parseSelectItem(
  entry: string,
  options: ParseOptions,
  budget: ParseBudget,
  opensEmbed: boolean,
): SelectNode {
  // `select=count` is the backwards-compatible spelling of `count()`: a bare
  // `count` is an aggregate whenever the table has no column of that name
  // (`ApiRequest.hs` `pRequestSelect` reads it as the aggregate's alias).
  const bare = aliasPart(entry).trim();
  const outerTable = options.table;
  if (bare === 'count' && outerTable && options.isColumn && !options.isColumn(outerTable, 'count')) {
    return refuseAggregate(options, { kind: 'column', column: '', alias: 'count', aggregate: 'count' });
  }
  // A spread embed (`...projects(name)`) is an embed whose columns are lifted
  // onto the parent row, so it is parsed exactly like one.
  const spread = isSpreadItem(entry) || options.spread === true;
  // An aggregate is `count()` or `col.fn()`, optionally followed by a cast
  // (`sum()::text`); an embed is `rel(...)`, whose braces hold no dot before
  // them. Only the aggregate form skips the embed check. A spread is never an
  // aggregate: the `...` prefix reads as a `col.fn()` separator to that form,
  // so `...processes()` would become the column it names instead of the empty
  // spread it is. Upstream keeps the two apart by constructor
  // (`ApiRequest/Types.hs:101-121` `SelectField` / `SpreadRelation`).
  if (!spread && isAggregateItem(aliasPart(entry))) return refuseAggregate(options, parseColumnItem(entry));
  const head = spread ? entry.trimStart().slice(3) : entry;
  const braceIndex = findEmbedBrace(head);
  // A trailing character after the closing brace (`projects(count)'`, as the
  // spec writes it) does not make the item a column: PostgREST's parser reads
  // the relation and stops at the brace (`ApiRequest.hs` `pRequestSelect`).
  if (opensEmbed) {
    const embed = closingBraceAt(head, braceIndex);
    const relation = parseRelationItem(
      head.slice(0, braceIndex),
      head.slice(braceIndex + 1, embed),
      options,
      budget,
    );
    refuseAggregate(options, relation);
    return spread ? { ...relation, spread: true } : relation;
  }
  return parseColumnItem(entry);
}

/**
 * An aggregate select (`count()`, `col.sum()`, …) is a disabled feature unless
 * the server turns it on (`Plan.hs` `validateAggFunctions`,
 * `db-aggregates-enabled`, off by default): the parser refuses the item with
 * `PGRST123` before any filter or column of the request is validated, so a
 * request that is also invalid elsewhere still gets the aggregate answer.
 */
function refuseAggregate<T extends SelectNode>(options: ParseOptions, node: T): T {
  if (options.dbAggregates === false && hasAggregate(node)) {
    throw new QueryParseError('Use of aggregate functions is not allowed', 400, 'PGRST123');
  }
  return node;
}

/** True when the node, or any embed below it, selects an aggregate. */
function hasAggregate(node: SelectNode): boolean {
  if (node.kind === 'column') return node.aggregate !== undefined;
  return node.children.some(hasAggregate);
}

/**
 * Whether the item is an embed whose body is its whole tail (`rel(...)`,
 * `rel!hint(...)`, `...rel(...)`), as `parseSelectItem` reads it: no spread
 * alias or aggregate comes first, the first `(` is the embed brace, and it
 * closes the item (text after the brace is allowed, the item still reads the
 * relation).
 */
function opensEmbed(entry: string, options: ParseOptions): boolean {
  const bare = aliasPart(entry).trim();
  const outerTable = options.table;
  if (bare === 'count' && outerTable && options.isColumn && !options.isColumn(outerTable, 'count')) {
    return false;
  }
  const spread = isSpreadItem(entry) || options.spread === true;
  if (!spread && isAggregateItem(aliasPart(entry))) return false;
  const head = spread ? entry.trimStart().slice(3) : entry;
  const braceIndex = findEmbedBrace(head);
  return braceIndex !== -1 && closingBraceAt(head, braceIndex) !== -1;
}

/** Index of the brace closing the embed that opens at `open`, or `-1`. */
function closingBraceAt(input: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = open; index < input.length; index += 1) {
    const char = input[index]!;
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** `true` when the item is an aggregate rather than an embed. */
function isAggregateItem(item: string): boolean {
  const text = item.trim();
  // The cast written after the aggregate (`count()::text`) belongs to it, so it
  // is not part of what decides the form. Every `::`-separated segment is
  // dropped at once: a group that repeats a body which can also match the empty
  // string backtracks polynomially on input like `::::…`.
  const bare = stripTrailingCast(text);
  if (bare === 'count()') return true;
  return /\.[a-z]+\(\)(?:::[\s\S]*)?$/i.test(text);
}

/**
 * The item without a trailing `::type` or a chain of them.
 *
 * Found by scanning for the last `::` run instead of the repeated-group
 * regular expression upstream used: a group whose body can also match the empty
 * string backtracks polynomially on input like `::::…`, which a request can
 * send. The scan is linear in the item's length.
 */
function stripTrailingCast(text: string): string {
  let end = text.length;
  // Walk back over `::type::type…`: each step is `::` followed by any run
  // without a colon.
  for (;;) {
    let i = end;
    while (i > 0 && text[i - 1] !== ':') i--;
    if (i < 2 || text[i - 2] !== ':') return text.slice(0, end);
    end = i - 2;
  }
}

/** The `...rel(...)` form that lifts the related columns onto the parent row. */
function isSpreadItem(entry: string): boolean {
  return entry.trimStart().startsWith('...');
}

/**
 * The table an embed reads: the one its relation resolves to, else the name
 * itself when that names a table, else `undefined` (nothing to check columns
 * against, so the aggregate shorthand cannot be told apart).
 */
function resolveEmbedTable(
  options: ParseOptions,
  related: { table: string } | undefined,
  written: string,
): string | undefined {
  if (!options.hasTable) return undefined;
  if (related && options.hasTable(related.table)) return related.table;
  if (options.hasTable(written)) return written;
  return undefined;
}

/** The item with any `alias:` prefix removed. */
function aliasPart(entry: string): string {
  const colon = aliasSeparator(entry);
  return colon === -1 ? entry : entry.slice(colon + 1);
}

/**
 * Splits `col.fn()` and its cast (`col.sum()::text`) off an item. The cast
 * applies to the aggregate's result, so it is returned separately; the rest of
 * the item (`alias:` prefix included) parses exactly like a plain column.
 */
function splitAggregate(entry: string): { rest: string; cast?: string; aggregate?: AggregateFunction } {
  const names: AggregateFunction[] = ['sum', 'avg', 'min', 'max', 'count'];
  const trimmed = entry.trimEnd();
  // `count()` alone counts every row of the group rather than a column.
  if (trimmed === 'count()' || trimmed.startsWith('count()::')) {
    const cast = trimmed.slice('count()'.length).replace(/^::/, '').split('::')[0]!.trim();
    return { rest: '', ...(cast ? { cast } : {}), aggregate: 'count' };
  }
  for (const name of names) {
    const suffix = `.${name}()`;
    // An aggregate is the last thing the item reads: its call is followed by
    // its own cast and nothing else, never by an access (`->>key::int.sum()`
    // only matches through the `int` of the cast, so the call must end the
    // item). A JSON path cannot hold one: `pJsonKeyIdentifier` refuses `.`.
    const at = trimmed.indexOf(suffix);
    if (at === -1) continue;
    const after = trimmed.slice(at + suffix.length);
    if (after !== '' && !/^::[^:]*$/.test(after)) continue;
    const rest = trimmed.slice(0, at);
    if (rest.trim() === '') continue;
    const cast = after.startsWith('::') ? after.slice(2).split('::')[0]!.trim() : '';
    return { rest, ...(cast ? { cast } : {}), aggregate: name };
  }
  return { rest: entry };
}

/**
 * Index of the `:` that separates `alias:column`, ignoring the pairs that make
 * up a cast (`id::text` has an alias only when written as `x:id::text`) and the
 * ones inside a quoted name (`":arr->ow::cast"`).
 */
function aliasSeparator(input: string): number {
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === '"') {
      i = quotedEnd(input, i);
      continue;
    }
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
 * The index of the `"` that closes the quoted name opened at `start`.
 *
 * A quoted name is `"` … `"` with `""` standing for one `"` and `\"` for a
 * literal `"` (`pQuotedValue`, `ApiRequest/QueryParams.hs:734-737`). The text
 * is read to the *last* closing quote before the end of `input`, so a name that
 * is itself quoted is not cut short.
 */
function quotedEnd(input: string, start: number): number {
  for (let i = start + 1; i < input.length; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input[i] !== '"') continue;
    if (input[i + 1] === '"') {
      i += 1;
      continue;
    }
    return i;
  }
  return input.length - 1;
}

/**
 * A name as written (`"a.b"` included) to the name the engine knows: a quoted
 * name loses its quotes and its escapes, an unquoted one is taken as is.
 *
 * The value is only ever passed to `assertIdentifier`, which refuses anything
 * but `[A-Za-z_$][A-Za-z0-9_$]*`, and the identifier is then quoted by the
 * query builder — so a quote in the name can never reach the SQL text
 * (`Catalog/Identifiers.hs:58-59` `escapeIdent`, `Query/SqlFragment.hs:184`
 * `pgFmtIdent`).
 */
export function unquoteIdentifier(value: string): string {
  const text = value.trim();
  if (!text.startsWith('"')) return text;
  const end = quotedEnd(text, 0);
  const inner = text.slice(1, end);
  return inner.replace(/\\"/g, '"').replace(/""/g, '"');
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
  const start = findOutsideQuotes(input, '::');
  if (start === -1) return { column: input };
  const column = input.slice(0, start);
  const rest = input.slice(start + 2);
  const next = rest.indexOf('::');
  const cast = (next === -1 ? rest : rest.slice(0, next)).trim();
  return { column, ...(cast ? { cast } : {}) };
}

/** The index of `text` in `input` outside any quoted name, or `-1`. */
function findOutsideQuotes(input: string, text: string): number {
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === '"') {
      i = quotedEnd(input, i);
      continue;
    }
    if (input.startsWith(text, i)) return i;
  }
  return -1;
}

/**
 * The JSON path grammar of `select` and `order`, a port of `pJsonPath`
 * (`ApiRequest/QueryParams.hs:443-472`): an operation is `->` / `->>` and an
 * operand, an operand is a signed number that ends the operation (an index) or
 * a key (`pJsonKeyName`), and the operations run left to right.
 *
 * `whole` is the item as written and `position` where the path starts in it:
 * the positions the messages report are those of `pFieldName`'s parser, which
 * is never reset, so the `(` of `data->(!@#` is at column 7 of the item.
 */
function jsonPathAt(
  whole: string,
  name: 'select' | 'order',
  position: number,
): { jsonPath: JsonPath; end: number } {
  const operations: JsonPath['operations'] = [];
  let pos = position;
  while (whole.startsWith('->', pos)) {
    const kind = whole.startsWith('->>', pos) ? 'text' : 'json';
    pos += kind === 'text' ? 3 : 2;
    // `pJsonOperand`: `try pJIdx <|> try pJKey`. The operand's text ends at the
    // next arrow or at the cast that follows it (`pJIdx`'s `pEnd` looks for
    // both, and for `.` and `,`).
    const next = whole.slice(pos).search(/->|::/);
    const end = next === -1 ? whole.length : pos + next;
    const operand = jsonPathOperand(whole, pos, whole.slice(pos, end), name);
    operations.push({ kind, operand: operand.operand });
    pos = operand.end;
  }
  return { jsonPath: { operations }, end: pos };
}

/**
 * One operand, read from `whole` at `at`, with `text` the part of the item
 * `pJKey` would read (`pJsonOperand`). `end` is where the operand stops, which
 * a rejected index leaves in the middle of the item.
 */
function jsonPathOperand(
  whole: string,
  at: number,
  text: string,
  name: 'select' | 'order',
): { operand: JsonOperand; end: number } {
  const sign = text[0] === '-' || text[0] === '+' ? 1 : 0;
  const digits = /^\d+/.exec(text.slice(sign))?.[0] ?? '';
  // A signed number that ends the operand is an index (`pJIdx`); any other text
  // is a key, so `0xy1` is a key (`JsonOperatorSpec.hs`, "only treats well formed
  // numbers as indexes"). The whole operand stays the key's text, dashes
  // included: `sepByDash` joins them into one name, so `23-xy-45` is that key.
  if (digits !== '' && sign + digits.length === text.length) {
    return {
      operand: { key: text.slice(sign), index: true, ...(text[0] === '-' ? { negative: true } : {}) },
      end: at + text.length,
    };
  }
  // A sign with no digits is the failure Megaparsec reports: `->>--34` and
  // `->>-xy-4` are both `unexpected "-"` / `unexpected "x" expecting digit`.
  if (sign === 1 && digits === '') {
    const bad = whole[at + sign];
    jsonPathFailure(whole, name, at + sign, bad === undefined ? undefined : `"${bad}"`, ['digit']);
  }
  // `try pJIdx <|> try pJKey` leaves the key a plain `many1` of the operand
  // when it starts with digits but carries a sign (`->-2`), and then `pEnd` of
  // the following cast is what the path stops at: `data->0->>-2::int` reads the
  // key `-2` and casts it, while `data->-2->>a` has no cast and the operand is
  // all there is.
  const key = jsonPathKey(whole, at, text, name);
  const indexLike = sign + digits.length > 0 && sign + digits.length === text.length;
  return {
    operand: { key: indexLike ? `${text[0] === '-' ? '-' : ''}${key}` : key, index: false },
    end: indexLike && whole.startsWith('::', at + key.length) ? at + key.length : at + text.length,
  };
}

/**
 * The `PGRST100` of a rejected JSON path: the message of `splitCast`'s error is
 * the source position `pFieldName` reports (`"failed to parse select parameter
 * (<item>)" (line 1, column <n>)`) and the details are Parsec's.
 */
function jsonPathFailure(
  whole: string,
  name: 'select' | 'order',
  position: number,
  unexpected: string | undefined,
  expecting: string[],
): never {
  const rendered = [unexpectedDescription([unexpected ?? 'end of input']), mergeExpectations(expecting, true)]
    .filter((part) => part !== '')
    .join(' ');
  throw new QueryParseError(
    `"failed to parse ${name} parameter (${whole})" (line 1, column ${position + 1})`,
    400,
    'PGRST100',
    rendered,
  );
}

/** `pJsonKeyName`: a quoted key as written, else an identifier up to a reserved character. */
function jsonPathKey(whole: string, at: number, text: string, name: 'select' | 'order'): string {
  if (text[0] === '"') {
    const close = text.indexOf('"', 1);
    return close === -1 ? text.slice(1) : text.slice(1, close);
  }
  // `pJsonKeyIdentifier` reads up to `(`, `:`, `.`, `,` or `>`; a `-` only
  // separates the parts of a key, which `sepByDash` joins again.
  const reserved = text.search(/[(:.,>]/);
  const end = reserved === -1 ? text.length : reserved;
  if (end === 0) {
    const bad = whole[at];
    jsonPathFailure(whole, name, at, bad === undefined ? undefined : `"${bad}"`, [
      // `pJKey` and `pJIdx` are alternatives, so both of their expectations are
      // reported (`"-", digit or ...`), and a lone sign is the key's own
      // separator (`->>-34`).
      '"-"',
      'digit',
      'any non reserved character different from: .,>()',
    ]);
  }
  return text.slice(0, end).trim();
}

/**
 * Splits the JSON path out of a filter key (`data->>name`).
 *
 * A filter key is a tree path (`pTreePath`, `QueryParams.hs:312-314`): a field
 * name and the JSON path `pJsonPath` reads after it, so a filter's path follows
 * the same grammar as a select's and an index is one where a select writes one
 * (`data->0=eq.{"d":"test"}`). What follows the path is the cast
 * (`col->>x::integer=eq.1`), which applies to the accessed value.
 */
export function splitJsonPath(input: string): { column: string; jsonPath?: JsonPath; cast?: string } {
  const arrow = findOutsideQuotes(input, '->');
  if (arrow === -1) return { column: input };
  const { jsonPath, end } = jsonPathAt(input, 'select', arrow);
  const after = input.slice(end);
  const cast = after.startsWith('::') ? after.slice(2).split('::')[0]!.trim() : '';
  return { column: input.slice(0, arrow), jsonPath, ...(cast ? { cast } : {}) };
}

/**
 * The output name a JSON path item with no alias is projected under: the last
 * key, or the column when the path ends on an index (an index has no name, so
 * `data->0` keeps `data`; `JsonOperatorSpec.hs`, "can get array of objects").
 */
function jsonPathOutputName(path: JsonPath, column: string): string {
  const key = [...path.operations].reverse().find((operation) => !operation.operand.index);
  return key?.operand.key ?? column;
}

function parseColumnItem(entry: string): ColumnNode {
  let rest = entry;
  let alias: string | undefined;
  // `aliasSeparator` points at the first `:` of a `::` cast when the item has
  // no alias (`count()::text`, `col::int.sum()`), so that is not an alias.
  const colon = aliasSeparator(rest);
  if (colon !== -1 && rest[colon + 1] !== ':') {
    alias = rest.slice(0, colon).trim();
    rest = rest.slice(colon + 1).trim();
  }

  // The pieces nest, outermost last: `alias:` `col` `->>key` `::cast` `.fn()`
  // `::cast`. The access is read first (it ends at `->` or `::`), then the
  // aggregate, so neither a call nor a cast is mistaken for a key or a column.
  const split = splitAggregate(rest);
  const aggregate = split.aggregate;
  const quoted = rest.trimStart().startsWith('"');
  const { column: source, jsonPath, cast: jsonCast } = splitJsonPath(split.rest);
  const { column: written, cast } = splitCast(source);
  const column = unquoteIdentifier(written);
  // A cast written on the column (`col::int.sum()`) or after the access
  // (`->>key::int.sum()`) applies before the aggregate; one written after the
  // aggregate (`sum()::text`) applies to its result and is the one reported.
  const outputCast = split.cast ?? (aggregate ? undefined : cast ?? jsonCast);
  const inputCast = aggregate ? cast ?? jsonCast : undefined;
  const notQualifiedColumn = !quoted && column.indexOf('.') !== -1;

  if (rest === '' && aggregate !== 'count') {
    throw new QueryParseError(`failed to parse select parameter: '${entry}'`);
  }

  return {
    kind: 'column',
    column,
    // A name with a `.` in it is a column of a function that takes the row
    // type of a composite return type (`text_search_vector.tsearch_to_tsvector`,
    // the fixtures' "works with tsvector computed fields"): PostgREST looks
    // the whole written name up in the row type's columns, and the output key
    // is the name as written (`Plan.hs:336-344` `resolveTableFieldName`,
    // `Query.hs` `pgStmt` projection).
    ...(notQualifiedColumn ? { qualifiedName: unquoteIdentifier(source) } : {}),
    alias: alias ?? (aggregate ? aggregate : jsonPath ? jsonPathOutputName(jsonPath, column) : column),
    ...(aggregate ? { aggregate } : {}),
    ...(jsonPath ? { jsonPath } : {}),
    ...(outputCast ? { cast: outputCast } : {}),
    ...(inputCast ? { inputCast } : {}),
  };
}

function parseRelationItem(head: string, body: string, options: ParseOptions, budget: ParseBudget): RelationNode {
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

  // `col.count()` is an aggregate on a column, never an embed; the aggregate is
  // stripped before this point, so a dot left here names no relation.
  const table = rest;
  if (options.spread === true) {
    // A spread names its table directly (`...projects(...)`): the schema
    // qualifier of `...other_schema.table(...)` is not a relation path.
    const name = table.includes('.') ? table.slice(table.lastIndexOf('.') + 1) : table;
    return {
      ...parseSpreadName(name, name, body, options, options.depth ?? 0, budget),
      joinType,
      ...(cardinality ? { cardinality } : {}),
      ...(hints.length > 0 ? { hints } : {}),
    };
  }
  if (table.indexOf('.') !== -1) {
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
  // The shorthand check needs the table the embed actually reads; a resolver
  // that answers with the embedding table names no column of it (`user`).
  const resolvedTable = resolveEmbedTable(options, related, table);
  if (!isRelation) {
    throw new QueryParseError(
      `Could not find a relationship between the requested and embedded resource '${table}'`,
      400,
      'PGRST200',
    );
  }
  const relatedTable = related?.table ?? table;
  const relatedHints = related?.hints ?? hints;
  // A spread's columns are read by the table it embeds (`...projects`), while
  // an embed's are read by the relation: only the embed answers an aggregate
  // shorthand (`comments(count)`) by resolving the related table of a hint.
  const children = parseSelectChildren(
    body,
    { ...options, depth: depth + 1, colonSeparated: true },
    budget,
  );
  // An embed borrows the `col:rel(...)` alias form for its aggregate shorthand
  // (`count` or JSON keys in place of a column), so an unaliased item that
  // names no column of the related table becomes `count` (`ApiRequest.hs`
  // `pRequestSelect` uses the item as the alias and `count` as the aggregate).
  // The embed reads the table of the relation it resolved to, never the name
  // written for it (`user` is a constraint of `comments` on `users`).
  const embeddedTable = resolvedTable;
  const isColumn = options.isColumn && embeddedTable
    ? (name: string) => options.isColumn!(embeddedTable, name)
    : undefined;
  // Without a schema to check against, `rel(count)` is still the shorthand: a
  // bare `count` beside nothing else is never a column of the related table.
  if (!isColumn && children.length === 1 && children[0]!.kind === 'column') {
    const only = children[0] as ColumnNode;
    if (!only.aggregate && !only.jsonPath && !only.cast && only.column === 'count') {
      only.aggregate = 'count';
      only.column = '';
    }
  }
  for (const child of children) {
    if (child.kind !== 'column' || child.aggregate || child.column === '*' || !isColumn) continue;
    // The shorthand names a JSON key as well as a column (`data->>name`), so
    // the last path segment decides.
    if (isColumn(child.column)) continue;
    if (child.jsonPath && isColumn(jsonPathLastKey(child.jsonPath))) continue;
    child.aggregate = 'count';
    child.alias = child.column;
    child.column = '';
    child.jsonPath = undefined;
  }
  // `name(*)` keeps the parser's long-standing all-columns node; only an
  // empty list (`name()`) means the embed selects no column.
  if (children.length === 0 && body.trim() === '*') children.push({ kind: 'column', column: '*', alias: '*' });
  if (body.trim() === '') children.length = 0;
  return {
    kind: 'relation',
    alias: alias ?? table,
    table: relatedTable,
    // `table` is the name as written; `relatedTable` is what it resolved to.
    ...(relatedTable === table ? {} : { writtenName: table }),
    children,
    joinType,
    ...(cardinality ? { cardinality } : {}),
    orders: [],
    ...(relatedHints.length > 0 ? { hints: relatedHints } : {}),
  };
}

/**
 * A spread written with a schema qualifier (`...test.budget_categories(...)`).
 *
 * The item names a table (`Plan.hs` `parseSpreadRelation`), not a relation
 * between the parent and it: PostgREST embeds the table itself and lets
 * `getJoinConditions` decide how the two are joined. The relation is therefore
 * not resolved against the parent here — a name this schema has no relation
 * for is still a valid spread — so its columns come from the table the
 * qualifier names (the qualifier is the schema, which this file never
 * resolves) and only the select is kept: the join, its hints and its
 * cardinality belong to the planner (`read.ts` `embedRelation`).
 */
function parseSpreadName(
  name: string,
  relatedTable: string,
  body: string,
  options: ParseOptions,
  depth: number,
  budget: ParseBudget,
): RelationNode {
  const children = parseSelectChildren(
    body,
    { ...options, depth: depth + 1, colonSeparated: true },
    budget,
  );
  const isColumn = options.isColumn && options.hasTable?.(relatedTable)
    ? (column: string) => options.isColumn!(relatedTable, column)
    : undefined;
  // The aggregate shorthand (`...rel(count)`), exactly as a regular embed reads
  // it (`ApiRequest.hs` `pRequestSelect`).
  for (const child of children) {
    if (child.kind !== 'column' || child.aggregate || child.column === '*' || !isColumn) continue;
    if (isColumn(child.column) || (child.jsonPath && isColumn(jsonPathLastKey(child.jsonPath)))) continue;
    child.aggregate = 'count';
    child.alias = child.column;
    child.column = '';
    child.jsonPath = undefined;
  }
  return {
    kind: 'relation',
    alias: name,
    table: relatedTable,
    children,
    joinType: 'left',
    orders: [],
    spread: true,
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

export function parseFilters(search: URLSearchParams, options: ParseOptions = {}): FilterNode | null {
  const conditions: FilterNode[] = [];
  const isRelation = options.isRelation;
  const isControlName = options.isControlName;
  const isPlannedControl = options.isControlKey;
  // A control of an embed carries the name the request planned
  // (`my_projects.name.eq.Engines` is `my_projects.or=`'s term).
  const controlsEmbedded = (name: string): boolean =>
    isRelation !== undefined && (isRelation(name) || (isControlName !== undefined && isControlName(name)));

  // PostgREST parses every `(key, value)` pair on its own (`pRequestFilter`,
  // QueryParams.hs:247-259) and the plan builder prepends each filter as a
  // statement of the `WHERE` forest (`addFilterToLogicForest`, Plan.hs:1248-1249),
  // so a repeated key (`id=eq.1&id=lt.5`) is two AND-ed conditions. A repeated
  // `not.and` / `not.or` is the same: `pRequestLogicTree` is applied to every
  // `logic` entry (QueryParams.hs:152-166, `filter`, not `lookup`).
  const stripControlPath = options.stripControlPath;
  for (const [writtenKey, rawValue] of search.entries()) {
    // `children.and=(…)` is the group `and=(…)` of the embed the path names
    // (`pLogicPath`: the group's own name is the last step).
    const key = stripControlPath === undefined ? writtenKey : stripControlPath(writtenKey);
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
        const node = parseLogicNode(key.slice(4), rawValue, true, options);
        if (node) conditions.push(node);
      }
      // A tree is refused once its terms outnumber `MAX_LOGIC_TERMS`, however
      // many levels they are spread over.
      assertLogicTerms(conditions, writtenKey);
      continue;
    }
    // A control of an embed (`comments.order`, `x.select`); validated with the
    // embed itself.
    if (isControlKey(key, isRelation) || (isPlannedControl !== undefined && isPlannedControl(key))) continue;
    // `apikey` is carried by clients such as supabase-js on every request; an
    // instance that does not authenticate from it ignores the parameter.
    if (key === 'apikey' && !rawValue.includes('.')) continue;
    // A group of a nested embed's own select (`children.gChildren.not.or=`) is
    // parsed with that embed, by `pLogicPath`; the key is a path, not a filter
    // of this tree, so its value is a group and never an operator expression.
    if (/\.(?:not\.)?(?:and|or)$/.test(writtenKey)) continue;
    // PostgREST parses only the *value* of a non-reserved key as a filter
    // expression (`pRequestFilter`, `QueryParams.hs:259-271`: the tree path of
    // the key is parsed first, then `parseFlt` runs on `v` alone). A value
    // without an operator fails that parse, and `mapError` reports Parsec's
    // position in the message with its own error text as the details
    // (`QueryParams.hs:910-920`). A value that parses is read by
    // `parseCondition`, which keeps the operator it finds.
    if (!splitOperator(rawValue)) {
      const failure = operationFailure(rawValue);
      if (failure) throw failure;
    }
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

/**
 * The operands of a logic group's body and the index of the `)` that closes
 * it (`pLogicTree`'s `sepBy1`, `QueryParams.hs:861`).
 */
function parseLogicBody(
  text: string,
  from: number,
  options: ParseOptions,
  depth: number,
): { children: FilterNode[]; next: number } {
  const childOptions: ParseOptions = { ...options, colonSeparated: false };
  const children: FilterNode[] = [];
  let index = from;
  for (;;) {
    const { node, next } = parseLogicOperand(text, index, childOptions, depth);
    if (node) children.push(node);
    index = next;
    // The operand stopped at the `,` that separates it from the next one, or at
    // the `)` that closes the body; spaces are allowed around both.
    const after = skipSpaces(text, index);
    if (after < text.length && text[after] === ',') {
      index = after + 1;
      continue;
    }
    // A group's body ends right after its closing paren, which the group itself
    // has already stepped over (`and(…)`); a term stops on it.
    if (after < text.length && text[after] === ')') index = after + 1;
    break;
  }
  return { children, next: index };
}

/**
 * A whole logic group written as a query parameter (`or=(…)`), parsed from its
 * key and value (`pLogicTree`, `QueryParams.hs:860-871`).
 */
function parseLogicNode(
  operator: string,
  rawValue: string,
  negated: boolean,
  options: ParseOptions,
  depth = 0,
): FilterNode | null {
  let innerNegated = negated;
  let rest = rawValue.trim();
  // `not.and=(...)` arrives as `not.(...)` and is handled as a negated node.
  if (rest.startsWith('not.')) {
    innerNegated = !innerNegated;
    rest = rest.slice(4).trim();
  }

  if (!rest.startsWith('(') || !rest.endsWith(')')) {
    throw new QueryParseError(`failed to parse logic tree (\`${operator}=${rawValue}\`)`);
  }

  // `parseLogicOperand` reads a body whose own `(`/`)` enclose it, the way a
  // nested group is written (`and(…)`) and the way `pLogicTree`'s `between`
  // reads the whole tree. Each group (`or=(…)`, `and(…)`, `not.and=…`) is one
  // level of nesting; a request deeper than `MAX_LOGIC_DEPTH` is refused here
  // instead of recursing until the call stack overflows.
  if (depth + 1 > MAX_LOGIC_DEPTH) throw logicDepthError();
  const body = `(${rest.trim().slice(1, -1)})`;
  const { children } = parseLogicBody(body, 1, options, depth + 1);
  if (children.length === 0) {
    throw new QueryParseError(`empty ${operator} expression: '${rest}'`);
  }
  return { kind: 'logic', operator: operator as 'and' | 'or', negated: innerNegated, children };
}

function logicGroupAt(text: string): { operator: 'and' | 'or'; negated: boolean; rest: string } | null {
  const match = /^(?:not\.)?(and|or)\(/i.exec(text);
  if (!match) return null;
  return {
    operator: match[1]!.toLowerCase() as 'and' | 'or',
    negated: match[0].startsWith('not.'),
    rest: text.slice(match[0].length - 1),
  };
}

function parseLogicOperand(
  text: string,
  from: number,
  options: ParseOptions,
  depth: number,
): { node: FilterNode | null; next: number } {
  const start = skipSpaces(text, from);
  let index = start;
  let negated = false;
  // `not.` may be separated from what it negates by spaces (`not. and (…)`).
  if (text.startsWith('not.', index)) {
    const after = skipSpaces(text, index + 'not.'.length);
    const word = logicWordAt(text, after);
    if (word) {
      negated = true;
      index = after;
    }
  }
  // A group: a bare logic word followed by its body (`and(…)`, `and (…)`).
  // `and(x)` where `and` is a column is a field: `pLogicFilter` reads the field
  // first and only a bare logic word is a group (`QueryParams.hs:860-864`).
  const word = logicWordAt(text, index);
  if (word) {
    if (depth + 1 > MAX_LOGIC_DEPTH) throw logicDepthError();
    const inner = parseLogicBody(text, skipSpaces(text, word.open + 1), options, depth + 1);
    return {
      node: toLogicNode(word.operator, inner.children, word.negated !== negated),
      next: inner.next,
    };
  }
  const tail = text.slice(start);
  // A nested group written as a key (`or=(a.eq.1,b.eq.2)`), which is how a
  // parameter's tree spells a group inside a group.
  const inlineOpen = tail.indexOf('(');
  const keyWord = tail.slice(0, inlineOpen).trim();
  const inline = keyWord === 'and' || keyWord === 'or' || keyWord === 'not.and' || keyWord === 'not.or' ? keyWord : null;
  if (inline) {
    if (depth + 1 > MAX_LOGIC_DEPTH) throw logicDepthError();
    const inner = parseLogicBody(text, skipSpaces(text, start + inlineOpen + 1), options, depth + 1);
    return {
      node: toLogicNode(inline.endsWith('or') ? 'or' : 'and', inner.children, inline.startsWith('not.')),
      next: inner.next,
    };
  }
  const dot = keyDot(tail);
  if (dot === -1) {
    throw new QueryParseError(`failed to parse logic tree element '${tail.trim()}'`);
  }
  const key = tail.slice(0, dot);
  // A term's value runs to the `,` or `)` that ends it at this level
  // (`pLogicSingleVal`, `QueryParams.hs:910-922`).
  const valueAt = skipSpaces(text, start + dot + 1);
  const value = readOperandValue(text, valueAt);
  return { node: termNode(key, value.value, options), next: value.next };
}

/**
 * The logic word written at `index`, when it directly opens a group: a bare
 * `and`/`or` (with an optional `not.`) and then `(` (`QueryParams.hs:860-871`).
 */
function logicWordAt(text: string, index: number): { operator: 'and' | 'or'; negated: boolean; open: number } | null {
  const match = /^(not\.)?(and|or)(?=\(|=\()/i.exec(text.slice(index));
  if (match) {
    const equals = text[index + match[0].length] === '=' ? 1 : 0;
    return {
      operator: match[2]!.toLowerCase() as 'and' | 'or',
      negated: match[1] !== undefined,
      // `match[0]` stops before the `(` (or the `=(`), which `open` points at.
      open: index + match[0].length + equals,
    };
  }
  // `lexeme` lets a space separate a group from its body (`and (…)`); only a
  // space makes the word a group, since `and(x)` is a field named `and`.
  const spaced = /^(not\.)?(and|or)[ \t]*(?=\()/i.exec(text.slice(index));
  if (!spaced) return null;
  return {
    operator: spaced[2]!.toLowerCase() as 'and' | 'or',
    negated: spaced[1] !== undefined,
    open: index + spaced[0].length,
  };
}

/** Skips spaces, which PostgREST allows between a group and inside its body. */
function skipSpaces(text: string, from: number): number {
  let index = from;
  while (index < text.length && /\s/.test(text[index]!)) index += 1;
  return index;
}

/** The value of a term, up to the `,` or `)` that ends it at this level. */
function readOperandValue(text: string, from: number): { value: string; next: number } {
  let index = from;
  let quoted = false;
  for (; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '\\' && quoted) {
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    // A value may carry its own parentheses (`in.(1,2)`, `fts(x).word`) or an
    // array literal (`{a,b}`); their commas belong to the value
    // (`pListElement`/`pPgArray`, `QueryParams.hs:910-922`). An operator's own
    // parameter is part of the value too, so the scan first runs over it
    // (`plfts(german).Art`).
    if (char === '(' && operatorWithParameter(text, from, index)) {
      index = matchingBracket(text, index);
      continue;
    }
    if (char === '(' || char === '{') {
      const close = matchingBracket(text, index);
      return { value: text.slice(from, close + 1).trim(), next: close + 1 };
    }
    if (char === ',' || char === ')') break;
  }
  return { value: text.slice(from, index).trim(), next: index };
}

/** Whether `text[at]` opens the parameter of the operator written at `from`. */
function operatorWithParameter(text: string, from: number, at: number): boolean {
  const name = text.slice(from, at).replace(/^not\./, '');
  return /^(?:fts|plfts|phfts|wfts|like|ilike|match|imatch)$/i.test(name);
}

/** Index of the bracket that closes the one at `from`, or the last index. */
function matchingBracket(text: string, from: number): number {
  let depth = 0;
  let quoted = false;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '\\' && quoted) {
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === '(' || char === '{') depth += 1;
    else if (char === ')' || char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return text.length - 1;
}

/** The node of one term (`pLogicFilter`, `QueryParams.hs:870`). */
function termNode(key: string, value: string, options: ParseOptions): FilterNode | null {
  const operator = splitOperator(value);
  if (options.colonSeparated === false && key.includes('->') && operator === null) {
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

function toLogicNode(operator: string, children: FilterNode[], negated: boolean): FilterNode {
  return { kind: 'logic', operator: operator as 'and' | 'or', negated, children };
}

/**
 * A logic term over an embedded column (`comments.body.eq.x`) is compiled by the
 * SQL side against the embedded resource; returning `null` leaves it out of the
 * routed table's filter tree.
 */
function parseLogicTerm(key: string, value: string, options: ParseOptions): FilterNode | null {
  // A bare column has no embed path; an empty name is not an embed name.
  const name = key.includes('.') ? key.slice(0, key.indexOf('.')) : '';
  if (name === '') return parseConditionWithPath(key, value);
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

function parseLogicNodeOrLeaf(value: string, options: ParseOptions): FilterNode | null {
  const group = logicGroupAt(value.trim());
  if (group) return parseLogicNode(group.operator, group.rest, group.negated, options);
  const dot = findTopLevel(value, '.');
  if (dot === -1) throw new QueryParseError(`failed to parse not() expression '${value}'`);
  const key = value.slice(0, dot);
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

/** The operators `simpleOperator` names (`QueryParams.hs:215-225`), `not.` aside. */
const SIMPLE_OPERATORS = [
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch',
  'isdistinct', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj',
] as const;
/** The operators `quantOperator` names (`QueryParams.hs:684-699`). */
const QUANT_OPERATORS = ['eq', 'gte', 'gt', 'lte', 'lt', 'like', 'ilike', 'match', 'imatch'] as const;

/** A Parsec failure at an absolute offset into the filter value. */
interface ValueFailure {
  at: number;
  /** The `unexpected` token; absent for a failure that only expects. */
  unexpected?: string;
  expected?: string;
  /**
   * `try (void $ lookAhead …)` failed without a message of its own: Parsec
   * merged it into the alternatives' failure instead of replacing it. When it
   * is the furthest failure, `pOperation` failed without consuming input and
   * its `<?> "operator (eq, gt, ...)"` label is the message.
   */
  silent?: boolean;
}

/** The `unexpected` token Parsec shows for the character at `index`. */
function unexpectedToken(input: string, index: number): string {
  const char = input[index];
  if (char === undefined) return '';
  // `SysUnExpect` prints a character as `P.show [c]` — the character itself,
  // whatever its case (`noop.0` reports `"o"`, `Analytical` reports `"A"`).
  if (char === ' ') return 'space';
  if (char === '\t') return 'tab';
  return `"${char}"`;
}

/**
 * The failure of a `try`-wrapped alternative of `pOperation`
 * (`QueryParams.hs:685-717`) that reached `offset`, or `null` when the
 * operator and its delimiter were read (so `pSingleVal` follows).
 */
function alternativeFailure(rest: string, offset: number, input: string, inputOffset: number): ValueFailure | null {
  if (rest[offset] === '.') return null;
  if (offset === rest.length) return { at: input.length, silent: true };
  return { at: inputOffset + offset, unexpected: unexpectedToken(rest, offset), expected: 'delimiter (.)' };
}

/**
 * How `pOpExpr pSingleVal` (`QueryParams.hs:679-717`) fails on the filter
 * value `input`, or `null` when it parses. `parseFlt` parses the value alone
 * (`pRequestFilter`, `QueryParams.hs:259-271`), so every offset is relative to
 * it.
 *
 * `pIn`, `pIs` and `pIsDist` are written without `try`: once one of their
 * keywords is read, nothing else is tried and its own failure is the answer.
 * The other alternatives are `try`-wrapped, so the furthest failure among them
 * is the one Parsec keeps (`try` rethrows the error with the furthest
 * position; a failure placed at end of input, from `eof`, is merged into the
 * alternatives' at parse time and only surfaces when it is the only one).
 */
function valueFailure(input: string, i = 0): ValueFailure | null {
  const rest = input.slice(i);
  const lower = rest.toLowerCase();
  const at = (offset: number): number => i + offset;
  // `pOpExpr` reads a bare `not` and then wants the delimiter, before any
  // operation (`QueryParams.hs:681`).
  if (lower === 'not') return { at: input.length, unexpected: 'end of input', expected: 'delimiter (.)' };
  if (lower.startsWith('in') && !lower.startsWith('isdistinct')) {
    const after = rest.slice(2);
    if (after.startsWith('.')) return null;
    if (after.startsWith('(')) return { at: at(2), unexpected: '"("', expected: 'operator (eq, gt, ...)' };
    if (after === '') return { at: input.length, unexpected: 'end of input', expected: 'operator (eq, gt, ...)' };
    return { at: at(2), unexpected: unexpectedToken(rest, 2), expected: '"("' };
  }
  if (lower.startsWith('is') && !lower.startsWith('isdistinct')) {
    const after = rest.slice(2);
    if (after.startsWith('.')) return null;
    if (after.startsWith('(')) return { at: at(2), unexpected: '"("', expected: 'operator (eq, gt, ...)' };
    if (after === '') return { at: input.length, unexpected: 'end of input', expected: 'operator (eq, gt, ...)' };
    return {
      at: at(2),
      unexpected: unexpectedToken(rest, 2),
      expected: 'isVal: (null, not_null, true, false, unknown)',
    };
  }
  if (lower.startsWith('isdistinct')) {
    const after = rest.slice('isdistinct'.length);
    if (after.startsWith('.')) return null;
    if (after === '') return { at: input.length, unexpected: 'end of input', expected: 'operator (eq, gt, ...)' };
    return { at: at('isdistinct'.length), unexpected: unexpectedToken(rest, 'isdistinct'.length), expected: 'end of input' };
  }

  const failures: ValueFailure[] = [];
  const keep = (failure: ValueFailure | null): void => {
    if (failure) failures.push(failure);
  };
  // `pFts`: `fts` / `plfts` / `phfts` / `wfts`, an optional `(config)` with a
  // `pIdentifier` in it, then the delimiter and `pSingleVal`.
  const ftsName = /^(?:plfts|phfts|wfts|fts)/i.exec(rest)?.[0];
  if (ftsName) {
    let offset = ftsName.length;
    if (rest[offset] === '(') {
      const close = rest.indexOf(')', offset);
      const identifier = close === -1 ? '' : rest.slice(offset + 1, close);
      if (close !== -1 && /^[A-Za-z0-9_ $]+$/.test(identifier)) offset = close + 1;
    }
    keep(alternativeFailure(rest, offset, input, i));
  }
  for (const name of SIMPLE_OPERATORS) {
    if (!lower.startsWith(name)) continue;
    if ((QUANT_OPERATORS as readonly string[]).includes(name) && (rest[name.length] === '(' || name.length >= 2)) {
      // `between (char '(') (char ')') pQuantifier`, where the quantifier is
      // `any` / `all` with an optional `not.` before it (`QueryParams.hs:696-699`).
      const quantifier = /^\((?:not\.)?(?:any|all)\)/i.exec(rest.slice(name.length));
      if (quantifier) {
        keep(alternativeFailure(rest, name.length + quantifier[0].length, input, i));
      } else if (rest[name.length] === '(') {
        // The quantifier did not parse: `pQuantOp` then wants the delimiter,
        // and `pOperation`'s own label is what Parsec reports
        // (`cs(german).{1}` gives `unexpected "(" expecting operator (eq, gt, ...)`).
        failures.push({ at: at(name.length), unexpected: unexpectedToken(rest, name.length), expected: 'operator (eq, gt, ...)' });
      } else {
        // Past the quantifier and its optional list: the delimiter is all that
        // `pQuantOp` still wants (`fts(german` gives `unexpected "(" expecting
        // delimiter (.)`).
        keep(alternativeFailure(rest, name.length, input, i));
      }
      continue;
    }
    keep(alternativeFailure(rest, name.length, input, i));
  }
  if (failures.length === 0) return null;
  let furthest = failures[0]!;
  for (const failure of failures) if (failure.at >= furthest.at) furthest = failure;
  if (furthest.at < input.length) return furthest;
  const atEnd = failures.filter((failure) => failure.at === input.length && !failure.silent);
  return atEnd.length > 0 ? atEnd[atEnd.length - 1]! : furthest;
}

/**
 * The `QPError` of a filter value `parseFlt` cannot parse: the message carries
 * Parsec's position and the details its error text (`translateError`,
 * `QueryParams.hs:910-920`). `pOpExpr` first tries `not` and its delimiter, so
 * the operation is parsed from after it once it was read.
 */
export function filterParseError(input: string, negated = false, found?: ValueFailure | null): QueryParseError {
  const failure =
    found ??
    (negated && input.toLowerCase() === 'not'
      ? { at: input.length, unexpected: 'end of input', expected: 'operator (eq, gt, ...)' }
      : { at: 0, unexpected: unexpectedToken(input, negated ? 4 : 0), expected: '"not" or operator (eq, gt, ...)' });
  const details =
    (failure.unexpected ? `unexpected ${failure.unexpected} ` : '') +
    `expecting ${failure.expected ?? 'operator (eq, gt, ...)'}`;
  return new QueryParseError(`"failed to parse filter (${input})" (line 1, column 1)`, 400, 'PGRST100', details);
}

/** Parses `column=op.value`, where the caller already stripped the `column=` part. */
export function parseCondition(writtenColumn: string, rawValue: string, operatorOverride?: FilterOperator): ConditionNode {
  // A quoted key (a column literally named `:arr->ow::cast`) names one column;
  // the quotes are not part of the name and cannot end up in the SQL text.
  const column = writtenColumn.startsWith(JSON_PATH_MARKER)
    ? writtenColumn
    : unquoteIdentifier(writtenColumn);
  let rest = rawValue;
  let operator = operatorOverride;

  if (!operator) {
    const parsed = splitOperator(rest);
    if (!parsed) throw filterParseError(rawValue, rawValue.toLowerCase().startsWith('not.'));
    operator = parsed.operator;
    rest = parsed.rest;
  }

  if (!FILTER_OPERATORS.has(operator) && !TEXT_SEARCH_OPERATOR.test(operator)) {
    throw new QueryParseError(
      `failed to parse filter (${column}=${rawValue}): unknown operator '${operator}'`,
      400,
      'PGRST100',
    );
  }

  if (isListOperator(operator) && !/^[({].*[)}]$/.test(rest)) {
    throw new QueryParseError(
      `failed to parse filter (${column}=${rawValue}): expected (...) or {...} but got '${rest}'`,
    );
  }

  const { value, trilean, raw } = parseValue(operator, rest);
  // `like` / `ilike` read `*` as the SQL wildcard (`%`); a `%` the client sent
  // stays one, so only `*` is rewritten (SqlFragment.hs:429-430,455).
  return {
    kind: 'condition',
    column,
    operator,
    value: applyStarWildcard(operator, value),
    ...(trilean ? { trilean } : {}),
    raw,
  };
}

/** A list of values: the `in` filter. */
function isListOperator(operator: FilterOperator): boolean {
  return operator === 'in' || operator === 'not.in';
}

/** PostgREST maps `*` to `%` in every `like` / `ilike` operand. */
const PATTERN_OPERATOR = /^(?:not\.)?i?like(?:\((?:not\.)?(?:any|all)\))?$/;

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
 * Splits `op.value` at the first top-level dot. The operator may carry a
 * parenthesised suffix (`fts(english)`, `eq(any)`), which ends the name.
 */
export function splitOperator(input: string): { operator: FilterOperator; rest: string } | null {
  // `fts(english)` carries a text-search configuration, and `eq(not.any)` a
  // negated quantifier (`QueryParams.hs:227-238`), so the operator may hold
  // parentheses; the delimiter is the first dot after them.
  const negated = input.startsWith('not.') ? 4 : 0;
  const open = input.indexOf('(', negated);
  const firstDot = input.indexOf('.', negated);
  const delimiter = open !== -1 && firstDot > open ? input.indexOf('.', input.indexOf(')', open)) : firstDot;
  if (delimiter <= 0 || firstDot === -1) return null;
  const name = input.slice(0, delimiter);
  const base = name.startsWith('not.') ? name.slice(4) : name;
  if (!isOperationName(base)) return null;
  return { operator: normalizeOperator(name) as FilterOperator, rest: input.slice(delimiter + 1) };
}

/** The operators `pOperation` knows (`QueryParams.hs:685-717`). */
const OPERATION_NAMES = new Set<string>([
  'in', 'is', 'isdistinct', 'fts', 'plfts', 'phfts', 'wfts', ...SIMPLE_OPERATORS,
]);

/**
 * The operation a written `op(…)` names: `pFts` takes a configuration, the
 * quantified operators an `any` / `all` (`QueryParams.hs:696-699`).
 */
function isOperationName(base: string): boolean {
  if (OPERATION_NAMES.has(base)) return true;
  const group = /^([a-z_]+)\(.*\)$/i.exec(base);
  if (!group) return false;
  const name = group[1]!.toLowerCase();
  if (['fts', 'plfts', 'phfts', 'wfts'].includes(name)) return true;
  if ((QUANT_OPERATORS as readonly string[]).includes(name)) return true;
  return false;
}

/**
 * Checks `op.value` against `pOpExpr pSingleVal` (`QueryParams.hs:679-717`):
 * the operator name, an optional `(…)` (`pFts` takes a configuration there,
 * `pQuantOp` an `any`/`all`), the delimiter and the operand, which `pSingleVal`
 * reads to the end. Returns the failure for {@link filterParseError}.
 */
function operationFailure(input: string): QueryParseError | null {
  const failure = valueFailure(input);
  if (!failure) return null;
  // `pOpExpr` reads `not` and its delimiter first (`QueryParams.hs:680-682`).
  return filterParseError(input, input.toLowerCase().startsWith('not.'), failure);
}

/**
 * The operator as written. `(any)` / `(all)` keep their spelling (`ANY(…)` /
 * `ALL(…)`, see `QueryParams.hs:696-699`); only the quantifier's case is
 * normalised.
 *
 * `not.eq(any)` and `eq(not.any)` both mean `NOT (x = ANY (…))`: `pQuantOp`
 * parses the negations `pSingleVal` allows on either side of the operator
 * (`QueryParams.hs:200-240`) and `pgFmtFilter` renders a single `NOT` in front
 * (`SqlFragment.hs:427-458`). They differ only in spelling, so one canonical
 * form reaches the SQL layer.
 */
function normalizeOperator(operator: string): FilterOperator {
  // `pQuantOp` (`QueryParams.hs:227-238`) accepts the negation on either side:
  // `not.eq(any)`, `eq(not.any)` and even both.
  const quantified = /^(not\.)?([a-z_]+)\(((?:not\.)?)(any|all)\)$/i.exec(operator);
  if (quantified) {
    const [, before = '', name = '', inner = '', quantifier = ''] = quantified;
    const negated = before !== '' || inner !== '';
    return `${negated ? 'not.' : ''}${name.toLowerCase()}(${quantifier.toLowerCase()})` as FilterOperator;
  }
  return operator.replace(/\((any|all|ANY|ALL)\)$/, (_all, quantifier: string) => `(${quantifier.toLowerCase()})`) as FilterOperator;
}

function parseValue(
  operator: FilterOperator,
  rest: string,
): { value: ConditionNode['value']; trilean?: ConditionNode['trilean']; raw: string } {
  if (operator === 'in' || operator === 'not.in' || QUANTIFIED_OPERATOR.test(operator)) {
    // The quantified operators are written `{…}` in the specs
    // (`QuerySpec.hs:1725-1774`) and read `(…)` as the same list.
    const braces = rest.startsWith('{') && rest.endsWith('}');
    if (braces) {
      const items = splitList(rest.slice(1, -1));
      return { value: items, raw: rest };
    }
    if (!rest.startsWith('(') || !rest.endsWith(')')) {
      const expected = QUANTIFIED_OPERATOR.test(operator) ? '(...) or {...}' : '(...)';
      throw new QueryParseError(`failed to parse in filter, expected ${expected} but got '${rest}'`);
    }
    const items = splitList(rest.slice(1, -1));
    return { value: items, raw: rest };
  }

  if (RANGE_OPERATOR.test(operator)) {
    // `pSimpleOp` reads the operand with `pSingleVal` (`many anyChar`), so the
    // braces of `cs.{2}` / `cd.{1,2,4}` are part of it and one SQL parameter
    // (`pgFmtUnknownLiteralForField`, SqlFragment.hs:408-412) carries them.
    return { value: rest, raw: rest };
  }

  if (operator === 'is' || operator === 'not.is') {
    // PostgREST's `pIsVal` (`QueryParams.hs:701-707`): the trilean literals are
    // case-insensitive, and `not_null` is `IS NOT NULL` (not a negated value).
    // `unknown` is SQL's third truth value (`IS UNKNOWN`).
    const normalized = rest.trim().toLowerCase();
    if (normalized === 'null') return { value: null, raw: rest };
    if (normalized === 'not_null') return { value: 'not_null', raw: rest };
    if (normalized === 'true') return { value: true, raw: rest };
    if (normalized === 'false') return { value: false, raw: rest };
    if (normalized === 'unknown') return { value: null, trilean: 'unknown', raw: rest };
    throw new QueryParseError(
      `failed to parse is filter, expected null/not_null/true/false/unknown but got '${rest}'`,
    );
  }

  return { value: unquote(rest), raw: rest };
}

/**
 * The elements of an `in.(…)` list, with `pListVal`'s rules (QueryParams.hs:
 * 728-741): a `,` outside a `"…"` separates two elements, a quoted element is
 * read whole (`"Hebdon, John"`, `"a""b"` keeps its inner quotes until
 * `unquote`), and any other element runs to the next `,`.
 *
 * An entirely blank body (`in.()`, `in.(    )`) has no element — it is the
 * empty set — while a blank element of a non-blank list (`in.( ,3,4)`) is a
 * value of its own, the empty string, which the engine refuses
 * (`QuerySpec.hs` "only returns an empty result set if the in value is empty").
 */
function splitList(input: string): string[] {
  if (input.trim() === '') return [];
  const items: string[] = [];
  let current = '';
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (char === '"') {
      const close = quotedOperandAt(input, i, input.length);
      if (close !== -1) {
        current += input.slice(i, close + 1);
        i = close;
        continue;
      }
    }
    if (char === ',') {
      items.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current !== '') items.push(current);
  return items.map((item) => unquote(item));
}

export function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    // `pQuotedValue` (QueryParams.hs:733-737): inside the quotes, a backslash
    // makes the next character literal, whatever it is (`pCharsOrSlashed`:
    // `noneOf "\\\"" <|> (char '\\' *> anyChar)`), so `\"` is a quote, `\\` a
    // backslash and `\a` a plain `a`. An unquoted element (`many (noneOf ",)")`
    // is taken as written, backslashes included.
    return trimmed
      .slice(1, -1)
      .replace(/\\([\s\S])/g, (_escaped, char: string) => char);
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// order
// ---------------------------------------------------------------------------

/**
 * `pOrder` (`QueryParams.hs:807-835`), with Megaparsec's error rendering: a
 * rejected value answers `400 PGRST100` whose `message` is the parse error
 * position and whose `details` is Megaparsec's `showErrorMessages` text
 * (`mapError`, QueryParams.hs:910-921), e.g. `order=id.asc.nullslasttt` is
 * `unexpected 't' expecting "," or end of input` at column 17.
 */
export function parseOrder(input: string | null | undefined): OrderNode[] {
  if (!input) return [];
  return new OrderOrderParser(input).parse();
}

type OrderNulls = 'first' | 'last';

/** One rejected token run: Megaparsec's `unexpected` item, or one of `expecting`. */
type ParseItem = { kind: 'unexpected' | 'expecting'; text: string };

/**
 * Internal signal for a rejected order value, rendered by `orderParseError`.
 *
 * `kind` mirrors Megaparsec's two failure kinds. A *consumed* failure is one an
 * alternative rejected after reading input (`.asc` against `.ascx` consumed the
 * `.`, then `string "asc"` failed); `<|>` reports that one, because a `try`ed
 * alternative is only retried when it failed *without* consuming.
 */
class OrderParseFailure extends Error {
  constructor(
    readonly position: number,
    readonly items: ParseItem[],
    readonly kind: 'empty' | 'consumed' = 'empty',
  ) {
    super('order parse failure');
  }
}

const ORDER_IDENTIFIER_CHAR = /[A-Za-z0-9_ $]/;

/**
 * `letter <|> digit <|> oneOf "_ $"` of `pIdentifier`, which `pFieldName`
 * reads (`QueryParams.hs:385-394`). Unlike `pJsonKeyIdentifier` it has no
 * reserved character, so a related order's name (`clients(name)`) may spell a
 * column that starts with a digit (`?order=t1(2)`, QueryParams.hs:764-766).
 */
const ORDER_FIELD_NAME_CHAR = /[A-Za-z0-9_ $]/;

/**
 * A hand-written Megaparsec over `pOrder`. Each combinator mirrors its Haskell
 * counterpart, including `try`: a failure only commits the input position when
 * it consumed something (`pDelimiter`, `pEnd` and the literal keywords), so a
 * backtracked alternative cannot move the reported error past the prefix it
 * shared with the one that failed.
 */
class OrderOrderParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parse(): OrderNode[] {
    try {
      const terms = this.sepBy();
      // `P.parse` requires the whole input to be consumed.
      if (this.pos < this.input.length) {
        this.fail([{ kind: 'unexpected', text: this.charAt(this.pos) }, { kind: 'expecting', text: 'end of input' }]);
      }
      return terms;
    } catch (failure) {
      if (!(failure instanceof OrderParseFailure)) throw failure;
      throw orderParseError(this.input, this.atEndOfInput(failure));
    }
  }

  /**
   * A failure at the real end of the input is `eof`'s: `string "end of input"`
   * there fails through `substring`, which counts the partial match as
   * consumed, so `<|>` keeps it and Megaparsec's `mergeError` adds `pEnd`'s
   * `char ','` expectation (`unexpected end of input expecting "," or end of input`).
   */
  private atEndOfInput(failure: OrderParseFailure): OrderParseFailure {
    if (failure.position < this.input.length) return failure;
    const items = [...failure.items];
    for (const item of items) {
      if (item.kind === 'unexpected') item.text = 'end of input';
    }
    if (!items.some((item) => item.kind === 'unexpected')) {
      items.unshift({ kind: 'unexpected', text: 'end of input' });
    }
    if (!items.some((item) => item.kind === 'expecting' && item.text === '","')) {
      items.push({ kind: 'expecting', text: '","' });
    }
    return new OrderParseFailure(failure.position, items, failure.kind);
  }

  /** `pOrder = lexeme (try pOrderRelationTerm <|> pOrderTerm) \`sepBy1\` char ','`. */
  private sepBy(): OrderNode[] {
    const terms = [this.orderTerm()];
    for (;;) {
      const saved = this.pos;
      this.space();
      if (this.input[this.pos] !== ',') {
        this.pos = saved;
        return terms;
      }
      this.pos += 1;
      this.space();
      terms.push(this.orderTerm());
    }
  }

  /** The `try` of `try pOrderRelationTerm <|> pOrderTerm`. */
  private orderTerm(): OrderNode {
    const saved = this.pos;
    const relation = this.orderRelationTerm();
    if (relation) {
      this.space();
      return relation;
    }
    this.pos = saved;
    const term = this.orderFieldTerm();
    this.space();
    return term;
  }

  /** `pOrderTerm`: `fld <- pField; dir <- optionMaybe pOrdDir; nls <- optionMaybe pNulls <* pEnd <|> pEnd $> Nothing`. */
  private orderFieldTerm(): OrderNode {
    const start = this.pos;
    const field = this.field();
    const column = field.column;
    const direction = this.ordDir();
    // `ordDir`'s middle alternative is `try pNulls`: a nulls keyword there is
    // this option's `Nothing` (an unwritten `asc`), but it *is* the term's
    // nulls order, and `optionMaybe pNulls` afterwards finds nothing left.
    const nulls =
      direction === 'nullsfirst' || direction === 'nullslast'
        ? (direction === 'nullsfirst' ? 'first' : 'last')
        : this.nullsWhenEnd();
    return {
      column,
      ...(field.jsonPath ? { jsonPath: field.jsonPath } : {}),
      ascending: direction !== 'desc',
      ...(nulls ? { nulls } : {}),
      sourceStart: start,
    };
  }

  /**
   * `pOrderRelationTerm`: `nam <- pFieldName; fld <- between (char '(') (char ')') pField`.
   *
   * `between` has no `try` of its own: once the `(` opens, a bad field, a
   * missing `)` or a `.` written on the field (`clients(name,id)`, or a
   * direction inside the braces: `clients(name).asc` is the form) is the error
   * `pOrder` reports, with `pEnd` naming what follows the field. Returns `null`
   * only when no `(` follows the name, so `try` backtracks to `pOrderTerm`.
   */
  private orderRelationTerm(): OrderNode | null {
    const name = this.tryFieldName();
    // `pField` inside the parentheses opens with `pFieldName`, which needs a
    // name; a bare `()` is `clients` read as a plain column instead.
    if (name === null) return null;
    // `between (char '(') (char ')') pField` has no `try` of its own: once the
    // parenthesis opens, a bad field inside is the error `pOrder` reports.
    if (!this.openParenthesis()) return null;
    const field = this.field();
    this.space();
    this.expect(')');
    const direction = this.ordDir();
    // `pJsonPath`'s operands end at a `.` or a `,`: the related term's field
    // reads a path of its own (`clients(json_col->key)`), and a `.` written
    // after the field is the term's own error, not the path's.
    // `pOrdDir`'s alternatives are `asc`, `desc` and `pNulls`: a nulls keyword
    // read there is the term's nulls order with the direction unwritten, as it
    // is in `pOrderTerm` (`clients(name).nullsfirst`).
    const nulls =
      direction === 'nullsfirst' ? 'first' : direction === 'nullslast' ? 'last' : this.nullsWhenEnd();
    return {
      column: field.column,
      ...(field.jsonPath ? { jsonPath: field.jsonPath } : {}),
      ascending: direction !== 'desc',
      foreignTable: name,
      ...(nulls ? { nulls } : {}),
    };
  }

  /** `char '('` of `between`, read as `try`: `(` is backtracks, anything else is not. */
  private openParenthesis(): boolean {
    const afterName = this.pos;
    this.space();
    if (this.input[this.pos] === '(') {
      this.pos += 1;
      this.space();
      return true;
    }
    this.pos = afterName;
    return false;
  }

  /**
   * `optionMaybe pNulls <* pEnd <|> pEnd $> Nothing`. `pNulls`' alternatives
   * are `try`, so a `nulls` keyword that parses is the left alternative's, and
   * the error of the whole expression is `pEnd`'s wherever it stopped: the term
   * fails at the first character the keyword left over.
   */
  private nullsWhenEnd(): OrderNulls | undefined {
    const saved = this.pos;
    const nulls = this.tryNulls();
    this.end();
    return this.pos > saved ? nulls : undefined;
  }

  private tryNulls(): OrderNulls | undefined {
    const saved = this.pos;
    try {
      return this.nulls();
    } catch (failure) {
      if (!(failure instanceof OrderParseFailure)) throw failure;
      // `try` restores the input, so a `pNulls` that matched nothing leaves the
      // cursor for `pEnd`, which reports the term's leftover (`id.ac`).
      this.pos = saved;
      return undefined;
    }
  }

  /** `pNulls = try (pDelimiter *> string "nullsfirst") <|> try (pDelimiter *> string "nullslast")`. */
  private nulls(): OrderNulls {
    const saved = this.pos;
    try {
      this.delimiter();
      this.keyword('nullsfirst');
      return 'first';
    } catch (failure) {
      if (!(failure instanceof OrderParseFailure)) throw failure;
      this.pos = saved;
    }
    try {
      this.delimiter();
      this.keyword('nullslast');
      return 'last';
    } catch (failure) {
      if (!(failure instanceof OrderParseFailure)) throw failure;
      this.pos = saved;
    }
    // `pDelimiter *> string` consumed the `.` before failing, so the failure
    // stands on the character after it, not on the `.` itself.
    const afterDelimiter = this.input[this.pos] === '.' ? 1 : 0;
    this.fail([
      { kind: 'unexpected', text: this.charAt(this.pos + afterDelimiter) },
      { kind: 'expecting', text: '"nullsfirst"' },
      { kind: 'expecting', text: '"nullslast"' },
    ]);
  }

  /**
   * `optionMaybe pOrdDir = optionMaybe (try (pDelimiter *> string "asc") <|>
   * try (pDelimiter *> string "desc"))` (QueryParams.hs:827-829): a `.` with a
   * direction is that direction, and anything else (`asc` included) leaves the
   * cursor for `pNulls` / `pEnd` of the term.
   */
  private ordDir(): 'asc' | 'desc' | 'nullsfirst' | 'nullslast' | undefined {
    const saved = this.pos;
    // `try (pDelimiter *> string "asc") <|> try (pDelimiter *> string "desc")`:
    // both `try`, so a `.` with neither keyword backtracks. When no `.` was
    // read at all the option is `Nothing` without touching the input.
    if (this.input[saved] !== '.') return undefined;
    this.pos = saved + 1;
    const direction = this.keywordAt('asc') ?? this.keywordAt('desc');
    if (direction) return direction;
    this.pos = saved;
    // A `.` with no direction: `pOrdDir`'s next alternative is `try pNulls`, so
    // a nulls keyword is this option's `Nothing` (the term is an unwritten
    // `asc`). Either way the delimiter is left to `nullsWhenEnd`, whose
    // `pNulls` / `pEnd` decide the term: `a.nullsfirst` is a nulls-only term
    // on an ascending field, and `a.b` ends there (`pEnd` accepts the end of
    // input, as it does for a plain `a`).
    return this.nullsAlternative(saved);
  }

  /**
   * `ordDir`'s middle alternative `try pNulls`. A keyword it consumed *and*
   * matched leaves the cursor at its end and is the option's `Nothing`; one
   * whose `string` matched only a prefix (`nulsfist` matches `n`) is a
   * committed failure standing at that character, which `<|>` reports.
   * Anything else backtracks and is no direction.
   */
  private nullsAlternative(saved: number): 'nullsfirst' | 'nullslast' | undefined {
    this.pos = saved + 1;
    const keyword = this.keywordAt('nullsfirst') ?? this.keywordAt('nullslast');
    if (keyword !== undefined) return keyword;
    const prefixes = ['nullsfirst', 'nullslast'].map((word) => this.prefixLength(word, saved + 1));
    const consumed = Math.max(...prefixes);
    if (consumed > 0) {
      // `<|>` merges the two `try`ed alternatives: the furthest prefix decides
      // where the error stands, and every alternative that matched some prefix
      // keeps its expectation (`unexpected 'a' expecting "nullsfirst"` for
      // `nulsfist`, whose `nullslast` matched nothing).
      this.pos = saved + 1 + consumed;
      this.fail([
        { kind: 'unexpected', text: this.charAt(this.pos) },
        ...prefixes
          .map((matched, index) => ({ matched, word: ['nullsfirst', 'nullslast'][index]! }))
          .filter(({ matched }) => matched > 0)
          .map(({ word }) => ({ kind: 'expecting' as const, text: `"${word}"` })),
      ]);
    }
    this.pos = saved;
    return undefined;
  }

  /** How many characters of `word` match at `start`. */
  private prefixLength(word: string, start: number): number {
    let matched = 0;
    while (matched < word.length && this.input[start + matched] === word[matched]) matched += 1;
    return matched;
  }

  /** `string s` as a lookahead: the direction it spells, or `undefined` leaving the position alone. */
  private keywordAt<T extends string>(word: T): T | undefined {
    if (!this.input.startsWith(word, this.pos)) return undefined;
    this.pos += word.length;
    return word;
  }

  private end(): void {
    if (this.pos >= this.input.length) return;
    if (this.input[this.pos] === ',') return;
    this.fail([
      { kind: 'unexpected', text: this.charAt(this.pos) },
      { kind: 'expecting', text: '","' },
      { kind: 'expecting', text: 'end of input' },
    ]);
  }

  /** `lexeme p = ws *> p <* ws` with `pField = lexeme $ (,) <$> pFieldName <*> option [] pJsonPath`. */
  private field(): { column: string; jsonPath?: JsonPath } {
    this.space();
    const column = this.fieldName();
    const jsonPath = this.jsonPath();
    this.space();
    return jsonPath ? { column, jsonPath } : { column };
  }

  /** `pFieldName = pQuotedValue <|> sepByDash pIdentifier <?> "field name (* or [a..z0..9_$])"`. */
  private fieldName(): string {
    const name = this.tryFieldName();
    if (name !== null) return name;
    this.fail([
      { kind: 'unexpected', text: this.charAt(this.pos) },
      { kind: 'expecting', text: 'field name (* or [a..z0..9_$])' },
    ]);
  }

  /**
   * `fieldName` read as `try`: the same name, or `null` after rewinding. The
   * order parser's `try` needs this, because `fieldName` itself always fails
   * on a name it cannot read.
   */
  private tryFieldName(): string | null {
    const start = this.pos;
    const quoted = this.quotedValue();
    if (quoted !== null) return quoted;
    // `sepByDash pIdentifier` is the *order* field name (QueryParams.hs:391-394):
    // it reads `pIdentifier` (`many1 (letter <|> digit <|> oneOf "_ $")`), which
    // a name starting with a digit passes (`P.parse pFieldName "" "123"` is
    // `Right "123"`).
    const name = this.sepByDash(ORDER_FIELD_NAME_CHAR);
    if (name !== null) return name;
    this.pos = start;
    return null;
  }

  /** `pIdentifier = T.strip . toS <$> many1 (letter <|> digit <|> oneOf "_ $")`. */
  private identifier(charset: RegExp = ORDER_IDENTIFIER_CHAR): string | null {
    const start = this.pos;
    while (this.pos < this.input.length && charset.test(this.input[this.pos]!)) this.pos += 1;
    return this.pos > start ? this.input.slice(start, this.pos).trim() : null;
  }

  /** `sepByDash pIdentifier`: identifiers joined by a `-` that does not start `->`. */
  private sepByDash(charset: RegExp = ORDER_IDENTIFIER_CHAR): string | null {
    const first = this.identifier(charset);
    if (first === null) return null;
    const parts = [first];
    for (;;) {
      const saved = this.pos;
      if (this.input[this.pos] === '-' && this.input[this.pos + 1] !== '>') {
        this.pos += 1;
        const part = this.identifier(charset);
        if (part !== null) {
          parts.push(part);
          continue;
        }
      }
      this.pos = saved;
      return parts.join('-');
    }
  }

  /** `pQuotedValue`: a `"…"` name, read like `unquote` in `parseFilters`. */
  private quotedValue(): string | null {
    if (this.input[this.pos] !== '"') return null;
    const end = quotedEnd(this.input, this.pos);
    if (end >= this.input.length) return null;
    const text = this.input.slice(this.pos, end + 1);
    this.pos = end + 1;
    return text.slice(1, -1).replace(/\\(.)/g, (_escaped, char: string) =>
      char === '"' || char === '\\' ? char : `\\${char}`,
    );
  }
  /**
   * `pJsonPath = many pJsonOperation`; its operand names never include
   * `.,()`, so a path written on a *related* order's field ends at the `)`.
   */
  private jsonPath(): JsonPath | undefined {
    return this.jsonPathAtCursor();
    // The grammar and `select`'s are one (`splitJsonPath`), so a rejected path
    // fails here exactly as it does there.
  }

  /** `pJsonPath` read by `splitJsonPath`, whose errors carry their own position. */
  private jsonPathAtCursor(): JsonPath | undefined {
    if (!this.input.startsWith('->', this.pos)) return undefined;
    // The path ends where `pEnd` of its last operation does, at the `.` of the
    // direction or the `,` of the next term, so only what precedes it is read.
    // A `(` or a `)` also ends it: a related order's field is read inside
    // `between (char '(') (char ')')` (`pOrderRelationTerm`), where the path
    // precedes the closing brace.
    const rest = this.input.slice(this.pos);
    const end = rest.search(/[.,()]/);
    const span = end === -1 ? rest : rest.slice(0, end);
    const { jsonPath } = jsonPathAt(span, 'order', 0);
    this.pos += span.length;
    return jsonPath;
  }


  /** `pDelimiter = char '.' <?> "delimiter (.)"`. */
  private delimiter(): void {
    if (this.input[this.pos] === '.') {
      this.pos += 1;
      return;
    }
    this.fail([
      { kind: 'unexpected', text: this.charAt(this.pos) },
      { kind: 'expecting', text: 'delimiter (.)' },
    ]);
  }

  /**
   * `string s`: the whole literal must follow, `unexpected` naming what did
   * not. A literal that matched part of its word consumed that part, which is
   * what makes `.ascx` a *consumed* failure of `string "asc"`.
   */
  private keyword(word: string, failureKind: 'empty' | 'consumed' = 'empty'): void {
    if (this.input.startsWith(word, this.pos)) {
      this.pos += word.length;
      return;
    }
    const rest = this.input.slice(this.pos);
    let matched = 0;
    while (matched < Math.min(rest.length, word.length) && rest[matched] === word[matched]) matched += 1;
    // `string` consumes the shared prefix before failing, so a consumed failure
    // stands after it (`id.descc` fails at column 8).
    this.pos += matched;
    this.fail(
      [
        { kind: 'unexpected', text: rest.slice(matched, matched + 1) },
        { kind: 'expecting', text: `"${word}"` },
      ],
      matched > 0 ? 'consumed' : failureKind,
    );
  }

  /** `char expected`, naming the character it wanted. */
  private expect(wanted: string): void {
    if (this.input[this.pos] === wanted) {
      this.pos += 1;
      return;
    }
    this.fail([
      { kind: 'unexpected', text: this.charAt(this.pos) },
      { kind: 'expecting', text: `"${wanted}"` },
    ]);
  }

  private space(): void {
    while (this.input[this.pos] === ' ' || this.input[this.pos] === '\t') this.pos += 1;
  }

  private charAt(index: number): string {
    return index < this.input.length ? this.input[index]! : 'end of input';
  }

  private fail(items: ParseItem[], kind: 'empty' | 'consumed' = 'empty'): never {
    throw new OrderParseFailure(this.pos, items, kind);
  }
}

/**
 * The `PGRST100` of a rejected order value: `message` is the position
 * Megaparsec reports (`show $ errorPos e`) and `details` its merged
 * `showErrorMessages` text, anchored at `pOrder`'s source name
 * `"failed to parse order (<value>)"` (`QueryParams.hs:910-921`).
 *
 * PostgREST hands the details to the client single-line, as its own error
 * responses show: `unexpected 't' expecting "," or end of input` for
 * `order=id.asc.nullslasttt`. The `at line L, column C:` suffix Megaparsec
 * prints is dropped (the message already carries the position), and so is the
 * newline that `strip` collapses into a space (`Error.hs` `toJSON`).
 */
function orderParseError(value: string, failure: OrderParseFailure): QueryParseError {
  const line = 1 + countNewlines(value.slice(0, failure.position));
  const lineStart = value.lastIndexOf('\n', failure.position - 1) + 1;
  const column = failure.position - lineStart + 1;
  const unexpected = failure.items.filter((item) => item.kind === 'unexpected');
  const expecting = mergeExpectations(
    failure.items.filter((item) => item.kind === 'expecting').map((item) => item.text),
    // `unexpected 'c' expecting … or "nullslast"` stops saying `end of input`
    // once `eof`'s expectation is merely redundant, and resumes at `,`.
    wantsEndOfInputOnly(failure.items),
  );
  const details = [
    unexpected.length > 0 ? unexpectedDescription(unexpected.map((item) => item.text)) : '',
    expecting,
  ]
    .filter((part) => part !== '')
    .join(' ');
  return new QueryParseError(
    `"failed to parse order (${value})" (line ${line}, column ${column})`,
    400,
    'PGRST100',
    details === '' ? null : details,
  );
}

/**
 * `mergeErrorSets` over one error set: expectations in insertion order, the
 * last joined with `or`. An expectation that another one contains is dropped
 * (`end of input` next to `end of input expecting …`), except that a set which
 * ended up with only the end of the input keeps it. Expectation tokens are
 * printed without surrounding whitespace.
 */
function mergeExpectations(expectations: string[], endOfInputOnly: boolean): string {
  if (expectations.length === 0) return '';
  const labels = expectations.map((expectation) => expectation.trim());
  const kept: string[] = [];
  for (const label of labels) {
    const redundant = labels.some(
      (other) =>
        other !== label &&
        (other.includes(label) || label.includes(other)) &&
        other.length !== label.length,
    );
    const containing = labels.some(
      (other) => other !== label && other.includes(label) && other.length !== label.length,
    );
    if (containing) continue;
    if (redundant && label === 'end of input' && endOfInputOnly) continue;
    if (!kept.includes(label)) kept.push(label);
  }
  if (kept.length === 1) return `expecting ${kept[0]}`;
  if (kept.length === 2) return `expecting ${kept[0]} or ${kept[1]}`;
  return `expecting ${kept.slice(0, -1).join(', ')} or ${kept[kept.length - 1]}`;
}

/** Whether the only alternative that failed is `eof`'s `end of input`. */
function wantsEndOfInputOnly(items: ParseItem[]): boolean {
  const expectations = items.filter((item) => item.kind === 'expecting').map((item) => item.text.trim());
  return expectations.some((label) => label === 'end of input') &&
    expectations.every((label) => label === 'end of input');
}

/**
 * One unexpected token, as PostgREST renders it: one character in single
 * quotes (`unexpected 't'`), a longer run in double quotes (`unexpected "ab"`),
 * and the end of the input as the word `end of input` (Megaparsec's `tokens`
 * `showTokens` through `colourise`).
 */
function unexpectedDescription(tokens: string[]): string {
  // A token the JSON path grammar already `show`n keeps its own quotes, and
  // `mergeExpectations` reads that spelling as the label it is.
  const shown = (token: string): string => (/^".+"$/.test(token) ? token : quoteToken(token));
  if (tokens.length === 1) return `unexpected ${shown(tokens[0]!)}`;
  return `unexpected ${tokens.map(shown).join(',')}`;
}

function quoteToken(token: string): string {
  if (token.length === 0 || token === 'end of input') return 'end of input';
  if ([...token].length === 1) return `'${token}'`;
  return `"${token}"`;
}

function countNewlines(text: string): number {
  return text.split('\n').length - 1;
}

/**
 * One modifier of an order term, `asc` / `desc` / `nullsfirst` / `nullslast`.
 * The words may be split by the spaces `pIdentifier` strips (`a.nulls last`),
 * which is not an order term the grammar rejects.
 */
export function parseOrderModifier(part: string): 'asc' | 'desc' | OrderNulls {
  const token = part.trim().toLowerCase().replace(/ +/g, '');
  if (token === 'asc' || token === 'desc' || token === 'nullsfirst' || token === 'nullslast') {
    return token === 'nullsfirst' ? 'first' : token === 'nullslast' ? 'last' : token;
  }
  throw new QueryParseError(`failed to parse order parameter, unknown modifier '${part}'`);
}

// ---------------------------------------------------------------------------
// embedded relation controls
// ---------------------------------------------------------------------------

export function parseEmbeddings(search: URLSearchParams): EmbeddedControl[] {
  const controls = new Map<string, EmbeddedControl>();

  for (const [key, value] of search.entries()) {
    const dot = key.indexOf('.');
    if (dot === -1) continue;
    // A logic tree (`and=(…)`) is a parameter of this level, not a control of
    // an embed named `and` (`reserved`, QueryParams.hs:200-201).
    if (LOGIC_PARAMS.has(key)) continue;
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
    } else {
      control.filters[rest] ??= value;
      control.filterList = [...(control.filterList ?? []), [rest, value]];
    }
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
    dbAggregates?: boolean;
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
          ...(options.dbAggregates !== undefined ? { dbAggregates: options.dbAggregates } : {}),
        });
      }
      node.orders = parseOrder(control.order);
      const window = levelWindow(parameterRange(control.limit ?? null, control.offset ?? null));
      if (window.limit !== undefined) node.limit = window.limit;
      if (window.offset !== undefined) node.offset = window.offset;
    }
  }
}

export function parseEmbeddedFilters(control: EmbeddedControl): FilterNode | null {
  const params = new URLSearchParams();
  // `filterList` keeps a repeated key twice; the logic groups follow.
  for (const [key, value] of control.filterList ?? Object.entries(control.filters)) params.append(key, value);
  for (const { key, value } of control.logic ?? []) params.append(key, value);
  params.delete('select');
  params.delete('order');
  params.delete('limit');
  params.delete('offset');
  // A group of another embed (`children.gChildren.or=`) belongs to that embed,
  // planned with it; read here, `gChildren.or` is an embed name with a control.
  // A group of this embed's own select (`children.and=(gChildren.id.eq.1)`) is
  // kept: its terms name the nested embed.
  for (const key of [...params.keys()]) {
    const dot = key.lastIndexOf('.');
    if (dot === -1 || !LOGIC_PARAMS.has(key.slice(dot + 1))) continue;
    const head = key.slice(0, dot);
    if (head === `not.${control.table}` || head === control.table) continue;
    params.delete(key);
  }
  // A group of an embed's own select (`children.and=(gChildren.id.eq.1)`) is
  // kept: its terms name the nested embed.
  return parseFilters(params, {
    stripControlPath: (key) => {
      const dot = key.lastIndexOf('.');
      if (dot === -1 || !LOGIC_PARAMS.has(key.slice(dot + 1))) return key;
      const head = key.slice(0, dot);
      return head === `not.${control.table}` || head === control.table ? key : key.slice(dot + 1);
    },
  });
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
  const segments = entry.split('.');
  // `path.column.op.value` (`pTreePath`, QueryParams.hs:312-314): the field is
  // the segment before the operator and the embed is every segment before it.
  // A field may start with `not` (`name.not.is.null`), which is part of the
  // operator (`pOpExpr`), not a step of a path. An operator written with its
  // group value (`or=(…)`, `not.and=(…)`) is a nested group, not a field of an
  // embed (`embeddedGroupParam` reads it).
  let operator = -1;
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment === '' || /^\(.*\)$/s.test(segment)) continue;
    const negated = segments[index - 1] === 'not' && index >= 2;
    if (isFilterOperatorToken(negated ? `not.${segment}` : segment)) {
      operator = index;
      break;
    }
  }
  if (operator === -1) return null;
  const values = splitTopLevel(segments.slice(operator + 1).join('.'), '.');
  // `id.eq` names no value: it is not a term.
  if (values.length === 0 || values.join('.') === '') return null;
  const field = operator - 1 - (segments[operator - 1] === 'not' ? 1 : 0);
  if (field < 0) return null;
  return {
    // `id.eq.1` is a column of the table the group belongs to, with no path.
    table: segments.slice(0, field).join('.'),
    key: segments[field]!,
    // The operator travels with the value: the group is rebuilt from these.
    value: segments.slice(operator).join('.'),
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
  table(name: string): {
    columns: ReadonlyArray<{ name: string; dataType: string }>;
    computedColumns?: ReadonlyArray<{ name: string; returnType: string }>;
  } | undefined;
  /** The cache key of a name (`SchemaCache.key`): the name itself where columns are case-sensitive. */
  key?(name: string): string;
}

/**
 * The columns of an entity a filter may name. A computed column is one of
 * them: PostgREST filters and orders by it (`/items?always_true=eq.true`,
 * `QuerySpec.hs:587-600`), the function's return type standing in for a
 * stored column's type.
 */
function columnsOf(entity: string, schema: FilterSchema, exact: boolean): Map<string, FilterColumn> | undefined {
  const meta = schema.table(entity);
  if (!meta) return undefined;
  // A column is named as the engine spells it: PostgreSQL keeps a quoted name's
  // case (`"Just A Server Model"`), so `just a server model` is another name.
  // Engines that compare identifiers without regard to case are read the way
  // they always were (`SchemaCache.key`).
  const key = (name: string): string => (exact ? name : name.toLowerCase());
  const columns = new Map<string, FilterColumn>();
  for (const column of meta.columns) {
    const dataType = String(column.dataType ?? '').toLowerCase();
    columns.set(key(column.name), { dataType, json: /^(json|jsonb)$/.test(dataType) });
  }
  // A stored column wins over a function of the same name.
  for (const computed of meta.computedColumns ?? []) {
    const name = key(computed.name);
    if (columns.has(name)) continue;
    const dataType = String(computed.returnType ?? '').toLowerCase();
    columns.set(name, { dataType, json: /^(json|jsonb)$/.test(dataType) });
  }
  return columns;
}

/** Whether column names of this engine's schema are matched exactly. */
function exactColumns(schema: FilterSchema): boolean {
  return schema.key !== undefined && schema.key('A') !== 'a';
}

/** `comments.body` names the column `body` of the embed `comments`. */
function splitFilterKey(
  key: string,
  table: string,
  schema: FilterSchema,
): { path: string[]; column: string } {
  // The known column of this table wins over the path reading, so a quoted name
  // that holds dots (`"a.dotted.column"`) stays one column.
  const exact = exactColumns(schema);
  const keyOf = (name: string): string => (exact ? name : name.toLowerCase());
  if (columnsOf(table, schema, exact)?.has(keyOf(key))) return { path: [], column: key };
  // A quoted name is one segment whatever it holds: `"a.dotted.column"` is a
  // column, not `a` → `dotted` → `column` (`pFieldName` reads a quoted value
  // before any of the unquoted alternatives, `QueryParams.hs:385-398`).
  const segments = splitOutsideQuotes(key, '.').map((segment) => segment.trim());
  const column = unquoteIdentifier(segments.pop() ?? key);
  // The request's own embeds are not this cache's relations: a computed
  // relationship is named by the function the select embedded
  // (`designer:computed_designers`), which no table of the parent carries, so a
  // segment that names a column of a table is the column and not a path. Only
  // a key that is dotted throughout the schema is read as a path into an embed.
  const path: string[] = [];
  let current = table;
  for (const segment of segments) {
    if (columnsOf(current, schema, exact)?.has(keyOf(segment))) {
      // Past a column: the rest is one (dotted) name, not an embed path.
      return { path, column: [...segments.slice(path.length), column].join('.') };
    }
    path.push(segment);
    current = segment;
  }
  // A first segment that is the parent's own column is the parent's: an embed
  // of the request is never named by one of the parent's columns, and reading
  // it as a path would make `id=eq.3` a `PGRST204` for a relationship.
  if (columnsOf(table, schema, exact)?.has(keyOf(segments[0] ?? ''))) return { path: [], column: key };
  return { path, column };
}

/** Splits on `separator`, leaving the text of a quoted name in one piece. */
function splitOutsideQuotes(input: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === '"') {
      i = quotedEnd(input, i);
      continue;
    }
    if (input[i] === separator) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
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
  // A whole-embed test carries the filters its template parsed
  // (`addNullEmbedFilters` keeps them, `Plan.hs:1026-1041`); they name columns
  // of the embedded resource, not of this table.
  if (node.kind === 'embed-null') {
    for (const child of node.children ?? []) visitFilters(child, visit);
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
  /**
   * The embed names the select spreads. A spread renders no key of its own, so
   * `processes=is.null` filters it as a whole rather than naming a column
   * (`SpreadQueriesSpec.hs`, "works with inner joins or not.is.null filters").
   */
  spreadAliases: ReadonlySet<string> = new Set(),
): void {
  if (!filters || !schema) return;
  visitFilters(filters, (condition) => {
    if (spreadAliases.has(condition.column.split('.')[0]!)) return;
    const { path, column } = splitFilterKey(condition.column, table, schema);
    const entity = path.length === 0 ? table : path[path.length - 1]!;
    const columns = columnsOf(entity, schema, exactColumns(schema));
    if (!columns) return;
    const exact = exactColumns(schema);
    const json = condition.jsonPath !== undefined || column.includes('->');
    const name = (json ? column.split('->')[0]! : column).replace(/::[\w\s[\]]+$/, '').trim();
    const meta = columns.get(exact ? name : name.toLowerCase());
    if (!meta) {
      throw new QueryParseError(
        `Could not find the '${name}' column of '${entity}' in the schema cache`,
        400,
        'PGRST204',
      );
    }
    if (dialect !== undefined && !capabilitiesOf(dialect).strictLiteralTypes && !json && condition.cast === undefined) {
      assertComparableLiteral(condition, entity, name, meta);
    }
  });
}

/**
 * A logic group written inside a tree (`not.or=(id.eq.1,id.eq.2)`, as
 * `?or=(not.or=(…))`): the group's own value, whose terms belong to the embed
 * the tree names.
 */
function embeddedGroupParam(term: string): { value: string } | null {
  const match = /^(?:[^.]+\.)*(?:or|and)=/.exec(term);
  if (!match) return null;
  return { value: term.slice(match[0].length) };
}

/** A dotted segment that is an operator (`eq`, `not.in`, `fts(english)`). */
function isFilterOperatorToken(token: string): boolean {
  if (FILTER_OPERATORS.has(token) || TEXT_SEARCH_OPERATOR.test(token)) return true;
  // `eq(any)`, `in(not.all)`: a quantifier the specs write on the operator.
  const quantified = /^(not\.)?[a-z_]+\(((?:not\.)?)(any|all)\)$/i.exec(token);
  return quantified !== null;
}

/**
 * `comments.body.eq.x` -> `comments.body` + `eq.x`, and
 * `projects.tasks.name.eq.x` -> `projects.tasks` + `name.eq.x` (`not.or` trees
 * included). The embed is the whole path before the field: a block of segments
 * ending in a filter operator (`QueryParams.hs:312-314` `pTreePath` splits
 * `key` into the path and the last field).
 */
export function embeddedParams(
  value: string,
): Array<{ table: string; key: string; value: string; negated: boolean }> {
  const found: Array<{ table: string; key: string; value: string; negated: boolean }> = [];
  // Each `not.` / nested group (`or=(…)`) is one level; the walk stops at
  // `MAX_LOGIC_DEPTH`, like the logic-tree parser, so a group nested past the
  // limit is refused instead of overflowing the call stack. The tree itself
  // is refused by `parseLogicNode` with the same error.
  const visit = (inner: string, negated: boolean, depth: number): void => {
    // An `in.(…)` list is one operand: its commas do not separate terms.
    for (const piece of splitTopLevel(inner)) {
      const term = piece.trim();
      if (term === '') continue;
      // `not.or=(…)` / `comments.not.or=(…)` is a group written inside the
      // tree: its terms are embedded under the path, negated when `not` is on
      // the path (`pLogicPath`: a `not` segment makes the operator `not.or`).
      const nested = embeddedGroupParam(term);
      if (nested) {
        if (depth + 1 > MAX_LOGIC_DEPTH) throw logicDepthError();
        const group = nested.value.trim();
        visit(group.startsWith('(') && group.endsWith(')') ? group.slice(1, -1) : group, !negated, depth + 1);
        continue;
      }
      if (term.startsWith('not.')) {
        if (depth + 1 > MAX_LOGIC_DEPTH) throw logicDepthError();
        visit(term.slice(4), !negated, depth + 1);
        continue;
      }
      const param = embeddedTermParam(term);
      if (param && param.key !== '' && param.value !== '') {
        found.push({ ...param, negated });
        continue;
      }
      const open = term.indexOf('(');
      if (open !== -1 && term.endsWith(')')) {
        if (depth + 1 > MAX_LOGIC_DEPTH) throw logicDepthError();
        visit(term.slice(open + 1, -1), negated, depth + 1);
      }
    }
  };
  const trimmed = value.trim();
  const open = trimmed.indexOf('(');
  // The value's own group (`or=(…)`) is level 1, like the outer group
  // `parseLogicNode` counts, so both refuse a tree deeper than `MAX_LOGIC_DEPTH`.
  if (open !== -1 && trimmed.endsWith(')')) visit(trimmed.slice(open + 1, -1), false, 1);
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
  // `params=single-object` (`Preferences.hs:196-201`, `PreferSingleObjectParameter`):
  // a `POST /rpc/<name>` whose JSON body is one argument, however many
  // parameters the routine declares.
  params: ['single-object'],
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
 * - with `db-tx-allow-override` off, `tx=` is not read at all
 *   (`Preferences.hs:135`), though it stays an accepted token.
 */
export function parsePrefer(
  header: string | null | undefined,
  options: { allowTxOverride?: boolean } = {},
): PreferOptions {
  const prefer: PreferOptions = {
    returnRepresentation: false,
    returnMinimal: false,
    returnHeadersOnly: false,
    count: null,
    missing: 'default',
    resolution: null,
    // Left unset until the client sends it: `Preference-Applied` only names
    // `handling=` when it was asked for (`Preferences.hs:75,92`: `Nothing`
    // when absent, `Just Lenient` when sent). Enforcement treats an absent
    // value as the lenient default.
  };

  if (!header) return prefer;

  const seen = new Set<string>();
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
    // `tx=` is not read at all with `db-tx-allow-override` off, but it is
    // still an accepted token (`Preferences.hs:135`).
    const accepted = Object.hasOwn(PREFER_VALUES, key)
      ? (PREFER_VALUES[key as PreferField] as readonly string[])
      : null;
    // `missing=ignore` is not PostgREST's accepted set (`Preferences.hs:145`),
    // but an existing anygrest client uses it to align a batch; it is applied
    // anyway (and still reported, so strict mode can refuse it).
    if (accepted === null || !accepted.includes(value)) {
      invalid.push(part);
      if (key === 'missing' && value === 'ignore') applyPrefer(prefer, 'missing', value);
      continue;
    }
    // Only the first occurrence of a preference is used, even one this code
    // does not apply (`Preferences.hs:96-101`), so `tx=commit, tx=rollback`
    // followed by `tx=rollback` is still `commit`.
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === 'tx' && options.allowTxOverride === false) continue;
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
    case 'tx':
      prefer.transaction = value as 'commit' | 'rollback';
      return;
    case 'params':
      prefer.singleObject = value === 'single-object';
      return;
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * The `NonnegRange` a `limit`/`offset` parameter builds
 * (`QueryParams.hs:182-213` `ranges`, `RangeQuery.hs:32-72`).
 *
 * None of these values is a parse error: `readMaybe` answers `Nothing` for a
 * value that is not an integer, and `restrictRange Nothing`/`rangeGeq Nothing`
 * is `allRange`, so `?limit=1.0` is ignored (the parameter never reaches
 * `qsRanges`). `limit` is `restrictRange n allRange` = `0 … n-1`, `offset` is
 * `n … ∞`, and `limit`+`offset` together are `o … o+l-1`
 * (`QueryParams.hs:196-201`). `lower`/`upper` are `null` for an unbounded
 * side, and an upper below the lower is the empty range, which
 * `ApiRequest.hs:232-245` refuses as `PGRST103` (`LowerGTUpper` for a `Range`
 * header, `NegativeLimit` for a negative `limit`, like
 * `restrictRange (Just -1)` = `0 … -2`).
 */
export interface ParameterRange {
  lower: number | null;
  upper: number | null;
}

function parseRangeBoundary(input: string | null): number | null {
  if (input === null) return null;
  const value = Number(input);
  return Number.isInteger(value) ? value : null;
}

/** The range a `limit`/`offset` parameter pair names (see {@link ParameterRange}). */
export function parameterRange(limit: string | null, offset: string | null): ParameterRange {
  const lower = Math.max(0, parseRangeBoundary(offset) ?? 0);
  if (limit !== null) {
    const value = parseRangeBoundary(limit);
    if (value !== null) {
      if (value === 0) return { lower, upper: lower - 1 };
      if (value < 0) return { lower: 0, upper: -2 };
      return { lower, upper: lower + value - 1 };
    }
  }
  return { lower, upper: null };
}

/** Whether a parameter range is the empty range (`rangeIsEmpty`), i.e. a negative `limit`. */
export function rangeIsEmpty(range: ParameterRange): boolean {
  return range.upper !== null && range.lower !== null && range.lower > range.upper;
}

/** Whether a parameter range names `limit=0`, the one empty range PostgREST allows (`hasLimitZero`). */
export function hasLimitZero(range: ParameterRange): boolean {
  return range.upper === -1;
}

/** `?limit=n&offset=m` as the row count and start a level reads. */
export function levelWindow(range: ParameterRange): { limit?: number; offset?: number } {
  const offset = range.lower === null || range.lower === 0 ? undefined : range.lower;
  const limit =
    range.upper === null || range.lower === null ? undefined : Math.max(0, range.upper - range.lower + 1);
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
  };
}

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
import { capabilitiesOf, specFor } from '../dialects/registry.js';
