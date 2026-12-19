/**
 * `Prefer` header semantics (P5, P7) and the count modes (P2), against the
 * PostgREST v12 rules in `C:\repo\postgrest\src\library\PostgREST\ApiRequest\
 * Preferences.hs` and its specs (`test/spec/Feature/Query/Preferences/HandlingSpec.hs`).
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { applyTransactionPreference, createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { parsePrefer } from '../src/query/parser.ts';

let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

function json(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { maxRows: 100, clientErrorVerbosity: 'verbose' });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

beforeEach(async () => {
  // Each test starts from the demo rows, whatever another test patched.
  await database.knex('comments').del();
  await database.knex('posts').del();
  await database.knex('users').del();
  await database.knex.raw('DELETE FROM sqlite_sequence');
  await database.knex('users').insert([
    { name: 'Ada Lovelace', email: 'ada@example.com', bio: 'Analytical engines' },
    { name: 'Alan Turing', email: 'alan@example.com', bio: null },
    { name: 'Grace Hopper', email: 'grace@example.com', bio: 'Compilers' },
  ]);
  await database.knex('posts').insert([
    { user_id: 1, title: 'Intro to PostgREST', body: 'Query your database over HTTP', published: 1 },
    { user_id: 1, title: 'Notes on SQL', body: null, published: 0 },
    { user_id: 2, title: 'On Computable Numbers', body: 'Halting problem', published: 1 },
  ]);
  await database.knex('comments').insert([
    { post_id: 1, author_name: 'Alan', body: 'Great read!' },
    { post_id: 1, author_name: 'Grace', body: 'Very useful.' },
    { post_id: 3, author_name: 'Ada', body: 'Fascinating.' },
  ]);
});

describe('parsePrefer (P5, P7)', () => {
  it('keeps the first occurrence of a preference (P7)', () => {
    // Preferences.hs: "If a preference is set more than once, only the first is
    // used" — `tx=commit, tx=rollback` yields `Commit`.
    assert.equal(parsePrefer('count=exact,count=planned').count, 'exact');
    assert.equal(parsePrefer('count=planned, count=exact').count, 'planned');
    assert.equal(parsePrefer('return=representation, return=minimal').returnRepresentation, true);
    assert.equal(parsePrefer('return=representation, return=minimal').returnMinimal, false);
    assert.equal(parsePrefer('handling=lenient, handling=strict').handling, 'lenient');
  });

  it('reports an unknown token but applies the valid ones (P5)', () => {
    const prefer = parsePrefer('handling=strict, anything, count=exact');
    assert.equal(prefer.handling, 'strict');
    assert.equal(prefer.count, 'exact');
    assert.deepEqual(prefer.invalidPreferences, ['anything']);
  });

  it('reports an unsupported value of a known key, as sent (P5)', () => {
    assert.deepEqual(parsePrefer('return=bogus').invalidPreferences, ['return=bogus']);
    assert.deepEqual(parsePrefer('count=bogus').invalidPreferences, ['count=bogus']);
    assert.deepEqual(parsePrefer('missing=defualt').invalidPreferences, ['missing=defualt']);
  });

  it('accepts timezone= and max-affected= with any value (Preferences.hs:162)', () => {
    const prefer = parsePrefer('timezone=America/Los_Angeles, max-affected=abc, anything');
    assert.equal(prefer.invalidPreferences?.length, 1);
    assert.deepEqual(prefer.invalidPreferences, ['anything']);
  });

  it('reports missing=ignore, which PostgREST v12 does not accept (Preferences.hs:145)', () => {
    const prefer = parsePrefer('missing=ignore');
    assert.deepEqual(prefer.invalidPreferences, ['missing=ignore']);
    assert.equal(prefer.missingIgnore, true);
  });

  it('has no invalid preferences for the accepted set', () => {
    const prefer = parsePrefer(
      'return=headers-only, count=estimated, missing=null, resolution=ignore-duplicates, handling=lenient, tx=rollback',
    );
    assert.equal(prefer.invalidPreferences, undefined);
    assert.equal(prefer.returnHeadersOnly, true);
    assert.equal(prefer.count, 'estimated');
    assert.equal(prefer.resolution, 'ignore-duplicates');
    assert.equal(prefer.handling, 'lenient');
  });
});

describe('Prefer: tx=commit|rollback decides the transaction end (RollbackSpec.hs)', () => {
  // `MainTx.hs:164-171` `rollbackRequested`: `tx=rollback` aborts, `tx=commit`
  // keeps the request, and without either only `db-tx-rollback-all` decides.
  // `db-tx-allow-override` off makes `tx=` no preference at all.
  const allowed = { txRollbackAll: false, txAllowOverride: true };
  const disallowed = { txRollbackAll: false, txAllowOverride: false };
  const forced = { txRollbackAll: true, txAllowOverride: false };

  it('rolls back only when the server is forced to or the request asks', () => {
    assert.deepEqual(applyTransactionPreference(allowed, undefined), { rollback: false });
    assert.deepEqual(applyTransactionPreference(allowed, 'tx=commit'), { rollback: false, applied: 'commit' });
    assert.deepEqual(applyTransactionPreference(allowed, 'tx=rollback'), { rollback: true, applied: 'rollback' });

    assert.deepEqual(applyTransactionPreference(disallowed, undefined), { rollback: false });
    assert.deepEqual(applyTransactionPreference(disallowed, 'tx=commit'), { rollback: false });
    assert.deepEqual(applyTransactionPreference(disallowed, 'tx=rollback'), { rollback: false });

    assert.deepEqual(applyTransactionPreference(forced, undefined), { rollback: true });
    assert.deepEqual(applyTransactionPreference(forced, 'tx=commit'), { rollback: true });
    assert.deepEqual(applyTransactionPreference(forced, 'tx=rollback'), { rollback: true });
  });

  it('reads only the first tx= and the one that is accepted', () => {
    assert.equal(parsePrefer('tx=commit, tx=rollback').transaction, 'commit');
    assert.equal(parsePrefer('tx=rollback', { allowTxOverride: false }).transaction, undefined);
  });
});

describe('Prefer: count=planned|estimated produces a real count (P2)', () => {
  it('counts a paged GET like count=exact', async () => {
    for (const mode of ['planned', 'estimated']) {
      const { status, headers } = await request('/posts?select=id&limit=2', {
        headers: { prefer: `count=${mode}` },
      });
      // A partial response answers `206` with the total of the full result set
      // (`RangeQuery.hs:105-142`), as `count=exact` does.
      assert.equal(status, 206, mode);
      assert.equal(headers.get('content-range'), '0-1/3', mode);
    }
  });

  it('counts a PAGED read with an offset from the filtered total', async () => {
    const { headers } = await request('/posts?select=id&user_id=eq.1&offset=1&limit=1', {
      headers: { prefer: 'count=estimated' },
    });
    assert.equal(headers.get('content-range'), '1-1/2');
  });

  it('reports the count of a HEAD request', async () => {
    const { status, headers } = await request('/users', { method: 'HEAD', headers: { prefer: 'count=planned' } });
    assert.equal(status, 200);
    assert.equal(headers.get('content-range'), '0-2/3');
  });

  it('reports the count of a POST, PATCH and DELETE', async () => {
    const inserted = await request('/users', json({ name: 'Counted', email: 'counted@example.com' }, { prefer: 'count=planned' }));
    // An insert reports its total only for `count=exact|estimated`
    // (`Response.hs:108-113` builds the header with `shouldCount`), so
    // `count=planned` leaves both bounds to the star (`InsertSpec.hs:126-134`).
    assert.equal(inserted.status, 201);
    assert.equal(inserted.headers.get('content-range'), '*/*');

    const patched = await request('/posts?user_id=eq.1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', prefer: 'count=estimated' },
      body: JSON.stringify({ title: 'patched' }),
    });
    assert.equal(patched.status, 204);
    // A bodiless update still names the rows it matched
    // (Response.hs:127-133), so a requested count is not wasted.
    assert.equal(patched.headers.get('content-range'), '0-1/2');

    const deleted = await request('/posts?published=eq.0', { method: 'DELETE', headers: { prefer: 'count=estimated' } });
    assert.equal(deleted.status, 204);
    // A delete is `contentRangeH 1 0` (Response.hs:166-170): the star range
    // over the count it did request.
    assert.equal(deleted.headers.get('content-range'), '*/1');
  });
});

/**
 * P5 enforcement (`400 PGRST122`) is the request layer's: the parsed
 * `invalidPreferences` / `handling` reach it through `parseReadQuery`
 * (`QueryAST`) and `parseRequest` (`MutationBase.prefer`). The exact
 * `{ code, details, message }` body and the `handling=lenient` pass-through are
 * verified here against PostgREST's own spec
 * (`test/spec/Feature/Query/Preferences/HandlingSpec.hs`); flip these two
 * `skip`s when the request layer raises the error.
 */
describe('Prefer: handling=strict (P5)', () => {
  it('rejects an invalid preference with 400 PGRST122 on a read', async () => {
    // HandlingSpec.hs: `Prefer: handling=strict, anything` ->
    // {"details":"Invalid preferences: anything","message":"Invalid preferences given with handling=strict","code":"PGRST122","hint":null}
    const { status, body } = await request('/posts', { headers: { prefer: 'handling=strict, anything' } });
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST122');
    assert.equal((body as { details: string }).details, 'Invalid preferences: anything');
    assert.equal((body as { message: string }).message, 'Invalid preferences given with handling=strict');
  });

  it('rejects the invalid tokens of several headers in one details line', async () => {
    const response = await app.fetch(new Request('http://localhost/posts', {
      headers: [
        ['prefer', 'handling=strict'],
        ['prefer', 'something, else'],
      ],
    }));
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { details: string }).details, 'Invalid preferences: something, else');
  });

  it('ignores an invalid preference when handling is not strict', async () => {
    // PostgREST only rejects them under handling=strict (ApiRequest.hs:122).
    const { status } = await request('/posts?select=id', { headers: { prefer: 'count=bogus' } });
    assert.equal(status, 200);
  });

  it('accepts an invalid preference under handling=lenient', async () => {
    const { status } = await request('/posts', { headers: { prefer: 'handling=lenient, anything' } });
    assert.equal(status, 200);
  });

  it('carries the parsed preferences to the request layer', async () => {
    // What the request layer has to act on (same parse as `parseRequest`).
    const prefer = parsePrefer('handling=lenient, anything');
    assert.equal(prefer.handling, 'lenient');
    assert.deepEqual(prefer.invalidPreferences, ['anything']);
  });
});
