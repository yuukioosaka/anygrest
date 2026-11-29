import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { projectedAlias } from '../src/sql/select.ts';

let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

describe('projected alias extraction', () => {
  it('handles quoted aliases and whitespace without a regular expression', () => {
    assert.equal(projectedAlias('select "id" as "user_id"'), 'user_id');
    assert.equal(projectedAlias('select `id` AS `user_id`'), 'user_id');
    assert.equal(projectedAlias('select [id] as [user_id]'), 'user_id');
  });

  it('handles long runs of whitespace safely', () => {
    const sql = `select id${' '.repeat(20_000)}as${' '.repeat(20_000)}alias_name`;
    assert.equal(projectedAlias(sql), 'alias_name');
  });
});

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);

  // Three parents with three children each (ids are assigned in insert order),
  // plus a post without comments, so every parent's own window is visible.
  await database.knex('comments').update({ post_id: 2 }).where('id', 2);
  await database.knex('posts').insert({ id: 4, user_id: 3, title: 'No comments', published: 1 });
  await database.knex('comments').insert([
    { id: 4, post_id: 1, author_name: 'B', body: 'b' },
    { id: 5, post_id: 1, author_name: 'C', body: 'c' },
    { id: 6, post_id: 2, author_name: 'D', body: 'd' },
    { id: 7, post_id: 3, author_name: 'E', body: 'e' },
  ]);

  anygrest = await createAnygrest(database, { maxRows: 100, debug: true });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('casts on SQLite (R7)', () => {
  it('maps PostgreSQL cast names onto SQLite affinities (R7)', async () => {
    const cases: Array<[string, unknown]> = [
      ['id::int', 1],
      ['id::integer', 1],
      ['id::bigint', 1],
      ['id::boolean', 1],
      ['id::jsonb', '1'],
      ['id::json', '1'],
      ['id::text', '1'],
      ['id::text[]', '1'],
    ];
    for (const [item, expected] of cases) {
      const { status, body } = await request(`/posts?select=${encodeURIComponent(item)}&id=eq.1`);
      assert.equal(status, 200, `${item} must not fail with 42704`);
      assert.deepEqual(body, [{ id: expected }], item);
    }

    const timestamp = await request('/posts?select=created_at::timestamp&id=eq.1');
    assert.equal(timestamp.status, 200);
    assert.equal(typeof (timestamp.body as Array<{ created_at: unknown }>)[0]?.created_at, 'string');
  });

  it('honours alias and order with a cast (R7)', async () => {
    const aliased = await request('/posts?select=text_id:id::text&id=eq.1');
    assert.deepEqual(aliased.body, [{ text_id: '1' }]);
    const ordered = await request('/posts?select=id&order=id.desc&limit=1');
    assert.deepEqual(ordered.body, [{ id: 4 }]);
  });

  it('still reports an unknown cast type as 42704 (R7)', async () => {
    const { status, body } = await request('/posts?select=id::nosuchtype');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, '42704');
  });
});

describe('embedded limit / offset are per parent (R1)', () => {
  it('limits the children of every parent, not the child set (R1)', async () => {
    const { status, body } = await request(
      '/posts?select=id,comments(id)&order=id.asc&comments.order=id.asc&comments.limit=2',
    );
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, comments: [{ id: 1 }, { id: 4 }] },
      { id: 2, comments: [{ id: 2 }, { id: 6 }] },
      { id: 3, comments: [{ id: 3 }, { id: 7 }] },
      { id: 4, comments: [] },
    ]);
  });

  it('orders the window before taking the first child (R1)', async () => {
    const { body } = await request(
      '/posts?select=id,comments(id)&order=id.asc&comments.order=id.desc&comments.limit=1',
    );
    assert.deepEqual(body, [
      { id: 1, comments: [{ id: 5 }] },
      { id: 2, comments: [{ id: 6 }] },
      { id: 3, comments: [{ id: 7 }] },
      { id: 4, comments: [] },
    ]);
  });

  it('composes offset with limit inside each parent (R1)', async () => {
    const { body } = await request(
      '/posts?select=id,comments(id)&order=id.asc&comments.order=id.asc&comments.limit=2&comments.offset=1',
    );
    assert.deepEqual(body, [
      { id: 1, comments: [{ id: 4 }, { id: 5 }] },
      { id: 2, comments: [{ id: 6 }] },
      { id: 3, comments: [{ id: 7 }] },
      { id: 4, comments: [] },
    ]);
  });

  it('keeps !inner parents that have at least one child, and drops the rest (R1)', async () => {
    const { body } = await request(
      '/posts?select=id,comments!inner(id)&order=id.asc&comments.order=id.asc&comments.limit=1',
    );
    assert.deepEqual(body, [
      { id: 1, comments: [{ id: 1 }] },
      { id: 2, comments: [{ id: 2 }] },
      { id: 3, comments: [{ id: 3 }] },
    ]);
  });

  it('returns no children for comments.limit=0 (R1)', async () => {
    const { body } = await request('/posts?select=id,comments(id)&order=id.asc&comments.limit=0');
    assert.deepEqual(body, [
      { id: 1, comments: [] },
      { id: 2, comments: [] },
      { id: 3, comments: [] },
      { id: 4, comments: [] },
    ]);
  });

  it('applies the range to a parent-side (forward) embed too (R1)', async () => {
    const { body } = await request('/users?select=id,posts(id)&order=id.asc&posts.limit=1');
    assert.deepEqual(body, [
      { id: 1, posts: [{ id: 1 }] },
      { id: 2, posts: [{ id: 3 }] },
      { id: 3, posts: [{ id: 4 }] },
    ]);
  });
});

describe('alias and key collisions keep every column (R9 / R10)', () => {
  it('keeps a column aliased and plain together (R9)', async () => {
    const { body } = await request('/posts?select=email:id,id&order=id.asc');
    assert.deepEqual(body, [
      { email: 1, id: 1 },
      { email: 2, id: 2 },
      { email: 3, id: 3 },
      { email: 4, id: 4 },
    ]);
  });

  it('keeps two aliases of the same column (R9)', async () => {
    const { body } = await request('/posts?select=a:id,b:id&order=id.asc&limit=1');
    assert.deepEqual(body, [{ a: 1, b: 1 }]);
  });

  it('does not shadow a real column with a JSON key of the same name (R10)', async () => {
    await database.knex.raw('ALTER TABLE posts ADD COLUMN note TEXT');
    await database.knex.raw('ALTER TABLE posts ADD COLUMN data TEXT');
    await database.knex('posts').where('id', 1).update({
      note: 'column note',
      data: JSON.stringify({ note: 'json note' }),
    });
    await anygrest.reload();

    // PostgREST writes a JSON tail under its key with no alias of its own
    // (`pgFmtSelectItem`, `Query/SqlFragment.hs`), so this request names `note`
    // twice and PostgreSQL's own column naming decides which value that key
    // holds. anygrest renames neither item; a request that wants both names the
    // tail explicitly (the next test).
    const { status, body } = await request('/posts?select=id,note,data->>note&order=id.asc&limit=1');
    // A bare `limit` asks for no count, so the total is unknown and it is 200
    // (`RangeQuery.hs:107`).
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1, note: 'json note' }]);
  });

  it('keeps a renamed column next to the JSON key that uses its name (R10)', async () => {
    const { body } = await request('/posts?select=n:note,data->>note&order=id.asc&limit=1');
    assert.deepEqual(body, [{ n: 'column note', note: 'json note' }]);
  });

  it('keeps a column and its JSON tail apart when the tail is aliased (R10)', async () => {
    const { body } = await request('/posts?select=id,note,jsonNote:data->>note&order=id.asc&limit=1');
    assert.deepEqual(body, [{ id: 1, note: 'column note', jsonNote: 'json note' }]);
  });
});

describe('select alias names the output (PostgREST "rename simple column")', () => {
  it('renames a single column without a duplicate of the source (myId:id)', async () => {
    // QuerySpec.hs "rename simple column": `select=myId:id` is `[{"myId":1}]`.
    const { status, body } = await request('/posts?select=myId:id&order=id.asc&limit=1');
    // A bare `limit` asks for no count, so the total is unknown and it is 200
    // (`RangeQuery.hs:107`).
    assert.equal(status, 200);
    assert.deepEqual(body, [{ myId: 1 }]);
  });

  it('keeps the alias next to the plain column, in either order', async () => {
    const leading = await request('/posts?select=myId:id,id&order=id.asc&limit=1');
    assert.deepEqual(leading.body, [{ myId: 1, id: 1 }]);
    const trailing = await request('/posts?select=id,myId:id&order=id.asc&limit=1');
    assert.deepEqual(trailing.body, [{ id: 1, myId: 1 }]);
  });

  it('renames without a cast and with one', async () => {
    // `rename simple column with casting` is `select=myId:id::text`.
    const plain = await request('/posts?select=title_alias:title&order=id.asc&limit=1');
    assert.deepEqual(plain.body, [{ title_alias: 'Intro to PostgREST' }]);
    const cast = await request('/posts?select=myId:id::text&order=id.asc&limit=1');
    assert.deepEqual(cast.body, [{ myId: '1' }]);
  });

  it('collapses an item repeated under the same name (id,id)', async () => {
    // `id,id` is `SELECT id, id` upstream (`pgFmtSelectItem` renames nothing),
    // so the JSON object holds one `id`.
    const { body } = await request('/posts?select=id,id&order=id.asc&limit=1');
    assert.deepEqual(body, [{ id: 1 }]);
  });

  it('renames inside an embed', async () => {
    const { body } = await request('/posts?select=id,comments(myId:id)&order=id.asc&comments.order=id.asc&limit=1');
    assert.deepEqual(body, [{ id: 1, comments: [{ myId: 1 }, { myId: 4 }, { myId: 5 }] }]);
  });

  it('renames a JSON path under its own alias', async () => {
    await database.knex.raw('ALTER TABLE posts ADD COLUMN meta TEXT');
    await database.knex('posts').where('id', 1).update({ meta: JSON.stringify({ title: 'json title' }) });
    await anygrest.reload();

    const { body } = await request('/posts?select=title:meta->>title&order=id.asc&limit=1');
    assert.deepEqual(body, [{ title: 'json title' }]);
  });

  it('coexists with a `*` select', async () => {
    const { body } = await request('/posts?select=*,myId:id&id=eq.1');
    const [row] = body as Array<Record<string, unknown>>;
    assert.equal(row?.id, 1);
    assert.equal(row?.title, 'Intro to PostgREST');
  });
});
