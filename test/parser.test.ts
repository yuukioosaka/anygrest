import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseOrder, parsePrefer, parseQuery, parseSelect } from '../src/query/parser.ts';
import type { LogicNode, RelationNode } from '../src/query/ast.ts';

describe('parseSelect', () => {
  it('defaults to *', () => {
    assert.deepEqual(parseSelect(''), [{ kind: 'column', column: '*', alias: '*' }]);
  });

  it('parses columns and aliases', () => {
    assert.deepEqual(parseSelect('id,full_name:name'), [
      { kind: 'column', column: 'id', alias: 'id' },
      { kind: 'column', column: 'name', alias: 'full_name' },
    ]);
  });

  it('parses top-level columns with embedded relations', () => {
    const nodes = parseSelect('id,title,comments(body)');
    assert.equal(nodes.length, 3);
    const relation = nodes[2] as RelationNode;
    assert.equal(relation.kind, 'relation');
    assert.equal(relation.table, 'comments');
    assert.equal(relation.joinType, 'left');
  });

  it('parses nested relations with aliases and hints', () => {
    const nodes = parseSelect('author:users!inner(name,comments(body))');
    assert.equal(nodes.length, 1);
    const relation = nodes[0] as RelationNode;
    assert.equal(relation.kind, 'relation');
    assert.equal(relation.alias, 'author');
    assert.equal(relation.table, 'users');
    assert.equal(relation.joinType, 'inner');
    assert.equal(relation.children.length, 2);
    assert.equal((relation.children[1] as RelationNode).table, 'comments');
  });

  it('parses count aggregates', () => {
    const [relation] = parseSelect('posts:posts(count)') as RelationNode[];
    const aggregate = relation?.children[0];
    assert.equal(aggregate?.kind, 'column');
    assert.equal((aggregate as { aggregate?: string }).aggregate, 'count');
  });
});

describe('parseQuery', () => {
  it('parses filters, logic, order and pagination', () => {
    const query = parseQuery(
      new URLSearchParams({
        select: 'id,title',
        published: 'eq.true',
        created_at: 'gte.2024-01-01',
        'bio': 'is.null',
        or: '(title.ilike.%rest%,body.ilike.%http%)',
        order: 'created_at.desc.nullslast,id.asc',
        limit: '10',
        offset: '5',
      }),
    );

    assert.equal(query.limit, 10);
    assert.equal(query.offset, 5);
    assert.equal(query.orders.length, 2);
    assert.deepEqual(query.orders[0], { column: 'created_at', ascending: false, nulls: 'last' });

    const filters = query.filters as LogicNode;
    assert.equal(filters.kind, 'logic');
    assert.equal(filters.operator, 'and');
    assert.equal(filters.children.length, 4);
    const or = filters.children[3] as LogicNode;
    assert.equal(or.operator, 'or');
    assert.equal(or.children.length, 2);
  });

  it('parses in.is.values', () => {
    const query = parseQuery(new URLSearchParams({ id: 'in.(1,2,3)', bio: 'is.null' }));
    const filters = query.filters as LogicNode;
    const inCondition = filters.children[0] as { operator: string; value: unknown };
    assert.equal(inCondition.operator, 'in');
    assert.deepEqual(inCondition.value, ['1', '2', '3']);
    const isCondition = filters.children[1] as { operator: string; value: unknown };
    assert.equal(isCondition.operator, 'is');
    assert.equal(isCondition.value, null);
  });

  it('parses not.and into a negated logic node', () => {
    const query = parseQuery(new URLSearchParams({ 'not.and': '(published.eq.0,bio.is.null)' }));
    const node = query.filters as LogicNode;
    assert.equal(node.negated, true);
    assert.equal(node.children.length, 2);
  });

  it('ignores unknown params', () => {
    const query = parseQuery(new URLSearchParams({ apikey: 'secret', published: 'eq.1' }));
    const filters = query.filters as { column: string };
    assert.equal(filters.column, 'published');
  });

  it('rejects unknown operators', () => {
    assert.throws(() => parseQuery(new URLSearchParams({ id: 'zz.1' })), /unknown operator/);
  });

  it('rejects negative limits', () => {
    assert.throws(() => parseQuery(new URLSearchParams({ limit: '-1' })), /limit/);
  });
});

describe('parseOrder / parsePrefer', () => {
  it('parses order modifiers', () => {
    assert.deepEqual(parseOrder('name.asc.nullsfirst'), [
      { column: 'name', ascending: true, nulls: 'first' },
    ]);
  });

  it('parses prefer header', () => {
    const prefer = parsePrefer('return=representation, count=exact, resolution=merge-duplicates');
    assert.equal(prefer.returnRepresentation, true);
    assert.equal(prefer.count, 'exact');
    assert.equal(prefer.resolution, 'merge-duplicates');
  });
});
