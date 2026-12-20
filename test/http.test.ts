/**
 * HTTP protocol layer (PostgREST v12): CORS, `Vary`, `Allow`/`OPTIONS`, and the
 * `Content-Range` / `Range` / 206 / 416 paging of reads.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import { AnygrestError } from '../src/errors.ts';
import { finish, methodNotAllowed, rangeStatus, serverTimings, tableAllow } from '../src/http/response.ts';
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
  anygrest = await createAnygrest(database, { debug: false, clientErrorVerbosity: 'verbose', openapi: true });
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

  // `Feature.CorsSpec` drives the policy through the finishing layer, which is
  // the only production path: these asserts run on `finish` itself.
  it('answers a preflight through the policy with the wai-cors header list (CorsSpec)', () => {
    const request = new Request('http://localhost/', {
      method: 'OPTIONS',
      headers: {
        accept: '*/*',
        ...ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'Foo,Bar',
      },
    });
    const response = finish(request, new Response(null, { status: 200 }), { schemaName: 'public' });
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('access-control-allow-methods'), 'GET, POST, PATCH, PUT, DELETE, OPTIONS, HEAD');
    assert.equal(
      response.headers.get('access-control-allow-headers'),
      'Authorization, Foo, Bar, Accept, Accept-Language, Content-Language',
    );
    assert.equal(response.headers.get('access-control-max-age'), '86400');
    // A preflight carries no exposed-header list (`Cors.hs` is a preflight-only
    // answer from wai-cors).
    assert.equal(response.headers.get('access-control-expose-headers'), null);
  });

  it('reflects only valid header-name tokens from Access-Control-Request-Headers', () => {
    const request = new Request('http://localhost/', {
      method: 'OPTIONS',
      headers: {
        ...ORIGIN,
        'access-control-request-method': 'POST',
        // Valid: `X-Token`, `Authorization` (duplicate of the built-in),
        // `Content-Type`. Invalid: a space, a colon, a non-ASCII byte, an
        // empty entry.
        'access-control-request-headers': 'X-Token, Bad Name, X:Y, X\u00e9, , authorization, Content-Type',
      },
    });
    const response = finish(request, new Response(null, { status: 200 }), { schemaName: 'public' });
    assert.equal(
      response.headers.get('access-control-allow-headers'),
      'Authorization, X-Token, Content-Type, Accept, Accept-Language, Content-Language',
    );
  });

  it('echoes the trace header only when its name is a token and the request carries it', () => {
    const request = new Request('http://localhost/items', { headers: { 'x-request-id': 'abc-123' } });
    const response = finish(request, new Response(null, { status: 200 }), { schemaName: 'public' }, {
      traceHeader: 'X-Request-Id',
    });
    assert.equal(response.headers.get('x-request-id'), 'abc-123');

    const invalidName = finish(request, new Response(null, { status: 200 }), { schemaName: 'public' }, {
      traceHeader: 'X Request Id',
    });
    const names: string[] = [];
    invalidName.headers.forEach((_value, name) => names.push(name));
    assert.equal(names.some((name) => name.includes('request')), false);

    const absent = finish(new Request('http://localhost/items'), new Response(null, { status: 200 }), {
      schemaName: 'public',
    }, { traceHeader: 'X-Request-Id' });
    assert.equal(absent.headers.get('x-request-id'), null);
  });

  it('echoes a listed origin and keeps the exposed-header list on a read (CorsSpec)', () => {
    const request = new Request('http://localhost/items', { headers: { accept: '*/*', ...ORIGIN } });
    const response = finish(request, new Response(null, { status: 200 }), {
      schemaName: 'public',
      cors: { allowedOrigins: ['http://example.com'] },
    });
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://example.com');
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    assert.equal(response.headers.get('access-control-allow-methods'), null);
    assert.equal(
      response.headers.get('access-control-expose-headers'),
      'Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit',
    );
  });

  it('gives an unlisted origin no Access-Control-Allow-Origin on an OPTIONS answer', async () => {
    const configured = await createAnygrest(
      { knex: database.knex, dialect: 'sqlite' },
      { cors: { allowedOrigins: ['http://example.com'] } },
    );
    const response = await configured.app.fetch(
      new Request('http://localhost/posts', { method: 'OPTIONS', headers: { origin: 'http://invalid.com' } }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('access-control-allow-methods'), null);
    await response.text();
  });
});

describe('Server-Timing phases (ServerTimingSpec)', () => {
  it('renders only the phases that ran, in metric order (ServerTimingSpec)', () => {
    assert.deepEqual(serverTimings({}), []);
    // Order is the `Metric` tag (`Performance.hs` `sortOn fst`), never the
    // order the phases were measured in.
    assert.deepEqual(serverTimings({ transaction: 3, jwt: 1, response: 5, plan: 2 }), [
      ['jwt', 1],
      ['plan', 2],
      ['transaction', 3],
      ['response', 5],
    ]);
    const request = new Request('http://localhost/items');
    const response = finish(request, new Response(null, { status: 200 }), { schemaName: 'public' }, {
      serverTiming: serverTimings({ parse: 0, jwt: 1.23456 }),
    });
    assert.equal(response.headers.get('server-timing'), 'jwt;dur=1.235, parse;dur=0.000');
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
  it('answers OPTIONS on a table with 200, Allow and no CORS without an Origin (H3)', async () => {
    const response = await request('/posts', { method: 'OPTIONS' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');
    // The `*` is the CORS middleware's, scoped to a request carrying `Origin`.
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(await response.text(), '');
  });

  it('answers OPTIONS on a table carrying an Origin with Allow and `*`', async () => {
    const response = await request('/posts', { method: 'OPTIONS', headers: ORIGIN });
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
    assert.equal(
      response.headers.get('access-control-allow-methods'),
      'GET, POST, PATCH, PUT, DELETE, OPTIONS, HEAD',
    );
    assert.equal(
      response.headers.get('access-control-allow-headers'),
      'Authorization, Foo, Bar, Accept, Accept-Language, Content-Language',
    );
    assert.equal(response.headers.get('access-control-max-age'), '86400');
    assert.equal(response.headers.get('access-control-expose-headers'), null);
    await response.text();
  });

  it('answers a preflight on an unknown table with 200, never 404, and advertises no Allow (H3)', async () => {
    const response = await request('/nope', { method: 'OPTIONS', headers: ORIGIN });
    assert.equal(response.status, 200);
    // The path is not a resource: its methods are not advertised.
    assert.equal(response.headers.get('allow'), null);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    await response.text();
  });

  it('answers a preflight under /rpc with 200, never 404, and advertises no Allow (H3)', async () => {
    // `/rpc/nope` is a two-segment path, which Hono cannot match as `/:table`;
    // the preflight is still answered, and like any path the app does not
    // route specifically it lists no methods.
    const response = await request('/rpc/nope', { method: 'OPTIONS', headers: ORIGIN });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('allow'), null);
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
    // of the two wins. Without a count there is no table total, and
    // `rangeStatus _ _ Nothing = status200` (RangeQuery.hs:107).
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
    // The server cannot know that the range covers everything without a count,
    // but that only leaves the total as `*`; the status is still 200
    // (`RangeQuery.hs:107`).
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-range'), '0-2/*');
    assert.equal((await response.json() as unknown[]).length, 3);
  });

  it('lets the Range header override limit and offset (H6)', async () => {
    // A `Range` header replaces the root's range (`Plan.hs:1044-1052`
    // `addRanges` → `updateNode`): it reads the header's rows, so the
    // request's `limit`/`offset` no longer page the statement. The page starts
    // at the header's lower bound (`RangeQuery.hs:98`), which is what the
    // status and `Content-Range` report.
    const response = await request('/posts?select=id&order=id&limit=2&offset=1', {
      headers: { range: '1-5', prefer: 'count=exact' },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), '1-2/3');
    assert.deepEqual(await response.json(), [{ id: 2 }, { id: 3 }]);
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

describe('Cache-Control default', () => {
  it('sends no-store on a read, an error and a write that sets none', async () => {
    const read = await request('/posts?select=id');
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'no-store');
    await read.text();

    const missing = await request('/nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    await missing.text();

    const write = await request('/posts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', prefer: 'return=minimal' },
      body: JSON.stringify({ user_id: 1, title: 'cache', published: 0 }),
    });
    assert.equal(write.status, 201);
    assert.equal(write.headers.get('cache-control'), 'no-store');
    await write.text();
  });

  it('lets the cacheControl option replace or disable the default', async () => {
    const configured = await createAnygrest(
      { knex: database.knex, dialect: 'sqlite' },
      { cacheControl: 'private, max-age=60' },
    );
    const replaced = await configured.app.fetch(new Request('http://localhost/posts?select=id'));
    assert.equal(replaced.headers.get('cache-control'), 'private, max-age=60');
    await replaced.text();

    const disabled = await createAnygrest(
      { knex: database.knex, dialect: 'sqlite' },
      { cacheControl: null },
    );
    const none = await disabled.app.fetch(new Request('http://localhost/posts?select=id'));
    assert.equal(none.headers.get('cache-control'), null);
    await none.text();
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

  it('answers 416 for an empty page that a range asked for (P9)', () => {
    // `RangeSpec.hs:43,151` expect a request whose range starts at an empty
    // resource's first row to be unsatisfiable: `An offset of 1 was requested,
    // but there are only 0 rows`, with `Content-Range: */0`.
    assert.throws(
      () => rangeStatus(0, 0, 0, true),
      (error: unknown) => error instanceof AnygrestError && error.status === 416 && error.code === 'PGRST103',
    );
    // Without a range the same empty read is the ordinary `*/*` answer.
    assert.deepEqual(rangeStatus(0, 0, 0, false), { status: 200, contentRange: '*/0', lower: 0 });
  });

  it('answers 200 for any page whose total is unknown, empty or not (P9)', () => {
    // `rangeStatus _ _ Nothing = status200` (RangeQuery.hs:107) comes first,
    // before the `lower > total` and 206 rules, so `0 0 Nothing` is 200 too --
    // the constraint that it had to stay 206 does not match upstream.
    assert.deepEqual(rangeStatus(0, 0, null, true), { status: 200, contentRange: '*/*', lower: 0 });
    // `limit=1` over the empty result of `?being=eq.999` once answered 206.
    assert.deepEqual(rangeStatus(0, 1, null, true), { status: 200, contentRange: '0-0/*', lower: 0 });
  });
});

describe('JSON bodies carry the charset and a byte Content-Length (H9)', () => {
  const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

  it('sends application/json; charset=utf-8 on a read and the OpenAPI document (H9)', async () => {
    const read = await request('/posts?select=id,title&order=id');
    assert.equal(read.status, 200, '/posts');
    assert.equal(read.headers.get('content-type'), 'application/json; charset=utf-8', '/posts');
    await read.text();

    // The document carries its own type (`Response.hs:217` sends `MTOpenAPI`).
    const document = await request('/');
    assert.equal(document.status, 200, '/');
    assert.equal(
      document.headers.get('content-type'),
      'application/openapi+json; charset=utf-8',
      '/',
    );
    await document.text();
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
  it('sends CORS and Vary on 404 and 4xx errors (H16)', async () => {
    for (const [path, status] of [['/nope', 404], ['/posts?select=missing', 400]] as const) {
      const response = await request(path, { headers: ORIGIN });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('access-control-allow-origin'), '*', path);
      assert.equal(response.headers.get('vary'), 'Accept, Prefer, Range', path);
      await response.text();
    }
  });

  it('sends Content-Profile on an error once the request negotiated a profile (H-3)', async () => {
    const response = await request('/posts?select=missing', {
      headers: { ...ORIGIN, 'accept-profile': 'public' },
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('content-profile'), 'public');
    await response.text();
  });
});

describe('Content-Profile (H-3)', () => {
  it('omits Content-Profile when only a single schema is exposed', async () => {
    // PostgREST sends the header only when the schema was negotiated by a
    // profile header, or when several schemas make the default one a
    // negotiation (`ApiRequest.hs:210-227`, `Response.hs:263-268`).
    for (const init of [{}, { headers: ORIGIN }]) {
      const response = await request('/posts?select=id', init);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-profile'), null);
      await response.text();
    }
  });

  it('sends Content-Profile when the request names the exposed schema', async () => {
    const response = await request('/posts?select=id', { headers: { 'accept-profile': 'public' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-profile'), 'public');
    await response.text();
  });

  it('sends Content-Profile on a write that names it', async () => {
    const response = await request('/posts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-profile': 'public', prefer: 'return=minimal' },
      body: JSON.stringify({ user_id: 1, title: 'profile', published: 0 }),
    });
    // An insert is `201` even with `return=minimal` (`Response.hs:106-115`).
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('content-profile'), 'public');
    await response.text();
  });
});

describe('Content-Location (H-2)', () => {
  it('sets Content-Location with alphabetized params', async () => {
    // PostgREST QuerySpec.hs "Sets Content-Location with alphabetized params".
    const response = await request('/posts?title=eq.x&id=neq.1&select=id', { headers: { prefer: 'count=exact' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-location'), '/posts?id=neq.1&select=id&title=eq.x');
    await response.text();
  });

  it('omits the question mark when there are no params', async () => {
    // PostgREST QuerySpec.hs "Omits question mark when there are no params".
    const response = await request('/posts');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-location'), '/posts');
    await response.text();
  });

  it('does not add Content-Location to a mutation', async () => {
    // A write answers `Location` / `Content-Range` instead (`Response.hs:97-111`).
    const response = await request('/posts?id=eq.1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ published: 0 }),
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('content-location'), null);
    await response.text();
  });
});

describe('Accept negotiation and CSV (H-1)', () => {
  it('rejects an Accept no handler produces, listing the entries as sent', async () => {
    // PostgREST QuerySpec.hs "fails on bad accept type"; the accepted types are
    // the request's own entries, in order (`Error.hs:104,184`).
    const response = await request('/posts', { headers: { accept: 'text/unknowntype' } });
    assert.equal(response.status, 406);
    assert.deepEqual(await body(response), {
      message: 'None of these media types are available: text/unknowntype',
      code: 'PGRST107',
      details: null,
      hint: null,
    });
  });

  it('serves JSON for */* and for an unknown type followed by */*', async () => {
    // PostgREST QuerySpec.hs "accepts */*" and "prefers an available type".
    for (const accept of ['*/*', 'text/unknowntype, */*']) {
      const response = await request('/posts?select=id', { headers: { accept } });
      assert.equal(response.status, 200, accept);
      assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.ok(Array.isArray(await response.json()));
    }
  });

  it('serves CSV in client order when it is asked for first', async () => {
    // PostgREST QuerySpec.hs "accepts text/csv before */*".
    const response = await request('/posts?select=id&id=eq.1', { headers: { accept: 'text/csv, */*' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(await response.text(), 'id\n1');
  });

  it('serves CSV after an unknown type and with a version parameter', async () => {
    // PostgREST QuerySpec.hs "accepts a known type after an unknown one" and
    // "serves CSV with a media type parameter".
    for (const accept of ['text/unknowntype, text/csv', 'text/csv; version=1']) {
      const response = await request('/posts?select=id&id=eq.1', { headers: { accept } });
      assert.equal(response.status, 200, accept);
      assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
      assert.equal(await response.text(), 'id\n1');
    }
  });

  it('writes the header line from the first row and quotes like COPY ... CSV', async () => {
    // `asCsvF` (`Query/SqlFragment.hs:208-222`) keeps the header and strips the
    // braces of each row's JSON; PostgreSQL's CSV quoting stays.
    const response = await request('/posts?select=title,published&id=eq.1', { headers: { accept: 'text/csv' } });
    assert.equal(response.status, 200);
    const [header, first] = (await response.text()).split('\n');
    assert.equal(header, 'title,published');
    assert.match(first ?? '', /,/);
  });

  // An unknown routine is `PGRST202` whatever the `Accept`: PostgREST resolves
  // the routine before it negotiates the content type
  // (`callReadPlan`/`Plan.hs:230-238` runs before `negotiateContent`).
  it('answers 202 for an unknown routine even with text/csv', async () => {
    const response = await request('/rpc/none', { headers: { accept: 'text/csv' } });
    assert.equal(response.status, 404);
    assert.equal((await body(response)).code, 'PGRST202');
  });
});

describe('nulls=stripped (H-1)', () => {
  // PostgREST NullsStripSpec.hs: the `nulls=stripped` parameter of both PGRST
  // vendor types is a media type of its own, with its own Content-Type.
  it('strips nulls from an array document and says so in Content-Type', async () => {
    const response = await request('/users?select=id,name&id=gte.3&order=id.asc', {
      headers: { accept: 'application/vnd.pgrst.array+json;nulls=stripped' },
    });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('content-type'),
      'application/vnd.pgrst.array+json;nulls=stripped; charset=utf-8',
    );
    const rows = (await response.json()) as Array<Record<string, unknown>>;
    assert.ok(rows.length > 0);
    for (const row of rows) {
      for (const value of Object.values(row)) assert.notEqual(value, null);
    }
  });

  it('strips nulls from a single object', async () => {
    const response = await request('/users?select=id,name,bio&id=eq.2', {
      headers: { accept: 'application/vnd.pgrst.object+json;nulls=stripped' },
    });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('content-type'),
      'application/vnd.pgrst.object+json;nulls=stripped; charset=utf-8',
    );
    assert.deepEqual(await body(response), { id: 2, name: 'Alan Turing' });
  });

  it('keeps nulls without the parameter', async () => {
    const response = await request('/users?select=id,bio&id=eq.2', {
      headers: { accept: 'application/vnd.pgrst.array+json' },
    });
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await response.json(), [{ id: 2, bio: null }]);
  });

  it('strips nulls from the row a write returns', async () => {
    const response = await request('/users?select=id,bio', {
      method: 'POST',
      headers: {
        accept: 'application/vnd.pgrst.object+json;nulls=stripped',
        prefer: 'return=representation',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Stripped Writer', email: 'stripped@example.com', bio: null }),
    });
    assert.equal(response.status, 201);
    assert.equal(
      response.headers.get('content-type'),
      'application/vnd.pgrst.object+json;nulls=stripped; charset=utf-8',
    );
    const written = await body(response);
    assert.deepEqual(written, { id: 4 });
  });
});
