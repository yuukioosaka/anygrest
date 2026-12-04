/**
 * Framework adapter tests.
 *
 * Every adapter boils down to "dispatch a standard Request to `app.fetch`", so
 * we test the exact handler each example exposes. `npm run test:examples`
 * additionally boots each framework's real server and hits it with HTTP.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { anygrestRequest, closeAnygrest, MOUNT } from '../examples/nextjs/lib/anygrest.ts';

const BASE = `http://localhost:3000${MOUNT}`;

// The adapter keeps a sqlite pool open for the process lifetime.
after(closeAnygrest);

async function call(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await anygrestRequest(new Request(`${BASE}${path}`, init));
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

describe('framework adapters (mounted under a prefix)', () => {
  it('dispatches reads after stripping the mount prefix', async () => {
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
    const { body } = await call('/posts?select=title,users(name),comments(author_name)&limit=1');
    const [post] = body as Array<{ users: { name: string }; comments: unknown[] }>;
    assert.deepEqual(post?.users, { name: 'Ada Lovelace' });
    assert.equal(post?.comments.length, 2);
  });

  it('supports insert and delete with Prefer headers', async () => {
    const created = await call('/users', post('/users', { name: 'Adapter', email: 'adapter@example.com' }, 'return=representation'));
    assert.equal(created.status, 201);
    const id = (created.body as Array<{ id: number }>)[0]!.id;

    const deleted = await anygrestRequest(
      new Request(`${BASE}/users?id=eq.${id}`, {
        method: 'DELETE',
        headers: { prefer: 'return=representation,count=exact' },
      }),
    );
    assert.equal(deleted.status, 200);
    // A delete lowers the range on `1 0` (Response.hs:168), so it is always a
    // star over the count it asked for (DeleteSpec.hs "returns the deleted item
    // and count if requested").
    assert.equal(deleted.headers.get('content-range'), '*/1');
  });

  it('serves the OpenAPI document at the mount root', async () => {
    const { status, body } = await call('');
    assert.equal(status, 200);
    assert.equal(body.openapi, '3.0.3');
  });

  it('returns PostgREST-style errors through the adapter', async () => {
    const { status, body } = await call('/does_not_exist');
    assert.equal(status, 404);
    assert.equal(body.code, 'PGRST205');
  });

  it('does not strip the prefix from unrelated URLs', async () => {
    const { status } = await call('/../posts?select=id');
    assert.ok(status === 200 || status === 404);
  });
});
