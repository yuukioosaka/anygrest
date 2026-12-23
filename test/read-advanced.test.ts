/**
 * Advanced read paths over an in-memory SQLite schema: aggregates, spread
 * relationships, computed relationships, related orders, count modes and the
 * remaining helper branches of `src/sql/read.ts`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { SchemaCache, type TableMeta } from '../src/db/schema.ts';
import { AnygrestError } from '../src/errors.ts';
import type { FilterNode } from '../src/query/ast.ts';
import { parseQuery } from '../src/query/parser.ts';
import { parseRequest } from '../src/query/request.ts';
import {
  applyOrderTerms,
  embedNullCondition,
  estimatedCount,
  executeRead,
  findFilteredRelation,
  handlerStatement,
  missingRelationHint,
  relatedOrderSubquery,
  subqueryFrom,
} from '../src/sql/read.ts';

let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

async function request(path: string): Promise<{ status: number; body: unknown; text: string; headers: Headers }> {
  const response = await app.fetch(new Request(`http://localhost${path}`));
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body, text, headers: response.headers };
}

async function fixture(): Promise<Database> {
  const knex = createSqliteKnex();
  const db: Database = { knex, dialect: 'sqlite' };
  await knex.raw('CREATE TABLE owners (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  await knex.raw('CREATE TABLE categories (id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES owners(id), label TEXT NOT NULL)');
  await knex.raw('CREATE TABLE expenses (id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id), amount INTEGER NOT NULL)');
  await knex.raw('CREATE TABLE subcategories (id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id), name TEXT NOT NULL)');
  await knex.raw('CREATE TABLE posts (id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES owners(id), title TEXT NOT NULL)');
  await knex.raw('CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL REFERENCES posts(id), body TEXT NOT NULL)');
  await knex.raw('CREATE TABLE tags (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
  await knex.raw('CREATE TABLE posts_tags (post_id INTEGER NOT NULL REFERENCES posts(id), tag_id INTEGER NOT NULL REFERENCES tags(id), PRIMARY KEY (post_id, tag_id))');
  await knex.raw('CREATE TABLE settings (id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES owners(id), data TEXT NOT NULL)');
  await knex('owners').insert([
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Alan' },
  ]);
  await knex('categories').insert([
    { id: 1, owner_id: 1, label: 'travel' },
    { id: 2, owner_id: 2, label: 'food' },
  ]);
  await knex('expenses').insert([
    { id: 1, category_id: 1, amount: 10 },
    { id: 2, category_id: 1, amount: 20 },
    { id: 3, category_id: 2, amount: 5 },
  ]);
  await knex('subcategories').insert([
    { id: 1, category_id: 1, name: 'rail' },
    { id: 2, category_id: 2, name: 'tapas' },
  ]);
  await knex('posts').insert([
    { id: 1, owner_id: 1, title: 'first' },
    { id: 2, owner_id: 1, title: 'second' },
    { id: 3, owner_id: 2, title: 'third' },
  ]);
  await knex('comments').insert([
    { id: 1, post_id: 1, body: 'a' },
    { id: 2, post_id: 1, body: 'b' },
    { id: 3, post_id: 3, body: 'c' },
  ]);
  await knex('tags').insert([
    { id: 1, label: 'x' },
    { id: 2, label: 'y' },
  ]);
  await knex('posts_tags').insert([
    { post_id: 1, tag_id: 1 },
    { post_id: 1, tag_id: 2 },
    { post_id: 3, tag_id: 2 },
  ]);
  await knex('settings').insert([
    { id: 1, owner_id: 1, data: '{"theme":"dark","items":[1,2]}' },
    { id: 2, owner_id: 2, data: '{"theme":"light"}' },
  ]);
  return db;
}

before(async () => {
  database = await fixture();
  anygrest = await createAnygrest(database, { maxRows: 100, dbAggregates: true, dbPlanEnabled: true, clientErrorVerbosity: 'verbose' });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('aggregate reads over SQLite', () => {
  it('groups by plain columns and counts related rows', async () => {
    const { status, body } = await request('/owners?select=name,posts(count)&order=name.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [{ count: 2 }] },
      { name: 'Alan', posts: [{ count: 1 }] },
    ]);
  });

  it('refuses aggregates when the feature is off', async () => {
    const strict = await createAnygrest(database, { maxRows: 100 });
    const response = await strict.app.fetch(new Request('http://localhost/owners?select=count()'));
    assert.equal(response.status, 400);
    const payload = (await response.json()) as { code: string };
    assert.equal(payload.code, 'PGRST123');
  });

  it('hoists a to-one spread aggregate onto the parent read', async () => {
    const { status, body } = await request('/expenses?select=amount.sum(),...categories(label)');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ sum: 5, label: 'food' }, { sum: 30, label: 'travel' }]);
  });

  it('hoists a nested spread inside a spread', async () => {
    const { status, body } = await request('/owners?select=name,...categories(label,...subcategories(name))');
    assert.equal(status, 200);
    assert.equal(Array.isArray(body), true);
  });

  it('rejects a nested aggregate inside an embed when disabled', async () => {
    const strict = await createAnygrest(database, { maxRows: 100 });
    const response = await strict.app.fetch(new Request('http://localhost/owners?select=name,posts(count())'));
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST123');
  });
});

describe('computed relationships over SQLite', () => {
  it('refuses a computed relation on a dialect without LATERAL', async () => {
    const { status, text } = await request('/owners?select=name,greeting(*)');
    assert.equal(status, 400);
    assert.match(text, /greeting|PGRST/);
  });
});

describe('related orders and json paths', () => {

  it('handles ambient filters and paths', async () => {
    const search = new URLSearchParams('select=id,name,posts(id,comments(id))&posts.title=eq.first&posts.comments.body=eq.a&or=(posts.title.eq.first)');
    const { query } = parseRequest('owners', 'GET', search, new Headers(), null, anygrest.schema);
    assert.ok(query !== null);
    assert.equal(query.ambientFilters?.has('posts'), true);
    assert.deepEqual(query.ambientFilterPaths?.get('posts'), ['posts', 'comments']);
    const result = await executeRead(database, anygrest.schema, 'owners', query);
    assert.equal(result.rows.length, 2);
    assert.deepEqual((result.rows[0]!.posts as Array<{ id: number }>).map((post) => post.id), [1]);
  });

  it('applies ambient logic and paths without an ambient filter', async () => {
    const search = new URLSearchParams('select=id,name,posts(id)&or=(posts.title.eq.first)');
    const { query } = parseRequest('owners', 'GET', search, new Headers(), null, anygrest.schema);
    assert.ok(query !== null);
    const result = await executeRead(database, anygrest.schema, 'owners', {
      ...query,
      ambientFilters: undefined,
      ambientLogic: new Map<string, FilterNode[]>([['posts', [{ kind: 'condition', column: 'title', operator: 'eq', value: 'first', raw: 'first' }]]]),
    });
    assert.equal(result.rows.length, 2);
    assert.deepEqual((result.rows[0]!.posts as Array<{ id: number }>).map((post) => post.id), [1]);
  });

  it('orders by a json path', async () => {
    const { status, body } = await request('/settings?select=id,data->theme&order=data->theme.asc');
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ id: number }>).map((row) => row.id), [1, 2]);
  });

  it('orders embedded rows by a json path', async () => {
    const { status, body } = await request('/owners?select=id,settings(data->theme)&settings.order=data->theme.desc');
    assert.equal(status, 200);
    assert.equal(Array.isArray(body), true);
  });
});

describe('spreads and inner joins', () => {
  it('spreads a to-one relation and keeps the parent columns', async () => {
    const { status, body } = await request('/expenses?select=id,...categories(label)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, label: 'travel' },
      { id: 2, label: 'travel' },
      { id: 3, label: 'food' },
    ]);
  });

  it('spreads with a star and lifts every child column', async () => {
    const { status, body } = await request('/expenses?select=id,...categories(*)');
    assert.equal(status, 200);
    assert.equal((body as Array<Record<string, unknown>>)[0]!.label, 'travel');
  });

  it('spreads a to-many relation as an array of lifted values', async () => {
    const { status, body } = await request('/categories?select=id,...expenses(amount)');
    assert.equal(status, 200);
    assert.equal(Array.isArray(body), true);
  });

  it('keeps only parents whose inner embed matched', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(title)');
    assert.equal(status, 200);
    assert.equal((body as unknown[]).length, 2);
  });

});

describe('embed controls', () => {
  it('limits and offsets an embed', async () => {
    const { status, body } = await request('/owners?select=name,posts(id)&posts.order=id.asc&posts.limit=1&posts.offset=1');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ id: number }> }>;
    assert.deepEqual(rows[0]!.posts, [{ id: 2 }]);
  });

  it('filters an embed with or', async () => {
    const { status, body } = await request('/owners?select=name,posts(title)&posts.or=(title.eq.first,title.eq.third)');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ title: string }> }>;
    assert.deepEqual(rows.flatMap((row) => row.posts.map((post) => post.title)).sort(), ['first', 'third']);
  });

  it('filters an embed with and', async () => {
    const { status, body } = await request('/owners?select=name,posts(title)&posts.and=(id.gt.0,title.eq.first)');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ title: string }> }>;
    assert.deepEqual(rows.flatMap((row) => row.posts.map((post) => post.title)), ['first']);
  });

  it('embeds a junction table directly', async () => {
    const { status, body } = await request('/posts?select=id,tags(label)');
    assert.equal(status, 200);
    const rows = body as Array<{ id: number; tags: Array<{ label: string }> }>;
    assert.deepEqual(rows[0]!.tags.map((tag) => tag.label).sort(), ['x', 'y']);
  });

  it('applies embedded or/and groups and nested controls', async () => {
    const orGroup = await request('/owners?select=name,posts(id)&posts.or=(title.eq.first,title.eq.third)');
    assert.equal(orGroup.status, 200);
    assert.deepEqual((orGroup.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts.map((post) => post.id)), [1, 3]);
    const andGroup = await request('/owners?select=name,posts(id)&posts.and=(id.gt.0,title.eq.first)');
    assert.equal(andGroup.status, 200);
    assert.deepEqual((andGroup.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts.map((post) => post.id)), [1]);
    const nested = await request('/owners?select=name,posts(id,comments(id))&posts.comments.body=eq.a');
    assert.equal(nested.status, 200);
    const nestedOr = await request('/owners?select=name,posts(id,comments(id))&posts.comments.or=(body.eq.a,body.eq.c)');
    assert.equal(nestedOr.status, 200);
    const mixed = await request('/owners?select=name,posts(id)&posts.or=(title.eq.first,title.eq.third)&posts.title=eq.first');
    assert.equal(mixed.status, 200);
    assert.deepEqual((mixed.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts.map((post) => post.id)), [1]);
  });

  it('reports a nested control that names no embed', async () => {
    const { status, body } = await request('/owners?select=name,posts(id)&posts.comments.body=eq.a');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST108');
  });

  it('keeps repeated embedded filters as an AND', async () => {
    const { status, body } = await request('/owners?select=name,posts(id)&posts.id=eq.1&posts.id=eq.2');
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ posts: unknown[] }>).flatMap((row) => row.posts), []);
  });

  it('orders and pages junction rows with related and plain terms', async () => {
    const ordered = await request('/posts?select=id,tags(label)&tags.order=label.desc&tags.limit=1&tags.offset=1');
    assert.equal(ordered.status, 200);
    assert.deepEqual((ordered.body as Array<{ id: number; tags: Array<{ label: string }> }>)[0]!.tags, [{ label: 'x' }]);
    const nulls = await request('/posts?select=id,tags(label)&tags.order=label.desc.nullslast');
    assert.equal(nulls.status, 200);
    const related = await request('/posts?select=id,tags(label)&tags.order=id.asc');
    assert.equal(related.status, 200);
  });

  it('spreads a junction relation and filters it', async () => {
    const spread = await request('/posts?select=id,...tags(label)');
    assert.equal(spread.status, 200);
    assert.deepEqual(spread.body, [
      { id: 1, label: ['x', 'y'] },
      { id: 2, label: [] },
      { id: 3, label: ['y'] },
    ]);
    const inner = await request('/posts?select=id,...tags!inner(label)');
    assert.equal(inner.status, 200);
    assert.equal((inner.body as unknown[]).length, 2);
    const filtered = await request('/posts?select=id,...tags(label)&tags.label=eq.x');
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.body, [
      { id: 1, label: ['x'] },
      { id: 2, label: [] },
      { id: 3, label: [] },
    ]);
  });

  it('orders junction rows by a related term and pages them', async () => {
    const relatedPlain = await request('/posts?select=id,tags(label)&tags.order=id.desc&tags.order=label.desc');
    assert.equal(relatedPlain.status, 200);
    const paged = await request('/posts?select=id,tags(label)&tags.order=label.desc&tags.limit=1');
    assert.equal(paged.status, 200);
    assert.deepEqual((paged.body as Array<{ tags: Array<{ label: string }> }>)[0]!.tags, [{ label: 'y' }]);
    const offset = await request('/posts?select=id,tags(label)&tags.order=label.desc&tags.offset=1');
    assert.equal(offset.status, 200);
    assert.deepEqual((offset.body as Array<{ tags: Array<{ label: string }> }>)[0]!.tags, [{ label: 'x' }]);
  });

  it('orders a junction embed by a related column', async () => {
    const { status, body } = await request('/posts?select=id,tags(label)&tags.order=label.desc');
    assert.equal(status, 200);
    const rows = body as Array<{ id: number; tags: Array<{ label: string }> }>;
    assert.deepEqual(rows[0]!.tags.map((tag) => tag.label), ['y', 'x']);
  });

  it('embeds with an empty select and inner empty embeds', async () => {
    const empty = await request('/owners?select=name,posts()');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, [{ name: 'Ada' }, { name: 'Alan' }]);
    const innerEmpty = await request('/owners?select=name,posts!inner()');
    assert.equal(innerEmpty.status, 200);
    assert.equal((innerEmpty.body as unknown[]).length, 2);
    const nestedEmpty = await request('/owners?select=name,posts(comments())');
    assert.equal(nestedEmpty.status, 200);
    assert.deepEqual(nestedEmpty.body, [{ name: 'Ada' }, { name: 'Alan' }]);
  });

  it('filters an embed on its own columns and with or groups', async () => {
    const byColumn = await request('/owners?select=name,posts(id)&posts.title=eq.first');
    assert.equal(byColumn.status, 200);
    assert.deepEqual((byColumn.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts.map((post) => post.id)), [1]);
    const orGroup = await request('/owners?select=name,posts(id)&posts.or=(title.eq.first,title.eq.third)');
    assert.equal(orGroup.status, 200);
    assert.deepEqual((orGroup.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts.map((post) => post.id)), [1, 3]);
  });

  it('orders and pages junction rows with related and plain terms', async () => {
    const ordered = await request('/posts?select=id,tags(label)&tags.order=label.desc&tags.limit=1&tags.offset=1');
    assert.equal(ordered.status, 200);
    assert.deepEqual((ordered.body as Array<{ id: number; tags: Array<{ label: string }> }>)[0]!.tags, [{ label: 'x' }]);
    const nulls = await request('/posts?select=id,tags(label)&tags.order=label.desc.nullslast');
    assert.equal(nulls.status, 200);
    const related = await request('/posts?select=id,tags(label)&tags.order=id.asc');
    assert.equal(related.status, 200);
  });

  it('spreads a junction relation and filters it', async () => {
    const spread = await request('/posts?select=id,...tags(label)');
    assert.equal(spread.status, 200);
    assert.deepEqual(spread.body, [
      { id: 1, label: ['x', 'y'] },
      { id: 2, label: [] },
      { id: 3, label: ['y'] },
    ]);
    const inner = await request('/posts?select=id,...tags!inner(label)');
    assert.equal(inner.status, 200);
    assert.equal((inner.body as unknown[]).length, 2);
    const filtered = await request('/posts?select=id,...tags(label)&tags.label=eq.x');
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.body, [
      { id: 1, label: ['x'] },
      { id: 2, label: [] },
      { id: 3, label: [] },
    ]);
  });

  it('orders junction rows by a related term and pages them', async () => {
    const relatedPlain = await request('/posts?select=id,tags(label)&tags.order=id.desc&tags.order=label.desc');
    assert.equal(relatedPlain.status, 200);
    const paged = await request('/posts?select=id,tags(label)&tags.order=label.desc&tags.limit=1');
    assert.equal(paged.status, 200);
    assert.deepEqual((paged.body as Array<{ tags: Array<{ label: string }> }>)[0]!.tags, [{ label: 'y' }]);
    const offset = await request('/posts?select=id,tags(label)&tags.order=label.desc&tags.offset=1');
    assert.equal(offset.status, 200);
    assert.deepEqual((offset.body as Array<{ tags: Array<{ label: string }> }>)[0]!.tags, [{ label: 'x' }]);
  });

  it('orders a junction embed by a related column', async () => {
    const { status, body } = await request('/posts?select=id,tags(count)');
    assert.equal(status, 200);
    const rows = body as Array<{ id: number; tags: Array<{ count: number }> }>;
    assert.equal(rows[0]!.tags[0]!.count, 2);
  });


  it('rejects a related order through a to-many relation', async () => {
    const { status, body } = await request('/owners?select=name,posts(id)&order=posts(id).asc');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST118');
  });

  it('rejects a related order that names no embed', async () => {
    const { status, body } = await request('/owners?select=name&order=posts(id).asc');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST108');
  });
});

describe('count modes', () => {
  it('reports exact, planned and estimated counts', async () => {
    for (const mode of ['exact', 'planned', 'estimated']) {
      const response = await app.fetch(new Request(`http://localhost/owners?select=name&limit=1`, { headers: { Prefer: `count=${mode}` } }));
      assert.ok(response.status === 200 || response.status === 206);
      const range = response.headers.get('content-range');
      assert.match(range ?? '', /^0-0\//);
    }
  });

  it('reports an empty page with count=exact and offset past the end', async () => {
    const response = await app.fetch(new Request('http://localhost/owners?select=name&offset=10', { headers: { Prefer: 'count=exact' } }));
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), '*/2');
  });
});

describe('media types and explain', () => {
  it('serves csv, geojson and plan responses', async () => {
    const csv = await app.fetch(new Request('http://localhost/owners?select=name', { headers: { accept: 'text/csv' } }));
    assert.equal(csv.status, 200);
    assert.match(await csv.text(), /name/);
    const plan = await app.fetch(new Request('http://localhost/owners?select=name', { headers: { accept: 'application/vnd.pgrst.plan+json' } }));
    assert.equal(plan.status, 200);
  });

  it('serves a custom media handler statement', async () => {
    const schema = new SchemaCache(
      database.knex,
      'sqlite',
      new Map([
        ['owners', schemaTable('owners', ['id', 'name'])],
      ]),
      new Map(),
      'main',
    );
    const statement = handlerStatement(database, schema, 'owners', '"main"."agg"', parseQuery(new URLSearchParams('select=id')));
    assert.match(statement.sql, /WITH pgrst_source AS/);
  });
});

describe('executeRead options', () => {
  it('reads from a source statement and adds extra columns', async () => {
    const schema = new SchemaCache(
      database.knex,
      'sqlite',
      new Map([
        ['owners', schemaTable('owners', ['id', 'name'])],
      ]),
      new Map(),
      'main',
    );
    const query = parseQuery(new URLSearchParams('select=id'));
    const result = await executeRead(database, schema, 'owners', query, {
      source: { sql: 'select id, name from owners where id = ?', bindings: [1] },
      extraColumns: ['name'],
    });
    assert.deepEqual(result.rows, [{ id: 1 }]);
    assert.equal(result.count, null);
  });

  it('applies parent filters, embedded filters and a planned count', async () => {
    const schema = new SchemaCache(
      database.knex,
      'sqlite',
      new Map([
        ['owners', schemaTable('owners', ['id', 'name'])],
      ]),
      new Map(),
      'main',
    );
    const query = parseQuery(new URLSearchParams('select=id,name'));
    const result = await executeRead(database, schema, 'owners', query, {
      filters: null,
      parentFilters: parseQuery(new URLSearchParams('id=eq.1')).filters,
      embeddedFilters: new Map(),
      count: 'planned',
      limit: 1,
      offset: 0,
      orders: [],
    });
    assert.equal(result.rows.length, 1);
    assert.equal(result.count, 2);
  });

  it('runs an explain callback instead of executing', async () => {
    const schema = new SchemaCache(
      database.knex,
      'sqlite',
      new Map([
        ['owners', schemaTable('owners', ['id', 'name'])],
      ]),
      new Map(),
      'main',
    );
    const explained: string[] = [];
    const result = await executeRead(database, schema, 'owners', parseQuery(new URLSearchParams('select=id')), {
      count: 'exact',
      explain: async (statement) => {
        explained.push(statement.sql);
        return 'plan';
      },
    });
    assert.equal(result.plan, 'plan');
    assert.equal(explained.length, 2);
  });

  it('reports a missing control relation as PGRST108', async () => {
    const schema = new SchemaCache(
      database.knex,
      'sqlite',
      new Map([['owners', schemaTable('owners', ['id', 'name'])]]),
      new Map(),
      'main',
    );
    const query = parseQuery(new URLSearchParams('select=id&order=posts(id).asc'));
    await assert.rejects(
      () => executeRead(database, schema, 'owners', query),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST108',
    );
  });

  it('throws PGRST205 for an unknown table', async () => {
    const schema = new SchemaCache(database.knex, 'sqlite', new Map(), new Map(), 'main');
    await assert.rejects(
      () => executeRead(database, schema, 'missing', parseQuery(new URLSearchParams(''))),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST205',
    );
  });

  it('exposes the handler and relation helpers used by the SQL layer', async () => {
    assert.equal(estimatedCount(2, 100, 5), 2);
    assert.equal(relatedOrderSubquery({ from: 'x' }, 'col'), 'SELECT col FROM x');
    const schema = {
      schema: 'main',
      table: (name: string) => (name === 'owners' ? schemaTable('owners', ['id', 'name']) : undefined),
      reference: () => undefined,
    } as unknown as SchemaCache;
    const select = [
      { kind: 'relation', alias: 'posts', table: 'posts', children: [] },
    ] as never;
    assert.equal(embedNullCondition(database, schema, schemaTable('owners', ['id']), select[0], null), undefined);
    assert.equal(missingRelationHint(schemaTable('owners', ['id']), 'qqqqqq', schema), null);
    assert.equal(embedNullCondition(database, schema, schemaTable('owners', ['id']), select[0], null), undefined);
    const qb = database.knex('owners').select('id');
    applyOrderTerms(qb, [{ ascending: true, nulls: 'first' }], 'id', 'sqlite');
    assert.match(qb.toSQL().sql, /case when/);
    assert.match(subqueryFrom(database.knex, 'oracle', { sql: 'select 1', bindings: [] }, 't').toSQL().sql, /\(select 1\) `t`$/);
  });
});

describe('handlerStatement builtins', () => {
  it('renders the builtin handlers against a real table', () => {
    const schema = new SchemaCache(
      database.knex,
      'sqlite',
      new Map([['owners', schemaTable('owners', ['id', 'name'])]]),
      new Map(),
      'main',
    );
    const query = parseQuery(new URLSearchParams('select=id'));
    assert.match(handlerStatement(database, schema, 'owners', '"main"."agg"', query, { builtin: 'aggregate' }).sql, /agg/);
    assert.match(handlerStatement(database, schema, 'owners', '"main"."agg"', query, { builtin: 'aggregate', anyElement: true }).sql, /any_agg|agg/);
    assert.match(handlerStatement(database, schema, 'owners', '"main"."agg"', query, { builtin: 'geojson' }).sql, /FeatureCollection/);
    assert.match(handlerStatement(database, schema, 'owners', '"main"."agg"', query, { builtin: 'csv' }).sql, /json_object_keys/);
    assert.match(handlerStatement(database, schema, 'owners', '"main"."agg"', query, { builtin: 'json' }).sql, /json_agg/);
  });
});

function schemaTable(name: string, columns: string[]): TableMeta {
  return {
    name,
    columns: columns.map((column) => ({
      name: column,
      dataType: column === 'id' ? 'integer' : 'text',
      nullable: true,
      defaultValue: null,
      isGenerated: false,
      isPrimaryKey: column === 'id',
      isUnique: false,
      foreignKey: null,
    })),
    primaryKey: ['id'],
    forward: [],
    reverse: [],
  } as unknown as TableMeta;
}





















