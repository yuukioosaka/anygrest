/**
 * `CAST(x AS …)` targets for the engines that have no PostgreSQL `::` syntax.
 *
 * Each entry maps the PostgreSQL type name a request may write (`text`,
 * `integer`, `jsonb`, …) onto the engine's spelling; the engine's own type
 * names are accepted verbatim (`CastDialect.names`).
 */
import { AnygrestError } from '../errors.js';
import type { Dialect } from './names.js';

/** One engine's `CAST(x AS …)` targets, following the SQLite design. */
export interface CastDialect {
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

export function castTargetOf(engine: CastDialect, type: string): string {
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
export const CAST_TYPE = /^[A-Za-z_][\w ]*[A-Za-z0-9_](?:\s*\[\])?$/;

/**
 * PostgreSQL type names mapped onto one engine's spelling.
 *
 * The names are the ones a request writes after `::` (`text`, `integer`,
 * `bigint`, `numeric`, `boolean`, `date`, `timestamp`, `timestamptz`, `uuid`,
 * `json`, `jsonb`, `double precision`, `real`, `smallint`, `varchar`, `char`,
 * …). A type an engine expresses differently is mapped; an engine spelling the
 * request writes itself is accepted verbatim (`CastDialect.names`).
 */
export function castTypeMap(engine: {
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

/** CAST targets per engine; PostgreSQL uses `::` and has no entry. */
export const CAST_DIALECTS: Record<Exclude<Dialect, 'postgres' | 'cockroachdb'>, CastDialect> = {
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
