import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SchemaCache, type ColumnMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';

/**
 * The data representations of a domain (`Catalog/Query.hs`
 * `dataRepresentations`): the cast functions that turn a domain column into its
 * JSON form and back. They are keyed by the type `format_type` reports, which
 * for a column is the domain itself — a domain's *chain* does not matter,
 * because the casts are declared on the domain the column carries.
 */

function cache(): SchemaCache {
  const representations = new Map([
    ['public.color json', { sourceType: 'public.color', targetType: 'json', castFunction: 'public.json' }],
    ['json public.color', { sourceType: 'json', targetType: 'public.color', castFunction: 'public.color' }],
    ['text public.color', { sourceType: 'text', targetType: 'public.color', castFunction: 'public.color' }],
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
    assert.equal(schema.outputFormatter(column('public.color', 'text')), 'public.json');
    assert.equal(schema.textParser(column('public.color', 'text')), 'public.color');
    assert.equal(schema.jsonParser(column('public.color', 'text')), 'public.color');
  });

  it('keys on the domain itself, so a chained domain keeps its own casts', () => {
    // `public.color` is a domain of a domain; `format_type` still reports the
    // outer one and the casts hang off it. `baseType` is only used by text
    // search, which needs the bottom of the chain.
    assert.equal(cache().outputFormatter(column('public.color', 'json')), 'public.json');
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
