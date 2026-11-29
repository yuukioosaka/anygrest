import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SchemaCache, type ColumnMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import type { ConditionNode } from '../src/query/ast.ts';
import { matchesFilter } from '../src/sql/matcher.ts';

/**
 * The data representations of a domain (`Catalog/Query.hs`
 * `dataRepresentations`): the cast functions that turn a domain column into its
 * JSON form and back. They are keyed by the type `format_type` reports, which
 * for a column is the domain itself — a domain's *chain* does not matter,
 * because the casts are declared on the domain the column carries.
 */

const representation = (
  sourceType: string,
  targetType: string,
  castFunction: string,
) => ({ sourceType, targetType, castFunction, castProcedure: castFunction.replace(/\(.*\)$/, '') });

/**
 * The PostgreSQL spelling of the fixture's color domain: `regprocedure`
 * qualifies the overloaded `json` with its argument, so the call site can name
 * it (`test.json(color)` is reached as `test.json`).
 */
function cache(): SchemaCache {
  const representations = new Map([
    ['public.color json', representation('public.color', 'json', 'test.json(color)')],
    ['json public.color', representation('json', 'public.color', 'test.color(json)')],
    ['text public.color', representation('text', 'public.color', 'test.color(text)')],
  ]);
  return new SchemaCache(
    createSqliteKnex(),
    'postgres',
    new Map([['todos', { name: 'todos', columns: [] } as never]]),
    new Map(),
    'test',
    representations,
  );
}

const column = (dataType: string, baseType?: string): ColumnMeta =>
  ({ name: 'c', dataType, ...(baseType === undefined ? {} : { baseType }) } as ColumnMeta);

describe('domain data representations', () => {
  it('uses the declared domain name, not its base type', () => {
    const schema = cache();
    assert.equal(schema.outputFormatter(column('public.color', 'text')), 'test.json');
    assert.equal(schema.textParser(column('public.color', 'text')), 'test.color');
    assert.equal(schema.jsonParser(column('public.color', 'text')), 'test.color');
  });

  it('names the overloaded function without its argument list', () => {
    // Every domain's formatter is the same `json` function; only
    // `regprocedure` tells them apart (`test.json(color)`), and the call site
    // writes `test.json(col)`.
    assert.equal(cache().outputFormatter(column('public.color')), 'test.json');
  });

  it('keys on the domain itself, so a chained domain keeps its own casts', () => {
    // `public.color` is a domain of a domain; `format_type` still reports the
    // outer one and the casts hang off it. `baseType` is only used by text
    // search, which needs the bottom of the chain.
    assert.equal(cache().outputFormatter(column('public.color', 'json')), 'test.json');
  });

  it('leaves a domain array alone, since PostgreSQL declares no casts for it', () => {
    const schema = cache();
    const array = column('public.color[]', 'ARRAY');
    assert.equal(schema.outputFormatter(array), null);
    assert.equal(schema.textParser(array), null);
    assert.equal(schema.jsonParser(array), null);
  });

  it('leaves a plain type alone', () => {
    const schema = cache();
    assert.equal(schema.outputFormatter(column('text', 'text')), null);
    assert.equal(schema.textParser(column('integer', 'integer')), null);
  });
});

/**
 * A filter whose value the domain's text parser interprets. The operand is the
 * parsed value, and a NULL column never satisfies the comparison
 * (`SqlFragment.hs:424-426` `pgFmtFilter`, three-valued logic).
 */
describe('a filter on a text-parsed domain value', () => {
  const condition = (operator: ConditionNode['operator']): ConditionNode => ({
    kind: 'condition',
    column: 'label_color',
    operator,
    value: '000100',
    raw: '000100',
    textParsed: true,
  });

  it('excludes a NULL column from `neq` and `not.in`', () => {
    assert.equal(matchesFilter({ label_color: null }, condition('neq')), false);
    assert.equal(
      matchesFilter({ label_color: null }, { ...condition('not.in'), value: ['000000', '01E240'] }),
      false,
    );
  });

  it('does not turn a NULL column into a match for a negated or ordered operator', () => {
    // `NOT (label_color = 'x')` is `label_color <> 'x'`, which a NULL fails.
    assert.equal(matchesFilter({ label_color: null }, { kind: 'not', child: condition('eq') }), false);
    assert.equal(matchesFilter({ label_color: null }, condition('not.lt')), false);
    assert.equal(matchesFilter({ label_color: null }, { ...condition('in'), value: [null] }), false);
  });

  it('compares the formatted value of a non-NULL column', () => {
    // The operand is the parser's output, the same text form the response
    // shows: `eq.#000100` compares `#000100` with `#000100`.
    assert.equal(matchesFilter({ label_color: '#000100' }, { ...condition('eq'), value: '#000100' }), true);
    assert.equal(matchesFilter({ label_color: '#000100' }, condition('eq')), false);
    assert.equal(matchesFilter({ label_color: '#000100' }, condition('neq')), true);
    assert.equal(matchesFilter({ label_color: '#000100' }, { ...condition('neq'), value: '#000100' }), false);
    // The parsed operand is the formatter's output (`#000100`), not `000100`.
    assert.equal(matchesFilter({ label_color: '#000100' }, { kind: 'not', child: condition('eq') }), true);
    assert.equal(
      matchesFilter({ label_color: '#000100' }, { kind: 'not', child: { ...condition('eq'), value: '#000100' } }),
      false,
    );
  });

  it('keeps SQL three-valued logic for a filter without a text parser', () => {
    const plain: ConditionNode = { ...condition('neq'), textParsed: undefined };
    assert.equal(matchesFilter({ label_color: null }, plain), true);
  });
});
