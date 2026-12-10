/**
 * The correlated scalar read a related order compares (`relatedOrderJoin`):
 * the `FROM` clause of the sub-query and the table it reads.
 */
export interface RelatedSource {
  from: string;
  child: unknown;
}

/**
 * AST produced by the PostgREST query parser.
 * This is the contract between URL parsing and SQL compilation; it does not
 * depend on any database library.
 */

// ---------------------------------------------------------------------------
// select
// ---------------------------------------------------------------------------

/** The aggregates PostgREST serves (`AggregateFunctionsSpec.hs`). */
export type AggregateFunction = 'count' | 'sum' | 'avg' | 'min' | 'max';

export interface ColumnNode {
  kind: 'column';
  /** Column name as written in the query. */
  column: string;
  /**
   * JSON path written after the column (`data->>name`, `data->name`). The
   * column itself must exist; the key is only validated by the engine.
   */
  jsonPath?: JsonPath;
  /**
   * Aggregation applied to the column: `count()` (also the `count` shorthand)
   * or `<column>.sum()|avg()|min()|max()|count()`. A select that carries any
   * aggregate is a grouped read, and every selected column without one joins
   * the `GROUP BY` (`QueryBuilder.hs` `pgFmtGroup`).
   */
  aggregate?: AggregateFunction;
  /** Output alias (`alias:column`). Defaults to `column`. */
  alias: string;
  /**
   * Cast written after `::` (`id::text`). PostgreSQL compiles only the first
   * one (`id::text::int` is `id::text`); the type name reaches the engine as
   * written, so an unknown type is the engine's own error (`42704`).
   */
  cast?: string;
  /**
   * Cast written on an aggregate's argument, before the aggregate itself
   * (`jsonb_col->>key::integer.sum()` sums the integer). It applies to the
   * expression the aggregate reads, not to its result.
   */
  inputCast?: string;
  /**
   * A name that contains a `.` (`text_search_vector.tsearch_to_tsvector`): the
   * function that takes the row type of a composite return type, looked up by
   * the whole written name (`Plan.hs:336-344`), never a stored column.
   */
  qualifiedName?: string;
  /**
   * A to-one spread's field, hoisted onto the level that splits its parent rows
   * (`Plan.hs` `hoistSpreadAggFunctions`). It aggregates the spread's own
   * related table, which that level joins, not the level's table.
   */
  hoisted?: true;
}

export interface RelationNode {
  kind: 'relation';
  /** Relation alias (`alias:posts(...)`), defaults to the related table name. */
  alias: string;
  /** Table name to resolve the relation against (after alias resolution). */
  table: string;
  /**
   * The text the request wrote for this embed, before resolution: the part
   * between `:` and `(`, or the item itself when unaliased
   * (`parent:parent_id(id)` writes `parent_id`). `Plan.hs:595` passes it to
   * `findRel` as `target`, and it is the only thing that tells a self
   * reference's two rows apart (`Plan.hs:683-694`). Distinct from `alias`,
   * which only names the output field (`Plan.hs:741`), and from `table`,
   * which is the table the name resolved to.
   */
  writtenName?: string;
  children: SelectNode[];
  /** Optional `!inner` / `!left` join hint. */
  joinType: 'inner' | 'left';
  /** `!one` / `!many`: forces the shape of the embed (object vs array). */
  cardinality?: 'one' | 'many';
  /**
   * Non-join hints written after `!`, used to pick one of several relations
   * between the same two tables: a foreign key name (`posts!posts_owner_fkey`)
   * or the foreign key column (`posts!owner`, `users!id`).
   */
  hints?: string[];
  /**
   * A spread embed (`...projects(name)`): its selected columns are lifted
   * onto the parent row as arrays, one value per related row, instead of
   * being nested under the relation's key (`SpreadQueriesSpec.hs`).
   */
  spread?: boolean;
  /** Ordering applied inside the embedded relation. */
  orders: OrderNode[];
  limit?: number;
  offset?: number;
  /**
   * `?<embed>.or=(…)` groups written in the query string, every occurrence kept
   * (they are AND-ed). They are resolved per embed after the select is parsed,
   * which is what a repeat can target. Not produced by `parseSelect`.
   */
  filters?: FilterNode;
  /**
   * The correlated read of each embed this embed's own `orders` name, resolved
   * when the read is planned. Not produced by `parseSelect`.
   */
  related?: ReadonlyMap<string, RelatedSource>;
}

export type SelectNode = ColumnNode | RelationNode;

/**
 * One operand of a JSON path: the key (`->'key'`) or the array index
 * (`->'1'::int`) it reads (`ApiRequest/Types.hs:181-195` `JsonPath` /
 * `JsonOperand`). A well formed number — signed, ending the operand — is an
 * index; anything else is a key (`QueryParams.hs:453-459` `pJsonOperand`).
 */
export interface JsonOperand {
  key: string;
  index: boolean;
  /**
   * The index was written with a sign (`data->>-1`). `pJIdx` drops the sign, so
   * the arrow operator still reads a key (`SqlFragment.hs:483-484`
   * `pgFmtJsonPath`), and PostgreSQL counts from the end of the array.
   */
  negative?: boolean;
}

/**
 * The whole JSON path written on a column, order preserved:
 * `data->foo->>bar` is two operations (`ApiRequest/Types.hs:184-186`
 * `JArrow` / `J2Arrow`), compiled left to right. Every path renders the JSON
 * value; the text form (`->>`) and a cast apply to the last step only
 * (`SqlFragment.hs:477-484`, `pgFmtApplyCast`).
 */
export interface JsonPath {
  operations: Array<{
    /** `text` for `->>`, `json` for `->`. */
    kind: 'text' | 'json';
    operand: JsonOperand;
  }>;
}

/**
 * The output name a JSON path is projected under: the last operand's key
 * (`data->>name` is `name`; `SqlFragment.hs` `pgFmtSelectItem` with no alias
 * leaves the engine to name the expression). An index keeps its digits
 * (`data->0` is a column the engine calls `0`).
 */
export function jsonPathLastKey(path: JsonPath): string {
  return path.operations[path.operations.length - 1]!.operand.key;
}

// ---------------------------------------------------------------------------
// filters
// ---------------------------------------------------------------------------

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'like'
  | 'ilike'
  | 'match'
  | 'imatch'
  | 'isdistinct'
  | 'in'
  | 'is'
  | 'not.eq'
  | 'not.neq'
  | 'not.gt'
  | 'not.gte'
  | 'not.lt'
  | 'not.lte'
  | 'not.like'
  | 'not.ilike'
  | 'not.match'
  | 'not.imatch'
  | 'not.isdistinct'
  | 'not.in'
  | 'not.is'
  // Range / array operators taking one literal operand (`simpleOperator`,
  // QueryParams.hs:215-225): `cs` `@>` contains, `cd` `<@` contained by,
  // `ov` `&&` overlaps, `sl` `<<`, `sr` `>>`, `nxr` `&<`, `nxl` `&>`, `adj` `-|-`.
  | 'cs'
  | 'cd'
  | 'ov'
  | 'sl'
  | 'sr'
  | 'nxr'
  | 'nxl'
  | 'adj'
  | 'not.cs'
  | 'not.cd'
  | 'not.ov'
  | 'not.sl'
  | 'not.sr'
  | 'not.nxr'
  | 'not.nxl'
  | 'not.adj'
  | 'like(anyof)'
  | 'like(allof)'
  | 'ilike(anyof)'
  | 'ilike(allof)'
  | 'not.like(anyof)'
  | 'not.like(allof)'
  | 'not.ilike(anyof)'
  | 'not.ilike(allof)'
  // `(any)` / `(all)` quantifiers of a single-value operator (`id=eq(any).{1,2}`),
  // kept apart from `(anyof)` / `(allof)`: they render `= ANY(ARRAY[...])` /
  // `= ALL(ARRAY[...])` (`SqlFragment.hs:427-458`) instead of a list of `LIKE`s.
  | 'eq(any)'
  | 'eq(all)'
  | 'gt(any)'
  | 'gt(all)'
  | 'gte(any)'
  | 'gte(all)'
  | 'lt(any)'
  | 'lt(all)'
  | 'lte(any)'
  | 'lte(all)'
  | 'like(any)'
  | 'like(all)'
  | 'ilike(any)'
  | 'ilike(all)'
  | 'match(any)'
  | 'match(all)'
  | 'imatch(any)'
  | 'imatch(all)'
  | 'not.eq(any)'
  | 'not.eq(all)'
  | 'not.gt(any)'
  | 'not.gt(all)'
  | 'not.gte(any)'
  | 'not.gte(all)'
  | 'not.lt(any)'
  | 'not.lt(all)'
  | 'not.lte(any)'
  | 'not.lte(all)'
  | 'not.like(any)'
  | 'not.like(all)'
  | 'not.ilike(any)'
  | 'not.ilike(all)'
  | 'not.match(any)'
  | 'not.match(all)'
  | 'not.imatch(any)'
  | 'not.imatch(all)'
  // Text search, optionally carrying a dictionary: `fts(english)` (the
  // dictionary is checked for a bare identifier when the SQL is rendered).
  | `fts${string}`
  | `plfts${string}`
  | `phfts${string}`
  | `wfts${string}`
  | `not.fts${string}`
  | `not.plfts${string}`
  | `not.phfts${string}`
  | `not.wfts${string}`;

export interface ConditionNode {
  kind: 'condition';
  column: string;
  /** JSON path written on the filter key (`data->>name=eq.a`). */
  jsonPath?: JsonPath;
  /** Cast written on the filter key (`id::text=eq.1`). */
  cast?: string;
  operator: FilterOperator;
  /** Parsed value: string, null, array (for `in`) or boolean. */
  value: string | null | boolean | Array<string | null>;
  /** The `is` literal a `FilterOperator` cannot express (`IS UNKNOWN`). */
  trilean?: 'unknown';
  /** Raw value as written in the query (kept for diagnostics). */
  raw: string;
  /**
   * Set by a read whose filter runs in memory: the domain's `text -> domain`
   * representation applies to the value, exactly like the SQL route
   * (`Plan.hs` `withTextParse`). A NULL is never parsed, so `eq` stays false.
   */
  textParsed?: boolean;
}

export interface LogicNode {
  kind: 'logic';
  operator: 'and' | 'or';
  negated: boolean;
  children: FilterNode[];
}

export interface NotNode {
  kind: 'not';
  child: FilterNode;
}

/**
 * `?<embed>=is.null` / `not.is.null` on an embedded resource
 * (`projects?select=name,clients()&clients=not.is.null`).
 *
 * PostgREST keeps such a filter as a condition on the embed's name until
 * `addNullEmbedFilters` (`Plan.hs:1026-1041`) finds the embed its level holds
 * and rewrites it as `CoercibleFilterNullEmbed`, which renders
 * `<join alias> IS [NOT] DISTINCT FROM NULL` (`SqlFragment.hs:423`). The same
 * node is left in place when the name is no embed of the level, so the engine
 * refuses it as an unknown column (`42703`), as upstream does.
 */
export interface EmbedNullNode {
  kind: 'embed-null';
  /** The name the request wrote (the embed's alias, or its table when unaliased). */
  alias: string;
  /** True for `not.is.null` (a related row must exist), false for `is.null`. */
  negated: boolean;
  /** Filters over the embedded resource's own columns. */
  children?: FilterNode[];
}

export type FilterNode = ConditionNode | LogicNode | NotNode | EmbedNullNode;

// ---------------------------------------------------------------------------
// control
// ---------------------------------------------------------------------------

export interface OrderNode {
  column: string;
  /** JSON path written on the column (`order=data->>id.asc`), compiled like one in a select. */
  jsonPath?: JsonPath;
  ascending: boolean;
  /** `nullsfirst` / `nullslast`. */
  nulls?: 'first' | 'last';
  /** Applies to embedded relations: `posts.order=...`. */
  foreignTable?: string;
  /** Where the term starts in the parsed `order` value (a byte offset), for its column. */
  sourceStart?: number;
}

/** One `?<embed>.or=(…)` / `.and=` / `.not.or=` / `.not.and=` parameter. */
export interface LogicGroup {
  key: 'or' | 'and' | 'not.or' | 'not.and';
  value: string;
}

export interface EmbeddedControl {
  /** Foreign table name (or alias) the control applies to. */
  table: string;
  select?: string;
  order?: string;
  limit?: string;
  offset?: string;
  filters: Record<string, string>;
  /**
   * Embedded logic (`comments.or=(...)`) as parsed, one entry per parameter, so
   * a repeated group is AND-ed instead of replacing the previous one. It is
   * applied to the relation as `RelationNode.filters`.
   */
  logic?: LogicGroup[];
  /**
   * Every filter of the embed in URL order, a repeated key included
   * (`comments.id=eq.1&comments.id=eq.2` is two conditions, AND-ed like
   * PostgREST's `qsFilters`, Plan.hs:1248-1249). `filters` keeps the first
   * value for the callers that only need one.
   */
  filterList?: Array<[string, string]>;
  duplicateKeys?: string[];
  /**
   * The name the request used for the embed (`the_tasks.order` on
   * `the_tasks:tasks`): `PGRST108` quotes it, not the resolved table.
   */
  requestedName?: string;
}

/**
 * Subset of the `Prefer` header relevant to PostgREST compatibility.
 *
 * Only the **first** occurrence of a preference counts (PostgREST's
 * `Preferences.fromHeaders` keeps the first: `parsePrefs` is
 * `head $ mapMaybe …` over the header order, `Preferences.hs:167-169`, and its
 * doctest `tx=commit, tx=rollback` yields `Commit`), and a value outside the
 * accepted set is *not* applied but reported in `invalidPreferences`
 * (`Preferences.hs:162-166`).
 */
export interface PreferOptions {
  returnRepresentation: boolean;
  returnMinimal: boolean;
  /**
   * `alignedInsertColumns`: a batch was reduced to the columns all its rows
   * share. `missing=ignore` is not in PostgREST's accepted set
   * (`Preferences.hs:145-151`), so it is reported as invalid (P5) but keeps
   * this behaviour for the callers that already relied on it.
   */
  missingIgnore?: boolean;
  /** `return=headers-only` (`Preferences.hs:225-231`). */
  returnHeadersOnly: boolean;
  /** `return=` as sent (`Preferences.hs:225-231`); the flags above derive from it. */
  returnPreference?: 'representation' | 'minimal' | 'headers-only';
  count: 'exact' | 'planned' | 'estimated' | null;
  /** `missing=` as sent; `missing=ignore` is accepted but has no AST behaviour. */
  missing: 'default' | 'null' | 'ignore';
  missingPreference?: 'default' | 'null' | 'ignore';
  resolution: 'merge-duplicates' | 'ignore-duplicates' | null;
  /**
   * `tx=` (`Preferences.hs` `PreferTransaction`). With `db-tx-rollback-all`
   * set, only `commit` keeps the request's write (`MainTx.hs`
   * `rollbackRequested`); left unset when `db-tx-allow-override` is off.
   */
  transaction?: 'commit' | 'rollback';
  /**
   * `handling=` (`Preferences.hs:137`) as sent, left unset when the header
   * omitted it. PostgREST only *rejects* invalid preferences when
   * `handling=strict` is sent (`ApiRequest.hs:122`), so an unset value is the
   * lenient default; it only reaches `Preference-Applied` when asked for.
   */
  handling?: 'strict' | 'lenient';
  /**
   * Tokens of the `Prefer` header PostgREST does not accept, so a `400
   * PGRST122` can be raised under `handling=strict` (`Preferences.hs:235-238`,
   * `Error.hs:195/215`).
   */
  invalidPreferences?: string[];
  /** `max-affected=` as sent (`Preferences.hs:231-233`), for write guards. */
  maxAffected?: number;
  /**
   * `params=single-object` (`Preferences.hs:196-201`
   * `PreferSingleObjectParameter`): the JSON body of a routine call is the
   * whole argument set, sent to a routine that takes exactly one parameter of
   * that type, even when the routine declares several.
   */
  singleObject?: boolean;
  /**
   * `Accept: application/vnd.pgrst.object+json` on a write (with or without
   * `nulls=stripped`): `ApiRequest.hs` derives `pMedia` from `Accept`, and
   * `MainTx.hs:140-145` fails every write whose query total is not 1. Kept on
   * the parsed preferences so `write-read.ts` `assertSingular` enforces it.
   */
  acceptSingular?: 'singular' | 'singular-strip';
  /** `db-max-rows` from the server options (not a header preference). */
  maxRows?: number;
}

export interface QueryAST {
  table: string;
  select: SelectNode[];
  /** Filters on the primary (routed) table. */
  filters: FilterNode | null;
  orders: OrderNode[];
  limit?: number;
  offset?: number;
  count?: 'exact' | 'planned' | 'estimated';
  /** Filters / ordering targeting embedded relations. */
  embeddings?: EmbeddedControl[];
  /** Filters that every embed of the named table receives (`comments.body=eq.x`). */
  ambientFilters?: Map<string, FilterNode>;
  /**
   * The parameter path each ambient filter came from (`projects.tasks2.name` is
   * `['projects', 'tasks2']`), for the `PGRST108` of a path no select embeds.
   */
  ambientFilterPaths?: Map<string, string[]>;
  /**
   * Logic groups (`comments.or=(...)`) that target an embed, one entry per
   * repeated parameter, so `comments.or=(a)&comments.or=(b)` keeps both trees.
   */
  ambientLogic?: Map<string, FilterNode[]>;
  /** Column helpers such as `on_conflict=id`. */
  onConflict?: string[];
  columns?: string[];
  /** `Prefer: missing=` — how an insert treats columns a row leaves out. */
  missing?: 'default' | 'null' | 'ignore';
  /** `Prefer: handling=…` as sent. */
  handling?: 'strict' | 'lenient';
  /** Tokens of `Prefer` PostgREST does not accept (`PGRST122` under strict). */
  invalidPreferences?: string[];
}

export interface MutationAST {
  table: string;
  /** Rows to insert (POST). */
  rows?: Record<string, unknown>[];
  /** Patch payload (PATCH). */
  patch?: Record<string, unknown>;
  filters: FilterNode | null;
  select: SelectNode[];
  orders: OrderNode[];
  limit?: number;
  count?: 'exact' | 'planned' | 'estimated';
  embeddings: EmbeddedControl[];
  prefer: PreferOptions;
}

export class QueryParseError extends Error {
  readonly status: number;
  readonly code: string;
  /** The `details` of the error body (`PGRST100` carries the parse error). */
  readonly details: string | null;

  constructor(message: string, status = 400, code = 'PGRST100', details: string | null = null) {
    super(message);
    this.name = 'QueryParseError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

