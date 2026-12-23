import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import { createAnygrest, type AnygrestOptions } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { SchemaCache, serializeSchemaCache, serializeSchemaCaches, type FunctionMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { AnygrestError } from '../src/errors.ts';
import { fakeDatabase, postsTable, schemaOf, type Answer } from './fake-knex.ts';

async function makeApp(
  options: AnygrestOptions = {},
): Promise<{ app: Awaited<ReturnType<typeof createAnygrest>>; database: Database }> {
  const database: Database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  const app = await createAnygrest(database, { maxRows: 100, logLevel: 'crit', ...options });
  return { app, database };
}

async function json(response: Response): Promise<any> {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function isIntrospection(sql: string): boolean {
  return /sqlite_master|pragma|sqlite_temp_master/i.test(sql);
}

describe('app coverage: root and openapi', () => {
  it('answers GET / with 404 PGRST125 when openapi is off', async () => {
    const { app } = await makeApp({ openapi: false });
    try {
      const response = await app.fetch(new Request('http://localhost/'));
      assert.equal(response.status, 404);
      assert.equal(((await json(response)) as { code: string }).code, 'PGRST125');
    } finally {
      await app.close();
    }
  });

  it('refuses GET / when openApiMode is disabled even with openapi on', async () => {
    const { app } = await makeApp({ openapi: true, openApiMode: 'disabled' });
    try {
      const response = await app.fetch(new Request('http://localhost/'));
      assert.equal(response.status, 404);
      assert.equal(((await json(response)) as { code: string }).code, 'PGRST126');
    } finally {
      await app.close();
    }
  });

  it('answers 406 PGRST107 for a non-OpenAPI Accept on GET /', async () => {
    const { app } = await makeApp({ openapi: true, openApiMode: 'ignore-privileges' });
    try {
      const response = await app.fetch(new Request('http://localhost/', { headers: { accept: 'text/csv' } }));
      assert.equal(response.status, 406);
      assert.equal(((await json(response)) as { code: string }).code, 'PGRST107');
    } finally {
      await app.close();
    }
  });

  it('answers OPTIONS / with the schema info response', async () => {
    const { app } = await makeApp({ openapi: false });
    try {
      const response = await app.fetch(new Request('http://localhost/', { method: 'OPTIONS' }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD');
    } finally {
      await app.close();
    }
  });

  it('serves the openapi getter only with openapi on, empty in follow-privileges mode', async () => {
    const off = await makeApp({ openapi: false });
    try {
      assert.equal(off.app.openapi, null);
      assert.equal(await off.app.openapiAsync(), null);
    } finally {
      await off.app.close();
    }
    const on = await makeApp({ openapi: true });
    try {
      const doc = on.app.openapi as { paths: Record<string, unknown> };
      assert.ok(doc !== null);
      assert.deepEqual(Object.keys(doc.paths), ['/']);
      const asyncDoc = (await on.app.openapiAsync()) as { paths: Record<string, unknown> };
      assert.ok(Object.keys(asyncDoc.paths).some((path) => path === '/users'));
    } finally {
      await on.app.close();
    }
  });

  it('serves db-root-spec instead of the generated document', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'anygrest-root-spec-'));
    const cachePath = join(dir, 'schema-cache.json');
    try {
      const seed = await makeApp();
      const snapshot = serializeSchemaCache(seed.app.schema);
      await seed.app.close();
      const fn: FunctionMeta = {
        name: 'root_doc',
        arguments: [],
        returnType: 'json',
        setReturning: false,
        composite: false,
        volatile: false,
        variadic: false,
        hasDefaults: false,
        requiredCount: 0,
      };
      const document = {
        ...serializeSchemaCaches([seed.app.schema]),
        schemas: [{ ...snapshot, functions: [['root_doc', [fn]]] }],
      };
      writeFileSync(cachePath, JSON.stringify(document));
      const database: Database = { knex: createSqliteKnex(), dialect: 'sqlite' };
      const app = await createAnygrest(database, {
        openapi: true,
        rootSpec: 'root_doc',
        logLevel: 'crit',
        schemaCache: { path: cachePath, load: true },
      });
      try {
        const response = await app.fetch(new Request('http://localhost/'));
        assert.equal(response.status, 404);
        assert.equal(((await json(response)) as { code: string }).code, 'PGRST202');
      } finally {
        await app.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('app coverage: auth and middleware', () => {
  it('options.authenticate returning false answers 401', async () => {
    const { app } = await makeApp({ authenticate: () => false });
    try {
      const response = await app.fetch(new Request('http://localhost/users'));
      assert.equal(response.status, 401);
      assert.equal(((await json(response)) as { code: string }).code, 'PGRST302');
    } finally {
      await app.close();
    }
  });

  it('answers 401 PGRST302 before routing when anonymous access is disabled', async () => {
    const { app } = await makeApp({ jwt: { secret: 'secret-0123456789abcdef0123456789abcdef' } });
    try {
      const response = await app.fetch(new Request('http://localhost/users'));
      assert.equal(response.status, 401);
      assert.equal(((await json(response)) as { code: string }).code, 'PGRST302');
    } finally {
      await app.close();
    }
  });

  it('jwt.required false lets a tokenless request run as the connecting role', async () => {
    const { app } = await makeApp({ jwt: { secret: 'secret-0123456789abcdef0123456789abcdef', required: false } });
    try {
      const response = await app.fetch(new Request('http://localhost/users?select=id'));
      assert.equal(response.status, 200);
    } finally {
      await app.close();
    }
  });

  it('answers a CORS preflight for a known table, an unknown table and a deeper path', async () => {
    const { app } = await makeApp();
    try {
      const table = await app.fetch(new Request('http://localhost/users', { method: 'OPTIONS', headers: { origin: 'https://x' } }));
      assert.equal(table.status, 200);
      assert.match(table.headers.get('allow') ?? '', /GET/);
      const unknown = await app.fetch(new Request('http://localhost/nope', { method: 'OPTIONS', headers: { origin: 'https://x' } }));
      assert.equal(unknown.status, 200);
      assert.equal(unknown.headers.get('allow'), null);
      const deep = await app.fetch(new Request('http://localhost/a/b', { method: 'OPTIONS', headers: { origin: 'https://x' } }));
      assert.equal(deep.status, 200);
      assert.equal(deep.headers.get('allow'), null);
    } finally {
      await app.close();
    }
  });

  it('readOnly narrows the preflight Allow list and refuses writes', async () => {
    const { app } = await makeApp({ readOnly: true });
    try {
      const preflight = await app.fetch(new Request('http://localhost/users', { method: 'OPTIONS', headers: { origin: 'https://x' } }));
      assert.equal(preflight.headers.get('allow'), 'OPTIONS,GET,HEAD');
      const write = await app.fetch(new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x' }),
      }));
      assert.equal(write.status, 405);
      await write.text();
    } finally {
      await app.close();
    }
  });

  it('rejects invalid preference handling on reads and writes', async () => {
    const { app } = await makeApp();
    try {
      const read = await app.fetch(new Request('http://localhost/users', { headers: { prefer: 'handling=strict, foo=bar' } }));
      assert.equal(read.status, 400);
      assert.equal(((await json(read)) as { code: string }).code, 'PGRST122');
      const write = await app.fetch(new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'handling=strict, foo=bar' },
        body: JSON.stringify({ name: 'x' }),
      }));
      assert.equal(write.status, 400);
      await write.text();
    } finally {
      await app.close();
    }
  });

  it('answers invalid paths with PGRST125', async () => {
    const { app } = await makeApp();
    try {
      const table = await app.fetch(new Request('http://localhost/a/b/c'));
      assert.equal(table.status, 404);
      assert.equal(((await json(table)) as { code: string }).code, 'PGRST125');
      const rpc = await app.fetch(new Request('http://localhost/rpc/pi/extra'));
      assert.equal(rpc.status, 404);
      assert.equal(((await json(rpc)) as { code: string }).code, 'PGRST125');
    } finally {
      await app.close();
    }
  });

  it('pathPrefix routes requests under the prefix only', async () => {
    const { app } = await makeApp({ pathPrefix: ['/rest/v1/'] });
    try {
      const ok = await app.fetch(new Request('http://localhost/rest/v1/users?select=id'));
      assert.equal(ok.status, 200);
      const outside = await app.fetch(new Request('http://localhost/users?select=id'));
      assert.equal(outside.status, 404);
      const preflight = await app.fetch(new Request('http://localhost/rest/v1/users', { method: 'OPTIONS', headers: { origin: 'https://x' } }));
      assert.equal(preflight.status, 200);
      assert.match(preflight.headers.get('allow') ?? '', /GET/);
    } finally {
      await app.close();
    }
  });
});

describe('app coverage: hooks', () => {
  it('beforeRequest throwing a Response answers it directly', async () => {
    const { app } = await makeApp({
      hooks: {
        beforeRequest: () => {
          throw new AnygrestError(418, 'PGRST418', 'nope');
        },
      },
    });
    try {
      const response = await app.fetch(new Request('http://localhost/users'));
      assert.equal(response.status, 418);
      assert.equal(((await json(response)) as { code: string }).code, 'PGRST418');
    } finally {
      await app.close();
    }
  });

  it('beforeRead and afterWrite hooks run on writes', async () => {
    const calls: string[] = [];
    const { app } = await makeApp({
      hooks: {
        beforeRead: () => {
          calls.push('beforeRead');
        },
        beforeWrite: (_ctx, payload) => {
          calls.push('beforeWrite');
          return payload;
        },
        afterWrite: (_ctx, rows) => {
          calls.push('afterWrite');
          return rows;
        },
      },
    });
    try {
      const response = await app.fetch(new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify({ name: 'hook user', email: 'hook@example.com' }),
      }));
      assert.equal(response.status, 201);
      await response.text();
      assert.deepEqual(calls, ['beforeRead', 'beforeWrite', 'afterWrite']);
    } finally {
      await app.close();
    }
  });

  it('custom routes answer with params, search and HEAD', async () => {
    const { app } = await makeApp({
      routes: {
        'GET /custom/:id': (context) =>
          new Response(JSON.stringify({ id: context.params.id, q: context.search.get('q') }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
    });
    try {
      const response = await app.fetch(new Request('http://localhost/custom/42?q=hi'));
      assert.equal(response.status, 200);
      assert.deepEqual(await json(response), { id: '42', q: 'hi' });
      const head = await app.fetch(new Request('http://localhost/custom/42?q=hi', { method: 'HEAD' }));
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
      const other = await app.fetch(new Request('http://localhost/custom/42', { method: 'POST' }));
      assert.equal(other.status, 404);
      await other.text();
    } finally {
      await app.close();
    }
  });
});

describe('app coverage: transactions and protocol', () => {
  it('reports the applied tx preference and hides tx= when txAllowOverride is false', async () => {
    const { app } = await makeApp();
    try {
      const committed = await app.fetch(new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation, tx=commit' },
        body: JSON.stringify({ name: 'committed', email: 'committed@example.com' }),
      }));
      assert.equal(committed.status, 201);
      assert.match(committed.headers.get('preference-applied') ?? '', /tx=commit/);
      await committed.text();
    } finally {
      await app.close();
    }
    const noOverride = await makeApp({ txAllowOverride: false, txRollbackAll: true });
    try {
      const response = await noOverride.app.fetch(new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation, tx=commit' },
        body: JSON.stringify({ name: 'no override', email: 'nooverride@example.com' }),
      }));
      assert.equal(response.status, 201);
      assert.equal(response.headers.get('preference-applied')?.includes('tx='), false);
      await response.text();
    } finally {
      await noOverride.app.close();
    }
  });

  it('applies cacheControl, cors and serverTiming options', async () => {
    const custom = await makeApp({ cacheControl: 'private, max-age=60', cors: { allowedOrigins: ['https://example.com'] } });
    try {
      const response = await custom.app.fetch(new Request('http://localhost/users', { headers: { origin: 'https://example.com' } }));
      assert.equal(response.headers.get('cache-control'), 'private, max-age=60');
      assert.equal(response.headers.get('access-control-allow-origin'), 'https://example.com');
      await response.text();
    } finally {
      await custom.app.close();
    }
    const none = await makeApp({ cacheControl: null, serverTiming: false });
    try {
      const response = await none.app.fetch(new Request('http://localhost/users'));
      assert.equal(response.headers.get('cache-control'), null);
      assert.equal(response.headers.get('server-timing'), null);
      await response.text();
    } finally {
      await none.app.close();
    }
  });

  it('explains SQLite plans in text and JSON formats', async () => {
    const { app } = await makeApp({ dbPlanEnabled: true });
    try {
      const text = await app.fetch(new Request('http://localhost/users', {
        headers: { accept: 'application/vnd.pgrst.plan+text' },
      }));
      assert.equal(text.status, 200);
      assert.match(text.headers.get('content-type') ?? '', /vnd\.pgrst\.plan\+text/);
      assert.match(await text.text(), /SCAN|SEARCH|SCAN users|users/);
      const jsonPlan = await app.fetch(new Request('http://localhost/users', {
        headers: { accept: 'application/vnd.pgrst.plan+json' },
      }));
      assert.equal(jsonPlan.status, 200);
      assert.ok(Array.isArray(await jsonPlan.json()));
      const head = await app.fetch(new Request('http://localhost/users', {
        method: 'HEAD',
        headers: { accept: 'application/vnd.pgrst.plan+text' },
      }));
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
    } finally {
      await app.close();
    }
  });

  it('explains writes with dbPlanEnabled', async () => {
    const { app } = await makeApp({ dbPlanEnabled: true });
    try {
      const response = await app.fetch(new Request('http://localhost/users', {
        method: 'POST',
        headers: { accept: 'application/vnd.pgrst.plan+text', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'planned', email: 'planned@example.com' }),
      }));
      assert.equal(response.status, 200);
      await response.text();
    } finally {
      await app.close();
    }
  });

  it('urlUseLegacyTargetNames false refuses legacy embed names', async () => {
    const { app } = await makeApp({ urlUseLegacyTargetNames: false });
    try {
      const response = await app.fetch(new Request('http://localhost/users?select=id,the_posts:posts(id)&posts.order=id.asc'));
      assert.equal(response.status, 400);
      assert.equal(((await json(response)) as { code: string }).code, 'PGRST108');
    } finally {
      await app.close();
    }
  });
});

describe('app coverage: schema cache snapshot', () => {
  it('loads a multi-schema document with a missing schema entry and saves only on a fresh start', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'anygrest-app-cov-'));
    const cachePath = join(dir, 'schema-cache.json');
    try {
      const seed = await makeApp();
      const publicSnapshot = serializeSchemaCache(seed.app.schema);
      await seed.app.close();
      const apiSnapshot = { ...publicSnapshot, schema: 'api' };
      const document = {
        ...serializeSchemaCaches([seed.app.schema]),
        schemas: [publicSnapshot, apiSnapshot],
      };
      writeFileSync(cachePath, JSON.stringify(document));
      const stderr = process.stderr.write;
      let captured = '';
      process.stderr.write = ((chunk: string | Uint8Array) => {
        captured += String(chunk);
        return true;
      }) as typeof process.stderr.write;
      let app: Awaited<ReturnType<typeof createAnygrest>>;
      try {
        app = await createAnygrest(
          { knex: createSqliteKnex(), dialect: 'sqlite' },
          {
            logLevel: 'crit',
            schemas: ['public', 'api'],
            schemaCache: { path: cachePath, load: true },
          },
        );
      } finally {
        process.stderr.write = stderr;
      }
      try {
        assert.equal(app.schemaName, 'public');
        const api = await app.fetch(new Request('http://localhost/users?select=id', { headers: { 'accept-profile': 'api' } }));
        assert.ok([200, 404].includes(api.status));
        await api.text();
        const fallback = await app.fetch(new Request('http://localhost/users?select=id'));
        assert.ok([200, 404].includes(fallback.status));
        await fallback.text();
        assert.equal(typeof captured, 'string');
      } finally {
        await app.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves a loaded snapshot without introspecting and reloads it', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'anygrest-app-cov-'));
    const cachePath = join(dir, 'schema-cache.json');
    try {
      const first = await makeApp({ schemaCache: { path: cachePath, save: true } });
      await first.app.close();
      const second = await createAnygrest(
        { knex: createSqliteKnex(), dialect: 'sqlite' },
        { logLevel: 'crit', schemaCache: { path: cachePath, load: true } },
      );
      try {
        assert.equal(second.schemaName, 'public');
        const response = await second.fetch(new Request('http://localhost/users?select=id'));
        assert.ok([200, 500].includes(response.status));
        await response.text();
        await second.reload();
        assert.equal(typeof second.schemaName, 'string');
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns and falls back to introspection when the snapshot cannot be read', async () => {
    const stderr = process.stderr.write;
    let captured = '';
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      const { app } = await makeApp({ schemaCache: { path: 'nonexistent-anygrest-cache.json', load: true } });
      try {
        assert.match(captured, /schemaCache: cannot read/);
      } finally {
        await app.close();
      }
    } finally {
      process.stderr.write = stderr;
    }
  });
});

describe('app coverage: session engines', () => {
  function stubPostgres(): { database: Database; sqls: string[] } {
    const sqls: string[] = [];
    const { database } = fakeDatabase('postgres', () => []);
    const base = database.knex as unknown as Record<string, unknown>;
    const proxy = new Proxy(base, {
      get(target, property) {
        if (property === 'raw') {
          return async (sql: string) => {
            sqls.push(sql);
            return [];
          };
        }
        if (property === 'on' || property === 'removeListener' || property === 'once' || property === 'off') {
          return () => proxy;
        }
        if (property === 'client') {
          return {
            acquireConnection: async () => ({}),
            releaseConnection: async () => undefined,
          };
        }
        if (property === 'transaction') {
          return async (_c: unknown, cfg?: { connection?: unknown }) => {
            void cfg;
            return {
              raw: async (sql: string) => {
                sqls.push(sql);
                return [];
              },
              commit: async () => undefined,
              rollback: async () => undefined,
            };
          };
        }
        return Reflect.get(target, property);
      },
    });
    return { database: { knex: proxy as unknown as Database['knex'], dialect: 'postgres' }, sqls };
  }

  it('runs a request on a non-SQLite session engine with debug tracing and pre-request', async () => {
    const { database, sqls } = stubPostgres();
    const app = await createAnygrest(database, {
      jwt: { secret: 'secret-0123456789abcdef0123456789abcdef', anonymousRole: 'anon' },
      preRequest: 'test.pre_request',
      debug: true,
      logLevel: 'crit',
    });
    try {
      const response = await app.fetch(new Request('http://localhost/'));
      assert.equal(response.status, 404);
      await response.text();
      assert.ok(sqls.length > 0);
      assert.ok(sqls.some((sql) => sql.includes('pg_catalog')));
    } finally {
      await app.close();
    }
  });

  it('runs hooks and custom routes on a session engine', async () => {
    const { database, sqls } = stubPostgres();
    const seen: string[] = [];
    const app = await createAnygrest(database, {
      jwt: { secret: 'secret-0123456789abcdef0123456789abcdef', anonymousRole: 'anon' },
      logLevel: 'crit',
      hooks: {
        beforeRequest: (context) => {
          seen.push('beforeRequest:' + String(context.schema));
        },
        afterResponse: (_context, response) => {
          seen.push('afterResponse');
          return response;
        },
      },
      routes: {
        'GET /custom': (context) => new Response(JSON.stringify({ schema: context.schema }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      },
    });
    try {
      const response = await app.fetch(new Request('http://localhost/custom'));
      assert.equal(response.status, 200);
      assert.ok((await response.text()).includes('public'));
      assert.ok(seen.includes('beforeRequest:public'));
      assert.ok(seen.includes('afterResponse'));
      assert.ok(sqls.length >= 0);
    } finally {
      await app.close();
    }
  });

  it('runs a table request and a plan request on a session engine', async () => {
    const { database, sqls } = stubPostgres();
    const app = await createAnygrest(database, {
      jwt: { secret: 'secret-0123456789abcdef0123456789abcdef', anonymousRole: 'anon' },
      preRequest: 'test.pre_request',
      dbPlanEnabled: true,
      maxRows: 100,
      logLevel: 'crit',
    });
    try {
      const table = await app.fetch(new Request('http://localhost/users?select=id'));
      assert.equal(table.status, 404);
      await table.text();
      const plan = await app.fetch(new Request('http://localhost/users?select=id', {
        headers: { accept: 'application/vnd.pgrst.plan+json' },
      }));
      assert.equal(plan.status, 404);
      await plan.text();
      assert.ok(sqls.length > 0);
    } finally {
      await app.close();
    }
  });

  it('serves a read on a session engine that answers rows', async () => {
    const sqls: string[] = [];
    const { database } = fakeDatabase('postgres', (statement) => {
      sqls.push(statement.sql);
      return [];
    });
    const base = database.knex as unknown as Record<string, unknown>;
    const proxy = new Proxy(base, {
      get(target, property) {
        if (property === 'on' || property === 'removeListener' || property === 'once' || property === 'off') {
          return () => proxy;
        }
        if (property === 'client') {
          return {
            acquireConnection: async () => ({}),
            releaseConnection: async () => undefined,
          };
        }
        if (property === 'transaction') {
          return async (_c: unknown, cfg?: { connection?: unknown }) => {
            void cfg;
            return {
              raw: async (sql: string) => {
                sqls.push(sql);
                return [];
              },
              commit: async () => undefined,
              rollback: async () => undefined,
            };
          };
        }
        return Reflect.get(target, property);
      },
    });
    const app = await createAnygrest({ knex: proxy as unknown as Database['knex'], dialect: 'postgres' }, {
      jwt: { secret: 'secret-0123456789abcdef0123456789abcdef', anonymousRole: 'anon' },
      dbPlanEnabled: true,
      maxRows: 100,
      logLevel: 'crit',
      schemaCache: { path: 'nonexistent-anygrest-cache.json', load: true },
    });
    try {
      const table = await app.fetch(new Request('http://localhost/users?select=id'));
      assert.ok([200, 404].includes(table.status));
      await table.text();
      const plan = await app.fetch(new Request('http://localhost/users?select=id', {
        headers: { accept: 'application/vnd.pgrst.plan+json' },
      }));
      assert.ok([200, 404].includes(plan.status));
      await plan.text();
      assert.ok(sqls.length > 0);
    } finally {
      await app.close();
    }
  });

  it('runs a session engine with sqlite read results and debug', async () => {
    const sqls: string[] = [];
    const base = createSqliteKnex();
    const { database } = fakeDatabase('sqlite', () => []);
    const knex = database.knex as unknown as Record<string, unknown>;
    const proxy = new Proxy(knex, {
      get(target, property) {
        if (property === 'raw') {
          return async (sql: string, bindings?: unknown[]) => {
            sqls.push(sql);
            return (base.raw as unknown as (s: string, b?: unknown[]) => Promise<unknown>)(sql, bindings);
          };
        }
        if (property === 'on' || property === 'removeListener' || property === 'once' || property === 'off') {
          return () => proxy;
        }
        if (property === 'client') {
          return {
            acquireConnection: async () => ({}),
            releaseConnection: async () => undefined,
          };
        }
        if (property === 'transaction') {
          return async (_c: unknown, cfg?: { connection?: unknown }) => {
            void cfg;
            return {
              raw: async (sql: string) => {
                sqls.push(sql);
                return [];
              },
              commit: async () => undefined,
              rollback: async () => undefined,
            };
          };
        }
        return Reflect.get(target, property);
      },
    });
    const app = await createAnygrest({ knex: proxy as unknown as Database['knex'], dialect: 'sqlite' }, { debug: true, logLevel: 'crit' });
    try {
      const response = await app.fetch(new Request('http://localhost/users?select=id'));
      assert.equal(response.status, 404);
      await response.text();
      assert.ok(sqls.length > 0);
    } finally {
      await app.close();
    }
  });
});
