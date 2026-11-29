import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';

/**
 * Filter validation against PostgREST v12: a filter that does not parse, a key
 * that is not a column of its table and a literal that cannot be compared with
 * the column type never reach the SQL builder.
 */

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

function patch(body: unknown): RequestInit {
  return {
    method: 'PATCH',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', prefer: 'return=representation' },
  };
}

const errorOf = (body: unknown): { code: string; message: string; details: string | null } =>
  body as { code: string; message: string; details: string | null };

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { maxRows: 100 });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('filter keys (F7 / E2)', () => {
  it('rejects a value without an operator (F7)', async () => {
    const { status, body } = await request('/users?bio=Analytical');
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST100');
    assert.match(errorOf(body).message, /"failed to parse filter \(Analytical\)" \(line 1, column 1\)/);
    // Only the value is parsed, so the details quote the character it starts
    // with — not the whole `key=value` pair (`QueryParams.hs:259-271`).
    assert.match(errorOf(body).details ?? '', /^unexpected "A" expecting "not" or operator \(eq, gt, \.\.\.\)$/);
  });

  it('rejects an operator-less value on a valid column (E2)', async () => {
    const { status, body } = await request('/users?id=foo');
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST100');
  });

  it('does not rewrite the table when a PATCH carries an untyped key', async () => {
    const { status, body } = await request('/users?bio=Analytical', patch({ bio: 'wiped' }));
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST100');
    const { body: rows } = await request('/users?select=bio&order=id.asc');
    assert.deepEqual(
      (rows as Array<{ bio: string | null }>).map((row) => row.bio),
      ['Analytical engines', null, 'Compilers'],
    );
  });

  it('rejects a key that is not a column (F7)', async () => {
    const { status, body } = await request('/users?nope=eq.1');
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST204');
    assert.equal(errorOf(body).message, "Could not find the 'nope' column of 'users' in the schema cache");
    // No SQL text in the answer, on any engine.
    assert.doesNotMatch(JSON.stringify(body), /select |where |no such column/i);
  });

  it('ANDs a repeated filter key, like PostgREST (I-4)', async () => {
    // `qsFilters` keeps both pairs and `addFilterToLogicForest` ANDs them
    // (Plan.hs:1248-1249), so the conditions are `id = 1` and `id <> 2`.
    const { status, body } = await request('/users?select=id&id=eq.1&id=neq.2');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1 }]);
    // Control: dropping the second condition would also return every user.
    const alone = await request('/users?select=id&id=eq.1');
    assert.deepEqual(alone.body, [{ id: 1 }]);
  });

  it('ANDs a repeated not.or instead of rejecting it', async () => {
    const { status, body } = await request('/users?select=id&not.or=(id.eq.2,id.eq.3)&not.or=(id.eq.1,id.eq.3)');
    assert.equal(status, 200);
    // NOT (id = 2 OR id = 3) AND NOT (id = 1 OR id = 3) keeps nobody.
    assert.deepEqual(body, []);
  });

  it('reads quoted values of an in list (I-3)', async () => {
    // `pListVal` / `pQuotedValue` (QueryParams.hs:728-741): a quoted element
    // keeps its comma, and `\"` / `\\` stand for `"` / `\`.
    const encoded = (value: string) => encodeURIComponent(value);
    const { status, body } = await request(
      `/users?select=name&or=(name.in.(${encoded('"Ada Lovelace"')},${encoded('"Alan Turing"')}),name.eq.nobody)`,
    );
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Ada Lovelace' }, { name: 'Alan Turing' }]);

    const escaped = await request(`/users?select=name&name=in.(${encoded('"Ada \\"the Countess\\" Lovelace"')})`);
    assert.equal(escaped.status, 200);
    assert.deepEqual(escaped.body, []);
  });

  it('treats a backslash in a quoted in value as an escape of the next char (I-16)', async () => {
    // `pQuotedValue`'s `pCharsOrSlashed` (QueryParams.hs:733-737) makes
    // `\<c>` the literal `c` for any `c`, and leaves an unquoted element as
    // written; the upstream spec asserts both ("passes any escaped char as the
    // same char", QuerySpec.hs:1537-1549).
    const encoded = (value: string) => encodeURIComponent(value);
    const anyChar = await request(`/users?select=name&name=in.(${encoded('"A\\d\\a Lov\\e\\lace"')})`);
    assert.equal(anyChar.status, 200);
    assert.deepEqual(anyChar.body, [{ name: 'Ada Lovelace' }]);
    const unquoted = await request(`/users?select=name&name=in.(${encoded('A\\d\\a Lov\\e\\lace')})`);
    assert.equal(unquoted.status, 200);
    assert.deepEqual(unquoted.body, []);

    // A blank list is the empty set, `not.in.()` keeps every row
    // (`QuerySpec.hs:1552-1594`).
    const empty = await request('/users?select=id&id=in.()');
    assert.deepEqual(empty.body, []);
    const every = await request('/users?select=id&id=not.in.()&order=id.asc');
    assert.deepEqual(every.body, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('keeps embed controls, logic trees and apikey working (F7)', async () => {
    const embedded = await request('/posts?select=id,comments(body)&order=id.asc&comments.body=eq.Great%20read!');
    assert.equal(embedded.status, 200);
    assert.deepEqual(
      (embedded.body as Array<{ id: number; comments: unknown[] }>).map((row) => [row.id, row.comments.length]),
      [[1, 1], [2, 0], [3, 0]],
    );
    const or = await request('/posts?or=(published.eq.1,body.is.null)&or=(title.eq.Notes%20on%20SQL)');
    assert.equal(or.status, 200);
    // The two `or=` groups are AND-ed: only the post that satisfies both.
    assert.deepEqual((or.body as Array<{ id: number }>).map((row) => row.id), [2]);
    const apikey = await request('/users?apikey=secret&select=id&id=eq.1');
    assert.equal(apikey.status, 200);
  });
});

describe('unknown filter columns (F8 / F28)', () => {
  it('rejects an unknown column inside or() with PGRST204, without SQL text', async () => {
    const { status, body } = await request('/users?or=(id.eq.1,nope.eq.2)');
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST204');
    assert.equal(errorOf(body).message, "Could not find the 'nope' column of 'users' in the schema cache");
    assert.equal(errorOf(body).details, null);
  });

  it('rejects an unknown column of an embed against the embed table', async () => {
    const { status, body } = await request('/posts?select=id,comments(body)&comments.nope=eq.x');
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST204');
    assert.equal(errorOf(body).message, "Could not find the 'nope' column of 'comments' in the schema cache");
    const rooted = await request('/posts?select=id&comments.nope=eq.x');
    assert.equal(rooted.status, 400);
    assert.equal(errorOf(rooted.body).code, 'PGRST204');
  });

  it('rejects an unknown column on PATCH before any row is written', async () => {
    const { status, body } = await request('/users?nope=eq.1', patch({ bio: 'x' }));
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST204');
    const { body: rows } = await request('/users?select=id,bio&order=id.asc');
    assert.equal((rows as unknown[]).length, 3);
    assert.equal((rows as Array<{ bio: string | null }>)[2]?.bio, 'Compilers');
  });
});

describe('the `is` filter (PostgREST trilean values)', () => {
  it('accepts every literal case-insensitively over HTTP', async () => {
    const expect = async (path: string, ids: number[]): Promise<void> => {
      const { status, body } = await request(path);
      assert.equal(status, 200, path);
      assert.deepEqual((body as Array<{ id: number }>).map((row) => row.id), ids, path);
    };
    await expect('/posts?select=id&body=is.not_null&order=id.asc', [1, 3]);
    await expect('/posts?select=id&body=is.NoT_NuLl&order=id.asc', [1, 3]);
    await expect('/posts?select=id&body=is.NULL', [2]);
    await expect('/posts?select=id&body=not.is.not_null', [2]);
    await expect('/posts?select=id&published=is.TRUE&order=id.asc', [1, 3]);
    await expect('/posts?select=id&published=is.FAlSe', [2]);
    await expect('/posts?select=id&body=is.null', [2]);
  });

  it('rejects a value that is not null/not_null/true/false/unknown', async () => {
    const { status, body } = await request('/posts?body=is.nil');
    assert.equal(status, 400);
    assert.equal(errorOf(body).code, 'PGRST100');
    assert.match(errorOf(body).message, /failed to parse is filter/);
  });
});

describe('literal type checking on SQLite (F6)', () => {
  it('rejects a literal that cannot be compared with an integer column', async () => {
    const { status, body } = await request('/users?id=lt.abc');
    assert.equal(status, 400);
    assert.notEqual((body as unknown[]).length, 3, 'never a silent full table');
    assert.equal(errorOf(body).code, 'PGRST100');
    assert.match(errorOf(body).message, /invalid input syntax for type integer: "abc"/);
  });

  it('still compares numbers and text columns', async () => {
    const numeric = await request('/users?id=lt.3&select=id&order=id.asc');
    assert.equal(numeric.status, 200);
    assert.deepEqual((numeric.body as Array<{ id: number }>).map((row) => row.id), [1, 2]);
    const text = await request('/users?name=lt.B&select=id&order=id.asc');
    assert.equal(text.status, 200);
    assert.deepEqual((text.body as Array<{ id: number }>).map((row) => row.id), [1, 2]);
  });
});

describe('like patterns (F15 / F2)', () => {
  it('maps * to % for like and ilike (F15)', async () => {
    const ilike = await request('/users?name=ilike.*ada*&select=id');
    assert.deepEqual(ilike.body, [{ id: 1 }]);
    const like = await request('/users?name=like.*Ada*&select=id');
    assert.deepEqual(like.body, [{ id: 1 }]);
    const negated = await request('/users?name=not.ilike.*ada*&select=id&order=id.asc');
    assert.deepEqual((negated.body as Array<{ id: number }>).map((row) => row.id), [2, 3]);
  });

  it('maps * inside a logic tree and keeps % literal (F15)', async () => {
    const inTree = await request('/users?or=(name.ilike.*grace*,id.eq.1)&select=id&order=id.asc');
    assert.deepEqual((inTree.body as Array<{ id: number }>).map((row) => row.id), [1, 3]);
    const percent = await request('/users?name=ilike.%25ada%25&select=id');
    assert.deepEqual(percent.body, [{ id: 1 }]);
  });

  it('reads the {…} array form and (any)/(all) quantifier (F2)', async () => {
    const braces = await request('/users?name=like(anyof).{%25ada%25,%25grace%25}&select=id&order=id.asc');
    assert.deepEqual((braces.body as Array<{ id: number }>).map((row) => row.id), [1, 3]);
    const any = await request('/users?name=like(any).{%25ada%25,%25grace%25}&select=id&order=id.asc');
    assert.deepEqual((any.body as Array<{ id: number }>).map((row) => row.id), [1, 3]);
    const all = await request('/users?name=ilike(all).{%25ada%25,%25ADA%20LOVELACE%25}&select=id');
    assert.deepEqual(all.body, [{ id: 1 }]);
    const allof = await request('/users?name=ilike(allof).(%25ada%25,%25ADA%20LOVELACE%25)&select=id');
    assert.deepEqual(allof.body, [{ id: 1 }]);
  });

  it('applies * to the {…} list elements too (F2 / F15)', async () => {
    const { body } = await request('/users?name=ilike(any).{*ada*,*berry*}&select=id');
    assert.deepEqual(body, [{ id: 1 }]);
  });
});
