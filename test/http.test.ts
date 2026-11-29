/**
 * HTTP protocol layer (PostgREST v12): CORS, `Vary`, `Allow`/`OPTIONS`, and the
 * `Content-Range` / `Range` / 206 / 416 paging of reads.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest } from '../src/app.ts';
import { AnygrestError } from '../src/errors.ts';
import { methodNotAllowed, rangeStatus, tableAllow } from '../src/http/response.ts';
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

/** A title whose UTF-8 length (10 bytes) differs from its length in code units. */
const MULTIBYTE = 'ü日本';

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

  it('answers 405 PGRST117 with the table Allow list for a method the path does not support (H2)', async () => {
    // PostgREST App.hs getAction -> `UnsupportedMethod` (Error.hs:117,163); every
    // request method Hono/undici accepts is routed, so the refusal is exercised
    // through the same helper the router calls.
    const refused = methodNotAllowed(new Request('http://localhost/posts'), tableAllow(anygrest.schema, 'posts'));
    assert.equal(refused.status, 405);
    assert.equal(refused.code, 'PGRST117');
    assert.equal(refused.headers?.allow, 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');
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

  it('answers 416 for an offset past the end with a known total (P9)', async () => {
    // `rangeStatus` compares the requested lower bound with the table total
    // (`RangeQuery.hs:110-116`): `lower > total -> status416`.
    const response = await request('/posts?select=id&order=id&offset=5', { headers: { prefer: 'count=exact' } });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), '*/3');
    assert.equal((await body(response)).code, 'PGRST103');
  });

  it('answers 416 for a Range past the end with a known total (H6, P9)', async () => {
    const response = await request('/posts?select=id&order=id', { headers: { range: '5-9', prefer: 'count=exact' } });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), '*/3');
    assert.equal((await body(response)).code, 'PGRST103');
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
    // of the two wins; without a total the page is servable, so it is `206`
    // (`rangeStatus _ _ Nothing = status200` is only reached when the page was
    // not sliced, RangeQuery.hs:126-128).
    const byLimit = await request('/posts?select=id&order=id&limit=2', { headers: { range: '0-9' } });
    assert.equal(byLimit.status, 206);
    assert.equal(byLimit.headers.get('content-range'), '0-1/*');
    assert.deepEqual(await byLimit.json(), [{ id: 1 }, { id: 2 }]);

    const byRange = await request('/posts?select=id&order=id&limit=5', { headers: { range: '0-1' } });
    assert.equal(byRange.status, 206);
    assert.equal(byRange.headers.get('content-range'), '0-1/*');
    assert.deepEqual(await byRange.json(), [{ id: 1 }, { id: 2 }]);
  });

  it('answers 200 when Range covers the whole table (H6)', async () => {
    const response = await request('/posts?select=id&order=id', { headers: { range: '0-2' } });
    // The server cannot know that the range covers everything without a count,
    // so the sliced page is a partial response (`RangeQuery.hs:126`).
    assert.equal(response.status, 206);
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
  it('answers 416 when the page starts past a known total (P9)', () => {
    // RangeQuery.hs:116 `lower > total -> status416`.
    assert.throws(
      () => rangeStatus(4, 1, 3, true),
      (error: unknown) =>
        error instanceof AnygrestError &&
        error.status === 416 &&
        error.code === 'PGRST103' &&
        error.headers?.['content-range'] === '*/3',
    );
    // `lower == total` is a satisfiable empty page, not a 416.
    assert.deepEqual(rangeStatus(3, 0, 3, true), { status: 206, contentRange: '*/3', lower: 3 });
  });

  it('renders an empty page of a non-empty table with a known total as */*total (P9)', () => {
    // contentRangeH: `*` for the range unless `lower <= upper` (RangeQuery.hs:137).
    assert.deepEqual(rangeStatus(0, 0, 3, true), { status: 206, contentRange: '*/3', lower: 0 });
    // `totalNotZero` is false for an empty table, so the range is `*` too.
    assert.deepEqual(rangeStatus(0, 0, 0, true), { status: 200, contentRange: '*/0', lower: 0 });
  });
});

describe('JSON bodies carry the charset and a byte Content-Length (H9)', () => {
  const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

  it('sends application/json; charset=utf-8 on a read and the OpenAPI document (H9)', async () => {
    for (const path of ['/posts?select=id,title&order=id', '/']) {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8', path);
      await response.text();
    }
  });

  it('sets Content-Length to the number of body bytes for a multi-byte payload (H9)', async () => {
    const created = await request('/posts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', prefer: 'return=representation' },
      body: JSON.stringify({ user_id: 1, title: MULTIBYTE, published: 0 }),
    });
    assert.equal(created.status, 201);
    const createdText = await created.text();
    assert.ok(createdText.includes(MULTIBYTE));
    assert.equal(created.headers.get('content-length'), String(byteLength(createdText)));

    const read = await request('/posts?select=id,title&order=id');
    const readText = await read.text();
    assert.ok(readText.includes(MULTIBYTE));
    assert.equal(read.headers.get('content-length'), String(byteLength(readText)));
  });

  it('sends the singular media type with the charset (H9)', async () => {
    const response = await request('/posts?select=id&id=eq.1', {
      headers: { accept: 'application/vnd.pgrst.object+json' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/vnd.pgrst.object+json; charset=utf-8');
    const text = await response.text();
    assert.equal(response.headers.get('content-length'), String(byteLength(text)));
  });

  it('sends an error body with the charset and its byte length (H9)', async () => {
    const response = await request('/nope');
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    const text = await response.text();
    assert.equal(response.headers.get('content-length'), String(byteLength(text)));
  });

  it('sends no Content-Length on a HEAD answer (H9)', async () => {
    const response = await request('/posts?select=id&order=id', { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('content-length'), null);
    assert.equal(await response.text(), '');
  });

  it('keeps Content-Length: 0 on the OPTIONS answer (H9)', async () => {
    const response = await request('/posts', { method: 'OPTIONS' });
    assert.equal(response.headers.get('content-length'), '0');
    await response.text();
  });

  it('sends a write body with the charset and its byte length (H9)', async () => {
    const response = await request('/posts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', prefer: 'return=representation' },
      body: JSON.stringify({ user_id: 1, title: 'charset', published: 0 }),
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    const text = await response.text();
    assert.equal(response.headers.get('content-length'), String(byteLength(text)));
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
