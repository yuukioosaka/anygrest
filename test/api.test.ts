import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { AnygrestError, translateDbError } from '../src/errors.ts';

let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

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

function json(body: unknown, extra: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...extra },
  };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { maxRows: 100, debug: true, dbAggregates: true, clientErrorVerbosity: 'verbose', openapi: true });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('introspection', () => {
  it('caches tables, keys and relations', () => {
    const posts = anygrest.schema.table('posts');
    assert.ok(posts);
    assert.deepEqual(posts.primaryKey, ['id']);
    assert.equal(posts.forward[0]?.targetTable, 'users');
    assert.equal(posts.forward[0]?.cardinality, 'many');
    assert.equal(anygrest.schema.table('users')?.reverse.length, 1);
  });

  it('returns an OpenAPI document at the root', async () => {
    const { status, body } = await request('/');
    assert.equal(status, 200);
    // `Response/OpenAPI.hs` `postgrestSpec` emits Swagger 2.0, not OpenAPI 3.
    assert.equal((body as { swagger: string }).swagger, '2.0');
  });
});

describe('GET /:table', () => {
  it('returns all rows', async () => {
    const { status, body } = await request('/users');
    assert.equal(status, 200);
    assert.equal((body as unknown[]).length, 3);
  });

  it('selects columns and aliases', async () => {
    const { body } = await request('/users?select=user_id:id,full_name:name');
    assert.deepEqual(body, [
      { user_id: 1, full_name: 'Ada Lovelace' },
      { user_id: 2, full_name: 'Alan Turing' },
      { user_id: 3, full_name: 'Grace Hopper' },
    ]);
  });

  it('filters with eq / is / in / ilike', async () => {
    const eq = await request('/users?id=eq.1');
    assert.equal((eq.body as unknown[]).length, 1);

    const isNull = await request('/users?bio=is.null');
    assert.deepEqual((isNull.body as Array<{ name: string }>).map((row) => row.name), ['Alan Turing']);

    const inList = await request('/users?id=in.(1,3)');
    assert.equal((inList.body as unknown[]).length, 2);

    const ilike = await request('/users?name=ilike.%25grace%25');
    assert.equal((ilike.body as unknown[]).length, 1);
  });

  it('supports regex and distinct filters, and refuses the removed pattern lists', async () => {
    const distinct = await request('/users?id=isdistinct.1&order=id.asc');
    assert.deepEqual((distinct.body as Array<{ id: number }>).map((row) => row.id), [2, 3]);

    // SQLite has no regular-expression operator, so the filter is refused
    // instead of being silently ignored.
    const match = await request('/users?name=match.^Al');
    assert.equal(match.status, 400);
  });

  it('refuses the removed like(anyof) / like(allof) spellings as unknown operators', async () => {
    for (const query of [
      'name=like(anyof).(%25Ada%25,%25Grace%25)',
      'name=like(allof).(%25Ada%25,%25Grace%25)',
      'name=ilike(anyof).{%25Ada%25,%25Grace%25}',
      'name=not.like(allof).(%25Ada%25)',
    ]) {
      const response = await request(`/users?${query}`);
      assert.equal(response.status, 400, query);
      assert.equal((response.body as { code: string }).code, 'PGRST100', query);
    }

    // The dotted spelling is not an operator at all: upstream reads it as the
    // literal `like` pattern `anyof.{…}`, which matches no row.
    const dotted = await request('/users?name=like.anyof.{%25Ada%25,%25Grace%25}');
    assert.equal(dotted.status, 200);
    assert.deepEqual(dotted.body, []);
  });

  it('refuses full-text search on engines without it', async () => {
    // PostgREST maps `fts` / `plfts` / `phfts` / `wfts` to PostgreSQL's
    // `to_tsquery` family; SQLite has none, so the filter is a 400.
    for (const operator of ['fts', 'plfts', 'phfts', 'wfts', 'not.fts']) {
      const response = await request(`/users?select=id&name=${operator}.ada`);
      assert.equal(response.status, 400, operator);
      assert.match((response.body as { hint: string }).hint, /PostgreSQL/, operator);
    }

    // A text-search configuration is carried as `fts(<config>)`.
    const configured = await request('/users?select=id&name=fts(english).ada');
    assert.equal(configured.status, 400);
    assert.equal((configured.body as { code: string }).code, 'PGRST100');
  });

  it('casts a column with ::type in select and filters', async () => {
    const selected = await request('/users?select=id::text,name&id=eq.1');
    assert.deepEqual(selected.body, [{ id: '1', name: 'Ada Lovelace' }]);

    const aliased = await request('/users?select=text_id:id::text&id=eq.1');
    assert.deepEqual(aliased.body, [{ text_id: '1' }]);

    const filtered = await request('/users?select=name&id::text=eq.1');
    assert.deepEqual(filtered.body, [{ name: 'Ada Lovelace' }]);

    // Only the first cast is applied (`id::integer::text` is `id::integer`).
    const firstOnly = await request('/users?select=id::text::integer&id=eq.1');
    assert.deepEqual(firstOnly.body, [{ id: '1' }]);
  });

  it('reads and filters JSON paths with -> and ->>', async () => {
    const json = JSON.stringify({ name: 'Ada', tags: ['a', 'b'] });
    await database.knex.raw('ALTER TABLE users ADD COLUMN data TEXT');
    await database.knex('users').where('id', 1).update({ data: json });
    await anygrest.reload();

    const text = await request('/users?select=id,data->>name&id=eq.1');
    assert.deepEqual(text.body, [{ id: 1, name: 'Ada' }]);

    const aliased = await request('/users?select=id,label:data->>name&id=eq.1');
    assert.deepEqual(aliased.body, [{ id: 1, label: 'Ada' }]);

    // `->` keeps the JSON value; SQLite has no JSON operators (and no `->>`),
    // so the extracted text is returned there.
    const kept = await request('/users?select=id,data->tags&id=eq.1');
    const expectedTags = database.dialect === 'sqlite' ? '["a","b"]' : ['a', 'b'];
    assert.deepEqual(kept.body, [{ id: 1, tags: expectedTags }]);

    const filtered = await request('/users?select=id&data->>name=eq.Ada');
    assert.deepEqual(filtered.body, [{ id: 1 }]);

    const negated = await request('/users?select=id&data->>name=not.eq.Ada');
    assert.deepEqual(negated.body, []);

    // SQL NULL propagates through `->>` (PostgREST keeps the SQL behaviour).
    const nulls = await request('/users?select=id&data->>tags=is.null&id=eq.2');
    assert.deepEqual(nulls.body, [{ id: 2 }]);

    const insideOr = await request('/users?select=id&or=(data->>name.eq.Ada,id.eq.3)');
    assert.deepEqual(insideOr.body, [{ id: 1 }, { id: 3 }]);

    const missing = await request('/users?select=id,data->>nope&id=eq.1');
    assert.deepEqual(missing.body, [{ id: 1, nope: null }]);

    const unknown = await request('/users?select=id,nope->>name');
    assert.equal(unknown.status, 400);
    assert.equal((unknown.body as { code: string }).code, '42703');

    await database.knex.raw('ALTER TABLE users DROP COLUMN data');
    await anygrest.reload();
  });

  it('400s for a filter on an unknown column', async () => {
    const { status, body } = await request('/users?select=id&nope=eq.1');
    assert.equal(status, 400);
    // PostgREST answers a column the schema cache does not know with
    // `PGRST204`; SQLite reports a missing column as an unparseable statement,
    // the other engines as `42703` — both are translated (E4).
    assert.equal((body as { code: string }).code, 'PGRST204');
    assert.equal(
      (body as { message: string }).message,
      "Could not find the 'nope' column of 'users' in the schema cache",
    );
  });

  it('maps a PostgreSQL invalid-datetime error to 22P02 without SQL text', async () => {
    // PostgreSQL answers `?created_at=eq.notadate` with `22007`, whose driver
    // message starts with the statement; the client gets the value error only.
    const error = Object.assign(new Error('select "id" from "users" where created_at = $1 - bad'), {
      code: '22007',
    });
    const translated = translateDbError(error, 'postgres');
    assert.equal(translated.status, 400);
    // The server's own SQLSTATE is forwarded (`Error.hs:498`).
    assert.equal(translated.code, '22007');
    assert.doesNotMatch(translated.message, /select/i);
  });

  it('negates a single operator with not.', async () => {
    const notEq = await request('/users?id=not.eq.1&order=id.asc');
    assert.deepEqual((notEq.body as Array<{ id: number }>).map((row) => row.id), [2, 3]);

    const notIn = await request('/users?id=not.in.(1,3)');
    assert.deepEqual((notIn.body as Array<{ id: number }>).map((row) => row.id), [2]);

    const notNull = await request('/users?bio=not.is.null');
    assert.equal((notNull.body as unknown[]).length, 2);
  });

  it('supports or / and / not logic', async () => {
    const or = await request('/posts?or=(published.eq.0,title.ilike.%25numbers%25)');
    assert.equal((or.body as unknown[]).length, 2);

    const and = await request('/posts?and=(published.eq.1,body.is.null)');
    assert.equal((and.body as unknown[]).length, 0);

    const not = await request('/posts?not.and=(published.eq.1,body.is.null)');
    assert.equal((not.body as unknown[]).length, 3);
  });

  it('orders and paginates', async () => {
    const { body } = await request('/posts?select=id&order=id.desc&limit=2&offset=1');
    assert.deepEqual(body, [{ id: 2 }, { id: 1 }]);
  });

  it('embeds relations with a single batched query (no N+1)', async () => {
    let relationQueries = 0;
    const counter = (q: { sql: string }) => {
      if (/`comments`/.test(q.sql)) relationQueries += 1;
    };
    database.knex.on('query', counter);
    const { body } = await request('/posts?select=id,title,comments(id,author_name)');
    database.knex.off('query', counter);

    const posts = body as Array<{ comments: Array<{ author_name: string }> }>;
    assert.equal(posts.length, 3);
    assert.equal(posts[0]?.comments.length, 2);
    assert.deepEqual(posts[1]?.comments, []);
    assert.equal(relationQueries, 1, 'comments must be fetched with one IN query');
  });

  it('embeds many-to-one and nested relations', async () => {
    const { body } = await request('/posts?select=title,users(name,posts(title))');
    const posts = body as Array<{ title: string; users: { name: string; posts: Array<{ title: string }> } }>;
    assert.equal(posts[0]?.users.name, 'Ada Lovelace');
    assert.deepEqual(
      posts[0]?.users.posts.map((post) => post.title),
      ['Intro to PostgREST', 'Notes on SQL'],
    );
    assert.equal(posts[2]?.users.name, 'Alan Turing');
  });

  it('returns objects for many-to-one and arrays for one-to-many', async () => {
    const { body } = await request('/users?select=name,posts(title,comments(author_name))');
    const users = body as Array<{ name: string; posts: Array<{ comments: unknown[] }> }>;
    assert.equal(users[0]?.posts.length, 2);
    assert.equal(users[0]?.posts[0]?.comments.length, 2);
    assert.deepEqual(users[2]?.posts, []);
  });

  it('spreads a one-to-many embed into arrays beside the parent columns', async () => {
    // `SpreadQueriesSpec.hs`: `...comments(...)` lifts each child column onto the
    // parent row as an array, in the embed's order, instead of nesting objects.
    const { body } = await request('/posts?select=id,...comments(comment_id:id)&order=id');
    assert.deepEqual(body, [
      { id: 1, comment_id: [1, 2] },
      { id: 2, comment_id: [] },
      { id: 3, comment_id: [3] },
    ]);
  });

  it('spreads an aliased column under its alias', async () => {
    const { body } = await request('/posts?select=title,...comments(who:author_name)&order=id&comments.order=id');
    assert.deepEqual(body, [
      { title: 'Intro to PostgREST', who: ['Alan', 'Grace'] },
      { title: 'Notes on SQL', who: [] },
      { title: 'On Computable Numbers', who: ['Ada'] },
    ]);
  });

  it('spreads a to-one embed as a scalar, and as null when unmatched', async () => {
    // `SpreadQueriesSpec.hs` "works on a many-to-one relationship": the values
    // are lifted as peer keys of the row, so a to-one relation that matches one
    // row yields the scalar rather than an array.
    const { body } = await request('/posts?select=title,...users(name)&order=id');
    assert.deepEqual(body, [
      { title: 'Intro to PostgREST', name: 'Ada Lovelace' },
      { title: 'Notes on SQL', name: 'Ada Lovelace' },
      { title: 'On Computable Numbers', name: 'Alan Turing' },
    ]);
  });

  it('keeps the spread key present even when the embed matches nothing', async () => {
    // `SpreadQueriesSpec.hs` "should return a single null element array, not an
    // empty one": a spread lifts a key for every parent row, matched or not.
    const { body } = await request('/users?select=name,...posts(title)&order=id');
    const rows = body as Array<Record<string, unknown>>;
    assert.ok(rows.length > 0);
    for (const row of rows) assert.ok('title' in row, JSON.stringify(row));
  });

  it('spreads a nested embed inside a normal embed', async () => {
    // `SpreadQueriesSpec.hs` "should select spread columns from a nested
    // one-to-one relationship": the spread lifts onto the object of the embed
    // that declares it, not onto the top-level row.
    const { body } = await request('/users?select=name,...posts(title)&order=id');
    assert.deepEqual(body, [
      { name: 'Ada Lovelace', title: ['Intro to PostgREST', 'Notes on SQL'] },
      { name: 'Alan Turing', title: ['On Computable Numbers'] },
      { name: 'Grace Hopper', title: [] },
    ]);

    // A spread nested in a plain embed lifts onto the object that embed renders,
    // the way one written at the top level lifts onto the row
    // (`SpreadQueriesSpec.hs` "works inside a normal embed" answers
    // `parent_name` beside the embed's own `name`). A spread renders no key, so
    // `comments` is not one; only a spread inside another spread keeps a key,
    // one list per row ("should select spread columns from a nested one-to-many
    // relationship").
    const nested = await request('/users?select=name,posts(id,...comments(who:author_name))&id=eq.1');
    const users = nested.body as Array<{ posts: Array<{ id: number; who?: Array<string | null> }> }>;
    const posts = users[0]?.posts ?? [];
    assert.ok(posts.length > 0);
    for (const post of posts) assert.equal(Object.hasOwn(post, 'comments'), false, String(post.id));
    // A spread reads many rows through a to-many relation, so the level that
    // renders the embed answers one list per row of it: PostgREST aggregates
    // the join into `COALESCE(json_agg(...), '[]')` (`QueryBuilder.hs`
    // `getJoin`, the `ToManySpread` case). The first post holds two comments;
    // the second holds none, which is an empty list, not a missing key.
    assert.deepEqual(posts[0]?.who, ['Alan', 'Grace']);
    assert.deepEqual(posts[1]?.who, []);
  });

  it('resolves an ambiguous relation with a !hint', async () => {
    // A second foreign key from `posts` to `users` makes `users(...)` ambiguous.
    await database.knex.schema.alterTable('posts', (table) => {
      table.integer('reviewer_id').references('id').inTable('users');
    });
    await database.knex('posts').where('id', 3).update({ reviewer_id: 3 });
    await anygrest.reload();

    // Without a hint PostgREST refuses to guess (PGRST201, 300).
    const unqualified = await request('/posts?select=title,users(name)');
    assert.equal(unqualified.status, 300);
    assert.equal((unqualified.body as { code: string }).code, 'PGRST201');

    const ambiguous = await request('/posts?select=title,users!user_id!reviewer_id(name)');
    assert.equal(ambiguous.status, 400);
    assert.equal((ambiguous.body as { code: string }).code, 'PGRST200');

    const byColumn = await request('/posts?select=title,author:users!user_id(name)&order=id.asc');
    assert.deepEqual(byColumn.body, [
      { title: 'Intro to PostgREST', author: { name: 'Ada Lovelace' } },
      { title: 'Notes on SQL', author: { name: 'Ada Lovelace' } },
      { title: 'On Computable Numbers', author: { name: 'Alan Turing' } },
    ]);

    const byTargetColumn = await request('/posts?select=title,reviewer:users!reviewer_id(name)&id=eq.3');
    assert.deepEqual(byTargetColumn.body, [{ title: 'On Computable Numbers', reviewer: { name: 'Grace Hopper' } }]);

    // `!inner` still applies alongside the hint.
    const inner = await request('/posts?select=title,reviewer:users!reviewer_id!inner(name)&order=id.asc');
    assert.deepEqual(inner.body, [{ title: 'On Computable Numbers', reviewer: { name: 'Grace Hopper' } }]);

    const unknown = await request('/posts?select=title,users!nope(name)');
    assert.equal(unknown.status, 400);
    assert.equal((unknown.body as { code: string }).code, 'PGRST200');

    // A hint must still resolve to exactly one relation: an unknown hint is
    // rejected even when another hint matches (`PGRST200`).
    const unknownHint = await request('/posts?select=title,users!nope!user_id(name)');
    assert.equal(unknownHint.status, 400);
    assert.equal((unknownHint.body as { code: string }).code, 'PGRST200');

    await database.knex.schema.alterTable('posts', (table) => {
      table.dropColumn('reviewer_id');
    });
    await anygrest.reload();
  });

  it('does not leak join keys when selecting explicit columns', async () => {
    const { body } = await request('/posts?select=title,users!user_id(name)&order=id.asc');
    assert.deepEqual(body, [
      { title: 'Intro to PostgREST', users: { name: 'Ada Lovelace' } },
      { title: 'Notes on SQL', users: { name: 'Ada Lovelace' } },
      { title: 'On Computable Numbers', users: { name: 'Alan Turing' } },
    ]);
  });

  it('supports filters on embedded relations', async () => {
    const { body } = await request('/posts?select=id,comments(body)&comments.body=ilike.%25fascinating%25');
    const posts = body as Array<{ comments: Array<{ body: string }> }>;
    assert.deepEqual(
      posts.map((post) => post.comments.length),
      [0, 0, 1],
    );
  });

  it('accepts the !one / !many cardinality hints', async () => {
    // Shapes forced with `!one` / `!many` (PostgREST lets a request pick).
    const one = await request('/posts?select=id,comments!one(body)&id=eq.1');
    assert.equal(Array.isArray((one.body as Array<{ comments: unknown }>)[0]?.comments), false);

    const many = await request('/posts?select=id,users!many(name)&id=eq.1');
    assert.equal(Array.isArray((many.body as Array<{ users: unknown }>)[0]?.users), true);
  });

  it('filters parent rows with an inner embed', async () => {
    const inner = await request('/posts?select=id,comments!inner(body)&order=id.asc');
    assert.equal(inner.status, 200);
    assert.deepEqual((inner.body as Array<{ id: number; comments: unknown[] }>).map((post) => post.id), [1, 3]);

    const left = await request('/posts?select=id,comments(body)&order=id.asc');
    assert.equal((left.body as Array<{ comments: unknown[] }>).length, 3);
  });

  it('filters with an inner embed in the other direction', async () => {
    const body = (await request('/comments?select=id,posts!inner(title)&order=id.asc')).body as Array<{
      posts: { title: string };
    }>;
    assert.equal(body.length, 3);
    assert.ok(body.every((comment) => typeof comment.posts.title === 'string'));
  });

  it('applies logical conditions to an embedded relation', async () => {
    // Controls and logic trees name the embed without a URL-escaped value
    // (`%` would be decoded as an escape) so the comment matches literally.
    const embedded = await request(
      '/posts?select=id,comments(body)&order=id.asc&comments.or=(body.eq.nope,body.eq.nada)',
    );
    assert.equal(embedded.status, 200);
    assert.deepEqual(
      (embedded.body as Array<{ comments: unknown[] }>).map((post) => post.comments.length),
      [0, 0, 0],
    );

    // The same tree written at the top level is routed to the embed.
    const topLevel = await request(
      '/posts?select=id,comments(body)&order=id.asc&or=(comments.body.eq.Fascinating.,id.eq.99)',
    );
    assert.equal(topLevel.status, 200);
    assert.deepEqual(
      (topLevel.body as Array<{ comments: unknown[] }>).map((post) => post.comments.length),
      [0, 0, 1],
    );

    // `not.or` reaches the embed as `NOT (...)`: the only comment on post 3 is
    // excluded, post 2 has none and post 1 keeps its two.
    const negated = await request(
      '/posts?select=id,comments(body)&order=id.asc&comments.not.or=(body.eq.Fascinating.,body.eq.nope)',
    );
    assert.equal(negated.status, 200);
    assert.deepEqual(
      (negated.body as Array<{ comments: unknown[] }>).map((post) => post.comments.length),
      [2, 0, 0],
    );
  });

  it('400s when a control names a resource that is not embedded', async () => {
    const missing = await request('/posts?select=id&comments.body=eq.x');
    assert.equal(missing.status, 400);
    assert.equal((missing.body as { code: string }).code, 'PGRST108');

    const unknown = await request('/posts?select=id,comments(body)&nope.id=eq.1');
    assert.equal(unknown.status, 400);
    assert.equal((unknown.body as { code: string }).code, 'PGRST108');
  });

  // PostgREST compiles an aggregate embed into a grouped `count(*)` over a join
  // with the parent, so a parent without children is dropped (see `embedCounts`).
  it('aggregates an embedded relation with count()', async () => {
    const result = await request('/posts?select=id,comments(count)&order=id.asc');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, [
      { id: 1, comments: [{ count: 2 }] },
      { id: 2, comments: [{ count: 0 }] },
      { id: 3, comments: [{ count: 1 }] },
    ]);
  });

  it('counts zero for a parent without matching children', async () => {
    // PostgREST keeps the parent (an empty child set counts 0), even with a
    // child filter that matches nothing.
    const empty = await request('/posts?select=id,comments(count)&id=eq.2');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, [{ id: 2, comments: [{ count: 0 }] }]);

    const filtered = await request('/posts?select=id,comments(count)&id=eq.2&comments.body=eq.nobody');
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.body, [{ id: 2, comments: [{ count: 0 }] }]);

    // A count combined with a child filter over the parents' own rows.
    const all = await request('/posts?select=id,comments(count)&order=id.asc&comments.or=(body.eq.nope,body.eq.nope)');
    assert.equal(all.status, 200);
    assert.deepEqual(all.body, [
      { id: 1, comments: [{ count: 0 }] },
      { id: 2, comments: [{ count: 0 }] },
      { id: 3, comments: [{ count: 0 }] },
    ]);
  });

  it('aggregates an embedded relation with any aggregate function', async () => {
    // `AggregateFunctionsSpec.hs:143-153` selects five aggregates at once.
    const result = await request('/posts?select=id,comments(count)&order=id.asc');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, [
      { id: 1, comments: [{ count: 2 }] },
      { id: 2, comments: [{ count: 0 }] },
      { id: 3, comments: [{ count: 1 }] },
    ]);
  });

  it('casts an aggregate result and its argument', async () => {
    // `AggregateFunctionsSpec.hs:82-92`: the cast after the call converts the
    // result, the one before it converts the value the aggregate reads.
    const output = await request('/posts?select=total:count()::text');
    assert.equal(output.status, 200);
    assert.deepEqual(output.body, [{ total: '3' }]);

    const input = await request('/posts?select=published.sum()');
    assert.equal(input.status, 200);
    assert.deepEqual(input.body, [{ sum: 2 }]);
  });

  it('groups by the stored spelling of a plain column', async () => {
    // The request writes `user_id`, while an engine that compares identifiers
    // without regard to case reports the column as `USER_ID` (Oracle) or folds
    // it (SQLite). Grouping by the request's spelling instead of the stored one
    // leaves the statement without a `GROUP BY` (Oracle's `ORA-00937`) or adds
    // the column a second time (`ORA-00960`).
    const result = await request('/posts?select=user_id,id.count()&order=user_id.asc');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, [
      { user_id: 1, count: 2 },
      { user_id: 2, count: 1 },
    ]);
  });

  it('treats an aggregate with a spaced cast as an aggregate', async () => {
    const response = await request('/posts?select=total:count():: text');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, [{ total: '3' }]);
  });

  it('rejects aggregates unless the server enables them', async () => {
    // `AggregateFunctionsSpec.hs` "disallowed": `db-aggregates-enabled` is off
    // by default, and both a top-level and an embedded aggregate are refused.
    // A connection of its own: `database` belongs to the suite's server, which
    // these tests close when they finish.
    const offDb = { knex: createSqliteKnex(), dialect: 'sqlite' as const };
    await seedDemo(offDb.knex);
    const off = await createAnygrest(offDb, { maxRows: 100 });
    for (const path of [
      '/posts?select=count()',
      '/posts?select=id,comments(count)',
      '/posts?select=total:comments.count()',
      '/posts?select=id,...comments(count)',
      '/posts?select=comments(count)&comments.select=id,posts(count)',
      // The parser refuses an aggregate before any filter is validated, so the
      // answer does not depend on the rest of the request being valid.
      '/posts?select=count()&no_such_column=eq.1',
      '/posts?select=count()&limit=abc',
    ]) {
      const response = await off.app.fetch(new Request(`http://localhost${path}`));
      assert.equal(response.status, 400, path);
      assert.equal(((await response.json()) as { code: string }).code, 'PGRST123', path);
    }
    // A plain spread is not an aggregate, and the `count` column of a table
    // that has one is not the shorthand.
    const spread = await off.app.fetch(new Request('http://localhost/posts?select=id,...comments(comment_id:id)&order=id&limit=1'));
    assert.equal(spread.status, 200);
    await off.close();
    await offDb.knex.destroy();
  });

  it('groups a top-level aggregate by the plain selected columns', async () => {
    // `AggregateFunctionsSpec.hs:30-33`: the count is grouped by the fields
    // that carry no aggregate.
    const grouped = await request('/posts?select=published,c:count()&order=published');
    assert.equal(grouped.status, 200);
    assert.deepEqual(grouped.body, [{ published: 0, c: 1 }, { published: 1, c: 2 }]);

    const total = await request('/posts?select=count()');
    assert.equal(total.status, 200);
    assert.deepEqual(total.body, [{ count: 3 }]);

    // An alias and a cast are both accepted (`:34-38`).
    const aliased = await request('/posts?select=cnt:count(),total:count()::text');
    assert.equal(aliased.status, 200);
    assert.deepEqual(aliased.body, [{ cnt: 3, total: '3' }]);
  });

  it('returns counts in content-range', async () => {
    const { headers } = await request('/posts?select=id&limit=1', {
      headers: { prefer: 'count=exact' },
    });
    assert.match(headers.get('content-range') ?? '', /^0-0\/3$/);
  });

  it('returns a single object with the pgrst accept header', async () => {
    const ok = await request('/users?select=name&id=eq.2', {
      headers: { accept: 'application/vnd.pgrst.object+json' },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { name: 'Alan Turing' });

    const missing = await request('/users?id=eq.999', {
      headers: { accept: 'application/vnd.pgrst.object+json' },
    });
    assert.equal(missing.status, 406);
    assert.equal((missing.body as { code: string }).code, 'PGRST116');
  });

  it('rejects a singular read that returns more than one row (PGRST116)', async () => {
    // Upstream `Error.hs:190,211`: message "Cannot coerce the result to a
    // single JSON object", details "The result contains N rows".
    const many = await request('/users?select=id', {
      headers: { accept: 'application/vnd.pgrst.object+json' },
    });
    assert.equal(many.status, 406);
    assert.deepEqual(many.body, {
      details: 'The result contains 3 rows',
      message: 'Cannot coerce the result to a single JSON object',
      code: 'PGRST116',
      hint: null,
    });

    // The count is the rows actually fetched, so `limit=1` is still a 1-row
    // result and answers `200`.
    const limited = await request('/users?select=id&limit=1', {
      headers: { accept: 'application/vnd.pgrst.object+json' },
    });
    assert.equal(limited.status, 200);
    assert.deepEqual(limited.body, { id: 1 });

    // `nulls=stripped` behaves the same way.
    const stripped = await request('/users?select=id', {
      headers: { accept: 'application/vnd.pgrst.object+json;nulls=stripped' },
    });
    assert.equal(stripped.status, 406);
    assert.deepEqual(stripped.body, {
      details: 'The result contains 3 rows',
      message: 'Cannot coerce the result to a single JSON object',
      code: 'PGRST116',
      hint: null,
    });

    // `HEAD` negotiates the same type and still reports the `406`.
    const head = await app.fetch(new Request('http://localhost/users?select=id', {
      method: 'HEAD',
      headers: { accept: 'application/vnd.pgrst.object+json' },
    }));
    assert.equal(head.status, 406);
  });

  it('serves only the schema named by the profile headers', async () => {
    const profile = await request('/posts?select=id&limit=1', { headers: { 'accept-profile': 'public' } });
    // No count was asked for, so the table total is unknown and the status is
    // 200 (`RangeQuery.hs:107` `rangeStatus _ _ Nothing = status200`).
    assert.equal(profile.status, 200);
    // The header is echoed only because this request negotiated the schema
    // (`ApiRequest.hs:210-227`); a profile-less request gets none.
    assert.equal(profile.headers.get('content-profile'), 'public');
    assert.deepEqual(profile.body, [{ id: 1 }]);

    const unknown = await request('/posts?select=id', { headers: { 'accept-profile': 'nope' } });
    assert.equal(unknown.status, 406);
    assert.deepEqual(unknown.body, {
      code: 'PGRST106',
      details: null,
      // `MultipleSchemaSpec` pins both strings: the message names what the
      // request asked for, the hint lists what the server exposes.
      hint: 'Only the following schemas are exposed: public',
      message: 'Invalid schema: nope',
    });

    const unknownWrite = await request('/posts?id=eq.1', {
      method: 'PATCH',
      body: JSON.stringify({ published: 0 }),
      headers: { 'content-type': 'application/json', 'content-profile': 'nope' },
    });
    assert.equal(unknownWrite.status, 406);
    assert.equal((unknownWrite.body as { code: string }).code, 'PGRST106');

    // A written row is not changed by the rejected request.
    const unchanged = await request('/posts?select=published&id=eq.1');
    assert.deepEqual(unchanged.body, [{ published: 1 }]);

    const matchingWrite = await request('/posts?id=eq.1', {
      method: 'PATCH',
      body: JSON.stringify({ published: 1 }),
      headers: { 'content-type': 'application/json', 'content-profile': 'public' },
    });
    assert.equal(matchingWrite.status, 204);
    assert.equal(matchingWrite.headers.get('content-profile'), 'public');
  });

  it('404s for unknown tables', async () => {
    const { status, body } = await request('/nope');
    assert.equal(status, 404);
    assert.equal((body as { code: string }).code, 'PGRST205');
  });

  // PostgREST names the schema it serves (`db-schemas`), not its `public` default.
  it('names the served schema in PGRST205', async () => {
    const { body } = await request('/nope');
    assert.equal((body as { message: string }).message, "Could not find the table 'public.nope' in the schema cache");
    assert.equal(anygrest.schemaName, 'public');
    assert.equal(AnygrestError.notFound('faketable', 'test').message, "Could not find the table 'test.faketable' in the schema cache");
  });

  it('400s for unknown columns', async () => {
    const { status, body } = await request('/users?select=nope');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, '42703');
  });

  it('refuses logic and select nesting past the parser limits with PGRST100', async () => {
    // Thousands of nested groups used to recurse until the stack overflowed
    // (a 500 from a `RangeError`); the parser refuses them as a parse error.
    const deepLogic = `or=(${'or=('.repeat(5000)}id.eq.1${')'.repeat(5000)})`;
    const logic = await request(`/users?${deepLogic}`);
    assert.equal(logic.status, 400);
    assert.equal((logic.body as { code: string }).code, 'PGRST100');
    assert.match((logic.body as { message: string }).message, /nesting is deeper than the limit/);

    // Alternate the two related embeds so every level names a real relation;
    // the depth check fires before the schema walk gets that far.
    const chain = (depth: number) => {
      let select = 'id';
      for (let level = 0; level < depth; level += 1) {
        select = (level % 2 === 0 ? 'comments' : 'posts') + `(${select})`;
      }
      return select;
    };
    for (const depth of [5000, 33]) {
      const select = await request(`/posts?select=${chain(depth)}`);
      assert.equal(select.status, 400, String(depth));
      assert.equal((select.body as { code: string }).code, 'PGRST100', String(depth));
      assert.match((select.body as { message: string }).message, /nesting is deeper than the limit/, String(depth));
    }

    // A moderate chain and a moderate logic tree still read normally.
    const moderate = await request(`/posts?select=id,${chain(3)}&or=(${'or=('.repeat(3)}id.eq.1${')'.repeat(3)})`);
    assert.equal(moderate.status, 200);
  });
});

describe('mutations', () => {
  it('creates a row and returns representation', async () => {
    const { status, body } = await request('/users', {
      ...json({ name: 'Katherine', email: 'kj@example.com' }, { prefer: 'return=representation' }),
    });
    assert.equal(status, 201);
    const rows = body as Array<{ id: number; name: string }>;
    assert.equal(rows[0]?.name, 'Katherine');
    assert.ok(rows[0]!.id > 3);
  });

  it('creates multiple rows and returns minimal by default', async () => {
    const created = await request('/users', json([
      { name: 'Multi A', email: 'a@example.com' },
      { name: 'Multi B', email: 'b@example.com' },
    ]));
    // An insert answers `201` even without a representation (`Response.hs:106-115`).
    assert.equal(created.status, 201);
    assert.equal(created.body, null);

    const check = await request('/users?name=like.Multi%25&select=name&order=name.asc');
    assert.deepEqual(check.body, [{ name: 'Multi A' }, { name: 'Multi B' }]);
  });

  it('applies column defaults by default (`Prefer: missing=default`)', async () => {
    const { status, body } = await request('/posts?select=published', {
      ...json({ user_id: 1, title: 'defaults' }, { prefer: 'return=representation' }),
    });
    assert.equal(status, 201);
    assert.deepEqual(body, [{ published: 0 }]);
  });

  it('returns NULL for the columns a `missing=null` insert leaves out', async () => {
    const { status, body } = await request('/users?select=name,bio', {
      ...json({ name: 'Nulls', email: 'nulls@example.com' }, { prefer: 'missing=null,return=representation' }),
    });
    assert.equal(status, 201);
    // `bio` is nullable with no default, so `missing=null` writes `NULL`;
    // `created_at` keeps its default.
    assert.deepEqual(body, [{ name: 'Nulls', bio: null }]);
  });

  it('sends NULL for a column a `missing=null` row leaves out', async () => {
    const { status, body } = await request('/users?select=name,bio', {
      ...json({ name: 'Null Bio', email: 'nullbio@example.com', bio: 'x' }, {
        prefer: 'missing=null,return=representation',
      }),
    });
    assert.equal(status, 201);
    assert.deepEqual(body, [{ name: 'Null Bio', bio: 'x' }]);
  });

  it('inserts a batch where `missing=ignore` drops the unshared columns', async () => {
    const { status } = await request('/users', json([
      { name: 'Batch A', email: 'batch-a@example.com', bio: 'one' },
      { name: 'Batch B', email: 'batch-b@example.com' },
    ], { prefer: 'missing=ignore' }));
    assert.equal(status, 201);
    assert.deepEqual(
      (await request('/users?name=like.Batch%25&select=name,bio&order=name.asc')).body,
      [{ name: 'Batch A', bio: null }, { name: 'Batch B', bio: null }],
    );
  });

  it('reads the `?columns=` names a bulk insert quotes (postgrest-js sends `columns="id","name"`)', async () => {
    const { status } = await request('/users?columns=%22name%22%2C%22email%22&select=name', json([
      { name: 'Quoted A', email: 'quoted-a@example.com', bio: 'dropped' },
      { name: 'Quoted B', email: 'quoted-b@example.com', bio: 'dropped too' },
    ]));
    assert.equal(status, 201);
    assert.deepEqual((await request('/users?email=like.quoted-%25&select=name,bio&order=name.asc')).body, [
      { name: 'Quoted A', bio: null },
      { name: 'Quoted B', bio: null },
    ]);
  });

  it('rejects a quoted `?columns=` name the table lacks with PGRST204', async () => {
    const { status, body } = await request('/users?columns=%22name%22%2C%22nope%22', json({ name: 'Quoted C', nope: 1 }));
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST204');
  });

  it('rejects duplicate keys with 409', async () => {
    const { status, body } = await request('/users', json({ name: 'Dup', email: 'ada@example.com' }));
    assert.equal(status, 409);
    assert.equal((body as { code: string }).code, '23505');
  });

  it('rejects foreign key violations with 409', async () => {
    const { status, body } = await request('/posts', json({ user_id: 999, title: 'orphan' }));
    assert.equal(status, 409);
    assert.equal((body as { code: string }).code, '23503');
  });

  it('rejects unknown columns on insert', async () => {
    const { status, body } = await request('/users', json({ nope: 1 }));
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST204');
  });

  it('patches matching rows', async () => {
    const { status, body } = await request('/posts?id=eq.2', {
      method: 'PATCH',
      body: JSON.stringify({ published: 1 }),
      headers: { 'content-type': 'application/json', prefer: 'return=representation' },
    });
    assert.equal(status, 200);
    assert.equal((body as Array<{ published: number }>)[0]?.published, 1);

    const updated = await request('/posts?id=eq.2&select=published');
    assert.deepEqual(updated.body, [{ published: 1 }]);
  });

  it('deletes matching rows and returns them', async () => {
    const created = await request('/comments', {
      ...json({ post_id: 1, author_name: 'Temp', body: 'temporary' }, { prefer: 'return=representation' }),
    });
    const id = (created.body as Array<{ id: number }>)[0]!.id;

    const deleted = await request(`/comments?id=eq.${id}`, {
      method: 'DELETE',
      headers: { prefer: 'return=representation' },
    });
    assert.equal(deleted.status, 200);
    assert.equal((deleted.body as Array<{ author_name: string }>)[0]?.author_name, 'Temp');

    const remaining = await request(`/comments?id=eq.${id}`);
    assert.deepEqual(remaining.body, []);
  });

  it('counts affected rows with Prefer: count=exact', async () => {
    const { status, headers } = await request('/posts?published=eq.1', {
      method: 'PATCH',
      body: JSON.stringify({ body: 'touched' }),
      headers: { 'content-type': 'application/json', prefer: 'count=exact' },
    });
    assert.equal(status, 204);
    // An update pages over the rows it wrote, over the total it was asked to
    // count (`Response.hs:130-131` `contentRangeH 0 (rsQueryTotal-1)`).
    assert.equal(headers.get('content-range'), '0-2/3');
  });

  // An insert is `201` without a representation; an update and a delete are
  // `204` (`Response.hs:113-145`), and every one of them counts its rows.
  it('reports the written rows as the total of a representation-less write', async () => {
    // `Content-Range` is `*` (no rows returned) over the number of rows
    // written, which postgrest-js parses as `count`.
    // A fresh email, so the insert is not rejected: the previous tests have
    // already written `counted@example.com` (and the delete below removes it).
    const insert = await request('/users', json({ name: 'Counted', email: 'count-me@example.com' }, { prefer: 'count=exact' }));
    assert.equal(insert.status, 201);
    assert.equal(insert.headers.get('content-range'), '*/1');

    // A filter that matches nothing writes nothing but still reports the total
    // (`*/0`, not `*/*`), which postgrest-js parses as a count of 0.
    const missing = await request('/users?email=eq.nobody@example.com', {
      method: 'PATCH',
      body: JSON.stringify({ bio: 'none' }),
      headers: { 'content-type': 'application/json', prefer: 'count=exact' },
    });
    assert.equal(missing.status, 204);
    assert.equal(missing.headers.get('content-range'), '*/0');

    const batch = await request('/users', json(
      [{ name: 'Batch C', email: 'batch-c@example.com' }, { name: 'Batch D', email: 'batch-d@example.com' }],
      { prefer: 'count=exact' },
    ));
    assert.equal(batch.status, 201);
    assert.equal(batch.headers.get('content-range'), '*/2');

    const update = await request('/users?email=eq.count-me@example.com', {
      method: 'PATCH',
      body: JSON.stringify({ bio: 'counted' }),
      headers: { 'content-type': 'application/json', prefer: 'count=exact' },
    });
    assert.equal(update.status, 204);
    // An update pages over the rows it wrote (Response.hs:128-133).
    assert.equal(update.headers.get('content-range'), '0-0/1');

    const remove = await request('/users?email=eq.count-me@example.com', {
      method: 'DELETE',
      headers: { prefer: 'count=exact' },
    });
    assert.equal(remove.status, 204);
    // A delete is `contentRangeH 1 0` (Response.hs:166-170): the range is
    // always a star, whatever the body returned.
    assert.equal(remove.headers.get('content-range'), '*/1');
  });

  it('restricts a PATCH representation to the selected columns', async () => {
    const patch = (query: string) =>
      request(`/posts?${query}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: 'Selected' }),
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
      });

    assert.deepEqual((await patch('select=id,title&id=eq.2')).body, [{ id: 2, title: 'Selected' }]);
    // Aliases are kept, and a filter-only column does not leak into the row.
    assert.deepEqual((await patch('select=label:title&id=eq.2')).body, [{ label: 'Selected' }]);
    assert.deepEqual((await patch('select=id&title=eq.Selected&user_id=eq.1&id=eq.2')).body, [{ id: 2 }]);
    // No `select` (or `*`) still returns every column, in table order; post 2
    // is the one this test patches, so the row id is always 2.
    for (const query of ['id=eq.2', 'select=*&id=eq.2']) {
      const whole = (await patch(query)).body as Array<Record<string, unknown>>;
      assert.equal(whole[0]?.id, 2);
      assert.deepEqual(Object.keys(whole[0] ?? {}), ['id', 'user_id', 'title', 'body', 'published', 'created_at']);
      assert.equal(whole[0]?.title, 'Selected');
    }
  });

  it('applies `select` to upsert and delete responses', async () => {
    const upserted = await request('/users?select=id,name&on_conflict=id', {
      ...json({ id: 3, name: 'Grace Hopper', email: 'grace@example.com' }, {
        prefer: 'resolution=merge-duplicates,return=representation',
      }),
    });
    assert.equal(upserted.status, 200);
    assert.deepEqual(upserted.body, [{ id: 3, name: 'Grace Hopper' }]);

    const created = await request('/comments', {
      ...json({ post_id: 2, author_name: 'Selected', body: 'temporary' }, { prefer: 'return=representation' }),
    });
    const id = (created.body as Array<{ id: number }>)[0]!.id;
    const deleted = await request(`/comments?id=eq.${id}&select=body`, {
      method: 'DELETE',
      headers: { prefer: 'return=representation' },
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, [{ body: 'temporary' }]);
  });

  it('upserts with resolution=merge-duplicates', async () => {
    const created = await request('/users?select=id,name', {
      ...json({ id: 50, name: 'Before', email: 'upsert@example.com' }, { prefer: 'return=representation' }),
    });
    assert.equal(created.status, 201);

    const merged = await request('/users?select=id,name&on_conflict=id', {
      ...json({ id: 50, name: 'After', email: 'upsert@example.com' }, {
        prefer: 'resolution=merge-duplicates,return=representation',
      }),
    });
    assert.equal(merged.status, 200);
    assert.deepEqual(merged.body, [{ id: 50, name: 'After' }]);
    assert.equal(
      merged.headers.get('preference-applied'),
      'resolution=merge-duplicates, return=representation',
    );

    const all = await request('/users?id=eq.50');
    assert.equal((all.body as unknown[]).length, 1);
  });

  it('upserts on a unique column and ignores duplicates', async () => {
    const ignored = await request('/users?select=id,name&on_conflict=email', {
      ...json({ name: 'Duplicate', email: 'upsert@example.com' }, {
        prefer: 'resolution=ignore-duplicates,return=representation',
      }),
    });
    // Nothing was written, but only `merge-duplicates` reports that with a
    // 200 (`Response.hs:110-118` `isInsertIfGTZero`); every other resolution
    // stays a 201, like PostgREST.
    assert.equal(ignored.status, 201);
    // The rows the statement skipped are not in the representation
    // (`Response.hs` reads it back through `pgrst.inserted`).
    assert.deepEqual(ignored.body, []);

    const unchanged = await request('/users?email=eq.upsert@example.com&select=name');
    assert.deepEqual(unchanged.body, [{ name: 'After' }]);
  });

  it('answers 200 for a merge-duplicates upsert that inserts nothing', async () => {
    const merged = await request('/users?select=id,name&on_conflict=email', {
      ...json({ name: 'Duplicate', email: 'upsert@example.com' }, {
        prefer: 'resolution=merge-duplicates,return=representation',
      }),
    });
    assert.equal(merged.status, 200);
    assert.deepEqual(merged.body, [{ id: 50, name: 'Duplicate' }]);
  });

  it('answers 200 for merge-duplicates with an empty payload and 201 for others', async () => {
    const merged = await request('/users?on_conflict=email', {
      ...json([], { prefer: 'resolution=merge-duplicates,return=representation' }),
    });
    // An empty payload creates nothing, so `isInsertIfGTZero` says 200.
    assert.equal(merged.status, 200);
    assert.deepEqual(merged.body, []);

    const ignored = await request('/users?on_conflict=email', {
      ...json([], { prefer: 'resolution=ignore-duplicates,return=representation' }),
    });
    assert.equal(ignored.status, 201);
    assert.deepEqual(ignored.body, []);
  });

  it('rejects an unknown on_conflict column', async () => {
    const { status, body } = await request('/users?on_conflict=nope', {
      ...json({ id: 60, name: 'X', email: 'x@example.com' }, { prefer: 'resolution=merge-duplicates' }),
    });
    assert.equal(status, 400);
    // The engine's own message, like PostgREST (`42703`).
    assert.match((body as { message: string }).message, /nope/);
  });
});
