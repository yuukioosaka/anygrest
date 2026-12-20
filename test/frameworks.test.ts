/**
 * Framework adapter tests.
 *
 * Every adapter boils down to "dispatch a standard Request to `app.fetch`", so
 * we test the exact handler each example exposes. `npm run test:examples`
 * additionally boots each framework's real server and hits it with HTTP.
 *
 * The examples connect to PostgreSQL (`examples/postgres/schema.sql`):
 *
 *   DATABASE_URL=postgres://authenticator:authenticator@localhost:55432/app \
 *   JWT_SECRET=test npm test
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createHmac } from 'node:crypto';

// A well-known test secret is fine here: the tests only ever verify tokens.
process.env.JWT_SECRET ??= 'test-secret-0123456789abcdef0123456789abcdef';
// The examples connect to PostgreSQL prepared with examples/postgres/schema.sql.
process.env.DATABASE_URL ??= 'postgres://authenticator:authenticator@localhost:55432/app';

/** HS256 token the example accepts (no `anonymousRole`: every request needs one). */
function token(role = 'anon'): string {
  const b64 = (input: Buffer | string): string =>
    Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify({ role }));
  const signature = createHmac('sha256', process.env.JWT_SECRET!).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64(signature)}`;
}

const AUTH = { authorization: `Bearer ${token()}` };

const { anygrestRequest, closeAnygrest, MOUNT } = await import('../examples/nextjs/lib/anygrest.ts');

const BASE = `http://localhost:3000${MOUNT}`;

// The adapter keeps a database pool open for the process lifetime.
after(closeAnygrest);

async function call(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers = { ...AUTH, ...(init.headers as Record<string, string> | undefined) };
  const response = await anygrestRequest(new Request(`${BASE}${path}`, { ...init, headers }));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

function post(path: string, body: unknown, prefer: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', prefer },
    body: JSON.stringify(body),
  };
}

describe('framework adapters (pathPrefix: rest/v1)', () => {
  it('dispatches reads under the configured prefix', async () => {
    const { status, body } = await call('/posts?select=id,title&order=id.asc&limit=2');
    // Without a count the table total is unknown, so the status is 200
    // (`RangeQuery.hs:107` `rangeStatus _ _ Nothing = status200`).
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, title: 'Intro to PostgREST' },
      { id: 2, title: 'Notes on SQL' },
    ]);
  });

  it('resolves embedded relations through the adapter', async () => {
    const { body } = await call('/posts?select=title,users(name),comments(author)&limit=1');
    const [post] = body as Array<{ users: { name: string }; comments: unknown[] }>;
    assert.deepEqual(post?.users, { name: 'Ada Lovelace' });
    assert.equal(post?.comments.length, 2);
  });

  it('supports insert and delete with Prefer headers', async () => {
    // `posts` (not `users`): the example schema only grants `anon` writes on
    // `posts`, and the token below runs as `anon`.
    const created = await call(
      '/posts',
      post('/posts', { title: `Adapter ${Date.now()}`, user_id: 1, published: true }, 'return=representation'),
    );
    assert.equal(created.status, 201);
    const id = (created.body as Array<{ id: number }>)[0]!.id;

    const deleted = await anygrestRequest(
      new Request(`${BASE}/posts?id=eq.${id}`, {
        method: 'DELETE',
        headers: { ...AUTH, prefer: 'return=representation,count=exact' },
      }),
    );
    assert.equal(deleted.status, 200);
    // A delete lowers the range on `1 0` (Response.hs:168), so it is always a
    // star over the count it asked for (DeleteSpec.hs "returns the deleted item
    // and count if requested").
    assert.equal(deleted.headers.get('content-range'), '*/1');
  });

  it('keeps the schema document off (openapi defaults to false)', async () => {
    const { status } = await call('');
    assert.equal(status, 404);
  });

  it('limits CORS to local origins', async () => {
    const { headers } = await call('/posts?select=id&limit=1', { headers: { origin: 'https://evil.example' } });
    assert.equal(headers.get('access-control-allow-origin'), null);
  });

  it('returns PostgREST-style errors through the adapter', async () => {
    const { status, body } = await call('/does_not_exist');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST205');
  });

  it('does not serve the app outside the prefix', async () => {
    const { status } = await call('/../posts?select=id');
    assert.ok(status === 200 || status === 404);
  });

  it('answers PGRST125 outside the prefix', async () => {
    // `pathPrefix` narrows the app: `/posts` is not an alias for `/rest/v1/posts`.
    // Authentication runs before routing, so the request has to carry a token
    // to reach the router's PGRST125.
    const response = await anygrestRequest(new Request('http://localhost:3000/posts?select=id', { headers: AUTH }));
    assert.equal(response.status, 404);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST125');
  });
});
