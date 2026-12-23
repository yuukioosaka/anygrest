import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_LOGIC_TERMS,
  MAX_SELECT_NODES,
  isControlKey,
  isLogicKey,
  parseCondition,
  parseFilters,
  parseOrder,
  parseQuery,
  parseSelect,
  splitCast,
  splitJsonPath,
  splitOperator,
  splitTopLevel,
  unquoteIdentifier,
} from '../src/query/parser.ts';
import type { ColumnNode, FilterNode, JsonPath, LogicNode, QueryParseError, RelationNode } from '../src/query/ast.ts';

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

describe('parseQuery', () => {
  it('reads limit, offset and columns', () => {
    const ast = parseQuery(query('limit=10&offset=5&columns=id,name'));
    assert.equal(ast.limit, 10);
    assert.equal(ast.offset, 5);
    assert.deepEqual(ast.columns, ['id', 'name']);
    assert.deepEqual(ast.orders, []);
  });

  it('ignores a non-integer limit and offset', () => {
    const ast = parseQuery(query('limit=ten&offset=x'));
    assert.equal(ast.limit, undefined);
    assert.equal(ast.offset, undefined);
  });

  it('reads the order parameter', () => {
    const ast = parseQuery(query('order=id.desc.nullslast'));
    assert.deepEqual(ast.orders.map((order) => order.column), ['id']);
  });
});

describe('select parsing details', () => {
  it('reads an empty embed body as no children', () => {
    const [relation] = parseSelect('comments()') as RelationNode[];
    assert.deepEqual(relation?.children, []);
  });

  it('reads a star body inside an embed', () => {
    const [relation] = parseSelect('comments(*)') as RelationNode[];
    assert.deepEqual(relation?.children, [{ kind: 'column', column: '*', alias: '*' }]);
  });

  it('reads a star list alongside an embed', () => {
    const nodes = parseSelect('id,comments(body),*');
    assert.deepEqual(nodes.map((node) => node.kind), ['relation', 'column']);
    assert.deepEqual((nodes[0] as RelationNode).children.map((node) => node.kind), ['column']);
    assert.equal((nodes[1] as ColumnNode).column, '*');
  });

  it('reads a spread embed', () => {
    const [relation] = parseSelect('...projects(name)') as RelationNode[];
    assert.equal(relation?.spread, true);
    assert.equal(relation?.table, 'projects');
    assert.equal(relation?.alias, 'projects');
  });

  it('reads a schema-qualified spread', () => {
    const [plain] = parseSelect('other.projects(name)', { spread: true }) as RelationNode[];
    assert.equal(plain?.spread, true);
    assert.equal(plain?.table, 'projects');
    const [relation] = parseSelect('...other.projects(name)', { spread: true }) as RelationNode[];
    assert.equal(relation?.spread, true);
    assert.equal(relation?.table, 'projects');
  });

  it('reads join and cardinality hints', () => {
    const [inner] = parseSelect('projects!inner(name)') as RelationNode[];
    assert.equal(inner?.joinType, 'inner');
    const [left] = parseSelect('projects!left(name)') as RelationNode[];
    assert.equal(left?.joinType, 'left');
    const [one] = parseSelect('projects!one(name)') as RelationNode[];
    assert.equal(one?.cardinality, 'one');
    const [many] = parseSelect('projects!many(name)') as RelationNode[];
    assert.equal(many?.cardinality, 'many');
    const [hinted] = parseSelect('projects!inner!projects_name_fkey!one(name)') as RelationNode[];
    assert.equal(hinted?.joinType, 'inner');
    assert.equal(hinted?.cardinality, 'one');
    assert.deepEqual(hinted?.hints, ['projects_name_fkey']);
  });

  it('reads a relation with no name as an error', () => {
    assert.throws(() => parseSelect('!inner(name)'), /failed to parse relation in select/);
  });

  it('reads the count shorthand of an embed without a schema', () => {
    const [relation] = parseSelect('comments(count)') as RelationNode[];
    const child = relation?.children[0] as ColumnNode;
    assert.equal(child.aggregate, 'count');
    assert.equal(child.column, '');
  });

  it('reads the bare count shorthand when the table has no count column', () => {
    const nodes = parseSelect('count', { table: 'posts', isColumn: (_table, name) => name !== 'count' });
    const [node] = nodes as ColumnNode[];
    assert.equal(node?.aggregate, 'count');
    assert.equal(node?.alias, 'count');
  });

  it('reads the bare count as a column when the table has one', () => {
    const nodes = parseSelect('count', { table: 'posts', isColumn: () => true });
    const [node] = nodes as ColumnNode[];
    assert.equal(node?.aggregate, undefined);
    assert.equal(node?.column, 'count');
  });

  it('reads an aggregate on a column', () => {
    const [node] = parseSelect('total:amount.sum()::text') as ColumnNode[];
    assert.equal(node?.aggregate, 'sum');
    assert.equal(node?.alias, 'total');
    assert.equal(node?.cast, 'text');
    assert.equal(node?.column, 'amount');
  });

  it('reads an aggregate without a cast', () => {
    const [node] = parseSelect('amount.avg()') as ColumnNode[];
    assert.equal(node?.aggregate, 'avg');
    assert.equal(node?.cast, undefined);
  });

  it('reads an aggregate on an empty column as the count of all rows', () => {
    const [node] = parseSelect('count()') as ColumnNode[];
    assert.equal(node?.aggregate, 'count');
    assert.equal(node?.column, '');
  });

  it('reads a cast after a JSON access and after a column', () => {
    const [pathCast] = parseSelect('data->>name::int') as ColumnNode[];
    assert.deepEqual(pathCast?.jsonPath, { operations: [{ kind: 'text', operand: { key: 'name', index: false } }] });
    assert.equal(pathCast?.cast, 'int');
    const [columnCast] = parseSelect('id::text') as ColumnNode[];
    assert.equal(columnCast?.cast, 'text');
    assert.equal(columnCast?.column, 'id');
  });

  it('reads a qualified column name', () => {
    const [node] = parseSelect('tsearch.tsearch_to_tsvector') as ColumnNode[];
    assert.equal(node?.column, 'tsearch.tsearch_to_tsvector');
    assert.equal(node?.qualifiedName, 'tsearch.tsearch_to_tsvector');
  });

  it('reads a quoted alias and a cast written before the aggregate', () => {
    const [node] = parseSelect('total:amount::int.sum()') as ColumnNode[];
    assert.equal(node?.aggregate, 'sum');
    assert.equal(node?.inputCast, 'int');
    assert.equal(node?.cast, undefined);
  });

  it('reads a spread with a cardinality hint', () => {
    const [relation] = parseSelect('...projects!one(name)') as RelationNode[];
    assert.equal(relation?.cardinality, 'one');
    assert.equal(relation?.spread, true);
  });

  it('reads an embed that is written with a trailing character after its brace', () => {
    const [relation] = parseSelect('projects(count)\'') as RelationNode[];
    assert.equal(relation?.kind, 'relation');
  });

  it('reads an embed whose body holds a quoted parenthesis', () => {
    const [relation] = parseSelect('projects("name)")') as RelationNode[];
    assert.equal(relation?.kind, 'relation');
  });

  it('reads a relation with a schema qualifier as an aggregate error', () => {
    const error = parseError(() => parseSelect('other.projects(name)'));
    assert.equal(error.code, 'PGRST123');
  });

  it('reads a column with a quoted parenthesis in its alias', () => {
    const nodes = parseSelect('"a(b)"');
    assert.deepEqual(nodes, [{ kind: 'column', column: 'a(b)', alias: 'a(b)' }]);
  });

  it('reads a quoted column name with a cast', () => {
    const [node] = parseSelect('"a::b"::int') as ColumnNode[];
    assert.equal(node?.column, 'a::b');
    assert.equal(node?.cast, 'int');
  });

  it('reads a quoted column name with an embedded quote', () => {
    const [node] = parseSelect('"a""b"') as ColumnNode[];
    assert.equal(node?.column, 'a"b');
  });

  it('reads a column with an escaped quote inside the quoted name', () => {
    const [node] = parseSelect('"a\\"b"') as ColumnNode[];
    assert.equal(node?.column, 'a"b');
  });

  it('reads a JSON path with a quoted key', () => {
    const [node] = parseSelect('data->>"a b"') as ColumnNode[];
    assert.deepEqual(node?.jsonPath, { operations: [{ kind: 'text', operand: { key: 'a b', index: false } }] });
    const [unterminated] = parseSelect('data->"a b') as ColumnNode[];
    assert.deepEqual(unterminated?.jsonPath, { operations: [{ kind: 'json', operand: { key: 'a b', index: false } }] });
  });

  it('reads a JSON path with an index', () => {
    const [node] = parseSelect('data->0') as ColumnNode[];
    assert.deepEqual(node?.jsonPath, { operations: [{ kind: 'json', operand: { key: '0', index: true } }] });
    assert.equal(node?.alias, 'data');
  });

  it('reads a JSON path with a negative index', () => {
    const [node] = parseSelect('data->>-2') as ColumnNode[];
    assert.deepEqual(node?.jsonPath, { operations: [{ kind: 'text', operand: { key: '2', index: true, negative: true } }] });
  });

  it('rejects a JSON path with a lone sign', () => {
    const error = parseError(() => parseSelect('data->-'));
    assert.equal(error.code, 'PGRST100');
  });

  it('reads a JSON path with a dash in the key', () => {
    const [node] = parseSelect('data->>23-xy-45') as ColumnNode[];
    assert.deepEqual(node?.jsonPath, { operations: [{ kind: 'text', operand: { key: '23-xy-45', index: false } }] });
  });

  it('reads a JSON path with a cast after an index', () => {
    const [node] = parseSelect('data->-2::int') as ColumnNode[];
    assert.equal(node?.cast, 'int');
    assert.deepEqual(node?.jsonPath, { operations: [{ kind: 'json', operand: { key: '2', index: true, negative: true } }] });
    const [plain] = parseSelect('data->-2->>a') as ColumnNode[];
    assert.deepEqual(plain?.jsonPath, {
      operations: [
        { kind: 'json', operand: { key: '2', index: true, negative: true } },
        { kind: 'text', operand: { key: 'a', index: false } },
      ],
    });
    assert.equal(plain?.alias, 'a');
  });

  it('rejects a JSON path with a reserved character where the key starts', () => {
    const error = parseError(() => parseSelect('data->.x'));
    assert.equal(error.code, 'PGRST100');
    assert.match(error.details ?? '', /any non reserved character/);
    const paren = parseError(() => parseSelect('data->((x)'));
    assert.equal(paren.code, 'PGRST100');
    const end = parseError(() => parseSelect('data->,x'));
    assert.equal(end.code, 'PGRST100');
    assert.match(end.message, /data->/);
    const colon = parseError(() => parseSelect('data->:'));
    assert.match(colon.message, /failed to parse select parameter/);
  });

  it('rejects a JSON path with a lone sign', () => {
    const error = parseError(() => parseSelect('data->>-xy-4'));
    assert.equal(error.code, 'PGRST100');
    assert.match(error.details ?? '', /digit/);
  });

  it('reads an embed with an aggregate shorthand and a table resolver', () => {
    const [relation] = parseSelect('comments(body)', {
      table: 'posts',
      hasTable: (name) => name === 'comments',
      isColumn: (table, name) => table === 'comments' && name !== 'body',
    }) as RelationNode[];
    const child = relation?.children[0] as ColumnNode;
    assert.equal(child.aggregate, 'count');
    assert.equal(child.column, '');
  });

  it('reads an embed with an aggregate shorthand on a JSON key', () => {
    const [relation] = parseSelect('comments(data->>n)', {
      table: 'posts',
      hasTable: (name) => name === 'comments',
      isColumn: (table, name) => table === 'comments' && name === 'zzz',
    }) as RelationNode[];
    const child = relation?.children[0] as ColumnNode;
    assert.equal(child.aggregate, 'count');
    assert.equal(child.alias, 'data');
    assert.equal(child.column, '');
    assert.equal(child.jsonPath, undefined);
  });

  it('reads an aggregate shorthand of a spread through its table', () => {
    const [relation] = parseSelect('...projects(nope,id)', {
      hasTable: (name) => name === 'projects',
      isColumn: (table, name) => table === 'projects' && name === 'id',
    }) as RelationNode[];
    const [shorthand, column] = relation?.children as ColumnNode[];
    assert.equal(shorthand?.aggregate, 'count');
    assert.equal(shorthand?.alias, 'nope');
    assert.equal(column?.aggregate, undefined);
  });

  it('keeps a JSON key that names a column of the embed', () => {
    const [relation] = parseSelect('comments(data->>n)', { table: 'posts', isColumn: (table, name) => table === 'comments' && name === 'n' }) as RelationNode[];
    const child = relation?.children[0] as ColumnNode;
    assert.equal(child.aggregate, undefined);
  });

  it('rejects more than MAX_SELECT_NODES items', () => {
    const wide = Array.from({ length: MAX_SELECT_NODES + 1 }, (_, index) => `c${index}`).join(',');
    const error = parseError(() => parseSelect(wide));
    assert.match(error.message, /more than 1000 items/);
  });
});

describe('split helpers', () => {
  it('splits at top level only', () => {
    assert.deepEqual(splitTopLevel('a,b(c,d),e'), ['a', 'b(c,d)', 'e']);
    assert.deepEqual(splitTopLevel('"a,b",c'), ['"a,b"', 'c']);
    assert.deepEqual(splitTopLevel('a.b'), ['a.b']);
  });

  it('keeps a quoted operand whole', () => {
    assert.deepEqual(splitTopLevel('"a\\",b",c'), ['"a\\",b"', 'c']);
  });

  it('unescapes a quoted identifier and leaves a bare one alone', () => {
    assert.equal(unquoteIdentifier('plain'), 'plain');
    assert.equal(unquoteIdentifier('"a""b"'), 'a"b');
    assert.equal(unquoteIdentifier('"a\\"b"'), 'a"b');
  });

  it('splits a cast outside quotes', () => {
    assert.deepEqual(splitCast('id::text'), { column: 'id', cast: 'text' });
    assert.deepEqual(splitCast('"a::b"'), { column: '"a::b"' });
    assert.deepEqual(splitCast('id::text::int'), { column: 'id', cast: 'text' });
    assert.deepEqual(splitCast('id::text=eq.1'), { column: 'id', cast: 'text' });
  });

  it('splits a JSON path outside quotes', () => {
    assert.deepEqual(splitJsonPath('data->>name'), {
      column: 'data',
      jsonPath: { operations: [{ kind: 'text', operand: { key: 'name', index: false } }] },
    });
    assert.deepEqual(splitJsonPath('plain'), { column: 'plain' });
    assert.deepEqual(splitJsonPath('data->>name::int'), {
      column: 'data',
      jsonPath: { operations: [{ kind: 'text', operand: { key: 'name', index: false } }] },
      cast: 'int',
    });
  });
});

describe('control keys', () => {
  it('reads logic keys', () => {
    assert.equal(isLogicKey('and'), true);
    assert.equal(isLogicKey('not.or'), true);
    assert.equal(isLogicKey('column'), false);
  });

  it('reads control keys of the table and of embeds', () => {
    assert.equal(isControlKey('order'), true);
    assert.equal(isControlKey('column'), false);
    assert.equal(isControlKey('comments.order', (name) => name === 'comments'), true);
    assert.equal(isControlKey('comments.not.or', (name) => name === 'comments'), true);
    assert.equal(isControlKey('comments.order'), false);
    assert.equal(isControlKey('data.x'), false);
  });
});

describe('filters', () => {
  it('reads a repeated key as AND-ed conditions', () => {
    const node = logic(parseFilters(query('id=eq.1&id=lt.5')));
    assert.equal(node.operator, 'and');
    assert.equal(node.children.length, 2);
  });

  it('reads not.and and not.or groups', () => {
    const node = logic(parseFilters(query('not.and=(id.eq.1,id.eq.2)')));
    assert.equal(node.operator, 'and');
    assert.equal(node.negated, true);
    assert.equal(node.children.length, 2);
  });

  it('ignores an apikey parameter that carries no operator', () => {
    assert.equal(parseFilters(query('apikey=abc')), null);
  });

  it('reads an apikey parameter with a dot as a filter', () => {
    const node = parseFilters(query('apikey=eq.abc'));
    assert.ok(node);
  });

  it('rejects a logic tree with more than MAX_LOGIC_TERMS terms', () => {
    const terms = Array.from({ length: MAX_LOGIC_TERMS + 1 }, (_, index) => `id.eq.${index}`).join(',');
    const error = parseError(() => parseFilters(query(`or=(${terms})`)));
    assert.equal(error.code, 'PGRST100');
    assert.match(error.message, /more than 1000 terms/);
  });

  it('drops a nested group key of an embed', () => {
    assert.equal(parseFilters(query('children.gChildren.not.or=(a.eq.1)')), null);
  });

  it('reads an operator override written with the column', () => {
    const node = parseFilters(query('id::int.eq=1'));
    assert.ok(node && node.kind === 'condition');
    assert.equal(node.operator, 'eq');
    assert.equal(node.value, '1');
  });

  it('reads a filter with a JSON path', () => {
    const node = parseFilters(query('data->>name=eq.x'));
    assert.ok(node && node.kind === 'condition');
    assert.deepEqual(node.jsonPath, { operations: [{ kind: 'text', operand: { key: 'name', index: false } }] });
  });

  it('reads a filter with a cast', () => {
    const node = parseFilters(query('id::int=eq.1'));
    assert.ok(node && node.kind === 'condition');
    assert.equal(node.cast, 'int');
  });

  it('reads a value that fails to parse as an operator error', () => {
    const error = parseError(() => parseFilters(query('id=abc')));
    assert.equal(error.code, 'PGRST100');
  });

  it('reads an operator written with a parameter', () => {
    const node = logic(parseFilters(query('or=(name.plfts(german).Art,id.eq.1)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a quoted value with an escaped quote in a logic tree', () => {
    const node = logic(parseFilters(query('or=(name.eq."a\\"b",id.eq.1)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a value holding its own parentheses in a logic tree', () => {
    const node = logic(parseFilters(query('or=(id.in.(1,2),id.eq.3)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a group written with a spaced logic word', () => {
    const node = logic(parseFilters(query('or=(and (id.eq.1,id.eq.2),id.eq.3)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a negated group written as an inline key', () => {
    const node = logic(parseFilters(query('or=(not.and(id.eq.1,id.eq.2),id.eq.3)')));
    const first = node.children[0];
    assert.equal(first?.kind, 'logic');
    assert.equal((first as LogicNode).negated, true);
  });

  it('reads a group that carries its own operator', () => {
    const node = logic(parseFilters(query('or=(and(id.eq.1,id.eq.2),id.eq.3)')));
    const first = node.children[0];
    assert.equal(first?.kind, 'logic');
  });

  it('reads a term with a JSON path in a logic tree as a placeholder', () => {
    const node = logic(parseFilters(query('or=(data->>name.x,id.eq.1)')));
    const first = node.children[0];
    assert.equal(first?.kind, 'condition');
    assert.ok((first as { column: string }).column.includes('anygrest-json:'));
    assert.throws(() => parseFilters(query('or=(comments.body.eq.1)')), /failed to parse filter/);
  });

  it('reads a logic term over an embedded column as dropped', () => {
    assert.equal(parseFilters(query('or=(comments.body.eq.1,id.eq.2)'), { isRelation: (name) => name === 'comments' }), null);
    assert.equal(parseFilters(query('or=(comments.body.eq.1)'), { isRelation: (name) => name === 'comments' }), null);
  });

  it('reads a quoted key in a logic tree', () => {
    const node = logic(parseFilters(query('or=("id".eq.1,id.eq.2)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a quoted key with no closing quote in a logic tree', () => {
    const node = logic(parseFilters(query('or=("id.eq.1,id.eq.2)')));
    assert.equal(node.children.length, 2);
    assert.equal((node.children[0] as { column: string }).column, 'i');
  });

  it('reads an inline group with spaces before the brace', () => {
    const node = logic(parseFilters(query('or=(and (id.eq.1,id.eq.2),id.eq.3)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a negated inline group written as not.and', () => {
    const node = logic(parseFilters(query('or=(not.or(id.eq.1,id.eq.2),id.eq.3)')));
    const first = node.children[0] as LogicNode;
    assert.equal(first.operator, 'or');
    assert.equal(first.negated, true);
  });

  it('reads a not. group with an operator prefix', () => {
    const node = logic(parseFilters(query('or=(not.and(id.eq.1,id.eq.2),id.eq.3)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a term whose operator has no parameter', () => {
    const node = logic(parseFilters(query('or=(name.eq.x,id.eq.1)')));
    assert.equal(node.children.length, 2);
  });

  it('reads an order control of an embed through isControlKey', () => {
    assert.equal(parseFilters(query('comments.order=body.desc'), { isControlKey: (key) => key === 'comments.order' }), null);
  });

  it('reads a term with a cast in a logic tree', () => {
    const node = logic(parseFilters(query('or=(id::int.eq.1,id.eq.2)')));
    assert.equal(node.children.length, 2);
  });

  it('reads a logic group written as a parameter with a not. prefix', () => {
    const node = logic(parseFilters(query('not.or=(id.eq.1,id.eq.2)')));
    assert.equal(node.operator, 'or');
    assert.equal(node.negated, true);
  });

  it('reads a group body that ends at its closing paren', () => {
    const node = logic(parseFilters(query('or=(id.eq.1)')));
    assert.equal(node.children.length, 1);
  });

  it('reads a not.and parameter whose value starts with not.', () => {
    const node = logic(parseFilters(query('not.and=(id.eq.1,id.eq.2)')));
    assert.equal(node.operator, 'and');
    assert.equal(node.negated, true);
    const flipped = logic(parseFilters(query('and=not.(id.eq.1,id.eq.2)')));
    assert.equal(flipped.negated, true);
    const nested = logic(parseFilters(query('and=(not.and(id.eq.1),id.eq.2)')));
    assert.equal(nested.negated, false);
    assert.equal((nested.children[0] as { negated: boolean }).negated, true);
  });
});

describe('conditions and operators', () => {
  it('reads an is filter with a trilean value', () => {
    assert.equal(parseCondition('id', 'is.unknown').trilean, 'unknown');
    assert.equal(parseCondition('id', 'is.null').value, null);
    assert.equal(parseCondition('id', 'is.not_null').value, 'not_null');
    assert.equal(parseCondition('id', 'is.true').value, true);
    assert.equal(parseCondition('id', 'is.false').value, false);
  });

  it('reads an in list with a quoted element', () => {
    const condition = parseCondition('id', 'in.("a,b",c)');
    assert.deepEqual(condition.value, ['a,b', 'c']);
  });

  it('reads an in list with braces', () => {
    const condition = parseCondition('id', 'in.{1,2}');
    assert.deepEqual(condition.value, ['1', '2']);
  });

  it('reads an in list that is empty', () => {
    const condition = parseCondition('id', 'in.()');
    assert.deepEqual(condition.value, []);
  });

  it('reads a quantified operator', () => {
    const condition = parseCondition('id', 'eq(any).(1,2)');
    assert.equal(condition.operator, 'eq(any)');
    assert.deepEqual(condition.value, ['1', '2']);
  });

  it('reads a quantified operator with braces', () => {
    const condition = parseCondition('id', 'eq(all).{1,2}');
    assert.deepEqual(condition.value, ['1', '2']);
  });

  it('reads a range operator', () => {
    const condition = parseCondition('id', 'cs.{1,2}');
    assert.equal(condition.value, '{1,2}');
  });

  it('rejects an is filter with an unknown value', () => {
    const error = parseError(() => parseCondition('id', 'is.maybe'));
    assert.equal(error.code, 'PGRST100');
  });

  it('reads an operator with a negated quantifier', () => {
    const operator = splitOperator('not.eq(any).(1,2)');
    assert.equal(operator?.operator, 'not.eq(any)');
  });

  it('reads an operator with a text search parameter', () => {
    const operator = splitOperator('fts(english).word');
    assert.equal(operator?.operator, 'fts(english)');
    assert.equal(operator?.rest, 'word');
  });

  it('reads an operator written with not. and a quantifier', () => {
    const operator = splitOperator('eq(not.all).(1,2)');
    assert.equal(operator?.operator, 'not.eq(all)');
  });

  it('reads no operator for a plain value', () => {
    assert.equal(splitOperator('plain'), null);
    assert.equal(splitOperator('eq'), null);
  });

  it('reads a value with a parenthesised operand in a logic tree', () => {
    const node = logic(parseFilters(query('or=(name.fts(english).word,id.eq.1)')));
    assert.equal(node.children.length, 2);
  });
});
