import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Knex } from 'knex';
import { SchemaCache, introspectSchema } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { AnygrestError } from '../src/errors.ts';
import type { FilterNode, QueryAST } from '../src/query/ast.ts';
import { applyHookFilters } from '../src/query/hook-filters.ts';

/** The demo blog schema (`users`, `posts`, `comments`) as a SQLite schema cache. */
async function demo(): Promise<{ knex: Knex; schema: SchemaCache }> {
  const knex = createSqliteKnex();
  await seedDemo(knex);
  const schema = await introspectSchema(knex, 'sqlite', {});
  return { knex, schema };
}

function postsQuery(filters: FilterNode | null = null): QueryAST {
  return { table: 'posts', filters } as unknown as QueryAST;
}

describe('applyHookFilters', () => {
  let knex: Knex;
  let schema: SchemaCache;

  before(async () => {
    ({ knex, schema } = await demo());
  });

  after(async () => {
    await knex.destroy();
  });

  it('leaves the query untouched when the hook adds no filters', () => {
    for (const added of [undefined, []]) {
      const query = postsQuery();
      applyHookFilters(query, added, schema);
      assert.equal(query.filters, null);
    }
  });

  it('skips a hook entry that is not a filter of the table', () => {
    const query = postsQuery();
    applyHookFilters(query, [{ column: 'select', value: 'eq.x' }], schema);
    assert.equal(query.filters, null);
  });

  it('ANDs a single hook filter onto the query', () => {
    const query = postsQuery();
    applyHookFilters(query, [{ column: 'id', value: 'eq.1' }], schema);
    assert.deepEqual(query.filters, { kind: 'condition', column: 'id', operator: 'eq', value: '1', raw: '1' });
  });

  it("ANDs several hook filters onto the query's own filters", () => {
    const own: FilterNode = { kind: 'condition', column: 'published', operator: 'is', value: true, raw: 'true' };
    const query = postsQuery(own);
    applyHookFilters(
      query,
      [
        { column: 'id', value: 'gt.1' },
        { column: 'title', value: 'eq.Notes on SQL' },
      ],
      schema,
    );
    const node = query.filters;
    assert.equal(node?.kind, 'logic');
    assert.equal(node?.kind === 'logic' && node.operator, 'and');
    assert.equal(node?.kind === 'logic' && node.children.length, 3);
    assert.deepEqual(node?.kind === 'logic' && node.children[0], own);
  });

  it('moves a JSON path from the key onto the condition', () => {
    const query = postsQuery();
    applyHookFilters(query, [{ column: 'title->>a', value: 'eq.x' }], schema);
    const node = query.filters;
    assert.equal(node?.kind, 'condition');
    assert.equal(node?.kind === 'condition' && node.column, 'title');
    assert.deepEqual(node?.kind === 'condition' && node.jsonPath, {
      operations: [{ kind: 'text', operand: { key: 'a', index: false } }],
    });
  });

  it('moves a cast from the key onto the condition', () => {
    const query = postsQuery();
    applyHookFilters(query, [{ column: 'id::text', value: 'eq.1' }], schema);
    const node = query.filters;
    assert.equal(node?.kind, 'condition');
    assert.equal(node?.kind === 'condition' && node.column, 'id');
    assert.equal(node?.kind === 'condition' && node.cast, 'text');
  });

  it('keeps the logic groups a hook filter writes', () => {
    const query = postsQuery();
    applyHookFilters(query, [{ column: 'or', value: '(id.eq.1,id.eq.2)' }], schema);
    const node = query.filters;
    assert.equal(node?.kind, 'logic');
    assert.equal(node?.kind === 'logic' && node.operator, 'or');
    assert.equal(node?.kind === 'logic' && node.negated, false);
    assert.equal(node?.kind === 'logic' && node.children.length, 2);

    const negated = postsQuery();
    applyHookFilters(negated, [{ column: 'not.or', value: '(id.eq.1,id.eq.2)' }], schema);
    assert.equal(negated.filters?.kind === 'logic' && negated.filters.negated, true);
  });

  it('refuses a hook filter that tests an embedded resource as a whole', () => {
    assert.throws(
      () => applyHookFilters(postsQuery(), [{ column: 'comments', value: 'is.null' }], schema),
      (error: unknown) => {
        assert.ok(error instanceof AnygrestError);
        assert.equal(error.status, 400);
        assert.equal(error.code, 'PGRST100');
        assert.match(error.message, /embedded resource, not a column/);
        return true;
      },
    );
  });

  it('validates a dotted hook filter against the embed it names', () => {
    for (const column of ['comments.body', 'comments.id', 'users.name']) {
      const query = postsQuery();
      applyHookFilters(query, [{ column, value: 'is.null' }], schema);
      assert.equal(query.filters?.kind, 'condition');
      assert.equal(query.filters?.kind === 'condition' && query.filters.column, column);
    }
    assert.throws(
      () => applyHookFilters(postsQuery(), [{ column: 'comments.nope', value: 'eq.1' }], schema),
      (error: unknown) => {
        assert.equal((error as { status: number }).status, 400);
        assert.equal((error as { code: string }).code, 'PGRST204');
        assert.equal((error as Error).message, "Could not find the 'nope' column of 'comments' in the schema cache");
        return true;
      },
    );
  });

  it('refuses a hook filter naming a column the table lacks', () => {
    assert.throws(
      () => applyHookFilters(postsQuery(), [{ column: 'nope', value: 'eq.1' }], schema),
      (error: unknown) => {
        assert.equal((error as { status: number }).status, 400);
        assert.equal((error as { code: string }).code, 'PGRST204');
        assert.equal((error as Error).message, "Could not find the 'nope' column of 'posts' in the schema cache");
        return true;
      },
    );
  });
});

describe('applyHookFilters edge branches', () => {
  let knex: Knex;
  let schema: SchemaCache;
  before(async () => { ({ knex, schema } = await demo()); });
  after(async () => { await knex.destroy(); });

  it('keeps a resolved logic group with a condition and a negated group', () => {
    const query = postsQuery();
    applyHookFilters(query, [{ column: 'or', value: '(id.eq.1,not.and(id.gt.0,id.lt.5))' }], schema);
    const node = query.filters;
    assert.equal(node?.kind, 'logic');
    const children = node?.kind === 'logic' ? node.children : [];
    assert.equal(children.length, 2);
    assert.equal(children[1]?.kind, 'logic');
    assert.equal(children[1]?.kind === 'logic' && children[1].negated, true);
  });

  it('refuses a whole-embed null test nested in a logic group', () => {
    assert.throws(
      () => applyHookFilters(postsQuery(), [{ column: 'and', value: '(id.eq.1,comments.is.null)' }], schema),
      (error: unknown) => (error as { code: string }).code === 'PGRST204',
    );
    assert.throws(
      () => applyHookFilters(postsQuery(), [{ column: 'not.or', value: '(comments.is.null)' }], schema),
      (error: unknown) => (error as { code: string }).code === 'PGRST204',
    );
  });

  it('skips the whole-embed check for a dotted key that looks like an embed', () => {
    const query = postsQuery();
    applyHookFilters(query, [{ column: 'comments.body', value: 'is.null' }], schema);
    assert.equal(query.filters?.kind, 'condition');
  });

  it('leaves a filter with an explicit jsonPath or cast untouched', () => {
    const castNode: FilterNode = { kind: 'condition', column: 'id', operator: 'eq', value: '1', raw: '1', cast: 'text' };
    const castQuery = postsQuery(castNode);
    applyHookFilters(castQuery, [{ column: 'id', value: 'eq.1' }], schema);
    assert.equal(castQuery.filters?.kind, 'logic');
    const node: FilterNode = {
      kind: 'condition',
      column: 'title',
      operator: 'eq',
      value: 'x',
      raw: 'x',
      jsonPath: { operations: [{ kind: 'text', operand: { key: 'a', index: false } }] },
    };
    const query = postsQuery(node);
    applyHookFilters(query, [{ column: 'id', value: 'eq.1' }], schema);
    assert.equal(query.filters?.kind, 'logic');
    const parsedWithPath: FilterNode = { kind: 'condition', column: 'title', operator: 'eq', value: 'x', raw: 'x', jsonPath: { operations: [{ kind: 'text', operand: { key: 'a', index: false } }] }, cast: 'text' };
    const withPath = postsQuery(parsedWithPath);
    applyHookFilters(withPath, [{ column: 'id', value: 'eq.1' }], schema);
    assert.equal(withPath.filters?.kind, 'logic');
  });
});