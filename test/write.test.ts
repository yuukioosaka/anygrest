import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { writeResponse, assertReplaceRequest } from '../src/sql/write-read.ts';

describe('write response decisions', () => {
  const table = { name: 'users', primaryKey: ['id'], columns: [] } as never;
  const prefer = (over: Partial<Record<string, unknown>> = {}) => ({
    returnRepresentation: false,
    returnMinimal: false,
    count: null,
    missing: 'default',
    resolution: null,
    ...over,
  }) as never;

  it('answers 201 with Location and return=headers-only, never return=* (P1)', () => {
    const response = writeResponse({
      kind: 'insert',
      table,
      prefer: prefer({ returnHeadersOnly: true }),
      outcome: { rows: [{ id: 7 }], count: null, created: true },
      dialect: 'sqlite',
    });
    assert.equal(response.status, 201);
    assert.equal(response.location, '/users?id=eq.7');
    assert.equal(response.preferenceApplied, 'return=headers-only');
    assert.equal(response.sendBody, false);
  });

  it('answers 204 for headers-only on a PATCH and a DELETE (P1)', () => {
    for (const kind of ['update', 'delete'] as const) {
      const response = writeResponse({
        kind,
        table,
        prefer: prefer({ returnHeadersOnly: true }),
        outcome: { rows: [{ id: 1 }], count: null },
        dialect: 'sqlite',
      });
      assert.equal(response.status, 204);
      assert.equal(response.location, null);
    }
  });

  it('answers 200 with the written row and a star range on a merge-duplicates update (P4)', () => {
    const response = writeResponse({
      kind: 'insert',
      table,
      prefer: prefer({ resolution: 'merge-duplicates', returnRepresentation: true, count: 'exact' }),
      onConflict: ['id'],
      outcome: { rows: [{ id: 1, name: 'After' }], count: 1, created: false },
      dialect: 'sqlite',
    });
    assert.equal(response.status, 200);
    assert.equal(response.contentRange, '*/1');
    assert.equal(response.preferenceApplied, 'resolution=merge-duplicates, return=representation, count=exact');
  });

  it('names every primary key column in the Location, URL-encoded (W4)', () => {
    const composite = { name: 'pairs', primaryKey: ['a', 'b'], columns: [] } as never;
    const response = writeResponse({
      kind: 'insert',
      table: composite,
      prefer: prefer({ returnHeadersOnly: true }),
      outcome: { rows: [{ a: 1, b: 'x y' }], count: null, created: true },
      dialect: 'sqlite',
    });
    assert.equal(response.location, '/pairs?a=eq.1&b=eq.x%20y');
  });

  it('rejects a PUT whose filters are not all and only the primary key (W3)', () => {
    const meta = { name: 'users', primaryKey: ['id'], columns: [] } as never;
    assert.throws(
      () => assertReplaceRequest(meta, { filters: { kind: 'condition', column: 'email', operator: 'eq', value: 'a', raw: 'a' } } as never, [{}]),
      (error: { code: string; status: number }) => error.code === 'PGRST105' && error.status === 405,
    );
  });
});
