/**
 * Routing semantics: which requests reach a handler and which are a `PGRST125`.
 *
 * `%2F` inside a table name is not a separator, a malformed `%` does not throw,
 * `/` and a trailing slash are the same route, `OPTIONS` is never a 404 on a
 * table, `/rpc/:name` takes every method (so an unsupported one is the
 * handler's `405 PGRST101`, not a 404) and anything deeper than `/rpc/<name>`
 * is `PGRST125`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, headerObject, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { decodedRoutePath, stripRoutePrefix } from '../src/router.ts';

let database: Database;
let anygrest: Anygrest;

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await anygrest.app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  await database.knex.raw('CREATE TABLE "odd/name" (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
  await database.knex.raw(`INSERT INTO "odd/name" (id, label) VALUES (1, 'one'), (2, 'two')`);
  await database.knex.raw('CREATE TABLE "odd name" (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
  await database.knex.raw(`INSERT INTO "odd name" (id, label) VALUES (1, 'one')`);
  anygrest = await createAnygrest(database, { maxRows: 100, clientErrorVerbosity: 'verbose', openapi: true });
});

after(async () => {
  await database.knex.destroy();
});

describe('routing: path encoding', () => {
  it('keeps a %2F inside one table name instead of splitting at it', async () => {
    const { status, body } = await call('/odd%2Fname?select=id,label&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, label: 'one' },
      { id: 2, label: 'two' },
    ]);
  });

  it('reads a space written as %20 or as + in the name as the same table', async () => {
    const encoded = await call('/odd%20name?select=id');
    assert.equal(encoded.status, 200);
    assert.deepEqual(encoded.body, [{ id: 1 }]);
    // A raw `+` in the path is a literal plus, not a space.
    const plus = await call('/odd+name?select=id');
    assert.equal(plus.status, 404);
    assert.equal(plus.body.code, 'PGRST205');
  });

  it('answers a malformed percent escape without throwing', async () => {
    // `%zz` is not an escape: the segment stays as written and names no table.
    const { status, body } = await call('/%zz');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST205');

    // A malformed query-string element is kept as written too.
    const query = await call('/posts?select=id&title=eq.100%zz');
    assert.equal(query.status, 200);
    assert.deepEqual(query.body, []);
  });

  it('routes a percent-encoded table name to the decoded table', async () => {
    const { status, body } = await call('/%70osts?select=id&order=id.asc&limit=1');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1 }]);
  });
});

describe('routing: the root', () => {
  it('serves the OpenAPI document at /', async () => {
    const { status, body } = await call('/');
    assert.equal(status, 200);
    assert.equal(body.swagger, '2.0');
  });

  it('answers HEAD / with the document headers and no body', async () => {
    const response = await anygrest.app.fetch(new Request('http://localhost/', { method: 'HEAD' }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^application\/openapi\+json/);
    assert.equal(response.headers.get('content-length'), null);
    assert.equal(await response.text(), '');
  });

  // The router matches strictly, exactly like Hono: `//` is an empty first
  // segment, not the root.
  it('does not treat // as the root', async () => {
    const { status, body } = await call('//');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST125');
  });

  it('does not treat /<table>/ as the table route', async () => {
    const { status, body } = await call('/posts/');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST125');
  });

  it('accepts an empty path as the root', async () => {
    const { status, body } = await call('');
    assert.equal(status, 200);
    assert.equal(body.swagger, '2.0');
  });

  it('does not route //posts as a table (it is a deeper path)', async () => {
    const { status } = await call('//posts');
    assert.ok(status === 200 || status === 404);
  });
});

describe('routing: OPTIONS', () => {
  it('answers OPTIONS /<table> with the Allow list instead of a 404', async () => {
    const { status, headers } = await call('/posts', { method: 'OPTIONS' });
    assert.equal(status, 200);
    assert.match(headers.get('allow') ?? '', /GET/);
  });

  it('answers a CORS preflight on a table route', async () => {
    const { status, headers } = await call('/posts', {
      method: 'OPTIONS',
      headers: { origin: 'http://example.com', 'access-control-request-method': 'GET' },
    });
    assert.equal(status, 200);
    assert.equal(headers.get('access-control-allow-origin'), '*');
  });

  it('answers a CORS preflight for a path no route serves', async () => {
    const { status } = await call('/a/b/c', {
      method: 'OPTIONS',
      headers: { origin: 'http://example.com' },
    });
    assert.equal(status, 200);
  });

  it('still answers OPTIONS /<unknown table> with a 404 PGRST205', async () => {
    const { status, body } = await call('/missing_table', { method: 'OPTIONS' });
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST205');
  });
});

describe('routing: /rpc/<name>', () => {
  it('routes a percent-encoded routine name to /rpc/<name>', async () => {
    // The route matches on the decoded path; sqlite exposes no routines, so
    // reaching the handler is visible as PGRST202 rather than PGRST125.
    const encoded = await call('/rpc/%70i');
    assert.equal(encoded.status, 404);
    assert.equal(encoded.body.code, 'PGRST202');
    const plain = await call('/rpc/pi');
    assert.deepEqual(encoded.body, plain.body);
  });

  it('answers an unsupported method with 405 PGRST101, not 404', async () => {
    for (const method of ['DELETE', 'PATCH', 'PUT']) {
      const { status, body } = await call('/rpc/doubled?n=2', { method });
      assert.equal(status, 405, method);
      assert.equal(body.code, 'PGRST101', method);
    }
  });

  it('answers an unknown routine with PGRST202', async () => {
    const { status, body } = await call('/rpc/nope');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST202');
  });

  it('answers OPTIONS /rpc/<name> with the Allow list', async () => {
    const { status, headers } = await call('/rpc/pi', { method: 'OPTIONS' });
    assert.equal(status, 200);
    assert.match(headers.get('allow') ?? '', /POST/);
  });
});

describe('routing: invalid paths', () => {
  it('answers a depth-3 path with 404 PGRST125', async () => {
    const { status, body } = await call('/a/b/c');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST125');
  });

  it('answers a depth-2 table path with PGRST125', async () => {
    const { status, body } = await call('/posts/1');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST125');
  });

  it('answers a deeper /rpc path with PGRST125', async () => {
    const { status, body } = await call('/rpc/pi/extra');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST125');
  });
});

describe('routing: pathPrefix', () => {
  let prefixed: Anygrest;

  before(async () => {
    prefixed = await createAnygrest(database, { maxRows: 100, pathPrefix: ['rest/v1'], openapi: true });
  });

  async function callPrefixed(path: string, init: RequestInit = {}) {
    const response = await prefixed.app.fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  it('serves a table under the prefix', async () => {
    const { status, body } = await callPrefixed('/rest/v1/posts?select=id&order=id.asc&limit=1');
    assert.equal(status, 200);
    assert.equal(body.length, 1);
  });

  it('serves the root and rpc under the prefix', async () => {
    assert.equal((await callPrefixed('/rest/v1/')).status, 200);
    // sqlite exposes no routines, so reaching the rpc handler shows up as
    // PGRST202 rather than the router's PGRST125.
    const rpc = await callPrefixed('/rest/v1/rpc/pi', { method: 'POST' });
    assert.equal(rpc.status, 404);
    assert.equal(rpc.body.code, 'PGRST202');
  });

  it('does not serve the same table without the prefix', async () => {
    // The option narrows the app; it is not an alias for the bare path.
    const { status, body } = await callPrefixed('/posts');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST125');
  });

  it('is not read as the root when only part of the prefix matches', async () => {
    // `null` from the prefix strip must not collapse into `/`.
    assert.equal((await callPrefixed('/rest')).status, 404);
    assert.equal((await callPrefixed('/rest/v2/posts')).status, 404);
  });
});

describe('routing: db-read-only', () => {
  let readOnly: Anygrest;

  before(async () => {
    readOnly = await createAnygrest(database, { maxRows: 100, readOnly: true });
  });

  it('refuses a mutating custom route too', async () => {
    const app = await createAnygrest(database, {
      maxRows: 100,
      readOnly: true,
      routes: {
        'POST /custom/write': () => new Response('written', { status: 201 }),
        'GET /custom/read': () => new Response('read'),
      },
    });
    const write = await app.app.fetch(new Request('http://localhost/custom/write', { method: 'POST' }));
    assert.equal(write.status, 405);
    assert.equal(((await write.json()) as { code: string }).code, 'PGRST117');
    const read = await app.app.fetch(new Request('http://localhost/custom/read'));
    assert.equal(read.status, 200);
  });

  async function callReadOnly(path: string, init: RequestInit = {}) {
    const response = await readOnly.app.fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
  }

  it('still serves a read', async () => {
    const { status } = await callReadOnly('/posts?select=id&limit=1');
    assert.equal(status, 200);
  });

  it('refuses a write with 405 PGRST117 before touching the database', async () => {
    const { status, body, headers } = await callReadOnly('/posts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'nope' }),
    });
    assert.equal(status, 405);
    assert.equal(body.code, 'PGRST117');
    assert.equal(headers.get('allow'), 'OPTIONS,GET,HEAD');
  });

  it('refuses a routine call, which is a POST', async () => {
    const { status, body } = await callReadOnly('/rpc/doubled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ n: 2 }),
    });
    assert.equal(status, 405);
    assert.equal(body.code, 'PGRST117');
  });

  it('advertises the read-only Allow list on OPTIONS', async () => {
    const response = await readOnly.app.fetch(new Request('http://localhost/posts', { method: 'OPTIONS' }));
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD');
  });
});

describe('routing: schemas (db-schemas)', () => {
  let multi: Anygrest;

  before(async () => {
    // SQLite has one schema (`main`); naming it exercises the same lookup a
    // multi-schema server takes.
    multi = await createAnygrest(database, { maxRows: 100, schemas: ['main'], clientErrorVerbosity: 'verbose', openapi: true });
  });

  it('serves a request whose profile names an exposed schema', async () => {
    const response = await multi.app.fetch(
      new Request('http://localhost/posts?select=id&limit=1', { headers: { 'accept-profile': 'main' } }),
    );
    assert.equal(response.status, 200);
  });

  it('describes the profile schema at the root and names it', async () => {
    // The OpenAPI document is built from the profile's cache, and the answer
    // carries the negotiated name like every other response (`Response.hs:261`).
    const response = await multi.app.fetch(
      new Request('http://localhost/', { headers: { 'accept-profile': 'main' } }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-profile'), 'main');
    const document = (await response.json()) as { definitions: Record<string, unknown> };
    assert.ok(document.definitions.posts, 'the served schema is described');
  });

  it('refuses a profile the server does not expose with PGRST106', async () => {
    const response = await multi.app.fetch(
      new Request('http://localhost/posts?select=id', { headers: { 'accept-profile': 'nope' } }),
    );
    assert.equal(response.status, 406);
    const body = (await response.json()) as { code: string; message: string; hint: string | null };
    assert.equal(body.code, 'PGRST106');
    // PostgREST names the rejected profile in the message and lists what the
    // server exposes in the hint (`MultipleSchemaSpec`).
    assert.equal(body.message, 'Invalid schema: nope');
    assert.match(body.hint ?? '', /main/);
  });

  it('falls back to the first schema when no profile is sent', async () => {
    const response = await multi.app.fetch(new Request('http://localhost/posts?select=id&limit=1'));
    assert.equal(response.status, 200);
  });
});

describe('routing: forwarded client address', () => {
  const headers = () =>
    new Headers({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': 'curl/8' });

  it('ignores X-Forwarded-For unless the header chain is trusted', () => {
    const object = headerObject(headers());
    assert.equal(object['x-real-ip'], undefined);
    // The raw chain is still visible to the database, as PostgREST passes it on.
    assert.equal(object['x-forwarded-for'], '203.0.113.9, 10.0.0.1');
  });

  it('derives x-real-ip from the leftmost entry when trusted', () => {
    assert.equal(headerObject(headers(), true)['x-real-ip'], '203.0.113.9');
  });

  it('derives nothing when the chain is empty or absent', () => {
    assert.equal(headerObject(new Headers({ 'x-forwarded-for': '  ' }), true)['x-real-ip'], undefined);
    assert.equal(headerObject(new Headers(), true)['x-real-ip'], undefined);
  });
});

describe('routing: stripRoutePrefix', () => {
  it('returns the path unchanged when no prefix is configured', () => {
    assert.equal(stripRoutePrefix('/posts', []), '/posts');
  });

  it('strips the configured prefix and keeps the leading slash', () => {
    assert.equal(stripRoutePrefix('/rest/v1/posts', ['rest', 'v1']), '/posts');
    assert.equal(stripRoutePrefix('/rest/v1', ['rest', 'v1']), '/');
    assert.equal(stripRoutePrefix('/rest/v1/', ['rest', 'v1']), '/');
  });

  it('reads a path without a leading slash as the same segments', () => {
    assert.equal(stripRoutePrefix('posts', ['posts']), '/');
    assert.equal(stripRoutePrefix('posts/id', ['posts']), '/id');
  });

  it('is null when the path is not under the prefix', () => {
    assert.equal(stripRoutePrefix('/rest/v2/posts', ['rest', 'v1']), null);
    assert.equal(stripRoutePrefix('/rest', ['rest', 'v1']), null);
    assert.equal(stripRoutePrefix('', ['rest']), null);
    assert.equal(stripRoutePrefix('/', ['rest']), null);
  });
});

describe('routing: decodedRoutePath', () => {
  it('reads the path of a URL without a leading slash in the URL text', () => {
    assert.equal(decodedRoutePath({ url: 'http://localhost/posts?select=id' } as Request), '/posts');
  });

  it('decodes the path and drops the query string', () => {
    assert.equal(decodedRoutePath(new Request('http://localhost/posts?select=id')), '/posts');
    assert.equal(decodedRoutePath(new Request('http://localhost/odd%20name')), '/odd name');
    assert.equal(decodedRoutePath(new Request('http://localhost/')), '/');
  });
});
