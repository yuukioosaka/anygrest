/**
 * HTTP protocol layer (PostgREST v12): CORS, `Vary`, `Allow`/`OPTIONS`, and the
 * `Content-Range` / `Range` / 206 / 416 paging of reads.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest } from '../src/app.ts';
import { AnygrestError } from '../src/errors.ts';
import { rangeStatus } from '../src/http/response.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';

let database: Database;
let anygrest: Anygrest;

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return anygrest.app.fetch(new Request(`http://localhost${path}`, init));
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

const ORIGIN = { origin: 'http://example.com' };

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { debug: false });
});

after(async () => {
  await database.knex.destroy();
});

describe('CORS (H1)', () => {
  it('attaches the policy to a successful response with an Origin (H1)', async () => {
    const response = await request('/posts?select=id', { headers: ORIGIN });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      response.headers.get('access-control-expose-headers'),
      'Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit',
    );
    await response.text();
  });

  it('sends no CORS headers without an Origin (H1)', async () => {
    const response = await request('/posts?select=id');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    await response.text();
  });

  it('echoes an allowed origin and allows credentials (H1)', async () => {
    const configured = await createAnygrest(
      { knex: database.knex, dialect: 'sqlite' },
      { cors: { allowedOrigins: ['http://example.com'] } },
    );
    const response = await configured.app.fetch(
      new Request('http://localhost/posts?select=id', { headers: ORIGIN }),
    );
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://example.com');
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    await response.text();
  });

  it('drops the CORS headers for an origin that is not allowed (H1)', async () => {
    const configured = await createAnygrest(
      { knex: database.knex, dialect: 'sqlite' },
      { cors: { allowedOrigins: ['http://example.com'] } },
    );
    const response = await configured.app.fetch(
      new Request('http://localhost/posts?select=id', { headers: { origin: 'http://invalid.com' } }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    await response.text();
  });
});

describe('Vary (H5)', () => {
  it('sends Vary: Accept, Prefer, Range on every response (H5)', async () => {
    for (const init of [{}, { headers: ORIGIN }]) {
      const ok = await request('/posts?select=id', init);
      assert.equal(ok.headers.get('vary'), 'Accept, Prefer, Range');
      await ok.text();

      const missing = await request('/nope', init);
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get('vary'), 'Accept, Prefer, Range');
      await missing.text();
    }
  });
});

describe('OPTIONS / Allow (H2, H3)', () => {
  it('answers OPTIONS on a table with 200, Allow and CORS (H3)', async () => {
    const response = await request('/posts', { method: 'OPTIONS' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(await response.text(), '');
  });

  it('answers a preflight with the CORS method/header policy (H3)', async () => {
    const response = await request('/posts', {
      method: 'OPTIONS',
      headers: {
        ...ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'Foo,Bar',
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.match(response.headers.get('access-control-allow-methods') ?? '', /\bPATCH\b/);
    assert.equal(
      response.headers.get('access-control-allow-headers'),
      'Authorization, Accept, Accept-Language, Content-Language, Foo, Bar',
    );
    assert.equal(response.headers.get('access-control-max-age'), '86400');
    assert.equal(
      response.headers.get('access-control-expose-headers'),
      'Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit',
    );
    await response.text();
  });

  it('answers a preflight on an unknown table with 200, never 404 (H3)', async () => {
    const response = await request('/nope', { method: 'OPTIONS', headers: ORIGIN });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    await response.text();
  });

  it('answers a preflight under /rpc with 200, never 404 (H3)', async () => {
    // `/rpc/nope` is a two-segment path, which Hono cannot match as `/:table`;
    // the preflight is still answered, with the table INFO list like any path
    // the app does not route specifically.
    const response = await request('/rpc/nope', { method: 'OPTIONS', headers: ORIGIN });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');
    await response.text();
  });

  it('answers OPTIONS on a known /rpc/:name route with the rpc Allow list (H3)', async () => {
    const response = await request('/rpc/nope', { method: 'OPTIONS' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD,POST');
    await response.text();
  });

  it('answers OPTIONS on an unknown table without Origin with 404 (H3)', async () => {
    // PostgREST OptionsSpec.hs:20-21.
    const response = await request('/nope', { method: 'OPTIONS' });
    assert.equal(response.status, 404);
    assert.equal((await body(response)).code, 'PGRST205');
  });

  it('answers 405 PGRST117 with the table Allow list for a table method with no mutation (H2)', async () => {
    // PostgREST App.hs getAction → `UnsupportedMethod` (Error.hs:117,163).
    const response = await request('/posts', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');
    assert.equal((await body(response)).code, 'PGRST117');
  });
});

describe('Content-Range on reads (P9)', () => {
  it('sends Content-Range on a plain GET without Prefer: count (P9)', async () => {
    const response = await request('/posts?select=id&order=id');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-range'), '0-2/*');
    await response.text();
  });

  it('sends the same headers for HEAD as for GET (P9)', async () => {
    const head = await request('/posts?select=id&order=id', { method: 'HEAD' });
    const get = await request('/posts?select=id&order=id');
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    for (const name of ['content-range', 'content-type', 'content-profile', 'vary']) {
      assert.equal(head.headers.get(name), get.headers.get(name), name);
    }
    await get.text();
  });

  it('answers 206 with the page range when the page is shorter than the total (P9)', async () => {
    const response = await request('/posts?select=id&order=id&limit=2', {
      headers: { prefer: 'count=exact' },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), '0-1/3');
    await response.text();
  });

  it('answers 200 with the full range when the page is the whole table (P9)', async () => {
    const response = await request('/posts?select=id&order=id&limit=5', {
      headers: { prefer: 'count=exact' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-range'), '0-2/3');
    await response.text();
  });

  it('answers 206 */*total for an offset past the end without a count (P9)', async () => {
    // PostgREST knows the table total from the query's count CTE even without
    // `Prefer: count` and answers 416 here; anygrest's `executeRead` reports
    // `count: null` in that case (src/sql/read.ts:194-203), so the total is
    // unknown and the page renders as `*/*total` — the same shape PostgREST
    // sends for a 416 when the total is unknown (RangeQuery.hs:132-142).
    const response = await request('/posts?select=id&order=id&offset=5', { headers: { prefer: 'count=exact' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), '*/3');
    assert.deepEqual(await response.json(), []);
  });

  it('answers 206 */*total for a Range past the end without a count (H6, P9)', async () => {
    // See the P9 note above: the total is only known with `Prefer: count` in
    // this build, so no 416 body can be formed. A `416` with a known total is
    // covered by the unit tests below.
    const response = await request('/posts?select=id&order=id', { headers: { range: '5-9', prefer: 'count=exact' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), '*/3');
    assert.deepEqual(await response.json(), []);
  });

  it('renders an empty page as */* when no count is requested (P9)', async () => {
    const response = await request('/posts?select=id&offset=5');
    assert.equal(response.headers.get('content-range'), '*/*');
    assert.deepEqual(await response.json(), []);
  });
});

describe('Range header (H6)', () => {
  it('restricts a GET to the Range unit (H6)', async () => {
    const response = await request('/posts?select=id&order=id', {
      headers: { range: '0-1', prefer: 'count=exact' },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), '0-1/3');
    assert.deepEqual(await response.json(), [{ id: 1 }, { id: 2 }]);
  });

  it('intersects Range with limit without a count (H6)', async () => {
    // `rangeIntersection headerRange limitRange` (ApiRequest.hs:240): the tighter
    // of the two wins, and without a count the status stays 200 (`rangeStatus
    // _ _ Nothing = status200`, RangeQuery.hs:128).
    const byLimit = await request('/posts?select=id&order=id&limit=2', { headers: { range: '0-9' } });
    assert.equal(byLimit.status, 200);
    assert.equal(byLimit.headers.get('content-range'), '0-1/*');
    assert.deepEqual(await byLimit.json(), [{ id: 1 }, { id: 2 }]);

    const byRange = await request('/posts?select=id&order=id&limit=5', { headers: { range: '0-1' } });
    assert.equal(byRange.status, 200);
    assert.equal(byRange.headers.get('content-range'), '0-1/*');
    assert.deepEqual(await byRange.json(), [{ id: 1 }, { id: 2 }]);
  });

  it('answers 200 when Range covers the whole table (H6)', async () => {
    const response = await request('/posts?select=id&order=id', { headers: { range: '0-2' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-range'), '0-2/*');
    assert.equal((await response.json() as unknown[]).length, 3);
  });

  it('intersects Range with limit and offset (H6)', async () => {
    const response = await request('/posts?select=id&order=id&limit=2&offset=1', {
      headers: { range: '1-5', prefer: 'count=exact' },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), '2-2/3');
    assert.deepEqual(await response.json(), [{ id: 3 }]);
  });

  it('ignores a malformed Range (H6)', async () => {
    const response = await request('/posts?select=id&order=id', { headers: { range: 'abc' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-range'), '0-2/*');
    await response.text();
  });

  it('rejects a Range whose lower bound exceeds the upper with PGRST103 (H6)', async () => {
    const response = await request('/posts?select=id&order=id', { headers: { range: '5-1' } });
    assert.equal(response.status, 416);
    assert.equal((await body(response)).code, 'PGRST103');
  });
});

describe('rangeStatus unit rules (P9)', () => {
  it('answers 416 when the page starts at or past a known total (P9)', () => {
    // RangeQuery.hs:116 `lower > total -> status416`.
    for (const lower of [3, 4]) {
      assert.throws(
        () => rangeStatus(lower, 1, 3, true),
        (error: unknown) =>
          error instanceof AnygrestError &&
          error.status === 416 &&
          error.code === 'PGRST103' &&
          error.headers?.['content-range'] === '*/3',
      );
    }
  });

  it('renders an empty page of a non-empty table with a known total as */*total (P9)', () => {
    // contentRangeH: `*` for the range unless `lower <= upper` (RangeQuery.hs:137).
    assert.deepEqual(rangeStatus(0, 0, 3, true), { status: 206, contentRange: '*/3', lower: 0 });
    // `totalNotZero` is false for an empty table, so the range is `*` too.
    assert.deepEqual(rangeStatus(0, 0, 0, true), { status: 200, contentRange: '*/0', lower: 0 });
  });
});

describe('errors carry the protocol headers (H16)', () => {
  it('sends CORS, Vary and Content-Profile on 404 and 4xx errors (H16)', async () => {
    for (const [path, status] of [['/nope', 404], ['/posts?select=missing', 400]] as const) {
      const response = await request(path, { headers: ORIGIN });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('access-control-allow-origin'), '*', path);
      assert.equal(response.headers.get('vary'), 'Accept, Prefer, Range', path);
      assert.equal(response.headers.get('content-profile'), 'public', path);
      await response.text();
    }
  });
});
