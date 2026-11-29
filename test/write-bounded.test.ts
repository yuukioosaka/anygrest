import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';

let database: Database;
let anygrest: Anygrest;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
  }
  const response = await anygrest.app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** The `post_id:tag` pairs of `post_tags`, sorted: the composite key of each row. */
async function tagKeys(): Promise<string[]> {
  const rows = (await database.knex('post_tags').select('post_id', 'tag')) as Array<{ post_id: number; tag: string }>;
  return rows.map((row) => `${row.post_id}:${row.tag}`).sort();
}

async function rowCount(table: string): Promise<number> {
  const [row] = (await database.knex(table).count({ c: '*' })) as Array<{ c: number | string }>;
  return Number(row?.c ?? 0);
}

beforeEach(async () => {
  if (database) await database.knex.destroy();
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  // Composite primary key: `limit=1` used to delete every row sharing the
  // first key column.
  await database.knex.raw('CREATE TABLE post_tags (post_id INTEGER NOT NULL, tag TEXT NOT NULL, note TEXT, PRIMARY KEY (post_id, tag))');
  await database.knex.raw(`INSERT INTO post_tags (post_id, tag) VALUES (1, 'sql'), (1, 'ts'), (2, 'sql'), (2, 'ts'), (2, 'orm')`);
  // No primary key: `limit` used to be ignored and the whole table deleted.
  await database.knex.raw('CREATE TABLE notes (msg TEXT NOT NULL)');
  await database.knex.raw(`INSERT INTO notes VALUES ('a'), ('b'), ('c'), ('d')`);
  anygrest = await createAnygrest(database, { maxRows: 100 });
});

after(async () => {
  await database.knex.destroy();
});

describe('bounded writes (K10 / W7 / K10b)', () => {
  it('DELETE with limit removes one row of a composite key, not every key match (K10)', async () => {
    const { status } = await call('DELETE', '/post_tags?post_id=eq.2&order=tag&limit=1');
    assert.equal(status, 204);
    // The lowest of the three post_id=2 keys went; the two post_id=1 rows and
    // the two other post_id=2 rows survive.
    assert.deepEqual(await tagKeys(), ['1:sql', '1:ts', '2:sql', '2:ts']);
  });

  it('DELETE with order desc and limit removes the highest composite keys (K10)', async () => {
    await call('DELETE', '/post_tags?post_id=eq.2&order=tag.desc&limit=2');
    // The two highest tags (ts, sql) of post 2 are gone; its lowest one stays.
    assert.deepEqual(await tagKeys(), ['1:sql', '1:ts', '2:orm']);
  });

  it('DELETE with offset skips the ordered rows before it (W7)', async () => {
    // Ordered by tag the post_id=2 rows are orm, sql, ts; skipping one removes sql.
    const { status } = await call('DELETE', '/post_tags?post_id=eq.2&order=tag&offset=1&limit=1');
    assert.equal(status, 204);
    assert.deepEqual(await tagKeys(), ['1:sql', '1:ts', '2:orm', '2:ts']);
  });

  it('PATCH with limit updates one row (W7)', async () => {
    const { status, body } = await call('PATCH', '/posts?published=eq.0&limit=1', { body: 'bounded' }, {
      prefer: 'return=representation',
    });
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ id: number; body: string }>).map((row) => [row.id, row.body]), [[2, 'bounded']]);
    const untouched = (await database.knex('posts').select('body').where('id', 1)) as Array<{ body: string }>;
    assert.equal(untouched[0]?.body, 'Query your database over HTTP');
  });

  it('PATCH with order desc updates the highest rows (W7)', async () => {
    const { status, body } = await call('PATCH', '/posts?order=id.desc&limit=2', { title: 'bounded' }, {
      prefer: 'return=representation',
    });
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ id: number }>).map((row) => row.id).sort(), [2, 3]);
    const rows = (await database.knex('posts').select('id', 'title').orderBy('id')) as Array<{ title: string }>;
    assert.deepEqual(rows.map((row) => row.title), ['Intro to PostgREST', 'bounded', 'bounded']);
  });

  it('PATCH with offset and limit skips the ordered rows before it (W7)', async () => {
    const { status, body } = await call('PATCH', '/users?order=id&offset=1&limit=1', { bio: 'offset' }, {
      prefer: 'return=representation',
    });
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ id: number }>).map((row) => row.id), [2]);
    const rows = (await database.knex('users').select('id', 'bio').orderBy('id')) as Array<{ bio: string | null }>;
    assert.notEqual(rows[0]?.bio, 'offset');
  });

  it('PATCH with limit and order on a composite key updates one key only (K10)', async () => {
    await database.knex('post_tags').update({ note: 'x' });
    const { status } = await call('PATCH', '/post_tags?post_id=eq.2&order=tag&limit=1', { note: 'y' });
    assert.equal(status, 204);
    const rows = (await database.knex('post_tags').select('post_id', 'tag', 'note').orderBy(['post_id', 'tag'])) as Array<{
      note: string;
    }>;
    assert.deepEqual(rows.map((row) => row.note), ['x', 'x', 'y', 'x', 'x']);
  });

  it('bounds a DELETE on a table without a primary key (K10b)', async () => {
    const { status } = await call('DELETE', '/notes?limit=2&order=msg');
    assert.equal(status, 204);
    const rows = (await database.knex('notes').select('msg').orderBy('msg')) as Array<{ msg: string }>;
    assert.deepEqual(rows.map((row) => row.msg), ['c', 'd']);
  });

  it('bounds a DELETE on a table without a primary key by the filter (K10b)', async () => {
    const { status } = await call('DELETE', '/notes?msg=gte.b&limit=1&order=msg');
    assert.equal(status, 204);
    const rows = (await database.knex('notes').select('msg').orderBy('msg')) as Array<{ msg: string }>;
    assert.deepEqual(rows.map((row) => row.msg), ['a', 'c', 'd']);
  });

  it('deletes nothing when a bounded DELETE matches no row (W7)', async () => {
    const { status } = await call('DELETE', '/post_tags?post_id=eq.9&limit=1');
    assert.equal(status, 204);
    assert.equal(await rowCount('post_tags'), 5);
  });
});
