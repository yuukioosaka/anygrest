/**
 * AST produced by the PostgREST query parser.
 * This is the contract between URL parsing and SQL compilation; it does not
 * depend on any database library.
 */

// ---------------------------------------------------------------------------
// select
// ---------------------------------------------------------------------------

export interface ColumnNode {
  kind: 'column';
  /** Column name as written in the query. */
  column: string;
  /**
   * JSON path written after the column (`data->>name`, `data->name`). The
   * column itself must exist; the key is only validated by the engine.
   */
  jsonPath?: JsonPath;
  /** `count` aggregation, only valid for embedded relations (`posts(count)`). */
  aggregate?: 'count';
  /** Output alias (`alias:column`). Defaults to `column`. */
  alias: string;
  /**
   * Cast written after `::` (`id::text`). PostgreSQL compiles only the first
   * one (`id::text::int` is `id::text`); the type name reaches the engine as
   * written, so an unknown type is the engine's own error (`42704`).
   */
  cast?: string;
}

export interface RelationNode {
  kind: 'relation';
  /** Relation alias (`alias:posts(...)`), defaults to the related table name. */
  alias: string;
  /** Table name to resolve the relation against (after alias resolution). */
  table: string;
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
  /** Ordering applied inside the embedded relation. */
  orders: OrderNode[];
  limit?: number;
  offset?: number;
}

export type SelectNode = ColumnNode | RelationNode;

/**
 * A single JSON access written on a column: `data->>name` (`->>` extracts text)
 * or `data->name` (`->` keeps JSON). Only one level is compiled, like
 * PostgREST: a second access is applied to the already-extracted value.
 */
export interface JsonPath {
  /** `text` for `->>`, `json` for `->`. */
  kind: 'text' | 'json';
  key: string;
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
  | 'like(anyof)'
  | 'like(allof)'
  | 'ilike(anyof)'
  | 'ilike(allof)'
  | 'not.like(anyof)'
  | 'not.like(allof)'
  | 'not.ilike(anyof)'
  | 'not.ilike(allof)'
  | 'fts'
  | 'plfts'
  | 'phfts'
  | 'wfts'
  | 'not.fts'
  | 'not.plfts'
  | 'not.phfts'
  | 'not.wfts';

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
  /** Raw value as written in the query (kept for diagnostics). */
  raw: string;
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

export type FilterNode = ConditionNode | LogicNode | NotNode;

// ---------------------------------------------------------------------------
// control
// ---------------------------------------------------------------------------

export interface OrderNode {
  column: string;
  ascending: boolean;
  /** `nullsfirst` / `nullslast`. */
  nulls?: 'first' | 'last';
  /** Applies to embedded relations: `posts.order=...`. */
  foreignTable?: string;
}

export interface EmbeddedControl {
  /** Foreign table name (or alias) the control applies to. */
  table: string;
  select?: string;
  order?: string;
  limit?: string;
  offset?: string;
  filters: Record<string, string>;
  /** Embedded logic (`comments.or=(...&or=(...)`) keyed by `or` / `and` / `not.or` / `not.and`. */
  logic: Record<string, string>;
}

/** Subset of the `Prefer` header relevant to PostgREST compatibility. */
export interface PreferOptions {
  returnRepresentation: boolean;
  returnMinimal: boolean;
  count: 'exact' | 'planned' | 'estimated' | null;
  missing: 'default' | 'null' | 'ignore';
  resolution: 'merge-duplicates' | 'ignore-duplicates' | null;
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
  /** Column helpers such as `on_conflict=id`. */
  onConflict?: string[];
  columns?: string[];
  /** `Prefer: missing=` — how an insert treats columns a row leaves out. */
  missing?: 'default' | 'null' | 'ignore';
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

  constructor(message: string, status = 400, code = 'PGRST100') {
    super(message);
    this.name = 'QueryParseError';
    this.status = status;
    this.code = code;
  }
}
