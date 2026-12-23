import type { Knex as KnexInstance } from 'knex';
import { caseInsensitiveKeys, defineSafeProperty, dialectCapabilities, type DbHandle as DatabaseClient, type Dialect } from '../db/knex.js';
import type { ComputedRelationMeta, LegacyHandler, RelationMeta, RelationReference, SchemaCache, TableMeta } from '../db/schema.js';
import { AnygrestError } from '../errors.js';
import type { MediaType } from '../http/response.js';
import type {
  ColumnNode,
  ConditionNode,
  EmbeddedControl,
  FilterNode,
  JsonPath,
  OrderNode,
  QueryAST,
  RelationNode,
  RelatedSource,
  SelectNode,
} from '../query/ast.js';
import { jsonPathLastKey } from '../query/ast.js';
import { parseFilters, resolvePlaceholder } from '../query/parser.js';
import { applyNullEmbedFilters, hasComputedRelation, relationNameResolution, type SchemaLookup } from '../query/request.js';
import { applyFilters, columnTypes, filterForEntity, filtersFromParams, tableFilterOptions } from './filters.js';
import { isCaseInsensitive } from '../db/schema.js';
"/** A PostgreSQL JSON column type, whose value is read back as the JSON it spells. */"
const PG_JSON = /^(json|jsonb)$/;
import { matchesFilter } from './matcher.js';
import { rowSerializer } from './serialize.js';
import {
  assertIdentifier,
  buildSelectList,
  columnFormatter,
  columnType,
  computedExpression,
  findColumn,
  findComputedColumn,
  isComputedColumn,
  isProjectedColumn,
  jsonColumnToJson,
  jsonExpression,
  projectedTypes,
  shapeSelectOrder,
  splitAggregates,
} from './select.js';

const resolve = (filters: FilterNode | null): FilterNode | null => (filters ? resolvePlaceholder(filters) : null);

type FilterQueryBuilder = Parameters<typeof applyFilters>[0];
/** A compiled raw expression (one of which opens a transaction). */
type RawSql = { toSQL(): unknown };

/** `defineSafeProperty` for the JSON payload the read builds. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  defineSafeProperty(target, key, value);
}

/**
 * Removes an own key a read added for its own bookkeeping, leaving a name the
 * row does not own (the prototype accessors among them) untouched: `delete`
 * reaches the prototype chain for anything not defined on `target` itself.
 */
export function deleteOwn(target: Record<string, unknown>, key: string): void {
  // setOwn writes __proto__ as an own key on purpose (a column can carry that
  // name), so the bookkeeping must never be the thing that reaches the
  // prototype. `Reflect.deleteProperty` removes the *own* property only and
  // never walks the chain, which is stronger than a guarded `delete` and is
  // what the operation was always meant to be.
  Reflect.deleteProperty(target, key);
}

export interface ReadOptions {
  /** Filters targeting this entity only (overrides the AST filters). */
  filters?: FilterNode | null;
  orders?: OrderNode[];
  limit?: number;
  offset?: number;
  count?: 'exact' | 'planned' | 'estimated';
  /** Serves aggregate selects (PostgREST `db-aggregates-enabled`). */
  dbAggregates?: boolean;
  /** Filters for embedded relations, keyed by relation alias. */
  embeddedFilters?: Map<string, FilterNode>;
  /**
   * The root filters as written, before they are resolved against this table's
   * columns: a filter naming a spread (`processes=is.null`) is not this
   * table's, so the spread reads it from here rather than from the resolved
   * tree.
   */
  parentFilters?: FilterNode | null;
  /**
   * Filters every embed whose name matches gets, regardless of how it was
   * nested (`comments.author_id=eq.1` applies to `posts?select=posts(...)` too),
   * keyed by embed name.
   */
  ambientFilters?: Map<string, FilterNode>;
  /**
   * The filter parameter each embed's ambient filter came from
   * (`projects.tasks2.name` is the path `['projects', 'tasks2']`), so a path
   * that names no embed can be refused (`PGRST108`) even when its column is
   * one the embedded entity has.
   */
  ambientFilterPaths?: Map<string, readonly string[]>;
  /** Hard cap applied on top of `limit` (PostgREST `db-max-rows`). */
  maxRows?: number;
  /** Overrides the select tree to fetch. */
  select?: SelectNode[];
  /**
   * The statement a call's rows come from, read under this table's name
   * (PostgREST's `pgrst_source`: `Plan.hs` `readPlan` sets `from` and
   * `fromAlias`). Every embed of the level then joins the call itself.
   */
  source?: { sql: string; bindings: readonly unknown[] };
  /**
   * Columns added to the select list so a filter can target them, without
   * appearing in the response (the upsert read-back filters by its conflict
   * target, which the request may not select).
   */
  extraColumns?: string[];
  /** The plan media type: explain the read's statement instead of running it. */
  explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<unknown>;
}

export interface ReadResult {
  rows: Record<string, unknown>[];
  count: number | null;
  /** The explained plan when `explain` was passed (never set for a normal read). */
  plan?: unknown;
  /**
   * Effective `limit` (after `db-max-rows`), `null` when the read was not
   * paged; the number of rows actually served is `rows.length`. Together with
   * `offset` this is PostgREST's requested range for `206`/`416`
   * (`Response.hs`, `RangeQuery.hs`).
   */
  limit?: number | null;
  /** Effective `offset` (defaults to 0). */
  offset?: number;
}

/**
 * What a spread nested in an embed answered for one row of that embed: the
 * values it lifts, named as the request writes them, each holding what that row
 * answers under the name -- its own value through a to-one relation, its list
 * through a to-many one. A spread renders no key of its own, so the level that
 * renders the row answers these names in its place.
 */
interface NestedLift {
  values: Map<string, unknown>;
}

interface Constraints {
  embeddedFilters: Map<string, FilterNode>;
  /**
   * Filters of a many-to-many embed. PostgREST joins the junction and the
   * related table in one query, so the embed's filters and `!inner` drop the
   * whole related row; the junction row survives only when the related row is
   * selected, which this map expresses to the inner embed.
   */
  junctionFilters?: Map<string, FilterNode>;
  /**
   * What each spread nested in an embed answered for one of that embed's rows,
   * keyed by the row. A spread runs as its own read, so the values it answered
   * are collected here for the level that rendered the row to fold into it: one
   * value per name, that value being the row's own through a to-one relation and
   * the row's list through a to-many one. The enclosing level then answers one
   * list across the rows it read, which is what makes a nested spread answer one
   * flat array rather than one array per layer (`SpreadQueriesSpec.hs`, "should
   * select spread columns from a nested one-to-one relationship").
   */
  lifted?: Map<Record<string, unknown>, NestedLift>;
  /** This level's own filter tree, so a spread can find its own name in it. */
  parentFilters?: FilterNode | null;
  maxRows?: number;
  /**
   * Whether an aggregate select is served (PostgREST `db-aggregates-enabled`,
   * off by default): with it off every aggregate is `PGRST123`.
   */
  dbAggregates?: boolean;
  /** The plan media type: explain the statement instead of executing it. */
  explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<unknown>;
}

interface EntityOptions {
  filters: FilterNode | null;
  orders: OrderNode[];
  limit?: number;
  offset?: number;
  count?: 'exact' | 'planned' | 'estimated';
  /** Columns fetched only so a filter can target them (never returned). */
  extraColumns?: string[];
  /** The request's own filter tree, as written, before it was resolved here. */
  parentFilters?: FilterNode | null;
  /**
   * The statement a call's rows come from, read under this table's name
   * (PostgREST's `pgrst_source`: `Plan.hs` `readPlan` sets `from` and
   * `fromAlias`). Every embed of the level then joins the call itself.
   */
  source?: { sql: string; bindings: readonly unknown[] };
}

/**
 * Executes a PostgREST-style read.
 *
 * Embedded relations are resolved with a DataLoader-style batch: for every
 * relation in the select tree a single `WHERE fk IN (...)` query is issued for
 * all parents at once, then rows are grouped and stitched. Nested embeds are
 * resolved level by level, so the number of queries is proportional to the
 * number of relation edges rather than the number of rows (no N+1).
 */
/**
 * The one-row statement a custom media handler reads
 * (`Query/SqlFragment.hs:627-635` `handlerF`): `SELECT <handler>(<subquery>)`,
 * where the subquery reads the relation — its filters, order, `limit` and
 * `offset` — with every column projected, the default select PostgREST plans
 * before it negotiates (`Plan.hs:219-249`).
 *
 * A builtin handler (the `geojson`/`csv`/`json` ones `SchemaCache.hs` adds) is
 * not reachable here: it renders the builtin way, never through an aggregate.
 */
export function handlerStatement(
  database: DatabaseClient,
  schema: SchemaCache,
  relation: string,
  /** The handler function, already quoted and schema-qualified (`fromQi`). */
  handlerSql: string,
  query: QueryAST,
  /** Which builtin rendering the handler expands to, or a custom aggregate. */
  handler: { builtin: LegacyHandler['kind']; anyElement?: boolean } = { builtin: 'aggregate' },
): { sql: string; bindings: never[] } {
  const { knex } = database;
  const table = schema.table(relation);
  if (!table) throw AnygrestError.notFound(relation, schema.schema);
  const filters = query.filters
    ? filterForEntity(resolvePlaceholder(query.filters), new Set(table.columns.map((column) => column.name)))
    : null;
  // The projection the request asked for: a handler over a relation's rows
  // aggregates whatever the select yields (`handlerF` wraps the plan's own
  // select, `Query/SqlFragment.hs:627-635`), so `select=id,name` gives the
  // two-column composite.
  const quote = (name: string): string => String(knex.client.wrapIdentifier(name, {}));
  const inner = knex(table.name).select(
    buildSelectList(table, query.select, knex, undefined, [], false, columnFormatter(schema), database.dialect),
  );
  applyFilters(inner, filters, tableFilterOptions(database, table, schema));
  applyOrders(database, table, inner, query.orders);
  if (query.limit !== undefined) inner.limit(query.limit);
  if (query.offset !== undefined) inner.offset(query.offset);
  // `sourceCTE`: the aggregate reads the page from a `pgrst_source` CTE, not a
  // subquery, so its row type is the relation's own.
  const page = inner.toSQL();
  const sql =
    `WITH pgrst_source AS (${page.sql}) ` +
    `SELECT ${handlerExpression(handlerSql, table, schema.schema, quote, handler.builtin, handler.anyElement === true)} ` +
    `FROM pgrst_source AS _postgrest_t`;
  return { sql, bindings: page.bindings as never[] };
}

/**
 * The aggregate call a handler expands to (`handlerF`, `Query/SqlFragment.hs:183-215`).
 *
 * - `application/geo+json` builds a `FeatureCollection` from the rows with
 *   PostGIS' `ST_AsGeoJSON`.
 * - `text/csv` writes the header from the first row and the body with
 *   `COPY … CSV`, which is what `asCsvF` composes.
 * - `application/json` and the wildcard collect the rows with `json_agg`, the
 *   same document the builtin JSON rendering produces.
 * - Anything else is the custom aggregate: the row as its relation's composite
 *   type (`test.tsv_agg(_postgrest_t::test.projects)`), or `_postgrest_t`
 *   itself for a handler over `anyelement` (`customFuncF`).
 */
function handlerExpression(
  handlerSql: string,
  table: TableMeta,
  relationSchema: string,
  quote: (name: string) => string,
  handler: LegacyHandler['kind'],
  anyElement = false,
): string {
  const builtin = handler === 'aggregate' ? undefined : handler;
  if (builtin === 'geojson') {
    return "json_build_object('type', 'FeatureCollection', 'features', coalesce(json_agg(ST_AsGeoJSON(_postgrest_t)::json), '[]'))";
  }
  if (builtin === 'csv') {
    // `asCsvF`: the header is the keys of the first row (empty when there is
    // none), the body each row's own composite text without its parentheses.
    const header =
      "(SELECT coalesce(string_agg(a.k, ','), '') FROM (SELECT json_object_keys(r)::text AS k FROM (SELECT row_to_json(hh) AS r FROM pgrst_source AS hh LIMIT 1) AS s) AS a)";
    const body =
      "coalesce(string_agg(substring(_postgrest_t::text, 2, length(_postgrest_t::text) - 2), chr(10)), '')";
    return `${header} || chr(10) || ${body}`;
  }
  if (builtin === 'json') {
    return "coalesce(json_agg(_postgrest_t), '[]')";
  }
  // `customFuncF` (`Query/SqlFragment.hs:250-252`): an `anyelement` aggregate
  // takes the row itself, a relation-typed one the row cast to its type. The
  // result is read as text so the domain's own spelling reaches the body byte
  // for byte instead of being re-encoded from a parsed value.
  const call = anyElement
    ? `${handlerSql}(_postgrest_t)`
    : `${handlerSql}(_postgrest_t::${quote(relationSchema)}.${quote(table.name)})`;
  return `(${call})::text`;
}

export async function executeRead(
  database: DatabaseClient,
  schema: SchemaCache,
  tableName: string,
  query: QueryAST,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const table = schema.table(tableName);
  if (!table) throw AnygrestError.notFound(tableName, schema.schema);

  const constraints: Constraints = {
    embeddedFilters:
      options.embeddedFilters ??
      buildEmbeddedFilterMap(
        schema,
        table,
        query.select,
        query.embeddings,
        options.ambientFilters,
        query.ambientLogic,
        options.ambientFilterPaths,
      ),
    maxRows: options.maxRows,
    dbAggregates: options.dbAggregates ?? false,
  };

  const select = options.select ?? query.select;
  return readEntity(
    database,
    schema,
    table,
    select,
    {
      filters: options.filters !== undefined ? options.filters : query.filters,
      orders: options.orders ?? query.orders,
      limit: options.limit ?? query.limit,
      offset: options.offset ?? query.offset,
      count: options.count ?? query.count,
      ...(options.parentFilters ? { parentFilters: options.parentFilters } : {}),
      ...(options.extraColumns ? { extraColumns: options.extraColumns } : {}),
      ...(options.source ? { source: options.source } : {}),
    },
    { ...constraints, ...(options.explain ? { explain: options.explain } : {}) },
  );
}

function buildEmbeddedFilterMap(
  schema: SchemaCache,
  /** The routed table: the parent a computed embed's call is made on. */
  table: TableMeta,
  select: SelectNode[],
  controls: EmbeddedControl[] | undefined,
  ambient: Map<string, FilterNode> | undefined,
  ambientLogic?: Map<string, FilterNode[]>,
  ambientPaths?: Map<string, readonly string[]>,
): Map<string, FilterNode> {
  const map = new Map<string, FilterNode>();

  for (const control of controls ?? []) {
    const relation = findRelationNode(select, control.table);
    // PostgREST refuses a control that names no embedded resource (`PGRST108`),
    // quoting the name the request used (`the_tasks.order` on an alias).
    if (!relation) throw notAnEmbeddedResource(control.requestedName ?? control.table);
    // An embed that is not a table of the schema is one of the parent's
    // relations; that lookup is what reports a name it does not have.
    const target = schema.table(relation.table);
    if (!target) {
      // A computed relationship answers to its function's name, whose result
      // type this embed reads (`computedEmbed`).
      const computed = computedEmbed(schema, table, relation);
      if (!computed) throw notAnEmbeddedResource(control.requestedName ?? control.table);
      // The embed's filter names the columns its call reads (`designer.name`),
      // and the request may name it by the table the call returns
      // (`videogames.name`) instead of the function it embedded.
      const own = (control.filterList ?? []).map(([key, value]) => {
        const head = key.slice(0, key.indexOf('.'));
        if (head === '' || key.indexOf('.') === -1) return [key, value] as [string, string];
        if (head === relation.alias || head === control.table) return [`${relation.alias}.${key.slice(head.length + 1)}`, value] as [string, string];
        return [key, value] as [string, string];
      });
      const filters = filtersFromParams(
        control.filters,
        new Set(computed.child.columns.map((column) => column.name)),
        own,
      );
      if (filters) map.set(relation.alias, andAll([map.get(relation.alias) ?? null, filters]));
      continue;
    }
    const columns = new Set(target.columns.map((column) => column.name));
    const key = relation.alias;
    // The map carries the column filters (`?comments.body=eq.x`), a repeated
    // key included: upstream keeps every pair and ANDs them (`qsFilters` ->
    // `addFilterToLogicForest`, Plan.hs:1248-1249), so
    // `?comments.id=eq.1&comments.id=eq.2` is two conditions, not one.
    const filters = filtersFromParams(control.filters, columns, control.filterList);
    if (filters) map.set(key, andAll([map.get(key) ?? null, filters]));
    // A name with a dot is an embed of this embed (`projects.tasks.name`); when
    // the select does not have it, PostgREST refuses the request instead of
    // dropping the condition (`PGRST108`, QuerySpec.hs:630-638). The name may be
    // a relation name rather than a table (`tasks!users_tasks`), so each
    // segment is resolved from the table its parent can reach.
    for (const [name] of control.filterList ?? []) {
      if (!name.includes('.')) continue;
      const segments = name.split('.').slice(0, -1);
      // `<embed>.not.order` negates an operator, not an embed: skip the marker
      // when the part before it is non-empty.
      if (segments.at(-1) === 'not' && segments.length > 1) segments.pop();
      if (segments.length === 0) continue;
      // Every step up to the filtered column must be an embed of this request;
      // the first the select lacks is the resource PostgREST names.
      for (let index = 0; index < segments.length; index += 1) {
        const steps = segments.slice(0, index + 1);
        if (
          !findFilteredRelation(schema, table.name, select, steps) &&
          !computedFilteredRelation(schema, table.name, select, steps) &&
          !findFilteredRelation(schema, relation.table, relation.children, steps) &&
          !computedFilteredRelation(schema, relation.table, relation.children, steps)
        ) {
          throw notAnEmbeddedResource(segments[index]!);
        }
      }
    }
    // The control's `or=` / `and=` groups are the embed's filter tree, read
    // here (as PostgREST reads the embedded resource's own logic tree) and not
    // only from the select node, so a tree this map cannot resolve (a `not.`
    // group, a term naming a nested embed) is not silently dropped.
    const groups = relation.filters ?? null;
    if (!groups) continue;
    const resolved = filterForEntity(resolve(groups), columns);
    if (resolved) map.set(key, andAll([map.get(key) ?? null, resolved]));
  }

  // A control (above) wins over the ambient parameter for the same embed.
  for (const relation of relationNodes(select)) {
    if (map.has(relation.alias) || relation.alias !== relation.table) continue;
    const filters = ambient?.get(relation.alias);
    if (filters) map.set(relation.alias, filters);
  }

  // A filter path the select does not embed is a mistake PostgREST refuses
  // before any column is read (`PGRST108`, QuerySpec.hs:630-638). The path
  // starts at the routed table, which is the only parent this map knows, and
  // the first segment the select does not embed is the resource PostgREST
  // names (`NotEmbedded resource Nothing`, `Error.hs:222-223`): the key is not
  // it, since `projects.tasks2.name` is keyed by `tasks2` but the request embeds
  // projects — it is the *next* segment that is missing.
  for (const [key, path] of ambientPaths ?? []) {
    if (map.has(key)) continue;
    if (path.length === 0) continue;
    // A two-segment key (`name.not.is.null` inside `and=(…)`) names a column of
    // the routed table, whatever relation it shares its name with: PostgREST
    // reads it as a filter of the tree's own level (`pLogicTree` keeps the
    // field, never a path). Only a deeper key (`projects.tasks.…`) names a step
    // past the routed table.
    if (path.length === 1) continue;
    let missing: string | undefined = path[0];
    let parent = '';
    let children = select;
    for (const segment of path) {
      const found = findFilteredRelation(schema, parent, children, [segment])
        ?? computedFilteredRelation(schema, parent, children, [segment]);
      if (!found) break;
      missing = undefined;
      parent = found.table;
      children = found.children;
    }
    if (missing !== undefined) throw notAnEmbeddedResource(missing);
  }

  // Ambient logic groups (`comments.or=(...)`, one entry per repeated
  // parameter, keyed by embed) come from `applyLogicGroups`; a `QueryAST` built
  // by hand can still pass them here, combined with what each embed already
  // has (every group AND-ed).
  for (const relation of relationNodes(select)) {
    const controlled = (controls ?? []).some((control) => control.table === relation.alias);
    if (controlled || relation.alias !== relation.table) continue;
    const groups = ambientLogic?.get(relation.alias);
    if (!groups || groups.length === 0) continue;
    map.set(relation.alias, andAll([map.get(relation.alias) ?? null, ...groups]));
  }

  // The `?<embed>.or=` groups of every embed the request does not write as a
  // control (`embeddings` is optional) are AND-ed with its column filters.
  for (const relation of relationNodes(select)) {
    if ((controls ?? []).some((control) => control.table === relation.alias)) continue;
    const groups = relation.filters ?? null;
    if (!groups) continue;
    const target = schema.table(relation.table);
    const columns = new Set(target?.columns.map((column) => column.name));
    const resolved = filterForEntity(resolve(groups), columns);
    if (resolved) map.set(relation.alias, andAll([map.get(relation.alias) ?? null, resolved]));
  }

  // An embed's `is.null` / `not.is.null` filter on one of *its own* embeds
  // (`child_entities.grandchild_entities=not.is.null`) becomes a whole-embed
  // test at that level, exactly as this table's own does
  // (`Plan.hs:1026-1041`). It is resolved here because this is where each
  // embed's select is in hand.
  for (const relation of relationNodes(select)) {
    const filters = map.get(relation.alias);
    if (!filters) continue;
    const rewritten = applyNullEmbedFilters(relation.children, filters);
    if (rewritten) map.set(relation.alias, rewritten);
  }

  return map;
}

/** `a AND b AND …`: one node is returned as is. */
function andAll(nodes: Array<FilterNode | null | undefined>): FilterNode {
  const present = nodes.filter((node): node is FilterNode => node !== null && node !== undefined);
  return present.length === 1
    ? present[0]!
    : { kind: 'logic', operator: 'and', negated: false, children: present };
}

/** Every relation of the select tree, depth first. */
function relationNodes(nodes: SelectNode[]): RelationNode[] {
  const found: RelationNode[] = [];
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    found.push(node, ...relationNodes(node.children));
  }
  return found;
}

function missingRelation(
  parent: TableMeta,
  name: string,
  schema?: Pick<SchemaCache, 'table'> & { schema?: string },
  /**
   * The `!hint` the request wrote (`Error.hs:260` `NoRelBetween parent child
   * embedHint schema`), or `undefined` when it wrote none.
   */
  hint?: string,
): AnygrestError {
  const detail =
    schema === undefined
      ? null
      : `Searched for a foreign key relationship between '${parent.name}' and '${name}'${hint !== undefined ? ` using the hint '${hint}'` : ''} in the schema '${schema.schema ?? ''}', but no matches were found.`;
  // A request that wrote a hint gets no fuzzy suggestion: its problem is the
  // hint, not a typo of the relation (`Error.hs:324-337` `noRelBetweenHint`
  // only runs when the parent and child both name relations).
  return new AnygrestError(
    400,
    'PGRST200',
    `Could not find a relationship between '${parent.name}' and '${name}' in the schema cache`,
    detail,
    hint !== undefined ? null : missingRelationHint(parent, name, schema),
  );
}

/**
 * The `PGRST200` hint of a missing embed (`Error.hs:324-337`
 * `noRelBetweenHint`): the child is matched against the parent's relations, and
 * only when the parent itself is not a relation of the schema is the parent
 * matched against every relation name.
 *
 * Upstream returns `Nothing` — no hint at all — when nothing is close enough,
 * so the fallback here is `null` rather than a list of relations: PostgREST
 * sends no hint in that case, and the schema-qualified `Supported relations`
 * list belongs to `AmbiguousRelBetween` (`Error.hs:283`), not to this error.
 */
export function missingRelationHint(
  parent: TableMeta,
  name: string,
  schema?: Pick<SchemaCache, 'table'> & { readonly tables?: ReadonlyMap<string, TableMeta> },
): string | null {
  const related = [
    ...new Set(
      [...parent.forward, ...parent.reverse].map((rel) =>
        rel.sourceTable === parent.name ? rel.targetTable : rel.sourceTable,
      ),
    ),
  ];
  // `suggestChild` drops a candidate whose weight is exactly 1.0, i.e. the
  // child already names a relation: the request then has a hint problem, not a
  // typo, and upstream gives no suggestion (`Error.hs:336-337`).
  const child = suggest(related, name, true);
  if (child !== undefined) return `Perhaps you meant '${child}' instead of '${name}'.`;
  // `findParent` is `Nothing` when the parent is a relation of the schema; the
  // parent suggestion only runs otherwise (`Error.hs:327-334`).
  if (schema?.table(parent.name) === undefined) {
    const suggestion = suggest(
      [...(schema?.tables?.values() ?? [])].map((table) => table.name),
      parent.name,
      false,
    );
    if (suggestion !== undefined) return `Perhaps you meant '${suggestion}' instead of '${parent.name}'.`;
  }
  return null;
}

/**
 * `Fuzzy.getOne` (`Data.FuzzySet` 0.2.4) over `candidates`: the single closest
 * name, or `undefined` when none reaches the minimum score.
 *
 * `exactIsExcluded` reproduces `suggestChild`, which discards a match whose
 * weight is exactly 1.0 (`Error.hs:337`); `suggestParent` keeps it.
 */
function suggest(candidates: readonly string[], name: string, exactIsExcluded: boolean): string | undefined {
  // `suggestChild` takes the head of `Fuzzy.get` after dropping the exact
  // matches, so an exact name wins the whole set and leaves the rest out.
  const matches = fuzzyGet(candidates, name).filter((match) => !(exactIsExcluded && match.score === 1));
  return matches[0]?.name;
}

/** `getOne = getOneWithMinScore 0.33` (`Data.FuzzySet` 0.2.4). */
const FUZZY_MIN_SCORE = 0.33;

/**
 * `Data.FuzzySet.defaultSet = emptySet 2 3 True`: bigrams and trigrams, with the
 * Levenshtein-distance rescoring enabled.
 */
const GRAM_SIZE_LOWER = 2;
const GRAM_SIZE_UPPER = 3;

/**
 * `getMatches` keeps only the first 50 cosine-similarity candidates before it
 * rescores them (`Data.FuzzySet.Internal`).
 */
const MAX_CANDIDATES = 50;

/**
 * `Fuzzy.get` (`Data.FuzzySet` 0.2.4) over the whole set: the candidates that
 * score at least the minimum, closest first.
 *
 * The score is decided per gram size for the entire set, which matters: the
 * `exactSet` lookup short-circuits `getWithMinScore` to the one exact entry,
 * and `getWithMinScore` keeps the first gram size that yields any match, so a
 * candidate that only matches at a finer gram size is never scored.
 */
function fuzzyGet(candidates: readonly string[], name: string): Array<{ name: string; score: number }> {
  // `key = Text.toLower value` (`Data.FuzzySet`): the search string is
  // lower-cased before it reaches the set, and `exactSet` answers at once.
  const query = name.toLowerCase();
  const exact = candidates.filter((candidate) => candidate.toLowerCase() === query);
  if (exact.length > 0) return exact.map((candidate) => ({ name: candidate, score: 1 }));
  // `sizes = reverse (enumFromTo lower upper)`: trigrams are tried first, and
  // `getWithMinScore` `find`s the first gram size that yields any match.
  for (let size = GRAM_SIZE_UPPER; size >= GRAM_SIZE_LOWER; size--) {
    const scored = cosineScores(query, candidates, size);
    if (scored.length === 0) continue;
    // With Levenshtein enabled, `getMatches` takes the top 50 by cosine
    // similarity, rescores them with `distance` (`Util.distance`) against the
    // stored `normalizedEntry`, and `getMatches` filters `score >= minScore`.
    scored.sort((left, right) => right.score - left.score);
    return scored
      .slice(0, MAX_CANDIDATES)
      .map((entry) => ({ name: entry.name, score: normalizedLevenshtein(query, entry.name.toLowerCase()) }))
      .filter((entry) => entry.score >= FUZZY_MIN_SCORE)
      .sort((left, right) => right.score - left.score);
  }
  return [];
}

/**
 * The cosine similarity of the `size`-gram vectors of the query and each
 * candidate (`Data.FuzzySet.Internal.matches` and `fun`), for the candidates
 * that share at least one gram.
 */
function cosineScores(
  query: string,
  candidates: readonly string[],
  size: number,
): Array<{ name: string; score: number }> {
  const queryVector = gramVector(query, size);
  const queryMagnitude = Math.sqrt([...queryVector.values()].reduce((sum, count) => sum + count * count, 0));
  if (queryMagnitude === 0) return [];
  const scored: Array<{ name: string; score: number }> = [];
  for (const candidate of candidates) {
    const entryVector = gramVector(candidate, size);
    const entryMagnitude = Math.sqrt([...entryVector.values()].reduce((sum, count) => sum + count * count, 0));
    if (entryMagnitude === 0) continue;
    let dot = 0;
    for (const [gram, count] of queryVector) dot += (entryVector.get(gram) ?? 0) * count;
    if (dot === 0) continue;
    scored.push({ name: candidate, score: dot / (queryMagnitude * entryMagnitude) });
  }
  return scored;
}

/**
 * `Data.FuzzySet.Internal.gramVector`: the number of times each `size`-gram
 * occurs in the normalised name once it is enclosed in hyphens.
 */
function gramVector(value: string, size: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (const gram of grams(value, size)) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  return counts;
}

/**
 * `Data.FuzzySet.Internal.grams`: `size`-long substrings of the normalised name
 * enclosed in hyphens, from offset 0 to `length - size`.
 */
function grams(value: string, size: number): string[] {
  const enclosed = `-${fuzzyNormalized(value)}-`;
  const found: string[] = [];
  for (let offset = 0; offset <= enclosed.length - size; offset++) {
    found.push(enclosed.slice(offset, offset + size));
  }
  return found;
}

/**
 * `Data.FuzzySet.Util.normalized`: lower-case, keeping alphanumerics, spaces and
 * commas.
 */
function fuzzyNormalized(value: string): string {
  return [...value.toLowerCase()].filter((char) => /[\p{Alphabetic}\p{Nd} ]|,/u.test(char)).join('');
}

/**
 * `Data.FuzzySet.Util.distance` = `Data.Text.Metrics.levenshteinNorm`: `1` for
 * identical names, otherwise `1 - distance / max(length a, length b)`
 * (`Data.Text.Metrics` `norm`).
 */
function normalizedLevenshtein(left: string, right: string): number {
  const distance = levenshtein(left, right);
  if (distance === 0) return 1;
  const longest = Math.max(left.length, right.length);
  return 1 - distance / longest;
}

/** Insertions, deletions and substitutions between two names. */
function levenshtein(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    for (let column = 1; column <= right.length; column++) {
      const substitution = previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1);
      current[column] = Math.min(previous[column]! + 1, current[column - 1]! + 1, substitution);
    }
    previous = current;
  }
  return previous[right.length]!;
}

/**
 * True when `name` names a relation of `parent` in either direction: the far
 * table (`Plan.hs:700-712` `findRel`), or a foreign key constraint of the
 * parent, which an embed may spell instead of the table
 * (`/tasks?select=projects_view!project(client(*))`).
 */
function hasRelation(parent: TableMeta, name: string): boolean {
  return [...parent.forward, ...parent.reverse].some((rel) =>
    (rel.sourceTable === parent.name ? rel.targetTable === name : rel.sourceTable === name) ||
    (rel.foreignTableIsView !== true && rel.name === name),
  );
}

/** A relation lookup that reports a missing relation instead of throwing. */
function safeReference(
  schema: SchemaCache,
  table: string,
  alias: string,
  hints: readonly string[] | undefined,
  embed: string,
  cardinality?: RelationNode['cardinality'],
  /** `false` to answer `undefined` where a missing relation would be an error. */
  throwOnMissing = true,
): RelationReference | undefined {
  try {
    return schema.reference(table, alias, hints, embed, cardinality);
  } catch (error) {
    // A hint that matches nothing is reported like a missing relation, with the
    // relations the parent does have as the hint.
    const parent = schema.table(table);
    if (error instanceof AnygrestError && error.code === 'PGRST200' && parent) {
      if (!throwOnMissing) return undefined;
      throw missingRelation(parent, alias, schema, hints?.length ? hints[hints.length - 1] : undefined);
    }
    throw error;
  }
}

/**
 * `PGRST108` for a control that names no embedded resource. The hint is the
 * one text `NotEmbedded resource Nothing` has (`Error.hs:222-223`); the
 * `Change '<name>' to '<alias>'` hint belongs to a target name naming an alias
 * (`NotEmbedded _ (Just (name, alias))`), which is a different plan.
 */
function notAnEmbeddedResource(name: string): AnygrestError {
  return new AnygrestError(
    400,
    'PGRST108',
    `'${name}' is not an embedded resource in this request`,
    null,
    `Verify that '${name}' is included in the 'select' query parameter.`,
  );
}

/**
 * The name the request wrote for an embed, which is what `findRel` receives as
 * `target` (`Plan.hs:595`, bound to `relName`). It is the text between `:`
 * and `(` (`parent:parent_id(id)` writes `parent_id`), not the alias the embed
 * renders under (`Plan.hs:741`) nor the table it resolved to. Falls back to
 * `table` for a node built without one — a synthetic embed, whose target is
 * its own table name.
 */
function writtenName(relation: RelationNode): string {
  return relation.writtenName ?? relation.table;
}

/**
 * True for an embed that selects no column of its own and holds only embeds
 * that are empty as well (`clients()`, `users_tasks(tasks(projects()))`).
 *
 * PostgREST builds such an embed as a join that contributes no select item
 * (`Plan.hs:735-748` `rsEmptyEmbed`, `QueryBuilder.hs:85-86`), and a to-many
 * join projects `json_agg` of the embedded rows rather than their columns
 * (`QueryBuilder.hs:128-129`). A row with no column therefore renders as `{}`,
 * and a to-many join that matched nothing renders as `[]`.
 *
 * A nested `!inner` does not stop a branch being empty: it projects nothing
 * either, so the branch still renders no key. What it adds is that its parents
 * may be dropped, which `embedRelation` records for the level that holds it —
 * not something this predicate can see from the outside.
 */
function isEmptyEmbed(relation: RelationNode): boolean {
  const relations = relation.children.filter((child): child is RelationNode => child.kind === 'relation');
  if (relations.length !== relation.children.length) return false;
  return relations.every((child) => isEmptyEmbed(child));
}

/**
 * The embeds that render a key. A branch whose embeds all select nothing
 * renders no key anywhere below it (`clients()`, `users_tasks(tasks(projects()))`);
 * an embed that selects a column, or holds one below it, keeps rendering
 * (`tasks(projects(clients()))` renders `{}` for every task).
 */
function retainedEmbeds(relation: RelationNode): Set<string> {
  const retained = new Set<string>();
  if (!isEmptyEmbed(relation)) retained.add(relation.alias);
  const walk = (nodes: SelectNode[]): void => {
    for (const node of nodes) {
      if (node.kind !== 'relation') continue;
      if (!isEmptyEmbed(node)) retained.add(node.alias);
      walk(node.children);
    }
  };
  walk(relation.children);
  return retained;
}

/** The names a spread relation lifts onto its parent, in select order. */
function spreadColumnNames(relation: RelationNode): string[] {
  // A `(*)` is expanded to the child table's columns before this runs (see
  // `spreadStar`); a bare `*` left over names nothing.
  const names = relation.children
    .filter((node): node is ColumnNode => node.kind === 'column' && node.column !== '*')
    .map((node) => shapeName(node));
  // A spread nested inside this one lifts onto the very row this one reads, so
  // its names travel with them (`...child_entities(a,...entities(b))` answers
  // `a` and `b` side by side, `SpreadQueriesSpec.hs`).
  for (const child of childEmbeds(relation)) {
    if (child.spread !== true) continue;
    for (const name of spreadColumnNames(child)) if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Every peer key a spread adds to the row it sits on: the names it lifts and
 * the keys of the plain embeds it holds. A spread renders no key of its own,
 * so these are what the level above answers in its place.
 */
function spreadNames(relation: RelationNode): string[] {
  return [...spreadColumnNames(relation), ...spreadNestedKeys(relation)];
}

/**
 * A spread's children with its `(*)` replaced by the child table's columns, so
 * the embed selects what a top-level `*` would and `spreadColumnNames` names
 * them (`SpreadQueriesSpec.hs`, "should work when selecting all columns").
 */
/**
 * Rebuilds a row so a hoisted spread's lifted names sit where the request wrote
 * the spread. The upstream matcher compares object keys in order, and PostgREST
 * emits the hoisted items at the spread's own position in the select
 * (`AggregateFunctionsSpec.hs`, "supports the use of aggregates on spreaded
 * fields": `..., ...budget_categories(budget_owner,total_budget:...)` answers
 * `total_expenses`, `budget_owner`, `total_budget`).
 */
function reorderHoisted(
  row: Record<string, unknown>,
  select: SelectNode[],
  spreads: HoistedSpread[],
): Record<string, unknown> {
  const liftedBy = new Map<SelectNode, string[]>(spreads.map((spread) => [spread.relation, liftNames(spread.relation)]));
  const order: string[] = [];
  for (const node of select) {
    const lifted = liftedBy.get(node);
    if (lifted) order.push(...lifted);
    else if (node.kind === 'relation') order.push(node.alias);
    else if (node.kind === 'column') order.push(shapeName(node));
  }
  const rebuilt: Record<string, unknown> = {};
  for (const name of order) {
    if (!Object.hasOwn(row, name) || Object.hasOwn(rebuilt, name)) continue;
    rebuilt[name] = row[name];
  }
  // A name this ordering does not know (a nested embed's key) keeps its place
  // at the end rather than being dropped.
  for (const name of Object.keys(row)) {
    if (!Object.hasOwn(rebuilt, name)) rebuilt[name] = row[name];
  }
  return rebuilt;
}

/**
 * Puts a row's embeds into request order, one level at a time: a spread nested
 * in a normal embed answers its names on that embed's row, and upstream emits
 * them where the request wrote the spread, beside the embed's other items.
 * `shapeSelectOrder` leaves a row untouched as soon as it holds a relation, so
 * every level is ordered here, innermost first.
 */
function orderEmbeds(row: Record<string, unknown>, nodes: SelectNode[]): void {
  for (const node of nodes) {
    if (node.kind !== 'relation' || node.spread === true) continue;
    const held = row[node.alias];
    if (!held || typeof held !== 'object') continue;
    const each = (one: unknown): unknown => {
      if (!one || typeof one !== 'object' || Array.isArray(one)) return one;
      orderEmbeds(one as Record<string, unknown>, node.children);
      const shown = one as Record<string, unknown>;
      // A spread nested in this row renders no key of its own, so the row still
      // holds the columns it lifts beside this embed's own items: the select
      // orders them, and only the items it names are kept.
      const ordered: Record<string, unknown> = {};
      // A spread renders no key of its own: the names it lifts answer in its
      // place, and the raw list it read never reaches the payload
      // (SpreadQueriesSpec.hs, "can include or exclude attributes of the
      // junction on a m2m"). A spread settles the row even when a `*` would
      // otherwise keep it as the driver returned it.
      const spreadsHere = node.children.filter(
        (child): child is RelationNode => child.kind === 'relation' && child.spread === true,
      );
      for (const child of node.children) {
        if (child.kind === 'relation') {
          if (child.spread === true) {
            // The names the spread lifts answer in its place; a spread that
            // answers its own key instead keeps the list it lifted there
            // (`[['Alan']]`, one list per row of a to-many embed).
            const lifted = liftNames(child).filter((name) => Object.hasOwn(shown, name));
            if (lifted.length > 0) {
              for (const name of lifted) if (!Object.hasOwn(ordered, name)) setOwn(ordered, name, shown[name]);
            } else if (Object.hasOwn(shown, child.alias)) {
              setOwn(ordered, child.alias, shown[child.alias]);
            }
            continue;
          }
          if (Object.hasOwn(shown, child.alias)) setOwn(ordered, child.alias, shown[child.alias]);
          continue;
        }
        if (child.column === '*') {
          // `*` keeps every column the driver returned except the raw lists a
          // spread read, which it replaced above.
          for (const name of Object.keys(shown))
            if (!Object.hasOwn(ordered, name) && !spreadsHere.some((spread) => spread.alias === name)) setOwn(ordered, name, shown[name]);
          return ordered;
        }
        const name = shapeName(child);
        if (Object.hasOwn(shown, name) && !Object.hasOwn(ordered, name)) setOwn(ordered, name, shown[name]);
      }
      return Object.keys(ordered).length === 0 && spreadsHere.length === 0 ? shown : ordered;
    };
    setOwn(row, node.alias, Array.isArray(held) ? held.map(each) : each(held));
  }
}

/** The output names a spread's own items lift onto its parent's row. */
function liftNames(relation: RelationNode): string[] {
  return relation.children.flatMap((node) =>
    node.kind === 'column' ? [shapeName(node)] : [],
  );
}

/** True for a spread written as `...rel(*)`, which lifts every child column. */
function hasSpreadStar(relation: RelationNode): boolean {
  return relation.spread === true && relation.children.some((node) => node.kind === 'column' && node.column === '*');
}

/**
 * Spells out every spread's `(*)` in place, through the whole select tree, so
 * the names it lifts are the same wherever they are read: the SQL selected, the
 * row shaped, the names lifted onto the parent and the order the response puts
 * them in (`Plan.hs` `expandStars` runs over the whole read plan).
 */
function expandSpreadStars(schema: SchemaCache, nodes: SelectNode[]): void {
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    if (node.spread === true && hasSpreadStar(node)) {
      const table = schema.table(node.table);
      if (table) node.children = spreadStar(node, table);
    }
    expandSpreadStars(schema, node.children);
  }
}

function spreadStar(relation: RelationNode, childTable: TableMeta): SelectNode[] {
  if (!hasSpreadStar(relation)) return relation.children;
  const columns: SelectNode[] = childTable.columns.map((column) => ({
    kind: 'column',
    column: column.name,
    alias: column.name,
  }));
  return [...columns, ...relation.children.filter((node) => node.kind === 'relation')];
}

/**
 * A filter tree without the conditions written against `name` itself: a spread
 * has no key of its own, so only the parent's presence depends on them.
 */
function withoutOwnName(filters: FilterNode | null, name: string): FilterNode | null {
  if (!filters) return null;
  if (filters.kind === 'condition') return filters.column === name ? null : filters;
  if (filters.kind === 'not') {
    const child = withoutOwnName(filters.child, name);
    return child === null ? null : { ...filters, child };
  }
  if (filters.kind === 'embed-null') return filters;
  const children = filters.children
    .map((child) => withoutOwnName(child, name))
    .filter((child): child is FilterNode => child !== null);
  return children.length === 0 ? null : { ...filters, children };
}

/**
 * The names a relation contributes to its parent's row: its own key, or the
 * column names a spread lifts there.
 */
function spreadOutputNames(relation: RelationNode): string[] {
  return relation.spread === true ? spreadNames(relation) : [relation.alias];
}

/** The relation nodes directly below `node`. */
function childEmbeds(node: RelationNode): RelationNode[] {
  return node.children.filter((child): child is RelationNode => child.kind === 'relation');
}

function findRelationNode(nodes: SelectNode[], aliasOrTable: string): RelationNode | undefined {
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    if (node.alias === aliasOrTable || node.table === aliasOrTable) return node;
    const nested = findRelationNode(node.children, aliasOrTable);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * The relation a filter parameter path addresses, read the way PostgREST reads
 * a tree path (`pTreePath` + `Tree.read`, Plan.hs:1248-1249,
 * `QueryParams.hs:1060-1075`): the first segment names an embed of the routed
 * entity, each further one an embed of it (`projects.tasks.name` is `tasks`
 * within `projects`). `undefined` means the select embeds no such path, which
 * PostgREST refuses with `PGRST108` before it reads any column
 * (QuerySpec.hs:630-638).
 */
export function findFilteredRelation(
  schema: SchemaLookup,
  parentTable: string,
  nodes: SelectNode[],
  path: readonly string[],
): RelationNode | undefined {
  const [head, ...rest] = path;
  if (head === undefined) return undefined;
  const resolved = relationNameResolution(schema, schema.table(parentTable), head)?.table ?? head;
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    if (node.alias !== head && node.alias !== resolved && node.table !== resolved) continue;
    if (rest.length === 0) return node;
    const nested = findFilteredRelation(schema, node.table, node.children, rest);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * The relation a filter path names when the select embeds it as a computed
 * relationship, which this lookup does not resolve: such an embed is named by
 * the table its call reads (`designer:computed_designers`), so the path reaches
 * it under either name while the parent has the call as a relation.
 */
function computedFilteredRelation(
  schema: SchemaLookup,
  parentTable: string,
  nodes: SelectNode[],
  path: readonly string[],
): RelationNode | undefined {
  const [head, ...rest] = path;
  if (head === undefined) return undefined;
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    const computed = schema.table(node.table) === undefined && hasComputedRelation(parentTable, node.table, schema as never);
    if (!computed) continue;
    if (node.alias !== head && node.table !== head) continue;
    if (rest.length === 0) return node;
    if (schema.table(node.table) === undefined) return undefined;
    const deeper = findFilteredRelation(schema, node.table, node.children, rest)
      ?? computedFilteredRelation(schema, node.table, node.children, rest);
    if (deeper) return deeper;
  }
  return undefined;
}

/**
 * The `GROUP BY` keys of an aggregate select: every projected column that is
 * not aggregated (`Query/SqlFragment.hs` `pgFmtGroup`). A key that the select
 * does not project is still projected by PostgREST, so it is added here.
 */
function groupKeys(table: TableMeta, select: SelectNode[], caseInsensitive: boolean): string[] {
  const keys: string[] = [];
  for (const node of select) {
    if (node.kind !== 'column' || node.aggregate || node.column === '*' || node.column === '') continue;
    // The key has to be the column the catalog stores, not the spelling the
    // request used: Oracle reports `PROJECT_ID` for `project_id`, and grouping
    // by the request's spelling leaves the statement without a `GROUP BY` at
    // all (`ORA-00937`).
    const stored = table.columns.find((entry) => entry.name === node.column)
      ?? (caseInsensitive
        ? table.columns.find((entry) => entry.name.toLowerCase() === node.column.toLowerCase())
        : undefined);
    if (!stored) continue;
    if (!keys.includes(stored.name)) keys.push(stored.name);
  }
  return keys;
}

/**
 * True when the node, or any node below one of its embeds, aggregates. Mirrors
 * `Plan.hs` `validateAggFunctions`, which walks the whole plan tree: an
 * aggregate is refused wherever it sits, not only at the level that reads it.
 */
function hasAggregateDeep(node: SelectNode): boolean {
  if (node.kind === 'column') return node.aggregate !== undefined;
  return node.children.some(hasAggregateDeep);
}

/**
 * A to-one spread whose aggregates are hoisted onto this level
 * (`Plan.hs` `hoistSpreadAggFunctions`).
 *
 * PostgREST's global `order` names the spread and the relation it goes through:
 * `order=budget_categories(budget_owner)` on `/budget_expenses` reaches the
 * column `...budget_categories(budget_owner)` lifted (`Query/QueryBuilder.hs`
 * `orderTerm`). A left-to-many relation is `json_agg`ed by the normal embed and
 * has no such column, so only a to-one spread is hoisted: the to-many case is
 * aggregated per parent by the embed itself.
 */
interface HoistedSpread {
  relation: RelationNode;
  reference: RelationReference;
  /** The related table the spread reads, whose columns its aggregates aggregate. */
  child: TableMeta;
  /** The table name the join adds (`budget_categories`). */
  related: string;
  /** The join keys, qualified by the table they belong to. */
  local: string;
  localColumn: string;
  foreign: string;
  foreignColumn: string;
  /** A plain column lifted from the spread, as a group key of the joined read. */
  groupKey: string | undefined;
}

function hoistedSpreads(
  schema: SchemaCache,
  table: TableMeta,
  select: SelectNode[],
  aggregatesSelected: boolean,
): HoistedSpread[] {
  if (!aggregatesSelected) return [];
  const spreads: HoistedSpread[] = [];
  for (const node of select) {
    if (node.kind !== 'relation') continue;
    if (node.spread !== true) continue;
    const child = schema.table(node.table);
    if (!child) continue;
    // Every to-one spread of a grouped read is hoisted, not only the ones that
    // aggregate: a spread lifting a plain field contributes that field as a
    // group key, which is what
    // `/processes?select=...process_costs(cost.sum()),...process_categories(name)`
    // groups and orders by (`Plan.hs` `hoistSpreadAggFunctions` hoists the whole
    // spread once the read aggregates). A read that aggregates nothing keeps its
    // spreads as embeds (`SpreadQueriesSpec.hs`).
    const reference = schema.reference(table.name, node.table);
    if (!reference) continue;
    // A junction spread reads through the junction table, which no single join
    // reaches here: it stays an embed (`Plan.hs` `hoistSpreadAggFunctions` only
    // hoists a direct relationship).
    if (reference.meta.junction) continue;
    const { forward } = reference;
    const local = forward ? reference.meta.sourceColumn : reference.meta.targetColumn;
    const foreign = forward ? reference.meta.targetColumn : reference.meta.sourceColumn;
    const related = forward ? reference.meta.targetTable : reference.meta.sourceTable;
    // A plain field lifted from the spread groups by the spread's own column,
    // exactly as `order=spread(column)` does (`Query/SqlFragment.hs` `pgFmtGroup`).
    // A spread that lifts nothing plain still contributes its `order` term as a
    // key: `/processes?select=...process_costs(cost.sum()),...process_categories(name)`
    // groups by `name` (`AggregateFunctionsSpec.hs`, "supports aggregates from a
    // spread relationships grouped by spreaded fields from other relationships").
    const plain = node.children.find((item): item is ColumnNode => item.kind === 'column' && !item.aggregate);
    spreads.push({
      relation: node,
      reference,
      child,
      related,
      local: `${table.name}.${local}`,
      localColumn: local,
      foreign: `${related}.${foreign}`,
      foreignColumn: foreign,
      groupKey: plain ? `${related}.${plain.column}` : undefined,
    });
  }
  return spreads;
}

/**
 * The to-one spreads of an aggregate embed that contribute their items to it
 * (`Plan.hs` `hoistSpreadAggFunctions` runs on the whole plan, so a spread
 * nested in an aggregate select hoists its aggregates into that select).
 */
function nestedAggregateSpreads(schema: SchemaCache, table: TableMeta, select: SelectNode[]): HoistedSpread[] {
  return hoistedSpreads(schema, table, select, true);
}

/** The spreads nested inside a hoisted spread's own select, hoisted here too. */
function nestedSpreadsOf(schema: SchemaCache, spread: HoistedSpread): HoistedSpread[] {
  return nestedAggregateSpreads(schema, spread.child, spread.relation.children).filter(
    (nested) => nested.relation.spread === true,
  );
}

/** The group keys a hoisted spread contributes: its lifted plain columns. */
function nestedSpreadKeys(spread: HoistedSpread): string[] {
  return [
    ...(spread.groupKey ? [spread.groupKey] : []),
    ...spread.relation.children.flatMap((node) =>
      node.kind === 'column' && !node.aggregate ? [`${spread.related}.${node.column}`] : [],
    ),
  ].filter((key, index, all) => all.indexOf(key) === index);
}

/** The `GROUP BY` columns a grouped select does not project itself. */
function unprojectedGroupKeys(select: SelectNode[], grouping: string[], caseInsensitive: boolean): SelectNode[] {
  // The keys are the catalog's spelling, the select the request's, so they are
  // compared folded: `project_id` is already projected as `PROJECT_ID` on Oracle
  // and must not be added a second time (`ORA-00960`).
  const fold = (name: string): string => (caseInsensitive ? name.toLowerCase() : name);
  const projected = new Set(
    select.flatMap((node) => (node.kind === 'column' && !node.aggregate ? [fold(node.column)] : [])),
  );
  return grouping
    .filter((name) => !projected.has(fold(name)))
    .map((name) => ({ kind: 'column' as const, column: name, alias: name }));
}

/**
 * The planner's own row estimate for a count query, i.e. what
 * `Prefer: count=planned` answers with (`shouldExplainCount`, `Query.hs:63`
 * builds `readPlanToCountQuery`, `MainTx.hs:263-264` runs it through
 * `explain`). Only PostgreSQL has the `EXPLAIN (FORMAT JSON)` anygrest can
 * read, so everywhere else the exact count stands in for the estimate: the
 * header still reports a total, only a less informed one.
 *
 * CockroachDB is worth calling out because it used to reach the `catch`
 * below and still fail: it refuses the `FORMAT JSON` option, and a refused
 * statement *aborts the transaction* (`25P02`). The `exact()` fallback then
 * ran inside that aborted transaction and died too, and the session retry
 * only re-ran the same unsupported statement. The capability is therefore
 * checked before the statement is emitted, not after it fails.
 *
 * The statement is traced with `toString()` rather than bound, because Knex
 * does not recognise `EXPLAIN (…)` as a statement it can place `?` for and
 * would leave the placeholders empty (`Expected 1 bindings, saw 0`).
 */
/**
 * `count=estimated` (`MainTx.hs:266-274` `counted`): the planner's guess stands
 * in for the total only when the page was capped. `tableTotal` is what the
 * `maxRows + 1`-capped count query reported, so `tableTotal > db-max-rows`
 * means "more rows remain" -- the guess is then the total, raised to
 * `tableTotal` when it is smaller so the header never claims fewer rows than
 * were counted. Below the cap the request saw every row and that count is the
 * total, whatever the planner guessed.
 */
export function estimatedCount(tableTotal: number, maxRows: number | undefined, guess: number): number {
  // `tableTotal > (fromIntegral <$> configDbMaxRows)` (`MainTx.hs:270`) compares
  // two `Maybe`s, and `Ord (Maybe a)` puts every `Just` above `Nothing`. An
  // uncapped server therefore takes this branch for every request -- `Just 4 >
  // Nothing` is true -- and reports `max tableTotal explainTotal`, which is why
  // an estimate can exceed the rows the page really held
  // (`RelatedQueriesSpec.hs`, "works with count=estimated": four rows, total
  // five, because the planner guessed five).
  if (maxRows !== undefined && tableTotal <= maxRows) return tableTotal;
  return Math.max(tableTotal, guess);
}

async function plannedCount(
  database: DatabaseClient,
  countQuery: { toString(): string },
  exact: () => Promise<number>,
): Promise<number> {
  if (!dialectCapabilities(database.dialect).explainJson) return exact();
  try {
    const explained = await database.knex.raw(`EXPLAIN (FORMAT JSON) ${countQuery.toString()}`);
    const result = explained as unknown as { rows?: unknown[] };
    const plan = caseInsensitiveKeys(result.rows?.[0]) as
      | { 'query plan'?: Array<{ plan?: { 'plan rows'?: unknown } }> }
      | undefined;
    const rows = plan?.['query plan']?.[0]?.plan?.['plan rows'];
    return rows === undefined || rows === null ? exact() : Number(rows);
  } catch {
    // An engine that cannot explain the statement (or a plan shape anygrest
    // does not read) answers the exact count rather than failing the request.
    return exact();
  }
}

async function readEntity(
  database: DatabaseClient,
  schema: SchemaCache,
  table: TableMeta,
  select: SelectNode[],
  options: EntityOptions,
  constraints: Constraints,
  /** The name the level's table answers to (an embed's alias, else its name). */
  fromAlias: string = table.name,
): Promise<ReadResult> {
  const { knex } = database;
  expandSpreadStars(schema, select);
  const columns = new Set(table.columns.map((column) => column.name));
  const filters = filterForEntity(resolve(options.filters), columns);
  // A whole-embed null test reads the embed's own rows (`addNullEmbedFilters`);
  // `filterForEntity` keeps the node (its name is no column), so every query
  // this level builds for those filters resolves it the same way.
  const filterOptions = {
    ...tableFilterOptions(database, table, schema),
    embedNull: (node: { alias: string; negated: boolean }) => embedNullSql(database, schema, table, select, constraints, node),
  };

  let count: number | null = null;
  // Every `count=` reports a total, but by a different route: `exact` and
  // `estimated` run the count CTE (`countF`, `Query/SqlFragment.hs:522-525`,
  // gated by `shouldCount`), while `planned` reads the planner's own row
  // estimate from `EXPLAIN` on the count query (`shouldExplainCount`,
  // `Query.hs:63`), which is what `counted` does (`MainTx.hs:254-264`).
  if (options.count !== undefined) {
    const countQuery = knex(table.name).count<Array<{ c: number | string }>>({ c: '*' });
    applyFilters(countQuery, filters, filterOptions);
    // `readPlanToCountQuery` (`Query/QueryBuilder.hs:261-264`) counts the root
    // node with `SELECT 1`, not `SELECT count(*)`: what `count=planned` reads is
    // the scan's own row estimate, and an added `Aggregate` node would answer
    // `Plan Rows: 1` for the statement as a whole.
    const explained = knex(table.name).select(knex.raw('1 as ??', ['pgrst_count']));
    applyFilters(explained, filters, filterOptions);
    const exact = async (): Promise<number> => {
      const [raw] = await countQuery;
      // Oracle uppercases the alias (`C`), so the row is read case-insensitively.
      const row = raw ? (caseInsensitiveKeys(raw) as { c?: number | string }) : undefined;
      return Number(row?.c ?? 0);
    };
    // Every mode still counts the rows: `count=` always fills the count CTE
    // (`countF` with `shouldCount`), and only `planned` reports the explain as
    // the total. `estimated` compares the two (`MainTx.hs:266-274` `counted`):
    // the planner's guess wins only once the page was capped, i.e. when the
    // exact count exceeds `db-max-rows`; otherwise the exact count is right and
    // the guess is ignored. That is why an estimate can disagree with the page
    // and still be reported as the `Content-Range` total.
    if (options.count === 'planned') {
      count = await plannedCount(database, explained, exact);
    } else {
      // `count=estimated` never learns the exact total: its count query is
      // capped at `maxRows + 1` rows (`Statements.hs:130-133`), which is all it
      // needs to tell "capped" from "not capped". A view whose exact count is 4
      // under a cap of 2 therefore reports 3, not 4.
      const counted = await exact();
      const tableTotal = constraints.maxRows === undefined ? counted : Math.min(counted, constraints.maxRows + 1);
      count = options.count === 'estimated'
        ? estimatedCount(tableTotal, constraints.maxRows, await plannedCount(database, explained, exact))
        : counted;
    }
  }

  const required = [
    ...requiredJoinKeys(schema, table, select),
    ...requiredFilterKeys(table, filters, [...columns], select),
    ...requiredOrderKeys(table, options.orders, [...columns], select),
    // A column the request already projects is not added again: the select
    // list would name it twice, and an engine that keys a row by column name
    // (SQL Server) then reports the value as an array.
    ...(options.extraColumns ?? []).filter((column) => columns.has(column) && !isProjected(table, select, column)),
  ];
  const hidden = new Set(required);
  // A computed relationship is joined with the parent's query (see
  // `computedEmbed`): its `LATERAL` call contributes a `SELECT *` beside this
  // level's own columns, folded back once the level is read.
  const computedJoins = select
    .map((node) => (node.kind === 'relation' ? computedEmbed(schema, table, node, database, constraints.embeddedFilters.get(node.alias) ?? null) : undefined))
    .filter((join): join is ComputedJoin => join !== undefined);
  // A computed embed puts the level's own row into scope beside the joined
  // value, so the level is read under its own table name. That is what lets the
  // call name it (`computed_designers(videogames)`) while a filter, an order or
  // a projection still addresses its columns the way the rest of the query does
  // (`id`, `videogames.id`). A stand-in name would be read as a different table
  // altogether, and a filter over it would reach the engine as `42703`.
  const joinedComputed = computedJoins.length > 0;
  const computedLevelAlias = joinedComputed ? table.name : undefined;
  // A joined call's own columns are in scope of the whole query, so a shared
  // name (`id`, or a filter's `name`) must be qualified with the level's alias.
  const joinQualifier = joinQualifierOf(computedLevelAlias !== undefined, computedLevelAlias ?? fromAlias);
  // A select carrying an aggregate is a grouped read: every projected column
  // without an aggregate is a group key (`Query/SqlFragment.hs` `pgFmtGroup`),
  // and an aggregate over an empty relation is one row of NULLs.
  // Only a select that actually aggregates is grouped; `required` carries the
  // join keys an embed stitches with, which are not group keys on their own.
  // An aggregate written inside a to-one spread counts as one too: it is
  // hoisted onto this level and this read is the one that groups
  // (`Plan.hs` `hoistSpreadAggFunctions`).
  const aggregatesSelected =
    select.some((node) => hasAggregateDeep(node) && (node.kind === 'column' || node.spread === true));
  // Aggregates are a disabled feature unless the server turns them on
  // (`Plan.hs` `validateAggFunctions`: `AggregatesNotAllowed` for *any*
  // `csAggFunction` in the plan tree, whatever level of the tree it sits at).
  // The check is therefore structural — an aggregated column at this level, or
  // anywhere below one of its embeds — and it runs before any SQL is built, so
  // a nested aggregate is refused before its parent read is issued.
  if (!constraints.dbAggregates && (aggregatesSelected || select.some(hasAggregateDeep))) {
    throw new AnygrestError(400, 'PGRST123', 'Use of aggregate functions is not allowed');
  }
  // A to-one spread's aggregates are read from the spread's related table but
  // projected here (`Plan.hs` `hoistSpreadAggFunctions` moves the aggregate —
  // not its join — onto the parent's plan), so this read joins every such table
  // and the hoisted items are built against it. Every to-one spread with an
  // aggregate is hoisted, not just the first: a query may group one spread's
  // aggregate by another spread's field (`AggregateFunctionsSpec.hs`, "supports
  // aggregates from a spread relationships grouped by spreaded fields from other
  // relationships").
  const hoisted = hoistedSpreads(schema, table, select, aggregatesSelected);
  // The spreads' own join keys are not keys of the group: they only reach the
  // related row (`budget_expenses` is grouped by `budget_categories.budget_owner`
  // alone, `AggregateFunctionsSpec.hs`).
  const spreadJoinKeys = new Set(hoisted.map((spread) => spread.localColumn));
  // A hoisted spread joins the related row itself and projects only what the
  // request names, so the join keys are not added to the select: in a grouped
  // read they would become group keys of their own. This level's own columns
  // are qualified while a spread is joined, because the related table may share
  // their names (`tasks` has a `name` too, and `projects?select=name,...tasks(count())`
  // would otherwise be `42702`).
  // A computed embed puts the level's own row into scope twice (once as the
  // query's `from`, once as the row the call is made on), so the level is given
  // a private name whenever it carries one. That is what lets the call read it
  // while Knex still names the `from` (a raw `from` swallows its following
  // `select`, so the table name is set on the builder itself).
  // A call reads its own rows under the name of the table its result has the
  // type of, so the embeds join the call instead of a table (`Plan.hs`
  // `readPlan`: `from = newFrom, fromAlias = newAlias`).
  const base: FilterQueryBuilder | undefined = options.source === undefined
    ? undefined
    : knex.from(subqueryFrom(knex, database.dialect, options.source, table.name));
  const qb: FilterQueryBuilder = base ?? (computedLevelAlias !== undefined
    ? knex.select(knex.raw('??.*', [computedLevelAlias])).from({ [computedLevelAlias]: table.name })
    : knex(table.name));
  qb.select(buildSelectList(table, select, knex, joinQualifier ?? (hoisted.length > 0 ? table.name : undefined), hoisted.length > 0 ? [] : required, false, columnFormatter(schema), database.dialect));
  for (const join of computedJoins) {
    qb.select(knex.raw('??.?? AS ??', [joinJoinAlias(join), 'anygrest_value', computedColumnAlias(join)]));
    // The filters the join renders are the ones the request wrote, which the
    // level's shaped map may hold under a different key.
    const ownFilters = embedFiltersOf(constraints, schema, table.name, select, computedJoins, join.relation.alias);
    if (ownFilters) join.filters = ownFilters;
    // The filters narrow the call itself (`filtered`), where they can name the
    // function's own columns; the join only has to keep the row.
    const joinFrom = join.from(computedLevelAlias ?? fromAlias, join.filters);
    // The join is written whole, with no placeholder of its own: knex numbers a
    // raw join's bindings against its own list, so a `?` inside the lateral would
    // be renumbered against the statement's.
    qb.joinRaw(`LEFT JOIN ${joinFrom} AS ${quoteIdentifier(joinJoinAlias(join))} ON TRUE`);
  }
  const grouping = aggregatesSelected
    ? [
        ...new Set([
          ...groupKeys(table, select, isCaseInsensitive(database.dialect)),
          ...required.filter((name) => columns.has(name) && !spreadJoinKeys.has(name)),
        ]),
      ]
    : [];
  // The keys this read groups by: every spread's own lifted column, plus every
  // key this level requested.
  const hoistedKeys: string[] = [...grouping];
  for (const spread of [...hoisted].reverse()) {
    if (spread.groupKey) hoistedKeys.unshift(spread.groupKey);
  }
  for (const spread of hoisted) {
    // The related table is joined under its own name so its columns can be
    // read qualified (`budget_categories.budget_owner`), which is how the
    // lifted names and the group key address them.
    qb.leftJoin(
      { [spread.related]: spread.related },
      spread.local,
      knex.raw('??', [`${spread.related}.${spread.foreignColumn}`]),
    );
    // A spread nested inside this one hoists its items here too
    // (`hoistSpreadAggFunctions` walks the whole tree), so
    // `...processes(factory_id,...process_costs(cost.sum()))` sums
    // `process_costs.cost` in this read.
    for (const nested of nestedSpreadsOf(schema, spread)) {
      qb.leftJoin(
        { [nested.related]: nested.related },
        nested.local,
        knex.raw('??', [`${nested.related}.${nested.foreignColumn}`]),
      );
      qb.select(buildSelectList(nested.child, nested.relation.children, knex, undefined, [], false, columnFormatter(schema), database.dialect, nested.child, `${nested.related}.`));
      hoistedKeys.push(...nestedSpreadKeys(nested));
    }
    qb.select(buildSelectList(spread.child, spread.relation.children, knex, undefined, [], false, columnFormatter(schema), database.dialect, spread.child, `${spread.related}.`));
  }
  if (hoistedKeys.length > 0) {
    const extra = unprojectedGroupKeys(select, hoistedKeys.filter((key) => !key.includes('.')), isCaseInsensitive(database.dialect));
    if (extra.length > 0) {
      qb.select(buildSelectList(table, extra, knex, hoisted.length > 0 ? table.name : undefined, hoisted.length > 0 ? [] : required, false, columnFormatter(schema), database.dialect));
    }
    for (const key of hoistedKeys) {
      // `groupByRaw` for every key: knex replaces a raw `GROUP BY` with the
      // typed list, so mixing the two would drop one of them. A key of this
      // level's own table is qualified while a spread is joined, so it names
      // this table rather than the related one.
      qb.groupByRaw('??', [hoisted.length > 0 && !key.includes('.') ? `${table.name}.${key}` : key]);
    }
  }
  // An aggregate-only select needs no `GROUP BY` at all: one aggregate over the
  // whole table is already a single row, and every engine rejects grouping by
  // the aggregate's own position (`GROUP BY ()` is PostgreSQL-only).
  // A filter written against a spread's own name (`processes=is.null`) belongs
  // to the spread, not to this table: it decides which parents the spread keeps
  // (`SpreadQueriesSpec.hs`, "works with inner joins or not.is.null filters").
  // `filterForEntity` reads it with a placeholder standing for the spread, so
  // a filter the spread's columns do not name is here too and is moved to the
  // spread itself.
  const spreadNames = new Set(
    select.filter((node): node is RelationNode => node.kind === 'relation' && node.spread === true).map((node) => node.alias),
  );
  if (spreadNames.size > 0) constraints.parentFilters = options.parentFilters ?? filters;
  const tableFilters =
    spreadNames.size === 0 ? filters : [...spreadNames].reduce((current, name) => withoutOwnName(current, name), filters);
  applyFilters(qb, tableFilters, {
    ...tableFilterOptions(database, table, schema, joinQualifier),
    // A whole-embed null test reads the embed's own rows (`addNullEmbedFilters`).
    embedNull: (node) => embedNullSql(database, schema, table, select, constraints, node),
  });
  // A computed embed's filters are rendered inside its own call (`computedEmbed`
  // reads `embedFiltersOf`), which is where they can name the function's
  // columns: the join's alias is not in scope of this level's `WHERE`.
  // A hoisted spread runs no query of its own, so an order naming it has no
  // embed left to apply to: its column *is* the group key this read groups by,
  // and `order=spread(column)` therefore orders this read by that column
  // (`QueryBuilder.hs` `orderTerm` resolves the path to the lifted column).
  // Any spread this read joined serves, whether or not it aggregates: a spread
  // lifting a plain field is joined for its column too.
  const joinedSpreads = new Map(hoisted.map((spread) => [spread.relation.alias, spread.related]));
  const ownOrders: OrderNode[] = [];
  // A term that reads through a joined spread is qualified by that table; every
  // other term addresses this read's own columns.
  const spreadQualifiers = new Map<string, string>();
  // An order term written against an embed (`order=clients(name)`) sorts this
  // level by the related row's column: PostgREST rewrites the term to the
  // embed's join alias (`Plan.hs:936-954` `addRelatedOrders`) and renders
  // `pgFmtOrderTerm` over that alias (`SqlFragment.hs:398-399`). Only a to-one
  // relation can be read as one value per row, so anything else is refused.
  const relatedOrders = relationOrders(schema, table, select, options.orders ?? []);
  // An embed's own `orders` are applied when the embed is read (`embedRelation`),
  // not at this level: only this level's own terms reach `applyOrders` below.
  // The embed cannot resolve them itself — it no longer has this level's select
  // in hand — so the correlated read each names is built here and carried on
  // the node (`RelationNode.related`).
  for (const embed of relationNodes(select)) {
    const childTable = schema.table(embed.table);
    if (!childTable || embed.orders.length === 0) continue;
    const nested = new Map<string, { from: string; child: TableMeta }>();
    for (const { relation: inner } of relationOrders(schema, childTable, embed.children, embed.orders)) {
      if (!nested.has(inner.alias)) nested.set(inner.alias, relatedOrderJoin(schema, childTable, inner));
    }
    if (nested.size > 0) embed.related = nested as unknown as ReadonlyMap<string, RelatedSource>;
  }
  for (const order of options.orders ?? []) {
    // A term written `spread(column)` carries the spread as its foreign table;
    // the spread is joined into this read, so the term belongs to this level
    // (`foreignTable` would make `applyOrders` skip it). The column lives on the
    // joined table, so it is read through it (`pgFmtOrderTerm` in
    // `Query/SqlFragment.hs` writes the join alias).
    const related = order.foreignTable === undefined ? undefined : joinedSpreads.get(order.foreignTable);
    if (related === undefined) {
      ownOrders.push(order);
      // This level's own columns share names with the joined related tables, so
      // they are qualified while a spread is joined too — and so are they while a
      // computed call is joined beside them (`joinQualifier`).
      if (joinQualifier !== undefined) spreadQualifiers.set(order.column, joinQualifier);
      else if (hoisted.length > 0) spreadQualifiers.set(order.column, table.name);
      continue;
    }
    spreadQualifiers.set(order.column, related);
    ownOrders.push({ ...order, foreignTable: undefined });
  }
  // A related order reads its column through a correlated read of the embed,
  // the way `getJoins` (`QueryBuilder.hs:105-129`) reads every embed of a
  // level: the child rows this parent row relates to. It is written as a
  // scalar subquery in the `order by` itself, also what `pgFmtOrderTerm`
  // renders a related term as, rather than as a joined lateral: a joined
  // lateral would put the child's column names in the outer scope a second
  // time, making every name the outer `select` projects ambiguous.
  const relatedSources = new Map<string, { from: string; child: TableMeta }>();
  for (const { relation } of relatedOrders) {
    if (relatedSources.has(relation.alias)) continue;
    relatedSources.set(relation.alias, relatedOrderJoin(schema, table, relation));
  }
  applyOrders(
    database,
    table,
    qb,
    ownOrders,
    {
      ...(spreadQualifiers.size > 0 ? { qualified: spreadQualifiers } : {}),
      ...(relatedSources.size > 0 ? { related: relatedSources } : {}),
    },
  );
  // Without an `order`, PostgREST reads the rows in primary key order: the
  // window an embed uses to stitch parents is ordered by it, and so is the
  // whole result (`Query.hs` `readPlan` orders by the primary key when the
  // request asks for nothing else). A grouped read has no row order to
  // stabilise and a key that is not a group key is `42803`, so a select that
  // aggregates is left unordered (`Query.hs` `readPlan` drops `orderByPK` when
  // `isJust . head $ select` is an aggregate).
  if ((options.orders ?? []).length === 0 && table.primaryKey.length > 0 && !aggregatesSelected) {
    // A joined call's own columns are in scope of the whole query, so a shared
    // name (`id`) must be qualified with the level table's (`joinQualifier`).
    for (const name of table.primaryKey) {
      qb.orderBy(knex.raw('??', [joinQualifier !== undefined ? `${joinQualifier}.${name}` : name]), 'asc');
    }
  }
  const limit = resolveLimit(options.limit, constraints.maxRows);
  if (limit !== undefined) qb.limit(limit);
  if (options.offset !== undefined) qb.offset(options.offset);

  if (constraints.explain !== undefined) {
    // The query-plan media type: the statement the read would run is
    // explained instead of executed (`EXPLAIN` on the compiled SQL).
    const compiled = qb.toSQL();
    const result = await constraints.explain({ sql: compiled.sql, bindings: compiled.bindings as readonly unknown[] });
    if (options.count !== undefined) {
      const countQuery = knex(table.name).select(knex.raw('1 as ??', ['pgrst_count']));
      applyFilters(countQuery, filters, filterOptions);
      const countCompiled = countQuery.toSQL();
      await constraints.explain({ sql: countCompiled.sql, bindings: countCompiled.bindings as readonly unknown[] });
    }
    return { rows: [], count: null, plan: result } as ReadResult & { plan: unknown };
  }
  const rows = (await qb) as Record<string, unknown>[];
  foldKeys(rows);
  const relations = select.filter((node): node is RelationNode => node.kind === 'relation');
  let result: Record<string, unknown>[] = rows;
  // Each name a spread lifts answers an array of the child column's own type,
  // whatever this table names a column of the same name
  // (`...processes(name)` answers `["Process A1"]`, not the factory's `name`).
  const liftedTypes = new Map(
    relations.flatMap((relation): Array<[string, string]> => {
      if (relation.spread !== true) return [];
      const child = schema.table(relation.table);
      const type = child ? columnType(child) : () => undefined;
      return liftNames(relation).flatMap((note): Array<[string, string]> => {
        const own = type(note);
        return own ? [[note, PG_JSON.test(own) ? 'json' : `${own}[]`]] : [];
      });
    }),
  );
  const serialize = rowSerializer(
    database.dialect,
    table,
    // The spread's aggregates carry the types of the table they aggregate
    // (`sum` a numeric), so they are read from that table's own select.
    new Map([
      ...(projectedTypes(table, select) ?? new Map<string, string>()),
      ...hoisted.flatMap((spread) => [
        ...(projectedTypes(spread.child, spread.relation.children) ?? new Map<string, string>()),
        // A spread nested in this one projects here too, so its aggregate types
        // are read from the table it aggregates.
        ...nestedSpreadsOf(schema, spread).flatMap((nested) => [
          ...(projectedTypes(nested.child, nested.relation.children) ?? new Map<string, string>()),
        ]),
      ]),
      // A lifted name answers an array built from the child's own column, so it
      // is given that column's array type here and never this table's column of
      // the same name (which the serializer would otherwise flatten it into).
      ...liftedTypes,
    ]),
    // A lifted name shadows this table's own column of that name: its value is
    // the array the spread answers, not that column.
    liftedTypes,
  );

  // Relations are independent: fetch each batch in parallel.
  const embedded = await Promise.all(
    relations.map((relation) =>
      // A hoisted spread read its values in this query already: there is no
      // embed left to fetch (`Plan.hs` `hoistSpreadAggFunctions`).
      hoisted.some((spread) => spread.relation === relation)
        ? null
        : embedRelation(database, schema, table, rows, relation, constraints, { owners: rows }),
    ),
  );
  const ED = embedded as Array<Set<Record<string, unknown>> | null>;

  // A computed embed's `!inner` keeps only the parents whose call matched, as
  // its `LEFT JOIN LATERAL ... ON <filters>` would (`QueryBuilder.hs`
  // `getJoinSelects`).
  const computedInner = computedJoins.filter((join) => join.relation.joinType === 'inner');
  const keptByCall = (row: Record<string, unknown>): boolean =>
    computedInner.every(
      (join) => computedJoinRows(join, row[computedColumnAlias(join)]).length > 0,
    );
  // `!inner` keeps only the rows that have a match, like PostgREST's inner join.
  // An aggregate embed is itself a join with the parent, so it drops the rows
  // it could not count (`matchesInner` reads the aggregate's missing value).
  // An empty embed renders no key, so its `!inner` join decides its parents
  // instead: it returns the rows it kept (`embedRelation`).
  // A spread renders no key of its own, so its `!inner` join is decided by the
  // embed it performs, which reports the parents it kept.
  const filtered = relations.some(
    (relation) =>
      (relation.joinType === 'inner' ||
        hasAggregate(relation.children) ||
        computedInner.some((join) => join.relation === relation)) &&
      !isEmptyEmbed(relation) &&
      relation.spread !== true,
  );
  // Every embed that can narrow its parents reports the parent rows it keeps:
  // a `!inner` join keeps the rows that produced a match and a filter on a
  // spread's own name keeps the rows it accepts (`embedRelation`,
  // `embedJunction`). PostgREST joins each embed with an `INNER JOIN LATERAL
  // ... ON <alias> IS NOT NULL` and conjoins the join conditions into the
  // read's single `WHERE` (`QueryBuilder.hs:49-62,105-129`), so a row survives
  // only when every such embed kept it.
  const survivors = ED.filter((kept): kept is Set<Record<string, unknown>> => kept !== null);
  const decided = new Set(relations.filter((_relation, index) => ED[index] !== null));
  // The relations that report no survivors are still read off the payload: an
  // aggregate embed is a grouped join whose absence shows as a missing value
  // (`matchesInner`). A computed embed renders its own key, which is read after
  // folding (`keptByCall`).
  const observable = relations.filter((relation) => relation.spread !== true && !decided.has(relation));
  const filterable = observable.filter((relation) => !retainedComputed(computedJoins, relation));
  const narrowed = filtered || survivors.length > 0;
  if (narrowed) {
    result = rows.filter(
      (row) =>
        survivors.every((kept) => kept.has(row)) &&
        matchesInner(row, filterable) &&
        keptByCall(row),
    );
  }

    // A computed relationship renders its own key (`QueryBuilder.hs:85-129`
    // `getJoinSelects`: `row_to_json` for a to-one embed,
    // `COALESCE(alias.alias, '[]')` for a to-many one).
  for (const join of computedJoins) foldComputedJoin(join, result);
  // A level carrying a computed join is read as `SELECT *` under its own name
  // (`computedLevelAlias`), so the row arrives with every column and only the
  // ones the request names belong to the response. The embeds above have
  // already consumed the keys they needed.
  if (joinedComputed) stripUnrequested(result, select);

  // An embed whose branch selects nothing at all renders no value, and a key
  // with only empty embeds under it renders as the aggregate of nothing: `[]`
  // for a to-many embed, `null` for a to-one one (`Plan.hs:735-748`,
  // `QueryBuilder.hs:85-86,114,128-129`).
  for (const relation of relations) {
    if (!retainedEmbeds(relation).size) {
      for (const row of result) deleteOwn(row, relation.alias);
    }
  }
  // A hoisted spread's values are already on the row under the names it lifts
  // (they joined the read as its own select list), so there is no embed key to
  // stitch and only the parent key the join needed is dropped.
  if (hoisted.length > 0) {
    // The key is only dropped when the request does not select it itself: it is
    // the parent's own column, added for the join.
    const requested = new Set(
      select.flatMap((node) => (node.kind === 'column' ? [shapeName(node)] : [])),
    );
    for (const spread of hoisted) {
      const key = spread.local.slice(spread.local.indexOf('.') + 1);
      if (requested.has(key)) continue;
      for (const row of result) deleteOwn(row, key);
    }
    // A lifted name takes the position the request wrote the spread in. The
    // upstream matcher compares object keys in order, and PostgREST hoists the
    // spread's items after this level's own aggregate but before its aliased
    // ones, so the row is rebuilt in select order (AggregateFunctionsSpec.hs,
    // "supports the use of aggregates on spreaded fields": `budget_owner` and
    // `total_budget` follow `total_expenses`).
    for (let index = 0; index < result.length; index += 1) result[index] = reorderHoisted(result[index]!, select, hoisted);
  }

  // Strip internal keys only after embeds consumed them. Embeds may add
  // properties to rows, but the returned objects are the same references.
  shapeTopLevel(result, select, hidden);
  // The lateral call's own columns are read under private aliases beside the
  // level's (`computedColumnAlias`) and never belong to the response.
  stripComputedColumns(computedJoins, result);
  // A column kept under a private alias (it would have shadowed, or been
  // shadowed by, another name) goes back to its request position.
  // A spread `(*)` lifts the parent's own columns beside the relation's, which
  // the select never names: `shapeSelectOrder` would keep only the items it
  // lists, so the lifted names are carried over at the spread's own position
  // (`AggregateFunctionsSpec.hs`, "supports aggregates from a spread
  // relationships grouped by spreaded fields from other relationships").
  const liftedNames = relations.flatMap((relation) => {
    if (relation.spread !== true) return [];
    const names = hasSpreadStar(relation) ? spreadColumnNames(relation) : [];
    // A plain embed nested inside the spread keeps its own key on the row; the
    // names a spread nested in it lifts sit on that embed's own row, which
    // `shapeSelectOrder` already ordered.
    return [...names, ...spreadNestedKeys(relation)];
  });
  // A spread nested in a normal embed answers its names on that embed's row,
  // and upstream emits them where the request wrote the spread, beside the
  // embed's other items. `shapeSelectOrder` runs per row, so the nested spread
  // is given back the items it merged.
  result = result.map((row) => {
    orderEmbeds(row, select);
    const ordered = shapeSelectOrder(row, select);
    for (const name of liftedNames) if (name in row && !(name in ordered)) setOwn(ordered, name, row[name]);
    return ordered;
  });
  // A cast item is projected with no alias at all, so PostgreSQL names its
  // column after the cast. The request's own name is restored once the row is
  // in request order: a cast of a column keeps the column's name, a cast of a
  // JSON path is named after the path's last key (`settings->>foo::json` is
  // `foo`), and an explicit alias already names it.
  renameCastItems(result, select);
  // This level's own values become their JSON form before anything is stitched
  // or read again (a join key is compared as its text, see `uniqueValues`).
  // makes the payload of a write the representation read back of it.
  for (const row of result) serialize(row);

  // The count describes the rows a `!inner` filter kept, and an emptied result
  // is itself the (single) inner relation's result.
  if (narrowed) {
    count = count === null ? null : count - (rows.length - result.length);
    if (count === null && result.length === 0) count = 0;
  }

  return {
    rows: result,
    count,
    // The page actually served: PostgREST's 206 / 416 decision needs the
    // effective range, which only this function knows (`db-max-rows` may cap
    // the request's own `limit`).
    limit: limit ?? null,
    offset: options.offset ?? 0,
  };
}

/**
 * Resolves a many-to-many embed (`users?select=*,tasks(*)` through `users_tasks`).
 *
 * PostgREST joins the parent to the junction table and the junction table to
 * the related table (`getJoinConditions`, the `M2M` case), with the related
 * table embedded inside every junction row. The junction rows are fetched here
 * (the parent's fk side first, then the target's) and the related table is
 * embedded into them by a regular relation embed, so nested embeds and the
 * `!inner` / filter / order controls keep working on both levels.
 */
async function embedJunction(
  database: DatabaseClient,
  schema: SchemaCache,
  parentTable: TableMeta,
  parents: Record<string, unknown>[],
  relation: RelationNode,
  constraints: Constraints,
  /** An embed that renders no key, decided before any row is fetched. */
  emptyEmbed = isEmptyEmbed(relation),
  /** The top-level rows a spread lifts onto, when this call is one. */
  owners?: Record<string, unknown>[],
  /** The object a spread lifts onto when it sits inside a to-one embed. */
  target?: Record<string, unknown>,
  /** The child row a spread reads when it sits inside a to-many embed. */
  liftOwner?: Record<string, unknown>,
): Promise<Set<Record<string, unknown>> | null> {
  const knex = database.knex;
  // An explicit hint may name the junction table or one of its foreign keys
  // (`tasks!users_tasks`); the embed's table is the related table, which is
  // neither, so the hint alone selects the many-to-many relation.
  const hint = relation.hints?.length ? relation.hints[relation.hints.length - 1]! : undefined;
  let reference =
    hint !== undefined && schema.table(hint) !== undefined
      ? safeReference(schema, parentTable.name, hint, [hint], relation.alias)
      : undefined;
  // A plain table named in the request may itself be the junction: the junction
  // table embeds the related one (`users_tasks?select=*,files(*)`), and one of
  // its two keys reaches this parent. PostgREST replaces those keys with the
  // pair (`addM2MRels`), so the pair wins over an embed that names the junction.
  const namedTable = schema.table(relation.table);
  const junctionPair = namedTable
    ? [...namedTable.forward, ...namedTable.reverse].find(
        (rel) =>
          rel.junction?.table === namedTable.name &&
          (rel.sourceTable === parentTable.name || rel.targetTable === parentTable.name),
      )
    : undefined;
  if (
    junctionPair?.junction !== undefined &&
    (relation.hints === undefined || relation.hints.length === 0) &&
    ![...parentTable.forward, ...parentTable.reverse].includes(junctionPair)
  ) {
    await embedJunction(database, schema, parentTable, parents, relation, constraints, undefined, owners, target, liftOwner);
    return null;
  }
  if (!reference?.meta.junction) {
    reference = safeReference(schema, parentTable.name, relation.table, relation.hints, relation.alias);
  }
  const junction = reference?.meta.junction;
  if (!reference || !junction) throw missingRelation(parentTable, relation.table, schema, relation.hints?.length ? relation.hints[relation.hints.length - 1] : undefined);
  // Which end of the junction the parent stands on is a fact about the parent
  // table, not about the list the resolved row happened to sit in. A pair has
  // no direction upstream -- `relIsToOne` is `False` for every `M2M`
  // (`Relationship.hs:115-120`) and `addInverseRels` never mirrors one
  // (`SchemaCache.hs:508-512`) -- so `findRel` picks the row by the schema of
  // the origin and reads the near/far sides off the junction
  // (`Plan.hs:619` `getJoinConditions`). The row here may be either reading of
  // the pair, and both name a `sourceTable`; the parent is the source side
  // exactly when that table is the parent.
  const forward = reference.meta.sourceTable === parentTable.name;
  const childTable = schema.table(forward ? reference.meta.targetTable : reference.meta.sourceTable);
  if (!childTable) throw AnygrestError.notFound(relation.table);
  const junctionTable = schema.table(junction.table);
  if (!junctionTable) throw AnygrestError.notFound(junction.table);

  // `tasks(count)` counts the related rows of each parent, exactly like the
  // plain one-to-many embed: the junction rows are the counted rows.
  const aggregates = splitAggregates(relation.children);
  if (aggregates.counts.length > 0 && !constraints.dbAggregates) {
    throw new AnygrestError(400, 'PGRST123', 'Use of aggregate functions is not allowed');
  }
  if (aggregates.counts.length > 0) {
    const near = forward ? junction.sourceColumns : junction.targetColumns;
    const parentKey = near[0]?.foreignColumn ?? reference.meta.targetColumn;
    const junctionKey = near[0]?.column ?? parentKey;
    const aggregateItems = [...aggregates.counts, ...relation.children.filter((node) => node.kind === 'relation')];
    await embedCounts(
      database,
      schema,
      junctionTable,
      parents,
      relation,
      aggregateItems,
      junctionKey,
      parentKey,
      relation.cardinality === 'one',
      constraints.embeddedFilters.get(relation.alias) ?? null,
      constraints,
    );
    return null;
  }

  // The parent's key is the source side of the relation (`users.id`); the
  // junction rows carry it as their source-side foreign key (`users_tasks.user_id`).
  // From the reverse side the pair is mirrored: the parent is the junction's
  // target (`projects.id` ↔ `users_projects.project_id`).
  const near = forward ? junction.sourceColumns : junction.targetColumns;
  const far = forward ? junction.targetColumns : junction.sourceColumns;
  const parentColumns = near.map((pair) => pair.foreignColumn);
  const junctionColumns = near.map((pair) => pair.column);
  const parentKey = parentColumns[0] ?? reference.meta.targetColumn;
  const junctionKey = junctionColumns[0] ?? parentKey;
  const relatedColumn = far[0]?.foreignColumn ?? junctionKey;
  if (parents.length === 0) return null;
  const isSingle = relation.cardinality === 'one';
  const values = uniqueValues(parents, parentKey);
  // An empty many-to-many embed renders no key: it contributes no select item
  // upstream (`Plan.hs:735-748`). Its join is still part of the SQL, so the
  // related rows are read below to decide which parents come back, and the
  // values they would have carried are dropped here afterwards.
  const embedFilters = constraints.embeddedFilters.get(relation.alias) ?? null;
  const childFilters =
    relation.spread === true ? withoutOwnName(embedFilters, relation.alias) : embedFilters;
  if (values.length === 0) {
    for (const parent of parents) setOwn(parent, relation.alias, isSingle ? null : []);
    return null;
  }

  const columns = [...new Set([...junctionColumns, ...junctionTable.columns.map((column) => column.name)])];
  const query = knex(junctionTable.name).select(columns);
  // A composite key matches on all of its columns: `(a, b) in ((…), (…))`.
  const tuples = uniqueKeyTuples(parents, parentColumns);
  if (tuples.length === 0) return null;
  if (database.dialect === 'mssql') {
    // SQL Server has no row-valued `IN` (`An expression of non-boolean type
    // specified in a context where a condition is expected, near ','`): the
    // tuple list is an `OR` of the row's own equalities.
    const bindings: Array<string | number | boolean> = [];
    const groups = tuples.map((tuple) => {
      const parts = junctionColumns.map((column, index) => {
        bindings.push(column, tuple[index] as string | number | boolean);
        return '?? = ?';
      });
      return `(${parts.join(' and ')})`;
    });
    query.whereRaw(groups.join(' or '), bindings);
  } else {
    query.whereRaw(
      `(${junctionColumns.map(() => '??').join(', ')}) in (${tuples
        .map(() => `(${parentColumns.map(() => '?').join(', ')})`)
        .join(', ')})`,
      [...junctionColumns, ...tuples.flat()],
    );
  }
  // The junction rows are ordered by the related table's key, like PostgREST's
  // implicit join order. The pairs hold the junction's own columns: their
  // `foreignColumn` is the related table's column, not one of these rows'.
  for (const pair of junction.targetColumns ?? []) query.orderBy(pair.column, 'asc');
  const rows = (await query) as Record<string, unknown>[];
  foldKeys(rows);

  // A related term (`tasks.order=projects(id).desc`) sorts the joined rows, as
  // PostgREST's single `ORDER BY` over the join does, so the junction rows take
  // the child read's own order instead of the junction key's. The child read
  // is asked for that order once, and each junction row is placed by the rank
  // of the related row it reaches.
  const relatedTerms = (relation.orders ?? []).filter((term) => term.foreignTable !== undefined);
  if (relatedTerms.length > 0) {
    // The junction's own column pointing at the related row (`users_tasks.task_id`).
    const rankKey = far[0]?.column ?? relatedColumn;
    const keys = [...new Set(rows.map((row) => rowValue(row, rankKey)).filter((value) => value !== null && value !== undefined))];
    if (keys.length > 0) {
      const ordered = knex(childTable.name).select({ [relatedColumn]: relatedColumn }).whereIn(relatedColumn, keys);
      await applyOrders(database, childTable, ordered, relation.orders ?? [], {
        related: (relation.related ?? new Map()) as unknown as ReadonlyMap<string, { from: string; child: TableMeta }>,
      });
      const rank = new Map<unknown, number>();
      for (const [index, row] of ((await ordered) as Record<string, unknown>[]).entries()) {
        const relatedKey = rowValue(row, relatedColumn);
        if (!rank.has(relatedKey)) rank.set(relatedKey, index);
      }
      const place = (row: Record<string, unknown>): number => rank.get(rowValue(row, rankKey)) ?? Number.MAX_SAFE_INTEGER;
      rows.sort((left, right) => place(left) - place(right));
    }
  }

  // The related table is embedded into each junction row, joined on the
  // related table's own key and shaped by the request's own select; the
  // junction's foreign key to it is what the embed matches on. The embed's
  // `order` is applied to the related rows below, once they are folded out of
  // the junction rows, so the columns it reads are selected under a private
  // alias and dropped again afterwards.
  const orderColumns = requiredOrderKeys(
    childTable,
    relation.orders ?? [],
    childTable.columns.map((column) => column.name),
    relation.children,
  );
  const orderAlias = (column: string): string => `${ORDER_COLUMN_PREFIX}${column}`;
  const orderChildren: SelectNode[] = orderColumns.length
    ? [...relation.children, ...orderColumns.map((column): ColumnNode => ({ kind: 'column', column, alias: orderAlias(column) }))]
    : relation.children;
  // The embed's `order` / `limit` / `offset` are applied to the related rows
  // below, once they are folded out of the junction rows (PostgREST orders the
  // joined rows, and ranges each parent's), so the inner embed fetches them
  // whole rather than paging the junction-to-related join.
  const relatedNode: RelationNode = {
    kind: 'relation',
    alias: relation.alias,
    // The junction table is the parent of this inner embed, not the table the
    // request names: its own key reaches the related row, and a hint would drag
    // the junction's pair back in (`addM2MRels` replaced those keys).
    table: childTable.name,
    children: orderChildren,
    joinType: relation.joinType,
    orders: relation.orders,
    cardinality: 'one',
    ...(childFilters ? { filters: childFilters } : {}),
    ...(relation.related ? { related: relation.related } : {}),
  };
  const nestedConstraints: Constraints = childFilters
    ? {
        ...constraints,
        junctionFilters: new Map([...(constraints.junctionFilters ?? []), [relation.alias, childFilters]]),
      }
    : constraints;
  const relatedSurvivors = await embedRelation(
    database,
    schema,
    junctionTable,
    rows,
    relatedNode,
    nestedConstraints,
  );
  // junction columns are dropped. A composite key groups on all of them; the
  // junctions' own columns are grouped under whichever of the pair's two names
  // the row carries, so a junction key that shares a name with the parent's
  // column (`users_tasks.user_id` ↔ `users.id`) groups on that one and a
  // differently-named one (`projects.task_id` ↔ `projects.id`) on its own.
  const grouped = groupByRows(rows, junctionColumns.map((column, index) => groupColumn(rows, column, parentColumns[index])));
  // PostgREST projects the related row, not the junction row: the embed is the
  // `users_tasks` → `tasks` join with `tasks.*` on the select list. A junction
  // row whose related row the filters excluded is not part of the result.
  // `foldKeys` groups a composite key under its joined column names, so the
  // group key is that name; a single-column key groups by the column itself.
  const groupKey = relatedColumn;
  for (const [key, matches] of [...grouped]) {
    const kept: Record<string, unknown>[] = [];
    for (const match of matches) {
      // The related embed reports the junction rows its `!inner` join kept. A
      // related row that did not survive a nested inner join takes its junction
      // row with it, and one whose embed renders no key is observable only
      // through that membership (`QuerySpec.hs:1677-1684`).
      if (relatedSurvivors !== null) {
        if (!relatedSurvivors.has(match)) continue;
        const related = match[relation.alias];
        const value = Array.isArray(related) ? related[0] ?? null : related ?? null;
        kept.push((value ?? match) as Record<string, unknown>);
        continue;
      }
      const related = match[relation.alias];
      const value = Array.isArray(related) ? related[0] ?? null : related ?? null;
      if (value === null || value === undefined) continue;
      kept.push(value as Record<string, unknown>);
    }
    if (kept.length === 0) grouped.delete(key);
    else grouped.set(key, kept);
  }
  // The embed's `order` applies to the related rows, inside each parent
  // (PostgREST orders the joined `tasks.*` rows, not the junction's), and
  // `limit` / `offset` range each parent's rows after that order. Without an
  // `order` the junction rows are already ordered by the related table's key,
  // which is the order PostgREST's join produces.
  for (const [key, related] of grouped) {
    // A related term (`tasks.order=projects(id).desc`) was already applied to
    // the junction rows, which are the joined rows PostgREST orders; what is
    // left to order here is the plain terms, and only when no related one
    // shares the list. Ties keep the junction's own order.
    const plain = relation.orders ? relation.orders.filter((term) => term.foreignTable === undefined) : [];
    const sorted = plain.length > 0 && relatedTerms.length === 0 ? orderBy(related, plain, orderAlias) : related;
    grouped.set(key, range(sorted, relation.offset, relation.limit, constraints.maxRows));
  }
  for (const related of grouped.values()) {
    for (const row of related) {
      for (const column of orderColumns) deleteOwn(row, orderAlias(column));
    }
  }
  // A spread through the junction lifts the related columns onto the parent as
  // peer keys, exactly as a plain one-to-many spread does
  // (`SpreadQueriesSpec.hs`, "many-to-many relationships").
  if (relation.spread === true) {
    const keptNarrowed = new Set<Record<string, unknown>>();
    const claimed = new Set<Record<string, unknown>>();
    for (const parent of parents) {
      const matches =
        junctionColumns.length === 1
          ? (grouped.get(String(rowValue(parent, parentKey))) ?? [])
          : (grouped.get(JSON.stringify(parentColumns.map((column) => rowValue(parent, column)))) ?? []);
      // A filter on the spread's own name decides whether this parent survives.
      // The lift still happens for every parent: the rows of the parent rows
      // PostgREST keeps are read from the join, not from the filter.
      if (relation.joinType === 'inner' && matches.length === 0) continue;
      if (spreadPresence(constraints, relation)(matches.length)) keptNarrowed.add(parent);
      // A plain embed the spread holds renders its own key on the row the
      // spread reads, beside the names it lifts
      // (`...processes(process:name,process_supervisor(supervisor_id))`
      // answers `"process_supervisor":[[{"supervisor_id":3}],[]]`,
      // `SpreadQueriesSpec.hs`). A spread nested here is not among them: the
      // names it lifts are already in `spreadColumnNames`.
      const answers = new Map(
        spreadNames(relation).map((name) => [name, matches.map((row) => row[name] ?? null)]),
      );
      // A spread nested in an embed answers the level above, which holds one
      // value per row of that embed: that row is copied rather than rendered,
      // so the answer is recorded on it instead of written into it.
      if (liftOwner) {
        (constraints.lifted ??= new Map()).set(liftOwner, { values: answers });
        continue;
      }
      if (target) {
        for (const [name, value] of answers) setOwn(target, name, value);
        continue;
      }
      const owner = (owners ?? parents).find(
        (candidate) =>
          !claimed.has(candidate) &&
          String(rowValue(candidate, parentKey)) === String(rowValue(parent, parentKey)),
      );
      if (!owner) continue;
      claimed.add(owner);
      for (const [name, value] of answers) setOwn(owner, name, value);
    }
    // Any narrowing — an `!inner` join or a filter on the spread's own name —
    // is reported so the payload keeps only the parents that survived.
    if (keptNarrowed.size !== parents.length) return keptNarrowed;
    const presence = spreadPresence(constraints, relation);
    const narrowed = parents.filter((parent) => presence((grouped.get(String(rowValue(parent, parentKey))) ?? []).length));
    return narrowed.length !== parents.length ? new Set(narrowed) : null;
  }
  const keptParents = new Set<Record<string, unknown>>();
  for (const parent of parents) {
    const matches =
      junctionColumns.length === 1
        ? (grouped.get(String(rowValue(parent, parentKey))) ?? [])
        : (grouped.get(JSON.stringify(parentColumns.map((column) => rowValue(parent, column)))) ?? []);
    if (emptyEmbed) {
      // The key an empty embed would have carried is dropped; only the join it
      // represents stays observable (`QuerySpec.hs:1651-1700`).
      deleteOwn(parent, relation.alias);
    } else {
      setOwn(parent, relation.alias, isSingle ? (matches[0] ?? null) : matches);
    }
    if (matches.length > 0) keptParents.add(parent);
  }
  // The embed's `!inner` join is a condition on its parents: a parent whose
  // junction rows all fell away is not a row of the level above
  // (`QueryBuilder.hs:49-62,105-129`). A `!left` embed keeps every parent and
  // reports no survivors.
  return relation.joinType === 'inner' ? keptParents : null;
}

/**
 * Whether a filter written against a spread's own name narrows its parents: the
 * spread has no key of its own, so the values it lifts are what the payload
 * check reads (`processes=is.null`, `SpreadQueriesSpec.hs`).
 */
function spreadNamesPresent(constraints: Constraints, spreads: RelationNode[]): boolean {
  return (
    constraints.parentFilters != null || spreads.some((relation) => constraints.embeddedFilters.has(relation.alias))
  );
}

/**
 * The test a filter on the spread's own name puts on the parents: the spread
 * has no key of its own, so `processes=is.null` keeps the parents without
 * related rows and `not.is.null` those with them
 * (`SpreadQueriesSpec.hs`, "works with inner joins or not.is.null filters").
 * A filter of any other shape restricts nothing here — the spread's own rows
 * are filtered by the embed's column filters.
 */
function spreadPresence(constraints: Constraints, relation: RelationNode): (matchCount: number) => boolean {
  // The spread's own name is filtered either as an embed control or, at the
  // top level, as a plain key of the request's own filter tree.
  const filters = constraints.embeddedFilters.get(relation.alias) ?? constraints.parentFilters ?? null;
  // A `!inner` spread keeps only the parents that have related rows, the way
  // an inner join does (`...processes!inner(name)`).
  if (relation.joinType === 'inner') return (count) => count > 0;
  if (!filters) return () => true;
  // The condition may sit under `not` (`not.is.null`) or inside an `and`/`or`
  // with the rest of the request's filters, so the tree is walked rather than
  // read from its root.
  const own = ownConditions(filters, relation.alias);
  if (own.length === 0) return () => true;
  // A `!inner` spread keeps only the parents that have related rows, which is
  // what a `not.is.null` filter on it means too.
  if (!own.every(({ condition }) => condition.operator === 'is')) return () => true;
  // `not.is.null` is an `is.null` condition under a negation.
  const negated = own[0]!.negated;
  // The parents that stay are the ones the filter accepts; a spread lifts one
  // element per related row, so "has no rows" is an empty array.
  return negated ? (count) => count > 0 : (count) => count === 0;
}

/** The `offset` / `limit` slice of one parent's rows (`db-max-rows` bounded). */
function range(
  rows: Record<string, unknown>[],
  offset: number | undefined,
  limit: number | undefined,
  maxRows: number | undefined,
): Record<string, unknown>[] {
  const start = offset ?? 0;
  const count = resolveLimit(limit, maxRows);
  return count === undefined ? rows.slice(start) : rows.slice(start, start + count);
}

/**
 * A row value's JSON path, read the way the `->` chain reads it: a key into an
 * object, an index into an array. The text form and a cast decide how the
 * value is written, not which value it is, so a comparison needs neither.
 *
 * An order written on a path (`operators.order=status->afk.asc`) is compiled to
 * SQL when the level itself orders (`applyOrders`); an embed whose rows are
 * ordered after they are read -- every embed of a junction, whose rows arrive
 * folded out of the junction's own -- needs the value here instead.
 */
function readJsonPath(value: unknown, path: JsonPath): unknown {
  let current: unknown = value;
  for (const operation of path.operations) {
    if (current === null || current === undefined) return null;
    if (operation.operand.index) {
      if (!Array.isArray(current)) return null;
      const index = Number(operation.operand.key);
      const at = operation.operand.negative ? current.length - index : index;
      current = current[at];
      continue;
    }
    if (typeof current !== 'object' || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[operation.operand.key];
  }
  return current ?? null;
}

/**
 * Orders rows by the embed's `order` terms, stable across equal keys. The
 * columns are read under the alias they were selected with, because an order
 * column the request did not select must not appear in the result.
 */
function orderBy(
  rows: Record<string, unknown>[],
  orders: readonly OrderNode[],
  alias: (column: string) => string,
): Record<string, unknown>[] {
  if (orders.length === 0) return rows;
  const terms = [...orders];
  return [...rows].sort((left, right) => {
    for (const term of terms) {
      const key = alias(term.column);
      const value = (row: Record<string, unknown>): unknown => {
        const base = row[key] ?? row[term.column];
        return term.jsonPath ? readJsonPath(base, term.jsonPath) : base;
      };
      const a = value(left);
      const b = value(right);
      // PostgREST's PostgreSQL default: NULLs sort last ascending and first
      // descending, unless the term says otherwise.
      const aNull = a === null || a === undefined;
      const bNull = b === null || b === undefined;
      if (aNull || bNull) {
        if (aNull && bNull) continue;
        const nullsFirst = term.nulls !== undefined ? term.nulls === 'first' : !term.ascending;
        return (aNull ? 1 : -1) * (nullsFirst ? -1 : 1);
      }
      if (a === b) continue;
      const order = (a as string | number) < (b as string | number) ? -1 : 1;
      return term.ascending ? order : -order;
    }
    return 0;
  });
}

/**
 * Puts a cast item's value under the name the request gives it.
 *
 * A cast is written as the bare `CAST( ... AS type )`: `pgFmtApplyCast` is
 * followed by `pgFmtAs`, which is empty when the request names no alias, so
 * PostgreSQL names the output column after the type and a named item is the
 * only one renamed. `Item` keeps the request's own name, so a cast of a column
 * keeps the column's name and a cast of a JSON path is named after the path's
 * last key (`settings->>foo::json` is the key `foo`).
 */
function renameCastItems(rows: Record<string, unknown>[], select: SelectNode[]): void {
  for (const node of select) {
    if (node.kind !== 'column' || !node.cast) continue;
    const from = node.alias ?? node.cast;
    const to = node.alias ?? (node.jsonPath ? jsonPathLastKey(node.jsonPath) : node.column);
    if (from === to) continue;
    for (const row of rows) {
      if (!Object.hasOwn(row, from)) continue;
      const value = row[from];
      deleteOwn(row, from);
      if (!Object.hasOwn(row, to)) setOwn(row, to, value);
    }
  }
}

/**
 * The output name a select item renders in the response.
 *
 * A plain column keeps its own name or its alias, and a JSON path is named after
 * its last key — unless the request casts it, where the output name is decided
 * after the read (see `renameCastItems`).
 */
function shapeName(node: ColumnNode): string {
  if (node.jsonPath) return node.alias || jsonPathLastKey(node.jsonPath);
  return node.alias || node.column;
}

/**
 * Removes internal columns (join / filter / order keys) that were only fetched
 * to stitch or filter embedded relations but were not explicitly selected.
 * Columns used to match this level's parent (`keys`) are kept.
 */
/**
 * The names as row keys after `foldKeys`: Oracle returns an unquoted identifier
 * upper-case and `foldKeys` lower-cases it, while the hidden and key sets are
 * still built from the catalogue's spellings (`CLIENT_ID`). A name with no
 * lower-case letter therefore also matches its folded spelling.
 */
function foldedNames(names: Iterable<string>): Set<string> {
  const set = new Set<string>();
  for (const name of names) {
    set.add(name);
    if (name === name.toUpperCase() && name !== name.toLowerCase()) set.add(name.toLowerCase());
  }
  return set;
}

function shapeTopLevel(
  rows: Record<string, unknown>[],
  select: SelectNode[],
  hidden: ReadonlySet<string>,
  keys: ReadonlySet<string> = new Set(),
): void {
  const hiddenNames = foldedNames(hidden);
  const keyNames = foldedNames(keys);
  if (hiddenNames.size === 0) return;
  const hasStar = select.length === 0 || select.some((node) => node.kind === 'column' && node.column === '*');
  if (hasStar) return;
  const requested = new Set(
    select
      .filter((node): node is ColumnNode => node.kind === 'column')
      .map((node) => shapeName(node)),
  );
  // An embedded resource is not a hidden column: its key is part of the
  // response even when the select names it only through the relation node.
  // A spread embed renders no key of its own; the names it lifts are what
  // reach the parent row.
  for (const node of select) {
    if (node.kind !== 'relation') continue;
    for (const name of spreadOutputNames(node)) requested.add(name);
  }
  // A spread lifts names the select never names, which may well be hidden
  // columns of this level (`...processes(name)` beside the parent's own `name`
  // is not selected, only lifted), so they are never pruned here.
  const laid = new Set<string>();
  const spreads = select.filter((node): node is RelationNode => node.kind === 'relation');
  // A `(*)` is still unexpanded at this level, so every hidden column may be
  // one the spread lifts.
  if (spreads.some(hasSpreadStar)) for (const column of hiddenNames) laid.add(column);
  for (const node of spreads) {
    if (node.spread !== true) continue;
    for (const name of spreadOutputNames(node)) laid.add(name);
  }
  for (const row of rows) {
    for (const column of Object.keys(row)) {
      if (laid.has(column)) continue;
      if (!requested.has(column) && !keyNames.has(column) && hiddenNames.has(column)) deleteOwn(row, column);
    }
  }
}

/**
 * Moves `key` in `row` to the position the request wrote it at, keeping the
 * order of every other key. Embeds are sketched onto a shaped row before they
 * are read, so a key set early sits where it was added rather than where the
 * select names it (`getJoin` emits joins in `relSelect` order).
 */
function reorderKey(row: Record<string, unknown>, key: string, select: SelectNode[]): void {
  if (!Object.hasOwn(row, key)) return;
  // The request's names, in the order it wrote them, limited to the keys the
  // row already holds (a spread's lifted names are not read yet).
  const desired = select
    .map((node) => (node.kind === 'relation' ? node.alias : shapeName(node)))
    .filter((name) => name === key || Object.hasOwn(row, name));
  const target = desired.indexOf(key);
  if (target <= 0) return;
  // A key whose predecessors already sit directly before it needs no move.
  const before = desired.slice(0, target);
  const rest = Object.keys(row).filter((name) => name !== key);
  const anchor = before.length > 0 ? rest.indexOf(before[before.length - 1]!) + 1 : 0;
  const settled = rest.slice(anchor, anchor + before.length).join() === before.join();
  if (settled) return;
  const value = row[key];
  const next: Array<[string, unknown]> = rest.map((name) => [name, row[name]]);
  next.splice(anchor, 0, [key, value]);
  for (const name of Object.keys(row)) deleteOwn(row, name);
  for (const [name, held] of next) setOwn(row, name, held);
}

/** True when the select tree asks for `count` (so the embed drops empty parents). */
function hasAggregate(select: SelectNode[]): boolean {
  return splitAggregates(select).counts.length > 0;
}

/**
 * A parent row survives an `!inner` embed when the embed produced a match, and
 * always drops an aggregate embed that produced no group (PostgREST's grouped
 * embed is an inner join against the parent).
 *
 * An empty embed renders no key at all: whether its `!inner` join kept the row
 * was decided when the embed was resolved, and a nested one is carried by the
 * alias of the embed it joined (see `embedRelation`).
 */
function matchesInner(row: Record<string, unknown>, relations: RelationNode[]): boolean {
  // A level whose only inner joins are computed ones is kept by its calls
  // (`keptByCall`), which the payload does not carry before folding.
  if (relations.length === 0) {
    return true;
  }
  const verdict = relations.every((relation) => {
    if (isEmptyEmbed(relation)) return true;
    // A spread renders no key of its own, so its match is the value it lifted:
    // an inner spread keeps the parents with at least one related row, its
    // arrays being empty otherwise (`SpreadQueriesSpec.hs`, "works with inner
    // joins or not.is.null filters").
    if (relation.spread === true) {
      if (relation.joinType !== 'inner') return true;
      const lifted = spreadColumnNames(relation).map((name) => row[name]);
      if (lifted.some((value) => value === undefined)) return false;
      return lifted.some((value) => (Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined));
    }
    const value = row[relation.alias];
    if (value === undefined) return false;
    if (relation.joinType !== 'inner') return true;
    return Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined;
  });
  return verdict;
}

/**
 * Where a spread's values go, and how its embed renders, when it is not a plain
 * read of the request's own rows.
 */
interface EmbedOptions {
  /** An embed that renders no key (`isEmptyEmbed`), decided before any row is fetched. */
  emptyEmbed?: boolean;
  /**
   * The object a spread lifts onto when it sits inside a to-one embed: it
   * answers the names it reads on the embed's object, not on the parent row.
   */
  target?: Record<string, unknown>;
  /** The child row a spread reads when it sits inside a to-many embed. */
  liftOwner?: Record<string, unknown>;
  /**
   * The rows a top-level spread lifts onto: a spread there writes its values as
   * peer keys of the selected row, so it sits beside the columns read from the
   * parent table, which are re-shaped afterwards. A spread that narrows its
   * parents reports the ones it kept instead.
   */
  owners?: Record<string, unknown>[];
}

async function embedRelation(
  database: DatabaseClient,
  schema: SchemaCache,
  parentTable: TableMeta,
  parents: Record<string, unknown>[],
  relation: RelationNode,
  constraints: Constraints,
  options: EmbedOptions = {},
): Promise<Set<Record<string, unknown>> | null> {
  const { target, liftOwner, owners } = options;
  // An embed that renders no key is decided before any row is fetched.
  const emptyEmbed = options.emptyEmbed ?? isEmptyEmbed(relation);
  // The relationship is resolved *before* the child's own existence is checked.
  // PostgREST's `wrappedReadPlan` (`Plan.hs:216-222`) looks the root table up
  // with `findTable`, which is the only producer of `PGRST205`, and then builds
  // the whole plan from the schema cache: an embedded name is resolved by
  // `findRel` (`Plan.hs:643-650`), which answers an unknown one with
  // `PGRST200` "Could not find a relationship between …". That is what makes a
  // partition child — absent from the cache, like any other unknown relation —
  // a 400 with a "Perhaps you meant" hint rather than a 404
  // (`QuerySpec.hs:971-1006`, "cannot request partitions as children from a
  // partitioned table").
  let relationMeta = schema.reference(
    parentTable.name,
    relation.table,
    relation.hints,
    writtenName(relation),
    relation.cardinality,
  );
  // A many-to-many embed (the target table named without a hint, through a
  // junction table) is joined on the junction (`Plan.hs` `getJoinConditions`,
  // the `M2M` case): the junction rows are the embedded rows, and the related
  // table is embedded inside each of them. Its junction rows decide which
  // parents an empty embed keeps (`QuerySpec.hs:1651-1700`, "works on a
  // many-to-many relationship").
  const junctionRelation =
    relationMeta?.meta.junction !== undefined &&
    (relationMeta.forward || relationMeta.meta.role !== 'inverse');
  // A spread's `(*)` is every column of the *child* table, which is the same
  // expansion `buildSelectList` gives a top-level `*`. It is spelled out before
  // the embed is routed, so every path — a junction, a to-one or a to-many
  // relation — reads, shapes and lifts the same columns.
  const starTable = schema.table(relation.table);
  if (starTable && relation.spread === true && hasSpreadStar(relation)) {
    relation = { ...relation, children: spreadStar(relation, starTable) };
  }
  if (junctionRelation) {
    return embedJunction(
      database,
      schema,
      parentTable,
      parents,
      relation,
      constraints,
      emptyEmbed,
      owners,
      target,
      liftOwner,
    );
  }

  // The embedded table is the one the relation points at: a written name that is
  // also a table of its own (`client`, alongside the `client` foreign key) still
  // names the relationship when the cache resolves it (`Plan.hs` `findRel` looks
  // the relation up first and the table only when no relation matches).
  // The embedded table is the one the relation points at. A row read from this
  // table's side already names it as its target (`addInverseRels` swaps the two
  // ends for the inverse reading), so the direction only picks the fallback.
  let childTable =
    relationMeta !== undefined && relationMeta.meta.junction === undefined
      ? (schema.table(relationMeta.meta.targetTable) ?? schema.table(relation.table))
      : schema.table(relation.table);
  // An embed listed after a column of this table names the relation that column
  // keys: a one-to-one pair lists the foreign key on the side holding it and the
  // primary key on the other (`country?select=capital_country_id_fkey(name)`,
  // `capital?select=id(name)`). The parser keeps the column as both the table
  // and the hint, so a hint that is no table of the schema is resolved on the
  // parent, which owns the key (`SchemaCache.hs` `relKey`, `Plan.hs` `findRel`).
  const keyHint = relation.hints?.find((hint) => schema.table(hint) === undefined);
  if (keyHint !== undefined) {
    // A name that is neither a table nor a key of a relation here is left to
    // the normal path, which reports it as a missing relation.
    const byKey = safeReference(schema, parentTable.name, parentTable.name, [keyHint], relation.alias, relation.cardinality, false);
    if (byKey) {
      const keyed = byKey.forward ? byKey.meta.targetTable : byKey.meta.sourceTable;
      // The key column named the relation, whichever table it points at — the
      // parent itself when the named column is the one the reverse foreign key
      // points at (`country?select=name,id(name)`). Such an embed names no
      // table of its own, so `childTable` is undefined and it must redirect.
      if (keyed !== relation.table || childTable === undefined) {
        return embedRelation(
          database,
          schema,
          parentTable,
          parents,
          { ...relation, table: keyed },
          constraints,
          { target, liftOwner, owners },
        );
      }
    }
  }
  // An embed name that is a relation (a hint such as `fk_users_tasks`) embeds
  // the table that relation points to; a name that is neither a table nor a
  // relation of the parent is `PGRST200` before any SQL is built.
  const viaRelation =
    childTable === undefined &&
    (hasRelation(parentTable, relation.table) || hasComputedRelation(parentTable.name, relation.table, schema));
  const targetTable = childTable ?? (viaRelation ? schema.table(relation.table) : undefined);
  if (!viaRelation && !targetTable) throw missingRelation(parentTable, relation.table, schema, relation.hints?.length ? relation.hints[relation.hints.length - 1] : undefined);
  // A many-to-many embed is the pair itself, junction table or not: its rows
  // are the junction's (`addM2MRels` replaces the two plain keys with the pair,
  // `SchemaCache.hs:515`), so it is resolved before the plain relations and is
  // embedded by `embedJunction` further down.
  const m2mReference = schema.reference(
    parentTable.name,
    relation.table,
    relation.hints,
    relation.alias,
    relation.cardinality,
  );
  // A named embed of a table stays on the table's own foreign keys: the
  // junction's edges are intermediate rows, not the embed's content.
  relationMeta =
    (childTable && m2mReference?.meta.junction === undefined
      // Read under the name the request wrote (`relation.alias`), not the table
      // it resolved to: for a self reference the two are the same table, and only
      // the written name says which side `parent(*)` means.
      ? schema.plainReference(parentTable.name, relation.alias, relation.hints, writtenName(relation))
      : undefined) ??
    m2mReference ??
    schema.reference(parentTable.name, relation.table, relation.hints, writtenName(relation), relation.cardinality);
  if (!relationMeta) {
    throw missingRelation(parentTable, relation.table, schema, relation.hints?.length ? relation.hints[relation.hints.length - 1] : undefined);
  }
  // A computed relation is joined onto the parent's own query, not read as a
  // query of its own (`readEntity` and `readRows` fold its columns back). It is
  // resolved before the embed is redirected to its target table, which for an
  // embed of the same name would re-resolve the very same function.
  if (relationMeta.computed) return null;
  // The reverse side of a many-to-many pair is the junction table's rows seen
  // one-to-many; the pair keeps its source table in the metadata, so the
  // direction comes from this table's own relation list instead. A plain
  // reference picks its own direction, and the pair may be listed in both.
  if (!relationMeta.forward && relationMeta.meta.junction !== undefined) {
    relationMeta = { meta: relationMeta.meta, forward: relationMeta.meta.role !== 'inverse' };
  }
  if (!childTable) {
    // Not a table: the embed stands for the relation's target.
    const embedded = schema.table(relationMeta.meta.targetTable);
    if (!embedded) throw AnygrestError.notFound(relation.table);
    return embedRelation(
      database,
      schema,
      parentTable,
      parents,
      { ...relation, table: embedded.name },
      constraints,
      { target, liftOwner, owners },
    );
  }
  if (!childTable) throw AnygrestError.notFound(relation.table, schema.schema);

  // A computed relation is joined onto the parent's own query, not read as a
  // query of its own (`readEntity` and `readRows` fold its columns back). A
  // computed embed nested inside another embed is likewise read by the parent
  // level's own query, which resolves it as a sibling of its parent embed, so
  // it contributes no child rows here (`Plan.hs` `getJoinSelect`).
  if (relationMeta.computed) return null;

  // Forward relation (many-to-one): parent.fk -> child.pk
  // Reverse relation (one-to-many): parent.pk <- child.fk
  const isForward = relationMeta.forward;
  const meta = relationMeta.meta;
  // The row is read from the parent's side already: `sourceColumn` is the
  // parent's key and `targetColumn` the child's (`addInverseRels` swaps the two
  // for the inverse reading), so the direction only decides the shape.
  const parentKey = meta.sourceColumn;
  // The child's side of the key, as its own column (the parent's fk column is
  // usually the child's pk name; a self-relationship reuses the fk's name).
  const childColumn = meta.targetColumn;
  const childKey = childColumn;
  // `!one` / `!many` win over the inferred direction (PostgREST lets a request
  // force the shape of the embed). A self reference has both sides on the same
  // table, so its side comes from the resolved direction, which reads the
  // written name (`SchemaCache.reference`).
  // `Plan.hs` `relIsToOne`: the row the written name selected decides the shape
  // -- one it starts from is a many-to-one, the inverse `addInverseRels` derives
  // is a one-to-many -- whatever the key's uniqueness says (a self reference's
  // key is not unique, so both readings come from one key).
  let isSingle =
    relation.cardinality !== undefined
      ? relation.cardinality === 'one'
      : // `relIsToOne` of `Relationship.hs:115-120` names `M2O` and `O2O` and
        // nothing else, so a many-to-many pair is never one row: a junction is
        // listed from either end and neither reading makes it to-one, which is
        // why the direction cannot stand in for the cardinality here.
        meta.junction !== undefined
        ? false
        : isForward || meta.cardinality === 'one';
  const isSingleRow = isSingle && !emptyEmbed;
  if (parents.length === 0) return null;

  // An empty embed keeps its `!inner` join, which is a join on the relation's
  // own columns and does not depend on the embed being read as one row or many.
  const isSpread = relation.spread === true;
  const parentValues = uniqueValues(parents, parentKey);
  if (parentValues.length === 0) {
    for (const parent of parents) setOwn(parent, relation.alias, isSingle ? null : []);
    return null;
  }

  const knex = database.knex;
  const keys = childTable.columns.map((column) => column.name);
  // A spread collects its rows by the parent's own column, so that column is
  // projected under its own name instead of the child key's name it would
  // otherwise be merged into. A star keeps it: `parent(*)` on `family_tree`
  // writes the key's column, which renders as the embed's own value (an
  // explicit `null` when the join matched no row).
  const starSelect = relation.children.some((node) => node.kind === 'column' && node.column === '*');
  const childHiddenKeys = starSelect ? [] : [childKey, parentKey].filter((key) => keys.includes(key));

  // A filter written against the spread's own name (`processes=is.null`) is
  // not a condition on the related rows: it decides the parent by whether it
  // has any, and is applied when the spread lifts its values.
  const childFilters =
    relation.spread === true
      ? withoutOwnName(constraints.embeddedFilters.get(relation.alias) ?? null, relation.alias)
      : (constraints.embeddedFilters.get(relation.alias) ?? null);

  // As the inner half of a many-to-many embed (`embedJunction`), the related
  // rows have to match the embed's filters: PostgREST joins the junction and
  // the related table in one query, so a filtered-out related row also drops
  // the junction row it came from.
  const junctionFilter = constraints.junctionFilters?.get(relation.alias) ?? null;

  /*
   * An aggregate embed (`comments(count)`) is a grouped query in PostgREST: the
   * child is counted per parent and the result is always an array of one row.
   * Rows are not fetched at all, so controls that would need them (`order`)
   * map to the `GROUP BY` error PostgREST produces for the same query.
   */
  const aggregates = splitAggregates(relation.children);
  // A to-one spread nested here aggregates this embed even though the embed
  // itself names no aggregate (`Plan.hs` `hoistSpreadAggFunctions`).
  const nestedAggregate = relation.children.some(
    (node) => node.kind === 'relation' && node.spread === true && node.children.some(hasAggregateDeep),
  );
  if ((aggregates.counts.length > 0 || nestedAggregate) && !constraints.dbAggregates) {
    throw new AnygrestError(400, 'PGRST123', 'Use of aggregate functions is not allowed');
  }
  if (aggregates.counts.length > 0 || nestedAggregate) {
    // The grouped embed keeps the plain columns as group keys beside its
    // aggregates (`Query/SqlFragment.hs` `pgFmtGroup`).
    const aggregateItems = relation.children.filter(
      (node) => node.kind === 'relation' || (node.kind === 'column' && !node.column.includes('*')),
    );
    await embedCounts(
      database,
      schema,
      childTable,
      parents,
      relation,
      aggregateItems,
      childKey,
      parentKey,
      isSingle,
      childFilters,
      constraints,
    );
    return null;
  }

  // Child filters and orders are applied to the same builder the select list is
  // built from, so columns they reference (e.g. `comments.body=eq.x` or
  // `order=created_at`) stay available when shaping rows.
  // A composite junction key joins on every one of its columns (`Plan.hs`
  // `getJoinConditions`). A many-to-many pair carries the relation's whole join
  // condition, source side first, so each direction joins on the side its
  // parent table stands on; a plain foreign key carries its own column pairs,
  // which is what a junction's inner embed joins the related row on.
  const junctionPairs = meta.junction
    ? isForward
      ? meta.junction.sourcePairs
      : meta.junction.targetPairs
    : meta.sourceTable === meta.targetTable
      ? // A self reference pairs the parent's key with the child's, and the
        // child read here is the parent's own table.
        (meta.columns ?? []).map((pair) => (isForward ? pair : { column: pair.foreignColumn, foreignColumn: pair.column }))
      : (meta.columns ?? []);
  // A key of more than one column joins on all of them: `sourcePairs` holds a
  // many-to-many pair's whole join condition on one side and a junction's
  // inner embed keeps the related table's own key, so the side this table
  // stands on is the one to join by (`Plan.hs` `getJoinConditions`).
  const compositeKeys = junctionPairs.length > 1 ? junctionPairs : null;
  // A composite key joins on every column of the pair, so the values it reads
  // are the parent's own columns: `column` for a plain foreign key (the source
  // side), and the side of the pair this table stands on for a many-to-many
  // pair, whose `foreignColumn` is the junction's column of the far table.
  // A composite key joins on every column of the pair. A `columns` pair is
  // `{ column: source side, foreignColumn: target side }`, and a many-to-many
  // pair holds the relation's whole join condition, source side first. A
  // many-to-many pair's `foreignColumn` is the junction's column of the far
  // table, so it is the child's there.
  const forwardSide = isForward;
  const compositeParentColumns =
    compositeKeys === null
      ? null
      : compositeKeys.map((pair) => {
          if (meta.junction) return forwardSide ? pair.foreignColumn : pair.column;
          // `addInverseRels` has already swapped a key's endpoints, so `column`
          // is this table's side whichever direction the row is read in. A self
          // reference's pairs are swapped again above, which points them the same
          // way, so applying the direction here would undo one swap too many.
          return pair.column;
        });
  const compositeChildColumns =
    compositeKeys === null
      ? null
      : compositeKeys.map((pair) => {
          if (meta.junction) return forwardSide ? pair.column : pair.foreignColumn;
          return pair.foreignColumn;
        });
  const compositeValues =
    compositeParentColumns === null
      ? null
      : parents.filter((row) =>
          compositeParentColumns.every(
            (column) => rowValue(row, column) !== null && rowValue(row, column) !== undefined,
          ),
        );
  // A star decides what is *rendered*, never what is *projected*: the join
  // reads its key from the child query, so every column of a composite key has
  // to be selected even under `(*)`. Hiding is a separate question -- a `(*)`
  // shows the whole row, so its key columns stay visible, while an explicit
  // select lists only what was asked for and the join keys stay hidden.
  const compositeHiddenKeys = starSelect ? [] : (compositeChildColumns ?? []);
  const compositeRequiredKeys = compositeChildColumns ?? [];
  const childHidden = [
    ...childHiddenKeys,
    ...requiredJoinKeys(schema, childTable, relation.children),
    ...requiredFilterKeys(childTable, childFilters, keys, relation.children),
    ...requiredOrderKeys(childTable, relation.orders, keys, relation.children),
    ...compositeHiddenKeys,
  ];
  // The window's partition key is the child's foreign key: it must be in this
  // level's output (hidden again by `hidden`), and it is the only column added.
  const childRequired = [...new Set([...childHidden, ...compositeRequiredKeys])];
  if (!childRequired.includes(childKey)) childRequired.push(childKey);
  // A per-parent window orders by the embed's own order; an unordered embed is
  // paged in the child's key order so the result is deterministic. An order that
  // leaves ties open settles them on the child's own key, as `orderByPK`
  // (`Query.hs:123`) does for a whole read: `tasks.order=projects(id).desc`
  // lists each project's tasks in id order. The child's side of the join cannot
  // do that -- it holds the same value in every row of one parent -- so an
  // embed reads the engine's arbitrary order for its ties
  // (`SpreadQueriesSpec.hs`, "orders all the resulting arrays according to the
  // related ordering columns in the spread relationship", which lists two costs
  // of 40.00 in key order).
  const childOrders = relation.orders.length > 0 ? [...relation.orders] : [{ column: childKey, ascending: true }];
  if (relation.orders.length > 0) {
    const keys = childTable.primaryKey.length > 0 ? childTable.primaryKey : [childKey];
    for (const name of keys) {
      if (childOrders.some((order) => order.foreignTable === undefined && order.column === name)) continue;
      childOrders.push({ column: name, ascending: true });
    }
  }
  // An empty embed renders no key; only its `!inner` join can still drop a parent.
  if (emptyEmbed) {
    // An embed with no own column renders no key: it contributes no select item
    // (`Plan.hs:735-748`). Its `!inner` join still decides which parents come
    // back, because the join is part of PostgREST's SQL: the kept rows are
    // reported as survivors and the key they would have carried is dropped here
    // (`QuerySpec.hs:1651-1700`, `QueryBuilder.hs:85-86,114,128-129`).
    const kept = new Set<Record<string, unknown>>(parents);
    if (relation.joinType === 'inner') {
      // The join's child side is `childColumn` when the child has it; otherwise
      // the two sides are the same column (a self-relationship reuses the fk's
      // name), and the parent's key doubles as the child's.
      const childSide = keys.includes(childColumn) ? childColumn : parentKey;
      const surviving = await innerSurvivors(
        database,
        schema,
        childTable,
        parents,
        relation,
        childSide,
        parentKey,
        childFilters,
        isSingleRow,
      );
      for (const parent of parents) {
        if (!(surviving ?? new Set<string>()).has(String(rowValue(parent, parentKey)))) kept.delete(parent);
      }
    }
    for (const parent of parents) deleteOwn(parent, relation.alias);
    // Only an `!inner` empty embed can narrow its parents; a `left` one keeps
    // them all, so it reports no survivors and stays out of the payload filter.
    return relation.joinType === 'inner' ? kept : null;
  }

  // A spread's `(*)` is every column of the *child* table, which is the same
  // expansion `buildSelectList` gives a top-level `*`. It is spelled out once
  // here so the whole embed — the SQL it reads, the row it shapes and the
  // names it lifts — sees the same columns.
  if (relation.spread === true && hasSpreadStar(relation)) {
    relation.children = spreadStar(relation, childTable);
  }
  const childSelect = relation.children;
  // An order written against an embed of *this* embed (`tasks(projects(id))`)
  // sorts the child rows by the related row's column, the same correlated read
  // a top-level related order uses (`relationOrders`, `relatedOrderJoin`).
  const childRelated = new Map<string, { from: string; child: TableMeta }>();
  for (const [alias, source] of relation.related ?? []) {
    childRelated.set(alias, source as { from: string; child: TableMeta });
  }
  for (const { relation: nested } of relationOrders(schema, childTable, childSelect, childOrders)) {
    if (!childRelated.has(nested.alias)) childRelated.set(nested.alias, relatedOrderJoin(schema, childTable, nested));
  }
  const childQuery = knex(childTable.name).select(
    buildSelectList(childTable, childSelect, knex, undefined, childRequired, false, columnFormatter(schema), database.dialect),
  );
  // A computed relationship nested in this embed belongs to the child's own
  // query: PostgREST reads it from the child `ReadPlan`'s forest, joined to the
  // child row (`Plan.hs` `addRels`, `QueryBuilder.hs` `getJoin`). It is joined
  // here under the child table's alias so the call takes the child's row.
  const childComputed: ComputedJoin[] = [];
  for (const node of childSelect) {
    if (node.kind !== 'relation') continue;
    const join = computedEmbed(schema, childTable, node, database);
    if (join) childComputed.push(join);
  }
  if (childComputed.length > 0) {
    // The row the call reads is the child's, qualified by the child table name.
    childQuery.select(
      ...childComputed.map((join) => knex.raw('??.?? AS ??', [joinJoinAlias(join), 'anygrest_value', computedColumnAlias(join)])),
    );
    for (const join of childComputed) {
      childQuery.joinRaw(`LEFT JOIN ${join.from(childTable.name, join.filters ?? null)} AS ${quoteIdentifier(joinJoinAlias(join))} ON TRUE`);
    }
  }
  // Every join filters the related rows in its own query, as PostgREST's
  // `LEFT JOIN … ON` does (`QueryBuilder.hs:85-129`): the engine compares the
  // column in its own type, never a re-parsed copy of the row.
  applyFilters(childQuery, childFilters, {
    ...tableFilterOptions(database, childTable, schema),
    // A child's own whole-embed test (`child_entities.grandchild_entities=…`)
    // reads the grandchild's rows (`Plan.hs:1026-1041`).
    embedNull: (node) => embedNullSql(database, schema, childTable, childSelect, constraints, node),
  });
  // SQL Server rejects an `IN` list nested in a grouped WHERE, so the join is an
  // OR list (what PostgREST emits). Values are pushed one by one: `flatMap` over
  // Knex bindings collapses a single row into a bare value.
  const joinBindings: Array<string | number | boolean> = [];
  const joinTerms: string[] = [];
  for (const parent of compositeKeys ? (compositeValues ?? []) : parentValues) {
    if (compositeKeys) {
      const row = parent as Record<string, unknown>;
      const terms = compositeKeys.map(
        (_pair, index) =>
          ['?? = ?', compositeChildColumns![index]!, rowValue(row, compositeParentColumns![index]!) as string | number | boolean] as const,
      );
      joinTerms.push(`(${terms.map((term) => term[0]).join(' and ')})`);
      for (const term of terms) joinBindings.push(term[1], term[2]);
      continue;
    }
    const leaf = Array.isArray(parent) ? parent[parent.length - 1] : parent;
    joinBindings.push(childKey, leaf as string | number | boolean);
    joinTerms.push('?? = ?');
  }
  if (joinTerms.length === 0) {
    for (const parent of parents) setOwn(parent, relation.alias, isSingle ? null : []);
    return null;
  }
  childQuery.whereRaw(`(${joinTerms.join(' or ')})`, joinBindings);
  // `limit` / `offset` of an embed apply to each parent, not to the whole child
  // set: a global `LIMIT` gives the first parent `n` children and the rest a
  // truncated or empty list. The range becomes a `row_number()` window
  // partitioned by the child's foreign key (supported by every engine anygrest
  // targets, SQLite 3.25+ included).
  // Knex quotes an identifier binding as one name and re-splits it on commas, so
  // each `order by` term is an identifier (direction and nulls order are SQL).
  const rank = knex.raw('row_number() over (partition by ?? order by ??) as ??', [
    childKey,
    windowTerms(knex, childOrders, childKey, database.dialect),
    WINDOW_RANK,
  ] as unknown as string[]);
  const fetchLimit = resolveLimit(relation.limit, constraints.maxRows);
  const offset = relation.offset ?? 0;
  const wins = relation.limit !== undefined || relation.offset !== undefined;
  // `comments.limit=0` selects no child (PostgREST returns empty arrays).
  let children: Record<string, unknown>[] = [];
  if (relation.limit !== 0) {
    children = (await fetchChildren(
      database,
      childTable,
      childQuery,
      rank,
      wins ? { limit: fetchLimit, offset } : null,
      childOrders,
      childRelated,
    )) as Record<string, unknown>[];
  }
  foldKeys(children);
  for (const join of childComputed) foldComputedJoin(join, children);
  const hidden = new Set(childHidden);
  for (const child of children) deleteOwn(child, WINDOW_RANK);
  // The junction filter still runs in memory, so it must compare the domain's
  // text form, as a SQL filter on the same column does (`Plan.hs`
  // `withTextParse`): formatters and parsers are not inverses upstream, so
  // `label_color=neq.000100` matches a NULL label_color (three-valued logic)
  // while its formatted `""` does not.
  if (junctionFilter) {
    for (const condition of filterConditions(resolve(junctionFilter))) {
      const stored = childTable.columns.find((column) => column.name === condition.column);
      const parser = stored ? schema.textParser(stored) : null;
      if (parser) condition.textParsed = true;
    }
  }

  // As the inner half of a many-to-many embed, a related row the filters
  // excluded takes its junction row with it (PostgREST's single join).
  if (junctionFilter) {
    const columns = new Set(childTable.columns.map((column) => column.name));
    const filters = filterForEntity(resolve(junctionFilter), columns) ?? junctionFilter;
    children = children.filter((child) => matchesFilter(child, filters));
  }

  // Resolve deeper embeds before stitching this level. Join keys that are not
  // part of the output are still present at this point.
  const nested = relation.children.filter((node): node is RelationNode => node.kind === 'relation');
  // An empty `!inner` embed nested below this one renders no key, so its join
  // is returned instead: a child row it did not match leaves this level out.
  // Rows are shaped before the embeds below are resolved: a spread nested here
  // is lifted onto the very object this level renders for its child.
  const shapeSerialize = rowSerializer(
    database.dialect,
    childTable,
    projectedTypes(childTable, relation.children),
  );
  const shaped = new Map<Record<string, unknown>, Record<string, unknown>>();
  for (const child of children) {
    const copy = shapeSelectOrder(
      // A spread keeps the join key visible: it groups its rows by it afterwards.
      shapeRow(child, relation, childKey, isSpread ? new Set<string>() : hidden),
      relation.children,
    );

    shapeSerialize(copy);
    // The embeds were only sketched onto the row here; they are stitched once
    // read, so put each key where the request wrote it (`getJoin` emits the
    // joins in `relSelect` order, which is the request's).
    for (const nestedRelation of relation.children) {
      if (nestedRelation.kind !== 'relation') continue;
      // A spread renders no key at all: it answers the names it lifts, so the
      // placeholder key is dropped. A plain embed resolves the spread onto each
      // of the rows it renders, so its own key stays.
      if (nestedRelation.spread === true) {
        if (!(nestedRelation.alias in copy)) continue;
        deleteOwn(copy, nestedRelation.alias);
        continue;
      }
      reorderKey(copy, nestedRelation.alias, relation.children);
    }
    shaped.set(child, copy);
  }
  const nestedSurvivors = new Map<string, Set<Record<string, unknown>>>();
  // The values each nested spread lifted, per child row and per key it keeps.
  // A spread nested here lifts onto the row being shaped for its own child, so
  // it is resolved one child at a time rather than over the whole level.
  const lifted = nested.filter((node) => node.spread === true);
  const plainNested = nested.filter((node) => node.spread !== true);
  if (nested.length > 0 && children.length > 0) {
    const matched = await Promise.all(
      plainNested.map(async (nestedRelation) => {
        const survivors = await embedRelation(
          database,
          schema,
          childTable,
          children,
          nestedRelation,
          constraints,
        );
        return [nestedRelation.alias, survivors] as const;
      }),
    );
    for (const [alias, survivors] of matched) if (survivors) nestedSurvivors.set(alias, survivors);
    if (lifted.length > 0) {
      const perChild = await Promise.all(
        children.map(async (child) => {
          const results = await Promise.all(
            lifted.map(async (nestedRelation) => {
              const survivors = await embedRelation(
                database,
                schema,
                childTable,
                [child],
                nestedRelation,
                constraints,
                { liftOwner: child },
              );
              return [nestedRelation.alias, survivors] as const;
            }),
          );
          return results;
        }),
      );
      for (const results of perChild) {
        for (const [alias, survivors] of results) if (survivors) nestedSurvivors.set(alias, survivors);
      }
    }
  }

  // A spread nested here contributes no key of its own: its lifted names were
  // written onto `parent` already, beside this embed's own key.
  const nestedAliases = new Set(plainNested.map((node) => node.alias));
  // A nested embed that selects nothing renders no key inside its parent:
  // `tasks(projects(clients()))` renders every task as `{}` because both embeds
  // below it are empty joins (`Plan.hs:735-748`).
  const retained = new Set(retainedEmbeds(relation));
  // A composite junction key stitches the parent on every column of the pair;
  // a plain relation groups by its single key. The parent's own side of the pair
  // is fetched only for the join, so it stays hidden unless it was requested.
  const stitchKeys = compositeChildColumns;  // A spread reads one parent at a time, so its rows are keyed by the parent's
  // own side of the join; every other embed groups by its child's foreign key.
  const grouped = isSpread
    ? groupByRows(children, parentKey, childKey)
    : compositeKeys
        ? groupByRows(children, stitchKeys!)
        : groupByRows(children, parentKey, childKey);
  // A `(*)` embed is an expanded select of the child table (`Plan.hs`
  // `expandStars`), so the child's own values become their JSON form under the
  // same serializer a top-level read uses: `id` is an int8 and stays the JSON
  // number `3` instead of the driver's `"3"`. It runs before the in-memory
  // filters above, which compare the domain's text form.
  // An explicit select decides each output name's type (`id::text` is text); a
  // `*` there is expanded to the child's columns, which `shapeRow` keeps under
  // their own names, so `projectedTypes` describes the row it walks.
  const keepsChildren = (child: Record<string, unknown>): boolean =>
    [...nestedSurvivors.values()].every((survivors) => survivors.has(child));
  // Prune the embed keys a branch of empty embeds renders no value for: such a
  // branch contributes no select item upstream, so it never reaches the
  // response, however deep it sits (`Plan.hs:735-748`, `QueryBuilder.hs:85-86`).
  for (const row of shaped.values()) {
    for (const nestedRelation of nested) {
      if (nestedRelation.spread === true || retained.has(nestedRelation.alias)) continue;
      deleteOwn(row, nestedRelation.alias);
    }
  }
  // Every embed below reports the child rows its `!inner` join kept
  // (`nestedSurvivors`); a row outside any of those sets did not survive a join
  // this level holds and is not a row of this embed (`QueryBuilder.hs:85-129`
  // renders the nested joins inside this level's correlated subquery).
  // The rows were shaped before their embeds were resolved, so the keys those
  // embeds wrote are stitched on now. A spread nested here renders no key of its
  // own: the values it answered are written under their own names, and a plain
  // embed it holds keeps its own key.
  for (const child of children) {
    const copy = shaped.get(child);
    if (!copy) continue;
    // A nested spread answered one value per name for this row -- its own
    // through a to-one relation, its list through a to-many one -- so the level
    // that lifts these names needs only to collect the rows it read.
    const lift = constraints.lifted?.get(child);
    if (lift) for (const [name, value] of lift.values) setOwn(copy, name, value);
    // A nested spread renders no key of its own, so it is not stitched: the
    // child row still holds the raw column the lifted names were read from.
    for (const alias of nestedAliases) if (alias in child) setOwn(copy, alias, child[alias]);
  }
  // The names this level lifts onto its parent: the columns and nested spreads a
  // spread answers, and the keys of the plain embeds it holds, which render on
  // the same row (`...processes(process:name, process_costs(cost))` answers a
  // `process_costs` array, `SpreadQueriesSpec.hs`).
  const spreadColumns = isSpread ? spreadNames(relation) : [];
  const presence = isSpread ? spreadPresence(constraints, relation) : () => true;
  // A row is lifted onto once: two rows may share a join key.
  const claimed = new Set<Record<string, unknown>>();
  // The parents a spread that narrows them answers none of: a `!inner` spread
  // (or a filter on its own name) drops a parent without a related row rather
  // than lifting an empty list into it.
  const dropped = owners ? new Set<Record<string, unknown>>() : null;
  // The parents this embed's own `!inner` join keeps: their row is where the
  // join condition PostgREST conjoins into the enclosing read's `WHERE` lands
  // (`QueryBuilder.hs:49-62,105-129`).
  const keptParents = new Set<Record<string, unknown>>();
  for (const parent of parents) {
    const key = stitchKeys
      ? JSON.stringify(compositeParentColumns!.map((column) => rowValue(parent, column)))
      : String(rowValue(parent, parentKey));
    if (isSpread) {
      // A call made for one child reads that child's rows alone, not the level's.
      const pool = children.filter((child) => rowValue(child, childKey) === rowValue(parent, parentKey));
      // A filter on the spread's own name decides the parent by its row count,
      // and a `!inner` spread keeps only the parent that has a related row
      // (`SpreadQueriesSpec.hs`, "works with inner joins or not.is.null filters").
      const keepsParent = presence(pool.length) && (relation.joinType !== 'inner' || pool.length > 0);
      // The spread's own `order` decides the order of every array it lifts
      // (`SpreadQueriesSpec.hs`, "orders all the resulting arrays according to
      // the spread relationship ordering columns").
      const ordered = orderBy(
        pool.filter(keepsChildren),
        relation.orders ?? [],
        (column) => column,
      );
      // Each row answers one value per lifted name: its own through a to-one
      // relation, its list through a to-many one. Collecting the rows is all the
      // level above has to do, which is what answers a nested spread as one flat
      // array rather than one array per layer.
      const rows = ordered.map((child) => shaped.get(child) ?? {});
      const answer = (name: string): unknown =>
        isSingle ? (rows[0]?.[name] ?? null) : rows.map((row) => row[name] ?? null);
      if (liftOwner) {
        // A call made for one child hands the values it read to the enclosing
        // level, which folds them into the row it renders for that child.
        (constraints.lifted ??= new Map()).set(liftOwner, {
          values: new Map(spreadColumns.map((name) => [name, answer(name)])),
        });
      } else if (!keepsParent) {
        // A spread that narrows its parents answers nothing for this one: were
        // the names lifted anyway, the row would keep its own column of one.
        dropped?.add(parent);
      } else if (target) {
        // A spread directly inside a to-one embed lifts what it read onto the
        // object that embed renders.
        for (const name of spreadColumns) setOwn(target, name, answer(name));
      } else if (owners) {
        // A top-level spread writes into the row this read was asked for.
        const owner = owners.find(
          (candidate) =>
            !claimed.has(candidate) &&
            String(rowValue(candidate, parentKey)) === String(rowValue(parent, parentKey)),
        );
        if (!owner) continue;
        claimed.add(owner);
        for (const name of spreadColumns) setOwn(owner, name, answer(name));
      } else {
        for (const name of spreadColumns) setOwn(parent, name, answer(name));
      }
      continue;
    }
    const matches = grouped.get(key) ?? [];
    // A nested `!inner` that matched nothing leaves its row out of this embed,
    // the embed staying without it (`QueryBuilder.hs:105-129` `getJoin`): a
    // to-one parent answers `null` where the row would have been, a to-many one
    // lists only the rows that matched.
    const kept = matches.filter(keepsChildren);
    if (isSingle) {
      setOwn(parent, relation.alias, kept[0] ? (shaped.get(kept[0]) ?? null) : null);
    } else {
      setOwn(parent, relation.alias, kept.map((match) => shaped.get(match) ?? {}));
    }
    if (kept.length > 0) keptParents.add(parent);
  }
  if (dropped && dropped.size > 0) return new Set(parents.filter((parent) => !dropped.has(parent)));
  // The embed's `!inner` join is a condition on its parents: a parent with no
  // surviving row is not a row of the level above (`QueryBuilder.hs:105-129`,
  // `JOIN LATERAL ... ON <alias> IS NOT NULL`).
  return relation.joinType === 'inner' ? keptParents : null;
}

/**
 * Refuses a computed relationship on a dialect that cannot express it. The
 * lateral call `schema.fn(parent)` that embeds it (`QueryBuilder.hs:315`) has no
 * equivalent elsewhere, so the embed is reported rather than silently dropped.
 */
function unsupportedComputedRelation(dialect: string): AnygrestError {
  return new AnygrestError(
    400,
    'PGRST200',
    `Computed relationships are not supported by the ${dialect} dialect`,
    'A computed relationship calls its function with the parent row through a LATERAL join, which only PostgreSQL provides.',
  );
}

/**
 * A computed embed to join onto a level's own query (see `computedEmbed`): the
 * lateral call, the columns the level has to select for it, and the rows the
 * call returned once the level's query ran.
 */
export interface ComputedJoin {
  /** The embed node of this level that reads the call. */
  relation: RelationNode;
  /** The function's result type: the embed reads its columns. */
  child: TableMeta;
  /** `true` for a single row (`ROWS 1` / a non-`SETOF` result). */
  single: boolean;
  /** The lateral call, reading the level's row as its argument. */
  call: (fromAlias: string) => string;
  /** The bindings the join's rendering produced, in the order they appear. */
  havingBindings: () => unknown[];
  /** The embed's filters, as the shaped constraint map or the select holds them. */
  filters?: FilterNode | null;
  /** The join expression: the call as a subquery named by the result type. */
  from: (fromAlias: string, active?: FilterNode | null) => string;
}

/**
 * A computed relationship an entity read embeds.
 *
 * PostgREST joins it with the parent's own query: `LEFT JOIN LATERAL (<fn
 * call>)` (`QueryBuilder.hs:315` `fromQi relFunction <> "(" <> pgFmtIdent
 * relTableAlias <> "::" <> fromQi relTable <> ")"`, rendered by `getJoin` of
 * `QueryBuilder.hs`), so a read of this level selects the call's `SELECT *`
 * beside its own columns and folds them back afterwards.
 */
export function computedEmbed(
  schema: SchemaCache,
  parentTable: TableMeta,
  relation: RelationNode,
  database?: DatabaseClient,
  computedFilters?: FilterNode | null,
): ComputedJoin | undefined {
  // An embed whose name is a table of its own is that table's rows, unless the
  // cache resolved it to a function before (`reference()` puts the computed
  // relationships first). A name of neither kind is reported as a missing
  // relation further down (`Plan.hs` `findRel`), so only a resolved function
  // is read here.
  const computed = computedRelationOf(schema, parentTable, relation);
  if (!computed) return undefined;
  const child = schema.table(computed.targetTable);
  if (!child) throw AnygrestError.notFound(computed.targetTable);
  // The parent row is handed to the call as a row of its own type: by the name
  // the level is read under (`QueryBuilder.hs:315`,
  // `fromQi relFunction <> "(" <> pgFmtIdent relTableAlias <> "::" <> fromQi relTable <> ")"`).
  // Naming the type is what tells a name shared by several functions which
  // overload to take (`#2963`).
  const rowType = `${quoteIdentifier(computed.sourceSchema ?? schema.schema)}.${quoteIdentifier(parentTable.name)}`;
  // The row the call takes. A level read from a table names its own row; a
  // routine's result is the derived table's row, cast to the return type
  // (`anygrest_rpc::test.items`, the cast `QueryBuilder.hs:312-315` writes for
  // the same reason) — its columns carry no type of their own.
  const derivedRow = parentTable.name.includes('::');
  const call = (fromAlias: string): string => {
    const fn = `${quoteIdentifier(computed.functionSchema ?? schema.schema)}.${quoteIdentifier(computedFunctionName(computed.function))}`;
    if (derivedRow) {
      const cast = `cast(${quoteIdentifier(fromAlias)} as ${rowType})`;
      return computed.overloaded ? `${fn}(${cast})` : `${fn}(${cast})`;
    }
    const row = `ROW(${parentTable.columns
      .map((column) => `${quoteIdentifier(fromAlias)}.${quoteIdentifier(column.name)}`)
      .join(', ')})::${quoteIdentifier(computed.sourceSchema ?? schema.schema)}.${quoteIdentifier(parentTable.name)}`;
    // A function whose name is unambiguous takes the level's row as it stands:
    // the row is written plain, quoted only when it has to be.
    // A name shared with another function of the schema is ambiguous unless the
    // row's type is written out (`#2963`, `QueryBuilder.hs:312-315`).
    const shared = [...schema.functions.values()].some(
      (list) => list.filter((routine) => relationName(routine.name) === computedName(computed)).length > 1,
    );
    if (computed.overloaded || shared) return `${fn}(${row})`;
    return `${fn}(${quoteQualifier(fromAlias)})`;
  };
  const single = relation.cardinality !== undefined ? relation.cardinality === 'one' : computed.single;
  // A filter on the embed keeps the parents whose block of rows holds one it
  // matches, and narrows the block to those rows. It is written against the
  // call (`<embed>.<column>`), which `Plan.hs` matches to the relation the
  // function reads, so it is rendered here over the call's own scan
  // (`QueryBuilder.hs` `getJoin`).
  const havingBindings: unknown[] = [];
  // The filters are read on every render rather than captured: a computed
  // embed is built once while the select is shaped and again when the read
  // resolves its filters, so a captured list would be the earlier one.
  const filters = relation.filters ?? computedFilters ?? null;
  return {
    relation,
    child,
    single,
    call,
    filters,
    havingBindings: () => havingBindings,
    // What the join hands back is the embed's own JSON: a row object for a
    // to-one relationship, an array of rows for a to-many one. A to-many
    // result is tagged with its source row's `ctid` too, so a level with
    // several parent rows can tell the blocks apart
    // (`QueryBuilder.hs:85-129` `getJoinSelects`).
    // `active` is the filter list the level resolved, which the shaped
    // constraint map may know and this construction did not.
    from: (fromAlias, active = filters) => {
      // The filter narrows the call itself: a `WHERE` on a function scan can
      // name its own alias, while the join's `ON` below cannot name the
      // relation it joins.
      const filtered = (alias: string): string => {
      const own = active;
        const condition =
          own && database ? filterSqlFor(alias, own, schema, database, child) : { sql: '', bindings: [] };
        if (condition.sql === '') return `${call(fromAlias)} AS ${quoteIdentifier(alias)}`;
        // The condition's values are inlined: the whole lateral is written as one
        // raw join, which cannot carry this statement's placeholders
        // (`inlineBindings`).
        return `(SELECT * FROM ${call(fromAlias)} AS ${quoteIdentifier(alias)} WHERE ${fillPlaceholders(condition.sql, condition.bindings)}) AS ${quoteIdentifier(alias)}`;
      };
      // The row the call returns is a read of the function's result type, so its
      // columns carry the table's data representations (`pgFmtTableCoerce`,
      // `Query/SqlFragment.hs:298-301`). Building the JSON from the formatted
      // columns is what makes a presentation function apply to a computed
      // relationship (`ComputedRelsSpec.hs`, "applies data representations to
      // response"); `to_jsonb` on the bare row would hand back the stored value.
      const rowJson = computedRowJson(schema, child);
      // A to-one result is one row: its row object is the embed's value.
      if (single) return `LATERAL (SELECT ${rowJson} AS anygrest_value FROM ${filtered('anygrest_cr')} LIMIT 1)`;
      // A to-many result is aggregated per parent. The call is already
      // correlated (`LATERAL`), so its scan is aggregated as it stands, and an
      // empty result is `[]` rather than a row of `NULL`s.
      return `LATERAL (SELECT ${computedAggregate(rowJson)} AS anygrest_value FROM ${filtered('anygrest_cr')})`;
    },
  };
}

/**
 * The name a level's own columns must be qualified with: a query carrying a
 * computed embed has the joined relation in scope beside the level, so leaving
 * them bare would be ambiguous (`select "name" … join … AS "designers"`).
 */
function joinQualifierOf(joined: boolean, levelAlias: string): string | undefined {
  return joined ? levelAlias : undefined;
}

/**
 * A rendered `WHERE` with its `$n` placeholders replaced by the values they
 * stand for. A lateral join is written whole (see `joinRaw`), so its condition
 * cannot carry the statement's own bindings: the values are written as
 * literals instead, which the engine reads exactly as a bound parameter.
 */
function fillPlaceholders(sql: string, bindings: readonly unknown[]): string {
  let next = 0;
  let out = '';
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    // Dollar-quoted strings (`$$...$$`) are copied whole.
    if (char === '$') {
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(index));
      if (tag) {
        const close = sql.indexOf(tag[0], index + tag[0].length);
        const end = close === -1 ? sql.length : close + tag[0].length;
        out += sql.slice(index, end);
        index = end;
        continue;
      }
    }
    // A quoted string or identifier is copied verbatim: a `?` inside it is data,
    // not a placeholder (`col->>'a?b'`).
    if (char === "'" || char === '"') {
      // A PostgreSQL `E'...'` escape string may hold a backslash-escaped quote.
      const escape = char === "'" && /(?:^|[^A-Za-z0-9_$])[eE]$/.test(sql.slice(0, index));
      let end = index + 1;
      while (end < sql.length) {
        if (escape && sql[end] === '\\') { end += 2; continue; }
        if (sql[end] === char) {
          if (sql[end + 1] === char) { end += 2; continue; }
          end += 1;
          break;
        }
        end += 1;
      }
      out += sql.slice(index, end);
      index = end;
      continue;
    }
    if (char === '?' && sql[index + 1] === '?') {
      // The JSON path `?` operator is not a placeholder.
      out += '??';
      index += 2;
      continue;
    }
    if (char === '?') {
      out += literalOf(bindings[next], `$${next + 1}`);
      next += 1;
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function inlineBindings(sql: string, bindings: readonly unknown[]): string {
  return sql.replace(/\$(\d+)/g, (match, index: string) => literalOf(bindings[Number(index) - 1], match));
}

/** A value as a PostgreSQL literal, falling back to the placeholder itself. */
function literalOf(value: unknown, placeholder: string): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  return placeholder;
}

/** One identifier, quoted: a computed relation's call names the schema too. */
function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * A reference to an identifier that need not be spelled: PostgreSQL keeps a
 * quoted name's case and hides its type from a call that takes the row, so a
 * plain name is written as it is.
 */
function quoteQualifier(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : quoteIdentifier(name);
}

/** The function name without its schema (`test.fn` is called as `fn` in `test`). */
function computedFunctionName(fn: string): string {
  return fn.slice(fn.lastIndexOf('.') + 1);
}

/** The dialects that can express a computed relationship (`LATERAL`, `ROW`). */
const COMPUTED_RELATION_DIALECTS: ReadonlySet<string> = new Set(['postgres', 'cockroachdb']);

/**
 * The private name the join hands a computed embed's JSON under. A shared
 * name is what a `SELECT *` of the level and its join would render once, so
 * the value is read here and put back under its own name when folding.
 */
/**
 * The name a computed join's lateral is joined under. It is not the result
 * table's name: a call may return the row type of the level it is embedded in
 * (a self-reference), and a `FROM` cannot name one table twice.
 */
export function joinJoinAlias(join: ComputedJoin): string {
  return `anygrest_join_${join.relation.alias}`;
}

/** The private alias a computed embed's JSON reaches the level under. */
export function computedColumnAlias(join: ComputedJoin): string {
  return `anygrest_cr_${join.relation.alias}`;
}

/**
 * One row of a computed relationship's result, as JSON with the result table's
 * data representations applied.
 *
 * `pgFmtTableCoerce` writes the formatter in front of the column for the level's
 * own select list (`Query/SqlFragment.hs:298-301`), and a computed relationship
 * is read as a whole `ReadPlan` of the result type (`QueryBuilder.hs` `getJoin`
 * -> `readPlanToQuery`), so the same formatter decides what the embed renders.
 * A column without one is handed over as it stands, through `to_jsonb`, which
 * is what the select list's bare projection gives the driver.
 */
function computedRowJson(schema: SchemaCache, table: TableMeta): string {
  const columns = table.columns.map((column) => {
    const formatter = columnFormatter(schema)(column);
    return `'${column.name.replace(/'/g, "''")}', ${formatter ? `${formatter}(anygrest_cr.${quoteIdentifier(column.name)})` : `to_jsonb(anygrest_cr.${quoteIdentifier(column.name)})`}`;
  });
  return `jsonb_build_object(${columns.join(', ')})`;
}

/** The to-many join's aggregate: the call's rows as one array per parent. */
function computedAggregate(rowJson: string): string {
  return `COALESCE(jsonb_agg(${rowJson}), '[]'::jsonb)`;
}

/** Drops the private aliases a computed join projected (`computedColumnAlias`). */
export function stripComputedColumns(joins: readonly ComputedJoin[], rows: Record<string, unknown>[]): void {
  if (joins.length === 0) return;
  for (const row of rows) {
    for (const join of joins) deleteOwn(row, computedColumnAlias(join));
  }
}

/**
 * The function an embed names, when it names one.
 *
 * A request may spell the function's name or the name of the relation it
 * returns, and the cache resolves both before any foreign key of the same
 * name (`reference()`), which is what makes `designers` a computed
 * relationship here although `designers` is also a table.
 */
export function computedRelationOf(
  schema: SchemaCache,
  parentTable: TableMeta,
  relation: RelationNode,
): ComputedRelationMeta | undefined {
  // A function reads the row type of its argument, which is the level's own
  // table: an embed written inside a plain embed is still called on that row
  // (`Plan.hs` `getJoinSelect`), so a name the level's own schema does not
  // resolve is looked up on the parent table the call takes.
  // A function is reached by its own name or by the name of the relation it
  // returns (`relF`, `Plan.hs:702-712`), and only when it takes this level's
  // row: `computed_projects` reads a `clients` row, so it is not embedded in
  // `projects` even though it returns `projects` rows.
  const name = relationName(relation.table);
  const own = schema
    .computedRelations(parentTable.name)
    .filter((entry) => computedName(entry) === name || entry.targetTable === name);
  const chosen =
    own.find((entry) => computedName(entry) === name) ??
    own.find((entry) => entry.targetTable === name && !hasPlainRelation(schema, parentTable, name));
  if (!chosen) {
    // A name the level's own relation list knows is reported by the plain
    // lookup below; a name it does not know is not a computed embed either.
    return undefined;
  }
  if (!COMPUTED_RELATION_DIALECTS.has(schema.dialect)) throw unsupportedComputedRelation(schema.dialect);
  return chosen;
}

function relationName(name: string): string {
  return name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
}

function computedName(relation: ComputedRelationMeta): string {
  return relationName(relation.function);
}

/** `true` when `name` is a foreign key of `parent`, in either direction. */
function hasPlainRelation(schema: SchemaCache, parent: TableMeta, name: string): boolean {
  return [...parent.forward, ...parent.reverse].some(
    (relation) => relation.junction === undefined && (relation.targetTable === name || relation.sourceTable === name),
  );
}

/**
 * Removes a level's own columns the request does not name. A level carrying a
 * computed join is read as `SELECT *` under its own name (the call needs the
 * row), so the row arrives with every column; the response keeps only what the
 * select lists — a spread `*` keeps them all — while an embed's keys stay
 * until the embeds have consumed them.
 */
export function stripUnrequested(rows: Record<string, unknown>[], select: SelectNode[]): void {
  stripUnrequestedLevel(rows, select);
}

/**
 * One level of `stripUnrequested`. A `*` in the select subsumes everything the
 * level reads, so such a row is kept whole and never walked: the columns it
 * carries are the ones the request asked for, wherever it appears in the tree.
 */
function stripUnrequestedLevel(rows: Record<string, unknown>[], select: SelectNode[]): void {
  const keep = new Set<string>();
  let all = false;
  for (const node of select) {
    // A `*` names every column of the level (`select=*,rel(*)`), exactly as an
    // empty select does.
    if (node.kind === 'column') {
      if (node.column === '*') all = true;
      else keep.add(shapeName(node));
    } else if (node.kind === 'relation') {
      // A spread renders no key of its own: the keys it answers here are the
      // names it lifts.
      for (const name of spreadOutputNames(node)) keep.add(name);
      if (hasSpreadStar(node)) all = true;
    }
  }
  if (all) return;
  for (const row of rows) {
    for (const name of Object.keys(row)) if (!keep.has(name)) deleteOwn(row, name);
    // An embed is stripped by its own items (`Plan.hs` `getJoinSelect`), so a
    // level read as `SELECT *` for a computed join keeps exactly what the
    // request named inside it.
    for (const node of select) {
      if (node.kind !== 'relation') continue;
      const held = row[node.alias];
      if (Array.isArray(held)) stripUnrequestedLevel(held as Record<string, unknown>[], node.children);
      else if (held !== null && typeof held === 'object') stripUnrequestedLevel([held as Record<string, unknown>], node.children);
    }
  }
}

/**
 * Folds a computed embed into the parent rows: one JSON object for a to-one
 * relationship, an array for a to-many one, and no key for an empty embed
 * (`QueryBuilder.hs:85-129` `getJoinSelects`, `Plan.hs:735-748`).
 *
 * The join is correlated (`LATERAL`), so the level's query carries one joined
 * value per parent row, in the level's own order, and a to-many join
 * aggregates the call's rows once per parent.
 */
/** `true` for an embed read through a computed call, which renders its own key. */
function retainedComputed(joins: readonly ComputedJoin[], relation: RelationNode): boolean {
  return joins.some((candidate) => candidate.relation === relation);
}

/**
 * A computed call's row as the embed's select writes it.
 *
 * The call is a `SELECT *` over its own result, so the row arrives with the
 * result's column names, not with the names the request gave them; a selected
 * item is therefore read from the column it names and written under the name
 * the request gave it. `shapeSelectOrder` cannot do that: it reads a row the
 * level's own query aliased.
 */
function shapeComputedRow(
  row: Record<string, unknown>,
  select: SelectNode[],
): Record<string, unknown> {
  if (select.length === 0 || select.some((node) => node.kind !== 'column' || node.column === '*')) {
    return row;
  }
  const ordered: Record<string, unknown> = {};
  for (const node of select) {
    if (node.kind !== 'column') continue;
    const name = node.alias || (node.aggregate ? node.aggregate : node.jsonPath ? jsonPathLastKey(node.jsonPath) : node.column);
    const source = node.alias && node.alias in row ? node.alias : node.column;
    if (!(source in row) || Object.hasOwn(ordered, name)) continue;
    defineSafeProperty(ordered, name, row[source]);
  }
  return ordered;
}

export function foldComputedJoin(join: ComputedJoin, parents: Record<string, unknown>[]): void {
  const relation = join.relation;
  // The level's query carries one joined value per parent row, in the level's
  // own order; its rows are the ones the query returned, so a row's block is
  // the one at its own position.
  const key = computedColumnAlias(join);
  // An empty embed renders no key, and its `!inner` join is what kept its
  // parents: the `LEFT JOIN` already decided that (`Plan.hs:735-748`).
  if (isEmptyEmbed(relation)) {
    for (const parent of parents) deleteOwn(parent, relation.alias);
    return;
  }
  // A spread renders no key of its own: each name it lifts answers this
  // parent's own value through a to-one call, its list through a to-many one
  // (`...computed_designers(designer_name:name)` answers `designer_name`,
  // `SpreadQueriesSpec.hs`).
  const spread = relation.spread === true ? spreadNames(relation) : null;
  parents.forEach((parent) => {
    const rows = computedJoinRows(join, parent[key]);
    if (rows.length === 0) {
      // A to-many embed of a parent the function answered nothing for renders
      // `[]` (`COALESCE(<alias>.<alias>, '[]')`); a to-one one renders no key.
      if (spread) for (const name of spread) setOwn(parent, name, []);
      else if (join.single) deleteOwn(parent, relation.alias);
      else setOwn(parent, relation.alias, []);
      return;
    }
    const shaped = rows.map((row) => shapeComputedRow(row, relation.children));
    if (spread) {
      for (const name of spread)
        setOwn(
          parent,
          name,
          join.single ? (shaped[0]?.[name] ?? null) : shaped.map((row) => row[name] ?? null),
        );
      return;
    }
    setOwn(parent, relation.alias, join.single ? (shaped[0] ?? null) : shaped);
  });
}

/**
 * Reads a computed embed that was written inside a plain embed.
 *
 * `Plan.hs` `getJoinSelect` resolves every embed of a level into one `SELECT`
 * over the level's `FROM`, so a computed relationship written inside a plain
 * embed is called on the level's own row. The level's query already returned
 * its own rows, though, so the blocks are read back here: the level's query is
 * matched by its primary key against the parents this read returned, and the
 * call is made on that row. A level read from a routine's result has no key to
 * match on, which is why such an embed is not resolved (a routine's rows carry
 * no identity of their own).
 */
/**
 * The rows one parent's block of a computed join contributed. A to-one join
 * hands back a row object (the result's columns under their own names); a
 * to-many one hands back the array of the rows the call returned.
 */
function computedJoinRows(
  join: ComputedJoin,
  value: unknown,
): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const push = (row: Record<string, unknown>): void => {
    // A `LEFT JOIN` of a parent the function answered nothing for is all NULL.
    if (Object.values(row).every((column) => column === null || column === undefined)) return;
    found.push(row);
  };
  if (Array.isArray(value)) {
    for (const row of value as Array<Record<string, unknown>>) push(row);
    return found;
  }
  if (value !== null && value !== undefined && typeof value === 'object') push(value as Record<string, unknown>);
  return found;
}

/**
 * A computed embed's filters as the request wrote them: upstream matches the
 * filter's path against the embed's own key (`target == qiName relFunction`,
 * `Plan.hs:702-712`), while the shaped constraint map only files a filter it
 * could resolve as a relation of the parent table, which a function is not.
 */
export function embedFiltersOf(
  constraints: Constraints,
  schema: SchemaCache,
  parentTable: string,
  select: SelectNode[],
  relations: readonly { relation: RelationNode }[],
  alias: string,
): FilterNode | null {
  return constraints.embeddedFilters.get(alias) ?? embeddedFilterFor(constraints, schema, parentTable, select, relations, alias);
}

export function embeddedFilterFor(
  constraints: Constraints,
  schema: SchemaLookup,
  parentTable: string,
  select: SelectNode[],
  relations: readonly { relation: RelationNode }[],
  alias: string,
): FilterNode | null {
  const head = findFilteredRelation(schema, parentTable, select, [alias]);
  const node = head ?? relations.find((join) => join.relation.alias === alias)?.relation ?? null;
  return node?.filters ?? null;
}

/**
 * A computed embed's filters as the `WHERE` of a query reading the function's
 * result type: the keys are the embed's own (`<alias>.<column>`), which is how
 * upstream writes them (`Plan.hs:702-712`), and they are read against the call
 * under the alias the join gives it.
 */
/** Marks the alias a computed join's filter is written against (`filterSqlFor`). */
const SCOPED = '__anygrest_scope__';

/** One identifier, quoted the way the engine quotes it (`filters.ts` does the same). */
function wrapComputedColumn(database: DatabaseClient, column: string): string {
  if (database.dialect === 'mysql') return `\`${column.replace(/`/g, '``')}\``;
  if (database.dialect === 'mssql') return `[${column.replace(/]/g, ']]')}]`;
  return `"${column.replace(/"/g, '""')}"`;
}

function filterSqlFor(
  alias: string,
  filters: FilterNode,
  schema: SchemaCache,
  database: DatabaseClient,
  table: TableMeta,
): { sql: string; bindings: unknown[] } {
  // The filter is written the way the request put it: `<alias>.<column>`, which
  // is the key the embed's own filters carry (`Plan.hs:702-712`).
  const probe = database.knex({}).from(database.knex.raw('(select * from ?? as ??) AS ??', [table.name, alias, alias]));
  const bare = tableFilterOptions(database, table, schema);
  // The call is scanned under `alias`, so the filter names it as PostgreSQL
  // spells it: a private name is one quoted identifier beside the column.
  const opts = { ...bare, prefix: `${SCOPED}${quoteQualifier(alias)}` };
  applyFilters(probe, filters, opts);
  const { sql, bindings } = probe.toSQL().toNative();
  const text = sql.replace(/^select[\s\S]*? where /i, '');
  // The statement reads the call under the marker + the alias; the join's own
  // `FROM` names it already, so only the marker goes.
  const unmarked = text.split(SCOPED).join('');
  return { sql: `(${unmarked.replace(/\$(\d+)/g, '?')})`, bindings: [...bindings] };
}



async function innerSurvivors(
  database: DatabaseClient,
  schema: SchemaCache,
  table: TableMeta,
  parents: Record<string, unknown>[],
  relation: RelationNode,
  key: string,
  parentKey: string,
  filters: FilterNode | null,
  /**
   * A to-one embed's join is an aggregate over the embedded row, so a null key
   * on the child side matches nothing (`QueryBuilder.hs:128-129`).
   */
  notNullKey = false,
): Promise<Set<string> | null> {
  const values = parentValuesOf(parents, parentKey);
  if (values.length === 0) return new Set();
  // The child's side of the join carries the parent's key value, so it is both
  // matched against and returned as the surviving parent identifier.
  const match = database.knex(table.name).select(database.knex.raw('?? as ??', [key, key]));
  // The embed's own filters are part of its join, so a filtered-out child does
  // not keep its parent (`clients!inner()&clients.id=eq.2`).
  if (filters) applyFilters(match, filters, tableFilterOptions(database, table, schema));
  if (notNullKey) match.whereNotNull(key);
  // An empty embed renders no key, but the `!inner` joins below it are still
  // part of the same SQL join: a child none of them matched keeps no parent
  // (`/users?select=*,users_tasks!inner(tasks!inner(projects()))&
  // users_tasks.tasks.id=eq.3`, `QuerySpec.hs:1691-1694`). Each one becomes a
  // correlated `EXISTS`, so the whole chain is decided by the engine.
  const nestedInner = relation.children.filter(
    (node): node is RelationNode => node.kind === 'relation' && node.joinType === 'inner',
  );
  for (const nested of nestedInner) {
    const exists = nestedInnerExists(database, schema, table, nested);
    if (exists) match.whereExists(exists);
  }
  // SQL Server rejects an `IN` list nested in a grouped WHERE, so the join is an
  // OR list, pushed value by value (a single row would collapse a `flatMap`).
  const binds: Array<string | number | boolean> = [];
  for (const value of values) binds.push(key, value as string | number | boolean);
  match.whereRaw(`(${values.map(() => '?? = ?').join(' or ')})`, binds);
  const rows = (await match) as Record<string, unknown>[];
  foldKeys(rows);
  return new Set(rows.map((row) => String(rowValue(row, key))));
}

/**
 * The `EXISTS` subquery for one `!inner` embed below an empty one. It resolves
 * the relationship the way `embedRelation` does, applies the embed's own
 * filters, and recurses for the `!inner` embeds below it, so a chain of empty
 * joins is still decided by the engine (`QueryBuilder.hs:85-129`).
 */
function nestedInnerExists(
  database: DatabaseClient,
  schema: SchemaCache,
  parentTable: TableMeta,
  relation: RelationNode,
  seen: ReadonlySet<string> = new Set(),
): KnexInstance.QueryBuilder | null {
  const meta =
    schema.plainReference(parentTable.name, relation.table, relation.hints) ??
    schema.reference(parentTable.name, relation.table, relation.hints, relation.alias, relation.cardinality);
  const child = meta && (schema.table(relation.table) ?? schema.table(meta.meta.targetTable));
  if (!meta || !child) return null;
  // A self-referential chain would recurse forever; one hop per table is enough
  // to decide the joins a request can express.
  if (seen.has(child.name)) return null;
  const parentColumn = meta.meta.sourceColumn;
  const childColumn = meta.meta.targetColumn;
  const nested = database.knex(child.name).select(database.knex.raw('1'));
  nested.whereRaw('?? = ??', [`${child.name}.${childColumn}`, `${parentTable.name}.${parentColumn}`]);
  const filters = relation.filters ?? null;
  if (filters) applyFilters(nested, filters, tableFilterOptions(database, child, schema));
  const path = new Set([...seen, parentTable.name]);
  for (const below of relation.children) {
    if (below.kind !== 'relation' || below.joinType !== 'inner') continue;
    const exists = nestedInnerExists(database, schema, child, below, path);
    if (exists) nested.whereExists(exists);
  }
  return nested;
}

/** The distinct non-null values rows hold for `key`. */
function parentValuesOf(rows: Record<string, unknown>[], key: string): unknown[] {
  const values = new Map<string, unknown>();
  for (const row of rows) {
    const value = rowValue(row, key);
    if (value === null || value === undefined) continue;
    const text = String(value);
    if (!values.has(text)) values.set(text, value);
  }
  return [...values.values()];
}

/**
 * Resolves an aggregate embed (`comments(count)`).
 *
 * PostgREST compiles it to a `LEFT JOIN` on the parent followed by a grouped
 * `count(*)` over the parent's key, which has three observable consequences,
 * all reproduced here:
 *
 * - the count is grouped by the child's foreign key; a parent without
 *   children keeps an empty group and renders as an array with a single 0;
 * - a parent-child pair that matches several rows is counted once per distinct
 *   child row, exactly like `count(*)` after the join;
 * - the value is always an array of one row: `[{"count": N}]`.
 */
async function embedCounts(
  database: DatabaseClient,
  schema: SchemaCache,
  childTable: TableMeta,
  parents: Record<string, unknown>[],
  relation: RelationNode,
  children: SelectNode[],
  childKey: string,
  parentKey: string,
  isSingle: boolean,
  childFilters: FilterNode | null,
  constraints: Constraints,
): Promise<void> {
  const knex = database.knex;
  const columns = childTable.columns.map((column) => column.name);
  const key = assertIdentifier(childKey);
  const filters = filterForEntity(resolve(childFilters), new Set(columns));

  // The child is aggregated per parent: the join key is always grouped by, and
  // so is every plain column the embed names (`Query/SqlFragment.hs`
  // `pgFmtGroup`). One `count(*)` is kept beside the requested aggregates so a
  // parent with no matching child still counts zero.
  const aggregated = children.filter((node): node is ColumnNode => node.kind === 'column');
  // A to-one spread nested in this aggregate select contributes its own
  // aggregates here, beside the ones this level names: PostgREST hoists them
  // through `Plan.hs` `hoistSpreadAggFunctions`, so
  // `/process_supervisor?select=...processes(factory_id,...process_costs(cost.sum()))`
  // groups `processes` by `factory_id` and sums `process_costs.cost`
  // (`AggregateFunctionsSpec.hs`, "supports aggregates on spreaded fields from
  // nested relationships").
  const spreadSources = nestedAggregateSpreads(schema, childTable, children);
  const hoistedItems = spreadSources.flatMap((spread) =>
    spread.relation.children.filter((node): node is ColumnNode => node.kind === 'column' && node.aggregate !== undefined),
  );
  // The parent join key is always grouped by, even when the embed does not
  // project it: it is what tells one parent's aggregate row from another's.
  const grouping = [
    childKey,
    ...aggregated.filter((node) => !node.aggregate).map((node) => node.column),
    // A plain field the spread lifts is a group key of its own, exactly as it is
    // at the top level (`...processes(...process_costs(cost.sum()),...process_categories(name))`).
    ...spreadSources.flatMap((spread) =>
      spread.relation.children.flatMap((node) =>
        node.kind === 'column' && !node.aggregate ? [`${spread.related}.${node.column}`] : [],
      ),
    ),
  ].filter(
    (name, index, all) =>
      all.indexOf(name) === index &&
      (name.includes('.') || childTable.columns.some((column) => column.name === name)),
  );
  // A projected aggregate never carries the join key, so it is added here; a
  // requested column of the same name already does.
  const projectKey = !aggregated.some((node) => !node.aggregate && node.column === childKey);
  const selectList: Array<string | KnexInstance.Raw> = [
    knex.raw('count(*) as ??', ['anygrest_count']),
    ...buildSelectList(childTable, aggregated, knex, undefined, [], false, columnFormatter(schema), database.dialect),
    ...spreadSources.flatMap((spread) =>
      buildSelectList(
        spread.child,
        spread.relation.children,
        knex,
        undefined,
        [],
        false,
        columnFormatter(schema),
        database.dialect,
        spread.child,
        `${spread.related}.`,
      ),
    ),
    ...(projectKey ? [knex.raw('??', [key])] : []),
  ];
  const countQuery = knex(childTable.name).select(selectList);
  for (const spread of spreadSources) {
    countQuery.leftJoin(
      { [spread.related]: spread.related },
      spread.local,
      knex.raw('??', [`${spread.related}.${spread.foreignColumn}`]),
    );
  }
  if (grouping.length > 0) {
    // `groupByRaw` for every key: knex replaces a raw `GROUP BY` with the typed
    // list, so mixing the two would drop one of them.
    for (const name of grouping) countQuery.groupByRaw('??', [name]);
    // A grouped read is ordered by its group keys, which is the order
    // PostgREST returns its groups in.
    for (const name of grouping) countQuery.orderBy(knex.raw('??', [name]), 'asc');
  }
  applyFilters(countQuery, filters, tableFilterOptions(database, childTable, schema));
  const rows = (await countQuery) as Record<string, unknown>[];
  foldKeys(rows);

  // A grouped embed returns every group of every parent, so the parent key is
  // part of each row.
  const groupedRows = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const value = rowValue(row, childKey);
    const name = value === null || value === undefined ? '' : String(value);
    const list = groupedRows.get(name) ?? [];
    list.push(row);
    groupedRows.set(name, list);
  }

  // An aggregate is read as text by the PostgreSQL driver, so its value goes
  // through the same conversion a plain column's does (`count` is a bigint, a
  // `sum` a numeric); otherwise it would reach the response as a string.
  const serialize = rowSerializer(database.dialect, childTable, new Map([
    ...(projectedTypes(childTable, aggregated) ?? new Map<string, string>()),
    ...spreadSources.flatMap((spread) => [
      ...(projectedTypes(spread.child, spread.relation.children) ?? new Map<string, string>()),
    ]),
  ]));
  for (const row of rows) serialize(row);

  // Nested embeds inside an aggregate select are resolved per child row, so the
  // child rows are fetched only when the select asks for them. A hoisted spread
  // is not fetched: its items were read with this aggregate.
  const nested = children.filter(
    (node): node is RelationNode => node.kind === 'relation' && node.spread !== true,
  );
  const groupedChildren = new Map<string, Record<string, unknown>[]>();
  if (nested.length > 0) {
    const childRequired = [...requiredJoinKeys(schema, childTable, nested)];
    const nestedQuery = knex(childTable.name).select(
      buildSelectList(childTable, nested, knex, undefined, [childKey, ...childRequired], true, columnFormatter(schema), database.dialect),
    );
    applyFilters(nestedQuery, filters, tableFilterOptions(database, childTable, schema));
    const nestedRows = (await nestedQuery) as Record<string, unknown>[];
    foldKeys(nestedRows);
    for (const [value, list] of groupBy(nestedRows, childKey)) groupedChildren.set(value, list);
    await Promise.all(
      nested.map((nestedRelation) =>
        embedRelation(
          database,
          schema,
          childTable,
          nestedRows,
          nestedRelation,
          constraints,
        ),
      ),
    );
  }

  for (const parent of parents) {
    const value = rowValue(parent, parentKey);
    // A parent without any matching child still gets one row: the aggregate of
    // an empty set is `0` for a count and NULL for the others.
    const matches = value === null || value === undefined ? [] : groupedRows.get(String(value)) ?? [];
    if (isSingle) {
      setOwn(parent, relation.alias, null);
      continue;
    }
    const entry: Record<string, unknown> = {};
    for (const node of aggregated) {
      const name = node.alias || node.aggregate || node.column;
      if (!node.aggregate) {
        setOwn(entry, name, matches[0]?.[name] ?? null);
        continue;
      }
      const aggregate = node.aggregate;
      setOwn(entry, name, matches.length === 0
        ? (aggregate === 'count' ? 0 : null)
        : matches[0]![name] ?? (aggregate === 'count' ? 0 : null));
    }
    // The hoisted spread's own items follow this level's, in request order.
    for (const node of hoistedItems) {
      const name = node.alias || node.aggregate || node.column;
      if (!node.aggregate) {
        setOwn(entry, name, matches[0]?.[name] ?? null);
        continue;
      }
      const aggregate = node.aggregate;
      setOwn(entry, name, matches.length === 0
        ? (aggregate === 'count' ? 0 : null)
        : matches[0]![name] ?? (aggregate === 'count' ? 0 : null));
    }
    for (const node of nested) {
      const matches = groupedChildren.get(String(value)) ?? [];
      setOwn(entry, node.alias, matches.map((match) => match[node.alias] ?? {}));
    }
    setOwn(parent, relation.alias, [entry]);
  }
}

/*
 * Oracle reports unquoted identifiers upper-case (`TITLE`), while the table
 * metadata anygrest queries by is lower-case; fold such keys in place so every
 * later lookup (`row[pk]`, shaping, embeds) sees the names it uses.
 *
 * Only a name with no lower-case letter is folded. Oracle folds just the
 * unquoted item, so a referenced column comes back upper-case while a quoted
 * alias (`as "myId"`) comes back exactly as written; folding that alias to
 * `myid` dropped it from the response (`select=myId:id` answered no key).
 */
function foldKeys(rows: Record<string, unknown>[]): void {
  for (const row of rows) {
    const upper = Object.keys(row).filter((key) => key === key.toUpperCase() && key !== key.toLowerCase());
    if (upper.length === 0) continue;
    const folded = caseInsensitiveKeys(row) as Record<string, unknown>;
    for (const key of upper) {
      deleteOwn(row, key);
      setOwn(row, key.toLowerCase(), folded[key.toLowerCase()]);
    }
  }
}

/**
 * Keeps the requested columns (stripping internal join/filter keys). A nested
 * embed renders its key only when it has something to render, except a spread,
 * whose names replace the branch it holds.
 */
function shapeRow(
  row: Record<string, unknown>,
  relation: RelationNode,
  columnKey: string,
  hidden: ReadonlySet<string>,
): Record<string, unknown> {
  const hasStar = relation.children.some((node) => node.kind === 'column' && node.column === '*');
  const requested = new Set<string>();
  for (const node of relation.children) {
    if (node.kind !== 'column' || node.column === '*') continue;
    // A JSON path item is named after its key, or after its cast when the
    // request casts it, whose value is restored under the key by
    // `renameCastItems` once the row is in request order.
    requested.add(shapeName(node));
  }
  const nested = relation.children.filter((node): node is RelationNode => node.kind === 'relation');
  // A nested spread lifts names derived from the child's own columns, which are
  // in `hidden` because the select never names them; they are kept here and
  // replaced by the values the spread recorded. A plain embed that selects
  // nothing renders no key at all (`isEmptyEmbed`), so only a spread keeps the
  // key of a branch that renders nothing.
  const keepsEmptyKey = new Set(nested.filter((node) => node.spread === true).map((node) => node.alias));

  const hiddenNames = foldedNames(hidden);
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key !== columnKey && hiddenNames.has(key) && !requested.has(key)) continue;
    if (hasStar || requested.has(key)) setOwn(copy, key, value);
    // Nested embeds were already stitched onto the row.
    if (nested.some((child) => child.alias === key)) setOwn(copy, key, value);
  }
  // A spread's plain embeds are resolved after the row is shaped, so their key
  // is not there yet and the spread answers it per related row.
  for (const alias of keepsEmptyKey) {
    if (!(alias in copy)) setOwn(copy, alias, []);
  }
  return copy;
}

/**
 * The conditions a filter tree holds for one name, each with whether a
 * negation encloses it (an odd number of `not` nodes counts as negated).
 */
function ownConditions(filters: FilterNode, name: string): Array<{ condition: ConditionNode; negated: boolean }> {
  if (filters.kind === 'condition') return filters.column === name ? [{ condition: filters, negated: false }] : [];
  if (filters.kind === 'not') return ownConditions(filters.child, name).map((own) => ({ ...own, negated: !own.negated }));
  if (filters.kind === 'embed-null') return [];
  return filters.children.flatMap((child) => ownConditions(child, name));
}

/**
 * Every condition of a filter tree, negation and logic included. A whole-embed
 * null test is a condition on the embed's own name as far as the engine is
 * concerned: without a read to resolve it against, the name is a column the
 * level does not have (`42703`).
 */
function filterConditions(filters: FilterNode | null): ConditionNode[] {
  if (!filters) return [];
  if (filters.kind === 'condition') return [filters];
  if (filters.kind === 'embed-null') {
    return [{
      kind: 'condition',
      column: filters.alias,
      operator: filters.negated ? 'is' : 'not.is',
      value: null,
      raw: filters.negated ? 'null' : 'not.null',
    }];
  }
  if (filters.kind === 'not') return filterConditions(filters.child);
  return filters.children.flatMap((child) => filterConditions(child));
}

function requiredFilterKeys(
  table: TableMeta,
  filters: FilterNode | null,
  columns: string[],
  select: SelectNode[],
): string[] {
  const keys: string[] = [];
  const visit = (node: FilterNode | null): void => {
    if (!node) return;
    if (node.kind === 'condition') {
      if (columns.includes(node.column) && !keys.includes(node.column) && !isProjected(table, select, node.column)) {
        keys.push(node.column);
      }
      return;
    }
    if (node.kind === 'logic') {
      for (const child of node.children) visit(child);
      return;
    }
    if (node.kind === 'embed-null') return;
    visit(node.child);
  };
  visit(filters);
  return keys;
}

function requiredOrderKeys(
  table: TableMeta,
  orders: OrderNode[],
  columns: string[],
  select: SelectNode[],
): string[] {
  return orders
    .filter(
      (order) => !order.foreignTable && columns.includes(order.column) && !isProjected(table, select, order.column),
    )
    .map((order) => order.column);
}

/** Join key columns that must be fetched to stitch embedded relations. */
function requiredJoinKeys(schema: SchemaCache, table: TableMeta, select: SelectNode[]): string[] {
  const columns = new Set(table.columns.map((column) => column.name));
  const keys: string[] = [];
  for (const node of select) {
    if (node.kind !== 'relation') continue;
    // The relation the embed means is the one `plainReference` picks, read under
    // the name the request wrote (`node.alias`); the join keys have to come from
    // that row, not from one picked by the table's name (`user1(*)` beside
    // `user2`). `plainReference` answers `undefined` instead of `PGRST201` when
    // it finds nothing, so the plain lookup keeps the existing behaviour for what
    // it does not cover (computed relations, many-to-many pairs), and an embed
    // that is genuinely ambiguous is still reported by `embedRelation`.
    const meta =
      schema.plainReference(table.name, node.alias, node.hints ?? [], writtenName(node)) ??
      schema.reference(table.name, node.table, node.hints, writtenName(node));
    if (!meta) continue;
    // A many-to-many pair is joined through its junction table, which carries
    // both ends' keys under its own names; a composite key joins on every
    // column of the pair, so every one of them is projected.
    const junction = meta.meta.junction;
    const pairs = junction !== undefined ? (meta.forward ? junction.sourceColumns : junction.targetColumns) : null;
    const names =
      pairs !== null
        ? pairs.map((pair) => (meta.forward ? pair.foreignColumn : pair.column))
        : [
            meta.meta.columns && meta.meta.columns.length > 1
              ? // `addInverseRels` swapped a key's endpoints along with its
                // table, so `column` is this table's side in either direction
                // -- the same rule the join reads its parent values by.
                meta.meta.columns.map((pair) => pair.column)
              : // Same rule for a single column: `inverseRow` swapped it with the
                // endpoints, so it already names this table's side and a `forward`
                // flip would hand back the far table's column.
                [meta.meta.sourceColumn],
          ].flat();
    for (const key of names) {
      if (key === undefined) continue;
      // The key is projected once: a value already selected (or aliased to the
      // same name) serves as the join key, and a duplicate column name becomes an
      // array on SQL Server.
      if (!columns.has(key) || keys.includes(key)) continue;
      if (isProjected(table, select, key)) continue;
      keys.push(key);
    }
  }
  return keys;
}

/**
 * `isProjectedColumn`, with the names of `table`'s computed columns resolved.
 * A select carrying a star reads its stored columns where they are, which a
 * level served under a private name (`computedLevelAlias`) already projects:
 * every stored column is then projected, so none is added a second time.
 */
function isProjected(table: TableMeta, select: SelectNode[], name: string): boolean {
  const starred = select.some(
    (node) => node.kind === 'column' && node.column === '*' && (node.alias === undefined || node.alias === '*'),
  );
  return isProjectedColumn(select, name, (column) => isComputedColumn(table, column), starred);
}

/** Drops the accumulated `order by` of a builder (`clear` keeps its shape). */
function clearOrders(qb: FilterQueryBuilder): void {
  const builder = qb as unknown as { clear(value: string): unknown };
  builder.clear('order');
}

/**
 * The correlated read a related order compares (`QueryBuilder.hs:105-129`
 * `getJoin`): the related row of each parent, as a lateral subquery.
 *
 * Only a to-one embed reaches here (`relationOrders` refuses the rest), so the
 * subquery is the related table's row for every parent whose key matches this
 * one (`relJoinConds`, `Plan.hs:617-623`). The related row's own filters are
 * not implied: `addRelatedOrders` runs before `addFilters` and `getJoin`
 * renders the embed's filters only here, so the request's filters on the embed
 * are applied the same way, and `!inner` additionally drops a parent that
 * matched nothing (the `IS NOT NULL` join condition of
 * `QueryBuilder.hs:115`).
 */
function relatedOrderJoin(
  schema: SchemaCache,
  table: TableMeta,
  relation: RelationNode,
): { from: string; child: TableMeta } {
  const reference = schema.reference(table.name, relation.table, relation.hints, relation.alias, relation.cardinality);
  if (!reference) {
    throw missingRelation(table, relation.table, schema, relation.hints?.length ? relation.hints[relation.hints.length - 1] : undefined);
  }
  const meta = reference.meta;
  // A computed relation is a function call on the parent's row, not a key: the
  // subquery is the call's own scan (`computedEmbed`), read the same way. The
  // call's result is aliased by the child's table name, so a related column is
  // spelled `<child>.<column>` like any other.
  if (reference.computed !== undefined) {
    const join = computedEmbed(schema, table, relation);
    if (!join) throw notAnEmbeddedResource(relation.alias);
    return { from: `${join.call(table.name)} AS ${quoteIdentifier(join.child.name)}`, child: join.child };
  }
  // The embedded table is the row's target: `addInverseRels` already swapped an
  // inverse row's ends, so the far table is `targetTable` in either direction
  // (a one-to-one read backwards, `trash` reading `trash_details`, resolves to
  // the inverse row, whose target is already `trash_details`). `Plan.hs:936-954`
  // resolves a related term to the embed's own alias for the same reason, and
  // `SqlFragment.hs:398-399` writes `<alias>.<field>`.
  const child = schema.table(meta.targetTable);
  if (!child) {
    throw missingRelation(table, relation.table, schema, relation.hints?.length ? relation.hints[relation.hints.length - 1] : undefined);
  }
  // The parent's key is the first column of the foreign key: a composite key's
  // pairs are `meta.columns`, joined in order.
  const pairs = meta.columns && meta.columns.length > 1 ? meta.columns : [{ column: meta.sourceColumn, foreignColumn: meta.targetColumn }];
  const from = `${quoteIdentifier(schema.schema)}.${quoteIdentifier(child.name)}`;
  // The related table is qualified by its own name, the parent's column by the
  // level's table, which the outer query names too (`readEntity` reads
  // `FROM <table>`). The pairs are already oriented by the row itself
  // (`inverseRow` swapped an inverse row's columns with its ends), so `column`
  // is the parent's side and `foreignColumn` the child's in either direction --
  // a second swap by `forward` would name the parent on both sides.
  const condition = pairs
    .map((pair) => `${quoteIdentifier(child.name)}.${quoteIdentifier(pair.foreignColumn)} = ${quoteIdentifier(table.name)}.${quoteIdentifier(pair.column)}`)
    .join(' AND ');
  // A to-one relation has at most one related row per parent, so `LIMIT 1` is
  // the row itself; a to-many one is refused by `relationOrders` before this.
  return { from: `${from} WHERE ${condition} LIMIT 1`, child };
}

/** A related order's source, as a correlated scalar subquery of the level. */
export function relatedOrderSubquery(source: { from: string }, column: string): string {
  return `SELECT ${column} FROM ${source.from}`;
}

/**
 * The SQL of a whole-embed null test at this level, or `undefined` when the
 * level does not embed that name.
 */
function embedNullSql(
  database: DatabaseClient,
  schema: SchemaCache,
  table: TableMeta,
  select: SelectNode[],
  constraints: Constraints,
  node: { alias: string; negated: boolean },
): { sql: string; bindings: readonly unknown[] } | undefined {
  const relation = findRelationNode(select, node.alias);
  if (relation === undefined) {
    return undefined;
  }
  const condition = embedNullCondition(
    database,
    schema,
    table,
    relation,
    constraints.embeddedFilters.get(relation.alias) ?? null,
    { alias: table.name, select, constraints },
  );
  if (condition === undefined) return undefined;
  return { sql: node.negated ? condition.sql : `NOT ${condition.sql}`, bindings: condition.bindings };
}

/**
 * The SQL a whole-embed null test compares (`Plan.hs:1026-1041`
 * `addNullEmbedFilters`).
 *
 * Upstream keeps the embed as a `LEFT JOIN LATERAL (…) AS <alias>` and tests
 * `<alias> IS [NOT] DISTINCT FROM NULL`, so the test is over the *joined row*,
 * not any column: a related row whose columns are all null still counts as
 * present (`RelatedQueriesSpec.hs`, "embeds verifying that the entire target
 * table row is not null"). This read has no such join, so the same question is
 * asked as a correlated `EXISTS` over the embed's own rows, filtered exactly as
 * the embed is (`?tasks.id=eq.1&tasks=not.is.null`).
 */
export function embedNullCondition(
  database: DatabaseClient,
  schema: SchemaCache,
  table: TableMeta,
  relation: RelationNode,
  filters: FilterNode | null,
  /**
   * The name the level's own table answers to in scope of the test: its own
   * name at a root level, the sub-query's alias when the level is itself
   * embedded, and the embeds that level carries.
   */
  outer: { alias: string; select: SelectNode[]; constraints: Constraints } = {
    alias: table.name,
    select: [],
    constraints: { embeddedFilters: new Map() } as unknown as Constraints,
  },
): { sql: string; bindings: readonly unknown[] } | undefined {
  const reference = schema.reference(table.name, relation.table, relation.hints, relation.alias, relation.cardinality);
  if (reference === undefined) return undefined;
  // A computed relation is a `setof` call on the parent's row: the embed is
  // present exactly when the call returns a row.
  if (reference.computed !== undefined) {
    const join = computedEmbed(schema, table, relation);
    if (!join) return undefined;
    const query = database.knex.select(database.knex.raw('1')).from(database.knex.raw(join.call(table.name)));
    if (filters) {
      applyFilters(query as unknown as FilterQueryBuilder, filters, tableFilterOptions(database, join.child, schema));
    }
    const compiled = (query as unknown as { toSQL: () => { sql: string; bindings: readonly unknown[] } }).toSQL();
    return { sql: `EXISTS (${compiled.sql})`, bindings: compiled.bindings };
  }
  const meta = reference.meta;
  const quote = quoteIdentifier;
  const from = (name: string, alias?: string): string =>
    alias === undefined
      ? `${quote(schema.schema)}.${quote(name)}`
      : `${quote(schema.schema)}.${quote(name)} AS ${quote(alias)}`;
  const pairsOf = (pairs: Array<{ column: string; foreignColumn: string }>, source: string, target: string): string =>
    pairs
      // `column` is the pair's side on the *junction* and `foreignColumn` the
      // related table's, so which one names which alias depends on the order
      // the caller passes the two in.
      .map((pair) => `${quote(target)}.${quote(pair.foreignColumn)} = ${quote(source)}.${quote(pair.column)}`)
      .join(' AND ');
  /** The same pairs with the source and target sides swapped. */
  const pairsFrom = (pairs: Array<{ column: string; foreignColumn: string }>, source: string, target: string): string =>
    pairs.map((pair) => `${quote(target)}.${quote(pair.column)} = ${quote(source)}.${quote(pair.foreignColumn)}`).join(' AND ');

  let childName: string;
  let inner: string;
  let where: string;
  // Each nesting level reads its rows under an alias of its own, so a
  // whole-embed test inside another one (`child_entities.grandchild_entities`)
  // does not shadow the outer sub-query's rows.
  const childAlias = childAliasOf(outer.alias);
  // The row is oriented once, by whoever built it: `inverseRow` swapped an
  // inverse row's ends and its junction's two sides, so the related table is
  // `targetTable` and the junction's `sourceColumns` pair this table's side
  // with the junction's in either direction. A second swap by `forward` would
  // name the parent on both sides.
  if (meta.junction !== undefined) {
    const junction = meta.junction;
    // The parent stands on one side of the junction, the related row on the
    // other. `sourceColumns` pair the junction's columns with this table's;
    // `targetColumns` pair one with the related table's, the child alias side.
    const near = junction.sourceColumns;
    const far = junction.targetColumns;
    childName = meta.targetTable;
    inner = `${from(junction.table, 'j')} INNER JOIN ${from(childName, childAlias)} ON ${pairsOf(far, 'j', childAlias)}`;
    where = pairsFrom(near, outer.alias, 'j');
  } else {
    childName = meta.targetTable;
    const pairs = meta.columns && meta.columns.length > 1 ? meta.columns : [{ column: meta.sourceColumn, foreignColumn: meta.targetColumn }];
    inner = from(childName, childAlias);
    where = pairsOf(pairs, outer.alias, childAlias);
  }
  const child = schema.table(childName);
  if (!child) return undefined;
  const query = database.knex.select(database.knex.raw('1')).from(database.knex.raw(inner)).whereRaw(where);
  // A whole-embed test among these filters is a test of the *embedded* level's
  // own embeds, not a column of this one: it resolves against that level's
  // select, and its own filters come from the same map.
  if (filters) {
    // The filters a request wrote on this embed decide which of its rows count,
    // exactly as they do when the embed is read. They name the related table's
    // columns, which the sub-query aliases for its own level.
    applyFilters(query as unknown as FilterQueryBuilder, filters, {
      ...tableFilterOptions(database, child, schema, childAlias),
      embedNull: (nested) => {
        const deeper = findRelationNode(relation.children, nested.alias);
        if (deeper === undefined) return undefined;
        // The nested embed's own column filters, when the request wrote any,
        // travel in the same list; the test itself only needs its existence.
        const condition = embedNullCondition(
          database,
          schema,
          child,
          deeper,
          null,
          { alias: childAlias, select: relation.children, constraints: outer.constraints },
        );
        if (condition === undefined) return undefined;
        return { sql: nested.negated ? condition.sql : `NOT ${condition.sql}`, bindings: condition.bindings };
      },
    });
  }
  const compiled = (query as unknown as { toSQL: () => { sql: string; bindings: readonly unknown[] } }).toSQL();
  return { sql: `EXISTS (${compiled.sql})`, bindings: compiled.bindings };
}

/**
 * The alias a whole-embed sub-query reads its rows under. The root level's own
 * name stands for itself, so the first embed is `c`; each nesting steps to the
 * next letter, so a test inside a test never shadows the outer rows.
 */
function childAliasOf(outerAlias: string): string {
  return outerAlias === 'c' ? 'g' : 'c';
}

/**
 * The embed an order term written `order=clients(name)` sorts by, as the value
 * each parent row compares (`Plan.hs:936-954` `addRelatedOrders`).
 *
 * The name is the one the request wrote: an embed's alias when it has one,
 * else its table (`fromMaybe relName relAlias`). A name that is no direct
 * embed of this level is `PGRST108` (`NotEmbedded`); one that is an embed but
 * whose relation is not many-to-one or one-to-one is `PGRST118`
 * (`RelatedOrderNotToOne`, with the level's own table name and the written
 * name in its details). Both run before any SQL is built.
 */
function relationOrders(
  schema: SchemaCache,
  table: TableMeta,
  select: SelectNode[],
  orders: OrderNode[],
): Array<{ order: OrderNode; relation: RelationNode }> {
  const resolved: Array<{ order: OrderNode; relation: RelationNode }> = [];
  for (const order of orders) {
    if (order.foreignTable === undefined) continue;
    const name = order.foreignTable;
    const relation = select.find(
      (node): node is RelationNode =>
        node.kind === 'relation' && (node.alias === name || (node.alias === node.table && node.table === name)),
    );
    if (!relation) throw notAnEmbeddedResource(name);
    const reference = schema.reference(table.name, relation.table, relation.hints, relation.alias, relation.cardinality);
    if (reference === undefined) throw relatedOrderNotToOne(table.name, name);
    // `relIsToOne` (`Plan.hs:660-663`): a relation a key of this table points
    // along is many-to-one however its cardinality was recorded (`projects`
    // reads `clients` through `client_id`), a junction or a key pointing here
    // is one-to-many, and a computed relation is to-one exactly when its
    // function returns a single row. A self reference's side comes from the
    // written name (`SchemaCache.reference`).
    const toOne =
      (reference !== undefined &&
        (reference.meta.single === true ||
          (reference.computed === undefined &&
            reference.meta.junction === undefined &&
            (reference.forward || reference.meta.cardinality === 'one'))));
    if (!toOne) throw relatedOrderNotToOne(table.name, name);
    resolved.push({ order, relation });
  }
  return resolved;
}

/** `PGRST118`: a related order names a relation that is not many-to-one / one-to-one. */
function relatedOrderNotToOne(origin: string, target: string): AnygrestError {
  return new AnygrestError(
    400,
    'PGRST118',
    `A related order on '${target}' is not possible`,
    `'${origin}' and '${target}' do not form a many-to-one or one-to-one relationship`,
    null,
  );
}

/**
 * Applies the request's order. `qualifier` names the window an embed reads from,
 * and `qualified` names the joined table an individual column is read through
 * (a spread this read joined), so the `order by` is not ambiguous.
 */
function applyOrders(
  database: DatabaseClient,
  table: TableMeta,
  qb: FilterQueryBuilder,
  orders: OrderNode[],
  options: {
    qualifier?: string;
    qualified?: ReadonlyMap<string, string>;
    /** The correlated read each embed a related order names, by the written name. */
    related?: ReadonlyMap<string, { from: string; child: TableMeta }>;
  } = {},
): void {
  const { qualifier } = options;
  // One term per column: SQL Server refuses a column repeated in `order by`, and
  // a column that merely names the window's partition key adds nothing.
  const seen = new Set<string>();
  for (const order of orders) {
    if (order.foreignTable) {
      // `pgFmtOrderTerm` (`SqlFragment.hs:398-399`) reads a related term through
      // the embed's own read: `<embed>.<column>`, with the same direction and
      // nulls order as any other term. The embed is a correlated scalar
      // subquery of this level's table (`relatedOrderJoin`).
      const source = options.related?.get(order.foreignTable);
      if (source === undefined) continue;
      const dedupe = `related:${order.foreignTable}:${order.column}:${order.jsonPath ? JSON.stringify(order.jsonPath) : ''}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const direction = order.ascending ? 'asc' : 'desc';
      const nulls = order.nulls ? ` nulls ${order.nulls}` : '';
      const scrub = (value: string): string => `"${value.replace(/"/g, '""')}"`;
      const column = findColumn(source.child, order.column, false);
      // The subquery reads the child table, which is what a JSON path's column
      // must be qualified by: the outer query has a column of the same name in
      // scope (`trash.jsonb_col`), so a bare name would be ambiguous or, worse,
      // the wrong one. The two parts are quoted separately: `wrapIdentifier`
      // would fold a dotted name into one quoted identifier.
      const target = (database.knex.client.wrapIdentifier as (value: string, orig?: (value: string) => string) => string)(
        column.name,
        scrub,
      );
      const qualified = `${quoteIdentifier(source.child.name)}.${target}`;
      const expression = order.jsonPath
        ? jsonExpression(database.knex, qualified, order.jsonPath, database.dialect, jsonColumnToJson(column))
        : qualified;
      const subquery = `(${relatedOrderSubquery(source, expression)})`;
      if (order.nulls && !nativeNullsOrdering(database.dialect)) {
        qb.orderByRaw(`case when ${subquery} is null then 1 else 0 end ${order.nulls === 'first' ? 'desc' : 'asc'}`);
        qb.orderByRaw(`${subquery} ${direction}`);
      } else {
        qb.orderByRaw(`${subquery} ${direction}${nulls}`);
      }
      continue;
    }
    const dedupe = order.jsonPath ? `${order.column}${JSON.stringify(order.jsonPath)}` : order.column;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    if (order.jsonPath) {
      // `order=<column>->>key` sorts by the accessed value, compiled like a
      // select's (`pgFmtField` over `otTerm`, `SqlFragment.hs:399`,
      // `Plan.hs:878-882`): the path is the whole field, so a composite or an
      // array column is wrapped in `to_jsonb` first (`Plan.hs:352-357`). That
      // wrap also decides the order's type: the JSON text of an array sorts
      // lexicographically like upstream (`[11]` before `[9]`), while the
      // column's own array type compares by element.
      const column = findColumn(table, order.column, false);
      const jsonTarget = options.qualified?.get(order.column) ?? qualifier;
      const source = jsonTarget ? `${jsonTarget}.${column.name}` : column.name;
      const expression = jsonExpression(
        database.knex,
        (database.knex.client.wrapIdentifier as (value: string, orig?: (value: string) => string) => string)(
          source,
          (value: string) => `"${value.replace(/"/g, '""')}"`,
        ),
        order.jsonPath,
        database.dialect,
        jsonColumnToJson(column),
      );
      const direction = order.ascending ? 'asc' : 'desc';
      const qualifiedExpression = `(${expression})`;
      if (order.nulls && !nativeNullsOrdering(database.dialect)) {
        qb.orderByRaw(`case when ${qualifiedExpression} is null then 1 else 0 end ${order.nulls === 'first' ? 'desc' : 'asc'}`);
        qb.orderByRaw(`${qualifiedExpression} ${direction}`);
      } else {
        qb.orderByRaw(`${qualifiedExpression} ${direction}${order.nulls ? ` nulls ${order.nulls}` : ''}`);
      }
      continue;
    }
    const target = options.qualified?.get(order.column) ?? qualifier;
    const computed = isComputedColumn(table, order.column) ? findComputedColumn(table, order.column) : undefined;
    if (computed) {
      // `order=<computed column>` sorts by the function's value
      // (`QuerySpec.hs:593-597`). An unqualified name inside the derived tables
      // an embed's window reads (`from (<query>) as …`) is already ambiguous, so
      // there the order-by uses the projection's own output name instead.
      const term = target
        ? database.knex.raw('??', [computed.name])
        : database.knex.raw(computedExpression(database.knex, undefined, table, computed));
      qb.orderBy(term, order.ascending ? 'asc' : 'desc');
      continue;
    }
    const column = assertIdentifier(order.column);
    // `pgFmtOrderTerm` (SqlFragment.hs:387-403) always writes the direction and
    // the nulls order itself, so without an explicit `nullsfirst` / `nullslast`
    // it is PostgreSQL's default for the direction: `NULLS LAST` for `ASC` and
    // `NULLS FIRST` for `DESC`. Knex writes the bare direction, which is that
    // default, so only an explicit modifier becomes SQL.
    applyOrderTerms(qb, [order], qualifier ? `${qualifier}.${column}` : column, database.dialect);
  }
}

/** Whether the engine spells `NULLS FIRST|LAST` itself (PostgreSQL and Oracle). */
function nativeNullsOrdering(dialect: Dialect | undefined): boolean {
  return dialect === undefined || dialectCapabilities(dialect).nullsOrdering;
}

/**
 * Writes `order by` terms for one column each (`pgFmtOrderTerm`,
 * `SqlFragment.hs:387-403`). The `ASC`/`DESC` keyword is always written: a bare
 * `NULLS FIRST` is a syntax error, and `a.nullsfirst` has no direction of its
 * own. The name is the only `??` (the direction and the nulls order are fixed
 * keywords, never request input) and comes first, or Knex renders the binding
 * as a keyword. Without `nullsfirst` / `nullslast` the direction keeps
 * PostgreSQL's own default, so nothing else is written.
 */
export function applyOrderTerms(
  qb: import('knex').Knex.QueryBuilder,
  terms: readonly { ascending: boolean; nulls?: string | null }[],
  name: string,
  dialect?: Dialect,
): void {
  // MySQL, MariaDB, SQL Server and SQLite have no `NULLS FIRST|LAST`: they sort
  // NULL as the smallest value, so the order the request asked for is written as
  // a leading `CASE WHEN x IS NULL THEN 1 ELSE 0 END` term that pins the NULL
  // rows above or below the rest. `NULLS LAST` is then `desc`, `NULLS FIRST`
  // is `asc`; the direction of the value term is unaffected. A bare predicate
  // (`x IS NULL`) cannot be an `order by` term on SQL Server (`Incorrect syntax
  // near the keyword 'is'`) or SQLite, but the CASE is a scalar expression there
  // and on MySQL too.
  const native = nativeNullsOrdering(dialect);
  for (const term of terms) {
    const direction = term.ascending ? 'asc' : 'desc';
    if (!term.nulls) {
      qb.orderByRaw(`?? ${direction}`, [name]);
      continue;
    }
    if (native) {
      qb.orderByRaw(`?? ${direction} nulls ${term.nulls}`, [name]);
      continue;
    }
    qb.orderByRaw(`case when ?? is null then 1 else 0 end ${term.nulls === 'first' ? 'desc' : 'asc'}`, [name]);
    qb.orderByRaw(`?? ${direction}`, [name]);
  }
}

/** Bounds a window whose `limit` is only `db-max-rows` (or unset: no bound). */
const MAX_ROW = Number.MAX_SAFE_INTEGER;
/** Name of the hidden per-parent rank column an embed with a range projects. */
const WINDOW_RANK = '__anygrest_rn';
/** Private alias of an order column a many-to-many embed reads but does not select. */
const ORDER_COLUMN_PREFIX = '__anygrest_order_';
/** Aliases of the wrappers that apply the per-parent window (never returned). */
const WINDOW_SOURCE = '__anygrest_window';
const WINDOW_PAGE = '__anygrest_page';

/**
 * The window's `order by` terms: the embed's order, or the fallback column.
 * Each term is a quoted column, its direction and the nulls order.
 */
function windowTerms(
  knex: KnexInstance,
  orders: OrderNode[],
  fallback: string,
  dialect?: Dialect,
): Array<string | RawSql> {
  const terms: Array<string | RawSql> = [];
  for (const order of orders) {
    if (order.foreignTable) continue;
    assertIdentifier(order.column);
    // The direction / nulls order are fixed keywords, never request input.
    const suffix = order.ascending ? 'asc' : 'desc';
    if (order.nulls && !nativeNullsOrdering(dialect)) {
      terms.push(knex.raw(`case when ?? is null then 1 else 0 end ${order.nulls === 'first' ? 'desc' : 'asc'}`, [order.column]));
      terms.push(knex.raw(`?? ${suffix}`, [order.column]));
      continue;
    }
    const nulls = order.nulls ? ` nulls ${order.nulls}` : '';
    terms.push(knex.raw(`?? ${suffix}${nulls}`, [order.column]));
  }
  return terms.length > 0 ? terms : [`${fallback} asc`];
}

interface EmbedWindow {
  /** Rows kept per parent (`limit`, or `db-max-rows`); `undefined` is `ALL`. */
  limit?: number;
  /** Rows skipped per parent. */
  offset: number;
}

/**
 * A derived table `(<source>) <alias>`: Oracle has no `AS` before a table
 * alias (`ORA-03048`), every other engine accepts both spellings.
 */
export function subqueryFrom(
  knex: KnexInstance,
  dialect: Dialect | undefined,
  source: { sql: string; bindings: readonly unknown[] } | FilterQueryBuilder,
  alias: string,
): KnexInstance.Raw {
  const keyword = dialect === 'oracle' ? ' ' : ' as ';
  if ('toSQL' in source) return knex.raw(`(?)${keyword}??`, [source, alias] as unknown as KnexInstance.RawBinding[]);
  return knex.raw(`(${source.sql})${keyword}??`, [...source.bindings, alias] as unknown as KnexInstance.RawBinding[]);
}
/**
 * Runs an embed's child query, either plainly (no `limit` / `offset`) or through
 * the per-parent window: the child query is ranked by `row_number()` over the
 * foreign key, and only the rows whose rank lies in `[offset, offset + limit]`
 * are returned.
 *
 * The window is evaluated before the range, and the outer query only filters on
 * the rank: a server that only has `TOP` (SQL Server) cannot nest a limited
 * subquery, which this shape never does.
 */
async function fetchChildren(
  database: DatabaseClient,
  childTable: TableMeta,
  childQuery: FilterQueryBuilder,
  rank: RawSql,
  window: EmbedWindow | null,
  orders: OrderNode[],
  /** The correlated read of each embed `orders` names, by the written name. */
  related: ReadonlyMap<string, { from: string; child: TableMeta }> = new Map(),
): Promise<unknown[]> {
  if (!window) {
    applyOrders(database, childTable, childQuery, orders, related.size > 0 ? { related } : {});
    return childQuery as unknown as Promise<unknown[]>;
  }
  // The outer `order by` names the columns through the sub-query's alias: the
  // inner `order by` of the same column would make a bare name ambiguous.
  const from = (source: FilterQueryBuilder, alias: string): FilterQueryBuilder =>
    database.knex.from(subqueryFrom(database.knex, database.dialect, source, alias)).select('*');
  const ranked = childQuery.select(rank);
  // The inner order is the window's own `order by`; repeating it outside would
  // be ambiguous over the window's `order by` column (PostgreSQL).
  clearOrders(childQuery);
  const bounded = from(ranked, WINDOW_SOURCE).where(
    WINDOW_RANK,
    '<=',
    window.limit === undefined ? MAX_ROW : window.limit + window.offset,
  );
  applyOrders(database, childTable, bounded, orders, { qualifier: WINDOW_SOURCE, ...(related.size > 0 ? { related } : {}) });
  if (window.offset === 0) return bounded as unknown as Promise<unknown[]>;
  const paged = from(bounded, WINDOW_PAGE).where(WINDOW_RANK, '>', window.offset);
  applyOrders(database, childTable, paged, orders, { qualifier: WINDOW_PAGE, ...(related.size > 0 ? { related } : {}) });
  return paged as unknown as Promise<unknown[]>;
}

function resolveLimit(limit: number | undefined, maxRows: number | undefined): number | undefined {
  if (limit === undefined) return maxRows;
  if (maxRows === undefined) return limit;
  return Math.min(limit, maxRows);
}

function groupBy(rows: Record<string, unknown>[], key: string): Map<string, Record<string, unknown>[]> {
  const grouped = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const value = rowValue(row, key);
    if (value === null || value === undefined) continue;
    const id = String(value);
    const list = grouped.get(id);
    if (list) list.push(row);
    else grouped.set(id, [row]);
  }
  return grouped;
}

/**
 * Groups rows by a key, optionally reading the key from a different property
 * than the one the rows are collected under (`groupByRows(rows, "parent_id")`
 * is `groupBy`; a second key groups projected values).
 */
/**
 * The column a junction row carries one half of a join pair under: the two
 * names are the same relation seen from either side, and a row has both only
 * when the junction shares the parent's column names.
 */
function groupColumn(
  rows: Record<string, unknown>[],
  junctionColumn: string,
  parentColumn: string | undefined,
): string {
  if (parentColumn === undefined || parentColumn === junctionColumn) return junctionColumn;
  return rows.some((row) => Object.hasOwn(row, junctionColumn) || Object.hasOwn(row, junctionColumn.toLowerCase()))
    ? junctionColumn
    : parentColumn;
}

function groupByRows(
  rows: Record<string, unknown>[],
  key: string | readonly string[],
  rowKey?: string,
): Map<string, Record<string, unknown>[]> {
  const keys = Array.isArray(key) ? key : [key];
  const first = keys[0]!;
  const keyFor = rowKey ?? first;
  const grouped = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const value = rowValue(row, keyFor);
    if (value === null || value === undefined) continue;
    // A composite key groups on every one of its columns.
    const id = keys.length === 1 ? String(value) : JSON.stringify(keys.map((column) => rowValue(row, column)));
    const list = grouped.get(id);
    if (list) list.push(row);
    else grouped.set(id, [row]);
  }
  return grouped;
}

function uniqueValues(rows: Record<string, unknown>[], key: string): Array<string | number | boolean> {
  const values = new Set<string | number | boolean>();
  for (const row of rows) {
    const value = rowValue(row, key);
    if (value === null || value === undefined) continue;
    values.add(value as string | number | boolean);
  }
  return [...values];
}

/**
 * A fetched row's value for a catalog column name, read literally or folded to
 * lower case. `foldKeys` lower-cases a row's keys, while the name comes from
 * the schema cache, which keeps Oracle's and SQL Server's upper case.
 */
function rowValue(row: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(row, key) ? row[key] : row[key.toLowerCase()];
}

/**
 * The values of a (possibly composite) key of a row. A single-column key gives
 * its scalar; a composite key gives the array `foldKeys` built for it (the
 * driver returns a composite key as a row value, which `foldKeys` unfolds into
 * `[x, y]`).
 */
function keyValue(row: Record<string, unknown>, columns: readonly string[]): Array<string | number | boolean | null> {
  if (columns.length > 1) {
    const composite = rowValue(row, compositeKey(columns));
    if (Array.isArray(composite)) return composite as Array<string | number | boolean | null>;
  }
  return columns.map((column) => {
    const value = rowValue(row, column);
    return value === null || value === undefined ? null : (value as string | number | boolean);
  });
}

/** The name `foldKeys` gives the composite key of these columns. */
function compositeKey(columns: readonly string[]): string {
  return columns.join(',');
}

/** The unique, complete key tuples of a (possibly composite) key. */
function uniqueKeyTuples(
  rows: Record<string, unknown>[],
  columns: readonly string[],
): Array<Array<string | number | boolean>> {
  const seen = new Set<string>();
  const tuples: Array<Array<string | number | boolean>> = [];
  for (const row of rows) {
    const values = keyValue(row, columns);
    if (values.some((value) => value === null)) continue;
    const tuple = values as Array<string | number | boolean>;
    const id = JSON.stringify(tuple);
    if (seen.has(id)) continue;
    seen.add(id);
    tuples.push(tuple);
  }
  return tuples;
}

/**
 * The keys the plain embeds a spread holds write on the spread's own rows: the
 * alias of each, which the enclosing level answers beside the spread's columns.
 * A spread nested in a spread renders no key of its own, so it names none here:
 * `spreadColumnNames` already carries the names it lifts.
 */
function spreadNestedKeys(relation: RelationNode): string[] {
  return childEmbeds(relation)
    .filter((child) => child.spread !== true)
    .map((child) => child.alias);
}
