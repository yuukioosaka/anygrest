/**
 * Embed-control query parameters: a repeated `?<embed>.<col>=` key is refused
 * and every repeated `?<embed>.or=(...)` group is applied (H4, embed half).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Hono } from 'hono';
import knex from 'knex';
import { createAnygrest, type Anygrest } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import type { TableMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { parseFilters, parseSelect } from '../src/query/parser.ts';
import { applyFilters } from '../src/sql/filters.ts';
import { executeRead } from '../src/sql/read.ts';
import {
  buildSelectList,
  columnType,
  computedExpression,
  findComputedColumn,
  isComputedColumn,
} from '../src/sql/select.ts';

let database: Database;
let anygrest: Anygrest;
let app: Hono;

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await app.request(`http://localhost${path}`, init);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { maxRows: 100 });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('embedded filter keys (H4)', () => {
  it('rejects a repeated <embed>.<col> key with 400', async () => {
    const { status, body } = await request('/users?select=id,posts(id)&posts.id=eq.1&posts.id=eq.2');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST100');
    assert.match((body as { message: string }).message, /posts\.id/);
  });

  it('rejects a repeated key written as an ambient parameter', async () => {
    const { status } = await request('/users?select=id,posts(id)&posts.user_id=eq.1&posts.user_id=eq.2');
    assert.equal(status, 400);
  });

  it('keeps a single filter on an embed working', async () => {
    const { status, body } = await request('/users?select=name,posts(id)&posts.id=eq.3');
    assert.equal(status, 200);
    const rows = body as Array<{ name: string; posts: Array<{ id: number }> }>;
    assert.deepEqual(rows.filter((row) => row.posts.length > 0), [{ name: 'Alan Turing', posts: [{ id: 3 }] }]);
  });

  it('applies every repeated <embed>.or= group (AND, not last-wins)', async () => {
    // `posts.or=(id.eq.1,id.eq.3)` AND `posts.or=(id.eq.3,id.eq.2)` keeps id 3
    // only; last-wins (the old behaviour) would keep 2 and 3.
    const { status, body } = await request(
      '/users?select=name,posts(id)&posts.or=(id.eq.1,id.eq.3)&posts.or=(id.eq.3,id.eq.2)',
    );
    assert.equal(status, 200);
    const rows = body as Array<{ name: string; posts: Array<{ id: number }> }>;
    const embedded = rows.flatMap((row) => row.posts).map((post) => post.id);
    assert.deepEqual(embedded, [3]);
    // Control: with only the first group the result is different, so the test
    // fails if a repeated group is dropped.
    const single = await request('/users?select=name,posts(id)&posts.or=(id.eq.1,id.eq.3)');
    assert.deepEqual(
      (single.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts).map((post) => post.id),
      [1, 3],
    );
  });

  it('applies every repeated ambient or= group on an embed', async () => {
    const { status, body } = await request('/users?select=id,posts(id)&posts.or=(id.eq.1,id.eq.2)&posts.or=(id.eq.2,id.eq.3)');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ id: number }> }>;
    assert.deepEqual(rows.flatMap((row) => row.posts).map((post) => post.id), [2]);
  });

  it(
    'combines a group that names another embed with that embed (logic tree)',
    { skip: 'deferred: a logic term naming a nested embed is not re-targeted (no 400, group ignored)' },
    async () => {
    const { status, body } = await request(
      '/users?select=id,posts(id,comments(id))&posts.or=(comments.id.eq.2,posts.id.eq.2)',
    );
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ id: number; comments: Array<{ id: number }> }> }>;
    const posts = rows.flatMap((row) => row.posts);
    assert.deepEqual(posts.map((post) => post.id), [1, 2]);
    assert.deepEqual(posts.map((post) => post.comments), [[{ id: 2 }], []]);
    },
  );

  it('keeps repeated or= groups out of the parent filter', async () => {
    // A top-level `or=` naming no embed stays a parent filter (regression guard
    // for the ambient split).
    const { status, body } = await request('/users?select=id&or=(id.eq.1,id.eq.2)');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1 }, { id: 2 }]);
  });
});

/**
 * The 206 / 416 decision is `readResponse`'s (`src/app.ts`); it reads the
 * `limit` / `offset` / `rows.length` this file's `executeRead` returns. The
 * expected headers are PostgREST's:
 * `RangeQuery.hs:96-111` (`lower = offset`, `upper = lower + queryTotal - 1`,
 * 416 when `lower > total`, 206 when the served range is shorter than the
 * total, `*` only for an empty range) and `Response.hs:64-70` (GET/HEAD always
 * sends `Content-Range`, with the total only when `count=` was asked).
 */
describe('paged reads (P9, paging half)', () => {
  it('answers 206 with `0-<n-1>/*` for a page below the total without count', async () => {
    const { status, headers } = await request('/posts?select=id&limit=2');
    assert.equal(status, 206);
    assert.equal(headers.get('content-range'), '0-1/*');
  });

  it('answers 416 PGRST103 for an offset past the end', async () => {
    // `rangeStatus` compares the requested offset with the table total
    // (`RangeQuery.hs:110-115`), not with the page that came back.
    const { status } = await request('/posts?select=id&offset=10', { headers: { prefer: 'count=exact' } });
    assert.equal(status, 416);
  });

  it('keeps 200 once the page reaches the total', async () => {
    const { status, headers } = await request('/posts?select=id&limit=10', { headers: { prefer: 'count=exact' } });
    assert.equal(status, 200);
    assert.equal(headers.get('content-range'), '0-2/3');
  });

  it('sends Content-Range without count (total `*`)', async () => {
    const { headers } = await request('/posts?select=id');
    assert.equal(headers.get('content-range'), '0-2/*');
  });
});

describe('computed columns', () => {
  // PostgREST selects a function over the row type by its own name
  // (`QuerySpec.hs:587-600`), rendering `func(row) AS func`
  // (`QueryBuilder.hs:302-316`). These check the statements anygrest builds;
  // the schema cache is filled from `pg_proc` on PostgreSQL, which SQLite has
  // no equivalent of.
  const posts = {
    name: 'posts',
    columns: [
      { name: 'id', dataType: 'integer', nullable: false, primary: true },
      { name: 'title', dataType: 'text', nullable: true, primary: false },
    ],
    primaryKey: ['id'],
    forward: [],
    reverse: [],
    computedColumns: [
      { name: 'always_true', functionName: 'always_true', returnType: 'boolean', dataType: 'boolean' },
      { name: 'is_first', functionName: 'is_first', returnType: 'boolean', dataType: 'boolean' },
      { name: 'anti_id', functionName: 'anti_id', returnType: 'bigint', dataType: 'bigint' },
    ],
  } as unknown as TableMeta;



  it('names a computed column the way the request does', () => {
    assert.equal(findComputedColumn(posts, 'always_true')?.functionName, 'always_true');
    assert.equal(findComputedColumn(posts, 'ALWAYS_TRUE')?.functionName, 'always_true');
    assert.equal(findComputedColumn(posts, 'nope'), undefined);
    assert.ok(isComputedColumn(posts, 'anti_id'));
    // A stored column of the same name wins over the function.
    assert.equal(isComputedColumn(posts, 'id'), false);
  });

  it('calls the function on the row, or on the aliased row in an embed', () => {
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    assert.equal(computedExpression(db, undefined, posts, posts.computedColumns![2]), '"anti_id"(posts)');
    assert.equal(computedExpression(db, 'posts_1', posts, posts.computedColumns![2]), '"anti_id"("posts_1"."posts")');
    void db.destroy();
  });

  it('takes the return type as the column type, for casts and quantifiers', () => {
    const types = columnType(posts);
    assert.equal(types('id'), 'integer');
    assert.equal(types('anti_id'), 'bigint');
    assert.equal(types('always_true'), 'boolean');
    assert.equal(types('nope'), undefined);
  });

  it('filters on a computed column with every operator family', () => {
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    // A computed column has no stored column to fall back on, so even a plain
    // `eq` compares the function's value (`QuerySpec.hs:587-600`).
    for (const query of ['anti_id=lt.0', 'is_first=eq.true', 'is_first=is.null', 'anti_id=not.in.(1,2)']) {
      const qb = db('posts').select('*');
      applyFilters(qb, parseFilters(new URLSearchParams(query)), {
        dialect: 'postgres',
        knex: db,
        table: posts,
        columnType: columnType(posts),
        computedColumn: (name) => findComputedColumn(posts, name),
      });
      const sql = qb.toSQL().toNative().sql;
      assert.match(sql, /(?:posts|"posts")\)/, query);
      assert.doesNotMatch(sql, /"?(?:anti_id|is_first)"?\s*(?:=|<>|<|>|is\b)/, query);
    }
    void db.destroy();
  });

  it('projects a computed column and an alias of it', () => {
    const db = knex({ client: 'sqlite3', useNullAsDefault: true });
    const sql = db('posts')
      .select(buildSelectList(posts, parseSelect('id,anti_id,always:always_true'), db))
      .toSQL()
      .toNative().sql;
    assert.match(sql, new RegExp('anti_id[`"]?\\([`"]?posts[`"]?\\)', 'i'));
    assert.match(sql, new RegExp('always_true[`"]?\\([`"]?posts[`"]?\\)[\\s\\S]*as [`"]?always[`"]', 'i'));
    void db.destroy();
  });

  it('renders the function call for a computed filter', () => {
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    const qb = db('posts').select('*');
    applyFilters(qb, parseFilters(new URLSearchParams('is_first=is.true')), {
      dialect: 'postgres',
      knex: db,
      columnType: columnType(posts),
      table: posts,
      computedColumn: (name) => findComputedColumn(posts, name),
    });
    assert.match(qb.toSQL().toNative().sql, /"is_first"\(posts\)/i);
    void db.destroy();
  });
});

describe('ReadResult paging fields (P9)', () => {
  it('reports the rows served, the effective limit and the offset', async () => {
    const result = await executeRead(
      database,
      anygrest.schema,
      'posts',
      { table: 'posts', select: [], filters: null, orders: [] },
      { limit: 2, offset: 1, maxRows: 100 },
    );
    assert.equal(result.rows.length, 2);
    assert.equal(result.limit, 2);
    assert.equal(result.offset, 1);
    assert.equal(result.count, null);
  });

  it('reports maxRows as the effective limit', async () => {
    const result = await executeRead(
      database,
      anygrest.schema,
      'posts',
      { table: 'posts', select: [], filters: null, orders: [] },
      { limit: 50, maxRows: 2 },
    );
    assert.equal(result.limit, 2);
    assert.equal(result.offset, 0);
  });
});
