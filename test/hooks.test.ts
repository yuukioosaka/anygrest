import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestOptions } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { AnygrestError } from '../src/errors.ts';
import { hookError } from '../src/hooks.ts';

const JWT_SECRET = 'secret-0123456789abcdef0123456789abcdef';

/** A fresh in-memory SQLite app seeded with the demo rows. */
async function makeApp(options: AnygrestOptions = {}): Promise<{ anygrest: Anygrest; database: Database }> {
  const database: Database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  const anygrest = await createAnygrest(database, { maxRows: 100, logLevel: 'crit', clientErrorVerbosity: 'verbose', ...options });
  return { anygrest, database };
}

async function json(response: Response): Promise<unknown> {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

describe('hooks', () => {
  it('beforeRequest may answer the request itself without reaching the table', async () => {
    let calls = 0;
    const { anygrest } = await makeApp({
      hooks: {
        beforeRequest: () => {
          calls += 1;
          return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
        },
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/users'));
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('retry-after'), '1');
      assert.equal(calls, 1);
      // The finished response still carries the protocol headers.
      assert.ok(response.headers.get('vary'));
    } finally {
      await anygrest.close();
    }
  });

  it('beforeRequest throwing an AnygrestError refuses the request with its status and code', async () => {
    const { anygrest } = await makeApp({
      hooks: {
        beforeRequest: () => {
          throw new AnygrestError(403, 'PGRST300', 'blocked by hook', 'no access to /users');
        },
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/users'));
      assert.equal(response.status, 403);
      const body = (await json(response)) as { code: string; message: string; details: string };
      assert.equal(body.code, 'PGRST300');
      assert.equal(body.message, 'blocked by hook');
      assert.equal(body.details, 'no access to /users');
    } finally {
      await anygrest.close();
    }
  });

  it('beforeRequest sees the request and the plain connection', async () => {
    let seen: { method: string; path: string; hasKnex: boolean } | undefined;
    const { anygrest } = await makeApp({
      hooks: {
        beforeRequest: (context) => {
          seen = { method: context.method, path: context.path, hasKnex: typeof context.database.knex.raw === 'function' };
        },
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/posts?select=id'));
      assert.equal(response.status, 200);
      assert.deepEqual(seen, { method: 'GET', path: '/posts', hasKnex: true });
    } finally {
      await anygrest.close();
    }
  });

  it('afterRead masks the rows before they are rendered', async () => {
    const { anygrest } = await makeApp({
      hooks: {
        afterRead: (_context, rows) =>
          rows.map((row) => ({ ...row, email: '***', computed: `${String(row.name).length}` })),
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/users?select=id,name,email&order=id.asc'));
      assert.equal(response.status, 200);
      const rows = (await json(response)) as Array<{ name: string; email: string; computed: string }>;
      assert.equal(rows.length, 3);
      assert.equal(rows[0]!.email, '***');
      assert.equal(rows[0]!.computed, '12');
    } finally {
      await anygrest.close();
    }
  });

  it('afterRead may filter rows and receives the parsed query', async () => {
    let seenQuery: unknown;
    const { anygrest } = await makeApp({
      hooks: {
        afterRead: (context, rows) => {
          seenQuery = context.query;
          return rows.filter((row) => row.published === true || row.published === 1);
        },
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/posts?select=id,published'));
      const rows = (await json(response)) as Array<{ id: number }>;
      assert.deepEqual(rows.map((row) => row.id).sort(), [1, 3]);
      assert.ok(seenQuery && typeof seenQuery === 'object');
    } finally {
      await anygrest.close();
    }
  });

  it('beforeWrite rejects a write that fails validation and rewrites one it accepts', async () => {
    const seen: string[] = [];
    const { anygrest } = await makeApp({
      hooks: {
        beforeWrite: (context, payload) => {
          seen.push(`${payload.op}:${context.resource}`);
          if (payload.op === 'insert') {
            const rows = payload.rows ?? [];
            for (const row of rows) {
              if (typeof row.title === 'string' && row.title.startsWith('bad')) {
                throw hookError(422, 'PGS001', 'title is not allowed');
              }
            }
            return { ...payload, rows: rows.map((row) => ({ ...row, title: `[hooked] ${String(row.title)}` })) };
          }
          return payload;
        },
      },
    });
    try {
      const rejected = await anygrest.fetch(
        new Request('http://localhost/posts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'bad title', user_id: 1 }),
        }),
      );
      assert.equal(rejected.status, 422);
      assert.equal(((await json(rejected)) as { code: string }).code, 'PGS001');

      const accepted = await anygrest.fetch(
        new Request('http://localhost/posts?select=id,title', {
          method: 'POST',
          headers: { 'content-type': 'application/json', prefer: 'return=representation' },
          body: JSON.stringify({ title: 'ok', user_id: 1 }),
        }),
      );
      assert.equal(accepted.status, 201);
      const rows = (await json(accepted)) as Array<{ title: string }>;
      assert.equal(rows[0]!.title, '[hooked] ok');
      assert.ok(seen.includes('insert:posts'));
    } finally {
      await anygrest.close();
    }
  });

  it('beforeWrite receives the patch of an update and the op of a delete', async () => {
    const ops: string[] = [];
    const { anygrest } = await makeApp({
      hooks: {
        beforeWrite: (_context, payload) => {
          ops.push(payload.op);
          if (payload.op === 'update' && payload.patch) return { ...payload, patch: { ...payload.patch, title: 'patched' } };
          return payload;
        },
      },
    });
    try {
      const patched = await anygrest.fetch(
        new Request('http://localhost/posts?id=eq.3&select=id,title', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', prefer: 'return=representation' },
          body: JSON.stringify({ title: 'ignored' }),
        }),
      );
      assert.equal(patched.status, 200);
      assert.equal(((await json(patched)) as Array<{ title: string }>)[0]!.title, 'patched');

      const deleted = await anygrest.fetch(new Request('http://localhost/comments?id=eq.99', { method: 'DELETE' }));
      assert.equal(deleted.status, 204);
      assert.deepEqual(ops, ['update', 'delete']);
    } finally {
      await anygrest.close();
    }
  });

  it('afterWrite transforms the rows a write returns', async () => {
    const { anygrest } = await makeApp({
      hooks: {
        afterWrite: (_context, rows) => rows.map((row) => ({ ...row, tag: 'written' })),
      },
    });
    try {
      const response = await anygrest.fetch(
        new Request('http://localhost/comments?select=id,body', {
          method: 'POST',
          headers: { 'content-type': 'application/json', prefer: 'return=representation' },
          body: JSON.stringify({ post_id: 1, author_name: 'Hook', body: 'hello hooks' }),
        }),
      );
      assert.equal(response.status, 201);
      const rows = (await json(response)) as Array<{ tag: string; body: string }>;
      assert.equal(rows[0]!.tag, 'written');
      assert.equal(rows[0]!.body, 'hello hooks');
    } finally {
      await anygrest.close();
    }
  });

  it('afterResponse sees the finished response, including errors, and may replace it', async () => {
    const statuses: number[] = [];
    const { anygrest } = await makeApp({
      hooks: {
        afterResponse: (_context, response) => {
          statuses.push(response.status);
          const headers = new Headers(response.headers);
          headers.set('x-hooked', 'yes');
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        },
      },
    });
    try {
      const ok = await anygrest.fetch(new Request('http://localhost/posts?select=id'));
      assert.equal(ok.headers.get('x-hooked'), 'yes');
      const missing = await anygrest.fetch(new Request('http://localhost/nope?select=id'));
      assert.equal(missing.headers.get('x-hooked'), 'yes');
      assert.deepEqual(statuses, [200, 404]);
    } finally {
      await anygrest.close();
    }
  });

  it('a failing afterResponse is ignored and the original response is sent', async () => {
    const { anygrest } = await makeApp({
      hooks: {
        afterResponse: () => {
          throw new Error('observer failed');
        },
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/posts?select=id'));
      assert.equal(response.status, 200);
      assert.equal(((await json(response)) as unknown[]).length, 3);
    } finally {
      await anygrest.close();
    }
  });
});

describe('custom routes', () => {
  it('serves a GET route with path parameters beside the generated API', async () => {
    const { anygrest } = await makeApp({
      routes: {
        'GET /custom/users/:name': async (context) => {
          const rows = await context.database.knex.raw('select id, name from users where name = ?', [context.params.name ?? '']);
          return Response.json({ users: rows, search: context.search.get('q') ?? null });
        },
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/custom/users/Ada%20Lovelace?q=hi'));
      assert.equal(response.status, 200);
      const body = (await json(response)) as { users: Array<{ name: string }>; search: string };
      assert.equal(body.users.length, 1);
      assert.equal(body.users[0]!.name, 'Ada Lovelace');
      assert.equal(body.search, 'hi');
      assert.ok(response.headers.get('vary'));
    } finally {
      await anygrest.close();
    }
  });

  it('serves a POST route and lets a non-matching method fall through to 404', async () => {
    const { anygrest } = await makeApp({
      routes: {
        'POST /custom/echo': async (context) => Response.json({ echoed: await context.request.json() }),
        '* /custom/any': () => new Response('any:x'),
      },
    });
    try {
      const post = await anygrest.fetch(
        new Request('http://localhost/custom/echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ a: 1 }),
        }),
      );
      assert.equal(post.status, 200);
      assert.deepEqual(await json(post), { echoed: { a: 1 } });

      const get = await anygrest.fetch(new Request('http://localhost/custom/echo'));
      assert.equal(get.status, 404);

      const any = await anygrest.fetch(new Request('http://localhost/custom/any', { method: 'DELETE' }));
      assert.equal(any.status, 200);
      assert.equal(await any.text(), 'any:x');
    } finally {
      await anygrest.close();
    }
  });

  it('HEAD hits the GET route without a body', async () => {
    const { anygrest } = await makeApp({
      routes: { 'GET /custom/ping': () => new Response('pong') },
    });
    try {
      const head = await anygrest.fetch(new Request('http://localhost/custom/ping', { method: 'HEAD' }));
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
    } finally {
      await anygrest.close();
    }
  });

  it('honours pathPrefix and rejects a malformed route key at startup', async () => {
    const { anygrest } = await makeApp({
      pathPrefix: ['rest', 'v1'],
      routes: { 'GET /custom/ping': () => new Response('pong') },
    });
    try {
      const under = await anygrest.fetch(new Request('http://localhost/rest/v1/custom/ping'));
      assert.equal(under.status, 200);
      const bare = await anygrest.fetch(new Request('http://localhost/custom/ping'));
      assert.equal(bare.status, 404);
    } finally {
      await anygrest.close();
    }
    const database: Database = { knex: createSqliteKnex(), dialect: 'sqlite' };
    await assert.rejects(
      () => createAnygrest(database, { logLevel: 'crit', routes: { 'not a route': () => new Response('x') } }),
      /routes/,
    );
    await database.knex.destroy();
  });

  it('beforeRead ANDs the returned filters onto a read before count and paging', async () => {
    const seen: Array<{ resource?: string; sub?: unknown; kind?: string }> = [];
    const { anygrest } = await makeApp({
      jwt: { secret: JWT_SECRET, anonymousRole: 'anon' },
      hooks: {
        beforeRead: (context) => {
          seen.push({ resource: context.resource, sub: context.claims?.sub, kind: context.kind });
          // A token's claims carry its sub; without a token (the anonymous
          // role) the hook leaves the query unfiltered.
          const sub = context.claims?.sub;
          if (context.resource === 'posts' && typeof sub === 'string') {
            return [{ column: 'user_id', value: `eq.${sub}` }];
          }
          return undefined;
        },
      },
    });
    const token = (payload: Record<string, unknown>) => {
      const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const body = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
      return `${body}.${createHmac('sha256', JWT_SECRET).update(body).digest('base64url')}`;
    };
    try {
      const response = await anygrest.fetch(
        new Request('http://localhost/posts?select=id,user_id&order=id', {
          headers: {
            Authorization: `Bearer ${token({ sub: '1', role: 'anon' })}`,
            Prefer: 'count=exact',
          },
        }),
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-range'), '0-1/2');
      assert.deepEqual(await json(response), [{ id: 1, user_id: 1 }, { id: 2, user_id: 1 }]);
      assert.ok(seen.some((entry) => entry.resource === 'posts' && entry.sub === '1' && entry.kind === 'table'));

      // The client's own filter is AND-ed with the hook's: user 1 asking for user 2's row gets nothing.
      const combined = await anygrest.fetch(
        new Request('http://localhost/posts?select=id&user_id=eq.2', {
          headers: { Authorization: `Bearer ${token({ sub: '1', role: 'anon' })}` },
        }),
      );
      assert.deepEqual(await json(combined), []);

      // Paging applies after the hook filter: limit=1 returns the first own row.
      const paged = await anygrest.fetch(
        new Request('http://localhost/posts?select=id&order=id&limit=1', {
          headers: { Authorization: `Bearer ${token({ sub: '1', role: 'anon' })}` },
        }),
      );
      assert.deepEqual(await json(paged), [{ id: 1 }]);

      // No sub: the hook adds nothing and all three posts are visible.
      const anonymous = await anygrest.fetch(new Request('http://localhost/posts?select=id&order=id'));
      assert.deepEqual(await json(anonymous), [{ id: 1 }, { id: 2 }, { id: 3 }]);
    } finally {
      await anygrest.close();
    }
  });

  it('beforeRead filters also bound PATCH and DELETE', async () => {
    const { anygrest } = await makeApp({
      jwt: { secret: JWT_SECRET, anonymousRole: 'anon' },
      hooks: {
        beforeRead: (context) =>
          context.resource === 'posts' && context.claims?.sub !== undefined && context.request.headers.get('x-test-no-hook') === null
            ? [{ column: 'user_id', value: 'eq.1' }]
            : undefined,
      },
    });
    try {
      const token = (payload: Record<string, unknown>) => {
        const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const body = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
        return `${body}.${createHmac('sha256', JWT_SECRET).update(body).digest('base64url')}`;
      };
      const auth = { Authorization: `Bearer ${token({ sub: '1', role: 'anon' })}` };
      // User 2's post (id 3) is out of reach: the patch changes nothing.
      const untouched = await anygrest.fetch(
        new Request('http://localhost/posts?id=eq.3&select=id,title', {
          method: 'PATCH',
          headers: { ...auth, 'content-type': 'application/json', prefer: 'return=representation' },
          body: JSON.stringify({ title: 'hijacked' }),
        }),
      );
      assert.equal(untouched.status, 200);
      assert.deepEqual(await json(untouched), []);

      // Read the row back without the hook filter (the hook would hide it too).
      const still = await anygrest.fetch(new Request('http://localhost/posts?id=eq.3&select=title'));
      assert.deepEqual(await json(still), [{ title: 'On Computable Numbers' }]);

      // The same delete removes nothing; a post of user 1 is deleted.
      const deleted = await anygrest.fetch(new Request('http://localhost/posts?id=eq.2', { method: 'DELETE', headers: auth }));
      assert.equal(deleted.status, 204);
      const remaining = await anygrest.fetch(new Request('http://localhost/posts?select=id&order=id', { headers: auth }));
      // Still filtered by the hook: only user 1's remaining post is visible.
      assert.deepEqual(await json(remaining), [{ id: 1 }]);
      const all = await anygrest.fetch(
        new Request('http://localhost/posts?select=id&order=id', { headers: { 'x-test-no-hook': '1' } }),
      );
      assert.deepEqual(await json(all), [{ id: 1 }, { id: 3 }]);
    } finally {
      await anygrest.close();
    }
  });

  it('beforeRead filters are validated like request filters (PGRST100 / PGRST204)', async () => {
    let returned: Array<{ column: string; value: string }> | undefined;
    const { anygrest } = await makeApp({
      hooks: { beforeRead: () => (returned ? returned : undefined) },
    });
    try {
      returned = [{ column: 'no_such_column', value: 'eq.1' }];
      const unknownColumn = await anygrest.fetch(new Request('http://localhost/posts?select=id'));
      assert.equal(unknownColumn.status, 400);
      assert.equal(((await json(unknownColumn)) as { code: string }).code, 'PGRST204');

      returned = [{ column: 'id', value: 'bogus' }];
      const badValue = await anygrest.fetch(new Request('http://localhost/posts?select=id'));
      assert.equal(badValue.status, 400);
      assert.equal(((await json(badValue)) as { code: string }).code, 'PGRST100');

      returned = [{ column: 'comments.body', value: 'eq.great' }];
      const unknownEmbed = await anygrest.fetch(new Request('http://localhost/posts?select=id'));
      assert.equal(unknownEmbed.status, 400);
      assert.equal(((await json(unknownEmbed)) as { code: string }).code, 'PGRST204');

      returned = [{ column: 'id', value: 'gt.0' }, { column: 'user_id', value: 'eq.1' }];
      const ok = await anygrest.fetch(new Request('http://localhost/posts?select=id&order=id'));
      assert.equal(ok.status, 200);
      assert.deepEqual(await json(ok), [{ id: 1 }, { id: 2 }]);
    } finally {
      await anygrest.close();
    }
  });

  it('beforeRead filters apply to the rows an insert reads back', async () => {
    const { anygrest } = await makeApp({
      hooks: {
        beforeRead: () => [{ column: 'user_id', value: 'eq.2' }],
      },
    });
    try {
      const inserted = await anygrest.fetch(
        new Request('http://localhost/posts?select=id,user_id', {
          method: 'POST',
          headers: { 'content-type': 'application/json', prefer: 'return=representation' },
          body: JSON.stringify({ user_id: 2, title: 'Owned by 2' }),
        }),
      );
      assert.equal(inserted.status, 201);
      assert.deepEqual(await json(inserted), [{ id: 4, user_id: 2 }]);
    } finally {
      await anygrest.close();
    }
  });

  it('passes the route kind and no claims on an unauthenticated request', async () => {
    const { anygrest } = await makeApp({
      routes: {
        'GET /custom/whoami': (context) =>
          Response.json({ role: context.role ?? null, claims: context.claims ?? null, kind: context.kind }),
      },
    });
    try {
      const response = await anygrest.fetch(new Request('http://localhost/custom/whoami'));
      assert.equal(response.status, 200);
      assert.deepEqual(await json(response), { role: null, claims: {}, kind: 'route' });
    } finally {
      await anygrest.close();
    }
  });
});
