import type { ConditionNode, FilterNode } from '../query/ast.js';

/**
 * Evaluates a filter tree against a row that was already fetched.
 *
 * It exists for the many-to-many embed, where PostgREST joins the junction and
 * the related table in one query: a related row the embed's filter excluded has
 * to drop the junction row it came from too. Full-text operators need the
 * engine and are treated as matching.
 */
export function matchesFilter(row: Record<string, unknown>, filters: FilterNode): boolean {
  return evalTruth(row, filters) === true;
}

/** SQL's three truth values, as far as a predicate can produce them. */
type Truth = boolean | null;

/**
 * Evaluates a predicate with SQL's NULL semantics.
 *
 * A condition on a text-parsed domain value is `fmt(col) <op> parser(value)`,
 * and a NULL column makes it NULL (`SqlFragment.hs:424-426` `pgFmtFilter`,
 * `Plan.hs` `withTextParse`), which is neither true nor false. `WHERE` keeps
 * only true rows, so `false` and `null` both exclude one, but inside `NOT` the
 * difference matters: `NOT NULL` is still NULL, so a negated condition also
 * excludes a NULL column.
 */
function evalTruth(row: Record<string, unknown>, filters: FilterNode): Truth {
  switch (filters.kind) {
    case 'condition':
      return conditionTruth(row, filters);
    case 'not': {
      const inner = evalTruth(row, filters.child);
      return inner === null ? null : !inner;
    }
    case 'logic': {
      const results = filters.children.map((child) => evalTruth(row, child));
      // Kleene logic: `AND` with a false is false, with a NULL is NULL;
      // `OR` with a true is true, with a NULL is NULL.
      const all: Truth = results.includes(filters.operator === 'and' ? false : true)
        ? filters.operator === 'and' ? false : true
        : results.includes(null)
          ? null
          : filters.operator === 'and' ? true : false;
      return filters.negated ? (all === null ? null : !all) : all;
    }
    default:
      return true;
  }
}

function conditionTruth(row: Record<string, unknown>, condition: ConditionNode): Truth {
  const value = row[condition.column];
  if (condition.textParsed && isNull(value)) return null;
  const operator = condition.operator;
  if (operator.startsWith('not.')) return !matchesOperator(value, condition.value, operator.slice(4));
  return matchesOperator(value, condition.value, operator);
}

function matchesOperator(value: unknown, expected: ConditionNode['value'], operator: string): boolean {
  switch (operator) {
    case 'eq':
      return comparesEqual(value, expected);
    case 'neq':
      return !comparesEqual(value, expected);
    case 'gt':
      return compareOrdered(value, expected) === 1;
    case 'gte':
      return compareOrdered(value, expected) >= 0;
    case 'lt':
      return compareOrdered(value, expected) === -1;
    case 'lte':
      return compareOrdered(value, expected) <= 0;
    case 'in':
      return Array.isArray(expected)
        ? expected.some((item) => comparesEqual(value, item))
        : comparesEqual(value, expected);
    case 'is':
      if (expected === null || expected === undefined) return isNull(value);
      if (typeof expected === 'boolean') return String(value).toLowerCase() === String(expected);
      return comparesEqual(value, expected);
    case 'isdistinct':
      if (isNull(value) || isNull(expected)) return isNull(value) !== isNull(expected);
      return comparesEqual(value, expected);
    case 'like':
      return matchesPattern(value, expected, false, false);
    case 'ilike':
      return matchesPattern(value, expected, true, false);
    case 'match':
      return matchesPattern(value, expected, false, true);
    case 'imatch':
      return matchesPattern(value, expected, true, true);
    case 'like(anyof)':
    case 'ilike(anyof)':
    case 'like(allof)':
    case 'ilike(allof)': {
      const patterns = Array.isArray(expected) ? expected : [expected];
      const insensitive = operator.startsWith('ilike');
      const match = (item: ConditionNode['value']): boolean => matchesPattern(value, item, insensitive, false);
      return operator.endsWith('(allof)') ? patterns.every(match) : patterns.some(match);
    }
    default:
      return true;
  }
}

function isNull(value: unknown): boolean {
  return value === null || value === undefined;
}

function comparesEqual(left: unknown, right: unknown): boolean {
  if (isNull(left) || isNull(right)) return isNull(left) && isNull(right);
  if (typeof left === 'number' && typeof right === 'string') return left === Number(right);
  if (typeof left === 'boolean' && typeof right === 'string') return String(left) === right.toLowerCase();
  const a = String(left);
  const b = String(right);
  if (a === b) return true;
  // A temporal value is read in `to_json`'s form (`2025-01-01T10:00:00`) while
  // the filter literal is written in the engine's (`2025-01-01 10:00:00`).
  const temporal = temporalForms(a, b);
  return temporal !== null && temporal[0] === temporal[1];
}

/**
 * Both operands in one spelling when they are the text of a temporal value:
 * the display form's separator is a space and `to_json`'s a `T`. `null` when
 * neither side looks like a timestamp, so other strings compare as before.
 */
function temporalForms(left: string, right: string): [string, string] | null {
  const TEMPORAL_TEXT = /^\d{4,}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[+-]\d{2}(?::?\d{2})?)?(?:Z)?$/;
  if (!TEMPORAL_TEXT.test(left) && !TEMPORAL_TEXT.test(right)) return null;
  const canonical = (text: string): string => text.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  return [canonical(left), canonical(right)];
}

function compareOrdered(left: unknown, right: unknown): number {
  if (isNull(left) || isNull(right)) return isNull(left) && isNull(right) ? 0 : isNull(left) ? -1 : 1;
  const a = Number(left);
  const b = Number(right);
  if (!Number.isNaN(a) && !Number.isNaN(b)) return a === b ? 0 : a < b ? -1 : 1;
  const temporal = temporalForms(String(left), String(right));
  const [sa, sb] = temporal ?? [String(left), String(right)];
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

function matchesPattern(
  value: unknown,
  pattern: ConditionNode['value'],
  caseInsensitive: boolean,
  anchored: boolean,
): boolean {
  if (Array.isArray(pattern) || pattern === null) return false;
  if (isNull(value)) return false;
  const raw = String(pattern);
  // `like` uses `%`/`_`; `match` is a regular expression, anchored on both ends
  // exactly like PostgREST's `~`.
  const source = anchored ? raw : raw.replace(/[.+^${}()|[\]\\]/g, '\\$1').replace(/%/g, '.*').replace(/_/g, '.');
  try {
    return new RegExp(`^(?:${source})$`, caseInsensitive ? 'i' : '').test(String(value));
  } catch {
    return true;
  }
}
