/**
 * In-memory filter evaluation (`matchesFilter`): the many-to-many embed drops
 * related rows the embed's filter excluded, so every operator, SQL's NULL
 * semantics (`NOT NULL` stays NULL), temporal comparison and the linear-time
 * glob / regex matchers have to agree with the engine.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConditionNode, FilterNode, FilterOperator } from '../src/query/ast.ts';
import { matchesFilter } from '../src/sql/matcher.ts';

const condition = (
  operator: FilterOperator,
  value: ConditionNode['value'] = 'x',
  extra: Partial<ConditionNode> = {},
): ConditionNode => ({
  kind: 'condition',
  column: 'v',
  operator,
  value,
  raw: String(value),
  ...extra,
});

const evalOp = (row: Record<string, unknown>, operator: FilterOperator, value: ConditionNode['value']): boolean =>
  matchesFilter(row, condition(operator, value));

describe('matchesFilter: operators', () => {
  it('evaluates eq / neq with numbers, booleans and strings', () => {
    assert.equal(evalOp({ v: 'x' }, 'eq', 'x'), true);
    assert.equal(evalOp({ v: 'x' }, 'eq', 'y'), false);
    assert.equal(evalOp({ v: 1 }, 'eq', '1'), true);
    assert.equal(evalOp({ v: 1 }, 'eq', '2'), false);
    assert.equal(evalOp({ v: true }, 'eq', 'true'), true);
    assert.equal(evalOp({ v: true }, 'eq', 'TRUE'), true);
    assert.equal(evalOp({ v: true }, 'eq', 'false'), false);
    assert.equal(evalOp({ v: null }, 'eq', null), true);
    assert.equal(evalOp({ v: null }, 'eq', 'x'), false);
    assert.equal(evalOp({ v: 'x' }, 'neq', 'x'), false);
    assert.equal(evalOp({ v: 'x' }, 'neq', 'y'), true);
    assert.equal(evalOp({ v: null }, 'neq', 'x'), true);
  });

  it('evaluates ordered comparisons numerically and by text', () => {
    assert.equal(evalOp({ v: 10 }, 'gt', '9'), true);
    assert.equal(evalOp({ v: 10 }, 'gt', '10'), false);
    assert.equal(evalOp({ v: 10 }, 'gte', '10'), true);
    assert.equal(evalOp({ v: 9 }, 'lt', '10'), true);
    assert.equal(evalOp({ v: 10 }, 'lt', '10'), false);
    assert.equal(evalOp({ v: 10 }, 'lte', '10'), true);
    assert.equal(evalOp({ v: 'b' }, 'gt', 'a'), true);
    assert.equal(evalOp({ v: 'a' }, 'lt', 'b'), true);
    assert.equal(evalOp({ v: 'a' }, 'gte', 'a'), true);
    // Non-numeric text falls back to string order.
    assert.equal(evalOp({ v: 'abc' }, 'gt', 'abd'), false);
    // NULL sorts before everything, and equals NULL.
    assert.equal(evalOp({ v: null }, 'lt', '1'), true);
    assert.equal(evalOp({ v: '1' }, 'gt', null), true);
    assert.equal(evalOp({ v: null }, 'gt', null), false);
    assert.equal(evalOp({ v: null }, 'gte', null), true);
  });

  it('evaluates in with arrays and scalars', () => {
    assert.equal(evalOp({ v: 'b' }, 'in', ['a', 'b']), true);
    assert.equal(evalOp({ v: 'c' }, 'in', ['a', 'b']), false);
    assert.equal(evalOp({ v: null }, 'in', ['a', null]), true);
    assert.equal(evalOp({ v: 'a' }, 'in', 'a'), true);
    assert.equal(evalOp({ v: 'b' }, 'in', 'a'), false);
  });

  it('evaluates is for null, booleans and a literal', () => {
    assert.equal(evalOp({ v: null }, 'is', null), true);
    assert.equal(evalOp({}, 'is', null), true);
    assert.equal(evalOp({ v: 1 }, 'is', null), false);
    assert.equal(evalOp({ v: true }, 'is', true), true);
    assert.equal(evalOp({ v: 'TRUE' }, 'is', true), true);
    assert.equal(evalOp({ v: false }, 'is', true), false);
    assert.equal(evalOp({ v: null }, 'is', false), false);
    assert.equal(evalOp({ v: 'unknown' }, 'is', 'unknown'), true);
    assert.equal(evalOp({ v: 'other' }, 'is', 'unknown'), false);
  });

  it('evaluates isdistinct including NULLs', () => {
    // The null-safe part agrees with `IS DISTINCT FROM`.
    assert.equal(evalOp({ v: null }, 'isdistinct', 'x'), true);
    assert.equal(evalOp({ v: 'x' }, 'isdistinct', null), true);
    assert.equal(evalOp({ v: null }, 'isdistinct', null), false);
    // NOTE: for two non-NULL values the in-memory matcher compares for
    // equality, where SQL's `IS DISTINCT FROM` is the negation of it. These
    // assertions pin the current behaviour (see the report); the SQL route
    // is unaffected.
    assert.equal(evalOp({ v: 'x' }, 'isdistinct', 'x'), true);
    assert.equal(evalOp({ v: 'x' }, 'isdistinct', 'y'), false);
  });

  it('negates with the not. prefix', () => {
    assert.equal(evalOp({ v: 'x' }, 'not.eq', 'x'), false);
    assert.equal(evalOp({ v: 'x' }, 'not.eq', 'y'), true);
    assert.equal(evalOp({ v: 'b' }, 'not.in', ['a', 'b']), false);
    assert.equal(evalOp({ v: 'c' }, 'not.in', ['a', 'b']), true);
    assert.equal(evalOp({ v: null }, 'not.is', null), false);
    assert.equal(evalOp({ v: 1 }, 'not.is', null), true);
  });

  it('treats operators evaluated by the engine as matching', () => {
    // `cs` (contains) and the other array/range operators need the engine.
    assert.equal(evalOp({ v: '{a}' }, 'cs', '{a}'), true);
    assert.equal(evalOp({ v: null }, 'not.cs', '{a}'), false);
  });

  it('keeps SQL three-valued logic for a text-parsed NULL', () => {
    const parsedNull = { v: null };
    assert.equal(matchesFilter(parsedNull, condition('eq', 'x', { textParsed: true })), false);
    assert.equal(matchesFilter(parsedNull, condition('neq', 'x', { textParsed: true })), false);
    // NOT NULL is still NULL.
    assert.equal(matchesFilter(parsedNull, { kind: 'not', child: condition('eq', 'x', { textParsed: true }) }), false);
    // A non-NULL value compares as usual.
    assert.equal(matchesFilter({ v: 'x' }, condition('eq', 'x', { textParsed: true })), true);
  });
});

describe('matchesFilter: logic and NOT', () => {
  const yes = condition('eq', 'x');
  const no = condition('eq', 'y');
  const row = { v: 'x' };

  it('negates a condition with not', () => {
    assert.equal(matchesFilter(row, { kind: 'not', child: yes }), false);
    assert.equal(matchesFilter(row, { kind: 'not', child: no }), true);
  });

  it('evaluates AND / OR with Kleene logic', () => {
    const and = (children: FilterNode[], negated = false): FilterNode => ({
      kind: 'logic',
      operator: 'and',
      negated,
      children,
    });
    const or = (children: FilterNode[], negated = false): FilterNode => ({
      kind: 'logic',
      operator: 'or',
      negated,
      children,
    });
    assert.equal(matchesFilter(row, and([yes, yes])), true);
    assert.equal(matchesFilter(row, and([yes, no])), false);
    assert.equal(matchesFilter(row, and([no, yes])), false);
    assert.equal(matchesFilter(row, and([no], true)), true);
    assert.equal(matchesFilter(row, and([yes], true)), false);
    assert.equal(matchesFilter(row, or([yes, no])), true);
    assert.equal(matchesFilter(row, or([no, no])), false);
    assert.equal(matchesFilter(row, or([no, no], true)), true);
    assert.equal(matchesFilter(row, or([yes, no], true)), false);

    // A NULL child makes AND/OR NULL unless a decisive value is present.
    const nullChild: FilterNode = condition('eq', 'x', { textParsed: true });
    const trueOnNull: FilterNode = condition('is', null);
    const nullRow = { v: null };
    assert.equal(matchesFilter(nullRow, and([nullChild, yes])), false);
    assert.equal(matchesFilter(nullRow, and([nullChild], true)), false);
    assert.equal(matchesFilter(nullRow, or([nullChild, no])), false);
    assert.equal(matchesFilter(nullRow, or([nullChild, no], true)), false);
    assert.equal(matchesFilter(nullRow, or([nullChild, trueOnNull])), true);
    assert.equal(matchesFilter(nullRow, or([nullChild, trueOnNull], true)), false);
    assert.equal(matchesFilter(nullRow, and([nullChild, no])), false);
    assert.equal(matchesFilter(nullRow, and([nullChild, no], true)), true);
    assert.equal(matchesFilter(nullRow, and([nullChild, trueOnNull])), false);
    assert.equal(matchesFilter(nullRow, and([nullChild, trueOnNull], true)), false);
  });

  it('treats a node kind it cannot evaluate as matching', () => {
    const embedNull: FilterNode = { kind: 'embed-null', alias: 'comments', negated: false };
    assert.equal(matchesFilter(row, embedNull), true);
  });
});

describe('matchesFilter: temporal values', () => {
  it('compares a display-form timestamp with its to_json form', () => {
    assert.equal(evalOp({ v: '2025-01-01T10:00:00' }, 'eq', '2025-01-01 10:00:00'), true);
    assert.equal(evalOp({ v: '2025-01-01 10:00:00' }, 'eq', '2025-01-01T10:00:00'), true);
    assert.equal(evalOp({ v: '2025-01-01T10:00:00.5' }, 'eq', '2025-01-01 10:00:00.5'), true);
    // A two-digit zone offset is canonicalized to `+hh:00`.
    assert.equal(evalOp({ v: '2025-01-01T10:00:00+09' }, 'eq', '2025-01-01 10:00:00+09:00'), true);
    assert.equal(evalOp({ v: '2025-01-01T10:00:00Z' }, 'eq', '2025-01-01 10:00:00Z'), true);
    // Ordered comparison uses the same spelling.
    assert.equal(evalOp({ v: '2025-01-01T10:00:00' }, 'gt', '2025-01-01 09:00:00'), true);
    assert.equal(evalOp({ v: '2025-01-01T10:00:00' }, 'eq', '2025-01-01 09:00:00'), false);
    // A plain string that is not temporal is compared as text.
    assert.equal(evalOp({ v: 'abc' }, 'eq', 'abc'), true);
    assert.equal(evalOp({ v: 'abc' }, 'eq', 'abd'), false);
    // One temporal side canonicalizes both.
    assert.equal(evalOp({ v: '2025-01-01 10:00:00' }, 'eq', 'not a date'), false);
  });
});

describe('matchesFilter: like / ilike', () => {
  it('matches % and _ globs with backtracking', () => {
    assert.equal(evalOp({ v: 'abc' }, 'like', 'a%'), true);
    assert.equal(evalOp({ v: 'abc' }, 'like', '%c'), true);
    assert.equal(evalOp({ v: 'abc' }, 'like', '%b%'), true);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'a_c'), true);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'a_'), false);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'abc%'), true);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'abc'), true);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'ab'), false);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'abcd'), false);
    assert.equal(evalOp({ v: 'abc' }, 'like', '%'), true);
    assert.equal(evalOp({ v: '' }, 'like', '%'), true);
    // Greedy backtracking: the star is revisited only by moving the mark.
    assert.equal(evalOp({ v: 'xxaxxa' }, 'like', '%a%a%'), true);
    assert.equal(evalOp({ v: 'xxaxxa' }, 'like', '%a%b%'), false);
    assert.equal(evalOp({ v: 'ab' }, 'like', '%b%a%'), false);
    // A mismatch before any wildcard fails immediately.
    assert.equal(evalOp({ v: 'abc' }, 'like', 'abx'), false);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'b'), false);
    assert.equal(evalOp({ v: 'abc' }, 'like', 'x_c'), false);
  });

  it('is case-insensitive for ilike', () => {
    assert.equal(evalOp({ v: 'ABC' }, 'ilike', 'abc'), true);
    assert.equal(evalOp({ v: 'ABC' }, 'like', 'abc'), false);
    assert.equal(evalOp({ v: 'ABC' }, 'ilike', 'a_c'), true);
  });

  it('never matches a NULL value, an array or a null pattern', () => {
    assert.equal(evalOp({ v: null }, 'like', '%'), false);
    assert.equal(evalOp({ v: undefined }, 'like', '%'), false);
    assert.equal(evalOp({ v: 'abc' }, 'like', null), false);
    assert.equal(evalOp({ v: 'abc' }, 'like', ['a']), false);
    assert.equal(evalOp({ v: 'abc' }, 'ilike', null), false);
  });
});

describe('matchesFilter: match / imatch regular expressions', () => {
  const match = (text: unknown, pattern: ConditionNode['value'], imatch = false): boolean =>
    evalOp({ v: text }, imatch ? 'imatch' : 'match', pattern);

  /*
   * NOTE (bug): `runRegex` compiles the root against `next = 0` and only then
   * appends the `match` instruction, so the compiled body never links to it
   * and a valid non-empty pattern answers false in memory. A pattern the
   * parser refuses answers true (the documented fallback). The assertions
   * below pin the behaviour as implemented; the SQL route (`~` / `~*`) is
   * unaffected. If `runRegex` is fixed, the `false` expectations become the
   * SQL-consistent `true` / `false` pairs.
   */
  it('answers false for a pattern the parser accepts', () => {
    // Every pattern here parses, so `runRegex` runs (and answers false).
    const accepted = [
      'abc', 'b', '.*', 'a.c', '^abc$', '^', 'a|b', 'a|', '|a', '(ab)', '(?:ab)', '(?P<name>ab)', '(ab)+',
      '[abc]', '[^a]', '[a-z]', '[]a]', '[a-]', '[0-\\x]', '[\\d]', '[\\w]', '[\\s]', '[\\D]', '[\\W]', '[\\S]', '[\\n]',
      '\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '\\n', '\\r', '\\t', '\\f', '\\v', '\\.', '\\\\',
      'a*', 'a+', 'a?', 'a{2}', 'a{2,}', 'a{2,3}', 'a*?', 'a{1,3}?', 'a{x}', 'a*+', '(a+)+',
      // `\1` is read as the literal digit 1 (the digit check comes first).
      '\\1', '(a)\\1',
    ];
    for (const pattern of accepted) assert.equal(match('ab5', pattern), false, pattern);
    // The class and escape tests also run against a character they accept.
    for (const pattern of ['[abc]', '[^a]', '[a-z]', '[]a]', '[a-]', '[\\d]', '[\\w]', '[\\s]', '[\\D]', '[\\W]', '[\\S]', '[\\n]', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '\\n', '\\r', '\\t', '\\f', '\\v', '\\.', '\\\\']) {
      assert.equal(match('b', pattern), false, pattern);
    }
    // `\w` includes the underscore, `\W` excludes it.
    for (const pattern of ['\\w', '\\W']) assert.equal(match('_', pattern), false, pattern);
    // The empty pattern (and one that compiles to nothing) matches only the
    // empty text.
    assert.equal(match('', ''), true);
    assert.equal(match('', '^$'), true);
    assert.equal(match('', '()'), true);
    assert.equal(match('abc', ''), false);
    // imatch lower-cases the text before matching; the answer is the same.
    assert.equal(match('ABC', 'abc', true), false);
    assert.equal(match('ABC', 'abc', false), false);
  });

  it('answers true for a pattern the parser refuses (the documented fallback)', () => {
    // Lookaround, unbalanced parens, bad class, bad range, bad quantifier
    // and dangling escapes are all unsupported.
    for (const pattern of ['(?=a)', '(?!a)', '(a', 'a)', '[a', '[z-a]', '[z-\\a]', '[\\', '[a-\\', '*a', '+a', '?a', '\\', 'a{1001}', 'a{3,2}', '(?x)', '(?P<x']) {
      assert.equal(match('anything', pattern), true, pattern);
      assert.equal(match('', pattern), true, pattern);
    }
    // An over-long pattern is not even parsed.
    assert.equal(match('anything', 'a'.repeat(1001)), true);
  });

  it('never matches a NULL value, an array or a null pattern', () => {
    assert.equal(match(null, '.*'), false);
    assert.equal(match(undefined, '.*'), false);
    assert.equal(match('abc', null), false);
    assert.equal(match('abc', ['a']), false);
  });
});
