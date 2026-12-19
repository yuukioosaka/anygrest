import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  embeddedParams,
  MAX_LOGIC_DEPTH,
  MAX_LOGIC_TERMS,
  MAX_SELECT_DEPTH,
  MAX_SELECT_NODES,
  parseFilters,
  parseOrder,
  parseOrderModifier,
  parsePrefer,
  parseQuery,
  parseSelect,
} from '../src/query/parser.ts';
import { parseRpcSelect } from '../src/sql/rpc-read.ts';
import type { LogicNode, QueryParseError, RelationNode } from '../src/query/ast.ts';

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

  it('rejects an embed nested deeper than MAX_SELECT_DEPTH with PGRST100', () => {
    const deep = (depth: number) => `${'a('.repeat(depth)}id${')'.repeat(depth)}`;
    // One level below the limit still parses, and reaches the innermost column.
    let node = parseSelect(deep(MAX_SELECT_DEPTH))[0] as RelationNode;
    for (let level = 1; level < MAX_SELECT_DEPTH; level += 1) node = node.children[0] as RelationNode;
    assert.equal((node.children[0] as { column: string }).column, 'id');
    // The next level, and thousands of levels, are refused before recursing.
    for (const depth of [MAX_SELECT_DEPTH + 1, 5000]) {
      assert.throws(
        () => parseSelect(deep(depth)),
        (error: unknown) => {
          const parseError = error as QueryParseError;
          assert.equal(parseError.name, 'QueryParseError');
          assert.equal(parseError.code, 'PGRST100');
          assert.equal(parseError.status, 400);
          assert.match(parseError.message, /nesting is deeper than the limit/);
          return true;
        },
      );
    }
  });

  it('applies the depth limit to hinted and spread embeds too', () => {
    const hinted = `${'a:b!hint('.repeat(MAX_SELECT_DEPTH + 1)}id${')'.repeat(MAX_SELECT_DEPTH + 1)}`;
    const spread = `${'...a('.repeat(MAX_SELECT_DEPTH + 1)}id${')'.repeat(MAX_SELECT_DEPTH + 1)}`;
    for (const select of [hinted, spread]) {
      assert.throws(() => parseSelect(select), (error: unknown) => (error as QueryParseError).code === 'PGRST100');
    }
  });

  it('rejects a select with more than MAX_SELECT_NODES items, at any depth', () => {
    const columns = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`).join(',');
    assert.equal(parseSelect(columns(MAX_SELECT_NODES)).length, MAX_SELECT_NODES);
    assert.throws(
      () => parseSelect(columns(MAX_SELECT_NODES + 1)),
      (error: unknown) => {
        const parseError = error as QueryParseError;
        assert.equal(parseError.code, 'PGRST100');
        assert.match(parseError.message, /more than/);
        return true;
      },
    );
    // The count is shared by nested embeds: a child list cannot start over.
    assert.throws(
      () => parseSelect(`a(${columns(MAX_SELECT_NODES)})`),
      (error: unknown) => {
        const parseError = error as QueryParseError;
        assert.equal(parseError.code, 'PGRST100');
        assert.match(parseError.message, /more than/);
        return true;
      },
    );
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

  it('rejects logic groups nested deeper than MAX_LOGIC_DEPTH with PGRST100', () => {
    // `or=(or=(…id.eq.1…))`: the outer `or=` is the first group, so `depth`
    // groups in total.
    const nested = (depth: number) => `or=(${'or=('.repeat(depth - 1)}id.eq.1${')'.repeat(depth - 1)})`;
    // A tree at the limit still parses, and keeps the inner condition.
    const filters = parseFilters(new URLSearchParams(nested(MAX_LOGIC_DEPTH))) as LogicNode;
    let node = filters;
    for (let level = 1; level < MAX_LOGIC_DEPTH; level += 1) node = node.children[0] as LogicNode;
    assert.equal((node.children[0] as { operator: string }).operator, 'eq');
    // One level past the limit, and thousands of levels, are refused before
    // recursing further.
    for (const depth of [MAX_LOGIC_DEPTH + 1, 5000]) {
      assert.throws(
        () => parseFilters(new URLSearchParams(nested(depth))),
        (error: unknown) => {
          const parseError = error as QueryParseError;
          assert.equal(parseError.name, 'QueryParseError');
          assert.equal(parseError.code, 'PGRST100');
          assert.equal(parseError.status, 400);
          assert.match(parseError.message, /nesting is deeper than the limit/);
          return true;
        },
      );
    }
  });

  it('applies the logic depth limit to inline groups and not. groups too', () => {
    // `or=(and=(…))`: the outer `or=(` is the first level, so `depth` groups of
    // nesting are spent by `or=(` plus `depth - 1` inline `and=(`; the same
    // count applies to the negated `not.or=(…)` form.
    const inline = (groups: number) =>
      `or=(${'and=('.repeat(groups - 1)}id.eq.1${')'.repeat(groups - 1)})`;
    const negated = (groups: number) => `${'not.or=('.repeat(groups)}id.eq.1${')'.repeat(groups)}`;
    assert.ok(parseFilters(new URLSearchParams(inline(MAX_LOGIC_DEPTH))));
    assert.ok(parseFilters(new URLSearchParams(negated(MAX_LOGIC_DEPTH))));
    for (const query of [
      inline(MAX_LOGIC_DEPTH + 1),
      negated(MAX_LOGIC_DEPTH + 1),
      inline(5000),
      negated(5000),
    ]) {
      assert.throws(
        () => parseFilters(new URLSearchParams(query)),
        (error: unknown) => (error as QueryParseError).code === 'PGRST100',
      );
    }
  });

  it('rejects a logic tree with more than MAX_LOGIC_TERMS terms with PGRST100', () => {
    const terms = (count: number) =>
      Array.from({ length: count }, (_, index) => `c${index}.eq.${index}`).join(',');
    assert.ok(parseFilters(new URLSearchParams(`or=(${terms(MAX_LOGIC_TERMS)})`)));
    for (const count of [MAX_LOGIC_TERMS + 1, 20000]) {
      assert.throws(
        () => parseFilters(new URLSearchParams(`or=(${terms(count)})`)),
        (error: unknown) => {
          const parseError = error as QueryParseError;
          assert.equal(parseError.code, 'PGRST100');
          assert.match(parseError.message, /more than \d+ terms/);
          // The offending value is not echoed back in the message.
          assert.ok(parseError.message.length < 200);
          return true;
        },
      );
    }
  });

  it('keeps moderate logic nesting working', () => {
    const filters = parseFilters(new URLSearchParams('or=(and=(id.eq.1,or=(name.eq.Ada,not.and=(id.gt.2))),id.eq.9)'));
    assert.equal((filters as LogicNode).operator, 'or');
  });

  it('bounds embeddedParams recursion with PGRST100', () => {
    // `or=(or=(…a.b.eq.1…))` and `or=(not.not.…a.b.eq.1)` are the forms that
    // recurse through `visit`; `depth` counts the groups / not. steps.
    const groups = (depth: number) => `or=(${'or=('.repeat(depth - 1)}a.b.eq.1${')'.repeat(depth - 1)})`;
    const nots = (depth: number) => `or=(${'not.'.repeat(depth)}a.b.eq.1)`;
    // A plain term walks: `embeddedTermParam` reads it as `a` -> `b`/`eq.1`.
    assert.deepEqual(embeddedParams('or=(a.b.eq.1)'), [{ table: 'a', key: 'b', value: 'eq.1', negated: false }]);
    assert.deepEqual(embeddedParams('or=(not.a.b.eq.1)'), [
      { table: 'a', key: 'b', value: 'eq.1', negated: true },
    ]);
    // At the limit the walk still reaches the term; one more level is refused.
    // (The parity of the nested groups decides `negated`, so only the term is
    // asserted here.)
    assert.deepEqual(
      embeddedParams(groups(MAX_LOGIC_DEPTH)).map(({ table, key, value }) => ({ table, key, value })),
      [{ table: 'a', key: 'b', value: 'eq.1' }],
    );
    for (const query of [groups(MAX_LOGIC_DEPTH + 1), groups(5000), nots(MAX_LOGIC_DEPTH + 1), nots(5000)]) {
      assert.throws(
        () => embeddedParams(query),
        (error: unknown) => (error as QueryParseError).code === 'PGRST100',
      );
    }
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
    assert.deepEqual(query.orders[0], {
      column: 'created_at',
      ascending: false,
      nulls: 'last',
      sourceStart: 0,
    });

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
    // `pRequestFilter False ("id", "val")` is
    // `Left (QPError "\"failed to parse filter (val)\" (line 1, column 1)"
    // "unexpected \"v\" expecting \"not\" or operator (eq, gt, ...)")`
    // (`QueryParams.hs:254-255`): only the value is parsed, and the error
    // carries Parsec's own position and message.
    assert.throws(
      () => parseQuery(new URLSearchParams({ bio: 'Analytical' })),
      /"failed to parse filter \(Analytical\)" \(line 1, column 1\)/,
    );
    assert.throws(() => parseQuery(new URLSearchParams({ id: '' })), /"failed to parse filter \(\)"/);
    try {
      parseQuery(new URLSearchParams({ id: '0' }));
      assert.fail('expected a parse error');
    } catch (error) {
      assert.equal((error as QueryParseError).details, 'unexpected "0" expecting "not" or operator (eq, gt, ...)');
    }
  });

  it('ANDs a repeated filter key, like PostgREST qsFilters', () => {
    // `pRequestFilter` parses every pair on its own and the plan builder
    // prepends each filter to the `WHERE` forest (`addFilterToLogicForest`,
    // Plan.hs:1248-1249), so `id=eq.1&id=lt.5` is two conditions.
    const filters = parseQuery(new URLSearchParams('id=eq.1&id=lt.5')).filters as LogicNode;
    assert.equal(filters.kind, 'logic');
    assert.equal(filters.operator, 'and');
    assert.deepEqual(
      filters.children.map((child) => (child as { operator: string; value: unknown }).operator),
      ['eq', 'lt'],
    );
    assert.deepEqual(
      filters.children.map((child) => (child as { operator: string; value: unknown }).value),
      ['1', '5'],
    );
  });

  it('ANDs a repeated not.and / not.or instead of replacing it', () => {
    // `logic = filter (endingIn ["and", "or"] …)` keeps every pair
    // (QueryParams.hs:152-166), so both negated trees apply.
    const filters = parseQuery(
      new URLSearchParams('not.or=(id.eq.1,id.eq.2)&not.or=(id.eq.3,id.eq.4)'),
    ).filters as LogicNode;
    assert.equal(filters.operator, 'and');
    assert.deepEqual(
      filters.children.map((child) => (child as LogicNode).negated),
      [true, true],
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
    // `pOperation` has no such alternative, so the whole negative lookahead
    // fails and Parsec reports the first character (`QueryParams.hs:153`).
    assert.throws(() => parseQuery(new URLSearchParams({ id: 'zz.1' })), /"failed to parse filter \(zz\.1\)"/);
  });

  it('keeps the array / range literal of cs and its siblings whole (F)', () => {
    // `pSimpleOp` reads one literal with `pSingleVal` (QueryParams.hs:692-695),
    // so the braces of `cs.{2}` reach SQL as one operand.
    const parse = (params: Record<string, string>) => {
      const filters = parseQuery(new URLSearchParams(params)).filters as { operator: string; value: string };
      return [filters.operator, filters.value];
    };
    const operators = ['cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj'];
    for (const operator of operators) {
      assert.deepEqual(parse({ arr_data: `${operator}.{1,2}` }), [operator, '{1,2}']);
      assert.deepEqual(parse({ arr_data: `not.${operator}.{1,2}` }), [`not.${operator}`, '{1,2}']);
    }
    // `pIdentifier` accepts spaces, so the literal keeps them too.
    assert.deepEqual(parse({ arr_data: 'cs.{2, 3}' }), ['cs', '{2, 3}']);
  });

  it('reads quoted values of an in list, in a filter or a logic tree (I-3)', () => {    const inValue = (value: string) => {
      const filters = parseQuery(new URLSearchParams({ name: value })).filters as { value: unknown };
      return filters.value;
    };
    assert.deepEqual(inValue('in.("Hebdon, John","Williams, Mary")'), ['Hebdon, John', 'Williams, Mary']);
    assert.deepEqual(inValue('in.("a b","c d")'), ['a b', 'c d']);
    // `pQuotedValue` (QueryParams.hs:733-737) reads any backslash escape back
    // to the character it protects (`pCharsOrSlashed`: `char '\\' *> anyChar`),
    // and an unquoted element keeps its backslashes.
    assert.deepEqual(inValue('in.("Double\\"Quote\\"McGraw\\"")'), ['Double"Quote"McGraw"']);
    assert.deepEqual(inValue('in.("\\\\")'), ['\\']);
    assert.deepEqual(inValue('in.("D\\a\\vid W\\h\\ite")'), ['David White']);
    assert.deepEqual(inValue('in.(D\\a\\vid W\\h\\ite)'), ['D\\a\\vid W\\h\\ite']);
    assert.deepEqual(inValue('not.in.("Hebdon, John")'), ['Hebdon, John']);

    // The quoted value wins over a logic group of the same text
    // (`pOpExpr pLogicSingleVal`, QueryParams.hs:679-683,870).
    const group = parseQuery(new URLSearchParams({ or: '(name.in.("a,b",c),id.eq.1)' })).filters as LogicNode;
    assert.equal(group.children.length, 2);
    const [first, second] = group.children as Array<{ kind: string; operator?: string; value?: unknown }>;
    assert.equal(first!.kind, 'condition');
    assert.equal(first!.operator, 'in');
    assert.deepEqual(first!.value, ['a,b', 'c']);
    assert.equal(second!.operator, 'eq');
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
    assert.throws(() => parseQuery(new URLSearchParams({ id: 'cs(german).{1}' })), /failed to parse filter \(cs\(german\)/);
    assert.throws(() => parseQuery(new URLSearchParams({ id: 'fts().1' })), /failed to parse filter/);
  });

  it('reads limit and offset as ranges, never as parse errors', () => {
    // `QueryParams.hs:196-213`: a value `readMaybe` cannot read is not a range
    // and is ignored, a negative `offset` clamps to the start, and a negative
    // `limit` is the empty range the request layer refuses (`PGRST103`).
    assert.equal(parseQuery(new URLSearchParams({ limit: '-1' })).limit, 0);
    assert.equal(parseQuery(new URLSearchParams({ limit: 'abc' })).limit, undefined);
    // `readMaybe "1.0"` is 1 too, so `?limit=1.0` is the one-row range.
    assert.equal(parseQuery(new URLSearchParams({ limit: '1.0' })).limit, 1);
    assert.equal(parseQuery(new URLSearchParams({ offset: '-4' })).offset, undefined);
    assert.equal(parseQuery(new URLSearchParams({ limit: '2', offset: '3' })).offset, 3);
  });
});

describe('parseOrder / parsePrefer', () => {
  it('parses order modifiers', () => {
    assert.deepEqual(parseOrder('name.asc.nullsfirst'), [
      { column: 'name', ascending: true, nulls: 'first', sourceStart: 0 },
    ]);
  });

  it('reads a nulls keyword with no direction as an ascending term', () => {
    // `ordDir`'s middle alternative is `try pNulls`, so `pNulls` has already
    // consumed the keyword by the time `optionMaybe pNulls` would run
    // (`QueryParams.hs:827-829`): the order is `asc` with that nulls order.
    assert.deepEqual(parseOrder('name.nullsfirst'), [
      { column: 'name', ascending: true, nulls: 'first', sourceStart: 0 },
    ]);
    assert.deepEqual(parseOrder('name.nullslast'), [
      { column: 'name', ascending: true, nulls: 'last', sourceStart: 0 },
    ]);
  });

  it('keeps nulls order on every term of a composed order', () => {
    // `pOrder` separates terms with `,` and reads `nullsfirst` / `nullslast`
    // after the direction (QueryParams.hs:807-833).
    assert.deepEqual(parseOrder('a.asc,b.desc.nullslast'), [
      { column: 'a', ascending: true, sourceStart: 0 },
      { column: 'b', ascending: false, nulls: 'last', sourceStart: 6 },
    ]);
    // `pIdentifier` accepts spaces, so the words may be split. The grammar
    // itself cannot read `a.nulls last` (the direction is one word), so the
    // plain form is read here, after `parseOrder` had its say on the shape.
    assert.deepEqual(parseOrderModifier('nulls last'), 'last');
    // `optionMaybe pNulls <* pEnd <|> pEnd $> Nothing` (QueryParams.hs:813-815)
    // runs after `optionMaybe pOrdDir` whatever it returned, so a nulls keyword
    // with no direction is a term on the unwritten ascending direction — and it
    // is still that term's nulls order, even though `pOrdDir`'s `try pNulls`
    // already consumed it.
    assert.deepEqual(parseOrder('a.nullslast'), [{ column: 'a', ascending: true, nulls: 'last', sourceStart: 0 }]);
    assert.deepEqual(parseOrder('a.nullsfirst'), [{ column: 'a', ascending: true, nulls: 'first', sourceStart: 0 }]);
  });

  it('reports a rejected order value like Megaparsec (400)', () => {
    // `PGRST100` from `mapError` (QueryParams.hs:910-921) around `pOrder`:
    // the message carries `show $ errorPos e`, the details the merged
    // `showErrorMessages` text.
    const rejected = (value: string): { message: string; details: string; status: number } => {
      try {
        parseOrder(value);
      } catch (error) {
        return error as { message: string; details: string; status: number };
      }
      throw new Error(`${value} was accepted`);
    };
    const trailing = rejected('id.asc.nullslasttt');
    assert.equal(trailing.status, 400);
    assert.equal(trailing.message, '"failed to parse order (id.asc.nullslasttt)" (line 1, column 17)');
    // The details are the single-line text PostgREST sends over HTTP, without
    // Megaparsec's `at line …, column …:` suffix (the message has it).
    assert.equal(trailing.details, 'unexpected \'t\' expecting "," or end of input');
    // `id.descc` is the pinned example (QueryParams.hs:773-776): `asc` / `desc`
    // are `try`ed after the consumed `.`, so the second alternative's `desc`
    // matches and the term fails where it ends.
    const trailingDirection = rejected('id.descc');
    assert.equal(trailingDirection.message, '"failed to parse order (id.descc)" (line 1, column 8)');
    assert.equal(trailingDirection.details, 'unexpected \'c\' expecting "," or end of input');
    // `optionMaybe pOrdDir` is followed by `optionMaybe pNulls <* pEnd <|> pEnd`,
    // whatever the direction was: `id.nulsfist` reaches `pEnd` (a nulls keyword
    // that matched the prefix `n` is `ordDir`'s middle `try pNulls` consuming
    // it), so the term fails there.
    const direction = rejected('id.nulsfist');
    assert.equal(direction.details, 'unexpected \'s\' expecting "nullsfirst" or "nullslast"');
  });

  it('parses prefer header', () => {
    const prefer = parsePrefer('return=representation, count=exact, resolution=merge-duplicates');
    assert.equal(prefer.returnRepresentation, true);
    assert.equal(prefer.count, 'exact');
    assert.equal(prefer.resolution, 'merge-duplicates');
  });
});
