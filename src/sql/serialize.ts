import { defineSafeProperty, type DialectInfo } from '../db/knex.js';
import type { ComputedColumnMeta, TableMeta } from '../db/schema.js';

/**
 * Lossless row serialization for the response body.
 *
 * PostgREST lets PostgreSQL render every column of a row to JSON and only
 * parses the result: numbers are JSON numbers, temporal values are `to_json`'s
 * form (`2023-10-18T05:37:59.611-07:00`, not a `Date`'s `Z`), `bytea` is its
 * `\x…` hex text, and `json`/`jsonb` stay nested. The `pg` driver parses all of those into
 * JavaScript values instead (int8 becomes a string, `timestamptz` a `Date`,
 * `bytea` a `Buffer`), which anygrest then re-serialized with whatever
 * `JSON.stringify` made of them.
 *
 * `applyPostgresTextParsers` (`db/knex.ts`) gives the PostgreSQL-family columns
 * back their raw text, except `json`/`jsonb` and `bool`, which the driver
 * already parses into exactly what PostgREST sends. This module turns that text
 * into the JavaScript value whose JSON form is PostgreSQL's own, driven by the
 * introspected `format_type` of the column (unqualified whenever the type is on
 * the `search_path`, which every exposed column's type is).
 *
 * Everything here is PostgreSQL-family only: the other engines never lost the
 * driver's native values, so their rows are returned untouched.
 *
 * A **domain** column with a data representation never reaches this module: its
 * JSON form comes from the domain's own cast function, applied in the query
 * (`db/schema.ts` `outputFormatter`, `sql/select.ts`). The column keeps the
 * `data_type` of its base type for the other decisions (`sql/filters.ts`).
 */

/**
 * A boolean, spelled the way an engine that has no boolean type declares it:
 * MySQL and MariaDB's `tinyint(1)`, Oracle's `number(1)`, SQL Server's `bit`
 * (which the driver already hands back as `true`/`false`), and PostgreSQL's own
 * `boolean`. Only the numeric spellings need converting.
 */
const BOOLEAN_TYPE = /^(bool|boolean|bit|tinyint\(1\)|number\(1\))$/;

/** Integral types, which PostgreSQL writes as JSON numbers. */
const PG_INTEGRAL = /^(smallint|integer|bigint|oid|int2|int4|int8)$/;
/** Types whose text is a JSON number (`numeric` and the floats included). */
const PG_NUMBER_TEXT = /^(numeric|decimal|real|double precision|float4|float8)$/;
/** Temporal types (and `interval`), which are rendered in `to_json`'s form. */
const PG_TEMPORAL =
  /^(timestamp(\s+(with|without)\s+time\s+zone)?|time(\s+(with|without)\s+time\s+zone)?|date|interval)$/;
const PG_BYTEA = /^bytea$/;
/**
 * `tsvector` / `tsquery` columns (including a computed column returning one,
 * the fixture's `text_search_vector`): PostgreSQL writes them as their text
 * form (`'bar':2 'foo':1`), which is what the driver returns.
 */
const PG_TEXTUAL = /^(tsvector|tsquery)$/;
/** A PostgreSQL array type name ends in `[]`. */
const PG_ARRAY = /\[\]$/;

/** A plain decimal, the only form `numeric` (and `int8`) is written in. */
const PLAIN_DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

/** Type aliases a cast writes (`int`, `varchar`, …) mapped onto the catalogue spelling. */
const SPELLED_TYPE: Readonly<Record<string, string>> = {
  int: 'integer',
  int4: 'integer',
  int2: 'smallint',
  int8: 'bigint',
  float4: 'real',
  float8: 'double precision',
  float: 'double precision',
  decimal: 'numeric',
  dec: 'numeric',
  bool: 'boolean',
  varchar: 'string',
  char: 'string',
  'character varying': 'string',
  character: 'string',
  bpchar: 'string',
  timetz: 'time',
  'time with time zone': 'time',
  'time without time zone': 'time',
  'timestamp with time zone': 'timestamp with time zone',
  'timestamp without time zone': 'timestamp',
  // A `::timestamptz` / `::timestamp` cast writes the short spelling, which is
  // the long type of the catalogue.
  timestamptz: 'timestamp with time zone',
  timestamp: 'timestamp without time zone',
  time: 'time',
  // A plain string type, which is what a `text` cast yields.
  string: 'text',
};

/** How one column's text value becomes the JSON value of the response. */
type Kind = 'integer' | 'number' | 'boolean' | 'temporal' | 'bytea' | 'array' | 'text' | 'json';

/** The conversion a column's type calls for, or `null` when the driver's value is already right. */
function kindOf(dataType: string | undefined): Kind | null {
  const type = (dataType ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  // A cast target is a type name as the request wrote it (`pCast`,
  // `QueryParams.hs`); a cast target and a catalogue type of the same type must
  // map onto one kind.
  const spelled = SPELLED_TYPE[type] ?? type;
  if (spelled === '') return null;
  const isArray = PG_ARRAY.test(spelled);
  const base = isArray ? spelled.replace(PG_ARRAY, '') : spelled;
  // A `json`/`jsonb` value is its own JSON text, which the driver does not
  // parse: it is read back as the value it spells.
  if (base === 'json' || base === 'jsonb') return 'json';
  // `text` is not a catalogue type under that name, but it is what a cast
  // (`id::text`) and a JSON path's text form (`data->>name`) hand over, and it
  // is already the response's text.
  if (base === 'text') return isArray ? 'array' : 'text';
  if (BOOLEAN_TYPE.test(base)) return isArray ? 'array' : 'boolean';
  if (PG_INTEGRAL.test(base)) return isArray ? 'array' : 'integer';
  if (PG_NUMBER_TEXT.test(base)) return isArray ? 'array' : 'number';
  // An array of temporal or bytea values keeps the elements' own text form
  // (`{"2025-01-01 10:00:00+00"}`); its text is handed back as it is.
  if (PG_TEMPORAL.test(base)) return isArray ? 'array' : 'temporal';
  if (PG_BYTEA.test(base)) return isArray ? 'array' : 'bytea';
  if (PG_TEXTUAL.test(base)) return 'text';
  // An array whose text form is the driver's own (`text[]` reads as
  // `{a,b}`) is still an array: its elements are strings, not numbers.
  if (isArray) return 'array';
  return null;
}

/** Applies the conversion of one response's rows in place. */
export type RowSerializer = (row: Record<string, unknown>) => void;

/**
 * Whether a value is already a shape of the response rather than a value the
 * driver returned: a nested embed reads as an object or a list of them.
 */
function isEmbedValue(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  // `bytea` comes back as a Buffer, which is a driver value, not an embed.
  return !(value instanceof Uint8Array);
}

/** Leaves every row as the driver returned it. */
const identity: RowSerializer = () => {};

/**
 * What a serializer reads of a table: its columns' types and the computed
 * columns' return types. An RPC result passes its return type's columns, whose
 * `dataType` is known only when the catalogue reported one.
 */
export type SerializedTable = Pick<TableMeta, 'name'> & {
  columns: Array<{ name: string; dataType?: string }>;
  computedColumns?: ComputedColumnMeta[];
};

/** The column name → conversion mapping of a table, built once per response. */
export function serializerFor(
  table: SerializedTable | undefined,
  /**
   * Output name → type of the values the select actually renders, which wins
   * over the column's own type when a select casts it (`id::text`).
   */
  projected?: Map<string, string> | null,
  /**
   * Output name → type of the array a spread lifts onto the row, which is the
   * child column's type and never this table's own column of that name.
   */
  lifted?: Map<string, string> | null,
): RowSerializer {
  if (!table) return identity;
  const kinds = new Map<string, Kind>();
  for (const column of table.columns) {
    const kind = column.dataType ? kindOf(column.dataType) : undefined;
    if (kind) kinds.set(column.name.toLowerCase(), kind);
  }
  // A computed column's value comes straight from the function, so its output
  // is formatted by the function's return type, like a stored column's.
  for (const computed of table.computedColumns ?? []) {
    const kind = kindOf(computed.returnType);
    if (kind) kinds.set(computed.name.toLowerCase(), kind);
  }
  // A serializer that knows no type cannot convert anything, and handing the
  // row to one that knows none of its names would leave the driver's raw text
  // in place (`text[]` reads as `Process A1,Process A2`).
  if (kinds.size === 0) return identity;
  const columnKinds = new Map(kinds);
  // An output name is compared without its case, like a column name (`Foo` and
  // `foo` are one key of the response object).
  for (const [name, type] of projected ?? []) {
    const kind = kindOf(type);
    if (kind) kinds.set(name.toLowerCase(), kind);
    else kinds.delete(name.toLowerCase());
  }
  const shapes = projected !== undefined && projected !== null
    ? new Set([...projected.keys()].map((name) => name.toLowerCase()))
    : null;
  return (row) => {
    for (const [name, value] of Object.entries(row)) {
      const lower = name.toLowerCase();
      let kind: Kind | null | undefined;
      // A lifted name answers an array the read path built from the child's own
      // column, so a same-named column of this table must not re-type it.
      if (lifted?.has(lower)) {
        kind = kindOf(lifted.get(lower)!);
      } else if (shapes) {
        if (shapes.has(lower)) kind = kinds.get(lower);
        else kind = columnKinds.get(lower);
      } else {
        kind = kinds.get(lower);
      }
      if (kind === undefined || kind === null) continue;
      // An embed written under a column's name is already the response's shape;
      // only a value still in the driver's form is converted (`bytea` is a
      // Buffer, which is a driver value, not an embed).
      if (isEmbedValue(value)) continue;
      const converted = convert(kind, value);
      if (converted !== value) defineSafeProperty(row, name, converted);
    }
  };
}

/**
 * The dialects with no boolean type, which declare one as `number(1)` or
 * `tinyint(1)`. Their driver hands back `1`/`0` where PostgreSQL's `to_json`
 * writes `true`/`false`, so a read converts those columns and leaves the rest
 * of the row alone.
 */
function isNumericBoolean(dialect: DialectInfo): boolean {
  const name = typeof dialect === 'string' ? normalize(dialect) : dialect.dialect;
  return name === 'oracle' || name === 'mysql' || name === 'mariadb';
}

/** Whether a declared type spells a boolean numerically. */
function isBooleanSpelling(dataType: string | undefined): boolean {
  return BOOLEAN_TYPE.test((dataType ?? '').trim().toLowerCase().replace(/\s+/g, ' '));
}

/**
 * The serializer of a read. The PostgreSQL family converts everything the
 * driver hands back; Oracle, MySQL and MariaDB have no boolean type and need
 * only their `number(1)`/`tinyint(1)` columns turned into `true`/`false`, which
 * is what PostgreSQL's `to_json` writes; MSSQL's `bit` and every other engine
 * already return the response's value.
 */
export function rowSerializer(
  dialect: DialectInfo,
  table: SerializedTable | undefined,
  projected?: Map<string, string> | null,
  lifted?: Map<string, string> | null,
): RowSerializer {
  if (!table) return identity;
  if (isPostgresFamily(dialect)) return serializerFor(table, projected, lifted);
  if (isMssql(dialect)) return mssqlSerializer(table);
  if (!isNumericBoolean(dialect)) return identity;
  return numericBooleanSerializer(table);
}

/** Whether the dialect is SQL Server, whose driver returns `bigint` as text. */
function isMssql(dialect: DialectInfo): boolean {
  const name = typeof dialect === 'string' ? normalize(dialect) : dialect.dialect;
  return name === 'mssql';
}

/**
 * SQL Server's driver returns `bigint` (and the exact numeric types) as a
 * string to keep every digit, while PostgreSQL's `to_json` writes an integer
 * as a JSON number. Convert the ones a JS number holds exactly; a wider value
 * keeps its text, as PostgreSQL's `int8` does.
 */
function mssqlSerializer(table: SerializedTable): RowSerializer {
  const numbers = new Set<string>();
  for (const column of table.columns) {
    const type = (column.dataType ?? '').trim().toLowerCase();
    if (type === 'bigint' || type === 'decimal' || type === 'numeric' || type === 'money' || type === 'smallmoney') {
      numbers.add(column.name.toLowerCase());
    }
  }
  for (const computed of table.computedColumns ?? []) {
    const type = (computed.returnType ?? '').trim().toLowerCase();
    if (type === 'bigint' || type === 'decimal' || type === 'numeric' || type === 'money' || type === 'smallmoney') {
      numbers.add(computed.name.toLowerCase());
    }
  }
  if (numbers.size === 0) return identity;
  return (row: Record<string, unknown>): void => {
    for (const [name, value] of Object.entries(row)) {
      if (!numbers.has(name.toLowerCase()) || typeof value !== 'string') continue;
      const converted = convert('integer', value);
      if (converted !== value) defineSafeProperty(row, name, converted);
    }
  };
}

/** Converts the columns whose declared type spells a boolean numerically. */
function numericBooleanSerializer(table: SerializedTable): RowSerializer {
  const booleans = new Set<string>();
  for (const column of table.columns) {
    if (isBooleanSpelling(column.dataType)) booleans.add(column.name.toLowerCase());
  }
  for (const computed of table.computedColumns ?? []) {
    if (isBooleanSpelling(computed.returnType)) booleans.add(computed.name.toLowerCase());
  }
  if (booleans.size === 0) return identity;
  return (row: Record<string, unknown>): void => {
    for (const [name, value] of Object.entries(row)) {
      if (!booleans.has(name.toLowerCase()) || isEmbedValue(value)) continue;
      const converted = convert('boolean', value);
      if (converted !== value) defineSafeProperty(row, name, converted);
    }
  };
}

/** `true` for the dialects whose `pg` connections read the raw text (`db/knex.ts`). */
export function isPostgresFamily(dialect: DialectInfo): boolean {
  const name = typeof dialect === 'string' ? normalize(dialect) : dialect.dialect;
  return name === 'postgres' || name === 'cockroachdb' || name === 'redshift'
    || (typeof dialect !== 'string' && dialect.cockroach === true);
}

/** A dialect name in the spelling of `db/knex.ts` (`postgres`, not `postgresql`). */
function normalize(dialect: string): string {
  const name = dialect.trim().toLowerCase();
  return name === 'postgresql' || name === 'pg' ? 'postgres' : name;
}

/**
 * True for the PostgreSQL spellings of a composite type: a name written
 * `schema.type` (`test.complex`), which `format_type` yields when the type is
 * not in the search path. A composite has no arrows and no JSON text form: it
 * is wrapped in `to_jsonb` before either (`Plan.hs:352-357`, `read.ts`
 * `compositeJsonProjection`).
 */
export function isCompositeType(dataType: string | undefined): boolean {
  return /^[^.\s"()[\]]+\.[^.\s"()[\]]+$/.test((dataType ?? '').trim());
}

/**
 * Turns the text of a value into the JavaScript value whose JSON form is what
 * PostgreSQL renders (what `to_json` of the value writes).
 *
 * A number becomes a JSON number only when JavaScript holds it without losing
 * a digit. `JSON.stringify` of a double is not exact, while PostgreSQL writes
 * the shortest double (`0.1`, `0.3333333333333333`, `1e+30`) or the shortest
 * decimal of a `numeric` (`1.50` is `1.5`); a value that would be rounded here
 * keeps its exact text instead: an `int8` beyond `Number.MAX_SAFE_INTEGER`, a
 * `numeric` with more digits than a double has, and `NaN`/`Infinity` (which
 * are not JSON numbers at all, so PostgreSQL writes them as strings too). See
 * `exactNumber`.
 */
function convert(kind: Kind, value: unknown): unknown {
  switch (kind) {
    case 'integer':
    case 'number': {
      if (typeof value !== 'string') return value;
      const number = exactNumber(value);
      return number === null ? value : number;
    }
    case 'boolean': {
      // A numeric boolean column holds `1`/`0`; PostgreSQL's `to_json` writes
      // `true`/`false`, and null stays null. A driver that already produced a
      // real boolean (SQL Server's `bit`) hands one back and needs nothing.
      if (typeof value === 'boolean') return value;
      if (value === 1 || value === '1' || value === 't' || value === 'true') return true;
      if (value === 0 || value === '0' || value === 'f' || value === 'false') return false;
      return value;
    }
    case 'temporal':
      // `to_json`'s form, what PostgREST sends: ISO `T` and `+00`/`-07:00`,
      // not the display text (`2025-01-01 10:00:00+00`) the driver reads.
      return typeof value === 'string' ? pgJsonTemporal(value) : value;
    case 'array':
      // An array of temporal values keeps the elements' own text form as the
      // engine writes it (`{"2025-01-01 10:00:00+00"}`).
      return value;
    case 'text':
      // `tsvector` / `tsquery` text and a cast value PostgreSQL already
      // wrote; `null` stays `null`.
      return value === null || value === undefined ? value : String(value);
    case 'json':
      // A `json` value is text; a driver that already parsed it (a client anygrest
      // did not configure) hands the JS value itself. A `jsonb` value
      // PostgreSQL wrote unquoted (`1`, `{"d": [4, 5]}`) is a JSON number or
      // object just as it is, whatever JS holds it as.
      return typeof value === 'string' ? jsonValue(value) : value;
    case 'bytea':
      return byteaHex(value);
  }
}

/**
 * The text of a temporal value as `to_json` writes it: a `date` is unchanged,
 * and a `timestamp` / `time` separator (` `) becomes `T` — outside and inside
 * the double quotes of an `interval` — while the zone offset keeps its colon
 * (`+00` becomes `+00:00`, `-07` becomes `-07:00`).
 */
export function pgJsonTemporal(text: string): string {
  const iso = text.replace(/^(\d{4,}-\d{2}-\d{2}) /, '$1T').replace(/"(\d{4,}-\d{2}-\d{2}) /g, '"$1T');
  // Only a timestamp or a `time` carries a zone that may be written as hours
  // only; a negative interval (`-07:00`) has no time component and is left
  // alone.
  const withZone = /^\d{2}:\d{2}:\d{2}|^\d{4,}-\d{2}-\d{2}T/.test(iso) ? iso.replace(/([+-]\d{2})$/, '$1:00') : iso;
  return withZone;
}

/**
 * The exact JS number for a numeric text, or `null` when it cannot be held.
 *
 * `Number.prototype.toString` writes the shortest spelling that identifies the
 * double, which is also what PostgreSQL writes for a float; an integral value
 * is written without a fraction by both forms, so only the safe-integer bound
 * matters there. A decimal (a `numeric`) is exact when that shortest spelling
 * is the decimal itself (`1.50` → `1.5`, `0.10` → `0.1`); more digits than the
 * double has (`0.12345678901234567890`) or an exponent form make it inexact.
 */
function exactNumber(text: string): number | null {
  if (!PLAIN_DECIMAL.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  if (Number.isInteger(value)) return Number.isSafeInteger(value) ? value : null;
  return canonicalDecimal(text) === value.toString() ? value : null;
}

/**
 * The decimal `text` names in `Number.prototype.toString` form: leading zeros of
 * the integer part and trailing zeros of the fraction are not part of the
 * shortest spelling.
 */
function canonicalDecimal(text: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text)!;
  const sign = match[1] === '-' ? '-' : '';
  const whole = (match[2] ?? '').replace(/^0+/, '') || '0';
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  if (fraction === '') return `${sign}${whole}`;
  return whole === '0' ? `${sign}0.${fraction}` : `${sign}${whole}.${fraction}`;
}

/**
 * A value the query already wrote as JSON text (`('{"a":1}')::json`): it is
 * read back as the value it spells, which is exactly what PostgreSQL embeds in
 * the response.
 */
function jsonValue(value: unknown): unknown {
  // The driver parses `json`; a `jsonb` column reaches here as its own text,
  // so a quoted JSON string (`"escaped"`) is read as the string it holds.
  if (typeof value !== 'string') return value;
  // A bare JSON number, as JSONBQuerySpec.hs expects from a numeric jsonb.
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(value)) return Number(value);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** `\x` + lower-case hex, PostgreSQL's `bytea_output = 'hex'` form. */
function byteaHex(value: unknown): unknown {
  // A `Buffer` is what `pg` returns for `bytea` when the parsers in `db/knex.ts`
  // are not installed (a custom client, a connection pool the caller built).
  if (Buffer.isBuffer(value)) return `\\x${value.toString('hex')}`;
  return value;
}

/**
 * The conversion of one value written by a mutation (a `RETURNING` row), using
 * the column metadata the write already has.
 */
export function serializeValue(column: { dataType: string } | undefined, value: unknown): unknown {
  if (!column) return value;
  const kind = kindOf(column.dataType);
  return kind === null ? value : convert(kind, value);
}

/**
 * The conversion of a row a write returned (`RETURNING`), in place: its
 * columns are read as text like a read's (`db/knex.ts`), so the written values
 * go through the same serializer.
 */
export function serializeWrittenRow(
  dialect: DialectInfo,
  table: TableMeta,
  row: Record<string, unknown>,
): void {
  if (isPostgresFamily(dialect)) serializerFor(table)(row);
}

