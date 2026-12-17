import type { Knex as KnexInstance } from 'knex';
import type { ComputedColumnMeta, SchemaCache, TableMeta } from '../db/schema.js';
import type { Dialect } from '../db/knex.js';
import { AnygrestError } from '../errors.js';
import type { ConditionNode, FilterNode } from '../query/ast.js';
import { parseFilters, resolvePlaceholder } from '../query/parser.js';
import { assertIdentifier, castExpression, computedExpression, columnType as selectColumnType, findComputedColumn, jsonColumnToJson, jsonExpression } from './select.js';

/**
 * The filter options of a table: its columns' types (for the `(any)` / `(all)`
 * arrays) and its computed columns (a filter key naming one compares the
 * function's value).
 *
 * Every caller goes through here so that domain handling (PostgREST wraps
 * filter literals in the domain's `text -> domain` parser; see
 * `PostgREST/Plan.hs` `withTextParse`) can never drift apart from the call
 * sites again.
 */
export function tableFilterOptions(
  database: { dialect: Dialect; knex: KnexInstance },
  table: TableMeta,
  schema?: Pick<SchemaCache, 'textParser'>,
  prefix?: string,
): Pick<ApplyFiltersOptions, 'dialect' | 'knex' | 'columns' | 'columnType' | 'computedColumn' | 'textParser' | 'prefix' | 'qualify' | 'table'> {
  const textParser = schema
    ? (column: string) => {
      // The filter key reaches this map under the name the request wrote, which
      // is the column's own on an engine that keeps the case of a name.
      const stored = table.columns.find((candidate) => candidate.name === column)
        ?? table.columns.find((candidate) => candidate.name.toLowerCase() === column.toLowerCase());
      return stored ? schema.textParser(stored) : null;
    }
    : undefined;
  return {
    dialect: database.dialect,
    knex: database.knex,
    columns: columnTypes(table.columns),
    columnType: selectColumnType(table),
    ...(textParser ? { textParser } : {}),
    ...(prefix === undefined ? {} : { prefix }),
    // A query carrying a lateral join has the joined relation's columns in
    // scope too, so the level's own columns must be qualified to stay
    // unambiguous.
    computedColumn: (column: string) => {
      if (table.columns.some((stored) => stored.name === column)) return undefined;
      const computed = findComputedColumn(table, column);
      return computed ? { ...computed, table: table.name } : undefined;
    },
    table,
  };
}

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
    // dropped. An embed's null test is kept for the same reason: only the
    // level whose select holds that embed may rewrite it.
    return node;
  }
  if (node.kind === 'embed-null') {
    // Its own filters belong to the embedded resource, which filters itself;
    // the test only asks the level whether one of its rows exists.
    return node.children === undefined ? node : { kind: 'embed-null', alias: node.alias, negated: node.negated };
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
  if (filters.kind === 'embed-null') return [filters.alias];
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
   * The SQL of a qualified column, when the identifier needs more than a dotted
   * `prefix.column` (a quoted alias): the filter compares this instead.
   */
  qualify?: (column: string) => string;
  /**
   * The data representation text parser of a column (`text -> <domain>`), or
   * `null` when its type has none. PostgREST parses a filter value through it
   * (`Plan.hs` `withTextParse`, `SqlFragment.hs` `pgFmtUnknownLiteralForField`),
   * so a domain column is filtered on its own text form (`label_color=eq.000100`)
   * rather than on the base type's input syntax.
   */
  textParser?: (column: string) => string | null;
  /**
   * Columns of the entity being filtered, keyed by name. A text search uses the
   * type of its column: `json`/`jsonb` are searched through their text form,
   * and a `tsvector` column is never wrapped in `to_tsvector()` (PostgREST
   * `Plan.hs:394-401` / `Query/SqlFragment.hs:281-284`).
   *
   * A `(any)` / `(all)` quantifier also reads it, so its `ARRAY[…]` elements
   * carry the column's type; without it the elements are `text`, which still
   * compares with every type that reads text.
   */
  columns?: ReadonlyMap<string, FilterColumnType>;
  /**
   * The catalogue type of a bare column, used by the `(any)` / `(all)`
   * quantifiers so their `ARRAY[…]` elements carry the column's type. Without
   * it the elements are `text`, which still compares with every type that
   * reads text. A text search falls back to it when `columns` has no entry.
   */
  columnType?: (column: string) => string | undefined;
  /**
   * The computed column behind a filter key, when the entity has one: a filter
   * on a computed column compares the function's value.
   */
  computedColumn?: (column: string) => (ComputedColumnMeta & { table: string }) | undefined;
  /**
   * The SQL of a whole-embed null test (`?child_entities=not.is.null`), as the
   * read that owns the embed resolves it (`Plan.hs:1026-1041`
   * `addNullEmbedFilters`). Undefined leaves the name a column filter, which
   * `PGRST204`/`42703` refuses.
   */
  embedNull?: (node: { alias: string; negated: boolean }) => { sql: string; bindings: readonly unknown[] } | undefined;
  /**
   * The relation being filtered, which a computed column's function is called
   * on: the row argument is `table.name` (`QueryBuilder.hs:302-316`). Without
   * it the name the computed column carries is used.
   */
  table?: { name: string; primaryKey?: readonly string[] };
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

  if (node.kind === 'embed-null') {
    // A whole-embed null test is only rewritten by the read whose select holds
    // that embed (`resolveEmbedNullFilters`); without that resolver its name is
    // a column the level does not have, which the engine refuses (`42703`).
    const resolved = options.embedNull?.(node);
    if (resolved !== undefined) {
      qb[method]((sub: KnexInstance.QueryBuilder) => {
        sub.whereRaw(resolved.sql, resolved.bindings as never[]);
      });
      return;
    }
    const unresolved: ConditionNode = {
      kind: 'condition',
      column: node.alias,
      operator: node.negated ? 'not.is' : 'is',
      value: null,
      raw: node.negated ? 'null' : 'not.null',
    };
    qb[method]((sub: KnexInstance.QueryBuilder) => applyCondition(sub, unresolved, options));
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
  // The tree is compiled under a stand-in table (`filter_expression`), so the
  // expression is everything after *its* `where`. A nested sub-query of the
  // tree (`EXISTS (select … where …)`) has `where`s of its own, so the first
  // one is the outer clause.
  const marker = sql.toLowerCase().indexOf(' where ');
  // Compiled with the dialect's own placeholders, so the caller re-binds them.
  return { sql: sql.slice(marker + ' where '.length).trim(), bindings: [...bindings] };
}

/** The column a filter key, order term or select names, with the stored column visible. */
function storedColumn(
  options: ApplyFiltersOptions,
  name: string,
): { dataType: string } | undefined {
  const meta = options.columns?.get(name);
  if (meta) return meta;
  const type = options.columnType?.(name);
  return type ? { dataType: type } : undefined;
}

/**
 * The operand of a JSON comparison.
 *
 * PostgREST wraps a column that is not `json`/`jsonb` in `to_jsonb`
 * (`Plan.hs:352-357`), so its `->` yields `jsonb`; a `json`/`jsonb` column's
 * `->` yields `json` or `jsonb`. The literal the request wrote is compared in
 * `jsonb` either way, which every one of those forms has an operator with. The
 * other engines keep the value as it was written. A `->>` step yields text, and
 * that comparison binds the plain operand.
 */
function jsonOperand(dialect: string | undefined): string {
  return dialect !== undefined && dialect !== 'postgres' ? '?' : '?::jsonb';
}

/**
 * A table qualifier as an identifier: a level read under its own name is
 * spelled plainly (a quoted one hides its type from a call that takes the row),
 * any other name is quoted.
 */
function quoteQualifier(prefix: string): string {
  return /^[a-z_][a-z0-9_$.]*$/.test(prefix) ? prefix : `"${prefix.replace(/"/g, '""')}"`;
}

/** The two ways a column may be written when it is qualified. */
type QualifiedStyle = 'quoted' | 'plain';

/**
 * A quoted name as the bare identifier it spells, when it spells one: a name
 * an engine folds to lower case reads the same written either way, while a
 * name with a capital or a space is only itself when quoted.
 */
function plainIdentifier(name: string): string | undefined {
  if (!/^[a-z_][a-z0-9_$]*$/.test(name)) return undefined;
  return name;
}

/** One identifier, quoted by the dialect and kept as one name. */
function quotedName(options: ApplyFiltersOptions, name: string): string {
  assertIdentifier(name);
  if (name.startsWith('"') && name.endsWith('"')) return name;
  return wrapOne(options, name);
}

function qualify(options: ApplyFiltersOptions, column: string, style: QualifiedStyle = 'quoted'): string {
  // The name is quoted at every use site, so any PostgreSQL identifier passes;
  // `assertIdentifier` only refuses what could not be one (see `sql/select.ts`).
  // A request `column` written by a client is a name, never an identifier: a
  // quoting it already carries is content, and is quoted as written.
  const name = column.includes('"') ? `"${column.replace(/"/g, '""')}"` : column;
  // The two halves are joined here rather than by the caller: a plain name is
  // written as it is, which is what a level read under its own name is compared
  // as (`videogames.id`, not a quoted `"videogames"."id"`).
  if (options.prefix === undefined) {
    // The name is left as written: the callers quote it, and a column really
    // called `a.dotted.column` is one name to them.
    assertIdentifier(name);
    return name;
  }
  const bare = plainIdentifier(name);
  const quotedPrefix = quoteQualifier(options.prefix);
  // A plain style is what a level read under its own name is addressed with
  // (`videogames.id`): PostgreSQL reads the quoted name as a column of its own,
  // which is what a cast of the expression instead wants.
  if (style === 'plain' && bare !== undefined) return `${quotedPrefix}.${bare}`;
  return `${quotedPrefix}.${bare ?? quotedName(options, name)}`;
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

  // The column is written plainly inside an expression the engine casts or
  // parses: `cast "table"."col" as text` would name a column, not qualify one.
  // A qualified column is one name whose parser the query does not know, so the
  // value is cast to text explicitly (`withTextParse`, `Plan.hs:702-712`).
  const qualifiedByPrefix = options.prefix !== undefined;
  const column = qualify(options, condition.column, 'plain');
  const { value } = condition;
  // `eq.true` against a `tinyint(1)` / `bit` / `number(1)` column: MySQL compares
  // the 0/1 value with the string `'true'`, which it coerces to 0, so the match
  // is always false (`QuerySpec.hs:587-600` `always_true=eq.true`). Engines with
  // no boolean type store booleans numerically, so the spelling is bound as
  // 1/0. PostgreSQL and CockroachDB keep the text (their literals parse).
  const booleanBinding = !booleanLiterals(options.dialect)
    && (value === 'true' || value === 'false')
    && isBooleanType(columnType(options, condition.column))
    ? (value === 'true' ? 1 : 0)
    : undefined;
  // A computed column is not a stored one: PostgREST compares the function's
  // value (`select * from items where always_true(items)`, `QuerySpec.hs:587-600`),
  // so the qualified name is replaced by the call. A JSON access
  // (`data->>name`) is part of the expression too; a cast written on the key
  // (`data->>name::int`) applies to the accessed value either way.
  const computed = computedExpressionOf(options, condition.column);
  const columnMeta = computed ? undefined : options.columns?.get(condition.column);
  // `to_jsonb` only applies to a column that is not json/jsonb (`Plan.hs:352-357`),
  // and it is that wrap, not the path's arity, that decides how the access is
  // read: `to_jsonb(arr)->'0'` is `jsonb`, while a `json` column's `->'i'` stays
  // `json`.
  const converted = condition.jsonPath !== undefined && !computed && jsonColumnToJson(columnMeta);
  // A `->>` step reads the value's own text, whatever the column was: the
  // operand is compared as text, not in its JSON form.
  const jsonText = condition.jsonPath !== undefined
    && condition.jsonPath.operations[condition.jsonPath.operations.length - 1]?.kind === 'text';
  const expression = computed
    ? `(${computed})`
    : condition.jsonPath
      ? // An integer index reads the element itself (`to_jsonb(arr)->0` is a
        // JSON number), so the access is read as the JSON value and the
        // operand below is compared in that form (`Plan.hs:352-357` wraps a
        // composite or array column, whose index is the `JIdx` operand).
        jsonExpression(options.knex, plainName(options, column), condition.jsonPath, options.dialect, converted)
      : qualifiedByPrefix ? `${column}::text` : placeholder(options, column);
  const cast = condition.cast ? castExpression(options.knex, expression, condition.cast, undefined, options.dialect) : expression;
  // The value a comparison is made with: a domain column's text parser, applied
  // to the literal exactly as written (`pgFmtUnknownLiteralForField`), or the
  // plain placeholder. It is built here rather than bound, because
  // `<parser>(<placeholder>)` is the parser's own call, not a bare literal.
  const comparison = options.textParser?.(condition.column) ?? null;
  // A computed column has no stored form, so every comparison goes through the
  // raw expression; the plain builders would name a column that does not exist.
  const forced = condition.cast !== undefined || condition.jsonPath !== undefined || computed !== undefined || qualifiedByPrefix;

  // The comparison literal: an engine without a boolean type binds a boolean
  // spelling as 1/0 (see `booleanBinding`), every other literal is as written.
  const bound = booleanBinding ?? value;

  // `?id::text=eq.1` compares the cast expression, so the plain builders are
  // used only when the filter does not ask for one.
  const compare = (sqlOperator: string): void => {
    if (comparison) {
      qb.whereRaw(`${cast} ${sqlOperator} ${comparison}(?)`, [bound as string]);
      return;
    }
    // A JSON access on a column wrapped in `to_jsonb` yields json (`->`) or its
    // text (`->>`), neither of which the driver parses, whatever the column's
    // type was: the response renders it as the JSON value (or its text), like
    // PostgreSQL's own `to_jsonb` output.
    qb.whereRaw(`${cast} ${sqlOperator} ${condition.jsonPath === undefined || jsonText ? '?' : jsonOperand(options.dialect)}`, [bound as string]);
  };
  // An `IN` list compares each element, so it needs the same JSON operand form.
  const equality = (): string => (jsonText ? '= ?' : `= ${jsonOperand(options.dialect)}`);
  // A raw boolean expression (`col @@ to_tsquery(?)`) is already a predicate.
  const rawPredicate = (sql: string): void => {
    qb.whereRaw(sql, [bound as string]);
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
      case 'ilike':
      case 'like(anyof)':
      case 'like(allof)':
      case 'ilike(anyof)':
      case 'ilike(allof)':
        // Data representations do not cover a pattern operator, and upstream
        // says so by leaving the operand untransformed: the engine then sees
        // the domain on the left and an `unknown` literal on the right, and
        // refuses the operator (`operator does not exist: public.color ~~*
        // unknown`, QuerySpec.hs:1900-1913). The plain `LIKE`/`ILIKE` below
        // emits exactly that; applying the parser here would name the domain
        // on both sides instead.
        break;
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
        qb.whereRaw(distinctFromPredicate(cast, options.dialect, comparison), [value as string]);
        return;
      default:
        break;
    }
  }

  switch (operator) {
    case 'eq':
      if (forced) compare('=');
      else qb.where(column, bound as string);
      return;
    case 'neq':
      if (forced) compare('<>');
      else qb.whereNot(column, bound as string);
      return;
    case 'gt':
      if (forced) compare('>');
      else qb.where(column, '>', bound as string);
      return;
    case 'gte':
      if (forced) compare('>=');
      else qb.where(column, '>=', bound as string);
      return;
    case 'lt':
      if (forced) compare('<');
      else qb.where(column, '<', bound as string);
      return;
    case 'lte':
      if (forced) compare('<=');
      else qb.where(column, '<=', bound as string);
      return;
    case 'like':
      // MySQL/MariaDB default to a case-insensitive collation, where `a LIKE
      // 'xYYx'` would also match `xyyx` (QuerySpec: "matches with like" expects
      // the case-sensitive match only). `BINARY` forces a byte comparison, as
      // `REGEXP BINARY` already does for `match`.
      if (options.dialect === 'mysql' || options.dialect === 'mariadb') {
        qb.whereRaw(`${cast} LIKE BINARY ?`, [value as string]);
        return;
      }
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
      const terms = nonNull.map(() => (condition.jsonPath ? `${cast} ${equality()}` : `${cast} = ?`));
      if (hasNull) terms.push(`${cast} is null`);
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
      //
      // Every one of these eight operators is a PostgreSQL array or range
      // operator, and none of the engines below has either type. MySQL,
      // MariaDB and SQL Server answer the emitted `@>` with a syntax error,
      // which surfaced as an opaque 500 through the compat probe; Oracle's
      // `@` is not an operator at all. Refusing names the operator, as `fts`
      // and the quantifiers above already do.
      //
      // SQLite stays on the emit-and-let-the-engine-answer path, which is what
      // `test/read.test.ts` pins for it.
      if (
        options.dialect === 'mysql' ||
        options.dialect === 'mariadb' ||
        options.dialect === 'mssql' ||
        options.dialect === 'oracle'
      ) {
        throw AnygrestError.badRequest(
          `the '${operator}' operator is not supported by ${options.dialect}`,
          'The contain/overlap/adjacency operators need array or range types (PostgreSQL)',
        );
      }
      const simple = SIMPLE_SQL_OPERATOR[operator];
      qb.whereRaw(`${cast} ${simple} ?`, [value as string]);
      return;
    }
    case 'match':
    case 'imatch': {
      const insensitive = operator === 'imatch';
      qb.whereRaw(
        regexpPredicate(cast, '?', options.dialect, insensitive),
        regexpBindings(options.dialect, insensitive, value as string),
      );
      return;
    }
    case 'isdistinct':
      qb.whereRaw(distinctFromPredicate(cast, options.dialect, comparison), [value as string]);
      return;
    case 'eq(any)':
    case 'eq(all)':
    case 'gt(any)':
    case 'gt(all)':
    case 'gte(any)':
    case 'gte(all)':
    case 'lt(any)':
    case 'lt(all)':
    case 'lte(any)':
    case 'lte(all)':
    case 'match(any)':
    case 'match(all)':
    case 'imatch(any)':
    case 'imatch(all)':
    case 'like(any)':
    case 'like(all)':
    case 'ilike(any)':
    case 'ilike(all)': {
      // A quantified `match` / `imatch` still needs an array, which the other
      // engines do not have; only the `like` pattern quantifiers have the
      // per-element fallback below.
      if (!nativeIlike(options.dialect) && !isPatternQuantifier(operator)) {
        throw AnygrestError.badRequest(
          `the '${operator}' operator is not supported by ${options.dialect}`,
          'The any/all quantifiers need array types (PostgreSQL)',
        );
      }
      // An engine without `ARRAY` (SQLite, MySQL, SQL Server, Oracle) evaluates
      // a `like` / `ilike` quantifier as one comparison per element, which is
      // the same predicate there.
      if (!nativeIlike(options.dialect)) {
        const patterns = (Array.isArray(value) ? value : [value]).filter((item): item is string => item !== null);
        const every = operator.endsWith('(all)');
        const insensitive = operator.replace(/^not\./, '').startsWith('ilike');
        qb.where((sub: KnexInstance.QueryBuilder) => {
          patterns.forEach((pattern, index) => {
            const method = every || index === 0 ? 'whereRaw' : 'orWhereRaw';
            if (insensitive) sub[method](`LOWER(${cast}) LIKE LOWER(?)`, [pattern]);
            else sub[method](`${cast} LIKE ?`, [pattern]);
          });
          if (patterns.length === 0) sub.whereRaw(every ? '1 = 1' : '1 = 0');
        });
        return;
      }
      // A NULL element never satisfies ANY/ALL and would leave the array's type
      // unresolved; the `{…}` list holds textual values (PostgREST's `SingleVal`)
      // and SQL cannot hold `NULL` there, so it is dropped.
      const items = (Array.isArray(value) ? value : [value]).filter(
        (item): item is string => item !== null && typeof item === 'string',
      );
      // One element type for the array: `ARRAY[…]::<type>[]`, as PostgreSQL
      // infers for an array literal; a cast on the filter key wins over the
      // column's own type, and `text` covers an expression the catalogue does
      // not know.
      const type = escapeCastTarget(condition.cast ?? options.columnType?.(condition.column) ?? 'text');
      // A JSON access has no array type of its own, so the list is compared in
      // the JSON form the access yields (`to_jsonb(numbers)->'0' = ANY(…::jsonb[])`).
      const element = converted ? 'jsonb[]' : `${type}[]`;
      const item = converted ? '?::jsonb' : '?::text';
      const array =
        items.length > 0
          ? `ARRAY[${items.map(() => item).join(', ')}]::${element}`
          : `ARRAY[]::${element}`;
      qb.whereRaw(`(${expression}) ${quantifierOperator(operator)} ${quantifier(operator)}(${array})`, items);
      return;
    }
    case 'like(anyof)':
    case 'like(allof)':
    case 'ilike(anyof)':
    case 'ilike(allof)': {
      // PostgREST splits the list itself so one `LIKE` per pattern is issued.
      const patterns = (Array.isArray(value) ? value : [value]).filter((item): item is string => item !== null);
      const insensitive = operator.startsWith('ilike');
      const every = operator.endsWith('(allof)');
      // An empty list has no `LIKE` to issue. `ANY` over an empty set matches
      // nothing and `ALL` over an empty set matches everything
      // (`SqlFragment.hs:456-459` renders `LIKE ANY('{}')` / `LIKE ALL('{}')`),
      // so emit the same constant instead of leaving the filter out (which
      // matched everything for `anyof` too).
      if (patterns.length === 0) {
        qb.whereRaw(every ? '1 = 1' : '1 = 0');
        return;
      }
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
        // third truth value of a boolean column. Engines without a boolean
        // type store it as 0/1 with NULL for the third value, and SQL Server
        // has no `IS UNKNOWN` at all (`Incorrect syntax near 'UNKNOWN'`), so
        // the unknown row is the null one.
        if (booleanLiterals(options.dialect)) qb.whereRaw(`${cast} IS UNKNOWN`);
        else if (forced) qb.whereRaw(`${cast} is null`);
        else qb.whereNull(column);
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

/** `like(any)` / `ilike(all)`: the pattern quantifiers, which have a portable form. */
function isPatternQuantifier(operator: string): boolean {
  return /^(?:not\.)?i?like\((?:any|all)\)$/.test(operator);
}

/** The `ANY` / `ALL` keyword behind a quantified operator. */
function quantifier(operator: string): 'ANY' | 'ALL' {
  return operator.endsWith('(all)') ? 'ALL' : 'ANY';
}

/**
 * The type of a `CAST` target as SQL text, checked like `castExpression` does:
 * a modifier list (`numeric(8,2)`) is allowed after a plain type name, and
 * anything else (`type; drop …`) is refused before it reaches the SQL.
 */
function escapeCastTarget(type: string): string {
  if (!/^[A-Za-z_][\w ]*(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\[\])?$/.test(type)) {
    throw AnygrestError.badRequest(`invalid cast type "${type}"`, 'Use a plain PostgreSQL type name');
  }
  return type;
}

/** The SQL operator behind a quantified operator (`eq(any)` -> `=`). */
function quantifierOperator(operator: string): string {
  switch (operator.replace(/^not\./, '').replace(/\((?:any|all)\)$/, '')) {
    case 'eq':
      return '=';
    case 'gt':
      return '>';
    case 'gte':
      return '>=';
    case 'lt':
      return '<';
    case 'lte':
      return '<=';
    case 'like':
      return 'LIKE';
    case 'ilike':
      return 'ILIKE';
    case 'match':
      return '~';
    default:
      return '~*';
  }
}

function placeholder(options: ApplyFiltersOptions, column: string): string {
  // The name is one identifier whatever it holds: a dotted column
  // (`"a.dotted.column"`) keeps its dots, and the only qualifier is the alias
  // `qualify` already added — which is already quoted, so a dotted name whose
  // qualifier carries dots is left as written.
  return QUALIFIED.test(column) ? column : wrap(options, column);
}

/** A column `qualify` already wrote, quoted or as one quoted qualifier plus one column. */
const QUALIFIED = /^[a-z_][a-z0-9_$]*\."|^"/;

/** The validated, wrapped identifier (no table qualifier handling needed). */
function plainName(options: ApplyFiltersOptions, column: string): string {
  // `qualify` already wrote and quoted the name; wrapping it again would quote
  // the quotes (`""data""`).
  return QUALIFIED.test(column) ? column : wrap(options, column);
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

/**
 * Quotes one name as a single identifier, even when it holds dots: a column
 * really called `a.dotted.column` must stay one name. The dialect's wrapper
 * already keeps the dots inside the one name it is given.
 */
function wrapOne(options: ApplyFiltersOptions, name: string): string {
  return wrap(options, name);
}

/** PostgreSQL family supports native `ILIKE`. */
function nativeIlike(dialect: Dialect): boolean {
  return dialect === 'postgres' || dialect === 'cockroachdb' || dialect === 'redshift';
}

/**
 * The regex predicate for the engine, leaving the pattern (and MariaDB's inline
 * flag) to placeholders.
 *
 * PostgreSQL compares with `~` / `~*`. MySQL and MariaDB match with `REGEXP`,
 * which follows the collation — both default to a case-insensitive one — so
 * neither form can be left to the collation. MySQL has `REGEXP_LIKE`, whose
 * flags make the case explicit (`'c'` / `'i'`); MariaDB has no `REGEXP_LIKE`,
 * so `match` uses `REGEXP BINARY` and `imatch` supplies PCRE's inline `(?i)`.
 * SQL Server 2025 and Oracle 23 also have `REGEXP_LIKE`; its default is
 * case-sensitive and `'i'` selects the other form. SQLite has no regex at all
 * (its driver cannot register a `regexp` function), so it is refused.
 */
function regexpPredicate(cast: string, placeholder: string, dialect: Dialect, insensitive: boolean): string {
  if (nativeIlike(dialect)) return `${cast} ${insensitive ? '~*' : '~'} ${placeholder}`;
  if (dialect === 'mysql') return `REGEXP_LIKE(${cast}, ${placeholder}, '${insensitive ? 'i' : 'c'}')`;
  if (dialect === 'mariadb') {
    return insensitive
      ? `${cast} REGEXP CONCAT(?, ${placeholder})`
      : `${cast} REGEXP BINARY ${placeholder}`;
  }
  if (dialect === 'mssql' || dialect === 'oracle') {
    return `REGEXP_LIKE(${cast}, ${placeholder}${insensitive ? ", 'i'" : ''})`;
  }
  throw AnygrestError.badRequest(
    `the '${insensitive ? 'imatch' : 'match'}' operator is not supported by ${dialect}`,
    'Use like / ilike on this engine',
  );
}

/**
 * `isdistinct` is PostgreSQL's `IS DISTINCT FROM`, which is *null-safe*: a NULL
 * row survives `a=isdistinct.2` while a row holding `2` does not. MySQL,
 * MariaDB and Oracle have no such operator (`IS DISTINCT FROM` is a syntax
 * error there, which surfaced as a 500), but each has an equivalent:
 *
 * - MySQL / MariaDB: `NOT (a <=> ?)` -- `<=>` is the null-safe equality.
 * - Oracle: `DECODE(a, ?, 0, 1) = 1` -- `DECODE` treats two NULLs as equal.
 *
 * SQL Server spells it `IS DISTINCT FROM` since 2022 and CockroachDB follows
 * PostgreSQL, so both keep the operator.
 */
function distinctFromPredicate(cast: string, dialect: Dialect, comparison: string | null): string {
  // `comparison` is the domain's text parser wrapping the placeholder, or null
  // when the column has none. Wrapping only when it is present keeps the
  // PostgreSQL spelling byte-for-byte what it was before this helper existed:
  // a bare `?` renders as `$1`, whereas `(?)` would render as `($1)`.
  const right = comparison ? `${comparison}(?)` : '?';
  if (dialect === 'mysql' || dialect === 'mariadb') return `NOT (${cast} <=> ${right})`;
  if (dialect === 'oracle') return `DECODE(${cast}, ${right}, 0, 1) = 1`;
  return `${cast} IS DISTINCT FROM ${right}`;
}

/**
 * The values bound by `regexpPredicate`. MariaDB's `(?i)` flag is bound too: a
 * literal `?` in the SQL text would be read as a positional placeholder by
 * Knex — and counted again when the predicate is re-wrapped, as `not.match`
 * does — so the flag and the pattern are both positional.
 */
function regexpBindings(dialect: Dialect, insensitive: boolean, value: string): string[] {
  return dialect === 'mariadb' && insensitive ? ['(?i)', value] : [value];
}

/**
 * `fts` / `plfts` / `phfts` / `wfts`, with or without a `(config)` suffix. A
 * `(…)` that is not a bare identifier also selects this path, so it is reported
 * as an invalid configuration rather than as an unknown operator.
 */
function textSearchVariant(operator: string): boolean {
  if (operator.includes('\n') || operator.includes('\r')) return false;
  for (const name of ['fts', 'plfts', 'phfts', 'wfts']) {
    if (operator === name) return true;
    if (operator.startsWith(`${name}(`) && operator.endsWith(')')) return true;
  }
  return false;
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
  const open = operator.indexOf('(');
  if (open < 0 || !operator.endsWith(')')) return undefined;
  const config = operator.slice(open + 1, -1);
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
 *
 * Both checks read the *resolved* type (`columnType`), which is a domain's
 * recursive base type (`Catalog/Query.hs` `baseTypesCte`, the `colType`
 * PostgREST plans with). Testing the declared name instead would miss a domain
 * over `json`/`tsvector`: `to_tsvector(domain_of_json)` is not a call
 * PostgreSQL can resolve, and a `tsvector` domain needs no wrapper at all.
 */
/**
 * The name a filter key reads: a computed column compares the function's value,
 * so the key is written as the call (`QuerySpec.hs:587-600`). The call is the
 * only form of the name that exists, so it is also what a text-search field
 * uses instead of a column.
 */
function computedExpressionOf(options: ApplyFiltersOptions, column: string): string | null {
  const computed = options.computedColumn?.(column);
  if (!computed) return null;
  return computedExpression(options.knex, undefined, options.table ?? { name: computed.table }, computed);
}

/**
 * The field of a text-search predicate. A computed column is called on the row
 * and is not a column, so it is never wrapped in `to_tsvector` a second time;
 * its return type decides nothing here.
 */
function textSearchField(
  options: ApplyFiltersOptions,
  condition: ConditionNode,
  config: string | undefined,
): string {
  const computed = computedExpressionOf(options, condition.column);
  if (computed) return `(${computed})`;
  const column = placeholder(options, qualify(options, condition.column));
  const type = columnType(options, condition.column);
  if (type === 'tsvector') return column;
  // `format_type` may carry a modifier (`character varying(10)`), so the check
  // is on the bare name.
  const base = type.replace(/\(.*$/, '').trim();
  const argument = base === 'json' || base === 'jsonb' ? `${column}::text` : column;
  const dictionary = config ? `'${config.replace(/'/g, "''")}', ` : '';
  return `to_tsvector(${dictionary}${argument})`;
}

/** Lower-cased base type of a column, or the declared type without a domain. */
function columnType(options: ApplyFiltersOptions, column: string): string {
  const meta = options.columns?.get(column);
  if (meta) return (meta.baseType ?? meta.dataType).trim().toLowerCase();
  return (options.columnType?.(column) ?? '').trim().toLowerCase();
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
  const open = operator.indexOf('(');
  const name = open >= 0 ? operator.slice(0, open) : operator;
  switch (name) {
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

/**
 * Whether a column type is one of the numeric booleans the engines without a
 * boolean type use: MySQL's `tinyint(1)` (the `boolean` alias), SQL Server's
 * `bit` and Oracle's `number(1)`.
 */
function isBooleanType(type: string): boolean {
  return /^(?:bool|boolean|bit|tinyint\(1\)|number\(1\))$/.test(type.trim().toLowerCase());
}
