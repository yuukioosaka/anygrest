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
  switch (filters.kind) {
    case 'condition':
      return matchesCondition(row, filters);
    case 'not':
      return !matchesFilter(row, filters.child);
    case 'logic': {
      const results = filters.children.map((child) => matchesFilter(row, child));
      const all = filters.operator === 'and' ? results.every(Boolean) : results.some(Boolean);
      return filters.negated ? !all : all;
    }
    default:
      return true;
  }
}

function matchesCondition(row: Record<string, unknown>, condition: ConditionNode): boolean {
  const value = row[condition.column];
  const operator = condition.operator;
  return operator.startsWith('not.')
    ? !matchesOperator(value, condition.value, operator.slice(4))
    : matchesOperator(value, condition.value, operator);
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
  return String(left) === String(right);
}

function compareOrdered(left: unknown, right: unknown): number {
  if (isNull(left) || isNull(right)) return isNull(left) && isNull(right) ? 0 : isNull(left) ? -1 : 1;
  const a = Number(left);
  const b = Number(right);
  if (!Number.isNaN(a) && !Number.isNaN(b)) return a === b ? 0 : a < b ? -1 : 1;
  const sa = String(left);
  const sb = String(right);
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
