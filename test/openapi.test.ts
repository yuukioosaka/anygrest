/**
 * `GET /` (the OpenAPI document) and `visibleSchema()`: the document must list
 * only what the request's role may use (`openApiMode: 'follow-privileges'`, the
 * default), fail closed when the privilege lookup cannot answer, and always
 * honour the `tables` allowlist — even with `openApiMode: 'ignore-privileges'`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Knex } from 'knex';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { SchemaCache, type ColumnMeta, type TableMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { OpenApiCache, buildOpenApi, emptySchema, openApiCacheKey, visibleSchema } from '../src/openapi.ts';

type Doc = {
  paths: Record<string, unknown>;
  definitions: Record<string, unknown>;
  info: { title: string };
};

function column(name: string, overrides: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'text',
    nullable: true,
    defaultValue: null,
    isGenerated: false,
    isPrimaryKey: false,
    isUnique: false,
    foreignKey: null,
    ...overrides,
  };
}

function table(name: string): TableMeta {
  return {
    name,
    columns: [column('id', { isPrimaryKey: true, nullable: false, dataType: 'integer' }), column('label')],
    primaryKey: ['id'],
    forward: [],
    reverse: [],
  };
}

/** A cache that claims `dialectName`, built from dummy tables (no DB needed). */
function cacheOf(names: string[], dialectName: string): SchemaCache {
  const tables = new Map(names.map((name) => [name, table(name)]));
  return new SchemaCache(null, 'postgres', tables, new Map(), 'public', new Map(), dialectName as never);
}

function tableNames(doc: Doc): string[] {
  return Object.keys(doc.paths)
    .filter((path) => path !== '/' && !path.startsWith('/rpc/'))
    .map((path) => path.slice(1))
    .sort();
}

/** A knex stub: `raw` answers from `respond`, and `transaction` just runs the callback. */
function fakeKnex(respond: (sql: string) => unknown): Knex {
  const knex = {
    raw: async (sql: string) => respond(sql),
    transaction: async (work: (trx: unknown) => Promise<unknown>) => work(knex),
  };
  return knex as unknown as Knex;
}

/** `visibleSchema` with a fake transaction runner (the handle's `knex` is the stub). */
function runVisible(
  cache: SchemaCache,
  knex: Knex,
  mode: 'follow-privileges' | 'ignore-privileges' = 'follow-privileges',
  options: Parameters<typeof visibleSchema>[4] = {},
): Promise<SchemaCache> {
  return visibleSchema({ knex }, cache, mode, async (work) => work({ knex }), options);
}

describe('visibleSchema: follow-privileges (default)', () => {
  it('PostgreSQL lists only the relations and routines the role may use', async () => {
    const cache = cacheOf(['posts', 'secrets'], 'postgres');
    const knex = fakeKnex((sql) => {
      if (sql.includes('pg_class')) return { rows: [{ name: 'posts' }] };
      if (sql.includes('pg_proc')) return { rows: [{ name: 'greet' }] };
      return { rows: [] };
    });
    const visible = await runVisible(cache, knex);
    assert.deepEqual([...visible.tables.keys()].sort(), ['posts']);
  });

  it('fails closed: a failed privilege query yields an empty document, never the cache', async () => {
    const cache = cacheOf(['posts', 'secrets'], 'postgres');
    const knex = fakeKnex(() => {
      throw new Error('permission denied for table pg_class');
    });
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const visible = await runVisible(cache, knex, 'follow-privileges', { debug: true });
      assert.equal(visible.tables.size, 0);
      assert.equal(visible.functions.size, 0);
      const doc = buildOpenApi(visible, null) as unknown as Doc;
      assert.deepEqual(tableNames(doc), []);
      assert.deepEqual(doc.definitions, {});
      assert.ok(errors.some((args) => String(args[0]).includes('privilege filtering failed')));
    } finally {
      console.error = original;
    }
  });

  it('fails closed for an engine it cannot filter: an unknown dialect, or a non-SQLite engine whose query throws', async () => {
    const unknown = await runVisible(cacheOf(['posts'], 'duckdb'), fakeKnex(() => ({ rows: [] })));
    assert.equal(unknown.tables.size, 0);

    const broken = await runVisible(
      cacheOf(['posts'], 'mysql'),
      fakeKnex(() => {
        throw new Error('information_schema denied');
      }),
    );
    assert.equal(broken.tables.size, 0);
  });

  it('MySQL keeps only the tables the privilege catalogs report for the role', async () => {
    const cache = cacheOf(['posts', 'secrets'], 'mysql');
    const knex = fakeKnex((sql) => {
      if (sql.includes('TABLE_PRIVILEGES')) return [[{ name: 'posts' }], []];
      return [[], []];
    });
    const visible = await runVisible(cache, knex);
    assert.deepEqual([...visible.tables.keys()], ['posts']);
  });

  it('MSSQL and Oracle filter through their privilege catalogs too', async () => {
    const mssql = await runVisible(
      cacheOf(['posts', 'secrets'], 'mssql'),
      fakeKnex((sql) => ({ rows: sql.includes('TABLES') ? [{ name: 'posts' }] : [] })),
    );
    assert.deepEqual([...mssql.tables.keys()], ['posts']);

    const oracle = await runVisible(
      cacheOf(['posts', 'secrets'], 'oracle'),
      fakeKnex((sql) => ({ rows: sql.includes('user_tab_privs') && !sql.includes('EXECUTE') ? [{ name: 'posts' }] : [] })),
    );
    assert.deepEqual([...oracle.tables.keys()], ['posts']);
  });

  it('SQLite has no roles or grants, so the exposed schema is what it lists', async () => {
    const cache = cacheOf(['posts', 'users'], 'sqlite');
    const visible = await runVisible(cache, fakeKnex(() => ({ rows: [] })));
    assert.deepEqual([...visible.tables.keys()].sort(), ['posts', 'users']);
  });
});

describe('visibleSchema: ignore-privileges and the tables allowlist', () => {
  it('ignore-privileges skips the privilege query', async () => {
    const cache = cacheOf(['posts', 'secrets'], 'postgres');
    const knex = fakeKnex(() => {
      throw new Error('must not be called');
    });
    const visible = await runVisible(cache, knex, 'ignore-privileges');
    assert.deepEqual([...visible.tables.keys()].sort(), ['posts', 'secrets']);
  });

  it('the tables allowlist hides excluded tables in both modes', async () => {
    const cache = cacheOf(['posts', 'secrets'], 'postgres');
    const knex = fakeKnex((sql) => (sql.includes('pg_class') ? { rows: [{ name: 'posts' }, { name: 'secrets' }] } : { rows: [] }));

    const ignore = await runVisible(cache, knex, 'ignore-privileges', { tables: ['posts'] });
    assert.deepEqual([...ignore.tables.keys()], ['posts']);
    const follow = await runVisible(cache, knex, 'follow-privileges', { tables: ['posts'] });
    assert.deepEqual([...follow.tables.keys()], ['posts']);

    const doc = buildOpenApi(ignore, null, { tables: ['posts'] }) as unknown as Doc;
    assert.deepEqual(tableNames(doc), ['posts']);
    assert.equal(doc.definitions['secrets'], undefined);
  });

  it('a failed privilege lookup with an allowlist still lists nothing', async () => {
    const cache = cacheOf(['posts', 'secrets'], 'postgres');
    const visible = await runVisible(
      cache,
      fakeKnex(() => {
        throw new Error('boom');
      }),
      'follow-privileges',
      { tables: ['posts'] },
    );
    assert.equal(visible.tables.size, 0);
  });
});

describe('GET / and openapiAsync on SQLite', () => {
  let database: Database;
  let anygrest: Anygrest;
  let app: AnygrestApp;

  async function request(document: AnygrestApp, path: string): Promise<{ status: number; body: Doc }> {
    const response = await document.fetch(new Request(`http://localhost${path}`));
    return { status: response.status, body: (await response.json()) as Doc };
  }

  before(async () => {
    database = { knex: createSqliteKnex(), dialect: 'sqlite' };
    await database.knex.raw('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)');
    await database.knex.raw('CREATE TABLE secrets (id INTEGER PRIMARY KEY, token TEXT)');
    anygrest = await createAnygrest(database, { openapi: true });
    app = anygrest.app;
  });

  after(async () => {
    await database.knex.destroy();
  });

  it('GET / lists the exposed tables in the default mode', async () => {
    const { status, body } = await request(app, '/');
    assert.equal(status, 200);
    assert.deepEqual(tableNames(body), ['posts', 'secrets']);
  });

  it('hides tables outside the tables allowlist even with ignore-privileges', async () => {
    const restricted = await createAnygrest(database, {
      openapi: true,
      openApiMode: 'ignore-privileges',
      tables: ['posts'],
    });
    const { body } = await request(restricted.app, '/');
    assert.deepEqual(tableNames(body), ['posts']);
    assert.equal(body.definitions['secrets'], undefined);

    const asyncDoc = (await restricted.openapiAsync()) as unknown as Doc;
    assert.deepEqual(tableNames(asyncDoc), ['posts']);
  });

  it('openapiAsync applies the default follow-privileges path', async () => {
    const doc = (await anygrest.openapiAsync()) as unknown as Doc;
    assert.deepEqual(tableNames(doc), ['posts', 'secrets']);
  });

  it('the synchronous openapi getter returns an empty document in the default mode', () => {
    const doc = anygrest.openapi as unknown as Doc;
    assert.deepEqual(tableNames(doc), []);
  });
});

describe('emptySchema', () => {
  it('keeps the schema name but drops every relation and routine', () => {
    const cache = cacheOf(['posts'], 'postgres');
    const empty = emptySchema(cache);
    assert.equal(empty.schema, 'public');
    assert.equal(empty.tables.size, 0);
    assert.equal(empty.functions.size, 0);
  });
});

describe('OpenApiCache', () => {
  it('returns a copy of the stored document and evicts the oldest entry', () => {
    const cache = new OpenApiCache(2);
    assert.equal(cache.enabled, true);
    cache.set('a', { paths: { a: 1 } });
    cache.set('b', { paths: { b: 1 } });
    const hit = cache.get('a')!;
    assert.deepEqual(hit, { paths: { a: 1 } });
    // A caller mutating the returned object does not corrupt the cache.
    (hit.paths as Record<string, unknown>).a = 2;
    assert.deepEqual(cache.get('a'), { paths: { a: 1 } });
    cache.set('c', { paths: { c: 1 } });
    assert.equal(cache.get('b'), undefined);
    assert.deepEqual(cache.get('a'), { paths: { a: 1 } });
    assert.deepEqual(cache.get('c'), { paths: { c: 1 } });
    assert.equal(cache.size, 2);
  });

  it('is disabled by 0 or a negative limit', () => {
    for (const limit of [0, -1, undefined]) {
      const cache = new OpenApiCache(limit);
      assert.equal(cache.enabled, false);
      cache.set('a', { x: 1 });
      assert.equal(cache.get('a'), undefined);
      assert.equal(cache.size, 0);
    }
  });

  it('keys documents by mode, schema, schema-cache content and role', () => {
    const cache = cacheOf(['posts'], 'postgres');
    const same = cacheOf(['posts'], 'postgres');
    const other = cacheOf(['posts', 'secrets'], 'postgres');
    assert.equal(openApiCacheKey(cache, 'anon', 'follow-privileges'), openApiCacheKey(same, 'anon', 'follow-privileges'));
    assert.notEqual(openApiCacheKey(cache, 'anon', 'follow-privileges'), openApiCacheKey(cache, 'admin', 'follow-privileges'));
    assert.notEqual(openApiCacheKey(cache, 'anon', 'follow-privileges'), openApiCacheKey(cache, null, 'follow-privileges'));
    assert.notEqual(openApiCacheKey(cache, 'anon', 'follow-privileges'), openApiCacheKey(cache, 'anon', 'ignore-privileges'));
    const otherSchema = new SchemaCache(null, 'postgres', new Map([['posts', table('posts')]]), new Map(), 'private', new Map(), 'postgres' as never);
    assert.notEqual(openApiCacheKey(cache, 'anon', 'follow-privileges'), openApiCacheKey(otherSchema, 'anon', 'follow-privileges'));
    // A cache whose table gained a column has different content (the digest is
    // taken over the serialized snapshot, which lists `tables`).
    const widened = new SchemaCache(
      null,
      'postgres',
      new Map([['posts', { ...table('posts'), columns: [...table('posts').columns, column('body')] }]]),
      new Map(),
      'public',
      new Map(),
      'postgres' as never,
    );
    assert.notEqual(openApiCacheKey(cache, 'anon', 'follow-privileges'), openApiCacheKey(widened, 'anon', 'follow-privileges'));
    // The same content produces the same key whatever the Map/JSON round trip.
    assert.equal(
      openApiCacheKey(cache, 'anon', 'follow-privileges'),
      openApiCacheKey(cacheOf(['posts'], 'postgres'), 'anon', 'follow-privileges'),
    );
  });
});

describe('GET / caches the generated document', () => {
  let database: Database;
  let anygrest: Anygrest;

  before(async () => {
    database = { knex: createSqliteKnex(), dialect: 'sqlite' };
    await database.knex.raw('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)');
    anygrest = await createAnygrest(database, { openapi: true, openApiMode: 'ignore-privileges' });
  });

  after(async () => {
    await database.knex.destroy();
  });

  /** Counts the queries the root route issues (knex's `query` event). */
  function countQueries(knex: Database['knex']): { count: number; stop: () => void } {
    let count = 0;
    const listener = (): void => {
      count += 1;
    };
    knex.on('query', listener);
    return {
      get count() {
        return count;
      },
      stop: () => {
        knex.removeListener('query', listener);
      },
    };
  }

  it('serves the second GET / without a database query, and reload() rebuilds', async () => {
    const first = await anygrest.fetch(new Request('http://localhost/'));
    assert.equal(first.status, 200);
    assert.deepEqual(tableNames((await first.json()) as Doc), ['posts']);

    const counter = countQueries(database.knex);
    try {
      const second = await anygrest.fetch(new Request('http://localhost/'));
      assert.equal(second.status, 200);
      assert.deepEqual(tableNames((await second.json()) as Doc), ['posts']);
      assert.equal(counter.count, 0, 'a cache hit must not query the database');
    } finally {
      counter.stop();
    }

    await database.knex.raw('CREATE TABLE extra (id INTEGER PRIMARY KEY)');
    await anygrest.reload();
    const after = await anygrest.fetch(new Request('http://localhost/'));
    assert.deepEqual(tableNames((await after.json()) as Doc), ['extra', 'posts']);
  });

  it('openapiAsync shares the cache with GET /', async () => {
    await anygrest.reload();
    const first = await anygrest.fetch(new Request('http://localhost/'));
    assert.equal(first.status, 200);
    const counter = countQueries(database.knex);
    try {
      const doc = (await anygrest.openapiAsync()) as unknown as Doc;
      assert.deepEqual(tableNames(doc), ['extra', 'posts']);
      assert.equal(counter.count, 0);
    } finally {
      counter.stop();
    }
  });

  it('does not cache when openApiCacheMaxEntries is 0', async () => {
    // SQLite's `visibleSchema` returns the cache without querying, so two
    // distinct document objects show the rebuild (a cache hit returns a copy
    // of the stored JSON, which is a new object too — but the cache size
    // stays 0 and the build runs again).
    const uncached = await createAnygrest(database, { openapi: true, openApiMode: 'ignore-privileges', openApiCacheMaxEntries: 0 });
    const first = await uncached.fetch(new Request('http://localhost/'));
    assert.equal(first.status, 200);
    await first.json();
    const second = await uncached.fetch(new Request('http://localhost/'));
    assert.equal(second.status, 200);
    await second.json();
    assert.equal(uncached.openapiCacheSize, 0);
    const asyncDoc = await uncached.openapiAsync();
    assert.notEqual(asyncDoc, null);
    assert.equal(uncached.openapiCacheSize, 0);
  });

  it('a fresh reload() drops documents of the old schema cache', async () => {
    const cached = await createAnygrest(database, { openapi: true, openApiMode: 'ignore-privileges' });
    const first = await cached.fetch(new Request('http://localhost/'));
    assert.equal(first.status, 200);
    assert.deepEqual(tableNames((await first.json()) as Doc), ['extra', 'posts']);
    assert.equal(cached.openapiCacheSize, 1);
    await database.knex.raw('CREATE TABLE later (id INTEGER PRIMARY KEY)');
    try {
      await cached.reload();
      assert.equal(cached.openapiCacheSize, 0);
      const second = await cached.fetch(new Request('http://localhost/'));
      assert.deepEqual(tableNames((await second.json()) as Doc), ['extra', 'later', 'posts']);
      assert.equal(cached.openapiCacheSize, 1);
    } finally {
      await database.knex.raw('DROP TABLE later');
    }
  });

  it('keeps separate documents per role', async () => {
    const jwt = {
      secret: 'test-secret',
      anonymousRole: 'anon',
      required: true,
    };
    const byRole = await createAnygrest(database, { openapi: true, openApiMode: 'ignore-privileges', jwt });
    // Sign HS256 tokens by hand (node:crypto) so the test does not depend on
    // anygrest's own JWT helpers.
    const { createHmac } = await import('node:crypto');
    const token = (role: string): string => {
      const encode = (value: unknown): string =>
        Buffer.from(JSON.stringify(value)).toString('base64url');
      const head = encode({ alg: 'HS256', typ: 'JWT' });
      const body = encode({ role, exp: Math.floor(Date.now() / 1000) + 3600 });
      const signature = createHmac('sha256', jwt.secret).update(`${head}.${body}`).digest('base64url');
      return `${head}.${body}.${signature}`;
    };
    const get = async (authorization?: string): Promise<string[]> => {
      const response = await byRole.fetch(
        new Request('http://localhost/', authorization ? { headers: { authorization: `Bearer ${authorization}` } } : {}),
      );
      assert.equal(response.status, 200);
      return tableNames((await response.json()) as Doc);
    };
    assert.deepEqual(await get(token('admin')), ['extra', 'posts']);
    assert.deepEqual(await get(token('reader')), ['extra', 'posts']);
    assert.deepEqual(await get(), ['extra', 'posts']);
    // Each role's document is its own cache entry: three roles, three entries.
    assert.equal(byRole.openapiCacheSize, 3);
  });

  it('rejects a non-integer openApiCacheMaxEntries', async () => {
    await assert.rejects(
      () => createAnygrest(database, { openApiCacheMaxEntries: 1.5 }),
      /openApiCacheMaxEntries must be an integer/,
    );
  });
});
