import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSqliteKnex, sqlitePragmaForeignKeys } from '../src/db/sqlite.ts';

describe('createSqliteKnex', () => {
  it('opens an in-memory database by default and with an explicit filename', async () => {
    for (const db of [createSqliteKnex(), createSqliteKnex(':memory:')]) {
      try {
        const rows = await db.raw('select 1 as one');
        assert.deepEqual(rows, [{ one: 1 }]);
      } finally {
        await db.destroy();
      }
    }
  });

  it('sqlitePragmaForeignKeys turns on foreign key enforcement', async () => {
    const db = createSqliteKnex();
    try {
      await sqlitePragmaForeignKeys(db);
      await db.raw('CREATE TABLE parents (id INTEGER PRIMARY KEY)');
      await db.raw('CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id))');
      await assert.rejects(db('children').insert({ parent_id: 99 }), /FOREIGN KEY constraint failed/);
    } finally {
      await db.destroy();
    }
  });
});
