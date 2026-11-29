import type { Knex as KnexInstance } from 'knex';
import type { Dialect } from '../db/knex.js';
import { AnygrestError } from '../errors.js';
import type { ConditionNode, FilterNode } from '../query/ast.js';
import { parseFilters, resolvePlaceholder } from '../query/parser.js';
import { assertIdentifier, castExpression, jsonExpression } from './select.js';

const MAX_FILTER_DEPTH = 10;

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

/** Parses `column=op.value` params of an embedded entity into a filter AST. */
export function filtersFromParams(params: Record<string, string>, columns: Set<string>): FilterNode | null {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) search.append(key, value);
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

export interface ApplyFiltersOptions {
  dialect: Dialect;
  knex: KnexInstance;
  /** Optional table qualifier, e.g. the primary table alias. */
  prefix?: string;
  /**
   * The data representation text parser of a column (`text -> <domain>`), or
   * `null` when its type has none. PostgREST parses a filter value through it
   * (`Plan.hs` `withTextParse`, `SqlFragment.hs` `pgFmtUnknownLiteralForField`),
   * so a domain column is filtered on its own text form (`label_color=eq.000100`)
   * rather than on the base type's input syntax.
   */
  textParser?: (column: string) => string | null;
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
  // The name is quoted at every use site, so any PostgreSQL identifier passes;
  // `assertIdentifier` only refuses what could not be one (see `sql/select.ts`).
  assertIdentifier(column);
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
  // The value a comparison is made with: a domain column's text parser, applied
  // to the literal exactly as written (`pgFmtUnknownLiteralForField`), or the
  // plain placeholder. It is built here rather than bound, because
  // `<parser>(<placeholder>)` is the parser's own call, not a bare literal.
  const comparison = options.textParser?.(condition.column) ?? null;

  // `?id::text=eq.1` compares the cast expression, so the plain builders are
  // used only when the filter does not ask for one.
  const compare = (sqlOperator: string): void => {
    if (comparison) {
      qb.whereRaw(`${cast} ${sqlOperator} ${comparison}(?)`, [value as string]);
      return;
    }
    qb.whereRaw(`${cast} ${sqlOperator} ?`, [value as string]);
  };
  // A raw boolean expression (`col @@ to_tsquery(?)`) is already a predicate.
  const rawPredicate = (sql: string): void => {
    qb.whereRaw(sql, [value as string]);
  };

  // With a text parser the engine would compare a parameter of unknown type
  // against the domain (which has no such operator), so every operator goes
  // through the parser's own result.
  if (comparison && !textSearchVariant(written)) {
    switch (operator) {
      case 'eq':
        compare('=');
        return;
      case 'neq':
        compare('<>');
        return;
      case 'gt':
        compare('>');
        return;
      case 'gte':
        compare('>=');
        return;
      case 'lt':
        compare('<');
        return;
      case 'lte':
        compare('<=');
        return;
      case 'like':
        qb.whereRaw(`${cast} LIKE ${comparison}(?)`, [value as string]);
        return;
      case 'ilike':
        if (nativeIlike(options.dialect)) {
          qb.whereRaw(`${cast} ILIKE ${comparison}(?)`, [value as string]);
        } else {
          qb.whereRaw(`LOWER(${cast}) LIKE LOWER(${comparison}(?))`, [value as string]);
        }
        return;
      case 'in': {
        const list = Array.isArray(value) ? [...value] : [value];
        const nonNull = list.filter((item) => item !== null) as string[];
        const hasNull = list.some((item) => item === null);
        const terms = nonNull.map(() => `${cast} = ${comparison}(?)`);
        if (hasNull) terms.push(`${cast} is null`);
        if (terms.length === 0) {
          qb.whereRaw('1 = 0');
          return;
        }
        qb.whereRaw(`(${terms.join(' or ')})`, nonNull);
        return;
      }
      case 'isdistinct':
        qb.whereRaw(`${cast} IS DISTINCT FROM ${comparison}(?)`, [value as string]);
        return;
      default:
        break;
    }
  }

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
      // `in.()` is an empty set. Whitespace-only is the same thing, but an empty
      // *element* (`in.( ,3,4)`) is a value like any other: it reaches the
      // engine, whose own cast refuses it (`22P02 ... integer: ""`,
      // `QuerySpec.hs` "only returns an empty result set if the in value is empty").
      const isEmpty = nonNull.length === 0 && !hasNull && list.length === 0;
      if (isEmpty) {
        qb.whereRaw('1 = 0');
        return;
      }
      // `in` is compiled to an OR list (what PostgREST emits) rather than
      // `IN (...)`, because SQL Server rejects an `IN` statement that sits in a
      // group (`where (a in (?) and b in (?))`), which embeds need.
      const terms = nonNull.map(() => `${cast} = ?`);
      if (hasNull) terms.push(`${cast} is null`);
      qb.whereRaw(`(${terms.join(' or ')})`, nonNull);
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

function placeholder(options: ApplyFiltersOptions, column: string): string {
  // The name is one identifier whatever it holds: a dotted column
  // (`"a.dotted.column"`) keeps its dots, and the only qualifier is the alias
  // `qualify` already added.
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
 * A text-search condition as one raw predicate, `col @@ to_tsquery('<config>', ?)`.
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
  const column = placeholder(options, qualify(options, condition.column));
  const value = String(condition.value);
  // Inside a group Knex keeps a quote-carrying statement unchanged only when
  // the whole text is one parenthesised expression, so it is always wrapped.
  return { sql: `(${column} @@ ${function_})`, bindings: [value] };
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
