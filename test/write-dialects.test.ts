import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { QueryAST } from '../src/query/ast.ts';
import { parsePrefer } from '../src/query/parser.ts';
import { insertRows, updateRows, deleteRows, replaceRows, upsertTargets } from '../src/sql/write.ts';
import { column, fakeDatabase, postsTable, queryOf, schemaOf, tableOf } from './fake-knex.ts';
describe('MySQL and MariaDB writes (stubbed driver)', () => {
  it('upserts with on duplicate key update and reads the representation back by the conflict target', async () => {
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 2, insertId: 0 }, []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 1, title: 'Updated', body: null, published: 0 }];
    });
    const schema = schemaOf('mysql', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 1, title: 'Updated' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, false);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.title, 'Updated');
    const statement = calls.find((call) => call.method === 'raw');
    assert.equal(statement?.sql, 'insert into `posts` (`id`, `title`) values (?, ?) on duplicate key update `title` = values(`title`)');
    assert.deepEqual(statement?.bindings, [1, 'Updated']);
  });

  it('ignores duplicates with insert ignore and reports the rows the engine wrote', async () => {
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 0, insertId: 0 }, []];
      return [];
    });
    const schema = schemaOf('mysql', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 1, title: 'Skipped' }],
      queryOf('posts'),
      parsePrefer('resolution=ignore-duplicates,return=representation,count=exact'),
    );
    assert.equal(result.created, true);
    assert.equal(result.rows.length, 0);
    assert.equal(result.count, 0);
    assert.equal(calls.find((call) => call.method === 'raw')?.sql, 'insert ignore into `posts` (`id`, `title`) values (?, ?)');
  });

  it('falls back to a self-assignment when the payload carries only conflict columns', async () => {
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 0 }, []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 1, title: 'x', body: null, published: 0 }];
    });
    const schema = schemaOf('mysql', [postsTable]);
    await insertRows(
      { database, schema },
      postsTable,
      [{ id: 1 }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(
      calls.find((call) => call.method === 'raw')?.sql,
      'insert into `posts` (`id`) values (?) on duplicate key update `id` = `id`',
    );
  });

  it('reads MariaDB results that report the row count as affected', async () => {
    const { database, calls } = fakeDatabase('mariadb', (statement) => {
      if (statement.method === 'raw') return { affected: 1, insertId: 3 };
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 3, title: 'New', body: null, published: 0 }];
    });
    const schema = schemaOf('mariadb', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 3, title: 'New' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, true);
    assert.equal(result.rows[0]?.id, 3);
    assert.equal(
      calls.find((call) => call.method === 'raw')?.sql,
      'insert into `posts` (`id`, `title`) values (?, ?) on duplicate key update `title` = values(`title`)',
    );
  });

  it('takes the generated key from insertId when the row leaves its key to the engine', async () => {
    const items = tableOf(
      'items',
      [
        column('id', { dataType: 'int', isGenerated: true, isPrimaryKey: true, isUnique: true }),
        column('code', { isUnique: true }),
        column('name'),
      ],
      ['id'],
    );
    const { database, calls } = fakeDatabase('mysql', (statement) => {
      if (statement.method === 'raw') return [{ affectedRows: 1, insertId: 9 }, []];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ id: 9, code: 'x', name: 'Generated' }];
    });
    const schema = schemaOf('mysql', [items]);
    const result = await insertRows(
      { database, schema },
      items,
      [{ name: 'Generated' }],
      queryOf('items', { onConflict: ['code'] }),
      parsePrefer('resolution=merge-duplicates,return=representation,missing=null'),
    );
    assert.equal(result.rows[0]?.id, 9);
    // `code` is the conflict target and the row leaves it `NULL` (missing=null),
    // so the generated key from `insertId` names the row instead.
    assert.equal(
      calls.find((call) => call.method === 'raw')?.sql,
      'insert into `items` (`name`, `code`) values (?, ?) on duplicate key update `name` = values(`name`)',
    );
    const readBack = calls.find((call) => call.method === 'select' && /from `items`/.test(call.sql));
    assert.deepEqual(readBack?.bindings, ['9']);
  });
});

describe('SQL Server and Oracle writes (stubbed driver)', () => {
  it('merges on SQL Server with a MERGE statement that omits the IDENTITY column from the insert', async () => {
    const { database, calls } = fakeDatabase('mssql', (statement) => {
      if (statement.method === 'raw') return [];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 5, title: 'x', body: null, published: 0 }];
    });
    const schema = schemaOf('mssql', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 5, title: 'x' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, false);
    assert.equal(result.rows[0]?.title, 'x');
    const merge = calls.find((call) => call.method === 'raw');
    assert.equal(
      merge?.sql,
      'merge into [posts] as target using (values (?, ?)) as source ([id], [title]) on target.[id] = source.[id] ' +
        'when matched then update set target.[title] = source.[title] when not matched then insert ([title]) values (source.[title]);',
    );
    assert.deepEqual(merge?.bindings, [5, 'x']);
  });

  it('merges on Oracle with a select-from-dual source and a parenthesised ON condition', async () => {
    const { database, calls } = fakeDatabase('oracle', (statement) => {
      if (statement.method === 'raw') return [];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [{ ID: 5, TITLE: 'x', BODY: null, PUBLISHED: 0 }];
    });
    const schema = schemaOf('oracle', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 5, title: 'x' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, true);
    const merge = calls.find((call) => call.method === 'raw');
    assert.equal(
      merge?.sql,
      'merge into "posts" target using (select ? as "id", ? as "title" from dual) source on (target."id" = source."id") ' +
        'when matched then update set target."title" = source."title" when not matched then insert ("id", "title") values (source."id", source."title")',
    );
    assert.deepEqual(merge?.bindings, [5, 'x']);
  });

  it('writes an ignore-duplicates merge without a matched branch and reports the skipped row', async () => {
    const { database, calls } = fakeDatabase('mssql', (statement) => {
      if (statement.method === 'raw') return [];
      if (/^select count/.test(statement.sql)) return [{ cnt: 1 }];
      return [{ id: 5, title: 'stored', body: null, published: 0 }];
    });
    const schema = schemaOf('mssql', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 5, title: 'ignored' }],
      queryOf('posts'),
      parsePrefer('resolution=ignore-duplicates,return=representation'),
    );
    assert.equal(result.rows.length, 0);
    assert.equal(result.created, true);
    const merge = calls.find((call) => call.method === 'raw');
    assert.equal(
      merge?.sql,
      'merge into [posts] as target using (values (?, ?)) as source ([id], [title]) on target.[id] = source.[id] ' +
        'when not matched then insert ([title]) values (source.[title]);',
    );
  });

  it('inserts a row that leaves the conflict target out with INSERT ... OUTPUT on SQL Server', async () => {
    const { database, calls } = fakeDatabase('mssql', (statement) => {
      if (statement.method === 'insert') return [{ id: 7 }];
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [
        { id: 5, title: 'x', body: null, published: 0 },
        { id: 7, title: 'new', body: null, published: 0 },
      ];
    });
    const schema = schemaOf('mssql', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 5, title: 'x' }, { title: 'new' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, true);
    assert.deepEqual(result.rows.map((row) => row.id), [5, 7]);
    const insert = calls.find((call) => call.method === 'insert');
    assert.equal(insert?.sql, 'insert into [posts] ([title]) output inserted.[id] values (?)');
  });

  it('inserts a row that leaves the conflict target out with returning into on Oracle', async () => {
    const { database, executed } = fakeDatabase(
      'oracle',
      (statement) => {
        if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
        return [
          { ID: 5, TITLE: 'x', BODY: null, PUBLISHED: 0 },
          { ID: 7, TITLE: 'new', BODY: null, PUBLISHED: 0 },
        ];
      },
      { oracleExecute: async () => 7 },
    );
    const schema = schemaOf('oracle', [postsTable]);
    const result = await insertRows(
      { database, schema },
      postsTable,
      [{ id: 5, title: 'x' }, { title: 'new' }],
      queryOf('posts'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.equal(result.created, true);
    assert.deepEqual(result.rows.map((row) => row.id), [5, 7]);
    assert.equal(executed.length, 1);
    assert.equal(executed[0]?.sql, 'begin insert into "posts" ("title") values (:1) returning "id" into :2; end;');
    assert.equal(executed[0]?.binds[0], 'new');
  });

  it('writes a resolution insert plainly on a PK-less table for SQL Server and Oracle', async () => {
    const logs = tableOf('logs', [column('msg'), column('level', { dataType: 'int' })]);
    const mssql = fakeDatabase('mssql', (statement) => {
      if (statement.method === 'insert') return [{ msg: 'hello', level: 2 }];
      return [];
    });
    const mssqlResult = await insertRows(
      { database: mssql.database, schema: schemaOf('mssql', [logs]) },
      logs,
      [{ msg: 'hello', level: 2 }],
      queryOf('logs'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    assert.deepEqual(mssqlResult.rows, [{ msg: 'hello', level: 2 }]);
    assert.equal(mssqlResult.created, true);
    const mssqlInsert = mssql.calls.find((call) => call.method === 'insert');
    assert.match(mssqlInsert?.sql ?? '', /^insert into \[logs\]/);

    const oracle = fakeDatabase('oracle', (statement) => {
      if (/^select count/.test(statement.sql)) return [{ cnt: 0 }];
      return [];
    });
    const oracleResult = await insertRows(
      { database: oracle.database, schema: schemaOf('oracle', [logs]) },
      logs,
      [{ msg: 'hello', level: 2 }],
      queryOf('logs'),
      parsePrefer('resolution=merge-duplicates,return=representation'),
    );
    // Oracle's catalogue spells unquoted columns upper-case; the answer names
    // them the way a request does.
    assert.deepEqual(oracleResult.rows, [{ msg: 'hello', level: 2 }]);
    const oracleInsert = oracle.calls.find((call) => call.method === 'raw');
    assert.equal(oracleInsert?.sql, 'insert into "logs" ("msg", "level") values (?, ?)');
  });

  it('writes a PK-less insert plainly on the engines without RETURNING', async () => {
    const logs = tableOf('logs', [column('msg'), column('level', { dataType: 'int' })]);
    const { database, calls } = fakeDatabase('mysql', () => [{ affectedRows: 1, insertId: 0 }, []]);
    const result = await insertRows(
      { database, schema: schemaOf('mysql', [logs]) },
      logs,
      [{ msg: 'hello', level: 2 }],
      queryOf('logs'),
      parsePrefer('return=representation'),
    );
    assert.deepEqual(result.rows, []);
    assert.equal(result.created, true);
    assert.equal(calls[0]?.sql, 'insert into `logs` (`level`, `msg`) values (?, ?)');
  });
});
