import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_SELECT_DEPTH,
  MAX_SELECT_NODES,
  isControlKey,
  isLogicKey,
  parseCondition,
  parseFilters,
  parseSelect,
  splitCast,
  splitJsonPath,
  splitOperator,
  unquoteIdentifier,
} from '../src/query/parser.ts';
import type { ColumnNode, FilterNode, LogicNode, QueryParseError, RelationNode } from '../src/query/ast.ts';

function query(text: string): URLSearchParams {
  return new URLSearchParams(text);
}

function parseError(fn: () => unknown): QueryParseError {
  try {
    fn();
  } catch (error) {
    return error as QueryParseError;
  }
  assert.fail('expected a parse error');
}

function logic(node: FilterNode | null): LogicNode {
  assert.ok(node && node.kind === 'logic', 'expected a logic node');
  return node;
}

const columnsOf = (names: string[]) => (table: string, name: string): boolean => table === 'posts' && names.includes(name);
const hasTable = (names: string[]) => (name: string): boolean => names.includes(name);

describe('select nesting budget', () => {
  it('reads a nested select and returns its nodes', () => {
    const nodes = parseSelect('id,comments(body,author:name)');
    const outer = nodes.find((node) => node.kind === 'relation') as RelationNode | undefined;
    assert.equal(outer?.alias, 'comments');
    assert.deepEqual(outer?.children.map((child) => child.alias), ['body', 'author']);
  });

  it('refuses a select nested deeper than MAX_SELECT_DEPTH levels', () => {
    const depth = MAX_SELECT_DEPTH + 1;
    const nested = `${'a('.repeat(depth)}id${')'.repeat(depth)}`;
    const error = parseError(() => parseSelect(nested));
    assert.match(error.message, /nesting is deeper than the limit/);
  });

  it('counts nested items against MAX_SELECT_NODES', () => {
    const inner = Array.from({ length: MAX_SELECT_NODES }, (_, index) => `c${index}`).join(',');
    const error = parseError(() => parseSelect(`comments(${inner}),id`));
    assert.match(error.message, /more than 1000 items/);
  });

  it('reads a bare count select with a schema as an aggregate', () => {
    const [node] = parseSelect('count', { table: 'posts', isColumn: columnsOf(['id']) }) as ColumnNode[];
    assert.equal(node?.aggregate, 'count');
    assert.equal(node?.alias, 'count');
  });

  it('refuses a bare count select when aggregates are disabled', () => {
    const error = parseError(() =>
      parseSelect('count', { table: 'posts', isColumn: columnsOf(['id']), dbAggregates: false }),
    );
    assert.equal(error.code, 'PGRST123');
  });
});

describe('relation hint cardinality and shorthand', () => {
  it('reads a cardinality hint on a plain relation', () => {
    const [relation] = parseSelect('projects!one(name)') as RelationNode[];
    assert.equal(relation?.cardinality, 'one');
  });

  it('reads a bare count shorthand on an embed whose table has columns', () => {
    const [relation] = parseSelect('comments(count)', {
      hasTable: hasTable(['comments']),
      isColumn: (table, name) => table === 'comments' && name === 'id',
    }) as RelationNode[];
    const child = relation?.children[0] as ColumnNode;
    assert.equal(child.aggregate, 'count');
    assert.equal(child.column, '');
  });

  it('keeps a real count column of the embed', () => {
    const [relation] = parseSelect('comments(count)', {
      hasTable: hasTable(['comments']),
      isColumn: (table, name) => table === 'comments' && name === 'count',
    }) as RelationNode[];
    const child = relation?.children[0] as ColumnNode;
    assert.equal(child.aggregate, undefined);
    assert.equal(child.column, 'count');
  });
});

describe('quoted names and casts', () => {
  it('skips a quoted name while looking for an alias separator', () => {
    const [node] = parseSelect('"a:b":id') as ColumnNode[];
    assert.equal(node?.column, 'id');
    assert.equal(node?.alias, '"a:b"');
  });

  it('reads an escaped quote in a quoted name', () => {
    assert.equal(unquoteIdentifier('"a\\"b"'), 'a"b');
  });

  it('splits a cast before an equals sign', () => {
    assert.deepEqual(splitCast('id::text=eq.1'), { column: 'id', cast: 'text' });
  });

  it('splits a JSON path with a cast', () => {
    const split = splitJsonPath('data->>name::int');
    assert.equal(split.column, 'data');
    assert.equal(split.cast, 'int');
  });

  it('reads a negative index in a select JSON path', () => {
    const [node] = parseSelect('data->>-2') as ColumnNode[];
    assert.equal(node?.jsonPath?.operations[0]?.operand.negative, true);
    assert.equal(node?.jsonPath?.operations[0]?.operand.index, true);
  });
});

describe('logic keys and filters', () => {
  it('reads logic keys and control keys', () => {
    assert.equal(isLogicKey('not.and'), true);
    assert.equal(isLogicKey('id'), false);
    assert.equal(isControlKey('order'), true);
    assert.equal(isControlKey('comments.order'), false);
    assert.equal(isControlKey('comments.order', (name) => name === 'comments'), true);
    assert.equal(isControlKey('comments.not.or', (name) => name === 'comments'), true);
    assert.equal(isControlKey('comments.body', (name) => name === 'comments'), true);
  });

  it('drops logic groups of an aliased embed', () => {
    const node = parseFilters(query('or=(the_tasks.order.asc)'), { isControlName: (name) => name === 'the_tasks' });
    assert.equal(node, null);
  });

  it('reads a not.and parameter', () => {
    const node = logic(parseFilters(query('not.and=(id.eq.1,id.eq.2)')));
    assert.equal(node.negated, true);
    assert.equal(node.operator, 'and');
  });

  it('reads a filter with a cast on the column', () => {
    const node = parseFilters(query('id::text=eq.1'));
    assert.equal(node?.kind, 'condition');
    assert.equal((node as { cast?: string }).cast, 'text');
  });

  it('reads a filter with a JSON path', () => {
    const node = parseFilters(query('data->>name=eq.1'));
    assert.equal(node?.kind, 'condition');
    assert.equal((node as { jsonPath?: unknown }).jsonPath !== undefined, true);
  });

  it('rejects a value that does not parse as an operator', () => {
    const error = parseError(() => parseFilters(query('id=nope')));
    assert.equal(error.code, 'PGRST100');
  });
});

describe('logic tree details', () => {
  it('reads a term that ends at its closing paren', () => {
    const node = logic(parseFilters(query('or=(id.eq.1)')));
    assert.equal(node.children.length, 1);
  });

  it('reads a negated group written as not.or', () => {
    const node = logic(parseFilters(query('not.or=(id.eq.1,id.eq.2)')));
    assert.equal(node.negated, true);
    assert.equal(node.operator, 'or');
  });

  it('reads a group written as an inline key', () => {
    const node = logic(parseFilters(query('or=(and(id.eq.1,id.eq.2))')));
    assert.equal(node.operator, 'or');
    assert.equal(node.children[0]?.kind, 'logic');
  });

  it('reads a not.or parameter with a not. value', () => {
    const node = logic(parseFilters(query('not.or=(id.eq.1,id.eq.2)')));
    assert.equal(node.negated, true);
    assert.equal(node.operator, 'or');
    const flipped = logic(parseFilters(query('not.or=not.(id.eq.1,id.eq.2)')));
    assert.equal(flipped.negated, false);
  });

  it('reads a spaced logic word followed by a brace', () => {
    const node = logic(parseFilters(query('or=(and (id.eq.1,id.eq.2))')));
    assert.equal(node.children[0]?.kind, 'logic');
  });

  it('reads a term whose key has no operator dot as a failure', () => {
    const error = parseError(() => parseFilters(query('or=(id)')));
    assert.equal(error.code, 'PGRST100');
  });

  it('reads a term with an operator parameter', () => {
    const node = logic(parseFilters(query('or=(name.plfts(german).Art,id.eq.1)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a term with a quoted value holding an escaped quote', () => {
    const node = logic(parseFilters(query('or=(name.eq."a\\"b",id.eq.1)')));
    assert.equal(node.children.length, 2);
  });

  it('reads an inline group whose key has spaces before the brace', () => {
    const node = logic(parseFilters(query('or=(and (id.eq.1,id.eq.2))')));
    assert.equal(node.operator, 'or');
  });

  it('reads a not. inline group', () => {
    const node = logic(parseFilters(query('or=(not.and(id.eq.1,id.eq.2))')));
    assert.equal(node.children[0]?.kind, 'logic');
  });

  it('reads a group written as an inline key with not. prefix', () => {
    const node = logic(parseFilters(query('or=(not.and(id.eq.1,id.eq.2),id.eq.3)')));
    assert.equal(node.children.length, 2);
  });
});

describe('operator helpers', () => {
  it('reads splitOperator for quantified and text search forms', () => {
    assert.equal(splitOperator('eq(any).{1,2}')?.operator, 'eq(any)');
    assert.equal(splitOperator('not.eq(any).{1,2}')?.operator, 'not.eq(any)');
    assert.equal(splitOperator('fts(german).Art')?.operator, 'fts(german)');
    assert.equal(splitOperator('nope'), null);
  });

  it('reads parseCondition with a quoted column and a list operator', () => {
    const node = parseCondition('"a:b"', 'in.(1,2)');
    assert.equal(node.column, 'a:b');
    assert.deepEqual(node.value, ['1', '2']);
  });

  it('reads parseCondition with a quantified operator', () => {
    const node = parseCondition('id', 'eq(any).{1,2}');
    assert.equal(node.operator, 'eq(any)');
    assert.deepEqual(node.value, ['1', '2']);
  });

  it('reads parseCondition with a range operator', () => {
    const node = parseCondition('arr', 'cs.{1,2}');
    assert.equal(node.value, '{1,2}');
  });

  it('reads parseCondition with an is filter', () => {
    const node = parseCondition('flag', 'is.unknown');
    assert.equal(node.value, null);
    assert.equal(node.trilean, 'unknown');
  });
});
