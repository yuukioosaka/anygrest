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
import { buildOpenApi, emptySchema, visibleSchema } from '../src/openapi.ts';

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
    anygrest = await createAnygrest(database, {});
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
