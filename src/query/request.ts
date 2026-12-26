import { DEFAULT_DIALECT, capabilitiesOf } from '../dialects/registry.js';
import { QueryParseError } from './ast.js';
import type {
  ColumnNode,
  FilterNode,
  LogicGroup,
  PreferOptions,
  QueryAST,
  RelationNode,
  SelectNode,
} from './ast.js';
import { isCaseInsensitive, type RelationMeta, type SchemaCache, type TableMeta } from '../db/schema.js';
import { defineSafeProperty, type Dialect } from '../db/knex.js';
import { AnygrestError } from '../errors.js';
import { filterForEntity, filtersFromParams } from '../sql/filters.js';
import { findFilteredRelation, missingRelationHint } from '../sql/read.js';
import { DEFAULT_VALUE, fillPayloadColumns } from '../sql/write.js';
import {
  embeddedParams,
  isControlKey,
  isLogicKey,
  levelWindow,
  parameterRange,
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

/** What `parsePrefer` reads beyond the header (`db-tx-allow-override`). */
type PreferOptions0 = { allowTxOverride?: boolean };

/**
 * What `parseReadQuery` reads beyond the header: `db-tx-allow-override` and
 * `db-aggregates-enabled` (aggregates are off unless the caller sets it).
 */
export type ReadQueryOptions = PreferOptions0 & { dbAggregates?: boolean; dialect?: Dialect };

/**
 * The path of a request exactly as it was sent, still percent-encoded.
 *
 * wai splits the path before decoding it (`ApiRequest.hs:113` passes
 * `pathInfo req` to `getResource`), so a `%2F` stays inside the segment it was
 * written in. The fetch `Request` keeps the URL it was built with in `url`, and
 * the path is sliced out of that string without decoding it — only
 * `new URL().pathname` would normalise escapes away — so this is the raw path,
 * and a request that was handed over already decoded (`/a b`) keeps its spaces.
 */
export function rawRequestPath(request: Request): string {
  const url = request.url;
  const start = url.charCodeAt(0) === 47 ? 0 : url.indexOf('/', url.indexOf(':') + 4);
  const end = url.slice(start).search(/[?#]/);
  return end === -1 ? url.slice(start) : url.slice(start, start + end);
}

/**
 * The query string of a request, every name and value percent-decoded once.
 *
 * `URLSearchParams` drops the pairs of a malformed query entirely, whereas
 * PostgREST decodes each pair on its own and keeps it whatever happens
 * (`QueryParams.hs:179`, `T.decodeUtf8` on every element of the parsed query).
 * `+` is a space, as in `HTTP.parseQueryReplacePlus`.
 */
export function searchParamsOf(rawQuery: string): URLSearchParams {
  const params = new URLSearchParams();
  const query = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  // A raw `#` ends the URL, so it can never be part of the query string.
  const end = query.indexOf('#');
  for (const pair of (end === -1 ? query : query.slice(0, end)).split('&')) {
    if (pair === '') continue;
    const equal = pair.indexOf('=');
    const name = equal === -1 ? pair : pair.slice(0, equal);
    const value = equal === -1 ? '' : pair.slice(equal + 1);
    params.append(decodeQueryComponent(name), decodeQueryComponent(value));
  }
  return params;
}

/** One query-string element as text: `%XX` and `+` read back. */
function decodeQueryComponent(text: string): string {
  const plus = text.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plus);
  } catch {
    // A stray `%` stays as written, like an element PostgREST cannot decode.
    return plus;
  }
}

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
  /** `db-tx-allow-override` and `db-aggregates-enabled` for the read plan. */
  options: ReadQueryOptions = {},
): { query: QueryAST | null; mutation: MutationRequest | null; prefer: ReturnType<typeof parsePrefer>; insertedColumns?: string[] } {
  const prefer = parsePrefer(preferHeaderValue(headers), options);
  const upper = method.toUpperCase();

  if (upper === 'GET' || upper === 'HEAD') {
    return {
      query: parseReadQuery(table, search, headers, schema, options),
      mutation: null,
      prefer,
    };
  }

  const mutationBase = parseMutationBase(search, prefer, table, schema, true, upper !== 'PUT');
  // `Prefer: resolution=...` only applies to inserts; on other methods the
  // parser drops it so `Preference-Applied` is not echoed back.
  if (upper !== 'POST') mutationBase.prefer.resolution = null;

  // `?columns=` names the columns the payload may write, in that order
  // (`ApiRequest.hs` reads it for `POST` and `PATCH`), so every other key of the
  // body is dropped before it reaches a statement.
  const payloadColumns = upper === 'POST' || upper === 'PATCH'
    ? payloadColumnNames(table, search.get('columns'), schema, upper === 'PATCH' ? body : undefined, options.dialect)
    : null;

  if (upper === 'POST') {
    const source = pickWriteColumns(
      normalizeInsertBody(body, prefer.missingIgnore || payloadColumns ? 'ignore' : prefer.missing),
      payloadColumns,
    );
    // `Prefer: ignore-missing`: a row is reduced to the columns the whole batch
    // carries, so a column only some rows name is left to its default.
    // `?columns=` with `Prefer: missing=default` writes the column default
    // of every column a row omits (`applyDefaults`).
    const filled = payloadColumns ? fillPayloadColumns(source, payloadColumns, prefer.missing) : null;
    const rows = filled ?? (!payloadColumns && (prefer.missingIgnore || prefer.missing === 'ignore')
      ? alignInsertColumns(source)
      : source);
    return {
      query: null,
      // Columns written by the insert become the ones read back by the
      // representation (PostgREST puts them on the AST as `columns`).
      mutation: {
        kind: 'insert',
        table,
        rows,
        // An empty payload still writes one row (of defaults): no column is
        // known before the statement, so the written columns are read back.
        base: {
          ...mutationBase,
          ...(rows.length > 0 ? { columns: insertColumns(rows), insertedColumns: insertColumns(rows) } : {}),
        },
      },
      prefer,
      insertedColumns: insertColumns(source),
    };
  }
  if (upper === 'PATCH') {
    return {
      query: null,
      mutation: {
        kind: 'update',
        table,
        patch: pickPatchColumns(normalizePatchBody(body), payloadColumns),
        base: { ...mutationBase, ...(payloadColumns ? { columns: payloadColumns } : {}) },
      },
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

export function parseReadQuery(  table: string,
  search: URLSearchParams,
  headers?: Headers,
  schema?: Pick<SchemaCache, "table" | "key">,
  preferOptions: ReadQueryOptions = {},
): QueryAST {
  const { options, applyControls } = selectOptions(table, schema);
  // A control of an aliased embed (`the_tasks.order` on `the_tasks:tasks`) is
  // recognised by the alias the select defines, not by what it resolves to.
  const aliases = new Set(
    [...(search.get('select') ?? '').matchAll(/(?:^|[(,])\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((match) => match[1]!),
  );
  // The keys the request planned as controls are exactly those `parseEmbeddings`
  // builds from this query string; matching the whole key keeps a cast column
  // (`id::text=eq.1`) a filter. A control named after an embed the select does
  // not alias under that name (`the_tasks.order` on `the_tasks:projects`) is
  // still a control: `parseEmbeddings` plans it, and reading it as a filter
  // here would fail parsing before the embed could refuse it (`PGRST108`).
  const plannedControls = new Set(controlKeys(search, table, schema));
  // An embedded `order` is a control (`parseEmbeddings`): `pRequestOrder`'s
  // value is planned as an order list only (QueryParams.hs:169,273-278), so
  // `comments.order` is not a filter key. The column names inside the list are
  // filters of that embed like any other key, so they are validated there.
  const orderKeys = new Set(sqlOrderControls(search));
  const query = parseQuery(search, {
    ...options,
    // Aggregates are off unless the server enables them; the parser refuses
    // them with `PGRST123` before the rest of the request is validated.
    dbAggregates: preferOptions.dbAggregates === true,
    ...(aliases.size > 0 ? { isControlName: (name: string) => aliases.has(name) } : {}),
    ...(plannedControls.size > 0 || orderKeys.size > 0
      ? {
          isControlKey: (key: string) => plannedControls.has(key) || orderKeys.has(key),
        }
      : {}),
  });
  const embeddings = parseEmbeddings(search, schema, table);
  applyControls(query.select, embeddings);
  applyNestedOrderControls(query.select, embeddings, search, schema, table);
  applyNestedControlFilters(query.select, embeddings, schema);
  // After the selects are parsed, so a term is matched against real columns
  // (a logic term naming an embed column is that embed's, not this table's).
  // A term naming a whole embed (`or=(clientinfo.not.is.null,…)`) stays in the
  // tree of this level, so the rewrite below sees it and makes it an
  // `EXISTS` test (`Plan.hs:1026-1041`).
  const wholeEmbedded = applyLogicGroups(query.select, embeddings, schema, search, table, query.filters);
  if (wholeEmbedded !== undefined && wholeEmbedded !== null) {
    const existing: FilterNode | null = query.filters ?? null;
    query.filters = existing === null
      ? wholeEmbedded
      : { kind: 'logic', operator: 'and', negated: false, children: [existing, wholeEmbedded] };
  }
  // `?select=…,clients()&clients=not.is.null` tests the whole embed, not a
  // column of this table (`Plan.hs:1026-1041`): the filter is rewritten before
  // anything validates it as a column.
  const nullEmbedded = applyNullEmbedFilters(query.select, query.filters);
  if (nullEmbedded !== query.filters) query.filters = nullEmbedded;
  const prefer = parsePrefer(preferHeaderValue(headers), preferOptions);
  const withCount = prefer.count ? { ...query, count: prefer.count } : query;
  const { filters: ambient, logic: ambientLogic, paths: ambientPaths } = parseAmbientFiltersWithLogic(
    search,
    table,
    schema,
  );
  const ast: QueryAST = {
    ...withCount,
    ...(prefer.handling ? { handling: prefer.handling } : {}),
    ...(prefer.invalidPreferences ? { invalidPreferences: prefer.invalidPreferences } : {}),
    table,
    embeddings,
    ...(ambient.size > 0 ? { ambientFilters: ambient } : {}),
    ...(ambientPaths.size > 0 ? { ambientFilterPaths: ambientPaths } : {}),
    ...(ambientLogic.size > 0 ? { ambientLogic } : {}),
  };
  // PostgREST plans every filter (root and embedded) before building SQL, so an
  // unknown column or a duplicated key is refused there too. Root filters were
  // already planned by `parseQuery`; only the controls are checked here.
  // The embeds are resolved first, like `addRels`, so a partition child named in
  // the select is `PGRST200` and not `PGRST204` for its filter columns.
  refuseMissingEmbeds(ast, query.select, schema);
    validateFilterRequest(ast, search, schema);
  
  return ast;
}

/**
 * `<partition child>` in the select on its partition parent.
 *
 * A partition child is not in the schema cache (PostgREST's `not
 * c.relispartition`), so the embed no relation resolves to. PostgREST resolves
 * the embeds (`Plan.hs` `addRels`, `findRel` answers `PGRST200`) before it
 * plans the filters, so such a request never reaches `PGRST204` for the child's
 * columns read as columns of the routed table (`QuerySpec.hs` "cannot request
 * partitions as children from a partitioned table").
 */
function refuseMissingEmbeds(
  query: QueryAST,
  select: readonly SelectNode[],
  schema?: SchemaLookup & { schema?: string },
): void {
  const table = schema?.table(query.table);
  if (!table || !schema) return;
  const embed = missingEmbed(query.table, select, schema);
  if (embed === undefined) return;
  throw new AnygrestError(
    400,
    'PGRST200',
    `Could not find a relationship between '${query.table}' and '${embed}' in the schema cache`,
    `Searched for a foreign key relationship between '${query.table}' and '${embed}' in the schema '${schema.schema ?? ''}', but no matches were found.`,
    missingRelationHint(table, embed, schema),
  );
}

/**
 * The first embed of the select tree no relation of the routed table resolves
 * to (`Plan.hs` `findRel`): a table the schema cache does not know, such as a
 * partition child.
 */
export function missingEmbed(
  table: string,
  select: readonly SelectNode[],
  schema: SchemaLookup,
): string | undefined {
  const parent = schema.table(table);
  if (!parent) return undefined;
  return missingEmbedOf(parent, select, schema);
}

/**
 * The name of the first embed of `nodes` that no relation of `parent` resolves
 * to. An embed nests from the table it resolves to (`Plan.hs` `addRels` keeps
 * walking the children from the relation's far table), so the walk follows the
 * same path the plan does.
 */
function missingEmbedOf(
  parent: TableMeta,
  nodes: readonly SelectNode[],
  schema: Pick<SchemaCache, 'table'>,
): string | undefined {
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    const resolution = relationNameResolution(schema, parent, node.table, true);
    // A written name that names a foreign key of the parent (`client`, next to
    // the `client` foreign key) resolves to that key's far table even when a
    // table of the same name exists: `Plan.hs` `findRel` looks the relation up
    // before the table.
    const related =
      resolution?.table ??
      (() => {
        const own = [...parent.forward, ...parent.reverse].find(
          (rel) => rel.junction === undefined && rel.name === node.table,
        );
        return own === undefined ? undefined : parent.forward.includes(own) ? own.targetTable : own.sourceTable;
      })() ??
      (schema.table(node.table) !== undefined && resolvesToTable(parent, node.table, schema) ? node.table : undefined);
    if (related === undefined) return node.table;
    const child = schema.table(related);
    const nested = child ? missingEmbedOf(child, node.children, schema) : undefined;
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * The `order` control keys of a request (`comments.order`, `the_tasks.order`,
 * and a nested embed's `tasks.users.order`), the only keys whose value is an
 * order list. The terms inside the list are not keys; a `comments.name.eq.x`
 * term reaches the planner like any other parameter.
 */
function sqlOrderControls(search: URLSearchParams): string[] {
  const keys: string[] = [];
  for (const key of search.keys()) {
    const dot = key.lastIndexOf('.');
    if (dot !== -1 && key.slice(dot + 1) === 'order') keys.push(key);
  }
  return keys;
}

/**
 * The embed path of every `<path>.order` parameter (`tasks.users.order` is
 * `[tasks, users]`), with the fields its order list names.
 */
function orderControls(search: URLSearchParams): Array<{ path: string[]; order: string }> {
  const controls: Array<{ path: string[]; order: string }> = [];
  for (const [key, value] of search.entries()) {
    const dot = key.lastIndexOf('.');
    if (dot === -1 || key.slice(dot + 1) !== 'order') continue;
    controls.push({ path: key.slice(0, dot).split('.'), order: value });
  }
  return controls;
}

/**
 * Applies every embedded order at the embed its path names, the way
 * `updateNode` does (`Plan.hs:1083-1097`): one step of the path at a time, the
 * innermost matched node receiving the order. `tasks.users.order` orders
 * `users` within `tasks`, never `tasks` itself.
 *
 * `parseEmbeddings` files a nested key under its first step, so
 * `tasks.users.order` becomes an `order` *filter* of the `tasks` control
 * (`order=name.desc`, read as `order eq name.desc`); it is removed from there
 * and applied to the node the path names. A path the select does not embed is
 * left to `buildEmbeddedFilterMap`, which answers `PGRST108`.
 */
function applyNestedOrderControls(
  select: SelectNode[],
  embeddings: EmbeddedControl[],
  search: URLSearchParams,
  schema?: SchemaLookup,
  table?: string,
): void {
  for (const { path, order } of orderControls(search)) {
    const [first] = path;
    if (first === undefined) continue;
    const root = findFilteredRelation(schema ?? { table: () => undefined }, table ?? '', select, [first]);
    if (!root) continue;
    // `tasks.order` is the `tasks` embed's own order; `tasks.users.order` reaches
    // into the `tasks` embed and sets the order of the `users` embed inside it.
    const rest = path.slice(1);
    const nested = rest.length === 0
      ? root
      : findFilteredRelation(schema ?? { table: () => undefined }, root.table, root.children, rest);
    if (!nested) continue;
    // `order` is the last step, so the misfiled filter's name is `<path>.order`.
    const misfiled = [...path, 'order'].join('.');
    const outer = embeddings.find((control) => control.table === root.alias);
    if (outer) {
      delete outer.filters[misfiled];
      outer.filterList = outer.filterList?.filter(([key]) => key !== misfiled);
    }
    nested.orders = parseOrder(order);
  }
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
 *
 * PostgREST classifies a parameter by its last dotted segment
 * (`QueryParams.hs` `isFilter`): `order`, `limit`, `offset`, `and` and `or` are
 * embed controls wherever they appear (`employees.order=name`), while `select`,
 * `columns` and `on_conflict` are reserved as a whole. A control named after the
 * routed table itself (`files.order=filename`) is that table's own control and
 * must not be read as an embed of a table that is not embedded (`PGRST108`).
 */
function isRootFilterKey(
  key: string,
  isRelation: (name: string) => boolean,
  table?: string,
  embed?: (name: string) => unknown,
  aliases?: ReadonlySet<string>,
): boolean {
  if (key === 'apikey') return false;
  const last = key.slice(key.lastIndexOf('.') + 1);
  // `<embed>.not.order=` is a control of the embed, like `<embed>.order=`.
  const negated = key.slice(0, key.lastIndexOf('.')).endsWith('.not');
  if (!EMBEDDABLE_CONTROLS.has(last) && !(negated && LOGIC_PARAMS.has(last))) {
    return !ROOT_RESERVED_PARAMS.has(key);
  }
  const head = logicHead(key.slice(0, key.lastIndexOf('.')));
  // A control the request planned on an embed (`the_tasks.order` on
  // `the_tasks:tasks`) is that embed's, whatever the name resolves to.
  if (embed?.(head)) return false;
  // An alias names a planned embed, so a term over it is that embed's too.
  if (aliases?.has(logicHead(head))) return false;
  if (head === table) return false;
  // `projects.order` is an embed control only when `projects` can be embedded;
  // otherwise it is an ordinary (unknown column) filter of the routed table.
  return !isRelation(logicHead(head));
}

/** Parameters whose last dotted segment is an embed control, not a filter. */
const EMBEDDABLE_CONTROLS = new Set(['order', 'limit', 'offset', 'and', 'or']);

/** Parameters reserved as a whole (`QueryParams.hs` `reserved`). */
const ROOT_RESERVED_PARAMS = new Set(['select', 'columns', 'on_conflict']);

const isEmbedNull = (node: FilterNode): boolean => node.kind === 'embed-null';

/**
 * Rewrites a level's `is.null` / `not.is.null` filters that name one of its
 * direct embeds into a whole-embed null test (`Plan.hs:1026-1041`
 * `addNullEmbedFilters`).
 *
 * Only the level's own filters are scanned; a child's are its own level's. A
 * filter inside a logic group is rewritten too, because the group is still the
 * same level's; one under a `not` is not (`addNullEmbedFilters` recurses into
 * `CoercibleExpr` only). A filter with a JSON path or a cast is never an embed
 * test (`cfJsonPath = []`), and neither is a name that is no embed of this
 * level, which stays a column filter for the engine to refuse.
 */
export function applyNullEmbedFilters(nodes: SelectNode[], filters: FilterNode | null | undefined): FilterNode | null {
  if (!filters) return null;
  const embeds = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    embeds.add(node.alias);
    if (node.alias === node.table) embeds.add(node.table);
  }
  if (embeds.size === 0) return filters;
  const rewrite = (node: FilterNode): FilterNode => {
    if (node.kind === 'logic') {
      // An `or` whose operands are the embeds as a whole leaves the level: the
      // tree tests one embed per operand (`Plan.hs:1026-1041`), which the
      // whole-embed nodes below express directly.
      if (node.operator === 'or' && node.children.length > 1 && node.children.every(isEmbedNull)) {
        return { ...node, children: node.children };
      }
      return { ...node, children: node.children.map(rewrite) };
    }
    if (node.kind === 'not') return { ...node, child: rewrite(node.child) };
    if (node.kind !== 'condition') return node;
    if (node.jsonPath !== undefined || node.cast !== undefined) return node;
    if (node.operator !== 'is' && node.operator !== 'not.is') return node;
    if (node.value !== null) return node;
    const name = node.column;
    if (name.includes('->') || name.includes('.')) return node;
    if (name !== name.trim() || name.includes('::')) return node;
    if (!embeds.has(name)) return node;
    return { kind: 'embed-null', alias: name, negated: node.operator === 'not.is' };
  };
  return rewrite(filters);
}

/**
 * Checks the filters of a query against the schema cache: the routed table's
 * own filters and every embed named by a control (`comments.body=eq.x`).
 */
function validateFilterRequest(
  query: QueryAST,
  search: URLSearchParams,
  schema?: SchemaLookup,
): void {
  if (!schema) return;
  const dialect = (schema as { dialect?: string }).dialect ?? DEFAULT_DIALECT;
  const isRelation = relationMatcher(query.table, schema);
  const entityFilters: Array<{ table: string; filters: FilterNode | null }> = [
    { table: query.table, filters: query.filters },
  ];
  // An ambient filter (`comments.body=eq.x` applied to the embed) fails on the
  // table it lands on; without an embed it is the routed table that answers.
  const routedKeys = new Set<string>();
  for (const [table] of query.ambientFilters ?? []) {
    for (const [key, value] of search.entries()) {
      if (routedToEmbed(key, value, table)) routedKeys.add(key);
    }
  }
  // Controls are planned on their embed under the name the request used
  // (`the_tasks.order` on `the_tasks:tasks`), so the requested name counts too.
  for (const control of query.embeddings ?? []) {
    for (const [key, value] of search.entries()) {
      if (routedToEmbed(key, value, control.requestedName ?? control.table)) routedKeys.add(key);
    }
  }
  // An embed the request aliases (`my_projects:projects(...)`) is addressed by
  // its alias in a logic term too, though no relation resolves to the alias.
  const aliasNames = new Set(
    [...(search.get('select') ?? '').matchAll(/(?:^|[(,])\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((match) => match[1]!),
  );
  const planned = (name: string): unknown =>
    (query.embeddings ?? []).find(
      (control) => control.table === name || (control.requestedName ?? control.table) === name,
    );
  const plannedByRequest = new Set(controlKeys(search, query.table, schema));
  for (const [key, value] of search.entries()) {
    // A key already routed to an embed (`comments.body`, or a term of a logic
    // tree) was planned with that embed; planning it as a root filter would
    // read the embed name as a column with a dotted operator.
    if (routedKeys.has(key)) continue;
    // `projects.limit` / `projects.offset` are the embed's ranges, not filters
    // of the routed table: `QueryParams.hs:194-196` (`endingIn`/`reserved`)
    // classifies a parameter by its last segment, so these never reach
    // `qsFilters` and are planned on the embed by `Plan.hs:1044-1052`
    // (`addRanges`) — even when the select does not embed that name, where
    // upstream fails with `PGRST108` (`NotEmbedded`), not `PGRST204`.
    if ((key.endsWith('.limit') || key.endsWith('.offset')) && key !== 'limit' && key !== 'offset') continue;
    // A logic tree that names an embed (`or=(projects.name.eq.x,...)`, under the
    // embed's table or its alias) carries no key the routing above could match:
    // its terms are the embed's (`applyLogicGroups`), never filters of this table.
    if (LOGIC_PARAMS.has(key)) {
      const terms = embeddedParams(value).map((term) => term.table);
      if (terms.length > 0 && (terms.every((name) => aliasNames.has(name)) || terms.every((name) => planned(name)))) {
        continue;
      }
    }
    // A group of an embed's own select (`children.gChildren.or=`) was planned
    // with the nested embed (`applyLogicGroups`), not with this table.
    if (plannedByRequest.has(key) && LOGIC_PARAMS.has(key.slice(key.lastIndexOf('.') + 1))) continue;
    if (!isRootFilterKey(key, isRelation, query.table, planned, aliasNames)) continue;
    const root = filtersFromParams({ [key]: value }, new Set<string>());
    const target = relationForFilterKey(key, query.table, schema, isRelation);
    // `?select=…,clients()&clients=not.is.null` tests the whole embed, which
    // `parseReadQuery` already rewrote on the tree; the same rewrite applies to
    // the per-key filters planned here (`Plan.hs:1026-1041`).
    const nulled = target === undefined ? applyNullEmbedFilters(query.select ?? [], root) : root;
    entityFilters.push({ table: target ?? query.table, filters: nulled });
  }
  for (const control of query.embeddings ?? []) {
    // A group of a nested embed (`children.gChildren.or=`) was planned with that
    // embed; here it would read the embed name as a prefixed column.
    const parsed = parseEmbeddedFilters(control);
    // An embed's filters test *its* direct embeds the same way
    // (`child_entities.grandchild_entities=not.is.null`), and its own select is
    // where those names are known (`Plan.hs:1026-1041`).
    const node = findRelation(query.select, control.requestedName ?? control.table);
    const filters = node === undefined ? parsed : applyNullEmbedFilters(node.children, parsed);
    if (filters) entityFilters.push({ table: control.table, filters });
    // `comments.order=name.desc` names a column of `comments` that must exist
    // even though its parameter is planned as an order list (QueryParams.hs:169,
    // 273-278); `pRequestOrder` reads the same field grammar as a filter key.
    // An alias (`a:tasks`) has no columns to check: the planner resolves the
    // embed's name first and the request fails there if it does not.
    const ordered = aliasNames.has(control.requestedName ?? control.table)
      ? null
      : embedOrderFilters(control);
    if (ordered) {
      const nulled = node === undefined ? ordered : applyNullEmbedFilters(node.children, ordered);
      if (nulled) entityFilters.push({ table: control.requestedName ?? control.table, filters: nulled });
    }
  }
  for (const [table, filters] of query.ambientFilters ?? []) {
    // An ambient filter is one routed to `table` by a control path
    // (`child_entities.grandchild_entities=…`); it tests `table`'s own embeds.
    const node = findRelation(query.select, table);
    const nulled = node === undefined ? filters : applyNullEmbedFilters(node.children, filters);
    if (nulled) entityFilters.push({ table, filters: nulled });
  }
  for (const entry of entityFilters) {
    // The cache's `table()` reports the computed columns too, which a filter or
    // an order may name (`QuerySpec.hs:587-600`).
    validateFilters(entry.filters ?? null, entry.table, schema as unknown as FilterSchema, dialect, spreadAliasesOf(query.select ?? []));
  }
}

/** The names a select spreads: their filters address the embed, not a column. */
function spreadAliasesOf(select: ReadonlyArray<{ kind: string }>): Set<string> {
  const names = new Set<string>();
  for (const node of select) {
    const relation = node as { kind: string; alias?: string; table?: string; spread?: boolean };
    if (relation.kind !== 'relation' || relation.spread !== true) continue;
    if (relation.alias) names.add(relation.alias);
    if (relation.table) names.add(relation.table);
  }
  return names;
}

/** The relation a `<embed>.not.or` control names: `comments.not` -> `comments`. */
function logicHead(head: string): string {
  return head.endsWith('.not') ? head.slice(0, head.length - '.not'.length) : head;
}

/**
 * The columns an embedded `order` control names, planned as conditions so an
 * unknown one is refused rather than read as a filter or dropped. Only the
 * columns are kept; a direction or nulls part is not a key of its own.
 *
 * A related term (`clients(name)`, `trash_details(jsonb_col->key)`) is not a
 * column of this embed at all: it sorts by another embed's column, which
 * `relationOrders` resolves (and refuses when it is not a to-one relation).
 */
function embedOrderFilters(control: { order?: string }): FilterNode | null {
  const params = new URLSearchParams();
  for (const order of parseOrder(control.order ?? '')) {
    // A term naming an embed has its own column validated there.
    if (order.foreignTable !== undefined) continue;
    params.append(order.column, 'eq.');
  }
  if ([...params.keys()].length === 0) return null;
  return parseFilters(params);
}

/** Whether a parameter was already planned with an embedded table. */
function routedToEmbed(key: string, value: string, embed: string): boolean {
  if (key === embed || key.startsWith(`${embed}.`)) return true;
  return LOGIC_PARAMS.has(key) && embeddedParams(value).some((term) => term.table === embed);
}

/** The embed a dotted filter key targets, if the key names a reachable relation. */
function relationForFilterKey(
  key: string,
  table: string,
  schema: SchemaLookup,
  isRelation: (name: string) => boolean,
): string | undefined {
  const dot = key.indexOf('.');
  if (dot === -1) return undefined;
  const head = key.slice(0, dot);
  // A key that is a column of the routed table (`posts.title`) stays on it.
  if (schema.table(table)?.columns.some((column) => column.name === head)) return undefined;
  if (isRelation(head)) return head;
  // A relation name (`projects_client_id_fkey.id`) lands on its table.
  return relationNameResolution(schema, schema.table(table), head)?.table;
}

/**
 * Parser options for a select: a relation name resolves against the schema, and
 * its embedding controls (`comments.select=...`) nest from that relation.
 */
function selectOptions(
  table: string,
  schema?: SchemaLookup & Pick<SchemaCache, 'key'>,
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
          (name) => relationNameResolution(schema, schema.table(path[path.length - 1] ?? table), name, true),
        ),
        // A relation name that is not a table (constraint / fk column /
        // junction) embeds the table it relates to, selected by that hint.
        resolveTable: (name, depth) =>
          relationNameResolution(
            schema,
            // The embed is parsed one level below its parent, so the parent is
            // the table at this depth (`paths` is built as the tree is walked).
            schema.table(path[Math.min(depth ?? 0, path.length - 1)] ?? table),
            name,
            true,
          ),
        // An embed's aggregate shorthand (`comments(count)`) names no column.
        // Engines that fold identifiers report their columns upper-case
        // (`BODY`), so the name is compared the way the cache keys tables.
        // Engines that fold identifiers report their columns upper-case
        // (Oracle's `BODY`), so the name is compared the way the cache keys tables.
        isColumn: (tableName, column) =>
          schema.table(tableName)?.columns.some((each) => schema.key(each.name) === schema.key(column)) ?? false,
        hasTable: (name) => schema.table(name) !== undefined,
        table,
        // `the_tasks.order` on `the_tasks:tasks` is a control of the alias,
        // even though the name resolves to the `tasks` table.
        // `the_tasks.order` on `the_tasks:tasks` is a control of the alias,
        // even though the name resolves to the `tasks` table; `parseReadQuery`
        // adds it once the select is known.
      }
    : {};
  const applyControls = (nodes: SelectNode[], controls: EmbeddedControl[], startPath?: string[]): void => {
    // The embedding of `comments` lives at `path`, so its own select nests from
    // there (`comments.select=posts(...)`), not from the route.
    const depth = startPath && startPath.length > 1 ? startPath.length : undefined;
    applyEmbeddings(nodes, controls, {
      ...(options.isRelationDepth ? { isRelationDepth: options.isRelationDepth } : {}),
      ...(depth !== undefined ? { startDepth: depth } : {}),
      ...(options.resolveTable ? { resolveTable: options.resolveTable } : {}),
      ...(options.dbAggregates !== undefined ? { dbAggregates: options.dbAggregates } : {}),
    });
  };
  return { options, applyControls };
}

/**
 * The query-string keys that name an embedding control for `table`: the
 * `<embed>.<control>` form of every parameter `parseEmbeddings` plans.
 */
function controlKeys(
  search: URLSearchParams,
  table: string,
  schema?: SchemaLookup,
): string[] {
  const keys: string[] = [];
  const aliases = selectAliases(search);
  for (const key of search.keys()) {
    // A group of an embed's own select (`children.gChildren.or`) is the nested
    // embed's, planned with it: `QueryParams.hs` selects a logic parameter by
    // the last step of its key, so its first step never has to resolve here.
    const dot = key.lastIndexOf('.');
    if (dot !== -1 && LOGIC_PARAMS.has(key.slice(dot + 1))) {
      keys.push(key);
      continue;
    }
    const segments = schema ? splitSegments(key, schema) : key.split('.');
    if (segments.length < 2) continue;
    if (segments.some((segment) => aliases.has(segment))) {
      keys.push(key);
      continue;
    }
    if (controlEmbed(segments, schema, table) === 'not') continue;
    keys.push(key);
  }
  return keys;
}

/**
 * The names a select aliases (`my_projects:projects(...)`), at any depth.
 */
function selectAliases(search: URLSearchParams): Set<string> {
  return new Set(
    [...(search.get('select') ?? '').matchAll(/(?:^|[(,])\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((match) => match[1]!),
  );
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
  schema?: SchemaLookup,
): Map<string, FilterNode> {
  return parseAmbientFiltersWithLogic(search, table, schema).filters;
}

/**
 * Same split as `parseAmbientFilters`, keeping the logic groups
 * (`comments.or=(...)`) apart, one `FilterNode` per repeated parameter, so
 * none of them is overwritten. `paths` keeps the embed path of each one so a
 * path the select does not embed can be refused (`PGRST108`).
 */
export function parseAmbientFiltersWithLogic(
  search: URLSearchParams,
  table: string,
  schema?: SchemaLookup,
): {
  filters: Map<string, FilterNode>;
  logic: Map<string, FilterNode[]>;
  paths: Map<string, string[]>;
} {
  const ambient = new Map<string, FilterNode>();
  const ambientLogic = new Map<string, FilterNode[]>();
  // The filter path each embed was addressed by (`projects.tasks2.name`).
  const paths = new Map<string, string[]>();
  if (!schema) return { filters: ambient, logic: ambientLogic, paths };
  const root = schema.table(table);
  if (!root) return { filters: ambient, logic: ambientLogic, paths };

  const reachable = reachableTables(root, schema);
  const isRelation = relationMatcher(table, schema);
  const params = new Map<string, Record<string, string>>();
  const collect = (segments: string[], rest: string, value: string, negated = false, logical = false): void => {
    if (segments.length < 2 || rest === '') return;
    const name = embedTarget(segments, schema, root.name);
    // A top-level logic term naming a column (`name.not.is.null` inside
    // `and=(…)`) is filed by the loop below at its own path (empty), not as a
    // filter of a table that happens to have the column's name.
    if (!logical && segments.length === 2 && relationNameResolution(schema, root, name) !== undefined) return;
    // `<embed>.not.or=` names the embed with a `not.` segment of its own.
    const embedName = rest.startsWith('not.') ? embedTarget([name, 'not'], schema, root.name) : name;
    // `not` starts a top-level negation; controls never use a nested name.
    if (name === 'not') return;
    const meta = schema.table(name);
    if (!meta || meta.name === root.name || !reachable.has(meta.name)) return;
    // A table that is never embedded in this request is `PGRST108`, raised when
    // the controls are applied (`buildEmbeddedFilterMap`).
    if (rest === 'or' || rest === 'and' || rest === 'not.or' || rest === 'not.and') {
      // The groups are applied to the embed by `applyLogicGroups`; parsing them
      // here would turn a term of another embed (`comments.id.eq.2`) into a
      // column filter of this one.
      return;
    }
    // `comments.select` and friends are controls, not filters. A control only
    // belongs to a table the request actually embeds (`PGRST108` otherwise).
    if (CONTROL_PARAMS.has(rest)) {
      const target = embedReachableTable(schema, root, name);
      if (target && isRelation(target)) params.set(name, params.get(name) ?? {});
      return;
    }
    // A two-segment key (`posts.comments.id`) names an embed of this embed. The
    // path may stop at a step the select does not embed; the first step past
    // the select's own tree is the resource `addFilters` names
    // (`Plan.hs:1083-1086`), which is checked against the select when the
    // filters are applied.
    if (rest.includes('.')) {
      const embedPath = segments.slice(0, -1);
      const previous = paths.get(name);
      if (!previous || embedPath.length > previous.length) paths.set(name, embedPath);
      return;
    }
    const controlPath = paths.get(name);
    if (!controlPath) paths.set(name, [segments[0]!]);
    const controls = params.get(name) ?? {};
    const shown = negated ? `not.${rest}` : rest;
    // Every occurrence is collected (a repeated key is two AND-ed conditions,
    // `Plan.hs` addFilterToLogicForest); `params` keeps the first for the
    // callers that read a single value.
    if (!(shown in controls)) defineSafeProperty(controls, shown, value);
    params.set(name, controls);
  };
  for (const [key, value] of search.entries()) {
    const segments = splitSegments(key, schema);
    if (segments.length < 2) continue;
    collect(segments, segments.slice(1).join('.'), value);
  }

  // A logic term naming an embed column (`or=(comments.body.ilike.x,id.eq.9)`)
  // is dropped from the root filter tree and re-applied to its embed. A
  // `not.or` / `not.and` tree keeps its `not.` prefix on the term.
  for (const key of LOGIC_PARAMS) {
    const negateKey = key.startsWith('not.');
    for (const value of search.getAll(key)) {
      for (const term of embeddedParams(value)) {
        // A term of this table's own tree (`name.not.is.null`) carries no
        // path: `parseQuery` already read it into the root filters.
        if (term.table === '') continue;
        const segments = [term.table, ...term.key.split('.')];
        collect(segments, term.key, term.value, negateKey !== term.negated, true);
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
  return { filters: ambient, logic: ambientLogic, paths };
}

const CONTROL_PARAMS = new Set(['select', 'order', 'limit', 'offset']);
const LOGIC_PARAMS = new Set(['or', 'and', 'not.or', 'not.and']);

/** A `->` / `->>` JSON access, which no embed control can be named by. */
const JSON_PATH = /-{1,2}>/;
const MAX_RELATION_NAME_SEGMENTS = 3;

/** Splits a dotted key into segments, unless it is a JSON path. */
function splitSegments(key: string, schema: SchemaLookup): string[] {
  const first = key.indexOf('.');
  if (first !== -1 && JSON_PATH.test(key.slice(0, first))) return [key];
  return key.split('.');
}

/**
 * The embed a parameter names and the rest of the key. PostgREST allows the
 * embed to be written as `schema.table` (`test.departments.order=…`); a table
 * of the served schema is never taken for the embed's schema.
 */
function namespaceParam(
  segments: string[],
  schema: SchemaLookup,
): { table: string; rest: string } {
  const first = segments[0] ?? '';
  if (segments.length > 1 && !schema.table(first) && schema.table(segments[1] ?? '') !== undefined) {
    return { table: segments[1]!, rest: segments.slice(2).join('.') };
  }
  return { table: first, rest: segments.slice(1).join('.') };
}

/**
 * The part of the schema cache a request is resolved against: its tables, and
 * the computed relationships that are not tables of it.
 */
export type SchemaLookup = Pick<SchemaCache, 'table'> &
  Partial<Pick<SchemaCache, 'computedRelations' | 'key'>>;

/**
 * Relation names an embed may borrow from its foreign key instead of naming a
 * table (PostgREST legacy target names, `Plan.hs:702-712`): the constraint, the
 * fk column and the junction table that define the only relation between the
 * parent and some table.
 */
export function relationNameResolution(
  schema: SchemaLookup,
  parent: TableMeta | undefined,
  item: string,
  /** `true` for a select item, whose name may also be a key column of the parent. */
  isEmbed = false,
): { table: string; hints?: string[] } | undefined {
  if (!parent) return undefined;
  // An explicit `!hint` already names the relation; nothing to rewrite.
  const bang = item.indexOf('!');
  if (bang !== -1) return undefined;
  const name = item;
  // Oracle spells unquoted columns upper-case (`COUNTRY_ID`) while the request
  // writes `country_id`; names the engine matches without regard to case
  // compare through the cache's key.
  const sameName = (a: string, b: string): boolean =>
    a === b || (schema.key !== undefined && schema.key(a) === schema.key(b));
  // A computed relationship is addressed by its function's name; the embed
  // reads the function's result type but keeps the name (`SchemaCache.hs:175`).
  // `computed_videogames` names a function and a plain column of `designers`
  // alike, so for a select item the function wins over the column.
  const resolvesComputed = hasComputedRelation(parent.name, name, schema);
  // `Plan.hs:679-686`: a self reference names its many-to-one row after the
  // key column and its one-to-many row after the table itself, so the table
  // name is a relation here even though `test` is also a table. The far end is
  // the parent in both directions, so no row carries the name as a constraint.
  if (name === parent.name && parent.forward.some((relation) => relation.junction === undefined && relation.targetTable === parent.name)) {
    return { table: parent.name };
  }
  if (schema.table(name) !== undefined) return resolvesComputed ? { table: name } : undefined;
  if (resolvesComputed) return { table: name };
  const candidates: Array<{ table: string; hint: string }> = [];
  // A foreign key named directly (`?select=projects_client_id_fkey(*)`) selects
  // the relation it defines, even when the tables share several keys. The
  // relation can be named by its constraint, by the key column the parent
  // holds, or by the column the key points at — `country?select=name,id(name)`
  // names the reverse relation through `capital.country_id → country.id`
  // (`QuerySpec.hs:843-861`). A column the parent owns is a plain column unless
  // it is the target of a select item, so `or=(id.eq.99)` stays a column.
  const ownColumn = !isEmbed && parent.columns.some((column) => column.name === name);
  // `Plan.hs:652-663` matches a column only when the far table is not a view
  // (`not relFTableIsView`): a view standing in for the key's table repeats
  // the key under the same constraint and column names, so counting it would
  // make one key look like several. A self reference is exempt
  // (`Plan.hs:675-694`): both ends are the parent, so a view standing in for
  // it (`job` over the private `job` table) is the ordinary case, not a second
  // reading of the same key.
  const byKey = [...parent.forward, ...parent.reverse].filter(
    (relation) =>
      relation.junction === undefined &&
      (isSelfReference(parent, relation) || !farIsView(parent, relation)) &&
      (sameName(relation.name, name) ||
        // A row that has reached this table had its columns swapped with its
        // ends (`addInverseRels`, `inverseRow`), so its `sourceColumn` is this
        // *parent's* key and its `targetColumn` the far one. A filter term must
        // never read the swapped column as a name, or `/users?select=id,posts(*)`
        // turns every `id` into an embed of itself. A select item may:
        // `Plan.hs:652` `matchFKRefSingleCol` reads the far side of the key,
        // which is `sourceColumn` on a row that reached this table, and
        // `matchFKSingleCol` reads the side the parent holds.
        ((relation.role === 'forward' || isEmbed) && sameName(relation.sourceColumn, name)) ||
        ((!ownColumn || isEmbed) && sameName(relation.targetColumn, name))),
  );
  const keyTables = new Set(byKey.map((relation) => farTableOf(parent, relation)));
  if (keyTables.size === 1) {
    // The related table is the far side of the key from this table.
    const key = byKey[0]!;
    // A column of the parent embeds that key's far table, but the written name
    // is not a hint: it is the target text `Plan.hs:683-694` reads in its
    // hintless branch (`matchFKSingleCol`), and it is what tells a self
    // reference's two rows apart (`parent(*)` is the many-to-one row, the
    // table's own name the one-to-many one).
    return { table: farTableOf(parent, key), ...(sameName(name, key.sourceColumn) ? {} : { hints: [name] }) };
  }
  for (const relation of parent.forward) {
    if (relation.junction) {
      // The junction table names the many-to-many relation it joins through;
      // its far table is the related one whichever direction the pair is read
      // in (`sites → big_projects` through `jobs`).
      const related = farTableOf(parent, relation);
      if (relation.junction.table === name && related !== parent.name) {
        candidates.push({ table: related, hint: name });
      }
      continue;
    }
    const table = relation.targetTable === parent.name ? relation.sourceTable : relation.targetTable;
    if (table === parent.name) continue;
    if (sameName(relation.name, name) || sameName(relation.sourceColumn, name)) {
      // Same rule as `byKey`: a view standing in for the far table does not
      // make its key name a relation of its own.
      if (!farIsView(parent, relation)) candidates.push({ table, hint: relation.name || relation.sourceColumn });
    }
  }
  if (candidates.length === 0) return undefined;
  const tables = new Set(candidates.map((candidate) => candidate.table));
  if (tables.size !== 1) return undefined;
  return { table: candidates[0]!.table, hints: [candidates[0]!.hint] };
}

/** `Plan.hs:675-694`: both ends of the key are the parent itself. */
function isSelfReference(parent: TableMeta, relation: RelationMeta): boolean {
  return relation.sourceTable === parent.name && relation.targetTable === parent.name;
}

/**
 * Whether the table at the far end of `relation`, seen from `parent`, is a view
 * that stands in for a table (`Plan.hs:652-663`: `relFTableIsView`). A relation
 * derived through a view carries the flag on the side the view occupies, which
 * is `targetTable` for a forward row and `sourceTable` for a reverse one.
 */
function farIsView(parent: TableMeta, relation: RelationMeta): boolean {
  if (relation.tableIsView !== true && relation.foreignTableIsView !== true) return false;
  const far = farTableOf(parent, relation);
  const farSideIsSource = far === relation.sourceTable;
  return farSideIsSource ? relation.tableIsView === true : relation.foreignTableIsView === true;
}

/**
 * The far table of a relation seen from `parent`. A pair starts from its
 * junction (`addM2MRels`), so the one named after the junction's first key
 * points at the related table and the other points back.
 */
function farTableOf(parent: TableMeta, relation: RelationMeta): string {
  const junction = relation.junction;
  if (junction !== undefined) {
    const pointsAtTarget = junction.sourceName !== relation.name;
    if (relation.sourceTable === parent.name) return pointsAtTarget ? relation.targetTable : relation.sourceTable;
    return pointsAtTarget ? relation.sourceTable : relation.targetTable;
  }
  return relation.sourceTable === parent.name ? relation.targetTable : relation.sourceTable;
}

/**
 * The table a control's name resolves to when the routed table can embed it
 * directly (a table, or a relation name that is not a table), else `undefined`.
 */
function embedReachableTable(
  schema: SchemaLookup,
  root: TableMeta,
  name: string,
): string | undefined {
  if (schema.table(name) !== undefined) {
    return resolvesToTable(root, name, schema) ? name : undefined;
  }
  return relationNameResolution(schema, root, name)?.table;
}

/** Tables an embed tree rooted at `table` can reach, through any number of hops. */
function reachableTables(root: TableMeta, schema: SchemaLookup): Set<string> {
  const seen = new Set<string>([root.name]);
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const relation of [...current.forward, ...current.reverse]) {
      const next = relation.sourceTable === current.name ? relation.targetTable : relation.sourceTable;
      // A relation's far end is only reachable when the schema cache holds it
      // as an exposed table (or as a computed relationship, whose target is
      // the function's return type and is held the same way).
      if (seen.has(next) || schema.table(next) === undefined) continue;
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
   * Filter keys as written. A repeated key keeps its first value here.
   */
  filters: Record<string, string>;
  /**
   * Every filter of the embed in URL order; a repeated key appears once per
   * occurrence and is AND-ed, as PostgREST does (`qsFilters`,
   * Plan.hs:1248-1249).
   */
  filterList?: Array<[string, string]>;
  /**
   * The name the request used for the embed (`the_tasks.order` on an alias
   * `the_tasks:tasks`): `PGRST108` quotes it, not the resolved table.
   */
  requestedName?: string;
}

/**
 * The embed a control applies to: a table, or a name that resolves to exactly
 * one relation of `table` (a constraint / fk column / junction for the routed
 * Return the name unchanged too when it is a computed relationship of `parent`:
 * its target is a table, but the embed is addressed by the function's name
 * (`videogames?select=designer:computed_designers(...)` keeps the alias).
 */
function embedTarget(
  segments: string[],
  schema: SchemaLookup | undefined,
  table: string | undefined,
): string {
  if (!schema || table === undefined) return segments[0] ?? '';
  const { table: name } = namespaceParam(segments, schema);
  // A computed relationship is addressed by its function's name, not the
  // table it returns (`SchemaCache.hs:175` keys the relation by the function).
  const computedParent = schema.table(table);
  if (computedParent && hasComputedRelation(computedParent.name, name, schema)) return name;
  if (schema.table(name) !== undefined) return name;
  // A name that resolves to a relation of the table only when the schema cache
  // holds its far end: a relation to a table the server does not expose (a
  // hidden table, or a view dropped as standing in for one) is not an embed.
  const resolved = relationNameResolution(schema, schema.table(table), name)?.table;
  if (resolved !== undefined && schema.table(resolved) !== undefined) return resolved;
  return name;
}

/**
 * The relation an embed names for a control key (`users_tasks.files.order`):
 * a table, or a relation name that is not a table (`tasks!users_tasks` names
 * `tasks`). Controls keep the name the request used, so they stay addressable.
 */
function controlEmbed(segments: string[], schema: SchemaLookup | undefined, table: string | undefined): string {
  const name = segments[0] ?? '';
  if (!schema || table === undefined) return name;
  const parent = schema.table(table);
  if (!parent) return name;
  if (hasComputedRelation(parent.name, name, schema)) return name;
  const resolution = relationNameResolution(schema, parent, name);
  return resolution?.table ?? name;
}

export function parseEmbeddings(
  search: URLSearchParams,
  schema?: SchemaLookup,
  table?: string,
): EmbeddedControl[] {
  const controls = new Map<string, EmbeddedControl>();

  for (const [key, value] of search.entries()) {
    const segments = schema ? splitSegments(key, schema) : key.split('.');
    if (segments.length < 2) continue;
    // Controls keep the name the request used (`files.summary`), so a relation
    // name that is not a table stays addressable.
    const embed = controlEmbed(segments, schema, table);
    // A control of a table the request does not embed (`users.name` on
    // `users`) is a mistake, reported as `PGRST108` by the caller.
    if (embed === 'not') continue;
    // A longer key is still checked, so a path through embeds the select lacks
    // is refused (`projects.users.not_a_relation.id`, `PGRST108`) instead of
    // dropped; it only carries the path, no column filter of this embed.
    const probeOnly = segments.length > MAX_RELATION_NAME_SEGMENTS;
    const rest =
      schema && segments.length > 1 && schema.table(segments[0]!) === undefined && !selectAliases(search).has(segments[0]!)
        ? namespaceParam(segments, schema).rest
        : segments.slice(1).join('.');

    const requested = segments[0] ?? embed;
    const control = controls.get(embed) ?? { table: embed, filters: {}, logic: [], requestedName: requested };
    // A group is named by the last step of its key, like a filter key: a group
    // of this embed's own select (`children.gChildren.or=`) ends in `or` but
    // carries a path, so it is not a column filter of this control
    // (`QueryParams.hs:165` `endingIn ["and","or"] . fst`).
    const tail = rest.slice(rest.lastIndexOf('.') + 1);
    if (probeOnly) {
      control.filterList = [...(control.filterList ?? []), [rest, value]];
    } else if (rest === 'select') control.select = value;
    else if (rest === 'order') control.order = value;
    else if (rest === 'limit') control.limit = value;
    else if (rest === 'offset') control.offset = value;
    else if (LOGIC_PARAMS.has(rest)) {
      control.logic.push({ key: rest as EmbeddedControl['logic'][number]['key'], value });
    } else if (LOGIC_PARAMS.has(tail) && rest !== tail) {
      // Left to `applyLogicGroups`, which resolves the path to the embed the
      // group belongs to.
    } else if (CONTROL_PARAMS.has(tail)) {
      // A control of a nested embed (`projects.tasks.limit=1`): `addRanges`
      // walks the embed path, so it belongs to `tasks`, and is applied there by
      // `applyNestedControlFilters`. Reading it as a filter of `projects` here
      // would fail its value as an operator (`PGRST100`).
      control.filterList = [...(control.filterList ?? []), [rest, value]];
    } else {
      const name = rest ?? '';
      control.filters[name] ??= value;
      control.filterList = [...(control.filterList ?? []), [name, value]];
    }
    controls.set(embed, control);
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
  /** Relation names that are not tables (see `parseSelect`'s `resolveTable`). */
  resolveTable?: (name: string, depth: number) => { table: string; hints?: string[] } | undefined;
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
        // The control replaces the embed's select, so a spread keeps its shape:
        // the marker is a property of the embed, not of what it selects.
        node.children = parseSelect(control.select, {
          colonSeparated: false,
          ...(node.spread ? { spread: true } : {}),
          ...(options.isRelationDepth ? { isRelationDepth: options.isRelationDepth } : {}),
          ...(depth !== undefined ? { depth } : {}),
        });
      }
      node.orders = parseOrder(control.order);
      // `comments.limit=1.0` is ignored, like `?limit=1.0` (a value that is not
      // an integer is not a range, `QueryParams.hs:196-209`).
      const window = levelWindow(parameterRange(control.limit ?? null, control.offset ?? null));
      if (window.limit !== undefined) node.limit = window.limit;
      if (window.offset !== undefined) node.offset = window.offset;
    }
  }
}

/**
 * Applies a control key that names a nested embed (`projects.tasks.name=…`) to
 * that embed. `Plan.hs:1083-1089` `updateNode` walks an embed path one step at a
 * time and applies the parameter to the node it ends on, so a key that starts
 * with an embed of the controlled node belongs there, not on the outer one.
 */
export function applyNestedControlFilters(
  nodes: SelectNode[],
  controls: EmbeddedControl[],
  schema?: SchemaLookup,
): void {
  for (const control of controls) {
    const entries = control.filterList ?? Object.entries(control.filters);
    for (const [name, value] of entries) {
      const dot = name.indexOf('.');
      if (dot === -1) continue;
      const step = name.slice(0, dot);
      const rest = name.slice(dot + 1);
      // An operator written as the second segment is a term of this embed
      // (`tasks.is.null`), not a nested path.
      if (FILTER_STEPS.has(rest.split('.')[0]!)) continue;
      let node = findRelation(nodes, control.table);
      let tail = rest;
      // Every step is matched like `matchTarget`: the alias, or the table of an
      // embed the select did not alias.
      for (;;) {
        if (!node) break;
        const next = node.children.find(
          (child): child is RelationNode =>
            child.kind === 'relation' &&
            (child.alias === step || (child.alias === child.table && child.table === step)),
        );
        if (!next) break;
        const nestedDot = tail.indexOf('.');
        const nestedStep = nestedDot === -1 ? tail : tail.slice(0, nestedDot);
        if (nestedDot === -1) {
          // `projects.tasks.limit=1` is the nested embed's own control, not a
          // column filter of `projects` (`Plan.hs:1044-1052` `addRanges` walks
          // the same embed path as a filter does).
          if (CONTROL_PARAMS.has(nestedStep)) {
            if (nestedStep === 'order') next.orders = parseOrder(value);
            else {
              const window = levelWindow(parameterRange(
                nestedStep === 'limit' ? value : null,
                nestedStep === 'offset' ? value : null,
              ));
              if (nestedStep === 'limit' && window.limit !== undefined) next.limit = window.limit;
              if (nestedStep === 'offset' && window.offset !== undefined) next.offset = window.offset;
            }
            delete control.filters[name];
            control.filterList = control.filterList?.filter(([key]) => key !== name);
            node = undefined;
            break;
          }
          const columns = embedColumns(schema, next.table);
          const filter = nestedColumnsFilter(nestedStep, value, columns);
          if (filter) {
            next.filters = next.filters
              ? { kind: 'logic', operator: 'and', negated: false, children: [next.filters, filter] }
              : filter;
            // The key was applied to the nested embed; leaving it on the outer
            // control would read `name` as a column of `projects`.
            delete control.filters[name];
            control.filterList = control.filterList?.filter(([key]) => key !== name);
          }
          node = undefined;
          break;
        }
        if (FILTER_STEPS.has(nestedStep)) break;
        node = next;
        tail = tail.slice(nestedDot + 1);
      }
    }
  }
}

/** The operators a nested control key can carry (`tasks.is.null`). */
const FILTER_STEPS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch',
  'in', 'is', 'isdistinct', 'fts', 'plfts', 'phfts', 'wfts', 'cs', 'cd', 'ov',
  'sl', 'sr', 'nxr', 'nxl', 'adj', 'not',
]);

function nestedColumnsFilter(
  name: string,
  value: string,
  columns: Set<string> | undefined,
): FilterNode | null {
  if (columns !== undefined && !columns.has(name.replace(/^.*->>?/, '').split('::')[0]!.toLowerCase())) {
    // Not a column of the embed: it names something else (a further embed).
    return null;
  }
  return parseFilters(new URLSearchParams([[name, value]]), {
    isRelation: () => false,
  });
}


/**
 * The relation a segment's rows have: a table names itself, and a computed
 * relationship names the row type its function returns (`relForeignTable` of a
 * `ComputedRelationship`, `SchemaCache.hs:175`) -- `jsbaz` answers rows shaped
 * like `baz`, so an embed nested under `jsbaz` resolves against `baz`.
 */
function resultTableOf(table: string, name: string, schema: SchemaLookup): string {
  if (schema.table(name) !== undefined || typeof schema.computedRelations !== 'function') return name;
  const own = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
  // The relation is looked up under the parent the segment was embedded from,
  // so a function name is only meaningful there.
  const parentTable = schema.table(table);
  const pool = parentTable === undefined ? name : table;
  for (const relation of schema.computedRelations(pool)) {
    const functionName = relation.function.slice(relation.function.lastIndexOf('.') + 1);
    if (functionName === own || relation.targetTable === own) return relation.targetTable;
  }
  return name;
}

/**
 * Validates embeds while `select` is parsed: PostgREST resolves every segment
 * against the previous segment, so `users(posts(...))` nests `posts` under
 * `users`. A name that is a column of the parent segment's entity (or that is
 * not a table at all) is not an embed and is let through untouched.
 */
export function relationDepthMatcher(
  table: string,
  schema: SchemaLookup,  getPath: () => string[] = () => [table],
  setPath: (path: string[]) => void = () => {},
  /** The relation a name that is not a table resolves to (see `parseSelect`). */
  resolve?: (name: string, depth: number) => { table: string; hints?: string[] } | undefined,
): (name: string, depth: number) => boolean {
  return (name, depth) => {
    const path = getPath();
    while (path.length > depth + 1) path.pop();
    // `Plan.hs:559-594` reads the parent segment's `from`: a computed
    // relationship reads its *result* relation (`relForeignTable`), so
    // `jsbaz(*,janedoe(*))` resolves `janedoe` against `baz` -- the row type
    // `jsbaz(fee)` returns -- not against the function's own name, which is no
    // table at all.
    const parent = schema.table(resultTableOf(table, path[path.length - 1] ?? table, schema));

    const resolution = resolve?.(relationNameOf(name), depth);
    const related = resolution !== undefined || (parent !== undefined && resolvesToTable(parent, name, schema));
    if (related) {
      // The path continues in the table the embed selects: a junction table
      // embed (`users_tasks(...)`) nests from the junction table, not from the
      // relation name. A computed relationship embeds its result relation.
      path.push(resultTableOf(table, resolution?.table ?? name, schema));
      setPath(path);
      return true;
    }

    const isColumn =
      parent !== undefined && parent.columns.some((column) => column.name === name);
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

/**
 * A select item as written in the query string (`tasks!inner(...)`) without its
 * `!inner` / `!left` / `!one` / `!many` modifiers, e.g. `tasks!users_tasks`.
 */
function relationNameOf(item: string): string {
  const bang = item.indexOf('!');
  if (bang === -1) return item;
  const head = item.slice(0, bang);
  const hints = item
    .slice(bang + 1)
    .split('!')
    .filter((part) => !RESERVED_RELATION_HINTS.has(part));
  return hints.length > 0 ? `${head}!${hints.join('!')}` : head;
}

const RESERVED_RELATION_HINTS = new Set(['inner', 'left', 'one', 'many']);

/** True for the target table name of a relation the routed entity can embed. */
export function relationMatcher(
  table: string,
  schema: SchemaLookup,
): (name: string) => boolean {
  return (name) => {
    const meta = schema.table(table);
    if (!meta) return false;
    return resolvesToTable(meta, name, schema);
  };
}

/**
 * True when `name` is the other side of a relation of `parent`: its table, or a
 * legacy target name of a single foreign key between them.
 */
function resolvesToTable(parent: TableMeta, name: string, schema: SchemaLookup): boolean {
  if (hasComputedRelation(parent.name, name, schema)) return true;
  // A relation answers to the name of its far table, to its foreign key
  // constraint or to one of its key columns (`Plan.hs:700-712` `findRel`), and
  // a view over the parent resolves its own keys as its base table does:
  // `client` inside `projects_view` is the constraint name, not a table
  // (`/tasks?select=projects_view!project(client(*))`).
  const related = [...parent.forward, ...parent.reverse].some((rel) =>
    farTableOf(parent, rel) === name || (rel.foreignTableIsView !== true && rel.name === name),
  );
  return related || relationNameResolution(schema, parent, name) !== undefined;
}

/**
 * Whether `name` is a computed relationship of `table` (`ComputedRelationship`
 * of `SchemaCache.hs`, keyed by the function's name).
 */
export function hasComputedRelation(
  table: string,
  name: string,
  schema: SchemaLookup,
): boolean {
  if (typeof schema.computedRelations !== 'function') return false;
  const functionName = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
  return schema.computedRelations(table).some((relation) => {
    const own = relation.function.slice(relation.function.lastIndexOf('.') + 1);
    if (own === functionName) return true;
    // The relation answers to its target's name too (`relF`, `Plan.hs:702-712`),
    // unless the level already has a relation of that name: a foreign key to
    // `clients` is embedded by `clients`, while `computed_clients` is reached by
    // its own name.
    if (relation.targetTable !== functionName) return false;
    return !hasPlainRelationWith(schema, table, functionName);
  });
}

/**
 * `true` when `name` is a foreign-key relationship of `table`, in either
 * direction: such a key is what an embed of that name reads
 * (`Plan.hs:715-735`), and it takes precedence over a function that returns
 * that table.
 */
function hasPlainRelationWith(schema: SchemaLookup, table: string, name: string): boolean {
  const meta = schema.table(table);
  if (!meta) return false;
  return [...meta.forward, ...meta.reverse].some(
    (relation) => relation.junction === undefined && farTableOf(meta, relation) === name,
  );
}

/**
 * The table a computed relationship's call reads, when `name` is one of
 * `table`'s relationships: the fields of such an embed are that table's, so a
 * filter or an order may name either.
 */
function computedEmbedTarget(table: string, name: string, schema: SchemaLookup): string | undefined {
  if (typeof schema.computedRelations !== 'function') return undefined;
  const functionName = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
  const relation = schema.computedRelations(table).find(
    (candidate) =>
      candidate.function === name ||
      candidate.function.slice(candidate.function.lastIndexOf('.') + 1) === functionName,
  );
  return relation?.targetTable;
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
  /**
   * The columns the payload names (payloadAttributes, Payload.hs:48-53),
   * kept apart from columns, which a `?columns=` request replaces with the
   * list it names: a PUT reports the insert through its conflict target, not
   * through the payload.
   */
  insertedColumns?: string[];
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
  schema: Pick<SchemaCache, "table" | "key"> | undefined,
  /** `false` for an update: only plain columns and aliases can be selected. */
  embeds = true,
  /**
   * `false` for a PUT: PostgREST checks its key filter (`PGRST105`) before it
   * resolves the filters, so one naming a column the table lacks is refused by
   * that check rather than by the schema cache (`Plan.hs:1104-1133`,
   * `UpsertSpec.hs` "rejects every other filter than pk cols eq's").
   */
  validatesFilters = true,
): MutationBase {
  const embeddings = parseEmbeddings(search, schema, table);
  const { options, applyControls } = selectOptions(table, schema);
  const select = parseSelect(search.get('select') ?? '*', options);
  applyControls(select, embeddings);
  applyNestedControlFilters(select, embeddings, schema);
  // A group written under an embed (`entities.or=(id.eq.2,id.eq.3)`) filters the
  // row the embed is read back with, exactly as it does on a read
  // (`Plan.hs:1081` `updateNode`).
  applyLogicGroups(select, embeddings, schema, search, table);
  // `RETURNING` cannot join an embed, but the write reads the row back by
  // primary key when the select names one (`write.ts`), so every write kind
  // keeps the relation columns of its select — as PostgREST does.
  if (!embeds) restrictToColumns(select);

  const onConflict = search.get('on_conflict');
  const limit = search.get('limit');
  const offset = search.get('offset');
  const filters = parseFilters(search, {
    isRelation: schema === undefined ? undefined : relationMatcher(table, schema),
  });

  // A PATCH/DELETE filters the rows it writes: the filters are resolved before
  // the statement is built, so a key that is not a column cannot reach the
  // whole table (PostgREST plans the mutation's filters too, `Plan.hs:906-919`).
  if (schema && validatesFilters) {
    validateFilters(
      filters,
      table,
      schema,
      (schema as { dialect?: string }).dialect ?? DEFAULT_DIALECT,
      spreadAliasesOf(select),
    );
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

/**
 * A write body as rows: one object, or an array of objects. Every row must
 * carry the same keys (`PGRST102` "All object keys must match",
 * `ApiRequest.hs` `pRequestSelect`), and a non-object element is the same
 * error.
 */
function normalizeInsertBody(body: unknown, missing: string | undefined): Record<string, unknown>[] {
  const list = Array.isArray(body) ? body : [body];
  const rows = list.map((row) => assertObject(row));
  assertSameKeys(rows, missing);
  return rows;
}

function assertObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AnygrestError(400, 'PGRST102', 'All object keys must match');
  }
  return value as Record<string, unknown>;
}

/** `missing=ignore` reconciles the keys before they are checked, so only the other modes need uniformity. */
function assertSameKeys(rows: Record<string, unknown>[], missing: string | undefined): void {
  if (rows.length <= 1 || missing === 'ignore') return;
  const [first] = rows;
  const keys = Object.keys(first!).sort().join('\u0000');
  for (const row of rows) {
    if (Object.keys(row).sort().join('\u0000') !== keys) {
      throw new AnygrestError(400, 'PGRST102', 'All object keys must match');
    }
  }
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

/**
 * `?columns=` of an insert or an update (`ApiRequest.hs` `pRequestColumns`):
 * the column names the payload may carry, or `null` when the parameter is
 * absent (`*`, every column). A name the schema cache does not know is
 * `PGRST204` (`Plan.hs:1141-1143` `resolveOrError`); the list is read after the
 * relation was found, so a missing table keeps its own `PGRST205`
 * (`InsertSpec.hs` "returns missing table error even if also has invalid
 * ?columns"). A blank list is the parser's error, raised before anything else
 * (`PGRST100`, `ApiRequest.hs` `pRequestColumns`).
 */
function payloadColumnNames(
  table: string,
  columns: string | null,
  schema: SchemaLookup | undefined,
  body: unknown,
  dialect?: Dialect,
): string[] | null {
  if (columns === null) return null;
  // The list is read like a select's: `*` is every column, and a blank entry is
  // the parser's error (`field name (* or [a..z0..9_$])`). A name may be a
  // double-quoted CSV field (`?columns="id","name"`, what `postgrest-js` sends
  // for a bulk insert): postgrest's `pRequestColumns` unquotes it, with `""`
  // for a literal quote.
  const items = splitColumnList(columns);
  if (items.some((name) => name === '')) throw reportColumnsParseError(columns);
  if (items.includes('*')) return null;
  if (!schema) return items;
  const meta = schema.table(table);
  if (!meta) return items;
  // A name is the column's own or its folded form: a `?columns=` entry is a
  // field name, compared with the lower-cased catalogue names the schema cache
  // keys a relation by (`Plan.hs:1141-1143` resolves it like a select's).
  // An engine that folds identifiers (MySQL, MSSQL, Oracle, SQLite) matches a
  // name without regard to case; PostgreSQL keeps quoted names case-sensitive.
  const fold = dialect !== undefined && capabilitiesOf(dialect).caseInsensitiveNames;
  const known = new Set(meta.columns.flatMap((column) => (fold ? [column.name, column.name.toLowerCase()] : [column.name])));
  for (const name of items) {
    // `resolveOrError` (`Plan.hs:1141-1143`) reports every unknown name as a
    // missing column of the schema cache.
    if (!known.has(name) && !(fold && known.has(name.toLowerCase()))) throw AnygrestError.columnNotFound(table, name);
  }
  void body;
  return items.map((name) => meta.columns.find((column) => (fold ? column.name.toLowerCase() === name.toLowerCase() : column.name === name))?.name ?? name);
}

/** Splits `?columns=` into field names, unquoting `"..."` CSV fields. */
function splitColumnList(columns: string): string[] {
  const items: string[] = [];
  let index = 0;
  for (;;) {
    while (columns[index] === ' ') index += 1;
    let name = '';
    if (columns[index] === '"') {
      index += 1;
      for (; index < columns.length; index += 1) {
        if (columns[index] !== '"') name += columns[index];
        else if (columns[index + 1] === '"') { name += '"'; index += 1; }
        else { index += 1; break; }
      }
    }
    const end = columns.indexOf(',', index);
    if (columns[index] !== ',' && index < columns.length) {
      // an unquoted field runs to the next comma (a quoted one already ended)
      name += (end === -1 ? columns.slice(index) : columns.slice(index, end)).trim();
    }
    items.push(name.trim());
    if (end === -1) return items;
    index = end + 1;
  }
}
/**
 * The `PGRST100` of an unreadable `?columns=`, with Haskell's parser message
 * (`ApiRequest.hs` `pRequestColumns` reports the list it read, and the
 * `megaparsec` error that stopped it).
 */
function reportColumnsParseError(text: string): QueryParseError {
  const shown = text.trim() === '' ? '' : text;
  return new QueryParseError(
    `"failed to parse columns parameter (${shown})" (line 1, column 1)`,
    400,
    'PGRST100',
    'unexpected end of input expecting field name (* or [a..z0..9_$])',
  );
}

/** The payload rows kept to the `?columns=` names (`null` keeps everything). */
function pickWriteColumns(rows: Record<string, unknown>[], columns: string[] | null): Record<string, unknown>[] {
  if (!columns) return rows;
  // `columns` names the catalogue's spelling (`ID` on Oracle) while the body
  // writes the request's (`id`): the key is matched without regard to case.
  const allowed = new Set(columns.map((name) => name.toLowerCase()));
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => allowed.has(key.toLowerCase()))));
}

/** A `PATCH` body kept to the `?columns=` names (`null` keeps everything). */
function pickPatchColumns(patch: Record<string, unknown>, columns: string[] | null): Record<string, unknown> {
  if (!columns) return patch;
  return Object.fromEntries(Object.entries(patch).filter(([key]) => columns.includes(key)));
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
  schema?: SchemaLookup,
  search?: URLSearchParams,
  /** The routed table, whose embeds the trees are attached to. */
  table?: string,
  /** The request's own filters: a term may name a whole embed (`Plan.hs:1026-1041`). */
  filters?: FilterNode | null,
): FilterNode | null | undefined {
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

  // A term of a top-level logic tree naming an embed column
  // (`or=(projects.name.eq.x,...)`) is that embed's, like the embedded
  // resource's own `or=` (`Plan.hs` `findLogicForest`): it becomes a group of
  // the embed, combined with its other groups as one AND-ed tree. A term over
  // the routed table's own columns stays in its tree.
  const grouped = new Map<string, LogicGroup[]>();
  const wholeFilters: FilterNode[] = [];
  const paths = relationPaths(nodes);
  for (const [key, value] of search?.entries() ?? []) {
    // A group is named by the last step of its path (`children.and`,
    // `children.gChildren.or`), unlike a filter key which reserves the whole
    // key (`QueryParams.hs:165` `logic = filter (endingIn ["and","or"] . fst)`,
    // `:188-191` `endingIn xx = L.last . T.split (== '.')`).
    const groupTail = key.slice(key.lastIndexOf('.') + 1);
    if (!LOGIC_PARAMS.has(groupTail)) continue;
    // `slice`'s second argument is an index, so a bare group (`or=`) has to be
    // clamped: `2 - 2 - 1` is `-1` and would mean "all but the last character".
    let ownerPath = key.slice(0, Math.max(0, key.length - groupTail.length - 1));
    // `not.` is the group's negation, not a step of its path
    // (`QueryParams.hs:893-899` `pLogicPath`: `filter (/= "not") (init path)`;
    // the operator it returns there is `not.or` / `not.and`).
    const negated = ownerPath === 'not' || ownerPath.endsWith('.not');
    if (negated) ownerPath = ownerPath === 'not' ? '' : ownerPath.slice(0, -4);
    const groupKey = (negated ? `not.${groupTail}` : groupTail) as LogicGroup['key'];
    // The node the group attaches to is the one `EmbedPath` reaches
    // (`QueryParams.hs:893-899` `pLogicPath`: `EmbedPath = init`, operator =
    // `last`), which `Plan.hs:1081` `updateNode` applies the tree to only when
    // the whole path has been walked — the innermost embed, never its parents.
    const owner = ownerPath === '' ? undefined : resolveEmbedPath(nodes, ownerPath.split('.'), paths, schema, table ?? '');
    // No step of the path is an embed of this request: `PGRST108`
    // (`Plan.hs:1086` `Left $ ApiRequestErr $ NotEmbedded`).
    if (owner === NOT_EMBEDDED) throw notAnEmbeddedResource(ownerPath, nodes);
    // A group written under an embed (`comments.or=(body.eq.x)`) is that
    // embed's own tree: its fields are read at that level (`pLogicTree` is
    // parsed once the path has been taken), so no term needs a path of its own.
    if (owner !== undefined) {
      grouped.set(ownerPath, [...(grouped.get(ownerPath) ?? []), { key: groupKey, value }]);
      continue;
    }
    const terms = embeddedParams(value)
      // A term with no path (`name.not.is.null`) is a column of the level the
      // tree belongs to, not a control of an embed of that name
      // (`QueryParams.hs:860-871`: a group's operands are fields of its level).
      .filter((term) => term.table !== '')
      .map((term) => {
        if (resolveEmbedPath(nodes, term.table.split('.'), paths, schema, table ?? '') === NOT_EMBEDDED && owner !== undefined) {
          // A term naming a nested embed of the group's own embed
          // (`children.and=(gChildren.id.eq.1)`) is reached from it.
          return { ...term, table: `${ownerPath}.${term.table}` };
        }
        return term;
      });
    // A term naming an embed as a whole (`or=(clientinfo.not.is.null,…)`) has no
    // path of its own: `clientinfo` is the *field* of a test with no column, so
    // the tree asks whether that embed has a row at this level
    // (`Plan.hs:1026-1041`).
    if (terms.length === 0) wholeFilters.push(...wholeEmbedTerms({ key: groupKey, value }, nodes));
    for (const table of new Set(terms.map((term) => term.table))) {
      const inner = terms
        .filter((term) => term.table === table)
        .map((term) => {
          // A term carries the operator it writes (`id.eq.1`); one written
          // without a value is its column name alone, so it is skipped.
          const field = `${term.key}.${term.value}`;
          return term.negated ? `not.${field}` : field;
        })
        .join(',');
      grouped.set(table, [...(grouped.get(table) ?? []), { key: groupKey, value: `(${inner})` }]);
    }
  }
  for (const [table, groups] of grouped) {
    // A term with no path (`or=(id.eq.1)`) is the routed table's own column;
    // that tree stays the request's (`parseFilters`), not an embed's.
    if (table === '') {
      // A term naming an embed as a whole (`or=(clientinfo.not.is.null,…)`)
      // carries no path of its own: `clientinfo` is the field of a test with no
      // column, which the level that embeds it answers
      // (`Plan.hs:1026-1041`).
      for (const group of groups) wholeFilters.push(...wholeEmbedTerms(group, nodes));
      continue;
    }
    const entry = resolveEmbedPath(nodes, table.split('.'), paths, schema, table ?? '');
    if (entry === NOT_EMBEDDED) throw notAnEmbeddedResource(table, nodes);
    const relation = entry?.node ?? findRelation(nodes, table);
    // A control names the embed by the step the request wrote (`gChildren`,
    // or the table of an unaliased embed); `applyLogicGroups` must reuse it
    // rather than plan a second control for the same embed.
    const embedName = entry?.label ?? table.slice(table.lastIndexOf('.') + 1);
    let control = controls.find(
      (other) => other.table === table || other.table === embedName || other.requestedName === embedName,
    );
    if (!control) {
      control = { table: embedName, filters: {}, logic: [], requestedName: embedName };
      controls.push(control);
    }
    // This function derives every group from the query string, so the groups
    // `parseEmbeddings` collected for this embed are replaced, not appended
    // (`?comments.not.or=…` would otherwise be applied twice, once unnegated).
    control.logic = [...groups];
    if (!relation) continue;
    const columns = embedColumns(schema, relation.table);
    for (const group of groups) {
      // A term naming another embed (`posts.or=(comments.id.eq.2)`) cannot be
      // parsed as a filter of this one; without a schema to tell them apart it
      // is left to the embed it names.
      if (!columns && foreignTerms(group.value).some((name) => name !== control.table)) continue;
      const filter = localFilter(group, columns, relation.table, schema);
      if (!filter) continue;
      relation.filters = relation.filters
        ? { kind: 'logic', operator: 'and', negated: false, children: [relation.filters, filter] }
        : filter;
    }
  }
  for (const control of controls) {
    const foreign = moved.get(control.table);
    if (!foreign || foreign.length === 0) continue;
    // The terms belong to the embeds they name, not to this embed's logic.
    control.logic = control.logic.filter(
      (group) => !foreignTerms(group.value).some((table) => table === control.table),
    );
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
  // A whole-embed term stays in the tree of the level that belongs to; a tree
  // this function did not build (`or=` with a mix of own columns) is not
  // reachable here, so it is AND-ed with what the request already has.
  if (wholeFilters.length > 0 && filters !== undefined) {
    const tree: FilterNode = wholeFilters.length === 1
      ? wholeFilters[0]!
      : { kind: 'logic', operator: 'or', negated: false, children: wholeFilters };
    return tree;
  }
  return undefined;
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
  schema?: SchemaLookup,
): FilterNode | null {
  // `isRelation` makes the parser drop a term naming a nested embed
  // (`or=(comments.id.eq.2,id.eq.1)`) from this embed's tree. A term naming this
  // embed under its alias (`my_projects.name.eq.x`) is this embed's own column,
  // so the outer name is stripped before the term is planned.
  // The embed's own name in the group's key (`children.and=(…)`) is not a
  // column of the embed; a group of a nested embed (`gChildren.or=(…)`) was
  // planned with that embed.
  // Any embed path on the group's key (`children.and`) was already resolved to
  // this embed by `applyLogicGroups`, so the tree is read under the group's own
  // name: `and=(…)`, `not.and=(…)`.
  const tail = group.key;
  const nestedFilter = parseFilters(new URLSearchParams([[tail, stripEmbedName(group.value, table)]]), {
    isRelation: (name) => name !== table && schema?.table(name) !== undefined,
  });
  return nestedFilter || !columns ? nestedFilter : filterForEntity(nestedFilter, columns);
}

/** Rewrites the terms of a logic group that name the embed itself (`ok.name.eq.x`). */
function stripEmbedName(value: string, name: string): string {
  if (!value.includes(`${name}.`)) return value;
  return value.replace(new RegExp(`(^|[,(])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`, 'g'), '$1');
}

/** Columns an embed can be filtered on, from the schema (`undefined` without one). */
function embedColumns(schema: SchemaLookup | undefined, table: string): Set<string> | undefined {
  const meta = schema?.table(table);
  // The names are matched against keys the request wrote, which anygrest reads
  // in lower case; Oracle and SQL Server report unquoted columns upper-case.
  return meta ? new Set(meta.columns.map((column) => column.name.toLowerCase())) : undefined;
}

/** An embed of the select tree and the path the request addresses it by. */
interface RelationPath {
  node: RelationNode;
  /** The path steps as written (`children`, `children.gChildren`). */
  path: string[];
  /** The step that reaches the embed: its alias, or its table when unaliased. */
  label: string;
}

/** Every embed of a select tree, with the path of names that reaches it. */
function relationPaths(nodes: SelectNode[], prefix: string[] = []): RelationPath[] {
  const found: RelationPath[] = [];
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    const path = [...prefix, node.alias];
    found.push({ node, path, label: node.alias }, ...relationPaths(node.children, path));
  }
  return found;
}

/** A step of an embed path that names no embed of the select. */
const NOT_EMBEDDED = Symbol('not-embedded');

/**
 * Whether `step` names the computed relation `node` embeds: the request names it
 * by the function it embedded (`videogames:computed_videogames`), and the
 * fields its filters carry are the ones its call reads, so the path may name
 * the table the call returns instead (`videogames.name`).
 */
function isComputedEmbed(
  schema: SchemaLookup | undefined,
  parentTable: string,
  step: string,
  node: RelationNode,
): boolean {
  if (schema === undefined) return false;
  return computedEmbedTarget(parentTable, node.table, schema) === step;
}

/**
 * The whole-embed terms of a group written with no path
 * (`or=(clientinfo.not.is.null,contact.not.is.null)`). Each term's *field* is
 * the embed and its operator is `is.null` / `not.is.null` with no column, so
 * the group is a test of the embeds themselves (`Plan.hs:1026-1041`): one
 * `true` operand per embed, which the level that embeds them answers.
 */
function wholeEmbedTerms(group: LogicGroup, nodes: SelectNode[]): FilterNode[] {
  if (group.key.startsWith('not.')) return [];
  const embeds = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    embeds.add(node.alias);
    embeds.add(node.table);
  }
  const terms = embeddedParams(group.value).filter((term) => term.table === '');
  // A group that also names a column of this level (`or=(id.eq.1,…)`) is not
  // one: its own tree answers it.
  if (terms.length === 0 || !terms.every((term) => embeds.has(term.key) && term.value === 'is.null')) {
    return [];
  }
  return terms.map(
    (term) => ({
      kind: 'embed-null',
      alias: term.key,
      // `embeddedParams` reads the field without its `not.` marker, so the
      // negation is read from the group's own text. The alias is the
      // request's own (a select alias is not validated as an identifier), so
      // it is escaped before it reaches the pattern and the scan is a plain
      // literal search, never a backtracking regular expression.
      negated: term.negated || groupMarksEmbedNegated(group.value, term.key),
    }) as FilterNode,
  );
}

/**
 * Whether `group` (the raw `or=(…)` / `and=(…)` text) writes
 * `<alias>.not.is.null` for one of its terms. A linear scan for the literal
 * `<alias>.not.is.null` preceded by `(`, `,` or the start of the text (after
 * optional whitespace and an optional `not.`), so a crafted alias cannot make
 * the test backtrack.
 */
function groupMarksEmbedNegated(group: string, alias: string): boolean {
  const needle = `${alias}.not.is.null`;
  // The alias's own `not.` prefix belongs to the term: only a `not.` that
  // stands after the boundary (start, `(`, `,`, whitespace) negates it.
  const prefix = group.indexOf(`not.${needle}`) === 0;
  let from = 0;
  for (;;) {
    const at = group.indexOf(needle, from);
    if (at === -1) return false;
    if (prefix && at === 4) {
      from = at + 1;
      continue;
    }
    const before = group.slice(0, at).trimEnd();
    if (before.length === 0 || before.endsWith('(') || before.endsWith(',')) return true;
    from = at + 1;
  }
}

/**
 * The embed a dotted path names (`children.gChildren`), each step matched the
 * way PostgREST's `updateNode` finds it: by the alias the select gave it, or by
 * its table when the select did not alias it (`Plan.hs:1094-1097`
 * `matchTarget`). The last step wins (`Plan.hs:1081` `updateNode` applies the
 * tree to `a` only once `remainingPath` is `[]`), so a path naming an embed
 * attaches to that embed and never to one of its parents.
 */
function resolveEmbedPath(
  nodes: SelectNode[],
  steps: string[],
  paths: RelationPath[],
  schema?: SchemaLookup,
  parentTable?: string,
): RelationPath | typeof NOT_EMBEDDED | undefined {
  let parent = '';
  // The table the embeds reached so far belong to: the routed table's for the
  // first step, the table an embed reads below it.
  let owner = parentTable ?? '';
  for (let depth = 1; depth <= steps.length; depth += 1) {
    const step = steps[depth - 1]!;
    const next = paths.find(
      (entry) =>
        entry.path.length === depth &&
        entry.path.slice(0, -1).join('.') === parent &&
        (entry.node.alias === step ||
          // A step that is a table name reaches an embed the select did not
          // alias; on an aliased embed that is the legacy name
          // (`Plan.hs:1099-1103` `updateLegacyAttrs`, see `legacyTargetNames`).
          entry.node.table === step ||
          // A computed relationship is named by the function the request
          // embeds (`videogames:computed_videogames`) while its fields belong to
          // the table the call reads, so a path names it by either
          // (`Plan.hs:702-712` matches the target against the relation name).
          isComputedEmbed(schema, owner, step, entry.node)),
    );
    if (!next) return NOT_EMBEDDED;
    parent = next.path.join('.');
    owner = next.node.table;
  }
  if (steps.length === 0) return undefined;
  const target = paths.find((entry) => entry.path.join('.') === parent);
  // A computed relationship is a function call, not a relation of the schema;
  // every other embed must name a table the schema cache holds. A relation
  // that points at a name the cache does not hold (a table in a schema the
  // server does not expose, a table `options.tables` hid, or a view dropped
  // as standing in for one) would be read as `"<served schema>"."<name>"` —
  // whatever relation the database has under that name.
  if (target && !isComputedEmbed(schema, owner, steps[steps.length - 1]!, target.node) && schema?.table(target.node.table) === undefined) {
    return NOT_EMBEDDED;
  }
  return target;
}

/**
 * The legacy target names a request used (`tasks.order` on `the_tasks:tasks`),
 * as pairs of the name written and the alias that should replace it.
 * `Plan.hs:1099-1103` `updateLegacyAttrs` marks such a node
 * (`relName == targetNodeName && isJust relAlias && relAlias /= Just targetNodeName`)
 * and `readPlanWarning` turns the mark into `Warning: 299`.
 */
export function legacyTargetNames(
  select: SelectNode[],
  controls: ReadonlyArray<{ table: string; requestedName?: string }>,
): Array<{ written: string; alias: string }> {
  const found: Array<{ written: string; alias: string }> = [];
  for (const control of controls) {
    const relation = findRelation(select, control.table);
    if (!relation || relation.alias === relation.table) continue;
    // The control named the embed by its table while the select aliased it.
    const written = control.requestedName ?? control.table;
    if (written === relation.alias || written !== relation.table) continue;
    if (found.some((entry) => entry.written === written && entry.alias === relation.alias)) continue;
    found.push({ written, alias: relation.alias });
  }
  return found;
}

/**
 * The `Warning` header value for legacy target names (`App.hs:288-296`
 * `warningHeaders`, `Plan.hs:187-189` `readPlanWarning`):
 * `299 PostgRESTvX.Y "…Update \`tasks\` to \`the_tasks\`…"`. `agent` is the
 * already-derived `PostgRESTvX.Y` (`Version.hs` `prettyVersion`, see `app.ts`
 * `warningAgent`).
 */
export function legacyTargetNameWarning(
  names: Array<{ written: string; alias: string }>,
  agent: string,
): string | undefined {
  if (names.length === 0) return undefined;
  const message = names
    .map(
      ({ written, alias }) =>
        `Embedded resource was referenced by relation name even though it has an alias. ` +
        `This is deprecated and will stop working in a future release. ` +
        `Update \`${written}\` to \`${alias}\` in query string filters, orders or limits.`,
    )
    .join(' ');
  return `299 ${agent} "${message}"`;
}

/** `PGRST108`: the request named an embedded resource it does not embed. */
function notAnEmbeddedResource(name: string, select: SelectNode[]): AnygrestError {
  const embedded = select
    .filter((node): node is RelationNode => node.kind === 'relation')
    .map((node) => node.alias)
    .join(', ');
  return new AnygrestError(
    400,
    'PGRST108',
    `'${name}' is not an embedded resource in this request`,
    null,
    `Verify that '${name}' is included in the 'select' query parameter.${embedded ? ` Embedded resources: ${embedded}` : ''}`,
  );
}

/** Every embed of a select tree, depth first. */
function allRelations(nodes: SelectNode[]): RelationNode[] {
  const found: RelationNode[] = [];
  for (const node of nodes) {
    if (node.kind !== 'relation') continue;
    found.push(node, ...allRelations(node.children));
  }
  return found;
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

