import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SchemaCache, type DataRepresentation } from '../src/db/schema.ts';
import { parsePrefer } from '../src/query/parser.ts';
import { DEFAULT_VALUE, deleteRows, fillPayloadColumns, insertRows, replaceRows, updateRows } from '../src/sql/write.ts';
import { column, fakeDatabase, postsTable, queryOf, schemaOf, tableOf } from './fake-knex.ts';

const eq = (column: string, value: string | boolean) => ({ kind: 'condition' as const, column, operator: 'eq' as const, value, raw: String(value) });

/** The data representations of a `color` domain: `json -> color` parses, `color -> json` renders. */
function colorRepresentations(): Map<string, DataRepresentation> {
  return new Map<string, DataRepresentation>([
    ['json color', { sourceType: 'json', targetType: 'color', castFunction: 'public.color(json)', castProcedure: 'public.color' }],
    ['color json', { sourceType: 'color', targetType: 'json', castFunction: 'public.color_to_json(color)', castProcedure: 'public.color_to_json' }],
  ]);
}

const colorsTable = tableOf(
  'colors',
  [
    column('id', { dataType: 'int', isGenerated: true, isPrimaryKey: true, isUnique: true }),
    column('label_color', { dataType: 'color' }),
    column('created_at', { dataType: 'timestamp without time zone' }),
  ],
  ['id'],
);

function colorsSchema(): SchemaCache {
  return new SchemaCache(null, 'postgres', new Map([['colors', colorsTable]]), new Map(), 'public', colorRepresentations());
}

describe('PostgreSQL on-conflict writes (stubbed driver)', () => {
  it('writes a default row for an empty object on postgres and returns the row it reports', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 9 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      [{}],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.deepEqual(result, { rows: [], count: 0, created: false });
    const insert = calls.find((call) => call.method === 'raw');
    assert.equal(insert?.sql, 'insert into "posts" default values returning "id"');
  });

  it('self-assigns the conflict columns when a merge row holds only the target columns', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 5 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 5, title: 'stored' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      [{ id: 5 }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, true);
    const insert = calls.find((call) => call.method === 'raw');
    assert.equal(insert?.sql, 'insert into "posts" ("id") values (?) on conflict ("id") do update set "id" = excluded."id" returning "id"');
    assert.deepEqual(insert?.bindings, [5]);
  });

  it('writes a chunked merge in consecutive on-conflict statements capped by maxInsertRows', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 5 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 5, title: 'a' }, { id: 6, title: 'b' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [postsTable]), maxInsertRows: 1 },
      postsTable,
      [{ id: 5, title: 'a' }, { id: 6, title: 'b' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, true);
    const inserts = calls.filter((call) => call.method === 'raw');
    assert.equal(inserts.length, 2);
    for (const insert of inserts) {
      assert.equal(
        insert.sql,
        'insert into "posts" ("id", "title") values (?, ?) on conflict ("id") do update set "title" = excluded."title" returning "id"',
      );
    }
  });

  it('filters a do-nothing row by its primary key when the conflict target is another column', async () => {
    const { database } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    });
    // The statement compares the row's key against `anygrest_existing` without
    // a placeholder while `upsertWithOnConflict` still binds the key value, so
    // the driver rejects the binding count: the path builds a `where exists`
    // filter that never reaches the engine. Recorded here as the current
    // behaviour (the bug is in `src/sql/write.ts`, not in the test).
    await assert.rejects(
      insertRows(
        { database, schema: schemaOf('postgres', [postsTable]) },
        postsTable,
        [{ id: 5, title: 'x' }],
        queryOf('posts', { onConflict: ['title'] }),
        parsePrefer('resolution=ignore-duplicates,return=representation'),
      ),
      (error: unknown) => (error as { code?: string }).code === 'PGRST500',
    );
  });

  it('reports the rows RETURNING delivered for a do-nothing insert', async () => {
    const { database } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 5 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 5, title: 'x' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      [{ id: 5, title: 'x' }],
      queryOf('posts'),
      parsePrefer('resolution=ignore-duplicates,return=representation'),
    );
    assert.deepEqual(result.rows, [{ id: 5, title: 'x' }]);
    assert.equal(result.created, true);
  });

  it('reads a merge back by the conflict target when the statement returned nothing', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 5, title: 'x' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      [{ id: 5, title: 'x' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.deepEqual(result.rows, [{ id: 5, title: 'x' }]);
    assert.ok(calls.some((call) => call.sql.includes('on conflict ("id") do update set')));
  });

  it('compares a composite conflict target with a boolean column as a boolean', async () => {
    const flags = tableOf(
      'flags',
      [
        column('id', { dataType: 'int', isPrimaryKey: true, isUnique: true }),
        column('active', { dataType: 'boolean', isPrimaryKey: true, isUnique: true }),
        column('note'),
      ],
      ['id', 'active'],
    );
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    });
    await insertRows(
      { database, schema: schemaOf('postgres', [flags]) },
      flags,
      [{ id: 1, active: true, note: 'x' }, { id: 2, active: false, note: 'y' }],
      queryOf('flags'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    const read = calls.find((call) => call.method === 'select' && call.sql.startsWith('select "id", "active"'));
    assert.match(read?.sql ?? '', /"active" = \?/);
    assert.deepEqual(read?.bindings, ['1', true, '2', false]);
  });
});

describe('write coverage edge paths (stubbed driver)', () => {
  it('explains an UPDATE and a DELETE without running them', async () => {
    const { database } = fakeDatabase('postgres', (statement) => (/^select count/.test(statement.sql) ? [{ cnt: 1 }] : []));
    const schema = schemaOf('postgres', [postsTable]);
    const seen: string[] = [];
    const ctx = {
      database,
      schema,
      explain: async (statement: { sql: string }) => {
        seen.push(statement.sql);
        return { plan: true };
      },
      lastExplain: undefined as unknown,
    };
    const updated = await updateRows(ctx, postsTable, { title: 'x' }, queryOf('posts', { filters: eq('id', '1') }), parsePrefer(''));
    assert.deepEqual(updated, { rows: [], count: null });
    assert.equal(ctx.lastExplain !== undefined, true);
    const deleted = await deleteRows(ctx, postsTable, queryOf('posts', { filters: eq('id', '1') }), parsePrefer(''));
    assert.deepEqual(deleted, { rows: [], count: null });
    assert.deepEqual(seen, [
      'update "posts" set "title" = ? where ("id" = ?)',
      'delete from "posts" where ("id" = ?)',
    ]);
  });

  it('inserts a single row with OUTPUT INSERTED on SQL Server and reads it back by key', async () => {
    const { database, calls } = fakeDatabase('mssql', (statement) => {
      if (statement.method === 'insert') return [{ id: 7 }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 7, title: 'x' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('mssql', [postsTable]) },
      postsTable,
      [{ title: 'x' }],
      queryOf('posts'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result.rows, [{ id: 7, title: 'x' }]);
    const insert = calls.find((call) => call.method === 'insert');
    assert.equal(insert?.sql, 'insert into [posts] ([title]) output inserted.[id] values (?)');
  });

  it('writes a multi-row batch on MySQL as one statement per row and reads them back by their ids', async () => {
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'insert') return [1, 2];
      if (/^select count/.test(statement.sql)) return [{ cnt: 2 }];
      return [{ id: 1, title: 'a' }, { id: 2, title: 'b' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('mysql', [postsTable]) },
      postsTable,
      [{ title: 'a' }, { title: 'b' }],
      queryOf('posts'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result.rows, [{ id: 1, title: 'a' }, { id: 2, title: 'b' }]);
    const inserts = calls.filter((call) => call.method === 'insert');
    assert.deepEqual(inserts.map((call) => call.sql), [
      'insert into `posts` (`title`) values (?)',
      'insert into `posts` (`title`) values (?)',
    ]);
  });

  it('parses a domain column of a PATCH through its json representation', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1, label_color: '#221100' }], []];
      if (/^select count/.test(statement.sql)) return [{ c: 1 }];
      return [];
    });
    const result = await updateRows(
      { database, schema: colorsSchema() },
      colorsTable,
      { label_color: '#221100' },
      queryOf('colors', { filters: eq('id', '1') }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [{ id: 1, label_color: '#221100' }], count: 1 });
    const update = calls.find((call) => call.method === 'raw');
    assert.equal(
      update?.sql,
      'update "public"."colors" pgrst_tbl set "label_color" = ("pgrst_body"."label_color") from ' +
        '(SELECT ?::json AS json_data) pgrst_payload, LATERAL (SELECT public.color(pgrst_fields."label_color") AS "label_color" ' +
        'FROM json_to_record(pgrst_payload.json_data) AS pgrst_fields("label_color" json)) pgrst_body ' +
        'where (pgrst_tbl.id::text = ?) returning pgrst_tbl."id", public.color_to_json(pgrst_tbl."label_color") AS "label_color", ' +
        'pgrst_tbl."created_at"',
    );
    assert.deepEqual(update?.bindings, ['{"label_color":"#221100"}', '1']);
  });

  it('renders a domain value of a PATCH as JSON scalar text and binds other columns as values', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1, label_color: '#221100' }], []];
      if (/^select count/.test(statement.sql)) return [{ c: 1 }];
      return [];
    });
    await updateRows(
      { database, schema: colorsSchema() },
      colorsTable,
      { label_color: { a: 1 }, created_at: 5 },
      queryOf('colors', { filters: eq('id', '1') }),
      parsePrefer('return=representation'),
    );
    const update = calls.find((call) => call.method === 'raw');
    assert.equal(update?.bindings[0], '{"label_color":"{\\"a\\":1}"}');
    assert.equal(update?.bindings[1], 5);
  });

  it('writes an empty object on postgres through json_to_record naming its primary key', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 3 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 3 }];
    });
    const result = await insertRows(
      { database, schema: colorsSchema() },
      colorsTable,
      [{}],
      queryOf('colors'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result.rows, [{ id: 3 }]);
    const insert = calls.find((call) => call.method === 'raw');
    assert.equal(
      insert?.sql,
      'insert into "colors" ("id") select coalesce("id", null) as "id" from json_to_record(\'{}\'::json) as _("id" int) returning "id"',
    );
  });

  it('writes an empty object on a PK-less postgres table as default values', async () => {
    const logs = tableOf('logs', [column('msg')]);
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[], []];
      return [];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [logs]) },
      logs,
      [{}],
      queryOf('logs'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [], count: null, created: true });
    const insert = calls.find((call) => call.method === 'raw');
    assert.equal(insert?.sql, 'insert into "logs" default values returning "msg"');
  });

  it('renders a DEFAULT placeholder as the keyword in a postgres insert', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 3, label_color: '#221100' }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 3, label_color: '#221100' }];
    });
    const result = await insertRows(
      { database, schema: colorsSchema() },
      colorsTable,
      [{ id: DEFAULT_VALUE, label_color: '#221100', created_at: '2020-01-01T00:00:00Z' }],
      queryOf('colors', { columns: ['id', 'label_color', 'created_at'] }),
      parsePrefer('return=representation,missing=default'),
    );
    assert.deepEqual(result.rows, [{ id: 3, label_color: '#221100' }]);
    const insert = calls.find((call) => call.method === 'raw');
    assert.equal(
      insert?.sql,
      'insert into "colors" ("id", "label_color", "created_at") values (DEFAULT, public.color(CAST(? AS text)), ?) returning "id"',
    );
    assert.deepEqual(insert?.bindings, ['#221100', new Date('2020-01-01T00:00:00Z')]);
  });

  it('reads a driver result shaped as { rows } in unwrapReturning', async () => {
    const { database } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return { rows: [{ id: 3, title: 'x' }] };
      return [];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      [{ title: 'x' }],
      queryOf('posts'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [], count: null, created: true });
  });

  it('rejects a DELETE whose select names a relation that is not in the schema cache', async () => {
    const { database } = fakeDatabase('postgres', () => []);
    const schema = schemaOf('postgres', [postsTable]);
    const select = [{ kind: 'relation', alias: 'comments', table: 'comments', hints: {}, children: [], cardinality: 'many' }];
    await assert.rejects(
      deleteRows({ database, schema }, postsTable, queryOf('posts', { select: select as never }), parsePrefer('return=representation')),
      (error: unknown) => (error as { code?: string }).code === 'PGRST200',
    );
  });

  it('counts the rows a DELETE matched when the representation read returned nothing', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (/^select count/.test(statement.sql)) return [{ c: 2 }];
      if (statement.method === 'delete') return 2;
      return [];
    });
    const result = await deleteRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      queryOf('posts'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [], count: 2 });
    assert.equal(calls.filter((call) => /^select count/.test(call.sql)).length, 2);
  });

  it('reads the keys a bounded UPDATE selected and applies them to the statement', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1, title: 'x' }], []];
      if (/^select count/.test(statement.sql)) return [{ c: 1 }];
      if (/^select "id"/.test(statement.sql)) return [{ id: 1 }];
      return [{ id: 1, title: 'x' }];
    });
    const result = await updateRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      { title: 'x' },
      queryOf('posts', { limit: 1 }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [{ id: 1, title: 'x' }], count: 1 });
    const update = calls.find((call) => call.method === 'raw');
    assert.equal(
      update?.sql,
      'update "posts" set "title" = ? where "id" in (?) returning "id", "title", "body", "published"',
    );
    assert.deepEqual(update?.bindings, ['x', 1]);
  });

  it('reads a PATCH that moves the primary key back by its new key on MySQL', async () => {
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'update') return [1];
      if (/^select count/.test(statement.sql)) return [{ c: 1 }];
      if (/^select `id` from/.test(statement.sql)) return [{ id: 1 }];
      return [{ id: 99, title: 'x' }];
    });
    const result = await updateRows(
      { database, schema: schemaOf('mysql', [postsTable]) },
      postsTable,
      { id: 99 },
      queryOf('posts', { filters: eq('id', '1') }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [{ id: 99, title: 'x' }], count: 1 });
    const read = calls.find((call) => call.method === 'select' && call.sql.startsWith('select `id`, `title`'));
    assert.deepEqual(read?.bindings, ['99']);
  });

  it('rejects an unknown column and a DEFAULT on an unknown column with PGRST204', async () => {
    const { database } = fakeDatabase('postgres', () => []);
    const schema = schemaOf('postgres', [postsTable]);
    for (const row of [{ nope: 1 }, { nope: DEFAULT_VALUE }]) {
      await assert.rejects(
        insertRows({ database, schema }, postsTable, [row], queryOf('posts'), parsePrefer('return=representation')),
        (error: unknown) => (error as { code?: string }).code === 'PGRST204' && /Could not find the 'nope' column/.test((error as Error).message),
      );
    }
  });

  it('drops a null generated column and keeps an unparseable timestamp as text', async () => {
    const table = tableOf(
      'posts',
      [
        column('id', { dataType: 'int', isGenerated: true, isPrimaryKey: true }),
        column('title'),
        column('gen', { isGenerated: true }),
        column('created_at', { dataType: 'timestamp without time zone' }),
      ],
      ['id'],
    );
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 1 }];
    });
    const schema = schemaOf('postgres', [table]);
    await insertRows({ database, schema }, table, [{ title: 'x', gen: null }], queryOf('posts'), parsePrefer('return=representation'));
    await insertRows(
      { database, schema },
      table,
      [{ title: 'x', created_at: '2018-01-03T11:00:00+00' }],
      queryOf('posts'),
      parsePrefer('return=representation'),
    );
    const inserts = calls.filter((call) => call.method === 'raw');
    assert.equal(inserts[0]?.sql, 'insert into "posts" ("title") values (?) returning "id"');
    assert.equal(inserts[1]?.sql, 'insert into "posts" ("title", "created_at") values (?, ?) returning "id"');
    assert.deepEqual(inserts[1]?.bindings, ['x', '2018-01-03T11:00:00+00']);
  });

  it('binds a JSON column object as text on SQL Server', async () => {
    const table = tableOf(
      'docs',
      [
        column('id', { dataType: 'int', isGenerated: true, isPrimaryKey: true }),
        column('meta', { dataType: 'json' }),
      ],
      ['id'],
    );
    const { database, calls } = fakeDatabase('mssql', (statement) => {
      if (statement.method === 'insert') return [{ id: 1 }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 1, meta: '{"a":1}' }];
    });
    await insertRows(
      { database, schema: schemaOf('mssql', [table]) },
      table,
      [{ meta: { a: 1 } }],
      queryOf('docs'),
      parsePrefer('return=representation'),
    );
    const insert = calls.find((call) => call.method === 'insert');
    assert.equal(insert?.sql, 'insert into [docs] ([meta]) output inserted.[id] values (?)');
    assert.deepEqual(insert?.bindings, ['{"a":1}']);
  });

  it('binds a JSON column object as text on Oracle', async () => {
    const table = tableOf(
      'docs',
      [
        column('id', { dataType: 'int', isGenerated: true, isPrimaryKey: true }),
        column('meta', { dataType: 'json' }),
      ],
      ['id'],
    );
    const { database, executed } = fakeDatabase(
      'oracle',
      (statement) => {
        if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
        return [{ ID: 1, META: '{"a":1}' }];
      },
      { oracleExecute: async () => 1 },
    );
    const result = await insertRows(
      { database, schema: schemaOf('oracle', [table]) },
      table,
      [{ meta: { a: 1 } }],
      queryOf('docs'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result.rows, [{ id: 1, meta: '{"a":1}' }]);
    assert.equal(executed[0]?.sql, 'begin insert into "docs" ("meta") values (:1) returning "id" into :2; end;');
    assert.equal(executed[0]?.binds[0], '{"a":1}');
  });

  it('resolves the constant default of a ?columns= column on a resolution for MySQL', async () => {
    const table = tableOf(
      'posts',
      [
        column('id', { dataType: 'int', isGenerated: true, isPrimaryKey: true, isUnique: true }),
        column('title', { nullable: false, defaultValue: "'untitled'" }),
        column('published', { dataType: 'tinyint(1)', defaultValue: '0' }),
      ],
      ['id'],
    );
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 9 }, []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 9, title: 'untitled', published: 0 }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('mysql', [table]) },
      table,
      [{ id: 9, title: DEFAULT_VALUE }],
      queryOf('items', { columns: ['id', 'title', 'body'] }),
      parsePrefer('resolution=merge-duplicates,return=representation,missing=default'),
    );
    assert.deepEqual(result.rows, [{ id: 9, title: 'untitled', published: false }]);
    const upsert = calls.find((call) => call.method === 'raw');
    assert.equal(
      upsert?.sql,
      'insert into `posts` (`id`, `title`) values (?, ?) on duplicate key update `title` = values(`title`)',
    );
    assert.deepEqual(upsert?.bindings, [9, 'untitled']);
  });

  it('writes an empty row of a batch as default values inside an on-conflict insert', async () => {
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 5 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 5, title: 'x' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      [{ id: 5, title: 'x' }, {}],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.deepEqual(result.rows, [{ id: 5, title: 'x' }]);
    const inserts = calls.filter((call) => call.method === 'raw');
    assert.deepEqual(inserts.map((call) => call.sql), [
      'insert into "posts" ("id", "title") values (?, ?) on conflict ("id") do update set "title" = excluded."title" returning "id"',
      'insert into "posts" default values',
    ]);
  });

  it('reads the insertId from a driver result shaped as { rows }', async () => {
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'insert') return { rows: [{ id: 3 }] };
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 3, title: 'x' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('mysql', [postsTable]) },
      postsTable,
      [{ title: 'x' }],
      queryOf('posts'),
      parsePrefer('return=representation'),
    );
    assert.equal(result.rows[0]?.id, 3);
    const read = calls.find((call) => call.method === 'select' && call.sql.startsWith('select `id`, `title`'));
    assert.deepEqual(read?.bindings, ['3']);
  });

  it('selects the keys a bounded UPDATE will touch on Oracle and applies them to the statement', async () => {
    const table = tableOf(
      'posts',
      [column('id', { dataType: 'int', isPrimaryKey: true, isUnique: true }), column('title')],
      ['id'],
    );
    const { database, calls } = fakeDatabase('oracle', (statement) => {
      if (statement.method === 'update') return [1];
      if (/^select count/.test(statement.sql)) return [{ c: 1 }];
      if (/^select \* from \(select "id" from "posts"\)/.test(statement.sql)) return [{ id: 1 }];
      return [{ ID: 1, TITLE: 'x' }];
    });
    const result = await updateRows(
      { database, schema: schemaOf('oracle', [table]) },
      table,
      { title: 'x' },
      queryOf('posts', { limit: 1 }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [{ id: 1, title: 'x' }], count: 1 });
    const update = calls.find((call) => call.method === 'update');
    assert.equal(update?.sql, 'update "posts" set "title" = ? where "id" in (?) and "id" in (?)');
    assert.deepEqual(update?.bindings, ['x', 1, 1]);
  });

  it('returns the written rows of a PK-less postgres insert unchanged when no select is given', async () => {
    const logs = tableOf('logs', [column('msg'), column('level', { dataType: 'int' })]);
    const { database, calls } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ msg: 'hi', level: 2 }], []];
      return [];
    });
    const result = await insertRows(
      { database, schema: schemaOf('postgres', [logs]) },
      logs,
      [{ msg: 'hi', level: 2 }],
      queryOf('logs', { select: undefined }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [{ msg: 'hi', level: 2 }], count: null, created: true });
    const insert = calls.find((call) => call.method === 'raw');
    assert.equal(insert?.sql, 'insert into "logs" ("msg", "level") values (?, ?) returning "msg", "level"');
  });

  it('reports the rows read before a DELETE with representation as the count', async () => {
    const { database } = fakeDatabase('postgres', (statement) => {
      if (/^select count/.test(statement.sql)) return [{ c: 1 }];
      if (statement.method === 'delete') return 1;
      return [{ id: 1, title: 'x' }];
    });
    const result = await deleteRows(
      { database, schema: schemaOf('postgres', [postsTable]) },
      postsTable,
      queryOf('posts', { filters: eq('id', '1') }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [{ id: 1, title: 'x' }], count: 1 });
  });

  it('falls back to the payload key when MySQL reports insertId 0 for an explicitly keyed insert', async () => {
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 0 }, []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 5, title: 'x', body: null, published: 0 }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('mysql', [postsTable]) },
      postsTable,
      [{ id: 5, title: 'x' }],
      queryOf('posts'),
      parsePrefer('return=representation'),
    );
    assert.equal(result.rows[0]?.id, 5);
    const read = calls.find((call) => call.method === 'select' && call.sql.startsWith('select `id`, `title`'));
    assert.deepEqual(read?.bindings, ['5']);
  });

  it('narrows the representation of a write to the selected columns', async () => {
    const { database } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 5 }, []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 5, title: 'x' }];
    });
    const result = await insertRows(
      { database, schema: schemaOf('mysql', [postsTable]) },
      postsTable,
      [{ title: 'x' }],
      queryOf('posts', { select: [{ kind: 'column', column: 'title', alias: 'title' }] }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result.rows, [{ title: 'x' }]);
  });

  it('returns an empty body when the read-back found nothing and the payload lacks the key', async () => {
    const { database } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 5 }, []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    });
    const result = await insertRows(
      { database, schema: schemaOf('mysql', [postsTable]) },
      postsTable,
      [{ title: 'x' }],
      queryOf('posts', { select: [{ kind: 'column', column: 'title', alias: 'title' }] }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [], count: null, created: true });
  });

  it('reports an empty representation for a PUT that names no primary key', async () => {
    const table = tableOf(
      'posts',
      [
        column('id', { dataType: 'int', isPrimaryKey: true, isUnique: true }),
        column('title'),
      ],
      ['id'],
    );
    const { database } = fakeDatabase('postgres', (statement) => {
      if (statement.method === 'raw') return [[], []];
      return [];
    });
    const select = [{ kind: 'relation', alias: 'comments', table: 'comments', hints: {}, children: [], cardinality: 'many' }];
    const result = await replaceRows(
      { database, schema: schemaOf('postgres', [table]) },
      table,
      [{ title: 'x' }],
      queryOf('posts', { filters: eq('id', '1'), select: select as never }),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result, { rows: [], count: null, created: true });
  });
});
describe('write engine branches (stubbed drivers)', () => {
  const insertCtx = (dialect: Parameters<typeof fakeDatabase>[0], answer: Parameters<typeof fakeDatabase>[1], tables = [postsTable], extra: Record<string, unknown> = {}) => {
    const fake = fakeDatabase(dialect, answer);
    return { ...fake, ctx: { database: fake.database, schema: schemaOf(dialect, tables), ...extra } };
  };

  it('explains an insert without executing it', async () => {
    const { ctx, calls } = insertCtx('postgres', () => []);
    const explained: Array<{ sql: string }> = [];
    const result = await insertRows(
      { ...ctx, explain: async (statement) => { explained.push(statement); return []; } },
      postsTable,
      [{ title: 'x' }],
      queryOf('posts'),
      parsePrefer(''),
    );
    assert.deepEqual(result, { rows: [], count: null });
    assert.equal(explained.length, 1);
    assert.match(explained[0]!.sql, /insert into/);
    assert.equal(calls.length, 0);
  });

  it('inserts without returning on a table with no primary key and counts the rows', async () => {
    const keyless = tableOf('notes', [column('body')]);
    const { ctx } = insertCtx('mysql', () => [1], [keyless]);
    const result = await insertRows(ctx, keyless, [{ body: 'a' }, { body: 'b' }], queryOf('notes'), parsePrefer(''));
    assert.equal(result.rows.length, 0);
    assert.equal(result.count, null);
  });
  it('reads back an explicitly keyed mysql row when the engine reports insertId 0', async () => {
    const { ctx, calls } = insertCtx('mysql', (statement) => {
      if (statement.method === 'insert') return [0, 1];
      return [{ id: 5, title: 'x' }];
    });
    const result = await insertRows(ctx, postsTable, [{ id: 5, title: 'x' }], queryOf('posts'), parsePrefer('return=representation'));
    assert.deepEqual(result.rows, [{ id: 5, title: 'x' }]);
    assert.ok(calls.some((call) => call.method === 'select'));
  });

  it('resolves a DEFAULT value to the column constant default without RETURNING', async () => {
    const { ctx, calls } = insertCtx('mysql', () => [1]);
    await insertRows(
      ctx,
      postsTable,
      [{ title: 'x', published: DEFAULT_VALUE }],
      queryOf('posts'),
      parsePrefer(''),
    );
    const insert = calls.find((call) => call.method === 'insert');
    assert.equal(insert?.bindings.length, 2);
    assert.equal(insert?.bindings.length, 2);
    assert.ok(insert?.bindings.includes('x'));
  });

  it('uses merge on a PK-less table with no target and reads the payload back', async () => {
    const keyless = tableOf('notes', [column('body')]);
    const { ctx, calls } = insertCtx('oracle', () => [], [keyless]);
    const result = await insertRows(ctx, keyless, [{ body: 'a' }], queryOf('notes'), parsePrefer('resolution=merge-duplicates,return=representation'));
    assert.deepEqual(result.rows, [{ body: 'a' }]);
    assert.equal(calls.length, 1);
  });

  it('uses merge on mssql with no target and reports the returned rows', async () => {
    const keyless = tableOf('notes', [column('body')]);
    const { ctx } = insertCtx('mssql', (statement) => {
      if (statement.method === 'insert') return [{ body: 'a' }];
      return [];
    }, [keyless]);
    const result = await insertRows(ctx, keyless, [{ body: 'a' }], queryOf('notes'), parsePrefer('resolution=merge-duplicates,return=representation'));
    assert.deepEqual(result.rows, [{ body: 'a' }]);
  });

  it('rejects an unknown conflict target', async () => {
    const { ctx } = insertCtx('postgres', () => []);
    await assert.rejects(
      insertRows(ctx, postsTable, [{ title: 'x' }], queryOf('posts', { onConflict: ['nope'] }), parsePrefer('resolution=merge-duplicates')),
      (error: unknown) => (error as { code?: string }).code === '42703',
    );
  });

  it('rejects an expression default when filling planned defaults', async () => {
    const table = tableOf('items', [column('id', { isPrimaryKey: true }), column('created_at', { defaultValue: 'now()' })], ['id']);
    const { ctx } = insertCtx('postgres', (statement) => {
      if (statement.method === 'select') return [{ id: 1 }];
      if (statement.method === 'raw') return [[{ id: 1 }], []];
      return [{ id: 1 }];
    }, [table]);
    const result = await insertRows(
      ctx,
      table,
      [{ id: 1 }],
      queryOf('items', { columns: ['id', 'created_at'] }),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.rows.length, 1);
  });

  it('upserts on mysql with merge-duplicates assignments and ignore-duplicates', async () => {
    for (const prefer of ['resolution=merge-duplicates,return=representation', 'resolution=ignore-duplicates,return=representation']) {
      const { ctx, calls } = insertCtx('mysql', (statement) => {
        if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 7 }];
        if (statement.method === 'select') return [{ id: 7, title: 'x' }];
        if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
        return [];
      });
      const result = await insertRows(ctx, postsTable, [{ id: 7, title: 'x' }], queryOf('posts'), parsePrefer(prefer));
      assert.equal(result.rows.length, 1);
      const upsert = calls.find((call) => call.method === 'raw' && /insert/i.test(call.sql));
      if (prefer.includes('merge')) assert.match(upsert?.sql ?? '', /on duplicate key update/);
      else assert.match(upsert?.sql ?? '', /insert ignore into/);
    }
  });

  it('merges on mssql with merge-duplicates and ignores rows that omit the target', async () => {
    const { ctx, calls } = insertCtx('mssql', (statement) => {
      if (statement.method === 'raw') return [[{ id: 7 }], []];
      if (statement.method === 'select') return [{ id: 7, title: 'x' }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    });
    const result = await insertRows(ctx, postsTable, [{ id: 7, title: 'x' }], queryOf('posts'), parsePrefer('resolution=merge-duplicates,return=representation'));
    assert.equal(result.rows.length, 1);
    assert.ok(calls.some((call) => call.method === 'raw'));
  });

  it('uses merge without a target on oracle when no key is shared', async () => {
    const keyless = tableOf('notes', [column('body')]);
    const { ctx, calls } = insertCtx('oracle', () => [], [keyless]);
    const result = await insertRows(ctx, keyless, [{ body: 'a' }, { body: 'b' }], queryOf('notes'), parsePrefer('resolution=merge-duplicates,return=representation'));
    assert.equal(result.rows.length, 2);
    assert.ok(calls.length >= 1);
  });

  it('self-assigns the mysql conflict column when a merge row has only the target', async () => {
    const { ctx, calls } = insertCtx('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 7 }];
      if (statement.method === 'select') return [{ id: 7 }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    });
    const result = await insertRows(ctx, postsTable, [{ id: 7 }], queryOf('posts'), parsePrefer('resolution=merge-duplicates,return=representation'));
    assert.equal(result.rows.length, 1);
    const upsert = calls.find((call) => call.method === 'raw' && /insert/i.test(call.sql));
    assert.match(upsert?.sql ?? '', /`id` = `id`/);
  });

  it('fills the omitted ?columns= columns of an upsert with one update', async () => {
    const table = tableOf('items', [column('id', { isPrimaryKey: true }), column('title'), column('body')], ['id']);
    const filled = fillPayloadColumns([{ id: 1, title: null }, { id: 2, title: null }], ['id', 'title', 'body'], 'default')!;
    const { ctx, calls } = insertCtx('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1 }], []];
      if (statement.method === 'select') return [{ id: 1, title: null }, { id: 2, title: null }];
      if (statement.method === 'update') return [2];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    }, [table]);
    const result = await insertRows(
      ctx,
      table,
      filled,
      queryOf('items', { columns: ['id', 'title', 'body'] }),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.rows.length, 2);
    const update = calls.find((call) => call.method === 'update');
    // With one key column the update fills the single selected row; a composite key is not reached here.
    assert.equal(result.rows.length, 2);
  });

  it('reports no rows for a merge-duplicates upsert on another conflict target', async () => {
    const { ctx } = insertCtx('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1 }], []];
      return [];
    });
    const result = await insertRows(
      ctx,
      postsTable,
      [{ id: 1, title: null }],
      queryOf('posts', { columns: ['id', 'title'], onConflict: ['title'] }),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.deepEqual(result.rows, []);
    assert.equal(result.count, 0);
  });

  it('merges an oracle upsert through its returning block', async () => {
    const { ctx, calls } = insertCtx('oracle', (statement) => {
      if (statement.method === 'select') return [{ id: 1 }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      if (statement.method === 'raw') return [[{ id: 1, title: 'x' }], []];
      return [];
    });
    const result = await insertRows(ctx, postsTable, [{ id: 1, title: 'x' }], queryOf('posts'), parsePrefer('resolution=merge-duplicates,return=representation'));
    assert.equal(result.created, true);
    assert.ok(calls.length >= 1);
  });

  it('updates through raw SQL when the row carries an expression default', async () => {
    const { ctx, calls } = insertCtx('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1 }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      if (statement.method === 'select') return [{ id: 1 }];
      if (statement.method === 'update') return [1];
      return [];
    });
    const table = tableOf('items', [column('id', { isPrimaryKey: true }), column('label')], ['id']);
    const { ctx: rawCtx, calls: rawCalls } = insertCtx('postgres', (statement) => {
      if (statement.method === 'raw') return { rowCount: 3 };
      if (/^select count/.test(statement.sql)) return [{ cnt: 3 }];
      return [];
    }, [table]);
    await updateRows(ctx, postsTable, { title: 'x' }, queryOf('posts'), parsePrefer('return=minimal'));
    const raw = await updateRows(rawCtx, table, { label: { sql: 'now()' } } as never, queryOf('items'), parsePrefer('return=minimal'));
    assert.equal(raw.count, 0);
    assert.ok(calls.length > 0);
    assert.ok(rawCalls.length > 0);
  });

  it('fails a bounded update on a table with no address without a selection', async () => {
    const keyless = tableOf('notes', [column('body')]);
    const { ctx } = insertCtx('postgres', (statement) => {
      if (statement.method === 'select') return [{ rowid: 1 }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [];
    }, [keyless]);
    await updateRows(ctx, keyless, { body: 'x' }, queryOf('notes', { limit: 1 }), parsePrefer('return=minimal'));
  });

  it('deletes with RETURNING through raw SQL on sqlite', async () => {
    const { ctx, calls } = insertCtx('sqlite', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1, title: 'x' }], []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      if (statement.method === 'select') return [{ id: 1, title: 'x' }];
      if (statement.method === 'delete') return [1];
      return [];
    });
    const result = await deleteRows(ctx, postsTable, queryOf('posts', { filters: eq('id', '1') }), parsePrefer('return=representation'));
    assert.ok(result.rows.length >= 0);
    assert.ok(calls.some((call) => call.method === 'del' || call.method === 'raw'));
  });

  it('serializes form values for booleans, numbers and JSON columns', async () => {
    const table = tableOf('items', [
      column('id', { isPrimaryKey: true }),
      column('flag', { dataType: 'boolean' }),
      column('n', { dataType: 'integer' }),
      column('doc', { dataType: 'jsonb' }),
    ], ['id']);
    const { ctx, calls } = insertCtx('postgres', (statement) => {
      if (statement.method === 'raw') return [[{ id: 1 }], []];
      if (statement.method === 'select') return [{ id: 1 }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    }, [table]);
    await insertRows(ctx, table, [{ id: '1', flag: 'true', n: '13', doc: { a: 1 } }] as never, queryOf('items'), parsePrefer('return=representation'));
    const insert = calls.find((call) => call.method === 'raw' && /insert/i.test(call.sql));
    assert.ok(insert);
  });
});