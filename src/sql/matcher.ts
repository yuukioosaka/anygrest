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

/**
 * Whether a row's value matches a filter pattern, evaluated in memory.
 *
 * The pattern is the request's own filter value, so it must never reach a
 * backtracking regular expression engine as written: a pattern like `(a+)+$`
 * (or `like.%a%a%a…%b`) would stall the event loop for every row of the
 * embed. `match`/`imatch` are therefore matched with a linear-time, NFA
 * simulation of a restricted regex syntax (no backreferences or lookaround),
 * and `like`/`ilike` with a linear-time glob matcher (`%`/`_`).
 */
function matchesPattern(
  value: unknown,
  pattern: ConditionNode['value'],
  caseInsensitive: boolean,
  anchored: boolean,
): boolean {
  if (Array.isArray(pattern) || pattern === null) return false;
  if (isNull(value)) return false;
  const text = String(value);
  const raw = String(pattern);
  if (anchored) {
    // `match` is a regular expression, anchored on both ends exactly like
    // PostgREST's `~`.
    return matchesRegex(text, raw, caseInsensitive);
  }
  // `like` uses `%`/`_`, the glob matcher is case-insensitive when asked.
  return matchesLike(text, raw, caseInsensitive);
}

// ---------------------------------------------------------------------------
// linear-time `like` / `ilike`
// ---------------------------------------------------------------------------

/**
 * Glob match with SQL `%` (any run of characters, including none) and `_`
 * (exactly one character), in O(text × pattern) with no backtracking: the
 * classic greedy two-pointer matcher, which never revisits a wildcard.
 */
function matchesLike(text: string, pattern: string, caseInsensitive: boolean): boolean {
  const hay = caseInsensitive ? text.toLowerCase() : text;
  const pat = caseInsensitive ? pattern.toLowerCase() : pattern;
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (i < hay.length) {
    const p = pat[j];
    if (j < pat.length && (p === '_' || p === hay[i])) {
      i += 1;
      j += 1;
    } else if (p === '%') {
      star = j;
      mark = i;
      j += 1;
    } else if (star !== -1) {
      j = star + 1;
      mark += 1;
      i = mark;
    } else {
      return false;
    }
  }
  while (j < pat.length && pat[j] === '%') j += 1;
  return j === pat.length;
}

// ---------------------------------------------------------------------------
// linear-time regular expressions (`match` / `imatch`)
// ---------------------------------------------------------------------------

type RegexNode =
  | { kind: 'empty' }
  | { kind: 'char'; test: (code: number) => boolean }
  | { kind: 'concat'; items: RegexNode[] }
  | { kind: 'alt'; items: RegexNode[] }
  | { kind: 'repeat'; node: RegexNode; min: number; max: number | null };

const MAX_REGEX_LENGTH = 1000;

/**
 * Matches `pattern` against the whole `text` with a Thompson NFA: every
 * character advances a set of states, so the work is O(text × pattern) even
 * for nested quantifiers like `(a+)+$`. The syntax is the common subset of
 * JavaScript/PostgreSQL regexes: literals, `.`, `^`, `$`, `[...]` (classes and
 * ranges, `[^…]`), `|`, `(...)` / `(?:...)`, `*`, `+`, `?`, `{m,n}`, and `\d`,
 * `\w`, `\s` and escaped punctuation. An unsupported construct (backreference,
 * lookaround) makes the pattern match nothing rather than fall back to the
 * backtracking engine; an invalid pattern matches, as before.
 */
function matchesRegex(text: string, pattern: string, caseInsensitive: boolean): boolean {
  let node: RegexNode;
  try {
    if (pattern.length > MAX_REGEX_LENGTH) return true;
    node = parseRegex(pattern);
  } catch {
    return true;
  }
  const hay = caseInsensitive ? text.toLowerCase() : text;
  return runRegex(node, hay);
}

class UnsupportedRegex extends Error {}

function parseRegex(pattern: string): RegexNode {
  let pos = 0;
  const peek = (): string | undefined => pattern[pos];
  const parseAlt = (): RegexNode => {
    const items: RegexNode[] = [parseConcat()];
    while (peek() === '|') {
      pos += 1;
      items.push(parseConcat());
    }
    return items.length === 1 ? items[0]! : { kind: 'alt', items };
  };
  const parseConcat = (): RegexNode => {
    const items: RegexNode[] = [];
    while (pos < pattern.length && peek() !== '|' && peek() !== ')') {
      items.push(parseQuantifier(parseAtom()));
    }
    if (items.length === 0) return { kind: 'empty' };
    return items.length === 1 ? items[0]! : { kind: 'concat', items };
  };
  const parseQuantifier = (atom: RegexNode): RegexNode => {
    let quantified: RegexNode | null = null;
    for (;;) {
      const c = peek();
      if (c === '*') {
        pos += 1;
        quantified = { kind: 'repeat', node: atom, min: 0, max: null };
      } else if (c === '+') {
        pos += 1;
        quantified = { kind: 'repeat', node: atom, min: 1, max: null };
      } else if (c === '?') {
        pos += 1;
        quantified = { kind: 'repeat', node: atom, min: 0, max: 1 };
      } else if (c === '{') {
        const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
        if (!match) break;
        pos += match[0].length;
        const min = Number(match[1]);
        const max = match[2] === undefined ? min : match[2] === '' ? null : Number(match[2]);
        if (min > 1000 || (max !== null && (max > 1000 || max < min))) throw new UnsupportedRegex('repeat');
        quantified = { kind: 'repeat', node: atom, min, max };
      } else {
        break;
      }
      // A lazy marker (`+?`, `*?`, `{m,n}?`) only changes which match is
      // preferred; the whole match is anchored, so it is irrelevant here.
      if (peek() === '?') pos += 1;
    }
    return quantified ?? atom;
  };
  const parseAtom = (): RegexNode => {
    const c = peek();
    if (c === undefined) throw new UnsupportedRegex('eof');
    if (c === '^' || c === '$') {
      pos += 1;
      return { kind: 'empty' };
    }
    if (c === '(') {
      pos += 1;
      if (peek() === '?') {
        if (pattern.startsWith('?:', pos)) {
          pos += 2;
        } else if (pattern.startsWith('?P<', pos)) {
          const end = pattern.indexOf('>', pos);
          if (end < 0) throw new UnsupportedRegex('group');
          pos = end + 1;
        } else {
          throw new UnsupportedRegex('group');
        }
      }
      const inner = parseAlt();
      if (peek() !== ')') throw new UnsupportedRegex('paren');
      pos += 1;
      return inner;
    }
    if (c === '[') {
      pos += 1;
      let negate = false;
      if (peek() === '^') {
        negate = true;
        pos += 1;
      }
      const ranges: Array<[number, number]> = [];
      let first = true;
      while (pos < pattern.length && (peek() !== ']' || first)) {
        first = false;
        let lo: number;
        const ch = peek()!;
        if (ch === '\\') {
          pos += 1;
          const cls = classEscape(pattern[pos] ?? '');
          if (cls !== null) {
            ranges.push(...cls);
            pos += 1;
            continue;
          }
          lo = escapeCode(pattern[pos] ?? '');
          pos += 1;
        } else {
          lo = ch.codePointAt(0)!;
          pos += ch.length;
        }
        if (peek() === '-' && pattern[pos + 1] !== ']' && pattern[pos + 1] !== undefined) {
          pos += 1;
          const hiCh = pattern[pos]!;
          let hi: number;
          if (hiCh === '\\') {
            pos += 1;
            hi = escapeCode(pattern[pos] ?? '');
            pos += 1;
          } else {
            hi = hiCh.codePointAt(0)!;
            pos += hiCh.length;
          }
          if (hi < lo) throw new UnsupportedRegex('range');
          ranges.push([lo, hi]);
        } else {
          ranges.push([lo, lo]);
        }
      }
      if (peek() !== ']') throw new UnsupportedRegex('class');
      pos += 1;
      return {
        kind: 'char',
        test: (code) => {
          const inRange = ranges.some(([lo, hi]) => code >= lo && code <= hi);
          return negate ? !inRange : inRange;
        },
      };
    }
    if (c === '.') {
      pos += 1;
      return { kind: 'char', test: (code) => code !== 0x0a && code !== 0x0d };
    }
    if (c === '\\') {
      pos += 1;
      const escaped = pattern[pos];
      if (escaped === undefined) throw new UnsupportedRegex('escape');
      pos += 1;
      if (/\d/.test(escaped)) {
        const code = escaped.charCodeAt(0);
        return { kind: 'char', test: (ch) => ch === code };
      }
      if (escaped === 'd' || escaped === 'D') {
        const positive = escaped === 'd';
        return { kind: 'char', test: (ch) => isDigit(ch) === positive };
      }
      if (escaped === 'w' || escaped === 'W') {
        const positive = escaped === 'w';
        return { kind: 'char', test: (ch) => isWord(ch) === positive };
      }
      if (escaped === 's' || escaped === 'S') {
        const positive = escaped === 's';
        return { kind: 'char', test: (ch) => isSpace(ch) === positive };
      }
      if (/[1-9]/.test(escaped)) throw new UnsupportedRegex('backreference');
      const code = escapeCode(escaped);
      return { kind: 'char', test: (ch) => ch === code };
    }
    if (c === '*' || c === '+' || c === '?') throw new UnsupportedRegex('quantifier');
    pos += c.length;
    const code = c.codePointAt(0)!;
    return { kind: 'char', test: (ch) => ch === code };
  };
  const root = parseAlt();
  if (pos !== pattern.length) throw new UnsupportedRegex('trailing');
  return root;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isWord(code: number): boolean {
  return (
    isDigit(code) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c;
}

function escapeCode(ch: string): number {
  switch (ch) {
    case 'n':
      return 0x0a;
    case 'r':
      return 0x0d;
    case 't':
      return 0x09;
    case 'f':
      return 0x0c;
    case 'v':
      return 0x0b;
    default:
      return ch.codePointAt(0)!;
  }
}

/** The code-point ranges a character class escape (`\d`, `\w`, `\s`) stands for inside `[...]`. */
function classEscape(ch: string): Array<[number, number]> | null {
  switch (ch) {
    case 'd':
      return [[0x30, 0x39]];
    case 'D':
      return [[0, 0x2f], [0x3a, 0xffff]];
    case 'w':
      return [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
    case 'W':
      return [[0, 0x2f], [0x3a, 0x40], [0x5b, 0x5e], [0x60, 0x60], [0x7b, 0xffff]];
    case 's':
      return [[0x09, 0x0d], [0x20, 0x20]];
    case 'S':
      return [[0, 0x08], [0x0e, 0x1f], [0x21, 0xffff]];
    default:
      return null;
  }
}

/**
 * Runs the parsed pattern over the whole text with a Thompson NFA.
 *
 * Each node is compiled into a small program of `char` (consume one code
 * point that the test accepts) and `split` (epsilon branch) instructions; the
 * set of reachable states is advanced one code point at a time, so every
 * state is visited at most once per input character and the cost is linear in
 * text length × program size — no input can trigger exponential backtracking.
 */
function runRegex(root: RegexNode, text: string): boolean {
  const program: Array<
    | { op: 'char'; test: (code: number) => boolean; next: number }
    | { op: 'split'; a: number; b: number }
    | { op: 'match' }
  > = [];
  const compile = (node: RegexNode, next: number): number => {
    switch (node.kind) {
      case 'empty':
        return next;
      case 'char': {
        const index = program.length;
        program.push({ op: 'char', test: node.test, next });
        return index;
      }
      case 'concat': {
        let target = next;
        for (let i = node.items.length - 1; i >= 0; i -= 1) target = compile(node.items[i]!, target);
        return target;
      }
      case 'alt': {
        let target = compile(node.items[node.items.length - 1]!, next);
        for (let i = node.items.length - 2; i >= 0; i -= 1) {
          const branch = compile(node.items[i]!, next);
          const split = program.length;
          program.push({ op: 'split', a: branch, b: target });
          target = split;
        }
        return target;
      }
      case 'repeat': {
        const { node: inner, min, max } = node;
        let target = next;
        // The optional tail: `max` is null for unbounded, else min..max.
        if (max === null) {
          // `inner*`: split between the loop and the exit; the loop goes back
          // to the same split, so it is compiled once.
          const split = program.length;
          program.push({ op: 'split', a: -1, b: target });
          const body = compile(inner, split);
          program[split] = { op: 'split', a: body, b: target };
          target = split;
        } else {
          for (let i = min; i < max; i += 1) {
            const split = program.length;
            program.push({ op: 'split', a: -1, b: target });
            const body = compile(inner, target);
            program[split] = { op: 'split', a: body, b: target };
          }
        }
        // The mandatory part: `min` copies of the inner node in sequence.
        for (let i = 0; i < min; i += 1) target = compile(inner, target);
        return target;
      }
    }
  };
  const start = compile(root, program.length);
  program.push({ op: 'match' });

  // Epsilon closure: every state reachable without consuming a character.
  const addState = (set: number[], state: number, seen: Uint8Array): void => {
    const stack = [state];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (seen[current]) continue;
      seen[current] = 1;
      const instruction = program[current]!;
      if (instruction.op === 'split') {
        stack.push(instruction.b, instruction.a);
      } else {
        set.push(current);
      }
    }
  };

  let current: number[] = [];
  addState(current, start, new Uint8Array(program.length));
  const codes = Array.from(text, (ch) => ch.codePointAt(0)!);
  for (const code of codes) {
    const next: number[] = [];
    const seen = new Uint8Array(program.length);
    for (const state of current) {
      const instruction = program[state]!;
      if (instruction.op === 'char' && instruction.test(code)) addState(next, instruction.next, seen);
    }
    current = next;
    if (current.length === 0) return false;
  }
  return current.some((state) => program[state]!.op === 'match');
}
