import type { Knex as KnexInstance } from 'knex';
import type { Dialect } from '../db/knex.js';
import { AnygrestError } from '../errors.js';
import type { ConditionNode, FilterNode } from '../query/ast.js';
import { parseFilters, resolvePlaceholder } from '../query/parser.js';
import { castExpression, jsonExpression } from './select.js';

const MAX_FILTER_DEPTH = 10;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** Removes conditions that do not belong to `columns` (they target embedded relations). */
export function filterForEntity(filters: FilterNode | null, columns: Set<string>): FilterNode | null {
  if (!filters) return null;
  return prune(filters, columns);
}

function prune(node: FilterNode, columns: Set<string>): FilterNode | null {
  if (node.kind === 'condition') {
    // A filter on a column the entity does not have is not an embed filter:
    // PostgREST lets the engine refuse it (`42703`), so a typo is not silently
    // dropped.
    return node;
  }
  if (node.kind === 'not') {
    const child = prune(node.child, columns);
    return child ? { kind: 'not', child } : null;
  }
  const children = node.children
    .map((child) => prune(child, columns))
    .filter((child): child is FilterNode => child !== null);
  if (children.length === 0) return null;
  if (children.length === 1) return children[0]!;
  return { ...node, children };
}

/**
 * Parses `column=op.value` params of an embedded entity into a filter AST.
 * `pairs` keeps a repeated key once per occurrence (AND-ed); without it the
 * object form is used.
 */
export function filtersFromParams(
  params: Record<string, string>,
  columns: Set<string>,
  pairs?: Array<[string, string]>,
): FilterNode | null {
  const search = new URLSearchParams();
  for (const [key, value] of pairs ?? Object.entries(params)) search.append(key, value);
  const filters = parseFilters(search);
  return filterForEntity(filters ? resolvePlaceholder(filters) : null, columns);
}

/** Every column referenced by the filter tree, used for join planning / validation. */
export function filterColumns(filters: FilterNode | null): string[] {
  if (!filters) return [];
  if (filters.kind === 'condition') return [filters.column];
  if (filters.kind === 'not') return filterColumns(filters.child);
  return filters.children.flatMap((child) => filterColumns(child));
}

/**
 * The column metadata text search needs. It mirrors the part of
 * `ColumnMeta` that decides the shape of the predicate, without tying the
 * filter builder to the schema cache type.
 */
export interface FilterColumnType {
  dataType: string;
  /** Base type of a domain column (`tsvector` for `tsvector_not_empty`). */
  baseType?: string;
}

/** A table's columns as `ApplyFiltersOptions.columns` expects them. */
export function columnTypes(columns: ReadonlyArray<{ name: string; dataType: string; baseType?: string }>): Map<string, FilterColumnType> {
  const map = new Map<string, FilterColumnType>();
  for (const column of columns) {
    map.set(column.name, column.baseType === undefined
      ? { dataType: column.dataType }
      : { dataType: column.dataType, baseType: column.baseType });
  }
  return map;
}

export interface ApplyFiltersOptions {
  dialect: Dialect;
  knex: KnexInstance;
  /** Optional table qualifier, e.g. the primary table alias. */
  prefix?: string;
  /**
   * Columns of the entity being filtered, keyed by name. A text search uses the
   * type of its column: `json`/`jsonb` are searched through their text form,
   * and a `tsvector` column is never wrapped in `to_tsvector()` (PostgREST
   * `Plan.hs:394-401` / `Query/SqlFragment.hs:281-284`).
   */
  columns?: ReadonlyMap<string, FilterColumnType>;
}

/**
 * Applies a filter AST to a Knex query builder.
 *
 * Dialect differences handled here:
 * - `ilike` compiles to native `ILIKE` on PostgreSQL and to
 *   `LOWER(col) LIKE LOWER(?)` everywhere else.
 * - `like` is case sensitive on PostgreSQL/MySQL and case-insensitive for ASCII
 *   on SQLite (the engine's own behaviour is preserved as-is).
 * - `is=true/false` renders as `IS TRUE` / `IS FALSE` on PostgreSQL and as
 *   `= 1` / `= 0` elsewhere.
 */
export function applyFilters(
  qb: KnexInstance.QueryBuilder,
  filters: FilterNode | null,
  options: ApplyFiltersOptions,
  connector: 'and' | 'or' = 'and',
): KnexInstance.QueryBuilder {
  if (!filters) return qb;
  applyNode(qb, filters, options, connector, 0);
  return qb;
}

function applyNode(
  qb: KnexInstance.QueryBuilder,
  node: FilterNode,
  options: ApplyFiltersOptions,
  connector: 'and' | 'or',
  depth: number,
): void {
  if (depth > MAX_FILTER_DEPTH) {
    throw AnygrestError.badRequest('filter nesting is too deep', 'Simplifiy the logical operators');
  }

  const method = connector === 'and' ? 'where' : 'orWhere';

  if (node.kind === 'condition') {
    qb[method]((sub: KnexInstance.QueryBuilder) => applyCondition(sub, node, options));
    return;
  }

  if (node.kind === 'not') {
    qb[method]((sub: KnexInstance.QueryBuilder) => {
      // `NOT (...)` keeps the inner connectives as written, so `NULL` compares
      // like SQL instead of the De Morgan rewrite (`NOT (a AND b)` is not
      // `NOT a OR NOT b` once a `NULL` is involved).
      sub.whereNot((negated: KnexInstance.QueryBuilder) => applyNode(negated, node.child, options, 'and', depth + 1));
    });
    return;
  }

  if (node.negated) {
    // `not=and` / `not=or`
    qb[method]((sub: KnexInstance.QueryBuilder) => {
      sub.whereNot((negated: KnexInstance.QueryBuilder) =>
        applyNode(negated, { kind: 'logic', operator: node.operator, children: node.children, negated: false }, options, 'and', depth + 1),
      );
    });
    return;
  }

  // Each member is compiled on its own: Knex always joins the first *grouped*
  // expression of a group with `where` even when it was added with `orWhere`,
  // so `(or A) and (or B)` collapsed to `A and B` (repeated `or=` trees, H4).
  const rendered = node.children.map((child) => renderFilter(child, options));
  const inner = rendered.map((body) => `(${body.sql})`).join(node.operator === 'or' ? ' or ' : ' and ');
  qb[method]((sub: KnexInstance.QueryBuilder) => {
    sub.whereRaw(inner, rendered.flatMap((body) => body.bindings) as string[]);
  });
}

/** A filter tree as a self-contained SQL expression (parentheses included). */
function renderFilter(node: FilterNode, options: ApplyFiltersOptions): { sql: string; bindings: unknown[] } {
  const sub = options.knex('filter_expression').where((builder: KnexInstance.QueryBuilder) =>
    applyNode(builder, node, options, 'and', 0),
  );
  const { sql, bindings } = sub.toSQL();
  const marker = sql.toLowerCase().lastIndexOf(' where ');
  // Compiled with the dialect's own placeholders, so the caller re-binds them.
  return { sql: sql.slice(marker + ' where '.length).trim(), bindings: [...bindings] };
}

function qualify(options: ApplyFiltersOptions, column: string): string {
  if (!IDENTIFIER.test(column)) {
    throw AnygrestError.badRequest(`invalid column identifier '${column}'`, 'Column names must match [A-Za-z_$][A-Za-z0-9_$]*');
  }
  return options.prefix ? `${options.prefix}.${column}` : column;
}

function applyCondition(qb: KnexInstance.QueryBuilder, condition: ConditionNode, options: ApplyFiltersOptions): void {
  const { operator: written } = condition;

  if (written.startsWith('not.')) {
    const inner: ConditionNode = { ...condition, operator: written.slice(4) as ConditionNode['operator'] };
    qb.whereNot((sub: KnexInstance.QueryBuilder) => applyCondition(sub, inner, options));
    return;
  }

  // A text search is one predicate: `to_tsquery('<config>', ?)` carries the
  // dictionary as SQL text, and Knex rewrites a grouped statement holding a
  // quote as all-literal, so it is checked and rendered as a single expression.
  if (textSearchVariant(written)) {
    const predicate = textSearchPredicate(options, condition);
    qb.whereRaw(predicate.sql, predicate.bindings);
    return;
  }
  const operator = written;

  const column = qualify(options, condition.column);
  const { value } = condition;
  // A JSON access (`data->>name`) is part of the expression, so it goes through
  // the same compare path as a cast. PostgREST applies a cast written on the
  // key (`data->>name::int`) to the accessed value.
  const expression = condition.jsonPath
    ? jsonExpression(options.knex, plainName(options, column), condition.jsonPath)
    : placeholder(options, column);
  const cast = condition.cast ? castExpression(options.knex, expression, condition.cast) : expression;
  const forced = condition.cast !== undefined || condition.jsonPath !== undefined;

  // `?id::text=eq.1` compares the cast expression, so the plain builders are
  // used only when the filter does not ask for one.
  const compare = (sqlOperator: string): void => {
    qb.whereRaw(`${cast} ${sqlOperator} ?`, [value as string]);
  };
  // A raw boolean expression (`col @@ to_tsquery(?)`) is already a predicate.
  const rawPredicate = (sql: string): void => {
    qb.whereRaw(sql, [value as string]);
  };

  switch (operator) {
    case 'eq':
      if (forced) compare('=');
      else qb.where(column, value as string);
      return;
    case 'neq':
      if (forced) compare('<>');
      else qb.whereNot(column, value as string);
      return;
    case 'gt':
      if (forced) compare('>');
      else qb.where(column, '>', value as string);
      return;
    case 'gte':
      if (forced) compare('>=');
      else qb.where(column, '>=', value as string);
      return;
    case 'lt':
      if (forced) compare('<');
      else qb.where(column, '<', value as string);
      return;
    case 'lte':
      if (forced) compare('<=');
      else qb.where(column, '<=', value as string);
      return;
    case 'like':
      qb.whereRaw(`${cast} LIKE ?`, [value as string]);
      return;
    case 'ilike':
      if (nativeIlike(options.dialect)) {
        qb.whereRaw(`${cast} ILIKE ?`, [value as string]);
      } else {
        qb.whereRaw(`LOWER(${cast}) LIKE LOWER(?)`, [value as string]);
      }
      return;
    case 'in': {
      const list = Array.isArray(value) ? [...value] : [value];
      const nonNull = list.filter((item) => item !== null) as string[];
      const hasNull = list.some((item) => item === null);
      // `in` is compiled to an OR list rather than
      // `IN (...)`, because SQL Server rejects an `IN` statement that sits in a
      // group (`where (a in (?) and b in (?))`), which embeds need.
      const terms = nonNull.map(() => `${cast} = ?`);
      if (hasNull) terms.push(`${cast} is null`);
      if (terms.length === 0) {
        qb.whereRaw('1 = 0');
        return;
      }
      qb.whereRaw(`(${terms.join(' or ')})`, nonNull);
      return;
    }
    case 'cs':
    case 'cd':
    case 'ov':
    case 'sl':
    case 'sr':
    case 'nxr':
    case 'nxl':
    case 'adj': {
      // One SQL operator, the operand bound as written (`pgFmtFilter` ->
      // `Op op val` -> `" " <> simpleOperator op <> " " <> pgFmtUnknownLiteralForField
      // (unknownLiteral val) fld`, SqlFragment.hs:424-426). `pgFmtUnknownLiteralForField`
      // only applies a domain transform, so no cast or array rebuild happens
      // here: `cs.[1,2]` reaches PostgreSQL as the range literal it is, and
      // `cs.{1,2}` as the array literal (both upstream specs,
      // test/spec/Feature/Query/AndOrParamsSpec.hs:141 and :179).
      // `-|-` is written bare, as upstream does (`simpleOperator`,
      // SqlFragment.hs:138): PostgreSQL has no `-||-`, so the name resolves.
      const simple = SIMPLE_SQL_OPERATOR[operator];
      qb.whereRaw(`${cast} ${simple} ?`, [value as string]);
      return;
    }
    case 'match':
      qb.whereRaw(`${cast} ${regexpOperator(options.dialect, false)} ?`, [value as string]);
      return;
    case 'imatch':
      qb.whereRaw(`${cast} ${regexpOperator(options.dialect, true)} ?`, [value as string]);
      return;
    case 'isdistinct':
      qb.whereRaw(`${cast} IS DISTINCT FROM ?`, [value as string]);
      return;
    case 'like(anyof)':
    case 'like(allof)':
    case 'ilike(anyof)':
    case 'ilike(allof)': {
      // PostgREST splits the list itself so one `LIKE` per pattern is issued.
      const patterns = (Array.isArray(value) ? value : [value]).filter((item): item is string => item !== null);
      const insensitive = operator.startsWith('ilike');
      const every = operator.endsWith('(allof)');
      if (patterns.length === 0) return;
      qb.where((sub: KnexInstance.QueryBuilder) => {
        patterns.forEach((pattern, index) => {
          const method = every || index === 0 ? 'whereRaw' : 'orWhereRaw';
          if (insensitive && nativeIlike(options.dialect)) {
            sub[method](`${cast} ILIKE ?`, [pattern]);
          } else if (insensitive) {
            sub[method](`LOWER(${cast}) LIKE LOWER(?)`, [pattern]);
          } else {
            sub[method](`${cast} LIKE ?`, [pattern]);
          }
        });
      });
      return;
    }
    case 'is':
      if (condition.trilean === 'unknown') {
        // PostgREST's `IsTriUnknown` is `IS UNKNOWN` (SqlFragment.hs:443), the
        // third truth value of a boolean column.
        qb.whereRaw(`${cast} IS UNKNOWN`);
      } else if (value === null) {
        if (forced) qb.whereRaw(`${cast} is null`);
        else qb.whereNull(column);
      } else if (value === 'not_null') {
        // `not_null` is `IS NOT NULL`, not a negation of the operator
        // (`IsNotNull` in QueryParams.hs:703).
        if (forced) qb.whereRaw(`${cast} is not null`);
        else qb.whereNotNull(column);
      } else if (booleanLiterals(options.dialect)) {
        qb.whereRaw(`${cast} ${value === true ? 'IS TRUE' : 'IS FALSE'}`);
      } else {
        // No boolean type: the column holds 0/1 (bit, tinyint, number(1)).
        qb.whereRaw(`${cast} = ${value === true ? 1 : 0}`);
      }
      return;
    default:
      throw AnygrestError.badRequest(`unsupported operator '${operator}'`);
  }
}

/** The eight one-literal operators (`simpleOperator`, SqlFragment.hs:131-138). */
const SIMPLE_SQL_OPERATOR: Record<'cs' | 'cd' | 'ov' | 'sl' | 'sr' | 'nxr' | 'nxl' | 'adj', string> = {
  cs: '@>',
  cd: '<@',
  ov: '&&',
  sl: '<<',
  sr: '>>',
  nxr: '&<',
  nxl: '&>',
  adj: '-|-',
};

function placeholder(options: ApplyFiltersOptions, column: string): string {
  if (column.includes('.')) {
    const [table, name] = column.split('.');
    return `${wrap(options, table!)}.${wrap(options, name!)}`;
  }
  return wrap(options, column);
}

/** The validated, wrapped identifier (no table qualifier handling needed). */
function plainName(options: ApplyFiltersOptions, column: string): string {
  return wrap(options, column);
}

/**
 * Quotes an identifier. Knex needs the `origImpl` callback to produce a quoted
 * name; called without one, SQLite returns the bare name.
 */
function wrap(options: ApplyFiltersOptions, name: string): string {
  const client = options.knex.client as unknown as {
    wrapIdentifier: (value: string, origImpl?: (value: string) => string) => string;
    queryCompiler?: (qb: unknown) => { wrapString?: (value: string) => string };
  };
  const orig = (value: string): string => {
    const compiler = client.queryCompiler?.({} as never);
    if (compiler && typeof compiler.wrapString === 'function') return compiler.wrapString(value);
    return `"${value.replace(/"/g, '""')}"`;
  };
  return client.wrapIdentifier(name, orig);
}

/** PostgreSQL family supports native `ILIKE`. */
function nativeIlike(dialect: Dialect): boolean {
  return dialect === 'postgres' || dialect === 'cockroachdb' || dialect === 'redshift';
}

/**
 * The regex match operator for the engine. PostgreSQL has `~` / `~*`; MySQL and
 * MariaDB only offer `REGEXP`, which is case-insensitive, so `match` there is
 * as loose as `imatch`. SQLite, MSSQL and Oracle have no operator, and SQLite's
 * driver cannot register a `regexp` function, so the filter is refused.
 */
function regexpOperator(dialect: Dialect, insensitive: boolean): string {
  if (nativeIlike(dialect)) return insensitive ? '~*' : '~';
  if (dialect === 'mysql' || dialect === 'mariadb') return 'REGEXP';
  throw AnygrestError.badRequest(
    `the '${insensitive ? 'imatch' : 'match'}' operator is not supported by ${dialect}`,
    'Use like / ilike on this engine',
  );
}

/**
 * `fts` / `plfts` / `phfts` / `wfts`, with or without a `(config)` suffix. A
 * `(…)` that is not a bare identifier also selects this path, so it is reported
 * as an invalid configuration rather than as an unknown operator.
 */
function textSearchVariant(operator: string): boolean {
  return /^(?:fts|plfts|phfts|wfts)(?:\(.*\))?$/.test(operator);
}

/**
 * The dictionary of a text-search operator, `undefined` when none is given.
 *
 * It becomes a string literal in the SQL text, so anything but a bare
 * identifier (`english`, `german`, `$cfg`) is refused: a value carrying a
 * quote or a parenthesis would otherwise end the literal. This mirrors the
 * grammar (`pIdentifier`), which only ever reads `[\w$]+` there.
 */
function textSearchConfig(operator: string): string | undefined {
  // Whatever sits between the operator and the final `)` is the dictionary:
  // a value carrying its own parentheses must be checked (and refused), not
  // read as "no dictionary".
  const match = /^.*?\((.*)\)$/.exec(operator);
  if (!match) return undefined;
  const config = match[1]!;
  // Explicit ranges rather than `\w` / `^…$`: neither a `NUL` nor a trailing
  // newline may slip through (`^[\w$]+$` accepts both).
  if (!/^[A-Za-z0-9_$]+$/.test(config)) {
    throw AnygrestError.badRequest(`invalid text search configuration '${config}'`);
  }
  return config;
}

/**
 * How a text-search column is turned into a `tsvector`, the `cfToTsVector` of
 * PostgREST's `CoercibleField`:
 *
 * - a `tsvector` column (a domain's base type counts) is already one, so it is
 *   used as is — `Plan.hs:353-356` clears `cfToTsVector` for it;
 * - every other column is wrapped in `to_tsvector(<config>, <col>)`
 *   (`SqlFragment.hs:283`), with `<config>` omitted when the request names no
 *   dictionary (`pgFmtFtsLang`, `SqlFragment.hs:461-462`);
 * - a `json`/`jsonb` column has no `@@ tsquery` operator, so it is cast to
 *   text first. PostgREST reaches the same signature through the `text`
 *   intermediate representation, which casts the field (`withTextParse` in
 *   `Plan.hs:389`).
 */
function textSearchField(
  options: ApplyFiltersOptions,
  condition: ConditionNode,
  config: string | undefined,
): string {
  const column = placeholder(options, qualify(options, condition.column));
  const type = columnType(options, condition.column);
  if (type === 'tsvector') return column;
  const argument = type === 'json' || type === 'jsonb' ? `${column}::text` : column;
  const dictionary = config ? `'${config.replace(/'/g, "''")}', ` : '';
  return `to_tsvector(${dictionary}${argument})`;
}

/** Lower-cased base type of a column, or the declared type without a domain. */
function columnType(options: ApplyFiltersOptions, column: string): string {
  const meta = options.columns?.get(column);
  if (!meta) return '';
  const type = meta.baseType ?? meta.dataType;
  return type.trim().toLowerCase();
}

/**
 * A text-search condition as one raw predicate,
 * `<field> @@ to_tsquery('<config>', ?)`.
 *
 * It is built here rather than through the generic compare path because Knex
 * treats a grouped statement holding a quote as an all-literal one: the
 * dictionary would never reach its `whereRaw` placeholder rewriting.
 */
function textSearchPredicate(
  options: ApplyFiltersOptions,
  condition: ConditionNode,
): { sql: string; bindings: string[] } {
  const { operator } = condition;
  const function_ = textSearchQuery(options.dialect, operator);
  const field = textSearchField(options, condition, textSearchConfig(operator));
  const value = String(condition.value);
  // Inside a group Knex keeps a quote-carrying statement unchanged only when
  // the whole text is one parenthesised expression, so it is always wrapped.
  return { sql: `(${field} @@ ${function_})`, bindings: [value] };
}

/**
 * `to_tsquery` variant behind a text-search operator, mirroring PostgREST:
 * `fts` -> `to_tsquery` (operators allowed), `plfts` -> `plainto_tsquery`
 * (words AND-ed), `phfts` -> `phraseto_tsquery` (phrase), `wfts` ->
 * `websearch_to_tsquery`.
 *
 * The engine calls take the configuration as a string literal (`'english'`), as
 * PostgREST emits it: unquoted, PostgreSQL reads `english` as a column name.
 * Only PostgreSQL-family engines have full-text search; MySQL/MariaDB would
 * need a `FULLTEXT` index and SQLite/MSSQL/Oracle have no equivalent, so the
 * filter is refused instead of silently matching nothing.
 *
 * The search term is the single `?` placeholder, bound by the caller.
 */
function textSearchQuery(dialect: Dialect, operator: string): string {
  if (!nativeIlike(dialect)) {
    throw AnygrestError.badRequest(
      `the '${operator}' operator is not supported by ${dialect}`,
      'Full-text search is only available on PostgreSQL (use like / ilike on this engine)',
    );
  }
  const config = textSearchConfig(operator);
  const term = config ? `'${config.replace(/'/g, "''")}', ?::text` : '?::text';
  switch (operator.replace(/\(.*\)$/, '')) {
    case 'fts':
      return `to_tsquery(${term})`;
    case 'plfts':
      return `plainto_tsquery(${term})`;
    case 'phfts':
      return `phraseto_tsquery(${term})`;
    default:
      return `websearch_to_tsquery(${term})`;
  }
}

/** Engines with a real boolean type: `IS TRUE` / `IS FALSE`. */
function booleanLiterals(dialect: Dialect): boolean {
  return dialect === 'postgres' || dialect === 'cockroachdb' || dialect === 'redshift';
}
