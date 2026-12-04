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

/** How one column's text value becomes the JSON value of the response. */
type Kind = 'integer' | 'number' | 'temporal' | 'bytea' | 'array' | 'text';

/** The conversion a column's type calls for, or `null` when the driver's value is already right. */
function kindOf(dataType: string | undefined): Kind | null {
  const type = (dataType ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (type === '') return null;
  const isArray = PG_ARRAY.test(type);
  const base = isArray ? type.replace(PG_ARRAY, '') : type;
  if (PG_INTEGRAL.test(base)) return isArray ? 'array' : 'integer';
  if (PG_NUMBER_TEXT.test(base)) return isArray ? 'array' : 'number';
  // An array of temporal or bytea values keeps the elements' own text form
  // (`{"2025-01-01 10:00:00+00"}`); its text is handed back as it is.
  if (PG_TEMPORAL.test(base)) return isArray ? 'array' : 'temporal';
  if (PG_BYTEA.test(base)) return isArray ? 'array' : 'bytea';
  if (PG_TEXTUAL.test(base)) return 'text';
  return null;
}

/** Applies the conversion of one response's rows in place. */
export type RowSerializer = (row: Record<string, unknown>) => void;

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
  for (const [name, type] of projected ?? []) {
    const kind = kindOf(type);
    if (kind) kinds.set(name, kind);
    else kinds.delete(name);
  }
  if (kinds.size === 0) return identity;
  return (row) => {
    for (const [name, value] of Object.entries(row)) {
      const kind = kinds.get(name.toLowerCase());
      if (kind === undefined) continue;
      const converted = convert(kind, value);
      if (converted !== value) defineSafeProperty(row, name, converted);
    }
  };
}

/** The serializer of a read: the PostgreSQL family converts, the other engines do not. */
export function rowSerializer(
  dialect: DialectInfo,
  table: SerializedTable | undefined,
  projected?: Map<string, string> | null,
): RowSerializer {
  return table && isPostgresFamily(dialect) ? serializerFor(table, projected) : identity;
}

/** `true` for the dialects whose `pg` connections read the raw text (`db/knex.ts`). */
export function isPostgresFamily(dialect: DialectInfo): boolean {
  const name = typeof dialect === 'string' ? dialect : dialect.dialect;
  return name === 'postgres' || name === 'cockroachdb' || name === 'redshift'
    || (typeof dialect !== 'string' && dialect.cockroach === true);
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
    case 'temporal':
      // `to_json`'s form, what PostgREST sends: ISO `T` and `+00`/`-07:00`,
      // not the display text (`2025-01-01 10:00:00+00`) the driver reads.
      return typeof value === 'string' ? pgJsonTemporal(value) : value;
    case 'array':
      // An array of temporal values keeps the elements' own text form as the
      // engine writes it (`{"2025-01-01 10:00:00+00"}`).
      return value;
    case 'text':
      // `tsvector` / `tsquery` text; `null` stays `null`.
      return value === null || value === undefined ? value : String(value);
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
export function serializeWrittenRow(dialect: DialectInfo, table: TableMeta, row: Record<string, unknown>): void {
  if (isPostgresFamily(dialect)) serializerFor(table)(row);
}

