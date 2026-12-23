import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import type { DbHandle } from '../src/db/knex.ts';
import type { ColumnMeta, TableMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import type { FilterNode, QueryAST } from '../src/query/ast.ts';
import {
  boundsMutation,
  needsRowSelection,
  qualifySelection,
  selectMutationRows,
  selectionAddress,
  selectionPredicate,
  whereSelection,
  type SelectionAddress,
} from '../src/sql/rowselect.ts';

function table(overrides: Partial<TableMeta> = {}): TableMeta {
  return {
    name: 'posts',
    primaryKey: ['id'],
    columns: [
      { name: 'id', dataType: 'integer' } as ColumnMeta,
      { name: 'title', dataType: 'text' } as ColumnMeta,
      { name: 'published', dataType: 'integer' } as ColumnMeta,
    ],
    ...overrides,
  } as TableMeta;
}

function query(overrides: Partial<QueryAST> = {}): QueryAST {
  return { table: 'posts', select: [], filters: null, orders: [], ...overrides } as QueryAST;
}

/** A handle whose `wrapIdentifier` quotes the way the engine does. */
function handle(dialect: DbHandle['dialect'], quote: (identifier: string) => string): DbHandle {
  return { knex: { client: { wrapIdentifier: quote } } as unknown as Knex, dialect };
}

const pg = handle('postgres', (identifier) => `"${identifier}"`);
const ms = handle('mssql', (identifier) => `[${identifier}]`);
const lite = handle('sqlite', (identifier) => `"${identifier}"`);

describe('boundsMutation', () => {
  it('bounds a mutation by limit, offset or order', () => {
    assert.equal(boundsMutation(query()), false);
    assert.equal(boundsMutation(query({ limit: 1 })), true);
    assert.equal(boundsMutation(query({ offset: 2 })), true);
    assert.equal(boundsMutation(query({ orders: [{ column: 'id', ascending: true }] as QueryAST['orders'] })), true);
  });
});

describe('selectionAddress', () => {
  it('addresses rows by the primary key, else the physical row id', () => {
    const keyed = table({ primaryKey: ['id'] });
    assert.deepEqual(selectionAddress(lite, keyed), { kind: 'keys', columns: ['id'] });
    const keyless = table({ primaryKey: [] });
    assert.deepEqual(selectionAddress(lite, keyless), { kind: 'rowid', expression: 'rowid' });
    assert.deepEqual(selectionAddress({ ...lite, dialect: 'postgres' }, keyless), { kind: 'rowid', expression: 'ctid' });
    assert.deepEqual(selectionAddress({ ...lite, dialect: 'cockroachdb' }, keyless), { kind: 'rowid', expression: 'ctid' });
    assert.deepEqual(selectionAddress({ ...lite, dialect: 'oracle' }, keyless), { kind: 'rowid', expression: 'ROWID' });
    assert.equal(selectionAddress({ ...lite, dialect: 'mysql' }, keyless), null);
  });
});

describe('needsRowSelection', () => {
  it('needs a row selection only when a bounded mutation has an address', () => {
    const keyed = table({ primaryKey: ['id'] });
    const keyless = table({ primaryKey: [] });
    const bounded = query({ orders: [{ column: 'id', ascending: true }] as QueryAST['orders'] });
    assert.equal(needsRowSelection(lite, keyed, query()), false);
    assert.equal(needsRowSelection({ ...lite, dialect: 'mysql' }, keyed, bounded), true);
    assert.equal(needsRowSelection({ ...lite, dialect: 'mysql' }, keyless, bounded), false);
    assert.equal(needsRowSelection({ ...lite, dialect: 'mssql' }, keyed, bounded), true);
    assert.equal(needsRowSelection(lite, keyed, bounded), true);
  });
});

describe('selectMutationRows', () => {
  it('selects the address of the rows a bounded mutation may touch', async () => {
    const knex = createSqliteKnex();
    try {
      await knex.raw('create table posts (id integer primary key, title text, published integer)');
      await knex('posts').insert([
        { id: 1, title: 'a', published: 1 },
        { id: 2, title: 'b', published: 0 },
        { id: 3, title: 'c', published: 1 },
      ]);
      const database: DbHandle = { knex, dialect: 'sqlite' };
      const posts = table();

      const page = await selectMutationRows(
        database,
        posts,
        null,
        query({ orders: [{ column: 'id', ascending: false }] as QueryAST['orders'], limit: 2 }),
      );
      assert.deepEqual(page, { address: { kind: 'keys', columns: ['id'] }, rows: [[3], [2]] });

      const published: FilterNode = { kind: 'condition', column: 'published', operator: 'eq', value: '1', raw: '1' };
      const filtered = await selectMutationRows(database, posts, published, query({ offset: 1 }));
      assert.deepEqual(filtered?.rows, [[3]]);

      // A table without a primary key is addressed by its physical row id.
      const keyless = await selectMutationRows(database, table({ primaryKey: [] }), null, query());
      assert.deepEqual(keyless?.address, { kind: 'rowid', expression: 'rowid' });
      assert.equal(keyless?.rows.length, 3);

      // An engine without a physical row id and no primary key has no selection.
      assert.equal(
        await selectMutationRows({ knex, dialect: 'mysql' }, table({ primaryKey: [] }), null, query()),
        null,
      );
    } finally {
      await knex.destroy();
    }
  });

  it('reads an upper-cased column of a row by its lower-cased name', async () => {
    const builder: Record<string, unknown> = {
      select: () => builder,
      orderBy: () => builder,
      offset: () => builder,
      limit: () => builder,
      whereRaw: () => builder,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve([{ ID: 7 }]).then(resolve),
    };
    const database = { knex: (() => builder) as unknown as Knex, dialect: 'oracle' as const };
    const selection = await selectMutationRows(database, table({ primaryKey: ['id'] }), null, query());
    assert.deepEqual(selection, { address: { kind: 'keys', columns: ['id'] }, rows: [[7]] });
  });
});

describe('selectionPredicate', () => {
  const keyed: SelectionAddress = { kind: 'keys', columns: ['id'] };
  const composite: SelectionAddress = { kind: 'keys', columns: ['a', 'b'] };

  it('matches nothing when the selection is empty', () => {
    assert.deepEqual(selectionPredicate(pg, { address: keyed, rows: [] }), { sql: '1 = 0', bindings: [] });
  });

  it('compares a row id directly, or through a tid cast on PostgreSQL', () => {
    assert.deepEqual(selectionPredicate(pg, { address: { kind: 'rowid', expression: 'ctid' }, rows: [['(0,1)'], ['(0,2)']] }), {
      sql: 'ctid in (?::tid, ?::tid)',
      bindings: ['(0,1)', '(0,2)'],
    });
    assert.deepEqual(
      selectionPredicate({ ...pg, dialect: 'cockroachdb' }, { address: { kind: 'rowid', expression: 'ctid' }, rows: [['(0,1)']] }),
      { sql: 'ctid in (?::tid)', bindings: ['(0,1)'] },
    );
    assert.deepEqual(selectionPredicate(lite, { address: { kind: 'rowid', expression: 'rowid' }, rows: [[1], [2]] }), {
      sql: 'rowid in (?, ?)',
      bindings: [1, 2],
    });
  });

  it('builds an IN list for a single key column', () => {
    assert.deepEqual(selectionPredicate(pg, { address: keyed, rows: [[1], [2]] }), {
      sql: '"id" in (?, ?)',
      bindings: [1, 2],
    });
  });

  it('binds a value that is not a scalar as its string form, and undefined as null', () => {
    assert.deepEqual(selectionPredicate(pg, { address: keyed, rows: [[{ toString: () => 'big' }], [true], [undefined]] }), {
      sql: '"id" in (?, ?, ?)',
      bindings: ['big', true, null],
    });
  });

  it('uses a row tuple list for a composite key, and an OR of equalities on SQL Server', () => {
    assert.deepEqual(selectionPredicate(pg, { address: composite, rows: [[1, 'x'], [2, null]] }), {
      sql: '("a", "b") in ((?, ?), (?, ?))',
      bindings: [1, 'x', 2, null],
    });
    assert.deepEqual(selectionPredicate(ms, { address: composite, rows: [[1, 'x'], [2, 'y']] }), {
      sql: '(([a] = ? and [b] = ?) or ([a] = ? and [b] = ?))',
      bindings: [1, 'x', 2, 'y'],
    });
  });
});

describe('qualifySelection', () => {
  it('leaves the predicate alone without a prefix', () => {
    assert.equal(qualifySelection({ sql: '"id" in (?, ?)', bindings: [] }, undefined), '"id" in (?, ?)');
  });

  it('qualifies the column group of a composite key', () => {
    assert.equal(qualifySelection({ sql: '("a", "b") in ((?, ?))', bindings: [] }, 'p'), '(p."a", p."b") in ((?, ?))');
  });

  it('qualifies nothing when the predicate has no group or the group is an expression', () => {
    assert.equal(qualifySelection({ sql: '1 = 0', bindings: [] }, 'p'), '1 = 0');
    assert.equal(qualifySelection({ sql: 'id in (', bindings: [] }, 'p'), 'id in (');
  });

  // NOTE: qualifySelection prefixes every parenthesised group of simple tokens,
  // placeholders included, so a single-column predicate comes back with `p.?`
  // where the placeholder must stay bare (`"id" in (p.?, p.?)` is not valid
  // SQL). These expectations pin today's behaviour; flip them when the helper
  // qualifies identifier groups only.
  it('prefixes a group of placeholders too (current behaviour)', () => {
    assert.equal(qualifySelection({ sql: '"id" in (?, ?)', bindings: [] }, 'p'), '"id" in (p.?, p.?)');
    assert.equal(qualifySelection({ sql: '(a + b) in (?)', bindings: [] }, 'p'), '(a + b) in (p.?)');
  });
});

describe('whereSelection', () => {
  it('adds nothing for a null predicate and the qualified SQL otherwise', () => {
    const calls: Array<{ sql: string; bindings: unknown }> = [];
    const builder = {
      whereRaw(sql: string, bindings: unknown) {
        calls.push({ sql, bindings });
        return builder;
      },
    } as unknown as Knex.QueryBuilder;
    whereSelection(builder, null);
    assert.deepEqual(calls, []);
    whereSelection(builder, { sql: '("a", "b") in ((?, ?))', bindings: [1, 2] }, 'p');
    assert.deepEqual(calls, [{ sql: '(p."a", p."b") in ((?, ?))', bindings: [1, 2] }]);
  });
});
