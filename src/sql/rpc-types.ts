/**
 * Validation of PostgreSQL type names that anygrest may safely place in SQL
 * text (K1).
 *
 * The function signature comes from the schema cache, i.e. from `pg_proc`
 * metadata. PostgREST quotes it with `pgFmtIdent` + `pg_type.typname`
 * (`SchemaCache.hs:369-383`, `QueryBuilder.hs:231-236`), which cannot carry
 * statement text. anygrest keeps `format_type()` output instead, so every type
 * is re-validated against the grammar PostgreSQL accepts for a cast before it
 * is used; anything that does not validate returns `null` and the value is
 * bound without a cast, letting PostgreSQL infer the parameter from the
 * function signature.
 */

/** Type names PostgreSQL accepts after `::` without a namespace. */
const BASE_TYPES = new Set([
  // integer family
  'bigint', 'int8', 'bigserial', 'serial8',
  'integer', 'int', 'int4', 'serial', 'serial4',
  'smallint', 'int2', 'smallserial', 'serial2',
  // numeric
  'numeric', 'decimal', 'real', 'float4', 'double precision', 'float8', 'money',
  // character
  'text', 'character varying', 'varchar', 'character', 'char', 'name',
  // binary
  'bytea',
  // date / time
  'date', 'time', 'time without time zone', 'timetz', 'time with time zone',
  'timestamp', 'timestamp without time zone', 'timestamptz', 'timestamp with time zone',
  'interval',
  // boolean
  'boolean', 'bool',
  // structured
  'json', 'jsonb', 'jsonpath', 'xml', 'uuid', 'record', 'void', 'oid', 'pg_lsn',
  // text search / ranges
  'tsvector', 'tsquery', 'int4range', 'int8range', 'numrange', 'tsrange',
  'tstzrange', 'daterange', 'pg_snapshot',
  // network / bit / geometry
  'inet', 'cidr', 'macaddr', 'macaddr8', 'bit', 'bit varying', 'varbit',
  'point', 'line', 'lseg', 'box', 'path', 'polygon', 'circle', 'geometry', 'geography',
]);

/** `(10,2)`, `(4)` — digits and commas only, so the text cannot close a cast. */
const MODIFIER = /^\(\d+(,\d+)?\)$/;
/** Array suffixes: `[]`, `[3]`, `[][]`. */
const ARRAY_SUFFIX = /^(.*?)((?:\[\d*\])+)$/;

/**
 * Returns the type text when it is a safe, single type name (optionally with a
 * length/precision modifier and array suffixes), `null` otherwise.
 */
export function validatedType(type: string | null | undefined): string | null {
  if (!type) return null;
  let rest = type.trim().toLowerCase();
  if (rest === '') return null;

  let array = '';
  const arrayMatch = ARRAY_SUFFIX.exec(rest);
  if (arrayMatch) {
    rest = arrayMatch[1]!.trim();
    array = arrayMatch[2]!;
    if (rest === '') return null;
  }

  const opening = rest.indexOf('(');
  if (opening !== -1) {
    const base = rest.slice(0, opening).trim();
    const modifier = rest.slice(opening);
    if (!BASE_TYPES.has(base) || !MODIFIER.test(modifier)) return null;
    return `${base}${modifier}${array}`;
  }

  if (!BASE_TYPES.has(rest)) return null;
  return `${rest}${array}`;
}

/**
 * `true` when two type spellings are the same safe PostgreSQL type. Used to
 * tell an overload on argument type from an ambiguous one.
 */
export function typesEqual(a: string | null, b: string | null): boolean {
  const left = validatedType(a);
  const right = validatedType(b);
  return left !== null && right !== null && left === right;
}
