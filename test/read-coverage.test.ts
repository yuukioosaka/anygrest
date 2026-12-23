/**
 * Coverage for the remaining branches of `src/sql/read.ts`: SQLite reads over
 * an in-memory schema, helper units over synthetic metadata, and fake-engine
 * runs for the PostgreSQL-only SQL paths (computed relationships, planner
 * counts, engine-specific query shapes).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { SchemaCache, type ComputedRelationMeta, type RelationMeta, type TableMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { AnygrestError } from '../src/errors.ts';
import { parseFilters, parseQuery, parseSelect } from '../src/query/parser.ts';
import { parseRequest } from '../src/query/request.ts';
import { fakeDatabase, tableOf, column } from './fake-knex.ts';
import {
  computedColumnAlias,
  computedEmbed,
  embedNullCondition,
  executeRead,
  foldComputedJoin,
  handlerStatement,
  missingRelationHint,
  type ComputedJoin,
} from '../src/sql/read.ts';

let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

async function request(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown; text: string }> {
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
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

const query = (text: string) => parseQuery(new URLSearchParams(text));

function col(name: string, dataType = 'text'): TableMeta['columns'][number] {
  return column(name, { dataType });
}

function rel(
  over: Partial<RelationMeta> & Pick<RelationMeta, 'sourceTable' | 'targetTable' | 'sourceColumn' | 'targetColumn'>,
): RelationMeta {
  return {
    cardinality: 'many',
    columns: [{ column: over.sourceColumn, foreignColumn: over.targetColumn }],
    ...over,
  } as RelationMeta;
}

function table(name: string, columns: string[], extra: Partial<TableMeta> = {}): TableMeta {
  return {
    name,
    kind: 'table',
    columns: columns.map((entry) => col(entry)),
    primaryKey: [columns[0] ?? 'id'],
    forward: [],
    reverse: [],
    ...extra,
  } as unknown as TableMeta;
}

function computedSchema(): SchemaCache {
  const users = table('users', ['id', 'name'], { primaryKey: ['id'] });
  const computed: ComputedRelationMeta = {
    function: 'public.greeting',
    sourceTable: 'users',
    targetTable: 'greeting',
    single: true,
  };
  const result = table('greeting', ['id', 'text']);
  const cache = new SchemaCache(
    null,
    'postgres',
    new Map([
      ['users', users],
      ['greeting', result],
    ]),
    new Map(),
    'public',
  );
  cache.addComputedRelation(computed);
  return cache;
}

describe('spread filters over SQLite', () => {
  it('spreads a to-many embed nested inside an embed', async () => {
    const { status, body } = await request('/owners?select=name,posts(title,...comments(body))');
    assert.equal(status, 200);
    const rows = body as Array<{ name: string; posts: Array<{ title: string; body?: string[] }> }>;
    assert.equal(rows[0]!.posts[0]!.title, 'first');
    assert.equal(Array.isArray(rows[0]!.posts[0]!.body), true);
  });

});

describe('embeds over SQLite', () => {
  it('filters an embed with a nested embed filter path', async () => {
    const { status, body } = await request('/owners?select=name,posts(id,comments(id))&posts.comments.body=eq.a');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ comments: Array<{ id: number }> }> }>;
    assert.deepEqual(rows.flatMap((row) => row.posts.flatMap((post) => post.comments.map((c) => c.id))), [1]);
  });

  it('refuses a nested filter naming a relation the embed does not have', async () => {
    const { status, body } = await request('/owners?select=name,posts(id)&posts.nope.body=eq.a');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST108');
  });

  it('reads an embed whose control has no filter groups', async () => {
    const { status } = await request('/owners?select=name,posts(id)&posts.order=id.asc');
    assert.equal(status, 200);
  });

  it('applies an embed filter written as a plain key without a control', async () => {
    const { status, body } = await request('/owners?select=name,posts(title)&posts.title=eq.first');
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ posts: Array<{ title: string }> }>).flatMap((row) => row.posts), [{ title: 'first' }]);
  });

  it('reads an empty embed with a column and an empty nested embed', async () => {
    const { status, body } = await request('/owners?select=name,posts(comments())');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada' }, { name: 'Alan' }]);
  });

  it('keeps parents through an empty inner embed whose nested inner embed matches', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.body=eq.a');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada', posts: [{ comments: [{ id: 1 }] }] }]);
  });

  it('drops parents through an empty inner embed whose nested inner embed misses', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.body=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a nested inner embed by its own key', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.id=eq.2');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a nested inner embed by the nested key', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.id=eq.3');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Alan', posts: [{ comments: [{ id: 3 }] }] }]);
  });

  it('filters an embed with a logic group', async () => {
    const { status, body } = await request('/categories?select=label,expenses(amount)&expenses.or=(amount.gt.10)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [{ amount: 20 }] },
      { label: 'food', expenses: [] },
    ]);
  });

  it('filters an embed with a negated filter', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.label=not.eq.travel');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [{ label: 'food' }] },
    ]);
  });

  it('filters an embed with a like pattern', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.label=like.tr%');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by a foreign key that matches nothing', async () => {
    const { status, body } = await request('/categories?select=label,expenses(amount)&expenses.category_id=eq.99');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [] },
      { label: 'food', expenses: [] },
    ]);
  });

  it('filters an embed with a like pattern that misses', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.label=like.zz%');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed with a negated filter that keeps all rows', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.label=not.eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [{ label: 'food' }] },
    ]);
  });

  it('filters an embed by a logic group that matches', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.or=(owner_id.eq.1)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by a logic group that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.or=(owner_id.eq.99)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by a plain column that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.id=eq.99');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by a plain column that matches', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.id=eq.1');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by a numeric range that matches', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=lt.99');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [{ label: 'food' }] },
    ]);
  });

  it('filters an embed by a numeric range that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=lt.1');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by an in list that matches', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=in.(1,2)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [{ label: 'food' }] },
    ]);
  });

  it('filters an embed by an in list that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=in.(99)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by an ilike pattern that matches', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.label=ilike.%tra%');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by an ilike pattern that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.label=ilike.%zz%');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by a column that never matches alongside one that does', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=eq.1&categories.label=eq.food');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by a column that matches alongside one that does', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=eq.2&categories.label=eq.food');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [{ label: 'food' }] },
    ]);
  });

  it('filters an embed by its own null foreign key', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=is.null');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [] },
      { name: 'Alan', categories: [] },
    ]);
  });

  it('filters an embed by its own non-null foreign key', async () => {
    const { status, body } = await request('/owners?select=name,categories(label)&categories.owner_id=not.is.null');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', categories: [{ label: 'travel' }] },
      { name: 'Alan', categories: [{ label: 'food' }] },
    ]);
  });

  it('reports a key-named embed that matches more than one relationship', async () => {
    const { status, body } = await request('/owners?select=name,categories!owner_id(label)');
    assert.equal(status, 400);
    const error = body as { code: string; hint: string | null };
    assert.equal(error.code, 'PGRST200');
    assert.equal(error.hint, "More than one relationship matches the hint 'owner_id' for 'owners'");
  });

  it('reports a missing relation with its details', async () => {
    const { status, body } = await request('/owners?select=name,zzzzzz(title)');
    assert.equal(status, 400);
    const error = body as { code: string; details: string; hint: string | null };
    assert.equal(error.code, 'PGRST200');
    assert.equal(
      error.details,
      "Searched for a foreign key relationship between 'owners' and 'zzzzzz' in the schema 'public', but no matches were found.",
    );
    assert.equal(error.hint, null);
  });

  it('reports a missing relation with a hint when the name is close', async () => {
    const { status, body } = await request('/owners?select=name,catgories(label)');
    assert.equal(status, 400);
    const error = body as { code: string; details: string; hint: string | null };
    assert.equal(error.code, 'PGRST200');
    assert.equal(error.hint, "Perhaps you meant 'categories' instead of 'catgories'.");
  });

  it('reports a missing relation with the written hint in its details', async () => {
    const { status, body } = await request('/owners?select=name,categories!zz(label)');
    assert.equal(status, 400);
    const error = body as { code: string; details: string; hint: string | null };
    assert.equal(error.code, 'PGRST200');
    assert.equal(
      error.details,
      "Searched for a foreign key relationship between 'owners' and 'categories' using the hint 'zz' in the schema 'public', but no matches were found.",
    );
    assert.equal(error.hint, null);
  });

  it('filters a nested inner embed with a logic group', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.or=(body.eq.a)');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada', posts: [{ comments: [{ id: 1 }] }] }]);
  });

  it('filters a nested inner embed with a negated filter', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.body=not.eq.a');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [{ comments: [{ id: 2 }] }] },
      { name: 'Alan', posts: [{ comments: [{ id: 3 }] }] },
    ]);
  });

  it('filters a nested inner embed with a like pattern that misses', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.body=like.zz%');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a nested inner embed by a parent column that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.title=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a nested inner embed by a parent column that matches', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.title=eq.first');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada', posts: [{ comments: [{ id: 1 }, { id: 2 }] }] }]);
  });

  it('filters a nested inner embed by its parent key with a negation', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.id=not.eq.1');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Alan', posts: [{ comments: [{ id: 3 }] }] }]);
  });

  it('filters a nested inner embed by the parent foreign key that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.owner_id=eq.99');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a nested inner embed by the parent foreign key that matches', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.owner_id=eq.2');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Alan', posts: [{ comments: [{ id: 3 }] }] }]);
  });

  it('filters a nested inner embed by the nested key that matches nothing', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.id=eq.99');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a nested inner embed by a nested logic group that misses', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.or=(body.eq.zz)');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a nested inner embed by a negated nested filter that keeps all rows', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner(id))&posts.comments.body=not.eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [{ comments: [{ id: 1 }, { id: 2 }] }] },
      { name: 'Alan', posts: [{ comments: [{ id: 3 }] }] },
    ]);
  });

  it('filters a non-empty inner embed by a nested key that misses', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(id,comments!inner(id))&posts.comments.id=eq.99');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('filters a non-empty inner embed by a nested key that matches', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(id,comments!inner(id))&posts.comments.id=eq.1');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada', posts: [{ id: 1, comments: [{ id: 1 }] }] }]);
  });

  it('filters an inner embed with a column filter', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(title)&posts.title=eq.first');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada', posts: [{ title: 'first' }] }]);
  });

  it('filters a spread through the junction with an inner join', async () => {
    const { status, body } = await request('/posts?select=id,...tags!inner(label)');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1, label: ['x', 'y'] }, { id: 3, label: ['y'] }]);
  });

  it('keeps a parent when an empty inner embed below it matches', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner())&posts.title=eq.first');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada' }]);
  });

  it('drops a parent when no empty inner embed below it matches', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner())&posts.title=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('keeps a parent through an empty inner embed whose own filter matches', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner())&posts.comments.body=eq.a');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada' }]);
  });

  it('drops a parent through an empty inner embed whose own filter misses', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner())&posts.comments.body=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('keeps a parent through an empty inner embed filtered by the parent key', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(comments!inner())&posts.owner_id=eq.1');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada' }]);
  });

  it('keeps a parent when a non-empty inner embed below it matches', async () => {
    const { status, body } = await request('/owners?select=name,posts(id,comments!inner(id))&posts.comments.body=eq.a');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [{ id: 1, comments: [{ id: 1 }] }] },
      { name: 'Alan', posts: [] },
    ]);
  });

  it('drops the child rows when a non-empty inner embed below them misses', async () => {
    const { status, body } = await request('/owners?select=name,posts(id,comments!inner(id))&posts.comments.body=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [] },
      { name: 'Alan', posts: [] },
    ]);
  });

  it('narrows parents through a non-empty inner embed below an empty inner one', async () => {
    const { status, body } = await request('/owners?select=name,posts(id,comments!inner())&posts.title=eq.second');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [] },
      { name: 'Alan', posts: [] },
    ]);
  });

  it('filters an inner embed with a negated column filter', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner(id)&posts.title=not.eq.first');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [{ id: 2 }] },
      { name: 'Alan', posts: [{ id: 3 }] },
    ]);
  });

  it('filters an embed on a null column', async () => {
    const { status, body } = await request('/owners?select=name,posts(id)&posts.title=is.null');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [] },
      { name: 'Alan', posts: [] },
    ]);
  });

  it('filters an embed on a non-null column', async () => {
    const { status, body } = await request('/owners?select=name,posts(id)&posts.title=not.is.null');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Ada', posts: [{ id: 1 }, { id: 2 }] },
      { name: 'Alan', posts: [{ id: 3 }] },
    ]);
  });

  it('counts an embed with a filter that matches nothing', async () => {
    const { status, body } = await request('/categories?select=label,expenses(count)&expenses.amount=gt.100');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [{ count: 0 }] },
      { label: 'food', expenses: [{ count: 0 }] },
    ]);
  });

  it('counts an embed with a filter that matches one row', async () => {
    const { status, body } = await request('/categories?select=label,expenses(count)&expenses.amount=gt.10');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [{ count: 1 }] },
      { label: 'food', expenses: [{ count: 0 }] },
    ]);
  });

  it('counts an embed beside a spread to-many embed', async () => {
    const { status, body } = await request('/categories?select=label,expenses(count),...subcategories(name)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [{ count: 2 }], name: ['rail'] },
      { label: 'food', expenses: [{ count: 1 }], name: ['tapas'] },
    ]);
  });

  it('spreads a to-many embed beside its own spread', async () => {
    const { status, body } = await request('/categories?select=label,expenses(amount),...expenses(amount)&expenses.order=amount.desc&expenses.limit=1');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [{ amount: 20 }], amount: [20] },
      { label: 'food', expenses: [{ amount: 5 }], amount: [5] },
    ]);
  });

  it('drops a count embed beside an unfiltered spread of the same relation', async () => {
    const { status, body } = await request('/categories?select=label,expenses(count),...expenses(amount)&expenses.amount=gt.100');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [{ count: 0 }], amount: [] },
      { label: 'food', expenses: [{ count: 0 }], amount: [] },
    ]);
  });

  it('keeps a count embed beside a spread filtered to nothing', async () => {
    const { status, body } = await request('/categories?select=label,expenses(count),...expenses(amount)&expenses.amount=gt.10');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { label: 'travel', expenses: [{ count: 1 }], amount: [20] },
      { label: 'food', expenses: [{ count: 0 }], amount: [] },
    ]);
  });

  it('reads an empty junction embed filtered to nothing', async () => {
    const { status, body } = await request('/posts?select=id,tags(label)&tags.label=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, tags: [] },
      { id: 2, tags: [] },
      { id: 3, tags: [] },
    ]);
  });

  it('drops rows whose inner junction embed is filtered to nothing', async () => {
    const { status, body } = await request('/posts?select=id,tags!inner(label)&tags.label=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('spreads a junction embed filtered to nothing', async () => {
    const { status, body } = await request('/posts?select=id,...tags(label)&tags.label=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, label: [] },
      { id: 2, label: [] },
      { id: 3, label: [] },
    ]);
  });

  it('spreads every column of a junction embed', async () => {
    const { status, body } = await request('/posts?select=id,...tags(*)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: [1, 2], label: ['x', 'y'] },
      { id: [], label: [] },
      { id: [2], label: ['y'] },
    ]);
  });

  it('embeds every column of a junction relation', async () => {
    const { status, body } = await request('/posts?select=id,tags(*)');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, tags: [{ id: 1, label: 'x' }, { id: 2, label: 'y' }] },
      { id: 2, tags: [] },
      { id: 3, tags: [{ id: 2, label: 'y' }] },
    ]);
  });

  it('reads a junction embed with no columns', async () => {
    const { status, body } = await request('/posts?select=id,tags()');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('keeps a parent through an empty inner embed filtered to nothing', async () => {
    const { status, body } = await request('/owners?select=name,posts!inner()&posts.title=eq.zz');
    assert.equal(status, 200);
    assert.deepEqual(body, []);
  });

  it('embeds a one-to-one relation through a unique key', async () => {
    const knex = createSqliteKnex();
    await knex.raw('CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT)');
    await knex.raw('CREATE TABLE passports (id INTEGER PRIMARY KEY, person_id INTEGER UNIQUE REFERENCES people(id), code TEXT)');
    await knex('people').insert([{ id: 1, name: 'Ada' }]);
    await knex('passports').insert([{ id: 1, person_id: 1, code: 'P1' }]);
    const db: Database = { knex, dialect: 'sqlite' };
    const engine = await createAnygrest(db, { maxRows: 100 });
    const response = await engine.app.fetch(new Request('http://localhost/people?select=name,passports(code)'));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ name: 'Ada', passports: { code: 'P1' } }]);
    await knex.destroy();
  });

  it('embeds a composite many-to-many pair', async () => {
    const knex = createSqliteKnex();
    await knex.raw('CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT)');
    await knex.raw('CREATE TABLE tasks (id INTEGER PRIMARY KEY, name TEXT)');
    await knex.raw(
      'CREATE TABLE project_tasks (project_id INTEGER NOT NULL REFERENCES projects(id), task_id INTEGER NOT NULL REFERENCES tasks(id), PRIMARY KEY (project_id, task_id))',
    );
    await knex('projects').insert([{ id: 1, name: 'p' }]);
    await knex('tasks').insert([{ id: 1, name: 't1' }, { id: 2, name: 't2' }]);
    await knex('project_tasks').insert([{ project_id: 1, task_id: 1 }, { project_id: 1, task_id: 2 }]);
    const db: Database = { knex, dialect: 'sqlite' };
    const engine = await createAnygrest(db, { maxRows: 100 });
    const response = await engine.app.fetch(new Request('http://localhost/projects?select=name,tasks(name)&tasks.order=name.desc'));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ name: 'p', tasks: [{ name: 't2' }, { name: 't1' }] }]);
    await knex.destroy();
  });
});

describe('JSON path orders over SQLite', () => {
  it('orders by a json path with nulls first and last', async () => {
    const first = await request('/settings?select=id,data->theme&order=data->theme.asc.nullsfirst');
    assert.equal(first.status, 200);
    const last = await request('/settings?select=id,data->theme&order=data->theme.desc.nullslast');
    assert.equal(last.status, 200);
    assert.equal(Array.isArray(first.body), true);
  });

  it('orders an embed by a json path with a nulls modifier', async () => {
    const { status } = await request('/owners?select=id,settings(data->theme)&settings.order=data->theme.asc.nullslast');
    assert.equal(status, 200);
  });

  it('orders by a json path with a qualifier inside a spread', async () => {
    const { status } = await request('/expenses?select=amount,...categories(label)&order=id.asc&id=gt.0');
    assert.equal(status, 200);
  });

  it('orders a junction embed by a plain column with nulls first and last', async () => {
    const first = await request('/posts?select=id,tags(label)&tags.order=label.asc.nullsfirst');
    assert.equal(first.status, 200);
    const last = await request('/posts?select=id,tags(label)&tags.order=label.desc.nullslast');
    assert.equal(last.status, 200);
  });
});

describe('error paths over SQLite', () => {
  it('refuses an aggregate in a nested embed when aggregates are off', async () => {
    const strict = await createAnygrest(database, { maxRows: 100 });
    const response = await strict.app.fetch(new Request('http://localhost/owners?select=name,posts(comments(count))'));
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST123');
  });

  it('refuses an aggregate inside a to-one spread when aggregates are off', async () => {
    const strict = await createAnygrest(database, { maxRows: 100 });
    const response = await strict.app.fetch(new Request('http://localhost/expenses?select=...categories(expenses(count))'));
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST123');
  });

  it('refuses a nested aggregate inside a junction embed when aggregates are off', async () => {
    const strict = await createAnygrest(database, { maxRows: 100 });
    const response = await strict.app.fetch(new Request('http://localhost/posts?select=id,tags(count)'));
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST123');
  });
});

describe('pure helpers', () => {
  it('reads a junction embed ordered by a related column with an offset and limit', async () => {
    const { status, body } = await request('/posts?select=id,tags(label)&tags.order=label.asc&tags.limit=1&tags.offset=1');
    assert.equal(status, 200);
    const rows = body as Array<{ id: number; tags: Array<{ label: string }> }>;
    assert.deepEqual(rows[0]!.tags, [{ label: 'y' }]);
  });
});

describe('computed relationships over a fake PostgreSQL engine', () => {
  it('renders the lateral call and folds its rows for a to-one embed', () => {
    const schema = computedSchema();
    const join = computedEmbed(schema, schema.table('users')!, {
      kind: 'relation',
      alias: 'greeting',
      table: 'greeting',
      children: [{ kind: 'column', column: 'text', alias: 'text' }],
      joinType: 'left',
      orders: [],
    } as never);
    assert.ok(join);
    assert.match(join.from('users'), /LATERAL \(SELECT jsonb_build_object/);
    assert.match(join.from('users'), /LIMIT 1/);
    const rows = [{ id: 1, [computedColumnAlias(join)]: { id: 1, text: 'hi' } }];
    foldComputedJoin(join, rows);
    assert.deepEqual(rows[0]!.greeting, { text: 'hi' });
  });

  it('renders a to-many computed embed as an aggregate and folds arrays', () => {
    const schema = computedSchema();
    const join = computedEmbed(schema, schema.table('users')!, {
      kind: 'relation',
      alias: 'greetings',
      table: 'greeting',
      children: [{ kind: 'column', column: 'text', alias: 'text' }],
      joinType: 'left',
      orders: [],
      cardinality: 'many',
    } as never);
    assert.ok(join);
    assert.match(join.from('users'), /jsonb_agg/);
    const rows = [{ id: 1, [computedColumnAlias(join)]: [{ id: 1, text: 'hi' }] }];
    foldComputedJoin(join, rows);
    assert.deepEqual(rows[0]!.greetings, [{ text: 'hi' }]);
  });

  it('renders a filtered computed call with inlined bindings', () => {
    const schema = computedSchema();
    const join = computedEmbed(
      schema,
      schema.table('users')!,
      {
        kind: 'relation',
        alias: 'greeting',
        table: 'greeting',
        children: [],
        joinType: 'left',
        orders: [],
        filters: parseFilters(new URLSearchParams('greeting.text=eq.hi'))!,
      } as never,
      { knex: createSqliteKnex(), dialect: 'postgres' } as unknown as Database,
    );
    assert.ok(join);
    assert.match(join.from('users'), /WHERE .*'hi'/);
  });

  it('calls an overloaded function with the row type spelled out', () => {
    const schema = computedSchema();
    const overloaded: ComputedRelationMeta = {
      function: 'public.greeting',
      sourceTable: 'users',
      targetTable: 'greeting',
      single: true,
      overloaded: true,
    };
    const users = schema.table('users')!;
    const cache = new SchemaCache(
      null,
      'postgres',
      new Map([
        ['users', users],
        ['greeting', schema.table('greeting')!],
      ]),
      new Map(),
      'public',
    );
    cache.addComputedRelation(overloaded);
    const join = computedEmbed(cache, users, {
      kind: 'relation',
      alias: 'greeting',
      table: 'greeting',
      children: [],
      joinType: 'left',
      orders: [],
    } as never);
    assert.ok(join);
    assert.match(join.call('users'), /ROW\(/);
  });

  it('refuses a computed relation on a dialect without LATERAL', () => {
    const schema = computedSchema();
    const sqlite = new SchemaCache(
      null,
      'sqlite',
      new Map([
        ['users', schema.table('users')!],
        ['greeting', schema.table('greeting')!],
      ]),
      new Map(),
      'main',
    );
    sqlite.addComputedRelation({
      function: 'public.greeting',
      sourceTable: 'users',
      targetTable: 'greeting',
      single: true,
    });
    assert.throws(
      () =>
        computedEmbed(sqlite, schema.table('users')!, {
          kind: 'relation',
          alias: 'greeting',
          table: 'greeting',
          children: [],
          joinType: 'left',
          orders: [],
        } as never),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST200',
    );
  });

  it('folds an empty computed embed by deleting the key', () => {
    const schema = computedSchema();
    const join: ComputedJoin = {
      relation: {
        kind: 'relation',
        alias: 'greeting',
        table: 'greeting',
        children: [],
        joinType: 'left',
        orders: [],
      } as never,
      child: schema.table('greeting')!,
      single: true,
      call: () => 'call()',
      havingBindings: () => [],
      from: () => 'from()',
    };
    const rows = [{ id: 1, greeting: 'x', anygrest_cr_greeting: null }];
    foldComputedJoin(join, rows);
    assert.deepEqual(rows, [{ id: 1, anygrest_cr_greeting: null }]);
  });

  it('folds a spread computed join with lifted names', () => {
    const schema = computedSchema();
    const join: ComputedJoin = {
      relation: {
        kind: 'relation',
        alias: 'greeting',
        table: 'greeting',
        spread: true,
        children: [{ kind: 'column', column: 'text', alias: 'text' }],
        joinType: 'left',
        orders: [],
      } as never,
      child: schema.table('greeting')!,
      single: true,
      call: () => 'call()',
      havingBindings: () => [],
      from: () => 'from()',
    };
    const rows: Array<Record<string, unknown>> = [
      { id: 1, anygrest_cr_greeting: { text: 'hi' } },
      { id: 2, anygrest_cr_greeting: null },
    ];
    foldComputedJoin(join, rows);
    assert.equal(rows[0]!.text, 'hi');
    assert.deepEqual(rows[1]!.text, []);
  });
});
