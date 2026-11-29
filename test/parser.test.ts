import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFilters, parseOrder, parsePrefer, parseQuery, parseSelect } from '../src/query/parser.ts';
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

  it('reads a quoted name as one identifier, whatever it holds', () => {
    // `pFieldName` takes a quoted value before any unquoted alternative
    // (`QueryParams.hs:385-398`), so `"a.dotted.column"` is one column and not
    // a path, and `::`/`->` inside the quotes are part of the name.
    assert.deepEqual(parseSelect('"a.dotted.column"'), [
      { kind: 'column', column: 'a.dotted.column', alias: 'a.dotted.column' },
    ]);
    assert.deepEqual(parseSelect('":arr->ow::cast"'), [
      { kind: 'column', column: ':arr->ow::cast', alias: ':arr->ow::cast' },
    ]);
    assert.deepEqual(parseSelect('"  col  w  space  "'), [
      { kind: 'column', column: '  col  w  space  ', alias: '  col  w  space  ' },
    ]);
  });

  it('unescapes a doubled quote in a quoted name', () => {
    assert.deepEqual(parseSelect('"a""b"'), [{ kind: 'column', column: 'a"b', alias: 'a"b' }]);
  });
});

describe('parseFilters', () => {
  it('reads a blank list as the empty set, but a blank element as a value', () => {
    // `in.()` and `in.(    )` select nothing; `in.( ,3,4)` asks the engine to
    // compare with `''` too, which it refuses itself (`QuerySpec.hs`).
    assert.deepEqual(inValue('id=in.()'), []);
    assert.deepEqual(inValue('id=in.(    )'), []);
    assert.deepEqual(inValue('id=in.( ,3,4)'), ['', '3', '4']);
    assert.deepEqual(inValue('id=in.(3,4)'), ['3', '4']);
  });

  it('unescapes a quoted filter key', () => {
    const filters = parseFilters(new URLSearchParams('"a.dotted.column"=eq.1'));
    assert.equal((filters as unknown as { column: string }).column, 'a.dotted.column');
  });
});

/** The `in` value of the one-condition filter tree `parseFilters` builds. */
function inValue(query: string): unknown {
  return (parseFilters(new URLSearchParams(query)) as unknown as { value: unknown }).value;
}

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

  it('parses the trilean `is` literals case-insensitively', () => {
    const parse = (value: string) => parseQuery(new URLSearchParams({ a: value })).filters as {
      operator: string;
      value: unknown;
      trilean?: string;
    };
    assert.equal(parse('is.not_null').value, 'not_null');
    assert.equal(parse('is.NoT_NuLl').value, 'not_null');
    assert.equal(parse('is.NULL').value, null);
    assert.equal(parse('is.TRUE').value, true);
    assert.equal(parse('is.FAlSe').value, false);
    assert.equal(parse('is.UnKnOwN').trilean, 'unknown');
    assert.equal(parse('not.is.not_null').operator, 'not.is');
    assert.throws(() => parse('is.nil'), /failed to parse is filter/);
  });

  it('parses repeated or= trees as separate AND-ed groups', () => {
    const query = parseQuery(new URLSearchParams('or=(id.eq.1)&or=(name.eq.Ada)'));
    const filters = query.filters as LogicNode;
    assert.equal(filters.operator, 'and');
    assert.equal(filters.children.length, 2);
    assert.ok(filters.children.every((child) => child.kind === 'logic' && child.operator === 'or'));
  });

  it('rejects a key whose value has no operator, like PostgREST pRequestFilter', () => {
    // `pRequestFilter False ("id", "val")` is `Left (QPError "failed to parse filter …")`.
    assert.throws(
      () => parseQuery(new URLSearchParams({ bio: 'Analytical' })),
      /failed to parse filter \(bio=Analytical\)/,
    );
    assert.throws(() => parseQuery(new URLSearchParams({ id: '' })), /failed to parse filter \(id=\)/);
  });

  it('rejects a repeated filter key instead of AND-ing the two filters', () => {
    assert.throws(
      () => parseQuery(new URLSearchParams('id=eq.1&id=eq.2')),
      /failed to parse filter \(id=eq.2\)/,
    );
  });

  it('leaves control, logic, apikey and embed keys alone', () => {
    const query = parseQuery(
      new URLSearchParams('select=id&order=id&limit=1&offset=1&apikey=k&comments.body=eq.x&id=eq.1'),
    );
    // `parseQuery` has no relation matcher: any dotted key is a filter (the
    // request parser, which knows the relations, keeps embed controls apart).
    const filters = query.filters as { kind: string; children: Array<{ column: string }> };
    assert.equal(filters.kind, 'logic');
    assert.deepEqual(filters.children.map((child) => child.column), ['comments.body', 'id']);
  });

  it('rejects unknown operators', () => {
    assert.throws(() => parseQuery(new URLSearchParams({ id: 'zz.1' })), /unknown operator/);
  });

  it('reads a text-search dictionary after any fts operator', () => {
    const operator = (params: Record<string, string>) => {
      const filters = parseQuery(new URLSearchParams(params)).filters as { operator: string; value: string };
      return [filters.operator, filters.value];
    };

    assert.deepEqual(operator({ text_search: 'phfts(german).Art Spass' }), ['phfts(german)', 'Art Spass']);
    assert.deepEqual(operator({ text_search: 'fts(german).Art & Spass' }), ['fts(german)', 'Art & Spass']);
    assert.deepEqual(operator({ text_search: 'plfts(english).Art' }), ['plfts(english)', 'Art']);
    assert.deepEqual(operator({ text_search: 'wfts(simple).Art' }), ['wfts(simple)', 'Art']);
    assert.deepEqual(operator({ text_search: 'not.phfts(german).Art' }), ['not.phfts(german)', 'Art']);
    assert.deepEqual(operator({ text_search: 'fts.Art' }), ['fts', 'Art']);
    // A dictionary is only read where the grammar reads one, and never empty.
    assert.throws(() => parseQuery(new URLSearchParams({ id: 'cs(german).{1}' })), /unknown operator/);
    assert.throws(() => parseQuery(new URLSearchParams({ id: 'fts().1' })), /failed to parse filter/);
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
