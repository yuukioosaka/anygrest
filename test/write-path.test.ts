import assert from 'node:assert/strict';
import knex from 'knex';
import { describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import { seedDemo } from '../src/demo.ts';
import { replaceRows, insertRows } from '../src/sql/write.ts';
import { writeResponse } from '../src/sql/write-read.ts';
import { parsePrefer } from '../src/query/parser.ts';
import type { QueryAST } from '../src/query/ast.ts';
import type { TableMeta } from '../src/db/schema.ts';

let api: Anygrest;
let app: AnygrestApp;
let database: { knex: ReturnType<typeof knex>; dialect: 'sqlite' };

async function setup(): Promise<void> {
  if (app) return;
  database = { knex: knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true }), dialect: 'sqlite' };
  await seedDemo(database.knex as never);
  await database.knex.raw('CREATE TABLE pairs (a INTEGER NOT NULL, b TEXT NOT NULL, note TEXT, PRIMARY KEY (a, b))');
  await database.knex.raw('CREATE TABLE logs (msg TEXT, level INTEGER)');
  await database.knex.raw(
    'CREATE TABLE form_values ("integer" INTEGER NOT NULL, "double" REAL NOT NULL, "boolean" TINYINT NOT NULL)',
  );
  api = await createAnygrest(database as never);
  app = api.app;
}

/** The write path `app.ts` will use once the REQUEST wiring lands. */
async function write(
  path: string,
  method: 'POST' | 'PATCH' | 'DELETE' | 'PUT',
  options: { body?: unknown; prefer?: string } = {},
): Promise<{ status: number; headers: Headers; body: unknown }> {
  await setup();
  const url = new URL(`http://x${path}`);
  const table = api.schema.table(path.split('?')[0]!.slice(1)) as TableMeta;
  const prefer = parsePrefer(options.prefer ?? '');
  const query = {
    table: table.name,
    select: [{ kind: 'column', column: '*', alias: '*' }],
    filters: null,
    orders: [],
    ...(prefer.count ? { count: prefer.count } : {}),
    ...(url.searchParams.get('on_conflict') ? { onConflict: url.searchParams.get('on_conflict')!.split(',') } : {}),
  } as QueryAST;
  if (url.searchParams.get('id')) {
    const id = url.searchParams.get('id')!.replace('eq.', '');
    query.filters = { kind: 'condition', column: 'id', operator: 'eq', value: id, raw: id };
  }
  const ctx = { database: database as never, schema: api.schema };
  const rows = [(options.body ?? {}) as Record<string, unknown>];
  const outcome = method === 'PUT'
    ? await replaceRows(ctx, table, rows, query, prefer)
    : await insertRows(ctx, table, rows, query, prefer);
  const response = writeResponse({
    kind: method === 'PUT' ? 'replace' : 'insert',
    table,
    prefer: prefer as never,
    outcome,
    ...(outcome.created !== undefined ? { created: outcome.created } : {}),
    dialect: 'sqlite',
  });
  return { status: response.status, headers: new Headers(Object.fromEntries(Object.entries({
    'preference-applied': response.preferenceApplied,
    location: response.location,
    'content-range': response.contentRange,
  }).filter(([, value]) => value !== null) as [string, string][])), body: response.sendBody ? outcome.rows : null };
}

describe('write representation path', () => {
  it('upserts on a non-PK unique column and returns the representation keyed by it (W1)', async () => {
    await setup();
    const { status, body } = await write('/users?on_conflict=email', 'POST', {
      body: { name: 'Ada Again', email: 'ada@example.com' },
      prefer: 'resolution=merge-duplicates,return=representation,count=exact',
    });
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ id: number; name: string }>).map((row) => ({ id: row.id, name: row.name })), [
      { id: 1, name: 'Ada Again' },
    ]);
  });

  it('reports a merge-duplicates update as 200 with a star range (P4)', async () => {
    await setup();
    const { headers } = await write('/users?on_conflict=id', 'POST', {
      body: { id: 2, name: 'Alan Again', email: 'alan@example.com' },
      prefer: 'resolution=merge-duplicates,return=representation,count=exact',
    });
    assert.equal(headers.get('content-range'), '*/1');
    assert.equal(
      headers.get('preference-applied'),
      'resolution=merge-duplicates, return=representation, count=exact',
    );
  });

  it('reads a composite primary key back with all of its columns (K11)', async () => {
    await setup();
    const { status, body } = await write('/pairs', 'POST', {
      body: { a: 2, b: 'y', note: 'second' },
      prefer: 'return=representation,count=exact',
    });
    assert.equal(status, 201);
    assert.deepEqual(body, [{ a: 2, b: 'y', note: 'second' }]);
    // Other rows of the table are never part of the representation.
    const other = await write('/pairs', 'POST', { body: { a: 3, b: 'z', note: 'third' }, prefer: 'return=representation' });
    assert.deepEqual(other.body, [{ a: 3, b: 'z', note: 'third' }]);
  });

  it('returns the inserted rows of a PK-less table explicitly (K14)', async () => {
    await setup();
    const { status, body } = await write('/logs', 'POST', {
      body: { msg: 'hello', level: 2 },
      prefer: 'return=representation',
    });
    assert.equal(status, 201);
    assert.deepEqual(body, [{ msg: 'hello', level: 2 }]);
  });

  it('replaces a row with PUT and reports 200 (W3)', async () => {
    await setup();
    const { status, body } = await write('/users?id=eq.3', 'PUT', {
      body: { id: 3, name: 'Grace Replaced', email: 'grace2@example.com' },
      prefer: 'return=representation',
    });
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ name: string; email: string }>).map((row) => ({ name: row.name, email: row.email })), [
      { name: 'Grace Replaced', email: 'grace2@example.com' },
    ]);
  });

  it('inserts with PUT when the primary key matches no row (W3)', async () => {
    await setup();
    const { status, body } = await write('/users?id=eq.99', 'PUT', {
      body: { id: 99, name: 'New', email: 'new@example.com' },
      prefer: 'return=representation',
    });
    assert.equal(status, 201);
    assert.deepEqual((body as Array<{ id: number; name: string }>).map((row) => ({ id: row.id, name: row.name })), [
      { id: 99, name: 'New' },
    ]);
  });

  it('reads a form body\'s text values by column type on MySQL (html form insert)', async () => {
    await setup();
    const table = api.schema.table('form_values') as TableMeta;
    const ctx = { database: { knex: database.knex, dialect: 'mysql' }, schema: api.schema };
    const query = {
      table: table.name,
      select: [{ kind: 'column', column: '*', alias: '*' }],
      filters: null,
      orders: [],
    } as QueryAST;
    await insertRows(
      ctx as never,
      table,
      [{ integer: '13', double: '3.14159', boolean: 'false' }],
      query,
      parsePrefer('return=representation'),
    );
    const stored = await database.knex('form_values').first();
    assert.deepEqual(stored, { integer: 13, double: 3.14159, boolean: 0 });
  });
});

describe('insert statement chunking (maxInsertRows)', () => {
  it('writes a batch in chunks of maxInsertRows, in payload order, in one transaction', async () => {
    await setup();
    const table = api.schema.table('logs') as TableMeta;
    const query = { table: 'logs', select: [{ kind: 'column', column: '*', alias: '*' }], filters: null, orders: [] } as QueryAST;
    // A recording database: the raw call names the row count of each
    // statement through the placeholders it carries.
    const statements: number[] = [];
    const recording = {
      dialect: 'sqlite',
      knex: {
        client: { wrapIdentifier: (value: string) => value },
        transaction: async () => recording.knex,
        raw: async (_sql: string, bindings: unknown[] = []) => {
          statements.push(bindings.length / 2);
          return [];
        },
      },
    };
    const rows = Array.from({ length: 7 }, (_, index) => ({ msg: `m${index}`, level: index }));
    const result = await insertRows(
      { database: recording as never, schema: api.schema, maxInsertRows: 3 },
      table,
      rows,
      query,
      parsePrefer('return=representation'),
    );
    assert.deepEqual(statements, [3, 3, 1]);
    assert.equal(result.rows.length, 0);
  });

  it('keeps one statement when maxInsertRows is unset', async () => {
    await setup();
    const table = api.schema.table('logs') as TableMeta;
    const query = { table: 'logs', select: [{ kind: 'column', column: '*', alias: '*' }], filters: null, orders: [] } as QueryAST;
    const statements: number[] = [];
    const recording = {
      dialect: 'sqlite',
      knex: {
        client: { wrapIdentifier: (value: string) => value },
        transaction: async () => recording.knex,
        raw: async (_sql: string, bindings: unknown[] = []) => {
          statements.push(bindings.length / 2);
          return [];
        },
      },
    };
    const rows = Array.from({ length: 7 }, (_, index) => ({ msg: `m${index}`, level: index }));
    await insertRows({ database: recording as never, schema: api.schema }, table, rows, query, parsePrefer('return=representation'));
    assert.deepEqual(statements, [7]);
  });

  it('inserts every row of a chunked batch through the HTTP route', async () => {
    await setup();
    const chunked = await createAnygrest(database as never, { maxInsertRows: 2 });
    const rows = Array.from({ length: 5 }, (_, index) => ({ msg: `c${index}`, level: index }));
    const response = await chunked.app.fetch(
      new Request('http://x/logs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify(rows),
      }),
    );
    assert.equal(response.status, 201);
    const body = (await response.json()) as Array<{ msg: string; level: number }>;
    assert.deepEqual(body, rows);
    const stored = (await database.knex('logs').select('*').where('msg', 'like', 'c%').orderBy('level')) as Array<{ msg: string; level: number }>;
    assert.deepEqual(stored, rows);
  });

  it('rejects a maxInsertRows that is not a positive integer', async () => {
    await assert.rejects(() => createAnygrest(database as never, { maxInsertRows: 0 }), /maxInsertRows/);
    await assert.rejects(() => createAnygrest(database as never, { maxInsertRows: 1.5 }), /maxInsertRows/);
  });
});

