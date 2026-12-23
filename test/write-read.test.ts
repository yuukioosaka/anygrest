import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertReplaceRequest,
  assertSingular,
  insertLocation,
  representationOf,
  selectsWholeRow,
  singularityError,
  writeResponse,
  type WritePreferences,
} from '../src/sql/write-read.ts';
import { parsePrefer } from '../src/query/parser.ts';
import type { TableMeta } from '../src/db/schema.ts';

function tableOf(over: Partial<TableMeta> = {}): TableMeta {
  return { name: 'users', primaryKey: ['id'], columns: [{ name: 'id' }, { name: 'name' }], ...over } as unknown as TableMeta;
}

function prefs(header: string): WritePreferences {
  return parsePrefer(`prefer=${header}`);
}

const base = {
  returnRepresentation: false,
  returnMinimal: false,
  count: null,
  missing: 'default',
  resolution: null,
} as unknown as WritePreferences;

describe('singularity and representation helpers', () => {
  it('describes the singularity error and throws it for non-singular counts', () => {
    const error = singularityError(3);
    assert.equal(error.status, 406);
    assert.equal(error.code, 'PGRST116');
    assert.equal(error.details, 'The result contains 3 rows');
    const singular = { ...base, acceptSingular: 'singular' } as unknown as WritePreferences;
    assert.throws(() => assertSingular(singular, 3), (thrown: { code: string }) => thrown.code === 'PGRST116');
    assert.throws(() => assertSingular({ ...base, acceptSingular: 'singular-strip' } as unknown as WritePreferences, 0),
      (thrown: { code: string }) => thrown.code === 'PGRST116');
    assert.doesNotThrow(() => assertSingular(singular, 1));
    assert.doesNotThrow(() => assertSingular(base, 0));
  });

  it('reports the representation asked for, including headers-only', () => {
    assert.equal(representationOf(base), 'minimal');
    assert.equal(representationOf({ ...base, returnRepresentation: true }), 'full');
    assert.equal(representationOf({ ...base, returnHeadersOnly: true }), 'headers-only');
  });

  it('decides whether a select asks for the whole row', () => {
    assert.equal(selectsWholeRow(undefined), true);
    assert.equal(selectsWholeRow([]), true);
    assert.equal(selectsWholeRow([{ kind: 'column', column: '*' } as never]), true);
    assert.equal(selectsWholeRow([{ kind: 'column', column: 'id' } as never]), false);
  });
});

describe('writeResponse branches', () => {
  it('replaces with 204 unless a representation is returned, and never sends Content-Range', () => {
    const minimal = writeResponse({
      kind: 'replace',
      table: tableOf(),
      prefer: base,
      outcome: { rows: [{ id: 1 }], count: 1, created: true },
      dialect: 'sqlite',
      search: 'b=2&a=1',
    });
    assert.equal(minimal.status, 204);
    assert.equal(minimal.sendBody, false);
    assert.equal(minimal.contentRange, null);
    assert.equal(minimal.contentLocation, '/users?a=1&b=2');

    const created = writeResponse({
      kind: 'replace',
      table: tableOf(),
      prefer: { ...base, returnRepresentation: true },
      outcome: { rows: [{ id: 1 }], count: 1, created: true },
      dialect: 'sqlite',
    });
    assert.equal(created.status, 201);
    assert.equal(created.contentLocation, '/users');

    const replaced = writeResponse({
      kind: 'replace',
      table: tableOf(),
      prefer: { ...base, returnRepresentation: true },
      outcome: { rows: [{ id: 1 }], count: 1, created: false },
      dialect: 'sqlite',
      search: new URLSearchParams([['x', 'y']]),
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.contentLocation, '/users?x=y');
  });

  it('stars the range of a patch that names no column but still has a count', () => {
    const response = writeResponse({
      kind: 'update',
      table: tableOf(),
      prefer: base,
      wroteColumns: false,
      outcome: { rows: [], count: 4 },
      dialect: 'postgres',
    });
    assert.equal(response.contentRange, '*/4');
  });

  it('sends Content-Range on an insert only when a count was requested', () => {
    const uncounted = writeResponse({
      kind: 'insert',
      table: tableOf(),
      prefer: base,
      outcome: { rows: [], count: null },
      dialect: 'sqlite',
    });
    assert.equal(uncounted.contentRange, '*/*');
    const counted = writeResponse({
      kind: 'insert',
      table: tableOf(),
      prefer: { ...base, count: 'exact' },
      outcome: { rows: [], count: 2 },
      dialect: 'sqlite',
    });
    assert.equal(counted.contentRange, '*/2');
  });

  it('answers 204 for a minimal delete without a body', () => {
    const response = writeResponse({
      kind: 'delete',
      table: tableOf(),
      prefer: base,
      outcome: { rows: [], count: null },
      dialect: 'sqlite',
    });
    assert.equal(response.status, 204);
    assert.equal(response.sendBody, false);
    assert.equal(response.sendContentType, false);
    assert.equal(response.contentRange, '*/*');
  });
});

describe('Location header', () => {
  it('is sent only for a single-row insert with return=headers-only that created a row', () => {
    const response = (over: Record<string, unknown>) => writeResponse({
      kind: 'insert',
      table: tableOf(),
      prefer: { ...base, returnHeadersOnly: true },
      outcome: { rows: [{ id: 7 }], count: null, created: true },
      dialect: 'sqlite',
      ...over,
    }).location;

    assert.equal(response({}), '/users?id=eq.7');
    assert.equal(response({ created: false }), null);
    assert.equal(response({ outcome: { rows: [{ id: 7 }], count: null, created: false } }), null);
    assert.equal(response({ outcome: { rows: [{ id: 7 }], count: null } }), '/users?id=eq.7');
    assert.equal(
      response({ outcome: { rows: [], count: null, created: true, locationRow: { id: 9 } } }),
      '/users?id=eq.9',
    );
    assert.equal(response({ outcome: { rows: [], count: null, created: true } }), null);
    assert.equal(
      response({ outcome: { rows: [{ id: 1 }, { id: 2 }], count: null, created: true, locationRow: { id: 3 } } }),
      '/users?id=eq.3',
    );
  });

  it('renders booleans and dates per dialect, and skips a key the row does not carry', () => {
    const composite = tableOf({ name: 'flags', primaryKey: ['id', 'on', 'at', 'missing'] });
    assert.equal(
      insertLocation(composite, [{ id: 1, on: true, at: new Date('2024-01-02T03:04:05.000Z') }], 'mssql'),
      '/flags?id=eq.1&on=eq.1&at=eq.2024-01-02T03%3A04%3A05.000Z',
    );
    assert.equal(
      insertLocation(composite, [{ id: 1, on: false, at: 'x' }], 'sqlite'),
      '/flags?id=eq.1&on=eq.false&at=eq.x',
    );
    assert.equal(
      insertLocation(composite, [{ id: 1, on: null, at: 'x' }], 'sqlite'),
      '/flags?id=eq.1&on=is.null&at=eq.x',
    );
    assert.equal(insertLocation(composite, [{ id: 1, on: true, at: 'x', missing: null }], 'sqlite'),
      '/flags?id=eq.1&on=eq.true&at=eq.x&missing=is.null');
    assert.equal(insertLocation(tableOf({ primaryKey: [] }), [{ id: 1 }], 'sqlite'), null);
    assert.equal(insertLocation(tableOf(), [{}, {}], 'sqlite'), null);
    assert.equal(insertLocation(tableOf(), [{}], 'sqlite'), null);
  });
});

describe('Preference-Applied header', () => {
  const applied = (over: Record<string, unknown>) => writeResponse({
    kind: 'insert',
    table: tableOf(),
    prefer: base,
    outcome: { rows: [], count: null, created: true },
    dialect: 'sqlite',
    ...over,
  }).preferenceApplied;

  it('echoes missing=, return=minimal, tx= and handling= as asked', () => {
    assert.equal(applied({ kind: 'update', prefer: { ...base, missingPreference: 'default', missing: 'default' } }), 'missing=default');
    assert.equal(applied({ kind: 'delete', prefer: { ...base, missingPreference: 'default', missing: 'default' } }), null);
    assert.equal(applied({ prefer: { ...base, returnMinimal: true } }), 'return=minimal');
    assert.equal(applied({ prefer: { ...base, transaction: 'commit' } }), 'tx=commit');
    assert.equal(applied({ prefer: { ...base, handling: 'strict' } }), 'handling=strict');
    assert.equal(applied({ prefer: base }), null);
  });

  it('names resolution= only when a conflict target exists', () => {
    const prefer = { ...base, resolution: 'merge-duplicates' };
    assert.equal(applied({ prefer }), 'resolution=merge-duplicates');
    assert.equal(applied({ prefer, table: tableOf({ primaryKey: [] }) }), null);
    assert.equal(applied({ prefer, table: tableOf({ primaryKey: [] }), onConflict: ['email'] }), 'resolution=merge-duplicates');
  });
});

describe('assertReplaceRequest extra branches', () => {
  it('rejects limit/offset and a filter tree', () => {
    const meta = tableOf();
    assert.throws(
      () => assertReplaceRequest(meta, { limit: 1, filters: null } as never, [{}]),
      (error: { code: string }) => error.code === 'PGRST114',
    );
    assert.throws(
      () => assertReplaceRequest(meta, {
        filters: { kind: 'logic', operator: 'or', negated: false, children: [] },
      } as never, [{}]),
      (error: { code: string }) => error.code === 'PGRST105',
    );
    assert.throws(
      () => assertReplaceRequest(meta, { filters: null } as never, [{}]),
      (error: { code: string }) => error.code === 'PGRST105',
    );
  });

  it('accepts a flat AND of primary-key equalities and skips keys absent from the payload', () => {
    const meta = tableOf({ primaryKey: ['a', 'b'] });
    const filters = {
      kind: 'logic',
      operator: 'and',
      negated: false,
      children: [
        { kind: 'condition', column: 'a', operator: 'eq', value: '1', raw: '1' },
        { kind: 'condition', column: 'b', operator: 'eq', value: 'x', raw: 'x' },
      ],
    };
    assert.doesNotThrow(() => assertReplaceRequest(meta, { filters } as never, [{ a: 1 }]));
    assert.doesNotThrow(() => assertReplaceRequest(meta, { filters } as never, []));
  });

  it('rejects a payload value that does not match the URL primary key', () => {
    const meta = tableOf({ primaryKey: ['a', 'b'] });
    const filters = {
      kind: 'logic',
      operator: 'and',
      negated: false,
      children: [
        { kind: 'condition', column: 'a', operator: 'eq', value: '1', raw: '1' },
        { kind: 'condition', column: 'b', operator: 'eq', value: 'x', raw: 'x' },
      ],
    };
    assert.throws(
      () => assertReplaceRequest(meta, { filters } as never, [{ a: 2 }]),
      (error: { code: string }) => error.code === 'PGRST115',
    );
  });
});