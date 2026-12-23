import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import type { QueryAST } from '../src/query/ast.ts';
import { parsePrefer, parseSelect } from '../src/query/parser.ts';
import {
  DEFAULT_VALUE,
  defaultLiteral,
  deleteRows,
  expressionDefaultSql,
  fillPayloadColumns,
  insertRows,
  isDefaultValue,
  plannedDefault,
  replaceRows,
  updateRows,
  upsertTargets,
  type WriteContext,
} from '../src/sql/write.ts';

let database: Database;
let schema: Awaited<ReturnType<typeof createAnygrest>>['schema'];

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  const api = await createAnygrest(database, { maxRows: 100 });
  schema = api.schema;
});

after(async () => {
  await database.knex.destroy();
});

const queryOf = (over: Partial<QueryAST> = {}): QueryAST => ({
  table: 'users',
  select: [{ kind: 'column', column: '*', alias: '*' }],
  filters: null,
  orders: [],
  ...over,
});

const ctxOf = (over: Partial<WriteContext> = {}): WriteContext => ({
  database,
  schema,
  ...over,
});

describe('write helpers (pure functions)', () => {
  it('recognizes only the marked DEFAULT placeholder', () => {
    assert.equal(isDefaultValue(DEFAULT_VALUE), true);
    assert.equal(isDefaultValue({ [Symbol.for('anygrest.default')]: -1 }), true);
    assert.equal(isDefaultValue({ [Symbol.for('anygrest.default')]: 1 }), false);
    assert.equal(isDefaultValue({}), false);
    assert.equal(isDefaultValue(null), false);
    assert.equal(isDefaultValue('x'), false);
  });

  it('fills omitted ?columns= columns with DEFAULT only for missing=default', () => {
    assert.equal(fillPayloadColumns([{ name: 'a' }], ['name', 'email'], undefined), null);
    assert.equal(fillPayloadColumns([{ name: 'a' }], ['name', 'email'], 'null'), null);
    const filled = fillPayloadColumns([{ name: 'a' }], ['name', 'email'], 'default');
    assert.equal(filled?.length, 1);
    assert.equal(filled?.[0]?.name, 'a');
    assert.equal(isDefaultValue(filled?.[0]?.email), true);
    // A column the row sends keeps its value (NULL included) even when the
    // catalogue spells it with a different case.
    const kept = fillPayloadColumns([{ ID: 1, name: null }], ['id', 'name', 'email'], 'default');
    assert.equal(kept?.[0]?.ID, 1);
    assert.equal(kept?.[0]?.name, null);
    assert.equal(isDefaultValue(kept?.[0]?.email), true);
  });

  it('reads literal column defaults and returns undefined for expressions', () => {
    assert.equal(defaultLiteral(undefined), undefined);
    assert.equal(defaultLiteral(null), undefined);
    assert.equal(defaultLiteral(0), 0);
    assert.equal(defaultLiteral(false), false);
    assert.equal(defaultLiteral('12'), 12);
    assert.equal(defaultLiteral('-1.5'), -1.5);
    assert.equal(defaultLiteral('TRUE'), true);
    assert.equal(defaultLiteral("'it''s'"), "it's");
    assert.equal(defaultLiteral('now()'), undefined);
    assert.equal(defaultLiteral('nextval(1)'), undefined);
  });

  it('plans a missing column default: constant literal, NULL, or a server expression', () => {
    assert.equal(plannedDefault({ defaultValue: null } as never), null);
    assert.equal(plannedDefault({ defaultValue: undefined } as never), null);
    assert.equal(plannedDefault({ defaultValue: '0' } as never), 0);
    assert.equal(plannedDefault({ defaultValue: "'Default'::character varying" } as never), 'Default');
    assert.equal(plannedDefault({ defaultValue: "'Default'::text[]" } as never), 'Default');
    const expression = plannedDefault({ defaultValue: "now()" } as never);
    assert.equal(expressionDefaultSql(expression), 'now()');
    // A client-supplied object of the same shape is never an expression default.
    assert.equal(expressionDefaultSql({ sql: 'now()' }), null);
    assert.equal(expressionDefaultSql(null), null);
    assert.equal(expressionDefaultSql('now()'), null);
  });

  it('resolves upsert conflict targets case-insensitively on folding engines', () => {
    const table = {
      name: 'posts',
      primaryKey: ['ID'],
      columns: [{ name: 'ID' }, { name: 'TITLE' }],
    } as never;
    assert.deepEqual(upsertTargets({ dialect: 'oracle' } as never, table, ['id'], ['id']), ['ID']);
    assert.deepEqual(upsertTargets({ dialect: 'mssql' } as never, table, ['id'], ['id']), ['ID']);
    assert.deepEqual(upsertTargets({ dialect: 'postgres' } as never, table, ['ID'], ['ID']), ['ID']);
    assert.throws(
      () => upsertTargets({ dialect: 'mysql' } as never, table, ['missing'], ['id']),
      (error: { status: number; code: string }) => error.status === 400 && error.code === '42703',
    );
    // A target a row does not carry is dropped from the conflict clause.
    assert.deepEqual(upsertTargets({ dialect: 'postgres' } as never, table, ['ID', 'TITLE'], ['ID']), ['ID']);
    assert.deepEqual(upsertTargets({ dialect: 'postgres' } as never, table, ['ID'], ['title']), []);
  });
});

describe('insertRows with Prefer variants (SQLite)', () => {
  it('inserts an empty payload as one row of defaults with return=representation', async () => {
    const result = await insertRows(ctxOf(), schema.table('users')!, [], queryOf(), parsePrefer('return=representation'));
    assert.equal(result.created, true);
    assert.equal(result.rows.length, 0);
    await database.knex.raw("CREATE TABLE IF NOT EXISTS defaults_t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT DEFAULT 'x')");
    const defaults = schema.table('defaults_t') ?? (await createAnygrest(database, { maxRows: 100 })).schema.table('defaults_t')!;
    const emptyObject = await insertRows(
      ctxOf(),
      defaults,
      [{}],
      queryOf({ table: 'defaults_t' }),
      parsePrefer('return=minimal'),
    );
    assert.equal(emptyObject.created, true);
    assert.equal(emptyObject.rows.length, 0);
    assert.equal(typeof emptyObject.locationRow?.id, 'number');
    const exact = await insertRows(
      ctxOf(),
      defaults,
      [{}],
      queryOf({ table: 'defaults_t' }),
      parsePrefer('return=minimal,count=exact'),
    );
    assert.equal(exact.count, 0);
  });

  it('names the inserted key in locationRow for return=headers-only and counts only on count=exact', async () => {
    const headers = await insertRows(ctxOf(), schema.table('users')!, [{ name: 'H', email: 'headers@x.com' }], queryOf(), parsePrefer('return=headers-only'));
    assert.deepEqual(headers.rows, []);
    assert.equal(headers.count, null);
    assert.equal(typeof headers.locationRow?.id, 'number');
    const exact = await insertRows(ctxOf(), schema.table('users')!, [{ name: 'H2', email: 'headers2@x.com' }], queryOf(), parsePrefer('return=headers-only,count=exact'));
    assert.equal(exact.count, 1);
    const estimated = await insertRows(ctxOf(), schema.table('users')!, [{ name: 'H3', email: 'headers3@x.com' }], queryOf(), parsePrefer('return=headers-only,count=estimated'));
    assert.equal(estimated.count, 1);
  });

  it('merges a duplicate on conflict and reports 200 (created=false)', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [{ id: 1, name: 'Ada Again', email: 'ada@example.com' }],
      queryOf(),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, false);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.name, 'Ada Again');
  });

  it('ignores a duplicate on conflict, returns no rows, and counts 0 with count=exact', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [{ id: 1, name: 'Ignored', email: 'ada@example.com' }],
      queryOf(),
      parsePrefer('resolution=ignore-duplicates,return=representation,count=exact'),
    );
    assert.equal(result.rows.length, 0);
    assert.equal(result.count, 0);
  });

  it('returns 200 for a merge-duplicates payload with no elements', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [],
      queryOf(),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.rows.length, 0);
    assert.equal(result.created, false);
  });

  it('applies missing=ignore across a batch (only shared columns written)', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [{ name: 'MI1', email: 'mi1@x.com' }, { name: 'MI2', email: 'mi2@x.com', bio: 'dropped' }],
      queryOf(),
      parsePrefer('missing=ignore,return=representation'),
    );
    assert.equal(result.rows.length, 2);
    assert.equal(result.rows[0]?.name, 'MI1');
    assert.equal(result.rows[1]?.name, 'MI2');
  });

  it('applies missing=null to omitted columns without overwriting defaults', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [{ name: 'MN1', email: 'mn1@x.com' }],
      queryOf(),
      parsePrefer('missing=null,return=representation'),
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.bio, null);
    // The expression default still applies.
    assert.equal(typeof result.rows[0]?.created_at, 'string');
  });

  it('honours ?columns= with missing=default by writing the omitted columns', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [{ name: 'Col1', email: 'col1@x.com' }],
      queryOf({ columns: ['name', 'email'] }),
      parsePrefer('missing=default,return=representation'),
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.email, 'col1@x.com');
  });

  it('reads the representation back by the selected columns when the key is not selected', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [{ name: 'Sel1', email: 'sel1@x.com' }],
      queryOf({ select: [{ kind: 'column', column: 'email', alias: 'email' }] }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result.rows, [{ email: 'sel1@x.com' }]);
  });

  it('reads back an embedded select on a write through the read path', async () => {
    const result = await insertRows(
      ctxOf(),
      schema.table('users')!,
      [{ id: 50, name: 'Emb', email: 'emb@x.com' }],
      queryOf({ select: parseSelect('id,posts(id)') }),
      parsePrefer('return=representation,count=exact'),
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.id, 50);
    assert.deepEqual(result.rows[0]?.posts, []);
    assert.equal(result.count, 1);
  });

  it('rejects a write to a read-only relation with 405 PGRST117', async () => {
    const readOnly = { ...schema.table('users')!, readOnly: true };
    await assert.rejects(
      () => insertRows(ctxOf(), readOnly, [{ name: 'x', email: 'x@x.com' }], queryOf(), parsePrefer('')),
      (error: { status: number; code: string; headers?: Record<string, string> }) =>
        error.status === 405 && error.code === 'PGRST117' && typeof error.headers?.allow === 'string',
    );
  });

  it('explains an insert without running it when ctx.explain is given', async () => {
    let seen: { sql: string; bindings: readonly unknown[] } | undefined;
    const ctx = ctxOf({
      explain: async (statement) => {
        seen = statement;
        return { format: 'json', body: [] };
      },
    });
    const result = await insertRows(ctx, schema.table('users')!, [{ name: 'E', email: 'e@x.com' }], queryOf(), parsePrefer(''));
    assert.deepEqual(result, { rows: [], count: null });
    assert.match(seen?.sql ?? '', /insert into/i);
    assert.deepEqual(ctx.lastExplain, { format: 'json', body: [] });
    // A single row compiles as an object, a batch as an array.
    await insertRows(ctx, schema.table('users')!, [{ name: 'E1', email: 'e1@x.com' }, { name: 'E2', email: 'e2@x.com' }], queryOf(), parsePrefer(''));
    assert.match(seen?.sql ?? '', /insert into/i);
  });
});

describe('updateRows, deleteRows and replaceRows branches (SQLite)', () => {
  it('returns the count of a PATCH that names no column', async () => {
    const result = await updateRows(
      ctxOf(),
      schema.table('users')!,
      {},
      queryOf({ filters: { kind: 'condition', column: 'id', operator: 'eq', value: '1', raw: '1' } }),
      parsePrefer(''),
    );
    assert.deepEqual(result, { rows: [], count: null });
  });

  it('fails a singular PATCH that names no column when the filter matches more than one row', async () => {
    const singular = { ...parsePrefer('return=representation'), acceptSingular: 'singular' as const };
    await assert.rejects(
      () => updateRows(ctxOf(), schema.table('users')!, {}, queryOf(), singular, null, []),
      (error: { status: number; code: string }) => error.status === 406 && error.code === 'PGRST116',
    );
  });

  it('reads back a PATCH representation by primary key when the select omits projected columns', async () => {
    const result = await updateRows(
      ctxOf(),
      schema.table('users')!,
      { bio: 'patched' },
      queryOf({
        select: [{ kind: 'column', column: 'email', alias: 'email' }],
        filters: { kind: 'condition', column: 'id', operator: 'eq', value: '2', raw: '2' },
      }),
      parsePrefer('return=representation'),
    );
    assert.equal(result.rows.length, 1);
    assert.deepEqual(result.rows[0], { email: 'alan@example.com' });
  });

  it('reads back a PATCH representation ordered by a request order', async () => {
    const result = await updateRows(
      ctxOf(),
      schema.table('users')!,
      { bio: 'ordered' },
      queryOf({
        filters: { kind: 'condition', column: 'id', operator: 'eq', value: '1', raw: '1' },
        orders: [{ column: 'id', ascending: true }],
      }),
      parsePrefer('return=representation'),
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.bio, 'ordered');
  });

  it('fails a singular DELETE matching several rows and a PATCH exceeding max-affected', async () => {
    const singular = { ...parsePrefer('return=representation'), acceptSingular: 'singular' as const };
    await assert.rejects(
      () => deleteRows(ctxOf(), schema.table('comments')!, queryOf({ table: 'comments' }), singular, null),
      (error: { status: number; code: string }) => error.status === 406 && error.code === 'PGRST116',
    );
    await assert.rejects(
      () => updateRows(
        ctxOf(),
        schema.table('users')!,
        { bio: 'x' },
        queryOf({ filters: { kind: 'condition', column: 'id', operator: 'eq', value: '1', raw: '1' } }),
        parsePrefer(''),
        'handling=strict,max-affected=0',
      ),
      (error: { status: number; code: string }) => error.status === 400 && error.code === 'PGRST124',
    );
  });

  it('replaces an existing row with PUT (200) and inserts a new one (201)', async () => {
    const replaced = await replaceRows(
      ctxOf(),
      schema.table('users')!,
      [{ id: 3, name: 'Grace Replaced', email: 'grace-replaced@example.com' }],
      queryOf({
        filters: { kind: 'condition', column: 'id', operator: 'eq', value: '3', raw: '3' },
        select: [{ kind: 'column', column: 'email', alias: 'email' }],
      }),
      parsePrefer('return=representation'),
    );
    assert.equal(replaced.created, false);
    assert.deepEqual(replaced.rows, [{ email: 'grace-replaced@example.com' }]);
    const inserted = await replaceRows(
      ctxOf(),
      schema.table('users')!,
      [{ id: 77, name: 'New Row', email: 'new77@example.com' }],
      queryOf({ filters: { kind: 'condition', column: 'id', operator: 'eq', value: '77', raw: '77' } }),
      parsePrefer('return=representation'),
    );
    assert.equal(inserted.created, true);
    assert.equal(inserted.rows.length, 1);
  });

  it('replaces a row with an embedded select through a read-back', async () => {
    const result = await replaceRows(
      ctxOf(),
      schema.table('users')!,
      [{ id: 78, name: 'Emb Replace', email: 'emb78@example.com' }],
      queryOf({
        select: parseSelect('id,posts(id)'),
        filters: { kind: 'condition', column: 'id', operator: 'eq', value: '78', raw: '78' },
      }),
      parsePrefer('return=representation'),
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.id, 78);
    assert.deepEqual(result.rows[0]?.posts, []);
  });
});

describe('write upserts on tables without a primary key (SQLite)', () => {
  it('writes a resolution insert plainly on a PK-less table and returns the rows', async () => {
    await database.knex.raw('CREATE TABLE IF NOT EXISTS logs (msg TEXT, level INTEGER)');
    await database.knex.raw('DELETE FROM logs');
    const api = await createAnygrest(database, { maxRows: 100 });
    const logs = api.schema.table('logs')!;
    const result = await insertRows(
      { database, schema: api.schema },
      logs,
      [{ msg: 'hello', level: 1 }],
      queryOf({ table: 'logs' }),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.msg, 'hello');
    const ignored = await insertRows(
      { database, schema: api.schema },
      logs,
      [{ msg: 'again', level: 2 }],
      queryOf({ table: 'logs' }),
      parsePrefer('resolution=ignore-duplicates,return=representation'),
    );
    assert.equal(ignored.rows.length, 1);
  });
});
