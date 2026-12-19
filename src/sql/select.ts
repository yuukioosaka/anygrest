import type { Knex as KnexInstance } from 'knex';
import { defineSafeProperty } from '../db/knex.js';
import type { ColumnMeta, SchemaCache, TableMeta } from '../db/schema.js';
import { isCaseInsensitive } from '../db/schema.js';
import { AnygrestError } from '../errors.js';
import type { ColumnNode, JsonOperand, JsonPath, RelationNode, SelectNode } from '../query/ast.js';
import { jsonPathLastKey } from '../query/ast.js';
import { isCompositeType } from './serialize.js';

/**
 * A column name as it can reach the engine.
 *
 * PostgREST quotes every identifier (`Catalog/Identifiers.hs:58-59`
 * `escapeIdent`: wrap in `"` and double a `"`), so a name is free to hold any
 * character a PostgreSQL identifier can — a column literally called
 * `:arr->ow::cast` or `  col  w  space  ` is addressed as `"  col  w  space  "`
 * (`ApiRequest/QueryParams.hs:385` `pFieldName`). The value never reaches the
 * SQL text on its own: every use site quotes it (Knex `??`, `wrap`), so the only
 * thing this refuses is a name that could not be a column at all — control
 * characters and an embedded NUL (`trimNullChars`).
 */
const IDENTIFIER = /^[^\u0000-\u001f]+$/;

export function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw AnygrestError.badRequest(
      `invalid identifier '${name}'`,
      'Identifiers must not be empty nor hold control characters',
    );
  }
  return name;
}

/**
 * Renders `expr::type` for the engine.
 *
 * PostgreSQL (and the engines that accept its syntax) get the type verbatim,
 * like PostgREST (`CAST( <field> AS <cast> )`,
 * `Query/SqlFragment.hs:329-334`): an unknown type is the engine's own 42704.
 * SQLite has no `::` nor PostgreSQL's type names, so the common PostgreSQL
 * types are mapped onto its affinities (`int` → `integer`, `jsonb` →
 * `text`, …) instead of being rejected with 42704.
 */
export function castExpression(
  knex: KnexInstance,
  expression: string,
  type: string,
  name?: string,
  dialect?: string,
): string {
  return castItem(knex, expression, type, name, false, dialect);
}

/**
 * A cast item, with `forceText` making the result text in PostgreSQL too.
 *
 * `select=myId:id` must answer `{"myId":1}`: PostgREST reads the row through
 * `json_agg`, which writes an `int8` as the JSON number, while the driver hands
 * back int8 as the raw string `"1"` (see `PG_TEXT_TYPE_OIDS`). So an item that
 * is renamed from a bigint column is cast to text, and stamped `PGRST_JSON_NUMBER`
 * so `serialize` gives it back as a number.
 */
export function castItem(
  knex: KnexInstance,
  expression: string,
  type: string,
  name: string | undefined,
  forceText: boolean,
  dialect?: string,
): string {
  if (!CAST_TYPE.test(type)) {
    throw AnygrestError.badRequest(`invalid cast type "${type}"`, 'Use a plain PostgreSQL type name');
  }
  const engine = castDialect(knex, dialect);
  // A PostgreSQL cast has no name of its own: the wire field would read
  // `id::text`, not `id`. PostgREST names the item (`pgFmtSelectItem` emits
  // `AS <column>`), so the alias is passed in here.
  if (engine === undefined) {
    const cast = `${expression}::${forceText ? 'text' : type}`;
    if (name === undefined) return cast;
    // `jsonb`: PostgreSQL then writes `1` where `text` would write `"1"`.
    const stamp = forceText ? '::jsonb' : '';
    return `${cast}${stamp} as ${wrapIdentifier(knex, name)}`;
  }

  const item = `CAST(${expression} AS ${forceText ? engine.number : castTargetOf(engine, type)})`;
  return name === undefined ? item : `${item} as ${wrapIdentifier(knex, name)}`;
}

/**
 * The engine's spelling of a cast target, for a cast written straight into SQL
 * (the aggregate and `inputCast` paths, which do not go through `castItem`).
 * PostgreSQL gets the type verbatim.
 */
export function castTarget(knex: KnexInstance, type: string, dialect?: string): string {
  if (!CAST_TYPE.test(type)) {
    throw AnygrestError.badRequest(`invalid cast type "${type}"`, 'Use a plain PostgreSQL type name');
  }
  const engine = castDialect(knex, dialect);
  return engine === undefined ? type : castTargetOf(engine, type);
}

/** The engine whose `CAST` syntax is used, or `undefined` for PostgreSQL's `::`. */
function castDialect(knex: KnexInstance, dialect?: string): CastDialect | undefined {
  let name = dialect ?? knexDialect(knex);
  if (name === 'postgresql') name = 'postgres';
  if (name.startsWith('sqlite')) name = 'sqlite';
  return CAST_DIALECTS[name];
}

/** One engine's `CAST(x AS …)` targets, following the SQLite design. */
interface CastDialect {
  /** The PostgreSQL type name the request wrote → the engine's spelling. */
  types: ReadonlyMap<string, string>;
  /** Type names the engine itself takes verbatim. */
  names: ReadonlySet<string>;
  /** Target of an array type (`text[]`), which each engine stores as text/JSON. */
  array: string;
  /**
   * The target of `castItem`'s `forceText`: an `int8` value must come back as a
   * JSON number, and these engines have no `::text::jsonb`, so the target is the
   * numeric type whose driver value is a number.
   */
  number: string;
  /** The 42704 hint: the cast targets the engine can express. */
  hint: string;
}

function castTargetOf(engine: CastDialect, type: string): string {
  const lowerType = type.toLowerCase().replace(/\s+/g, ' ').trim();
  // Arrays stay JSON text: none of these engines has a PostgreSQL array type,
  // and the value is already stored as its text form.
  if (lowerType.endsWith('[]')) return engine.array;
  const mapped = engine.types.get(lowerType);
  if (mapped !== undefined) return mapped;
  if (engine.names.has(lowerType)) return lowerType;
  throw new AnygrestError(400, '42704', `type "${type}" does not exist`, null, engine.hint);
}

/** Type grammar of a `::` cast: one or two words plus any number of `[]`. */
const CAST_TYPE = /^[A-Za-z_][\w ]*[A-Za-z0-9_](?:\s*\[\])?$/;

/**
 * PostgreSQL type names mapped onto one engine's spelling.
 *
 * The names are the ones a request writes after `::` (`text`, `integer`,
 * `bigint`, `numeric`, `boolean`, `date`, `timestamp`, `timestamptz`, `uuid`,
 * `json`, `jsonb`, `double precision`, `real`, `smallint`, `varchar`, `char`,
 * …). A type an engine expresses differently is mapped; an engine spelling the
 * request writes itself is accepted verbatim (`CastDialect.names`).
 */
function castTypeMap(engine: {
  text: string;
  integer: string;
  bigint: string;
  smallint: string;
  tinyint: string;
  boolean: string;
  numeric: string;
  real: string;
  double: string;
  date: string;
  time: string;
  timestamp: string;
  timestamptz: string;
  json: string;
  bytea: string;
  uuid: string;
  inet: string;
  money: string;
  interval: string;
  oid: string;
}): Map<string, string> {
  const map = new Map<string, string>();
  const put = (names: string[], target: string): void => {
    for (const name of names) map.set(name, target);
  };
  put(['text', 'varchar', 'char', 'character', 'character varying', 'bpchar', 'citext', 'name'], engine.text);
  put(['int', 'int4', 'integer'], engine.integer);
  put(['int8', 'bigint'], engine.bigint);
  put(['int2', 'smallint'], engine.smallint);
  put(['tinyint'], engine.tinyint);
  put(['boolean', 'bool', 'bit'], engine.boolean);
  put(['numeric', 'decimal', 'dec'], engine.numeric);
  put(['float4', 'real'], engine.real);
  put(['float8', 'double precision', 'double', 'float'], engine.double);
  put(['date'], engine.date);
  put(['time', 'timetz', 'time without time zone', 'time with time zone'], engine.time);
  put(['timestamp', 'timestamp without time zone'], engine.timestamp);
  put(['timestamptz', 'timestamp with time zone'], engine.timestamptz);
  put(['json', 'jsonb'], engine.json);
  put(['bytea'], engine.bytea);
  put(['uuid'], engine.uuid);
  put(['inet'], engine.inet);
  put(['money'], engine.money);
  put(['interval'], engine.interval);
  put(['oid'], engine.oid);
  return map;
}

/** The engines whose `CAST(x AS type)` replaces PostgreSQL's `::type`. */
const CAST_DIALECTS: Record<string, CastDialect> = {
  sqlite: {
    types: castTypeMap({
      text: 'text',
      integer: 'integer',
      bigint: 'integer',
      smallint: 'integer',
      tinyint: 'integer',
      boolean: 'integer',
      numeric: 'numeric',
      real: 'real',
      double: 'real',
      date: 'text',
      time: 'text',
      timestamp: 'text',
      timestamptz: 'text',
      json: 'text',
      bytea: 'text',
      uuid: 'text',
      inet: 'text',
      money: 'text',
      interval: 'text',
      oid: 'integer',
    }),
    names: new Set(['text', 'integer', 'real', 'numeric', 'blob']),
    array: 'text',
    number: 'integer',
    hint: 'SQLite only supports the text, integer, real, numeric and blob cast targets',
  },
  mysql: {
    types: castTypeMap({
      text: 'char',
      integer: 'signed',
      bigint: 'signed',
      smallint: 'signed',
      tinyint: 'signed',
      boolean: 'signed',
      numeric: 'decimal(65,30)',
      real: 'float',
      double: 'double',
      date: 'date',
      time: 'time',
      timestamp: 'datetime',
      timestamptz: 'datetime',
      json: 'json',
      bytea: 'binary',
      uuid: 'char',
      inet: 'char',
      money: 'decimal(65,30)',
      interval: 'char',
      oid: 'unsigned',
    }),
    names: new Set(['char', 'signed', 'unsigned', 'decimal', 'double', 'float', 'real', 'date', 'datetime', 'time', 'binary', 'json']),
    array: 'char',
    number: 'signed',
    hint: 'MySQL accepts the char, signed, unsigned, decimal, double, float, real, date, datetime, time, binary and json cast targets',
  },
  mariadb: {
    types: castTypeMap({
      text: 'char',
      integer: 'signed',
      bigint: 'signed',
      smallint: 'signed',
      tinyint: 'signed',
      boolean: 'signed',
      numeric: 'decimal(65,30)',
      real: 'float',
      double: 'double',
      date: 'date',
      time: 'time',
      timestamp: 'datetime',
      timestamptz: 'datetime',
      // MariaDB's JSON is an alias for LONGTEXT and CAST rejects it.
      json: 'char',
      bytea: 'binary',
      uuid: 'char',
      inet: 'char',
      money: 'decimal(65,30)',
      interval: 'char',
      oid: 'unsigned',
    }),
    names: new Set(['char', 'signed', 'unsigned', 'decimal', 'double', 'float', 'real', 'date', 'datetime', 'time', 'binary']),
    array: 'char',
    number: 'signed',
    hint: 'MariaDB accepts the char, signed, unsigned, decimal, double, float, real, date, datetime, time and binary cast targets',
  },
  mssql: {
    types: castTypeMap({
      text: 'nvarchar(max)',
      integer: 'int',
      bigint: 'bigint',
      smallint: 'smallint',
      tinyint: 'tinyint',
      boolean: 'bit',
      numeric: 'decimal(38,18)',
      real: 'real',
      double: 'float',
      date: 'date',
      time: 'time',
      timestamp: 'datetime2',
      timestamptz: 'datetimeoffset',
      json: 'nvarchar(max)',
      bytea: 'varbinary(max)',
      uuid: 'uniqueidentifier',
      inet: 'nvarchar(max)',
      money: 'money',
      interval: 'nvarchar(max)',
      oid: 'bigint',
    }),
    names: new Set([
      'int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'float', 'real',
      'nvarchar', 'varchar', 'char', 'nchar', 'varbinary', 'binary', 'date', 'time',
      'datetime', 'datetime2', 'datetimeoffset', 'uniqueidentifier', 'money', 'xml',
    ]),
    array: 'nvarchar(max)',
    // `bigint` arrives as a string (`bignumber`); `decimal` is the driver's
    // number type that still covers every digit of an int8 (it rounds past
    // 2^53, exactly as `::text::jsonb` rounds in the PostgreSQL path).
    number: 'decimal(38,0)',
    hint: 'SQL Server accepts the int, bigint, smallint, tinyint, bit, decimal, numeric, float, real, nvarchar, varbinary, char, date, time, datetime2, datetimeoffset and uniqueidentifier cast targets',
  },
  oracle: {
    types: castTypeMap({
      text: 'varchar2(4000)',
      integer: 'number(10)',
      bigint: 'number(19)',
      smallint: 'number(5)',
      tinyint: 'number(3)',
      boolean: 'number(1)',
      numeric: 'number',
      real: 'binary_float',
      double: 'binary_double',
      date: 'date',
      time: 'varchar2(20)',
      timestamp: 'timestamp',
      timestamptz: 'timestamp with time zone',
      json: 'json',
      bytea: 'raw(2000)',
      uuid: 'varchar2(36)',
      inet: 'varchar2(4000)',
      money: 'number',
      interval: 'varchar2(4000)',
      oid: 'number(10)',
    }),
    names: new Set([
      'number', 'varchar2', 'char', 'nchar', 'nvarchar2', 'date', 'timestamp', 'json', 'raw',
      'boolean', 'binary_float', 'binary_double', 'integer', 'smallint', 'float', 'real', 'decimal', 'interval',
    ]),
    array: 'varchar2(4000)',
    number: 'number(19)',
    hint: 'Oracle accepts the number, varchar2, char, date, timestamp, timestamp with time zone, json, raw, boolean, binary_float and binary_double cast targets',
  },
};

/**
 * The SQL expression of a computed column: the function called on the row
 * (`"always_true"("items")`, or `"always_true"("p"."items")` in an embed).
 *
 * The row argument is the relation's row variable, exactly as PostgREST writes
 * it (`QueryBuilder.hs:302-316`: `fromQi relFunction <> "(" <> pgFmtIdent table <> "::" <> …`),
 * so an overloaded function resolves against the right table.
 */
export function computedExpression(
  knex: KnexInstance,
  prefix: string | undefined,
  table: { name: string },
  computed: { functionName: string },
  /** The column's data representation (`text -> json`), applied to the value. */
  formatter?: string | null,
): string {
  const quote = (name: string): string => wrapIdentifier(knex, name);
  // The row is the relation's own variable, which PostgREST leaves unquoted
  // and PostgreSQL folds to lower case (`pgFmtIdent` is applied to the function
  // name only, `QueryBuilder.hs:315`). A qualifier is an alias and stays quoted;
  // a `row` that is not a bare identifier is a cast (`anygrest_rpc::items`) and
  // is SQL as written.
  const row = prefix ? `${quote(prefix)}.${quote(table.name)}` : table.name;
  const call = `${quote(computed.functionName)}(${row})`;
  // A computed column has no stored form, so its text representation is applied
  // to the function's value (`pgFmtTableCoerce` over the computed item).
  return formatter ? `${formatter}(${call})` : call;
}

/**
 * Quotes one identifier through the dialect's own wrapper, without Knex's
 * dot-splitting (`??` reads `a.b` as two parts). The same call sql/filters.ts
 * `wrap` makes: Knex's `wrapIdentifier` runs its own callback.
 *
 * A dialect quotes identifiers its own way (backticks on MySQL), so the wrapper
 * is always asked; only the dot-splitting is undone, by quoting each part of a
 * `table.column` name on its own.
 */
function wrapIdentifier(knex: KnexInstance, name: string): string {
  const client = knex.client as unknown as {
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
 * Quotes one name that is a single identifier even when it holds dots: a column
 * really called `a.dotted.column` must stay one name, while `wrapIdentifier`
 * reads its dots as qualifiers.
 */
function oneIdentifier(knex: KnexInstance, name: string): string {
  // A name already quoted by a caller is content, and is quoted as written.
  const bare = name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name;
  if (!bare.includes('.')) return wrapIdentifier(knex, bare);
  const client = knex.client as unknown as {
    wrapIdentifier: (value: string, origImpl?: (value: string) => string) => string;
    wrapIdentifierImpl?: (value: string) => string;
  };
  // `wrapIdentifierImpl` quotes one identifier the way the client always does
  // (`"x"`, `` `x` ``, `[x]`), without a query builder; building one here is
  // what broke a name holding `:arr->ow::cast` on MySQL, whose compiler reads
  // the builder's `single` on construction.
  const quote = typeof client.wrapIdentifierImpl === 'function'
    ? (part: string): string => client.wrapIdentifierImpl!(part)
    : (part: string): string => `"${part.replace(/"/g, '""')}"`;
  // One part, so the dots stay inside one name.
  return client.wrapIdentifier(bare.replace(/"/g, '""'), quote);
}

/** A column name as a request writes it: lower-case, without a table qualifier. */
function requestName(name: string): string {
  const bare = name.replace(/^.*\./, '');
  return /^[a-z_][a-z0-9_$]*$/i.test(bare) ? bare.toLowerCase() : bare;
}

/**
 * The catalogue type of a column, for the array an `(any)` / `(all)` quantifier
 * builds. A computed column has no stored type, so the function's return type
 * is its type for every purpose (`anti_id` is a `bigint`, so
 * `lt(any).{3}` compares bigints).
 */
export function columnType(table: {
  columns: ReadonlyArray<{ name: string; dataType?: string }>;
  computedColumns?: ReadonlyArray<{ name: string; returnType: string }>;
}): (name: string) => string | undefined {
  const types = new Map<string, string>();
  for (const column of table.columns) types.set(column.name.toLowerCase(), column.dataType ?? '');
  for (const computed of table.computedColumns ?? []) types.set(computed.name.toLowerCase(), computed.returnType);
  return (name: string): string | undefined => types.get(requestName(name));
}

/**
 * The computed column named `name`, if the table has one. PostgREST resolves a
 * selected name to a stored column first and to a computed one otherwise, so
 * a function sharing an ordinary column's name never shadows it.
 *
 * `name` is looked up as written first, then as `requestName` folds it: the
 * engines that fold an unquoted name (SQLite, Oracle, MSSQL) keep the column
 * under its folded spelling, while PostgreSQL keeps `"Just A Server Model"`.
 */
export function findComputedColumn(table: Pick<TableMeta, 'computedColumns'>, name: string) {
  const candidates = table.computedColumns ?? [];
  return candidates.find((candidate) => candidate.name === name) ??
    candidates.find((candidate) => candidate.name === requestName(name));
}

/** Whether a select item names a computed column rather than a stored one. */
export function isComputedColumn(table: Pick<TableMeta, 'columns' | 'computedColumns'>, name: string): boolean {
  return !isStoredColumn(table, name) && findComputedColumn(table, name) !== undefined;
}

export function findColumn(table: TableMeta, name: string, caseInsensitive = false): ColumnMeta {
  const column = storedColumn(table, name, caseInsensitive);
  if (!column) {
    const written = table.columns.some((candidate) => candidate.name === name) ? name : requestName(name);
    throw new AnygrestError(400, '42703', `column ${table.name}.${written} does not exist`);
  }
  return column;
}

/** The stored column `name` reads, as written or as the request folds it. */
function storedColumn(
  table: Pick<TableMeta, 'columns'>,
  name: string,
  caseInsensitive = false,
): ColumnMeta | undefined {
  const exact = table.columns.find((candidate) => candidate.name === name) ??
    table.columns.find((candidate) => candidate.name === requestName(name));
  if (exact || !caseInsensitive) return exact;
  // An engine that compares identifiers without regard to case reports an
  // unquoted name as its catalog spells it: Oracle and SQL Server use upper
  // case, so a request's `id` has to find `ID`.
  const folded = requestName(name).toLowerCase();
  return table.columns.find((candidate) => candidate.name.toLowerCase() === folded);
}

/** Whether `name` is a stored column of `table`, as the request writes it. */
function isStoredColumn(table: Pick<TableMeta, 'columns'>, name: string, caseInsensitive = false): boolean {
  return storedColumn(table, name, caseInsensitive) !== undefined;
}

/**
 * A private alias for a hidden copy of an already-projected column. Rows are
 * shaped afterwards, so the exact name only has to be unique per statement and
 * a valid identifier.
 */
function renamedProjection(name: string, list: Array<string | KnexInstance.Raw>): string {
  const taken = new Set(list.map((item) => projectedAlias(item)));
  let candidate = `__anygrest_${name}`;
  for (let index = 2; taken.has(candidate); index += 1) candidate = `__anygrest_${name}_${index}`;
  return candidate;
}

/**
 * Renders the JSON path of a column (`data->>name`, `data->foo->>bar`).
 *
 * Every operation of the path is compiled in the order it was written
 * (`pgFmtJsonPath`, `Query/SqlFragment.hs:477-488`), so a key is read as a
 * key (`'foo'`) and an index as an integer (`'0'::int`); a signed index keeps
 * its sign, which is how PostgreSQL counts from the end of an array.
 *
 * PostgreSQL, CockroachDB and MySQL accept `->` / `->>`. MariaDB gained `->`
 * but not `->>` (11.4 answers `ERROR 1064` on it), and SQLite's `->` is a
 * pointer operator that only takes array indexes, so both go through
 * `JSON_EXTRACT` -- unquoted for the text form, since `JSON_EXTRACT` alone
 * yields a JSON string rather than its contents.
 *
 * SQL Server and Oracle have neither operator: each reads a path with
 * `JSON_VALUE` for the unquoted text and `JSON_QUERY` for the JSON fragment.
 * Verified against the live servers (SQL Server 2022, Oracle Database 23):
 *
 * - `JSON_VALUE('{"city":"London"}', '$.city')` answers `London` on both and
 *   `JSON_QUERY('{"addr":{"city":"London"}}', '$.addr')` answers the object.
 * - An absent key yields `NULL` from both, for both engines.
 * - The text result is comparable and orderable (`nvarchar` on SQL Server,
 *   `VARCHAR2` on Oracle), so the `WHERE` / `ORDER BY` of a path filter works.
 * - Neither engine requires the column to be declared `IS JSON`; a plain
 *   `CLOB` (Oracle) or `nvarchar(max)` (SQL Server) column is accepted.
 * - Oracle's `JSON_QUERY` defaults to `WITHOUT WRAPPER`, the single fragment
 *   the `->` form yields, so no wrapper clause is added. On Oracle it answers
 *   a scalar as its quoted JSON text (`"London"`); SQL Server's `JSON_QUERY`
 *   is defined for objects/arrays only and answers `NULL` for a scalar, which
 *   is the engine's own semantics.
 */
export function jsonExpression(
  knex: KnexInstance,
  source: string,
  path: JsonPath,
  dialectHint?: string,
  /**
   * PostgREST wraps a column that is not `json`/`jsonb` in `to_jsonb` before
   * the arrows (`SqlFragment.hs:288-291`), so a composite, an array or an
   * `unknown` type takes the same path (`fav_numbers?select=num->>i`).
   */
  toJson = false,
): string {
  // `source` is already quoted by the caller unless it is qualified.
  // `knex.client.dialect` is plain `mysql` even on MariaDB and `pg` on
  // CockroachDB, so a caller that knows the real engine passes it; otherwise
  // the knex name is all there is.
  const dialect = dialectHint ?? knexDialect(knex);
  // `toJson` comes from `jsonColumnToJson`, which is the whole of
  // `Plan.hs:352-357`: every column whose type is not `json`/`jsonb` is
  // wrapped, a composite and an array included, because the arrows have no
  // operator for those types.
  //
  // `to_jsonb` itself is PostgreSQL's (CockroachDB carries it too). The other
  // engines read a text column holding JSON directly, and each one's reader
  // (`json_extract`, `JSON_VALUE` / `JSON_QUERY`) parses it on its own;
  // wrapping would emit a function they do not have. MariaDB makes this
  // reachable rather than theoretical: its `json` is an alias for `longtext`,
  // so a column declared `json` still reports `longtext` and takes this branch.
  const base = toJson && postgresFamily(dialect) ? `to_jsonb(${source})` : source;
  let expression = base;
  path.operations.forEach((operation, index) => {
    const last = index === path.operations.length - 1;
    expression = jsonStep(knex, dialect, expression, operation, jsonOperand(dialect, operation.operand), last);
  });
  return expression;
}

/**
 * One SQL string literal holding `value`, escaped for `dialect`.
 *
 * `'` is doubled everywhere. Backslash is an escape character inside a plain
 * string literal on MySQL and MariaDB (unless `NO_BACKSLASH_ESCAPES` is set),
 * so there it is doubled as well: without that a key ending in `\` escapes the
 * closing quote and the rest of the query is read as SQL. The engines that
 * treat backslash literally (PostgreSQL, SQLite, SQL Server, Oracle) get it
 * unchanged, where doubling would change the key.
 */
export function sqlStringLiteral(dialect: string, value: string): string {
  const escaped = mysqlFamily(dialect) ? value.replace(/\\/g, '\\\\').replace(/'/g, "''") : value.replace(/'/g, "''");
  return `'${escaped}'`;
}

/** True for the engines whose plain string literals take backslash escapes. */
function mysqlFamily(dialect: string): boolean {
  return dialect === 'mysql' || dialect === 'mariadb';
}

/**
 * The identity `to_jsonb` a column's JSON path needs: `false` when the column
 * is already `json`/`jsonb` (`Plan.hs:352-357` `resolveTypeOrUnknown`), `true`
 * for every other type.
 */
export function jsonColumnToJson(column: Pick<ColumnMeta, 'dataType'> | undefined): boolean {
  const type = (column?.dataType ?? '').toLowerCase();
  return type !== 'json' && type !== 'jsonb';
}

/**
 * One operand as it is written in SQL: a key is a plain string and an index
 * `'1'::int` (`pgFmtJsonPath`, `Query/SqlFragment.hs:477-488`). A signed
 * index keeps its sign - `pJIdx` drops the one it reads, so `->>-1` counts
 * from the end of an array, which its positive key would not.
 */
function jsonOperand(dialect: string, operand: JsonOperand): string {
  if (!operand.index) return sqlStringLiteral(dialect, operand.key);
  // `pJIdx` drops the sign it reads, but the operand PostgreSQL gets is the
  // whole signed number (`pgFmtJsonOperand`, `SqlFragment.hs`), so `->>-1`
  // counts from the end of the array.
  return `${sqlStringLiteral(dialect, `${operand.negative ? '-' : ''}${operand.key}`)}::int`;
}

/**
 * A JSON path item with a cast (`->>foo::json`, `->>int::integer`), compiled
 * like `pgFmtApplyCast (pgFmtTableCoerce ...)`: the accessed value is cast.
 *
 * The item is written with no `AS` alias when the request names none,
 * exactly as `pgFmtSelectItem` writes it (`pgFmtAs Nothing` is empty), so the
 * output column is named after the cast by PostgreSQL itself
 * (`settings->>foo::json` is the column `json`), and `read.ts`
 * `renameCastItems` restores the request's own name. An explicit alias is the
 * only way to rename it in SQL (`myFoo:settings->>foo::json`).
 *
 * A cast to `json` is followed by `::jsonb`: a `json` cast result reaches the
 * response as the text the driver hands over, while `jsonb` is the value.
 */
function jsonCastItem(
  knex: KnexInstance,
  source: string,
  path: JsonPath,
  cast: string,
  alias: string | undefined,
  dialect?: string,
  column?: ColumnMeta,
): string {
  const expression = `(${jsonExpression(knex, source, path, dialect, jsonColumnToJson(column))})`;
  const lower = cast.trim().toLowerCase();
  // `CAST(x AS json)` is read back as its text, so a `json` cast is written
  // `::jsonb`, which PostgreSQL reads as the value itself.
  const item = lower === 'json'
    ? `CAST( ${expression} AS ${castTarget(knex, 'json', dialect)} )::${castTarget(knex, 'jsonb', dialect)}`
    : `CAST( ${expression} AS ${castTarget(knex, cast, dialect)} )`;
  return alias === undefined ? item : `${item} as ${wrapIdentifier(knex, alias)}`;
}

/** One JSON access, `->` / `->>`, on `expression`. */
function jsonStep(
  knex: KnexInstance,
  dialect: string,
  expression: string,
  operation: JsonPath['operations'][number],
  operand: string,
  last: boolean,
): string {
  const kind = operation.kind;
  // The path form of each operation is built from the key itself (`jsonPathOf`)
  // and then written once as a SQL string literal for the engine, never sliced
  // out of the operand `jsonOperand` already quoted: that is what let a `\` in
  // a key escape the closing quote on MySQL/MariaDB.
  const path = jsonPathOf(operation.operand);
  if (isSqlite(knex)) {
    // SQLite reads the path as the JSON path syntax, `$.key` or `$."quoted key"`.
    return `json_extract(${expression}, ${sqlStringLiteral(dialect, path)})`;
  }
  if (dialect === 'mariadb') {
    const extracted = `json_extract(${expression}, ${sqlStringLiteral(dialect, path)})`;
    return kind === 'text' ? `json_unquote(${extracted})` : extracted;
  }
  if (dialect === 'mssql' || dialect === 'oracle') {
    // `JSON_VALUE` takes the whole path in one string, `'$.key'` for a key and
    // `'$[0]'` for an index, so the path is built once here rather than per
    // step; each step of the path above is already read as JSON.
    const reader = kind === 'text' ? 'JSON_VALUE' : 'JSON_QUERY';
    return `${reader}(${expression}, ${sqlStringLiteral(dialect, path)})`;
  }
  const arrow = kind === 'text' || dialect !== 'postgres' ? '->>' : '->';
  return `${expression} ${arrow} ${operand}`;
}

/**
 * The `$`-rooted path one operation reads: `$.key`, `$."key with space"` or
 * `$[0]`.
 *
 * The path is returned unquoted; the caller writes it with `sqlStringLiteral`
 * for the engine. A key is written bare when it is a plain identifier
 * (`[A-Za-z_][A-Za-z0-9_-]*`), as before, and as a double-quoted segment
 * otherwise (`SQL/JSON path language`, also SQLite's JSON path): a key holding
 * a space, a quote, a backslash or an operator does not become path syntax of
 * its own. `"` and `\` inside a quoted segment are backslash-escaped, which is
 * how SQL/JSON and SQLite read them.
 */
function jsonPathOf(operand: JsonOperand): string {
  if (operand.index) return `$[${operand.negative ? '-' : ''}${operand.key}]`;
  const key = operand.key;
  // A control character cannot be written in a path string on every engine
  // (SQL Server and Oracle refuse it), so the key is refused like an identifier.
  if (/[\u0000-\u001f]/.test(key)) {
    throw AnygrestError.badRequest(
      `invalid JSON path key '${key}'`,
      'JSON path keys must not hold control characters',
    );
  }
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) return `$.${key}`;
  const segment = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `$."${segment}"`;
}

function isSqlite(knex: KnexInstance): boolean {
  const dialect = (knex.client as unknown as { dialect?: string }).dialect ?? '';
  return dialect.startsWith('sqlite');
}

/** True for the engines that carry PostgreSQL's `to_jsonb` and arrows. */
function postgresFamily(dialect: string): boolean {
  return dialect === 'postgres' || dialect === 'cockroachdb';
}

/** The engine family `knex` is connected to, as `DatabaseClient.dialect` names it. */
function knexDialect(knex: KnexInstance): string {
  return (knex.client as unknown as { dialect?: string }).dialect ?? '';
}

/**
 * True when a column's output name (`name`) would collide with another request
 * item: a JSON path whose key is that name (`data->>name` is issued as the key,
 * `Select.hs`), the column's own name being shadowed by `x:name`, or the name
 * already projected (`email:id,id`). The copy then gets a private alias and is
 * restored in request order afterwards, so no value shadows another.
 */
function outputNameTaken(
  table: TableMeta,
  select: SelectNode[],
  node: ColumnNode,
  list: Array<string | KnexInstance.Raw>,
): boolean {
  const name = (node.alias || (node.jsonPath ? jsonPathLastKey(node.jsonPath) : node.column)).toLowerCase();
  // A JSON path (`data->>name`) may be written for a column that does not exist
  // (`note` need not be a column of `data`'s row), so the parser only marks it
  // on the node's own alias; one that aliases a real column compares its column.
  const clash = select.some((other) => {
    if (other === node || other.kind !== 'column') return false;
    if (other.jsonPath) return (other.alias || jsonPathLastKey(other.jsonPath)).toLowerCase() === name;
    return (other.alias || other.column).toLowerCase() === name;
  });
  return clash || list.some((item) => projectedAlias(item) === (node.alias || node.column));

}

/** The alias `name`, or a numbered variant when the select already uses it. */
function uniqueAlias(name: string, list: Array<string | KnexInstance.Raw>): string {
  const taken = list.map((item) => projectedAlias(item));
  if (!taken.includes(name)) return name;
  let candidate = `${name}_1`;
  for (let index = 2; taken.includes(candidate); index += 1) candidate = `${name}_${index}`;
  return candidate;
}

/** The alias a compiled select item projects (`... as <alias>`). */
export function projectedAlias(item: string | KnexInstance.Raw): string | null {
  const raw = item as { toSQL?: () => { sql: string } };
  const sql = typeof raw.toSQL === 'function' ? raw.toSQL().sql : String(item);
  let end = sql.length;
  while (end > 0 && isWhitespace(sql.charCodeAt(end - 1))) end -= 1;
  if (end === 0) return null;

  let aliasEnd = end;
  let closingQuote = '';
  if (sql[aliasEnd - 1] === '`' || sql[aliasEnd - 1] === '"' || sql[aliasEnd - 1] === ']') {
    closingQuote = sql[aliasEnd - 1]!;
    aliasEnd -= 1;
  }

  let aliasStart = aliasEnd;
  while (aliasStart > 0 && isAliasChar(sql.charCodeAt(aliasStart - 1))) aliasStart -= 1;
  if (aliasStart === aliasEnd) return null;

  let beforeAlias = aliasStart;
  if (closingQuote) {
    const openingQuote = closingQuote === ']' ? '[' : closingQuote;
    if (aliasStart === 0 || sql[aliasStart - 1] !== openingQuote) return null;
    beforeAlias = aliasStart - 1;
  }
  while (beforeAlias > 0 && isWhitespace(sql.charCodeAt(beforeAlias - 1))) beforeAlias -= 1;
  if (beforeAlias < 2) return null;
  if (sql[beforeAlias - 2]?.toLowerCase() !== 'a' || sql[beforeAlias - 1]?.toLowerCase() !== 's') return null;
  if (beforeAlias < 3 || !isWhitespace(sql.charCodeAt(beforeAlias - 3))) return null;
  return sql.slice(aliasStart, aliasEnd);
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13 ||
    code === 160 || code === 0xfeff;
}

function isAliasChar(code: number): boolean {
  return code === 95 || code === 36 ||
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122);
}

/**
 * The data representation formatter of a column in `schema`, or `null` when its
 * type has none (`db/schema.ts` `outputFormatter`). Only a domain can have one:
 * it is the `<domain> -> json` cast function PostgREST reads from `pg_cast`
 * (`Catalog/Query.hs` `dataRepresentations`, `Plan.hs` `withOutputFormat`).
 */
export function columnFormatter(
  schema: { outputFormatter(column: Pick<ColumnMeta, 'dataType'>): string | null },
): (column: ColumnMeta) => string | null {
  return (column) => schema.outputFormatter(column);
}

/**
 * A projected column, under `name`.
 *
 * Without a data representation it is the bare (optionally qualified) column,
 * so the driver still reads the native value. With one — a domain column — the
 * value is the formatter's result: `fmt(col)`, and it must be aliased, because
 * the expression has no name of its own (`pgFmtCoerceNamed`,
 * `Query/SqlFragment.hs:298-301`).
 */
function projected(
  knex: KnexInstance,
  column: ColumnMeta,
  prefix: string | undefined,
  name: string,
  formatter?: (column: ColumnMeta) => string | null,
): string | KnexInstance.Raw {
  const source = prefix ? `${prefix}.${column.name}` : column.name;
  const formatterFunction = formatter?.(column) ?? null;
  // A qualified name is two identifiers, each quoted separately (`"a"."b"`);
  // wrapping the whole dotted string would quote it as one name.
  const quoted = prefix
    ? `${wrapIdentifier(knex, prefix)}.${wrapIdentifier(knex, column.name)}`
    : oneIdentifier(knex, source);
  if (formatterFunction) return knex.raw(`${formatterFunction}(${quoted}) as ??`, [name]);
  // A composite is only a JSON object once `to_jsonb` wrapped it.
  const composite = compositeJsonProjection(knex, quoted, column, name);
  if (composite) return knex.raw(composite);
  // The column is always one identifier: it is quoted here rather than left as
  // a bare string, because Knex reads a bare `a.b` as the qualified name `b`
  // of `a`, and a column really called `a.dotted.column` must stay one name.
  // It is returned as raw SQL, since a string would be quoted a second time.
  return name === column.name ? knex.raw(quoted) : knex.raw(`${quoted} as ??`, [name]);
}

/**
 * A composite column's projection, or `undefined` for any other column.
 *
 * A composite has no arrow operator and no JSON text form, so PostgreSQL would
 * send its text (`(0.5,0.5)`); PostgREST answers the JSON object `to_json` of it
 * (`{"i":0.5,"r":0.5}`). The value is wrapped in `to_jsonb` here, which yields
 * the object — the wrap spelled `CAST(col AS type)` first, or a row whose value
 * comes from a row variable would be rendered with its fields numbered
 * (`{"f1":…}`). The column is already quoted by the caller.
 */
export function compositeJsonProjection(
  knex: KnexInstance,
  selected: string,
  column: ColumnMeta,
  name: string,
): string | undefined {
  if (!isCompositeType(column.dataType) && !isCompositeType(column.baseType)) return undefined;
  const spelling = column.dataType || column.baseType || '';
  // The type is the engine's own spelling from the catalogue, not a request's
  // cast name, so it reaches `CAST` as it is.
  return `to_jsonb(CAST(${selected} AS ${spelling})) as ${wrapIdentifier(knex, name)}`;
}

/**
 * Builds the SQL select list for one table.
 *
 * `requiredColumns` (join keys used for stitching embeds) are always included,
 * even when the query selects an explicit column list.
 */
/**
 * An aggregate select (`count()`, `col.sum()`, `col->>key::int.sum()`), rendered
 * as `fn(expression) as alias` (`Query/SqlFragment.hs` `pgFmtSelectItem`, whose
 * aggregate arm wraps the column expression). `count()` counts every row of the
 * group and has no expression to wrap.
 */
function aggregateItem(
  knex: KnexInstance,
  table: TableMeta,
  node: ColumnNode,
  prefix: string | undefined,
  looseCase: boolean,
  dialect?: string,
): KnexInstance.Raw {
  const name = node.alias || node.aggregate!;
  const fn = node.aggregate!;
  // The cast applies to the aggregate's result, not to the column it reads.
  const wrapped = (expression: string) => knex.raw(
    node.cast
      ? `CAST(??(${expression}) AS ${castTarget(knex, node.cast, dialect)}) as ??`
      : `??(${expression}) as ??`,
    [knex.raw(fn), name],
  );
  if (node.column === '') return wrapped('*');

  const column = findColumn(table, node.column, looseCase);
  const source = prefix ? `${prefix}.${column.name}` : column.name;
  let expression = knex.client.wrapIdentifier(source, {}) as string;
  if (node.jsonPath) {
    expression = `(${jsonExpression(knex, source, node.jsonPath, dialect, jsonColumnToJson(column))})`;
  }
  // A cast written before the aggregate (`x::int.sum()`) converts the value the
  // aggregate reads; the one after it (`sum()::text`) converts its result.
  if (node.inputCast) expression = `CAST(${expression} AS ${castTarget(knex, node.inputCast, dialect)})`;
  return wrapped(expression);
}

export function buildSelectList(
  table: TableMeta,
  select: SelectNode[],
  knex: KnexInstance,
  prefix?: string,
  requiredColumns: string[] = [],
  /** Aggregates are compiled separately by the dialect (see `read.ts`). */
  ignoreAggregates = false,
  /**
   * The data representation formatter of a column (`<domain> -> json`), applied
   * to the projected value like `Query/SqlFragment.hs` `pgFmtTableCoerce`.
   */
  formatter?: (column: ColumnMeta) => string | null,
  /**
   * The engine `knex` is connected to. `knex.client.dialect` cannot tell
   * MariaDB from MySQL, and the two disagree on the JSON arrow operators.
   */
  dialect?: string,
  /** The table an aggregate reads its column from, when the select hoisted one from a spread. */
  aggregateTable?: TableMeta,
  /**
   * Qualifier for the hoisted spread's plain columns (`budget_categories.`), so
   * the grouped read names them in the joined relation.
   */
  hoistedPrefix?: string,
): Array<string | KnexInstance.Raw> {
  const list: Array<string | KnexInstance.Raw> = [];
  const seen = new Set<string>();
  const looseCase = isCaseInsensitive(dialect ?? knexDialect(knex));
  const wantsAllColumns =
    select.length === 0 ||
    select.some((node) => node.kind === 'column' && node.column === '*');

  if (wantsAllColumns) {
    // Expanded explicitly (instead of `*`) so required join keys can be added.
    for (const column of table.columns) {
      seen.add(JSON.stringify(['*', column.name]));
      list.push(projected(knex, column, prefix, column.name, formatter));
    }
  } else {
    for (const node of select) {
      if (node.kind !== 'column' || node.column === '*') continue;
      if (node.aggregate) {
        if (ignoreAggregates) continue;
        // A hoisted spread aggregate reads its own table's column, qualified by
        // the joined relation (`read.ts` `hoistedSpread`).
        const source = node.hoisted === true && aggregateTable ? aggregateTable : table;
        list.push(aggregateItem(knex, source, node, node.hoisted === true ? prefix : undefined, looseCase, dialect));
        continue;      }
      // A name with a `.` is a computed column looked up by its whole written
      // name (`Plan.hs:336-344` `resolveTableFieldName`), never a stored one.
      const wanted = node.qualifiedName ?? node.column;
      // `resolveOrError`: the stored column is looked up first, then the
      // computed one; a name found in neither is `42703` (`Plan.hs:352-357`).
      // A name with a `.` is never a stored column, so it goes straight to the
      // row type's functions.
      const stored = !node.qualifiedName && isStoredColumn(table, node.column, looseCase);
      const computed = stored ? undefined : findComputedColumn(table, wanted);
      // A hoisted spread's plain column belongs to the joined relation, which
      // this select list was built for (`hoistedPrefix`): it is projected
      // qualified (`budget_categories.budget_owner`) so the group key and the
      // lifted output name both resolve there. The column is this table's own,
      // so `stored` is true here; the prefix decides where it is read from.
      if (hoistedPrefix !== undefined) {
        list.push(knex.raw(`?? as ??`, [knex.raw(`${hoistedPrefix}${node.column}`), node.alias || node.column]));
        continue;
      }
      // An aggregate reads the table passed for it (`aggregateTable`), which is
      // another table's when a spread hoisted the aggregate but this level
      // projects the join key: a name this table lacks is left to the engine
      // (`42703`), as PostgREST lets the engine answer it.
      if (!stored && !computed) {
        const written = node.qualifiedName ? node.column : requestName(node.column);
        throw new AnygrestError(400, '42703', `column ${table.name}.${written} does not exist`);
      }
      if (computed) {
        // A computed column is the function applied to the row
        // (`QueryBuilder.hs:302-316`). Its output name is its alias, which the
        // parser fills with the column name when no alias is written.
        const name = node.alias || wanted;
        // A computed column has no stored form, so its text representation is
        // applied to the function's value like any projected column's.
        const formatterFunction = formatter?.(computed as unknown as ColumnMeta) ?? null;
        const expression = computedExpression(knex, prefix, table, computed, formatterFunction);
        const target = list.some((item) => projectedAlias(item) === name) ? uniqueAlias(name, list) : name;
        list.push(knex.raw(`?? as ??`, [knex.raw(expression), target]));
        continue;
      }
      const column = findColumn(table, node.column, looseCase);
      const aliased = node.alias && node.alias !== column.name ? { alias: node.alias } : null;
      const target = aliased?.alias ?? column.name;
      // The same item twice (`id,id`) is one column; two aliases of one column
      // (`a:id,b:id`) are two, and neither replaces the other.
      const seenKey = JSON.stringify([column.name, node.cast ?? null, node.jsonPath ?? null, target]);
      if (seen.has(seenKey)) continue;
      seen.add(seenKey);
      const source = prefix ? `${prefix}.${column.name}` : column.name;
      // Keep the first occurrence of a name: a plain `id` or a second alias
      // (`a:id`) must not replace a column already projected under that name
      // (PostgREST renders both items; the JSON object keys are unique).
      const duplicateTarget = list.some((item) => projectedAlias(item) === target);
      if (node.jsonPath) {
        // PostgREST names the projected value after the key (`data->>name` is
        // `name`) and always aliases it: the expression has no usable name. A
        // name already taken is qualified (`name_1`) instead of being dropped,
        // so `select=note,data->>note` keeps both values.
        const expression = jsonExpression(knex, prefix ? wrapIdentifier(knex, source) : source, node.jsonPath, dialect, jsonColumnToJson(column));
        const name = duplicateTarget ? uniqueAlias(target, list) : target;
        // A cast of a path applies to the value the path reads, before the
        // output name is given to it (`pgFmtApplyCast (pgFmtTableCoerce ...)`).
        if (node.cast) {
          list.push(knex.raw(jsonCastItem(knex, source, node.jsonPath, node.cast, name, dialect, column)));
          continue;
        }
        list.push(knex.raw('?? as ??', [knex.raw(expression), name]));
        continue;
      }
      if (node.cast) {
        // A cast expression would be named after the SQL text, so it is always
        // given the column's own name (what PostgREST returns). A domain
        // column's formatter is applied first, `CAST(fmt(col) AS type)`:
        // PostgREST casts the *formatted* value (`Query/SqlFragment.hs`
        // `pgFmtApplyCast` over `pgFmtTableCoerce`), so `label_color::text` is
        // the formatter's JSON text, `"\"#000000\""`, not the domain's `0`.
        const formatterFunction = formatter?.(column) ?? null;
        const target = node.alias || column.name;
        // A JSON path with a cast (`->>foo::integer`, `->>int::integer`) casts
        // the value the path reads (`pgFmtApplyCast (pgFmtTableCoerce ...)`,
        // `Query/SqlFragment.hs:316-332`).
        if (node.jsonPath) {
          list.push(knex.raw(jsonCastItem(knex, source, node.jsonPath, node.cast, node.alias, dialect, column)));
          continue;
        }
        const expression = castExpression(
          knex,
          formatterFunction
            ? `${formatterFunction}(${oneIdentifier(knex, source)})`
            : oneIdentifier(knex, source),
          node.cast,
          target,
          dialect,
        );
        // The cast expression carries its own `AS <name>` (see
        // `castExpression`) and is SQL, not an identifier: pushed as a raw
        // fragment, or Knex would quote it as a string.
        list.push(knex.raw(expression));
        continue;
      }
      if (aliased) {
        // A second alias (`a:id,b:id`) keeps its own name: the alias is a
        // distinct requested column, unlike a plain key repeated internally.
        // An `int8` column has no other way to reach the JSON: the driver reads
        // it as text, so it is cast on the way out (`castItem`) unless the
        // request already casts it.
        // `format_type` names this type `bigint`, not `int8`.
        const isBigInt = /^(big)?int8$|^bigint$/.test(column.dataType.toLowerCase());
        if (!isBigInt || formatter?.(column)) {
          list.push(projected(knex, column, prefix, aliased.alias, formatter));
        } else {
          list.push(
            knex.raw(castItem(knex, wrapIdentifier(knex, source), 'int8', aliased.alias, true, dialect)),
          );
        }
      } else {
        // A repeated name is projected as it is. PostgREST writes a plain item
        // with no alias at all (`pgFmtSelectItem`, `Query/SqlFragment.hs`:
        // `<> pgFmtAs alias`, and `pgFmtAs Nothing` is empty), so `id,id` is
        // `SELECT id, id` and PostgreSQL names both columns `id` - the row
        // reads one value, no numbering and no private alias.
        list.push(projected(knex, column, prefix, column.name, formatter));
      }
    }
  }

  for (const required of requiredColumns) {
    // The value may already be projected: as the column itself (a plain item is
    // written as the bare column, so it has no `as` and `projectedAlias` reads
    // nothing), under an alias (`id:x`, a cast keeps its own name), or under a
    // private alias (a name collision). A second copy would only make the
    // column name ambiguous in SQL — a derived table keeps both copies, and
    // PostgreSQL then refuses to name either of them by qualifier (`42702`).
    const already = list.some((item) => {
      const alias = projectedAlias(item);
      if (alias === required || alias === `__anygrest_${required}`) return true;
      if (alias !== null) return false;
      // A bare projection is the column, quoted the way the engine quotes it.
      const written = item as { toSQL?: () => { sql: string } };
      const bare = typeof written.toSQL === 'function' ? written.toSQL().sql.trim() : String(item).trim();
      return bare === required || bare === oneIdentifier(knex, prefix ? `${prefix}.${required}` : required);
    });
    if (already) continue;
    list.push(prefix ? `${prefix}.${required}` : required);
  }

  return list;
}

/**
 * The names a spread lifts onto its parent row, in request order. A nested
 * spread inside it lifts onto the same row, so its names travel with them
 * (`...child_entities(a,...entities(b))` answers `a` and `b` side by side).
 */
function liftedBySpread(relation: RelationNode): string[] {
  const names: string[] = relation.children.flatMap((node): string[] => {
    if (node.kind === 'relation') return node.spread === true ? liftedBySpread(node) : [];
    if (node.column === '*') return [];
    return [node.alias || (node.jsonPath ? jsonPathLastKey(node.jsonPath) : node.aggregate || node.column)];
  });
  return [...new Set(names)];
}

/**
 * Puts a fetched row into the order the select asked for.
 *
 * The select list keeps every requested value under a unique alias, so a column
 * that a JSON path or another alias would have shadowed is fetched under a
 * private name. This moves each request item back to its output name, in
 * request order, so `select=email:id,id` is `{email, id}` and `select=note,data->>note`
 * keeps both the column and the JSON value (the later one qualified as
 * `note_1`, since JSON object keys are unique).
 *
 * `*` selects and aggregate selects return the row as fetched; a spread's
 * lifted names are placed where the request wrote the spread, since PostgREST
 * emits the hoisted items at that position (`AggregateFunctionsSpec.hs`,
 * "supports aggregates from a spread relationships grouped by spreaded fields
 * from other relationships": `...process_costs(cost.sum())` then
 * `...process_categories(name)` answers `name` before `sum`).
 */
export function shapeSelectOrder(
  row: Record<string, unknown>,
  select: SelectNode[],
): Record<string, unknown> {
  if (select.length === 0 || select.some((node) => node.kind === 'relation' && node.spread !== true)) {
    return row;
  }
  const ordered: Record<string, unknown> = {};
  // A `*` expands in place: the row's own columns, in table order, at the
  // position the request wrote it, then the remaining select items
  // (`QuerySpec.hs`: `select=id,field-with_sep` puts `id` first even though the
  // table declares the other column first; `rpc:data->>name` beside a column
  // keeps both). A column the row does not carry is skipped.
  const rowColumnNames = Object.keys(row);
  for (const node of select) {
    if (node.kind === 'column' && node.column === '*') {
      for (const column of rowColumnNames) {
        if (Object.hasOwn(ordered, column)) continue;
        defineSafeProperty(ordered, column, row[column]);
      }
      continue;
    }

    if (node.kind !== 'column') {
      // A spread's lifted names sit where the request wrote the spread.
      if (node.kind === 'relation' && node.spread === true) {
        for (const name of liftedBySpread(node)) {
          if (!(name in row) || Object.hasOwn(ordered, name)) continue;
          defineSafeProperty(ordered, name, row[name]);
        }
      }
      // An embed's key sits where the request wrote it, before the columns that
      // follow it (`Plan.hs` `selectColumn`/`readPlan` keep the request order,
      // `QueryBuilder.hs` emits the joins in that same order).
      if (node.kind === 'relation' && node.spread !== true && node.alias in row && !Object.hasOwn(ordered, node.alias)) {
        defineSafeProperty(ordered, node.alias, row[node.alias]);
      }
      continue;
    }
    const name = node.alias || (node.aggregate ? node.aggregate : node.jsonPath ? jsonPathLastKey(node.jsonPath) : node.column);

    // A selected item is fetched under `name` itself: a plain column keeps its
    // own name, an alias is its `AS`, and a JSON path is aliased with its last
    // key (what `buildSelectList` writes), a cast included.
    const source = node.alias || (node.aggregate ? node.aggregate : node.jsonPath ? jsonPathLastKey(node.jsonPath) : node.column);
    if (!(source in row)) continue;
    // A name already used by an earlier item is dropped, as PostgREST does:
    // `pgFmtAs` (`Query/SqlFragment.hs`) emits the requested alias verbatim and
    // never numbers or qualifies it, so `id,id` is one key and a JSON tail that
    // collides with a column is shadowed rather than renamed.
    if (Object.hasOwn(ordered, name)) continue;
    defineSafeProperty(ordered, name, row[source]);
  }
  return ordered;
}

/**
 * The request output names a select renders (aliases, JSON keys, plain
 * columns), ignoring a computed column's name so a stored column of the same
 * name stays distinguishable from it: such a stored column must still be
 * fetched for its `*`/plain item, even when the computed one shares its name
 * (`select=*` alongside `select=id,always_true`).
 */
export function isProjectedColumn(
  select: SelectNode[],
  name: string,
  isComputed: (column: string) => boolean,
  /**
   * `true` when a star renders this level's stored columns where they are read
   * under a private name (`anygrest_from_<table>.*`): the star's item already
   * fetches the column, so a second plain item would name it twice.
   */
  starHidesNames = false,
): boolean {
  return select.some(
    (node) =>
      node.kind === 'column' &&
      (!starHidesNames ||
        node.column === '*' ||
        !(node.alias === undefined && node.jsonPath === undefined && node.cast === undefined && isComputed(name))) &&
      // A star is written with `alias: '*'` by the parser, which is not an
      // alias: the column keeps the name it was selected under.
      ((node.column === '*' && (node.alias === undefined || node.alias === '*')) ||
        // A JSON path item is named after its key, or after its cast when the
        // request casts it (PostgREST writes the bare `CAST( ... AS type )`,
        // whose column PostgreSQL names after the cast).
        (node.jsonPath !== undefined
          ? (node.alias || (node.cast ? node.cast : jsonPathLastKey(node.jsonPath))) === name
          : (node.alias ?? node.column) === name && !(node.alias === undefined && isComputed(node.column)))),
  );
}

/**
 * The type of each value a select puts in the response, keyed by its output
 * name, so a value read as text is serialized by that type and not by the type
 * of the column it came from: `id::text` is text, an int8 alias is a number.
 * A JSON path and a computed column are left to their own handling.
 */
export function projectedTypes(
  table: TableMeta,
  select: SelectNode[],
): Map<string, string> | null {
  const types = new Map<string, string>();
  // A item with no type of its own is recorded too: its name is then left out of
  // the serializer's map, so a column of the same name keeps its own type only
  // where the select names it literally.
  let typed = false;
  for (const node of select) {
    if (node.kind !== 'column' || node.column === '*') continue;
    // A JSON path's value is read from the engine's JSON: `->` yields the JSON
    // value itself and `->>` its text, unless the request casts it. A
    // `json`/`jsonb` column is rendered as the JSON it spells; a column
    // wrapped in `to_jsonb` yields `jsonb`, whose scalars are JSON text
    // (`"0.5"`, `"baz"`) and are read back as values; the text form
    // (`->>`) is the value's own text either way. An aggregate over a path has
    // the aggregate's type.
    const name = node.alias || node.aggregate || node.column;
    // `count` is a bigint, `sum`/`avg` a numeric, and `min`/`max` keep the type
    // of the column they aggregate (`Query/SqlFragment.hs` `pgFmtAggregate`).
    if (node.aggregate) {
      const aggregated = table.columns.find((candidate) => candidate.name === node.column);
      const own = node.aggregate === 'count' ? 'bigint'
        : node.aggregate === 'sum' || node.aggregate === 'avg' ? 'numeric'
          : aggregated?.dataType || aggregated?.baseType || '';
      types.set(name.toLowerCase(), node.cast ?? own);
      continue;
    }
    const computed = isComputedColumn(table, node.column);
    if (computed) continue;
    const column = table.columns.find((candidate) => candidate.name === requestName(node.column));
    if (!column) continue;
    if (node.jsonPath) {
      const last = node.jsonPath.operations[node.jsonPath.operations.length - 1];
      // A `->>` step reads the value's own text, while `->` yields the JSON
      // value: `jsonb` from a `to_jsonb` wrap, the text a `json` column holds.
      // `json` names both, and the value is read as the JSON it spells.
      const lastKind = last ? last.kind : undefined;
      if (node.cast) {
        // The cast decides what PostgreSQL writes into the response
        // (`->>int::integer` is `1`), and the value is read back as that type.
        types.set(name.toLowerCase(), node.cast);
      } else if (lastKind !== 'text') {
        types.set(name.toLowerCase(), 'json');
      }
      typed = true;
      continue;
    }
    types.set(name.toLowerCase(), node.cast ?? (column.dataType || column.baseType || ''));
  }
  return types.size > 0 || typed ? types : null;
}

/** Columns referenced by a select clause, used for validation and column hints. */
export function selectedColumnNames(select: SelectNode[]): string[] {
  const names: string[] = [];
  for (const node of select) {
    if (node.kind === 'column' && node.column !== '*') names.push(node.column);
  }
  return names;
}

/**
 * Splits a select tree into the aggregates it requests.
 *
 * An aggregate select is grouped by its plain columns (`Query/SqlFragment.hs`
 * `pgFmtGroup`); inside an embed the group also carries the parent join key.
 */
export function splitAggregates(select: SelectNode[]): { counts: ColumnNode[]; rest: SelectNode[] } {
  const counts: ColumnNode[] = [];
  const rest: SelectNode[] = [];
  for (const node of select) {
    if (node.kind === 'column' && node.aggregate) counts.push(node);
    else rest.push(node);
  }
  return { counts, rest };
}
