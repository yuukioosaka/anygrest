import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { writeResponse, assertReplaceRequest } from '../src/sql/write-read.ts';
import { upsertTargets } from '../src/sql/write.ts';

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

  it('pages an update over the rows it wrote, over the total it counted (U1)', () => {
    // `Response.hs:130-131`: `contentRangeH 0 (rsQueryTotal-1)`, where the
    // total is `shouldCount`'s -- absent without `count=`, so `0-0/*` for the
    // one row written and `0-1/*` for two (`UpdateSpec.hs:82,117,136`); empty
    // when nothing matched (`UpdateSpec.hs:174`).
    const range = (count: number | null, over: Partial<Record<string, unknown>> = {}) => writeResponse({
      kind: 'update',
      table,
      prefer: prefer(over),
      outcome: { rows: [], count },
      dialect: 'postgres',
    }).contentRange;
    assert.equal(range(1), '0-0/*');
    assert.equal(range(2), '0-1/*');
    assert.equal(range(0), '*/*');
    assert.equal(range(null), '*/*');
    assert.equal(range(1, { count: 'exact' }), '0-0/1');
    assert.equal(range(3, { count: 'exact' }), '0-2/3');
    assert.equal(range(0, { count: 'exact' }), '*/0');
  });

  it('stars the range of a patch that names no column (U2)', () => {
    const response = writeResponse({
      kind: 'update',
      table,
      prefer: prefer(),
      wroteColumns: false,
      outcome: { rows: [], count: null },
      dialect: 'postgres',
    });
    assert.equal(response.contentRange, '*/*');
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

  it('rejects every non-eq filter of a PUT with PGRST105 instead of resolving it', () => {
    const meta = { name: 'users', primaryKey: ['id'], columns: [] } as never;
    // `Plan.hs:1104-1133` validates the shape of the filters before they are
    // resolved, so an unknown operator or column is a 405, never a 42703/204.
    for (const filters of [
      { kind: 'condition', column: 'id', operator: 'not.eq', value: 'Java', raw: 'Java' },
      { kind: 'condition', column: 'id', operator: 'in', value: ['Go'], raw: '(Go)' },
      { kind: 'condition', column: 'nope', operator: 'not.eq', value: '1', raw: '1' },
    ]) {
      assert.throws(
        () => assertReplaceRequest(meta, { filters } as never, [{}]),
        (error: { code: string; status: number }) => error.code === 'PGRST105' && error.status === 405,
        JSON.stringify(filters),
      );
    }
  });

  it('accepts a PUT whose filters are only the primary key equality, and checks the payload agrees', () => {
    const meta = { name: 'users', primaryKey: ['id'], columns: [] } as never;
    const filters = { kind: 'condition', column: 'id', operator: 'eq', value: '3', raw: '3' };
    assert.doesNotThrow(() => assertReplaceRequest(meta, { filters } as never, [{ id: 3 }]));
    assert.throws(
      () => assertReplaceRequest(meta, { filters } as never, [{ id: 4 }]),
      (error: { code: string; status: number }) => error.code === 'PGRST115' && error.status === 400,
    );
  });

  it('matches the key filter against a folded catalogue spelling (Oracle, SQL Server)', () => {
    // Oracle reports the key as `NAME` while the request writes `?name=eq.Go`.
    const meta = { name: 'tiobe_pls', primaryKey: ['NAME'], columns: [{ name: 'NAME' }, { name: 'RANK' }] } as never;
    const filters = { kind: 'condition', column: 'name', operator: 'eq', value: 'Go', raw: 'Go' };
    const payload = [{ name: 'Go', rank: 19 }];
    assert.doesNotThrow(() => assertReplaceRequest(meta, { filters } as never, payload, true));
    // Without folding the same filter stays a 405 (`PGRST105`).
    assert.throws(
      () => assertReplaceRequest(meta, { filters } as never, payload),
      (error: { code: string; status: number }) => error.code === 'PGRST105' && error.status === 405,
    );
    // A payload that disagrees with the URL is still PGRST115 under folding.
    assert.throws(
      () => assertReplaceRequest(meta, { filters } as never, [{ name: 'Rust', rank: 19 }], true),
      (error: { code: string; status: number }) => error.code === 'PGRST115' && error.status === 400,
    );
  });
});

describe('upsert conflict target resolution', () => {
  // Oracle reports every unquoted name upper-case, so a request's
  // `?on_conflict=id` has to find the catalogue's `ID` or the write answers
  // 42703 for a column that plainly exists.
  const table = {
    name: 'posts',
    primaryKey: ['ID'],
    columns: [{ name: 'ID' }, { name: 'OWNER' }, { name: 'TITLE' }],
  } as never;
  const db = (dialect: string) => ({ dialect }) as never;

  it('finds an upper-case Oracle column from the request spelling', () => {
    assert.deepEqual(upsertTargets(db('oracle'), table, ['id'], ['id', 'title']), ['ID']);
  });

  it('keeps the exact match on a case-sensitive engine', () => {
    const lower = { name: 'posts', primaryKey: ['id'], columns: [{ name: 'id' }, { name: 'title' }] } as never;
    assert.deepEqual(upsertTargets(db('postgres'), lower, ['id'], ['id', 'title']), ['id']);
    // PostgreSQL has no `ID` for a `?on_conflict=ID` request.
    assert.throws(() => upsertTargets(db('postgres'), lower, ['ID'], ['id']), /does not exist/);
  });

  it('rejects a column the table really lacks', () => {
    assert.throws(() => upsertTargets(db('oracle'), table, ['nope'], ['id']), /does not exist/);
  });
});
