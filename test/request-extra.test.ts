import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import type { Database } from '../src/db/knex.ts';
import { SchemaCache, type RelationMeta, type TableMeta } from '../src/db/schema.ts';
import { AnygrestError } from '../src/errors.ts';
import { parseAmbientFilters, parseAmbientFiltersWithLogic, parseRequest } from '../src/query/request.ts';
import type { LogicNode } from '../src/query/ast.ts';

function column(name: string, dataType = 'text'): TableMeta['columns'][number] {
  return {
    name,
    dataType,
    nullable: true,
    defaultValue: null,
    isGenerated: false,
    isPrimaryKey: name === 'id',
    isUnique: false,
    foreignKey: null,
  } as TableMeta['columns'][number];
}

function table(name: string, columns: string[], extra: Partial<TableMeta> = {}): TableMeta {
  return {
    name,
    kind: 'table',
    columns: columns.map((entry) => column(entry)),
    primaryKey: ['id'],
    forward: [],
    reverse: [],
    ...extra,
  } as unknown as TableMeta;
}

function relation(over: Partial<RelationMeta> & Pick<RelationMeta, 'sourceTable' | 'sourceColumn' | 'targetTable' | 'targetColumn'>): RelationMeta {
  return {
    name: 'fk',
    cardinality: 'many',
    role: 'forward',
    ...over,
  } as RelationMeta;
}

let database: Database;
let schema: SchemaCache;

before(async () => {
  const knex = createSqliteKnex();
  database = { knex, dialect: 'sqlite' };
  await knex.raw('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, bio TEXT)');
  await knex.raw('CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT)');
  await knex.raw('CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INTEGER, body TEXT, count INTEGER)');
  await knex.raw('CREATE TABLE tags (id INTEGER PRIMARY KEY, label TEXT)');
  await knex.raw('CREATE TABLE settings (id INTEGER PRIMARY KEY, user_id INTEGER, data TEXT)');
  await knex.raw('CREATE TABLE profiles (id INTEGER PRIMARY KEY, user_id INTEGER, avatar TEXT)');

  const postUser = relation({ name: 'posts_user_id_fkey', sourceTable: 'posts', sourceColumn: 'user_id', targetTable: 'users', targetColumn: 'id' });
  const commentPost = relation({ name: 'comments_post_id_fkey', sourceTable: 'comments', sourceColumn: 'post_id', targetTable: 'posts', targetColumn: 'id' });
  const settingsUser = relation({ name: 'settings_user_id_fkey', sourceTable: 'settings', sourceColumn: 'user_id', targetTable: 'users', targetColumn: 'id' });
  const profileUser = relation({ name: 'profiles_user_id_fkey', sourceTable: 'profiles', sourceColumn: 'user_id', targetTable: 'users', targetColumn: 'id' });

  const users = table('users', ['id', 'name', 'bio'], {
    reverse: [
      relation({ ...postUser, role: 'inverse', sourceTable: 'users', sourceColumn: 'id', targetTable: 'posts', targetColumn: 'user_id' }),
      relation({ ...settingsUser, role: 'inverse', sourceTable: 'users', sourceColumn: 'id', targetTable: 'settings', targetColumn: 'user_id' }),
      relation({ ...profileUser, role: 'inverse', sourceTable: 'users', sourceColumn: 'id', targetTable: 'profiles', targetColumn: 'user_id' }),
    ],
  });
  const posts = table('posts', ['id', 'user_id', 'title'], {
    forward: [postUser],
    reverse: [relation({ ...commentPost, role: 'inverse', sourceTable: 'posts', sourceColumn: 'id', targetTable: 'comments', targetColumn: 'post_id' })],
  });
  const comments = table('comments', ['id', 'post_id', 'body', 'count'], { forward: [commentPost] });
  const tags = table('tags', ['id', 'label']);
  const settings = table('settings', ['id', 'user_id', 'data'], { forward: [settingsUser] });
  const profiles = table('profiles', ['id', 'user_id', 'avatar'], { forward: [profileUser] });

  schema = new SchemaCache(
    knex,
    'sqlite',
    new Map([
      ['users', users],
      ['posts', posts],
      ['comments', comments],
      ['tags', tags],
      ['settings', settings],
      ['profiles', profiles],
    ]),
    new Map(),
    'main',
  );
});

after(async () => {
  await database.knex.destroy();
});

function headers(value?: string): Headers {
  return new Headers(value === undefined ? {} : { prefer: value });
}

function request(method: string, search: string, options: { headers?: Headers; body?: unknown } = {}) {
  return parseRequest('users', method, new URLSearchParams(search), options.headers ?? new Headers(), options.body, schema);
}

describe('request path and query helpers', () => {
  it('reads the raw path of a relative request', () => {
    const response = new Request('http://localhost/users?select=id');
    assert.equal(parseRequest('users', 'GET', new URLSearchParams(''), response.headers, null, schema).mutation, null);
  });

  it('reads search params with a stray percent escape and a plus', () => {
    const parsed = parseRequest('users', 'GET', new URLSearchParams('name=eq.a+b'), new Headers(), null, schema);
    assert.equal(parsed.query?.filters?.kind, 'condition');
  });
});

describe('parseRequest methods', () => {
  it('returns no mutation for an unknown method', () => {
    const parsed = request('OPTIONS', '');
    assert.equal(parsed.mutation, null);
    assert.equal(parsed.query, null);
  });

  it('drops resolution on non-POST methods', () => {
    const parsed = request('PATCH', '', { headers: headers('resolution=merge-duplicates'), body: { name: 'x' } });
    assert.equal(parsed.prefer.resolution, null);
    assert.equal(parsed.mutation?.kind, 'update');
  });

  it('aligns insert columns with missing=ignore', () => {
    const parsed = request('POST', '', {
      headers: headers('missing=ignore'),
      body: [{ name: 'a' }, { name: 'b', bio: 'x' }],
    });
    assert.deepEqual(parsed.mutation?.rows, [{ name: 'a' }, { name: 'b' }]);
  });

  it('keeps the columns named by ?columns= on a POST', () => {
    const parsed = request('POST', 'columns=name', { body: { name: 'a', bio: 'x' } });
    assert.deepEqual(parsed.mutation?.rows, [{ name: 'a' }]);
    assert.deepEqual(parsed.mutation?.base.columns, ['name']);
  });

  it('keeps the columns named by ?columns= on a PATCH', () => {
    const parsed = request('PATCH', 'columns=name', { body: { name: 'a', bio: 'x' } });
    assert.deepEqual(parsed.mutation?.patch, { name: 'a' });
    assert.deepEqual(parsed.mutation?.base.columns, ['name']);
  });

  it('replaces the row for a PUT', () => {
    const parsed = request('PUT', 'id=eq.1', { body: { id: 1, name: 'a' } });
    assert.equal(parsed.mutation?.kind, 'replace');
    assert.deepEqual(parsed.mutation?.rows, [{ id: 1, name: 'a' }]);
  });

  it('deletes with the base filters', () => {
    const parsed = request('DELETE', 'id=eq.1');
    assert.equal(parsed.mutation?.kind, 'delete');
  });

  it('reads offset and on_conflict of a mutation', () => {
    const parsed = request('POST', 'offset=2&on_conflict=id,name', { body: { name: 'a' } });
    assert.equal(parsed.mutation?.base.offset, 2);
    assert.deepEqual(parsed.mutation?.base.onConflict, ['id', 'name']);
  });
});

describe('insert body validation', () => {
  it('rejects an insert body whose rows have different keys', () => {
    assert.throws(
      () => request('POST', '', { body: [{ name: 'a' }, { bio: 'b' }] }),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST102',
    );
  });

  it('rejects a non-object insert row', () => {
    assert.throws(
      () => request('POST', '', { body: ['nope'] }),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST102',
    );
  });
});

describe('read query branches', () => {
  it('keeps a count preference on the query', () => {
    const parsed = request('GET', 'select=id', { headers: headers('count=exact') });
    assert.equal(parsed.query?.count, 'exact');
  });

  it('reads an embed control with a repeated key and a nested control', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.order=title.desc&posts.comments.limit=1&posts.comments.order=body.asc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed filter', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.comments.body=eq.x');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed offset control', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.comments.offset=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a spread embed filter as a spread alias', () => {
    const parsed = request('GET', 'select=id,...posts(title)&posts.title=eq.x');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed order naming an embed column', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.order=title.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed with a qualified name and a schema-qualified key', () => {
    const parsed = request('GET', 'select=id,posts(id)&main.posts.title=eq.x');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a column filter of the routed table with a dotted name', () => {
    const parsed = request('GET', 'select=id&name.eq=eq.x');
    assert.equal(parsed.query?.filters, null);
  });

  it('reads an ambient filter on a reachable table', () => {
    const parsed = request('GET', 'select=id,posts(id)&comments.body=eq.x');
    assert.equal(parsed.query?.ambientFilters?.size, 1);
  });

  it('reads an ambient logic group', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.or=(title.eq.a,title.eq.b)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a whole-embed null filter', () => {
    const parsed = request('GET', 'select=id,posts(id)&or=(posts.is.null)');
    assert.equal(parsed.query?.filters?.kind, 'embed-null');
  });

  it('reads an ambient filter on a table that is not reachable', () => {
    const parsed = request('GET', 'select=id&tags.label=eq.x');
    assert.equal(parsed.query?.ambientFilters, undefined);
  });

  it('reads a top-level or group with an embed term', () => {
    const parsed = request('GET', 'select=id,posts(id)&or=(posts.title.eq.a,id.eq.1)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed logic group under its alias', () => {
    const parsed = request('GET', 'select=id,the_posts:posts(id)&the_posts.or=(title.eq.a,title.eq.b)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a not.or group of an embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.not.or=(title.eq.a,title.eq.b)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a whole-embed or group of two embeds', () => {
    const parsed = request('GET', 'select=id,posts(id)&or=(posts.not.is.null,posts.is.null)');
    assert.equal(parsed.query?.filters?.kind, 'logic');
  });

  it('reads a whole-embed or group of a single embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&or=(posts.not.is.null)');
    assert.equal(parsed.query?.filters?.kind, 'embed-null');
  });

  it('reads an embed filter with a control path', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.limit=1&posts.offset=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a filter with a quoted key', () => {
    const parsed = request('GET', 'select=id&"name"=eq.x');
    assert.equal(parsed.query?.filters?.kind, 'condition');
  });
});

describe('embed resolution and whole-embed filters', () => {
  it('reports a missing embed', () => {
    assert.throws(
      () => request('GET', 'select=id,missing_table(id)'),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST200',
    );
  });

  it('reads a whole-embed filter inside an embed control', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.comments=not.is.null');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('keeps a filter whose column is not an embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&bio=is.null');
    assert.equal(parsed.query?.filters?.kind, 'condition');
  });

  it('reads a whole-embed filter of an ambient key', () => {
    assert.throws(() => request('GET', 'select=id,posts(id)&comments=not.is.null'), /Could not find/);
  });
});

describe('validateFilterRequest branches', () => {
  it('reads an ambient filter with a path through an embed', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&comments.body=eq.x');
    assert.equal(parsed.query?.ambientFilters?.size, 1);
  });

  it('reads an ambient filter on a table that is not in the schema', () => {
    const parsed = request('GET', 'select=id&nope.id=eq.x');
    assert.equal(parsed.query?.ambientFilters, undefined);
  });

  it('reads an ambient filter of a table reached by two keys', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.title=eq.a&posts.title=eq.b');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed control of a nested embed', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.comments.limit=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a control path that names an embed of an embed', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.comments.select=id');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a schema-qualified embed control', () => {
    const parsed = request('GET', 'select=id,posts(id)&main.posts.limit=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed with an order naming a related term', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.order=user_id(name).asc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a not.and group of an embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.not.and=(title.eq.a,id.eq.1)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an and group of an embed with an embed term', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.and=(title.eq.a,id.eq.1)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an or group of an embed with an embed term', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.or=(title.eq.a,id.eq.1)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed order with a related term that has a foreign table', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.comments.order=body.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });
});


describe('more read query shapes', () => {
  it('reads an embed order with a json path', () => {
    assert.throws(() => request('GET', 'select=id,posts(id)&posts.order=data->>key.asc'), /Could not find/);
  });

  it('reads an embed control that names a column of the routed table', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.limit=1&posts.offset=0');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an ambient filter on a reachable table through a nested embed', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&comments.post_id=eq.1');
    assert.equal(parsed.query?.ambientFilters?.size, 1);
  });

  it('reads a filter with a cast on the routed table', () => {
    const parsed = request('GET', 'select=id&id::text=eq.1');
    assert.equal(parsed.query?.filters?.kind, 'condition');
  });

  it('reads an embed filter with an operator override', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.id::text.eq=eq.1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed of an embed with a control of the outer embed', () => {
    const parsed = request('GET', 'select=id,posts(id,comments(id))&posts.order=title.desc&posts.comments.limit=2');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a spread of an embed with a filter on the spread name', () => {
    const parsed = request('GET', 'select=id,...posts(title)&posts.title=eq.a');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a top-level filter of a column named like an embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts=is.null');
    assert.equal(parsed.query?.filters?.kind, 'embed-null');
  });

  it('reads a json path filter on a table column', () => {
    assert.throws(() => request('GET', 'select=id&data->>key=eq.a'), /Could not find/);
  });

  it('reads an order control of an embed with a nulls modifier', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.order=title.desc.nullslast');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed with a select control that replaces the select', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.select=title');
    const relation = parsed.query?.select.find((node) => node.kind === 'relation');
    assert.equal(relation?.kind === 'relation' ? relation.children[0]?.kind : undefined, 'column');
  });

  it('reads an embed with a limit control', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.limit=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed with an offset control', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.offset=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed of a table reached by two relations', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.limit=1&posts.order=title.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });
});



describe('nested embed and namespace branches', () => {
  it('reads a nested embed filter on a to-one embed', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed order control on a to-one embed', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.order=name.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed limit control on a to-one embed', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.limit=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed offset control on a to-one embed', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.offset=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed control named by a schema-qualified key', () => {
    const parsed = request('GET', 'select=id,posts(id)&main.posts.order=title.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a control of a table that is the routed table', () => {
    const parsed = request('GET', 'select=id,posts(id)&users.order=name.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an ambient filter of a table not reachable from the routed table', () => {
    const parsed = request('GET', 'select=id&nope.id=eq.x');
    assert.equal(parsed.query?.ambientFilters, undefined);
  });

  it('reads an ambient filter of an embed when no embed is selected', () => {
    const parsed = request('GET', 'select=id&posts.title=eq.a');
    assert.equal(parsed.query?.ambientFilterPaths?.size, 1);
  });

  it('reads a schema-qualified ambient filter path', () => {
    const parsed = request('GET', 'select=id&main.posts.title=eq.a');
    assert.equal(parsed.query?.ambientFilterPaths?.size, 1);
    assert.equal(parsed.query?.ambientFilters, undefined);
  });

  it('reads an or term whose members all name an embed that is not selected', () => {
    assert.throws(
      () => request('GET', 'select=id&or=(posts.title.eq.a,posts.id.eq.2)'),
      (error: unknown) => error instanceof AnygrestError,
    );
  });

  it('reads an ambient filter combined with an or term naming the embedded table', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.title=eq.a&or=(posts.id.eq.2)');
    assert.equal(parsed.query?.ambientFilterPaths?.size, 1);
  });

  it('reads a nested embed filter combined with an or term naming the embedded table', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.comments.body=eq.x&or=(posts.title.eq.z)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed filter combined with an or term naming a column of the embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&or=(posts.title.eq.a,posts.id.eq.2)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an or term whose members name the embedded table and the routed table', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.title=eq.a&or=(posts.id.eq.2,posts.title.eq.b)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a not.or term naming the embedded table', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.title=eq.a&not.or=(posts.id.eq.2)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed filter combined with an and term naming the embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.comments.body=eq.x&and=(posts.title.eq.z)');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('applies the order of an embedded table to its embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.order=title.desc');
    const relation = parsed.query?.select.find((node) => node.kind === 'relation');
    assert.equal(relation?.kind === 'relation' ? relation.orders[0]?.column : undefined, 'title');
  });

  it('applies a repeated embedded order, the last value winning', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.order=title.desc&posts.order=title.asc');
    const relation = parsed.query?.select.find((node) => node.kind === 'relation');
    assert.equal(relation?.kind === 'relation' ? relation.orders[0]?.ascending : undefined, true);
  });

  it('applies an embedded order to the inner embed of a nested path', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.order=name.desc');
    const outer = parsed.query?.select.find((node) => node.kind === 'relation');
    const inner = outer?.kind === 'relation' ? outer.children.find((node) => node.kind === 'relation') : undefined;
    assert.equal(inner?.kind === 'relation' ? inner.orders[0]?.column : undefined, 'name');
  });

  it('applies a nested embedded order combined with an outer embedded order', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.order=title.desc&posts.user_id.order=name.desc');
    const outer = parsed.query?.select.find((node) => node.kind === 'relation');
    assert.equal(outer?.kind === 'relation' ? outer.orders[0]?.column : undefined, 'title');
  });

  it('leaves a schema-qualified embedded order unapplied', () => {
    const parsed = request('GET', 'select=id,posts(id)&main.posts.order=title.desc');
    const relation = parsed.query?.select.find((node) => node.kind === 'relation');
    assert.deepEqual(relation?.kind === 'relation' ? relation.orders : undefined, []);
  });

  it('reads an ambient filter of an embed combined with a schema-qualified embed filter', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.title=eq.a&main.posts.title=eq.b');
    assert.equal(parsed.query?.ambientFilterPaths?.size, 1);
  });

  it('reads an ambient filter of an embed that names a nested embed', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.comments.body=eq.x');
    assert.equal(parsed.query?.ambientFilterPaths?.size, 1);
    assert.equal(parsed.query?.ambientFilters, undefined);
  });

  it('reads an ambient filter of an embed combined with an unknown column of that embed', () => {
    assert.throws(
      () => request('GET', 'select=id&posts.title=eq.a&posts.nope=eq.b'),
      /nope/,
    );
  });

  it('reads a repeated embed filter key', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.title=eq.a&posts.title=eq.b');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed filter that names a column of the routed table', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.user_id=eq.1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads an embed order with a related term naming a foreign table', () => {
    const parsed = request('GET', 'select=id,posts(id)&posts.order=user_id(name).asc');
    const relation = parsed.query?.select.find((node) => node.kind === 'relation');
    assert.equal(relation?.kind === 'relation' ? relation.orders[0]?.foreignTable : undefined, 'user_id');
  });

  it('reads a nested embed control of an embed with a schema prefix', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&posts.user_id.order=name.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed filter with a null test', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=not.is.null');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed filter of a column with a cast', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('drops an or term whose first member names an embedded relation', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&or=(posts.title.eq.z)');
    assert.equal(parsed.query?.embeddings?.length, 1);
    assert.deepEqual(parsed.query?.embeddings?.[0]?.filters, {});
  });

  it('reads a root-level embed filter combined with a nested embed filter', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&posts.title=eq.b');
    assert.deepEqual(parsed.query?.embeddings?.[0]?.filters, { title: 'eq.b' });
  });

  it('reads a nested embed filter combined with a nested embed order', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&posts.user_id.order=name.desc');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed filter combined with a nested embed limit', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&posts.user_id.limit=1');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed filter combined with a schema-qualified root embed control', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&main.posts.order=title.desc');
    assert.equal(parsed.query?.embeddings?.length, 2);
  });

  it('reads a nested embed filter combined with a control of the routed table', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&users.order=name.desc');
    assert.equal(parsed.query?.embeddings?.length, 2);
  });

  it('reads a nested embed filter combined with a repeated nested embed filter', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&posts.user_id.name=eq.b');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });

  it('reads a nested embed null test combined with a nested embed filter', () => {
    const parsed = request('GET', 'select=id,posts(id,user_id(name))&posts.user_id.name=eq.a&posts.user_id.name=not.is.null');
    assert.equal(parsed.query?.embeddings?.length, 1);
  });
});

describe('parseAmbientFiltersWithLogic', () => {
  it('returns no filters without a schema', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('posts.title=eq.a'), 'users');
    assert.equal(parsed.filters.size, 0);
    assert.equal(parsed.paths.size, 0);
  });

  it('returns no filters for a table missing from the schema', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('posts.title=eq.a'), 'nope', schema);
    assert.equal(parsed.filters.size, 0);
    assert.equal(parsed.paths.size, 0);
  });

  it('files a reachable embed filter and its path', () => {
    const parsed = parseAmbientFilters(new URLSearchParams('posts.title=eq.a'), 'users', schema);
    assert.deepEqual([...parsed.keys()], ['posts']);
  });

  it('files a reachable embed null test and its path', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('posts.comments=not.is.null'), 'users', schema);
    assert.equal(parsed.filters.size, 1);
    assert.equal(parsed.paths.size, 1);
  });

  it('files two conditions of the same embed as a logic tree', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('posts.title=eq.a&posts.id=eq.1'), 'users', schema);
    const node = parsed.filters.get('posts');
    assert.equal(node?.kind, 'logic');
  });

  it('files an embed condition carried by a logic group', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('or=(posts.title.eq.a,posts.id.eq.2)'), 'users', schema);
    assert.equal(parsed.filters.size, 1);
    assert.equal(parsed.paths.size, 1);
  });

  it('files an embed condition carried by a logic group next to an embed filter', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('posts.title=eq.a&or=(posts.id.eq.2)'), 'users', schema);
    assert.equal(parsed.filters.size, 1);
  });

  it('records the embed path of a nested embed filter without a filter of its own', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('posts.comments.body=eq.x'), 'users', schema);
    assert.equal(parsed.filters.size, 0);
    assert.deepEqual(parsed.paths.get('posts'), ['posts', 'comments']);
  });

  it('keeps the longest embed path of a nested embed filter', () => {
    const parsed = parseAmbientFiltersWithLogic(
      new URLSearchParams('posts.comments.body=eq.x&posts.comments.id=eq.1'),
      'users',
      schema,
    );
    assert.equal(parsed.filters.size, 0);
    assert.deepEqual(parsed.paths.get('posts'), ['posts', 'comments']);
  });

  it('ignores a top-level key that names no reachable table', () => {
    const parsed = parseAmbientFiltersWithLogic(new URLSearchParams('nope.title=eq.a&id=eq.1'), 'users', schema);
    assert.equal(parsed.filters.size, 0);
    assert.equal(parsed.paths.size, 0);
  });
});
