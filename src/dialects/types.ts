/**
 * Everything anygrest knows about one database engine lives in a `DialectSpec`.
 *
 * A new engine is added by writing `src/dialects/<name>.ts` exporting a
 * `DialectSpec` and registering it in `specs.ts`; the `Record<Dialect,
 * DialectSpec>` registry makes a missing registration a compile error. See
 * `README.md` in this directory for the checklist.
 */
import type { Dialect, DialectFamily } from './names.js';

/** Engine capabilities that change the SQL anygrest emits. */
export interface DialectCapabilities {
  /** Supports `ILIKE` natively (PostgreSQL family). */
  nativeIlike: boolean;
  /** Supports `INSERT ... RETURNING` (not MySQL, MSSQL or Oracle). */
  insertReturning: boolean;
  /** Boolean literals render as `TRUE`/`FALSE` instead of `1`/`0`. */
  booleanLiterals: boolean;
  /** Upsert support (`ON CONFLICT` / `ON DUPLICATE KEY` / `MERGE`). */
  upsert: boolean;
  /**
   * `EXPLAIN (FORMAT JSON)` is available, which is how `count=planned` reads
   * the planner's estimate. CockroachDB has `EXPLAIN` but not the `FORMAT
   * JSON` option, and every other engine has neither.
   */
  explainJson: boolean;
  /**
   * `ORDER BY x NULLS FIRST|LAST` is part of the grammar. Only the PostgreSQL
   * family and Oracle have it; MySQL, MariaDB, SQL Server and SQLite sort NULLs
   * as the smallest value, so an explicit nulls order has to be written as a
   * leading `x IS NULL` term instead.
   */
  nullsOrdering: boolean;
  /** Column names fold case-insensitively (Oracle, SQL Server, MySQL/MariaDB, SQLite). */
  caseInsensitiveNames: boolean;
  /**
   * Plain `'...'` string literals take backslash escapes (MySQL / MariaDB), so
   * a literal must double every `\` before it is written.
   */
  backslashEscapes: boolean;
  /** `LIKE` is case-insensitive under the default collation; must be forced with `BINARY`. */
  likeIsCaseInsensitive: boolean;
  /**
   * The engine has no native boolean type (Oracle, MySQL `tinyint(1)`, MariaDB),
   * so the driver returns `1`/`0` for boolean columns and the row serializer
   * converts them back.
   */
  numericBooleans: boolean;
  /** `bigint` and exact numeric driver results arrive as strings (SQL Server). */
  stringBigInts: boolean;
  /** The JSON path reader is `JSON_VALUE`/`JSON_QUERY` with a `$.key` string (SQL Server, Oracle). */
  jsonPathFunction: boolean;
  /** `rowid` is a usable physical row identifier (SQLite `rowid`, PostgreSQL `ctid`, Oracle `ROWID`). */
  rowId: boolean;
  /** A physical row id needs a `::tid` cast when compared (PostgreSQL family `ctid`). */
  rowIdCast: boolean;
  /** The engine can express a computed relationship (`LATERAL` / `ROW`): PostgreSQL family only. */
  computedRelations: boolean;
  /** `SET CONSTRAINTS ALL IMMEDIATE` is understood (PostgreSQL only; CockroachDB rejects it). */
  deferredConstraints: boolean;
  /** Routine calls take named arguments (`a := 1`): PostgreSQL only; CockroachDB takes positional only. */
  namedArguments: boolean;
  /** `EXPLAIN` plans can be produced for the dialect (`explainFor`). */
  explain: boolean;
  /** `INSERT ... OUTPUT INSERTED.<keys>` reads the new keys back without `RETURNING` (SQL Server). */
  outputInserted: boolean;
  /** A form body's text values for boolean and numeric columns are coerced before binding (non-PostgreSQL). */
  formTextCoercion: boolean;
  /** A JSON column can bind a JavaScript object directly (PostgreSQL, MySQL/MariaDB, SQLite). */
  jsonColumnBinding: boolean;
}

/**
 * Engine-specific SQL wording that cannot be reduced to a boolean capability:
 * the predicate or expression the dialect spells its own way. Each returns the
 * SQL text (placeholders included); the caller supplies bindings.
 */
export interface DialectSql {
  /** `LOWER(cast) LIKE ...` vs native `ILIKE`. `placeholder` is the bound value. */
  ilike(cast: string, placeholder: string): string;
  /** Case-sensitive regex match SQL (placeholders bound in order). */
  regexMatch(cast: string, placeholders: readonly string[]): string;
  /** Case-insensitive regex match SQL. */
  regexIMatch(cast: string, placeholders: readonly string[]): string;
  /** The bindings for a regex match (`(?i)` flag on MariaDB, else the value alone). */
  regexBindings(insensitive: boolean, value: string): string[];
  /** Null-safe `IS DISTINCT FROM` spelling. `right` is the right operand expression. */
  distinctFrom(cast: string, right: string): string;
  /** The JSON path read for one step (`->>`/`->`, `json_extract`, `JSON_VALUE`). */
  jsonPath(kind: 'text' | 'json', expression: string, pathLiteral: string, operand: string): string;
  /** The full-text-search call (`to_tsquery(...)`), or `null` when the engine has none. */
  fullTextQuery(kind: 'fts' | 'plfts' | 'phfts' | 'wfts', dictionary: string | null, term: string): string | null;
  /** The physical row identifier expression (`rowid`, `ctid`, `ROWID`), or `null` when none. */
  rowIdExpression: string | null;
  /** `AS` spelling between a sub-query and its alias (`' as '` or Oracle's `' '`). */
  subqueryAlias: string;
  /** Join keyword for a joined relation (`' as '` everywhere). */
  joinAlias: string;
  /** How the engine quotes one identifier. */
  quoteIdentifier(identifier: string): string;
}

/** A dialect's row-level and session behaviour. */
export interface DialectSessionSpec {
  /** Whether the engine has request-context session variables at all. */
  supported: boolean;
  /** `SET CONSTRAINTS` deferred check is asked for (PostgreSQL only). */
  deferredConstraints: boolean;
  /** `sessionFor()` throws when constructed (SQLite). */
  unsupportedMessage?: string;
}

/** The complete description of one engine. */
export interface DialectSpec {
  name: Dialect;
  family: DialectFamily;
  /** Human-readable label used in `PGRST100` messages (`PostgreSQL`, `SQL Server`, …). */
  label: string;
  /** Driver aliases (`pg`, `postgresql`, `sqlserver`, …) mapped to this dialect. */
  aliases: readonly string[];
  /** Knex client name (`pg`, `mysql2`, `tedious`, `oracledb`, `sqlite3`). */
  knexClient: string;
  /** URL schemes that name this dialect (`postgres`, `cockroachdb`, …). */
  urlSchemes: readonly string[];
  capabilities: DialectCapabilities;
  sql: DialectSql;
  session: DialectSessionSpec;
  /** SQLSTATE translation from a driver error, or `null` when the driver reports SQLSTATE directly. */
  sqlState?(error: unknown): string | null;
  /** Extracts the column of an unknown-column error the generic matchers miss (Oracle `ORA-00904`). */
  unknownColumn?(text: string): { table: null; column: string } | null;
  /** Whether a schema name is a valid unquoted identifier (Oracle refuses bound schema names). */
  validateSchemaName?(name: string): boolean;
}
