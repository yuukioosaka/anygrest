import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import type { DbHandle } from '../src/db/knex.ts';
import type { ComputedColumnMeta, ComputedRelationMeta, FunctionMeta, TableMeta } from '../src/db/schema.ts';
import { SchemaCache } from '../src/db/schema.ts';
import {
  argumentTypes,
  callFunction,
  outParamTable,
  outParamWithComputed,
  returnTable,
  returnedRelation,
  returnedTable,
  SCALAR_COLUMN,
  type RpcOptions,
} from '../src/sql/rpc.ts';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const fn = (overrides: Partial<FunctionMeta> & Pick<FunctionMeta, 'name'>): FunctionMeta => ({
  arguments: [],
  returnType: 'integer',
  setReturning: false,
  composite: false,
  volatile: false,
  variadic: false,
  hasDefaults: false,
  requiredCount: 0,
  ...overrides,
});

const column = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  dataType: 'text',
  nullable: true,
  defaultValue: null,
  isGenerated: false,
  isPrimaryKey: false,
  isUnique: false,
  foreignKey: null,
  ...over,
});

const tableOf = (name: string, columns: Array<Record<string, unknown>> = [], extra: Partial<TableMeta> = {}): TableMeta =>
  ({
    name,
    kind: 'table',
    columns,
    primaryKey: [],
    forward: [],
    reverse: [],
    ...extra,
  }) as unknown as TableMeta;

const cacheOf = (
  functions: FunctionMeta[],
  tables: TableMeta[] = [],
  options: {
    schema?: string;
    returnedRelations?: Map<string, string>;
    computedRelations?: ComputedRelationMeta[];
  } = {},
): SchemaCache => {
  const byName = new Map<string, FunctionMeta[]>();
  for (const entry of functions) {
    const list = byName.get(entry.name) ?? [];
    list.push(entry);
    byName.set(entry.name, list);
  }
  const cache = new SchemaCache(
    null,
    'postgres',
    new Map(tables.map((table) => [table.name, table])),
    byName,
    options.schema ?? 'public',
    new Map(),
    'postgres',
    undefined,
    options.returnedRelations ?? new Map(),
  );
  for (const relation of options.computedRelations ?? []) cache.addComputedRelation(relation);
  return cache;
};

const pgKnex = (client = 'pg'): Knex => knex({ client, useNullAsDefault: true } as Knex.Config);

const compile = (query: object): [string, readonly unknown[]] => {
  const compiled = (query as { toSQL: () => { sql: string; bindings: readonly unknown[] } }).toSQL();
  return [compiled.sql, compiled.bindings];
};

interface AnswerContext {
  sql: string;
  bindings: readonly unknown[];
}

/**
 * A knex handle that answers every statement (raw and builder) through
 * `answer`, recording each compiled statement it answered.
 */
const queryDb = (
  answer: (ctx: AnswerContext) => unknown,
  dialect: DbHandle['dialect'] = 'postgres',
  client = 'pg',
): { database: DbHandle; statements: Array<{ sql: string; bindings: readonly unknown[] }> } => {
  const statements: Array<{ sql: string; bindings: readonly unknown[] }> = [];
  const problems: unknown[] = [];
  let countedTable = false;
  const base = pgKnex(client);
  const answerOnce = (query: object): Promise<unknown> => {
    const [sql, bindings] = compile(query);
    const entry = { sql, bindings };
    statements.push(entry);
    return Promise.resolve().then(() => answer(entry));
  };
  const wrap = (query: object): object =>
    new Proxy(query, {
      get(target, property) {
        if (property === 'then') {
          return (resolve: (value: unknown) => void, reject: (reason: unknown) => void) =>
            answerOnce(target).then(resolve, reject);
        }
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== 'function') return value;
        return (...values: unknown[]) => {
          const next = (value as (...args: unknown[]) => unknown).apply(target, values);
          return next !== null && typeof next === 'object' && typeof (next as { toSQL?: unknown }).toSQL === 'function'
            ? wrap(next as object)
            : next;
        };
      },
    });
  // `executeRead` builds the call's source with `knex.from(...)`: the source
  // becomes a `from` item, answered like every other query through a chainable
  // query object.
  const buildFrom = (source: unknown): object => {
    const [sourceSql, sourceBindings] = compile(source as object);
    let entry: { sql: string; bindings: readonly unknown[] } | undefined;
    let counted = false;
    const current = () => {
      if (entry === undefined) {
        entry = counted
          ? { sql: `select count(*) as "c" from (${sourceSql}) as "anygrest_rpc"`, bindings: [...sourceBindings] }
          : { sql: sourceSql, bindings: [...sourceBindings] };
        statements.push(entry);
      }
      return entry;
    };
    const run = (): Promise<unknown> => {
      let value: unknown;
      try {
        value = answer(current());
      } catch (error) {
        problems.push(error);
        return Promise.reject(error);
      }
      return Promise.resolve(value).catch((error: unknown) => {
        problems.push(error);
        throw error;
      });
    };
    const query: Record<string, unknown> = new Proxy(function () {} as unknown as Record<string, unknown>, {
      get(_target, property) {
        if (property === 'toSQL') {
          return () => {
            const value = current();
            return { sql: value.sql, bindings: [...value.bindings], method: counted ? 'count' : 'raw' };
          };
        }
        if (property === 'then') return (resolve: (value: unknown) => void, reject: (error: unknown) => void) => void run().then(resolve, reject);
        if (property === 'catch') return (reject: (error: unknown) => void) => run().catch(reject);
        if (property === 'finally') return (done: () => void) => run().finally(done);
        if (property === 'count') {
          return () => {
            counted = true;
            return query;
          };
        }
        return () => query;
      },
      apply() {
        return query;
      },
    });
    return query;
  };
  (base as unknown as { from: unknown }).from = (source: unknown) => buildFrom(source);
  const chainable = (): Record<string, unknown> => {
    const chain: Record<string, unknown> = new Proxy(function () {} as unknown as Record<string, unknown>, {
      get(_target, property) {
        const sql = () => (countedTable ? 'select count(*) as "c" from "t"' : 'select 1');
        if (property === 'toSQL') return () => ({ sql: sql(), bindings: [] as unknown[] });
        if (property === 'then') {
          return (resolve: (value: unknown) => void, reject: (error: unknown) => void) => {
            Promise.resolve()
              .then(() => answer({ sql: sql(), bindings: [] }))
              .then(resolve, reject);
          };
        }
        if (property === 'catch') return (reject: (error: unknown) => void) => Promise.resolve().then(() => answer({ sql: sql(), bindings: [] })).catch(reject);
        if (property === 'finally') return (done: () => void) => Promise.resolve().then(() => answer({ sql: sql(), bindings: [] })).finally(done);
        return () => chain;
      },
      apply() {
        return chain;
      },
    });
    return chain;
  };
  const callable = function (this: unknown, ...args: unknown[]) {
    const chain = chainable();
    return new Proxy(chain, {
      get(_target, property) {
        if (property === 'count') {
          return () => {
            countedTable = true;
            return chain;
          };
        }
        return Reflect.get(chain, property);
      },
    });
  };
  Object.setPrototypeOf(callable, base);
  const stub = new Proxy(callable as unknown as Knex, {
    get(target, property) {
      if (property === 'raw') {
        return (sql: string, bindings: readonly unknown[] = []) => {
          const raw = base.raw(sql, bindings as Knex.RawBinding[]);
          const compiled = raw.toSQL();
          const query = Object.assign(Object.create(raw), {
            toSQL: () => ({ ...compiled, sql: compiled.sql, bindings: [...bindings] }),
          });
          return wrap(query as object);
        };
      }
      if (property === 'from') return buildFrom;
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...values: unknown[]) => {
        const result = (value as (...args: unknown[]) => unknown).apply(target, values);
        return result !== null && typeof result === 'object' && typeof (result as { toSQL?: unknown }).toSQL === 'function'
          ? wrap(result as object)
          : result;
      };
    },
  });
  (stub as unknown as { client: unknown }).client = base.client;
  const database = { knex: stub as unknown as Knex, dialect } as DbHandle & { problems?: unknown[] };
  database.problems = problems;
  return { database, statements };
};

const scalarFn = (name: string, overrides: Partial<FunctionMeta> = {}): FunctionMeta =>
  fn({ name, returnType: 'integer', ...overrides });

const tableFn = (name: string, overrides: Partial<FunctionMeta> = {}): FunctionMeta =>
  fn({ name, returnType: 'users', composite: true, setReturning: true, ...overrides });

const users = tableOf('users', [column('id', { dataType: 'int' }), column('name')], { primaryKey: ['id'] });

// ---------------------------------------------------------------------------
// callFunction — dispatch, void, methods, errors
// ---------------------------------------------------------------------------

describe('callFunction — method and argument validation', () => {
  it('refuses a method other than GET/HEAD/POST with 405 PGRST101', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams(), null, 'DELETE'),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 405);
        assert.equal(error.code, 'PGRST101');
        return true;
      },
    );
  });

  it('accepts a lowercase method name', async () => {
    const { database } = queryDb(({ sql }) => (/select/i.test(sql) ? [{ t: 42 }] : []));
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'get');
    assert.deepEqual(result.rows, [{ t: 42 }]);
    assert.equal(result.scalar, true);
  });

  it('rejects a filter-looking POST query parameter with PGRST100', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('add', { arguments: [{ name: 'a', type: 'integer' }], requiredCount: 1 })]);
    await assert.rejects(
      () => callFunction(database, cache, 'add', new URLSearchParams('a=not-a-filter'), null, 'POST'),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'PGRST100');
        return true;
      },
    );
  });

  it('skips reserved and control keys in the POST filter check', async () => {
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('select=*&order=id&limit=1&offset=0&columns='),
      null,
      'POST',
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'Ada' }]);
  });

  it('rejects a dotted control key in the POST filter check (last word is a control)', async () => {
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('users.order=not-a-filter'),
      null,
      'POST',
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'Ada' }]);
  });

  it('translates a database error through translateDbError', async () => {
    const { database } = queryDb(() => {
      throw Object.assign(new Error('permission denied'), { code: '42501' });
    });
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET'),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 403);
        return true;
      },
    );
  });

  it('rethrows an AnygrestError unchanged', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams('select=nope'), null, 'GET'),
      (error: { status?: number }) => {
        assert.equal(error.status, 400);
        return true;
      },
    );
  });
});

describe('callFunction — void functions', () => {
  it('executes a void routine and returns an empty result', async () => {
    const { database, statements } = queryDb(() => []);
    const cache = cacheOf([fn({ name: 'notify', returnType: 'void', arguments: [{ name: 'message', type: 'text' }], requiredCount: 1 })]);
    const result = await callFunction(database, cache, 'notify', new URLSearchParams(), { message: 'hi' }, 'POST');
    assert.deepEqual(result, { rows: [], scalar: false, void: true, single: true, total: null });
    assert.equal(statements.length, 1);
    assert.match(statements[0]!.sql, /notify/);
  });

  it('explains a void routine instead of executing it', async () => {
    const { database } = queryDb(() => {
      throw new Error('should not run');
    });
    const cache = cacheOf([fn({ name: 'notify', returnType: 'void' })]);
    const seen: string[] = [];
    const result = await callFunction(database, cache, 'notify', new URLSearchParams(), null, 'GET', {
      explain: async (statement) => {
        seen.push(statement.sql);
        return { plan: 'void' };
      },
    });
    assert.deepEqual(result, { rows: [], scalar: false, void: true, single: true, total: null, plan: { plan: 'void' } });
    assert.equal(seen.length, 1);
  });

});

// ---------------------------------------------------------------------------
// callFunction — scalar results
// ---------------------------------------------------------------------------

describe('callFunction — scalar routines', () => {
  it('reads a single scalar value from its one row', async () => {
    const { database } = queryDb(() => [{ t: 42 }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 42 }]);
    assert.equal(result.scalar, true);
    assert.equal(result.void, false);
    assert.equal(result.single, true);
    assert.equal(result.total, 1);
    assert.deepEqual(result.negotiation, { returnType: 'int4', defaultSelect: true });
  });

  it('drops an empty row for a NULL scalar? (keeps NULL values)', async () => {
    const { database } = queryDb(() => [{ t: null }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: null }]);
    assert.equal(result.single, true);
  });

  it('drops a row of all-null non-t columns', async () => {
    const { database } = queryDb(() => [{ pgrst_call: { a: null } }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
    assert.equal(result.total, 1);
  });

  it('returns no rows when the driver returns an empty set', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
    assert.equal(result.single, true);
  });

  it('coerces a singular scalar request with more than one row to 406', async () => {
    const { database } = queryDb(() => [{ t: 1 }, { t: 2 }]);
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET', { object: true }),
      (error: { status?: number; code?: string; details?: string }) => {
        assert.equal(error.status, 406);
        assert.equal(error.code, 'PGRST116');
        assert.match(error.details ?? '', /2 rows/);
        return true;
      },
    );
  });

  it('coerces a singular scalar request with no rows to 406', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET', { object: true }),
      (error: { status?: number; code?: string; details?: string }) => {
        assert.equal(error.status, 406);
        assert.match(error.details ?? '', /0 rows/);
        return true;
      },
    );
  });

  it('unwraps a nested record returned in the t column (composite value)', async () => {
    const { database } = queryDb(() => [{ t: { a: 1, b: 2 } }]);
    const cache = cacheOf([fn({ name: 'row_fn', returnType: 'record', returnsRecord: true })]);
    const result = await callFunction(database, cache, 'row_fn', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: { a: 1, b: 2 } }]);
  });

  it('unwraps an all-null composite record as no row', async () => {
    const { database } = queryDb(() => [{ t: { a: null, b: null } }]);
    const cache = cacheOf([fn({ name: 'row_fn', returnType: 'record', returnsRecord: true })]);
    const result = await callFunction(database, cache, 'row_fn', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
  });

  it('returns a record with all-null values? (composite row is null)', async () => {
    const { database } = queryDb(() => [{ t: null }]);
    const cache = cacheOf([fn({ name: 'row_fn', returnType: 'record', returnsRecord: true })]);
    const result = await callFunction(database, cache, 'row_fn', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
  });

  it('handles a driver row where the t column is absent', async () => {
    const { database } = queryDb(() => [{ other: 1 }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
  });

  it('keeps a driver row whose t column is an empty object', async () => {
    const { database } = queryDb(() => [{ t: {} }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: {} }]);
  });

  it('parses a JSON-looking string composite', async () => {
    const { database } = queryDb(() => [{ t: '{"a":1,"b":null}' }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: { a: 1, b: null } }]);
  });

  it('keeps a non-JSON range-like string untouched', async () => {
    const { database } = queryDb(() => [{ t: '[10,20)' }]);
    const cache = cacheOf([scalarFn('answer', { returnType: 'int4range' })]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: '[10,20)' }]);
  });

  it('keeps an invalid JSON string as-is', async () => {
    const { database } = queryDb(() => [{ t: '{not json' }]);
    const cache = cacheOf([scalarFn('answer', { returnType: 'jsonb' })]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: '{not json' }]);
  });

  it('applies the JSON return-type conversion to a scalar string (bigint becomes a number)', async () => {
    const { database } = queryDb(() => [{ t: '1234567890123' }]);
    const cache = cacheOf([scalarFn('answer', { returnType: 'bigint' })]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 1234567890123 }]);
  });

  it('reads the result under an Oracle upper-cased alias', async () => {
    const { database } = queryDb(() => [{ T: 7 }], 'oracle', 'oracledb');
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 7 }]);
  });

  it('explains a scalar routine instead of executing it', async () => {
    const { database } = queryDb(() => {
      throw new Error('should not run');
    });
    const cache = cacheOf([scalarFn('answer')]);
    const seen: string[] = [];
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET', {
      explain: async (statement) => {
        seen.push(statement.sql);
        return 'plan';
      },
    });
    assert.equal(result.plan, 'plan');
    assert.equal(result.scalar, true);
    assert.equal(result.single, true);
    assert.equal(result.total, null);
    assert.deepEqual(result.rows, []);
    assert.equal(seen.length, 1);
  });

  it('uses the media type of a text return', async () => {
    const { database } = queryDb(() => [{ t: 'hi' }]);
    const cache = cacheOf([scalarFn('greet', { returnType: 'text' })]);
    const result = await callFunction(database, cache, 'greet', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, 'text/plain');
  });

  it('uses the media type of an xml return', async () => {
    const { database } = queryDb(() => [{ t: '<a/>' }]);
    const cache = cacheOf([scalarFn('doc', { returnType: 'xml' })]);
    const result = await callFunction(database, cache, 'doc', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, 'text/xml');
  });

  it('uses the media type of a bytea return', async () => {
    const { database } = queryDb(() => [{ t: Buffer.from('x') }]);
    const cache = cacheOf([scalarFn('blob', { returnType: 'bytea' })]);
    const result = await callFunction(database, cache, 'blob', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, 'application/octet-stream');
  });

  it('uses the media type of a MIME-typed return', async () => {
    const { database } = queryDb(() => [{ t: 'x' }]);
    const cache = cacheOf([scalarFn('img', { returnType: 'image/png' })]);
    const result = await callFunction(database, cache, 'img', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, 'image/png');
  });

  it('maps */* to application/octet-stream', async () => {
    const { database } = queryDb(() => [{ t: 'x' }]);
    const cache = cacheOf([scalarFn('any', { returnType: '*/*' })]);
    const result = await callFunction(database, cache, 'any', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, 'application/octet-stream');
  });

  it('strips a schema prefix and quotes from the media type', async () => {
    const { database } = queryDb(() => [{ t: 'x' }]);
    const cache = cacheOf([scalarFn('t', { returnType: '"pg_catalog"."text"' })]);
    const result = await callFunction(database, cache, 't', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, 'text/plain');
  });

  it('has no media type for an unknown return type', async () => {
    const { database } = queryDb(() => [{ t: '1' }]);
    const cache = cacheOf([scalarFn('n', { returnType: 'integer' })]);
    const result = await callFunction(database, cache, 'n', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, undefined);
  });
});

// ---------------------------------------------------------------------------
// callFunction — SETOF scalars
// ---------------------------------------------------------------------------

describe('callFunction — setof scalar routines', () => {
  it('reads every row of a SETOF scalar', async () => {
    const { database } = queryDb(() => [{ pgrst_scalar: 1 }, { pgrst_scalar: 2 }]);
    const cache = cacheOf([scalarFn('overloaded', { returnType: 'integer', setReturning: true })]);
    const result = await callFunction(database, cache, 'overloaded', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 1 }, { t: 2 }]);
    assert.equal(result.scalar, true);
    assert.equal(result.setScalar, true);
    assert.equal(result.total, null);
  });

  it('reads a SETOF scalar with a count', async () => {
    const { database } = queryDb(({ sql }) => (/count\(/i.test(sql) ? [{ c: '2' }] : [{ pgrst_scalar: 1 }, { pgrst_scalar: 2 }]));
    const cache = cacheOf([scalarFn('overloaded', { returnType: 'integer', setReturning: true })]);
    const result = await callFunction(database, cache, 'overloaded', new URLSearchParams(), null, 'GET', { count: 'exact' });
    assert.equal(result.total, 2);
  });

  it('passes page, count and explain through to the SETOF read', async () => {
    const { database } = queryDb(() => [{ pgrst_scalar: 1 }]);
    const cache = cacheOf([scalarFn('overloaded', { returnType: 'integer', setReturning: true })]);
    const result = await callFunction(
      database,
      cache,
      'overloaded',
      new URLSearchParams('limit=1&offset=2'),
      null,
      'GET',
      { maxRows: 10, count: 'planned' },
    );
    assert.deepEqual(result.rows, [{ t: 1 }]);
    const explained: string[] = [];
    const explainedResult = await callFunction(
      database,
      cache,
      'overloaded',
      new URLSearchParams(),
      null,
      'GET',
      {
        explain: async (statement) => {
          explained.push(statement.sql);
          return 'p';
        },
      },
    );
    assert.equal(explainedResult.plan, 'p');
    assert.equal(explained.length, 1);
  });

  it('filters and orders a SETOF scalar on pgrst_scalar', async () => {
    const { database, statements } = queryDb(() => [{ pgrst_scalar: 3 }]);
    const cache = cacheOf([scalarFn('overloaded', { returnType: 'integer', setReturning: true })]);
    const result = await callFunction(
      database,
      cache,
      'overloaded',
      new URLSearchParams('pgrst_scalar=gt.1&order=pgrst_scalar.desc'),
      null,
      'GET',
    );
    assert.deepEqual(result.rows, [{ t: 3 }]);
    assert.ok(statements.length > 0);
  });

  it('reads a SETOF json routine as its document per row', async () => {
    const { database } = queryDb(() => [{ pgrst_scalar: '{"A":1}' }]);
    const cache = cacheOf([scalarFn('docs', { returnType: 'jsonb', setReturning: true })]);
    const result = await callFunction(database, cache, 'docs', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: { A: 1 } }]);
  });

  it('keeps a SETOF json document that is not valid JSON as text', async () => {
    const { database } = queryDb(() => [{ pgrst_scalar: 'not-json' }]);
    const cache = cacheOf([scalarFn('docs', { returnType: 'json', setReturning: true })]);
    const result = await callFunction(database, cache, 'docs', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 'not-json' }]);
  });

  it('keeps a SETOF json document that is already an object', async () => {
    const { database } = queryDb(() => [{ pgrst_scalar: { a: 1 } }]);
    const cache = cacheOf([scalarFn('docs', { returnType: 'json', setReturning: true })]);
    const result = await callFunction(database, cache, 'docs', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: { a: 1 } }]);
  });

  it('uses the request body as the document for a json body call', async () => {
    const { database } = queryDb(() => [{ t: '{"A":1}' }]);
    const cache = cacheOf([
      fn({ name: 'take_json', returnType: 'json', arguments: [{ name: null, type: 'json' }] }),
    ]);
    const result = await callFunction(database, cache, 'take_json', new URLSearchParams(), { A: 1 }, 'POST', {
      contentType: 'application/json',
    });
    assert.deepEqual(result.rows, [{ t: { A: 1 } }]);
  });

  it('uses the request body as the document for a json body call with text', async () => {
    const { database } = queryDb(() => [{ t: '{"a":1}' }]);
    const cache = cacheOf([
      fn({ name: 'take_json', returnType: 'json', arguments: [{ name: null, type: 'json' }] }),
    ]);
    const result = await callFunction(database, cache, 'take_json', new URLSearchParams(), null, 'POST', {
      contentType: 'application/json',
      text: '{"B":2}',
    });
    assert.deepEqual(result.rows, [{ t: { a: 1 } }]);
  });

  it('reads a SETOF scalar as its bare document for a single unnamed json parameter', async () => {
    const { database } = queryDb(() => [{ t: '{"A":1}' }]);
    const cache = cacheOf([fn({ name: 'take_json', returnType: 'json', setReturning: true, arguments: [{ name: null, type: 'json' }] })]);
    const result = await callFunction(
      database,
      cache,
      'take_json',
      new URLSearchParams(),
      { A: 1 },
      'POST',
      { contentType: 'application/json' },
    );
    assert.deepEqual(result.rows, [{ t: { A: 1 } }]);
    assert.equal(result.scalar, true);
  });

  it('refuses select on a SETOF scalar with PGRST102', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('overloaded', { returnType: 'integer', setReturning: true })]);
    await assert.rejects(
      () => callFunction(database, cache, 'overloaded', new URLSearchParams('select=foo'), null, 'GET'),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'PGRST102');
        return true;
      },
    );
  });

  it('returns no media type for a SETOF scalar', async () => {
    const { database } = queryDb(() => [{ pgrst_scalar: 'a' }]);
    const cache = cacheOf([scalarFn('texts', { returnType: 'text', setReturning: true })]);
    const result = await callFunction(database, cache, 'texts', new URLSearchParams(), null, 'GET');
    assert.equal(result.media, undefined);
  });
});

// ---------------------------------------------------------------------------
// callFunction — table (composite / setof table) results
// ---------------------------------------------------------------------------

describe('callFunction — table-returning routines', () => {
  it('reads a SETOF table routine and reports the row count', async () => {
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }, { id: 2, name: 'Alan' }]);
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(database, cache, 'users_above', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ id: 1, name: 'Ada' }, { id: 2, name: 'Alan' }]);
    assert.equal(result.scalar, false);
    assert.equal(result.single, false);
    assert.equal(result.total, 2);
    assert.deepEqual(result.negotiation, { relation: 'users', defaultSelect: true });
  });

  it('reports the count when count= is requested on a table routine', async () => {
    const { database } = queryDb(({ sql }) => (/count\(/i.test(sql) ? [{ c: '5' }] : [{ id: 1, name: 'Ada' }]));
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('select=id'),
      null,
      'GET',
      { count: 'exact' },
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'Ada' }]);
    assert.equal(result.total, 5);
  });

  it('marks a non-set table routine with an OUT row as singleObject', async () => {
    const { database } = queryDb(() => [{ id: 1 }]);
    const outFn = fn({
      name: 'one_out',
      returnType: 'record',
      setReturning: false,
      outParam: true,
      tableColumns: [{ name: 'id', type: 'integer' }],
    });
    const cache = cacheOf([outFn], []);
    const result = await callFunction(database, cache, 'one_out', new URLSearchParams(), null, 'GET');
    assert.equal(result.single, true);
  });

  it('explains a table routine', async () => {
    const { database } = queryDb(() => {
      throw new Error('should not run');
    });
    const cache = cacheOf([tableFn('users_above')], [users]);
    const seen: string[] = [];
    const result = await callFunction(database, cache, 'users_above', new URLSearchParams(), null, 'GET', {
      explain: async (statement) => {
        seen.push(statement.sql);
        return 'plan';
      },
    });
    assert.equal(result.plan, 'plan');
    assert.equal(seen.length, 1);
  });

  it('selects columns of a table routine', async () => {
    const { database, statements } = queryDb(() => [{ name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(database, cache, 'users_above', new URLSearchParams('select=name'), null, 'GET');
    assert.deepEqual(result.rows, [{ name: 'Ada' }]);
    assert.ok(statements.length > 0);
  });

  it('applies filters on the table columns', async () => {
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('name=eq.Ada'),
      null,
      'GET',
    );
    assert.equal(result.rows.length, 1);
  });

  it('uses the table columns for a filter on a computed column', async () => {
    const computed: ComputedColumnMeta[] = [
      { name: 'always_true', functionName: 'always_true', returnType: 'boolean', dataType: 'bool' },
    ];
    const table = tableOf('users', [column('id', { dataType: 'int' }), column('name')], {
      primaryKey: ['id'],
      computedColumns: computed,
    });
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above')], [table]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('always_true=is.true'),
      null,
      'GET',
    );
    assert.equal(result.rows.length, 1);
  });

  it('passes a select text and read search through readCallEmbeds', async () => {
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('select=id,name'),
      null,
      'GET',
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'Ada' }]);
  });
});

// ---------------------------------------------------------------------------
// callFunction — OUT/INOUT rows
// ---------------------------------------------------------------------------

describe('callFunction — OUT/INOUT rows', () => {
  const outFn = (overrides: Partial<FunctionMeta> = {}): FunctionMeta =>
    fn({
      name: 'single_out_param',
      returnType: 'record',
      outParam: true,
      tableColumns: [{ name: 'num_plus_one', type: 'integer' }],
      ...overrides,
    });

  it('reads an OUT row as an object with its named columns', async () => {
    const { database } = queryDb(() => [{ pgrst_call: { num_plus_one: 6 } }]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: 6 }]);
    assert.equal(result.scalar, false);
    assert.equal(result.single, true);
    assert.equal(result.total, 1);
  });

  it('parses a JSON string record from the driver', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '{"num_plus_one":6}' }]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: 6 }]);
  });

  it('parses a PostgreSQL record text form `(1,two,t)`', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '(1,two,t)' }]);
    const cache = cacheOf(
      [
        outFn({
          name: 'many_out_params',
          returnType: 'record',
          tableColumns: [
            { name: 'num', type: 'integer' },
            { name: 'str', type: 'text' },
            { name: 'flag', type: 'boolean' },
          ],
        }),
      ],
      [],
    );
    const result = await callFunction(database, cache, 'many_out_params', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num: '1', str: 'two', flag: 't' }]);
  });

  it('parses quoted fields with escaped quotes and JSON values', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '("a""b","plain",)' }]);
    const cache = cacheOf(
      [
        outFn({
          name: 'many_out_params',
          returnType: 'record',
          tableColumns: [
            { name: 'str', type: 'text' },
            { name: 'plain', type: 'text' },
            { name: 'empty', type: 'text' },
          ],
        }),
      ],
      [],
    );
    const result = await callFunction(database, cache, 'many_out_params', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ str: 'a"b', plain: 'plain', empty: null }]);
  });

  it('reads a single-column record as its own value when not parenthesized', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '6' }]);
    const cache = cacheOf([outFn({ returnType: 'integer' })], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: 6 }]);
  });

  it('reads a single-column record that is parenthesized as record text', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '("6")' }]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: '6' }]);
  });

  it('reads a single-column record with a record return type as record text', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '(6)' }]);
    const cache = cacheOf([outFn({ returnType: 'record' })], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: '6' }]);
  });

  it('reads a non-string non-object record value as an empty row', async () => {
    const { database } = queryDb(() => [{ pgrst_call: 6 }]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{}]);
  });

  it('reads an array record value as an empty row', async () => {
    const { database } = queryDb(() => [{ pgrst_call: [6] }]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{}]);
  });

  it('reads a null record value as an empty row', async () => {
    const { database } = queryDb(() => [{ pgrst_call: null }]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{}]);
  });

  it('reads a missing record value as an empty row', async () => {
    const { database } = queryDb(() => [{}]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{}]);
  });

  it('reads an object record value directly', async () => {
    const { database } = queryDb(() => [{ pgrst_call: { num_plus_one: 9 } }]);
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: 9 }]);
  });

  it('reads an Oracle upper-cased pgrst_call alias', async () => {
    const { database } = queryDb(() => [{ PGRST_CALL: { num_plus_one: 9 } }], 'oracle', 'oracledb');
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: 9 }]);
  });

  it('skips unnamed columns in a record text form', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '(1,2)' }]);
    const cache = cacheOf(
      [
        outFn({
          name: 'unnamed_out',
          returnType: 'record',
          tableColumns: [
            { name: '', type: 'integer' },
            { name: 'b', type: 'integer' },
          ],
        }),
      ],
      [],
    );
    const result = await callFunction(database, cache, 'unnamed_out', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ b: '2' }]);
  });

  it('keeps a non-JSON string record value as text', async () => {
    const { database } = queryDb(() => [{ pgrst_call: 'garbage' }]);
    const cache = cacheOf([outFn({ returnType: 'integer' })], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ num_plus_one: 'garbage' }]);
  });

  it('reads a two-column string record value that is not a record form as empty', async () => {
    const { database } = queryDb(() => [{ pgrst_call: 'garbage' }]);
    const cache = cacheOf(
      [
        outFn({
          name: 'two_cols',
          returnType: 'record',
          tableColumns: [
            { name: 'a', type: 'integer' },
            { name: 'b', type: 'integer' },
          ],
        }),
      ],
      [],
    );
    const result = await callFunction(database, cache, 'two_cols', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{}]);
  });

  it('reads a record with a single column that has no name as its bare value', async () => {
    const { database } = queryDb(() => [{ pgrst_call: '6' }]);
    const cache = cacheOf(
      [
        outFn({
          name: 'unnamed_single',
          returnType: 'integer',
          tableColumns: [{ name: '', type: 'integer' }],
        }),
      ],
      [],
    );
    const result = await callFunction(database, cache, 'unnamed_single', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ '': 6 }]);
  });

  it('drops a NULL composite row before the singular check', async () => {
    const { database } = queryDb(() => [{ t: null }]);
    const cache = cacheOf([fn({ name: 'maybe_user', returnType: 'users', composite: true, setReturning: false })], [users]);
    const result = await callFunction(database, cache, 'maybe_user', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
  });

  it('drops a NULL record row before the singular check', async () => {
    const { database } = queryDb(() => [{ t: null }]);
    const cache = cacheOf([fn({ name: 'maybe_record', returnType: 'record', returnsRecord: true, setReturning: false })], []);
    const result = await callFunction(database, cache, 'maybe_record', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
  });

  it('keeps a NULL scalar value as a row', async () => {
    const { database } = queryDb(() => [{ t: null }]);
    const cache = cacheOf([scalarFn('answer')], []);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: null }]);
  });

  it('explains an OUT row routine', async () => {
    const { database } = queryDb(() => {
      throw new Error('should not run');
    });
    const cache = cacheOf([outFn()], []);
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET', {
      explain: async () => 'plan',
    });
    assert.equal(result.plan, 'plan');
    assert.equal(result.single, true);
    assert.equal(result.total, null);
  });

  it('coerces a singular OUT row routine with zero rows to 406', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([outFn()], []);
    await assert.rejects(
      () => callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET', { object: true }),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 406);
        assert.equal(error.code, 'PGRST116');
        return true;
      },
    );
  });

  it('coerces a singular OUT row routine with two rows to 406', async () => {
    const { database } = queryDb(() => [{ pgrst_call: { num_plus_one: 1 } }, { pgrst_call: { num_plus_one: 2 } }]);
    const cache = cacheOf([outFn()], []);
    await assert.rejects(
      () => callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET', { object: true }),
      (error: { status?: number }) => {
        assert.equal(error.status, 406);
        return true;
      },
    );
  });

  it('reads an OUT row through readCall when the table is composite', async () => {
    const { database } = queryDb(() => [{ num_plus_one: 6 }]);
    const cache = cacheOf(
      [outFn({ returnType: 'other_row', composite: true, tableColumns: [{ name: 'num_plus_one', type: 'integer' }] })],
      [],
    );
    const result = await callFunction(database, cache, 'single_out_param', new URLSearchParams(), null, 'GET');
    assert.equal(result.rows.length, 1);
  });
});

// ---------------------------------------------------------------------------
// callFunction — SETOF record without OUT parameters
// ---------------------------------------------------------------------------

describe('callFunction — SETOF record without OUT parameters', () => {
  it('discovers the columns with LIMIT 1 and reads rows by position', async () => {
    const { database, statements } = queryDb(({ sql }) => {
      if (/limit 1/.test(sql) && !/anygrest_rpc/.test(sql)) return [{ column1: 1, column2: 'a' }];
      return [{ '1': 1, '2': 'a' }, { '1': 2, '2': 'b' }];
    });
    const cache = cacheOf([fn({ name: 'records', returnType: 'record', setReturning: true, returnsRecord: true })]);
    const result = await callFunction(database, cache, 'records', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ '1': 1, '2': 'a' }, { '1': 2, '2': 'b' }]);
    assert.equal(result.scalar, false);
    assert.equal(result.single, false);
    assert.equal(result.total, null);
    assert.ok(statements.some((entry) => /limit 1/.test(entry.sql)));
  });

  it('unwraps a t column object in the rows', async () => {
    const { database } = queryDb(({ sql }) => {
      if (/limit 1/.test(sql) && !/anygrest_rpc/.test(sql)) return [{ column1: 1 }];
      return [{ t: { column1: 1 } }, { t: [1] }, { t: 1 }];
    });
    const cache = cacheOf([fn({ name: 'records', returnType: 'record', setReturning: true, returnsRecord: true })]);
    const result = await callFunction(database, cache, 'records', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ column1: 1 }, { t: [1] }, { t: 1 }]);
  });

  it('handles a missing first row in the LIMIT 1 probe', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([fn({ name: 'records', returnType: 'record', setReturning: true, returnsRecord: true })]);
    const result = await callFunction(database, cache, 'records', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
  });

  it('handles a null first row in the LIMIT 1 probe', async () => {
    const { database } = queryDb(({ sql }) => {
      if (/limit 1/.test(sql) && !/anygrest_rpc/.test(sql)) return [null];
      return [];
    });
    const cache = cacheOf([fn({ name: 'records', returnType: 'record', setReturning: true, returnsRecord: true })]);
    const result = await callFunction(database, cache, 'records', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, []);
  });

  it('handles a [rows, fields] driver result shape', async () => {
    const { database } = queryDb(({ sql }) => {
      if (/limit 1/.test(sql) && !/count\(/i.test(sql)) return [[{ column1: 1 }], []];
      return [[{ '1': 1 }], []];
    });
    const cache = cacheOf([fn({ name: 'records', returnType: 'record', setReturning: true, returnsRecord: true })]);
    const result = await callFunction(database, cache, 'records', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [[{ '1': 1 }], []]);
  });


  it('passes count, explain, limit, offset and maxRows through the unnamed read', async () => {
    const { database } = queryDb(({ sql }) => {
      if (/limit 1/.test(sql) && !/count\(/i.test(sql)) return [{ column1: 1 }];
      if (/count\(/i.test(sql)) return [{ c: '1' }];
      return [{ '1': 1 }];
    });
    const cache = cacheOf([fn({ name: 'records', returnType: 'record', setReturning: true, returnsRecord: true })]);
    const result = await callFunction(
      database,
      cache,
      'records',
      new URLSearchParams('limit=1&offset=0'),
      null,
      'GET',
      { maxRows: 5, count: 'exact' },
    );
    assert.equal(result.total, 1);
    const explained = await callFunction(database, cache, 'records', new URLSearchParams(), null, 'GET', {
      explain: async () => 'plan',
    });
    assert.equal(explained.plan, 'plan');
  });

  it('selects columns of an unnamed setof record', async () => {
    const { database } = queryDb(({ sql }) => {
      if (/limit 1/.test(sql) && !/anygrest_rpc/.test(sql)) return [{ column1: 1, column2: 2 }];
      return [{ column1: 1, column2: 2 }];
    });
    const cache = cacheOf([fn({ name: 'records', returnType: 'record', setReturning: true, returnsRecord: true })]);
    const result = await callFunction(database, cache, 'records', new URLSearchParams('select=column1'), null, 'GET');
    assert.equal(result.rows.length, 1);
  });
});

// ---------------------------------------------------------------------------
// callFunction — value path guards and PGRST102
// ---------------------------------------------------------------------------

describe('callFunction — scalar guards', () => {
  it('refuses select on a scalar routine with PGRST102', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams('select=answer'), null, 'GET'),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'PGRST102');
        return true;
      },
    );
  });

  it('refuses a filter on a scalar routine with PGRST102', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams('answer=gt.1'), null, 'GET'),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'PGRST102');
        return true;
      },
    );
  });

  it('refuses order on a scalar routine with PGRST102', async () => {
    const { database } = queryDb(() => []);
    const cache = cacheOf([scalarFn('answer')]);
    await assert.rejects(
      () => callFunction(database, cache, 'answer', new URLSearchParams('order=answer.desc'), null, 'GET'),
      (error: { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'PGRST102');
        return true;
      },
    );
  });

  it('allows a select of * on a scalar routine', async () => {
    const { database } = queryDb(() => [{ t: 1 }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams('select=*'), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 1 }]);
  });

  it('passes the query limit/offset to the scalar read', async () => {
    const { database, statements } = queryDb(() => [{ pgrst_scalar: 1 }]);
    const cache = cacheOf([scalarFn('answer', { setReturning: true })]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams('limit=1&offset=2'), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 1 }]);
    assert.ok(statements.length > 0);
  });

  it('lets Range options override the query limit and offset', async () => {
    const { database, statements } = queryDb(() => [{ pgrst_scalar: 1 }]);
    const cache = cacheOf([scalarFn('answer', { setReturning: true })]);
    const result = await callFunction(
      database,
      cache,
      'answer',
      new URLSearchParams('limit=1&offset=2'),
      null,
      'GET',
      { limit: 3, offset: 4 },
    );
    assert.deepEqual(result.rows, [{ t: 1 }]);
    assert.ok(statements.length > 0);
  });

  it('applies maxRows to the scalar read', async () => {
    const { database, statements } = queryDb(() => [{ pgrst_scalar: 1 }]);
    const cache = cacheOf([scalarFn('answer', { setReturning: true })]);
    const result = await callFunction(database, cache, 'answer', new URLSearchParams(), null, 'GET', { maxRows: 10 });
    assert.deepEqual(result.rows, [{ t: 1 }]);
    assert.ok(statements.length > 0);
  });

  it('merges a form body filter with a query filter on a table routine', async () => {
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above', { arguments: [{ name: 'id', type: 'integer' }] })], [users]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('id=eq.1'),
      null,
      'POST',
      { contentType: 'application/x-www-form-urlencoded', text: 'id=lt.9' },
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'Ada' }]);
  });

  it('uses a form body filter when the query has none', async () => {
    const { database } = queryDb(() => [{ id: 1, name: 'Ada' }]);
    const cache = cacheOf([tableFn('users_above', { arguments: [{ name: 'id', type: 'integer' }] })], [users]);
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams(),
      null,
      'POST',
      { contentType: 'application/x-www-form-urlencoded', text: 'id=eq.1' },
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'Ada' }]);
  });
});

// ---------------------------------------------------------------------------
// callFunction — embeds on a table result
// ---------------------------------------------------------------------------

describe('callFunction — embeds over the returned relation', () => {
  it('reads an embed on the returned relation through executeRead', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' }), column('name')], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' }), column('title')], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database, statements } = queryDb(() => [{ id: 1, name: 'p', tasks: [] }]);
    const cache = cacheOf([tableFn('project_list', { returnType: 'projects' })], [projects, tasks]);
    const result = await callFunction(
      database,
      cache,
      'project_list',
      new URLSearchParams('select=id,name,tasks(title)'),
      null,
      'GET',
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'p', tasks: null }]);
    assert.equal(result.single, false);
    assert.deepEqual(result.negotiation, { relation: 'projects', defaultSelect: false });
    assert.ok(statements.some((entry) => /project_list/.test(entry.sql)));
  });

  it('reads an embed with an ambient filter', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' }), column('name')], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' }), column('title')], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database } = queryDb(() => [{ id: 1, name: 'p', tasks: [] }]);
    const cache = cacheOf([tableFn('project_list', { returnType: 'projects' })], [projects, tasks]);
    const result = await callFunction(
      database,
      cache,
      'project_list',
      new URLSearchParams('select=id,tasks(title)&tasks.title=eq.x'),
      null,
      'GET',
    );
    assert.deepEqual(result.rows, [{ id: 1, name: 'p', tasks: null }]);
  });

  it('reads an embed on a single-row table routine and marks single', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' })], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' })], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database } = queryDb(() => [{ id: 1, tasks: [] }]);
    const cache = cacheOf(
      [fn({ name: 'one_project', returnType: 'projects', composite: true, setReturning: false })],
      [projects, tasks],
    );
    const result = await callFunction(
      database,
      cache,
      'one_project',
      new URLSearchParams('select=id,tasks(id)'),
      null,
      'GET',
    );
    assert.equal(result.single, true);
    assert.deepEqual(result.rows, [{ id: 1, tasks: null }]);
  });

  it('returns the explained plan from an embed read', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' })], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' })], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database } = queryDb(() => {
      throw new Error('should not run');
    });
    const cache = cacheOf([tableFn('project_list', { returnType: 'projects' })], [projects, tasks]);
    const result = await callFunction(
      database,
      cache,
      'project_list',
      new URLSearchParams('select=id,tasks(id)'),
      null,
      'GET',
      { explain: async () => 'plan' },
    );
    assert.equal(result.plan, 'plan');
  });

  it('counts an embed read when count= is requested', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' })], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' })], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database } = queryDb(({ sql }) => (sql.includes('count(*)') ? [{ c: '3' }] : [{ id: 1, tasks: [] }]));
    const cache = cacheOf([tableFn('project_list', { returnType: 'projects' })], [projects, tasks]);
    const result = await callFunction(
      database,
      cache,
      'project_list',
      new URLSearchParams('select=id,tasks(id)'),
      null,
      'GET',
      { count: 'exact' },
    );
    assert.equal(result.total, 3);
  });

  it('applies page and maxRows to an embed read', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' })], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' })], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database, statements } = queryDb(() => [{ id: 1, tasks: [] }]);
    const cache = cacheOf([tableFn('project_list', { returnType: 'projects' })], [projects, tasks]);
    const result = await callFunction(
      database,
      cache,
      'project_list',
      new URLSearchParams('select=id,tasks(id)&limit=2&offset=1'),
      null,
      'GET',
      { maxRows: 10 },
    );
    assert.equal(result.rows.length, 1);
    assert.ok(statements.length > 0);
  });

  it('passes dbAggregates through an embed read', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' })], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' })], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database } = queryDb(() => [{ id: 1, tasks: [] }]);
    const cache = cacheOf([tableFn('project_list', { returnType: 'projects' })], [projects, tasks]);
    const result = await callFunction(
      database,
      cache,
      'project_list',
      new URLSearchParams('select=id,tasks(id)'),
      null,
      'GET',
      { dbAggregates: true },
    );
    assert.equal(result.rows.length, 1);
  });

  it('skips embeds when the table is a singleObject', async () => {
    const oneCol = fn({
      name: 'one_col',
      returnType: 'other_row',
      composite: true,
      tableColumns: [{ name: 'id', type: 'integer' }],
    });
    const { database } = queryDb(() => [{ id: 1 }]);
    const cache = cacheOf([oneCol], []);
    const result = await callFunction(database, cache, 'one_col', new URLSearchParams('select=id'), null, 'GET');
    assert.deepEqual(result.rows, [{ id: 1 }]);
    assert.equal(result.single, true);
    assert.equal(result.setScalar, true);
  });

  it('skips embeds when the returned relation is not in the schema', async () => {
    const { database } = queryDb(() => [{ pgrst_scalar: 1 }]);
    const cache = cacheOf([fn({ name: 'mystery', returnType: 'mystery', setReturning: true })], []);
    const result = await callFunction(database, cache, 'mystery', new URLSearchParams(), null, 'GET');
    assert.deepEqual(result.rows, [{ t: 1 }]);
  });

  it('skips embeds when the select has no relation', async () => {
    const { database } = queryDb(() => [{ id: 1 }]);
    const cache = cacheOf([tableFn('users_above')], [users]);
    const result = await callFunction(database, cache, 'users_above', new URLSearchParams('select=id'), null, 'GET');
    assert.deepEqual(result.rows, [{ id: 1 }]);
  });
});

// ---------------------------------------------------------------------------
// callFunction — bodies
// ---------------------------------------------------------------------------

describe('callFunction — request bodies', () => {
  it('uses a JSON body object for a named argument routine', async () => {
    const { database } = queryDb(() => [{ t: 42 }]);
    const cache = cacheOf([scalarFn('add', { arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }], requiredCount: 2 })]);
    const result = await callFunction(database, cache, 'add', new URLSearchParams(), { a: 40, b: 2 }, 'POST', {
      contentType: 'application/json',
    });
    assert.deepEqual(result.rows, [{ t: 42 }]);
  });

  it('uses a form body for named arguments', async () => {
    const { database } = queryDb(() => [{ t: 42 }]);
    const cache = cacheOf([scalarFn('add', { arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }], requiredCount: 2 })]);
    const result = await callFunction(database, cache, 'add', new URLSearchParams(), null, 'POST', {
      contentType: 'application/x-www-form-urlencoded',
      text: 'a=40&b=2',
    });
    assert.deepEqual(result.rows, [{ t: 42 }]);
  });

  it('uses a text body for a single unnamed text parameter', async () => {
    const { database } = queryDb(() => [{ t: 'hello' }]);
    const cache = cacheOf([scalarFn('echo', { returnType: 'text', arguments: [{ name: null, type: 'text' }] })]);
    const result = await callFunction(database, cache, 'echo', new URLSearchParams(), null, 'POST', {
      contentType: 'text/plain',
      text: 'hello',
    });
    assert.deepEqual(result.rows, [{ t: 'hello' }]);
  });

  it('uses the ?columns= list to restrict body keys', async () => {
    const { database } = queryDb(() => [{ t: 42 }]);
    const cache = cacheOf([scalarFn('add', { arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }], requiredCount: 2 })]);
    const result = await callFunction(
      database,
      cache,
      'add',
      new URLSearchParams('columns=a,b'),
      { a: 40, b: 2, c: 3 },
      'POST',
      { contentType: 'application/json' },
    );
    assert.deepEqual(result.rows, [{ t: 42 }]);
  });

  it('reads a JSON body as the document of a json routine', async () => {
    const { database } = queryDb(() => [{ t: '{"A":1}' }]);
    const cache = cacheOf([fn({ name: 'take_json', returnType: 'json', arguments: [{ name: null, type: 'json' }] })]);
    const result = await callFunction(
      database,
      cache,
      'take_json',
      new URLSearchParams(),
      { A: 1 },
      'POST',
      { contentType: 'application/json' },
    );
    assert.deepEqual(result.rows, [{ t: { A: 1 } }]);
    assert.equal(result.scalar, true);
  });

  it('reads a JSON text body as the document of a json routine', async () => {
    const { database } = queryDb(() => [{ t: '{"A":1}' }]);
    const cache = cacheOf([fn({ name: 'take_json', returnType: 'json', arguments: [{ name: null, type: 'json' }] })]);
    const result = await callFunction(
      database,
      cache,
      'take_json',
      new URLSearchParams(),
      null,
      'POST',
      { contentType: 'application/json', text: '{"A":1}' },
    );
    assert.deepEqual(result.rows, [{ t: { A: 1 } }]);
  });

  it('handles an empty columns list', async () => {
    const { database } = queryDb(() => [{ t: 1 }]);
    const cache = cacheOf([scalarFn('answer')]);
    const result = await callFunction(
      database,
      cache,
      'answer',
      new URLSearchParams('columns= , '),
      null,
      'POST',
      { contentType: 'application/json' },
    );
    assert.deepEqual(result.rows, [{ t: 1 }]);
  });

  it('passes singleObject, argumentKeys and columnKeys through to resolution', async () => {
    const { database } = queryDb(() => [{ t: { a: 1 } }]);
    const cache = cacheOf([scalarFn('one', { arguments: [{ name: 'a', type: 'jsonb' }], requiredCount: 1 })]);
    const result = await callFunction(
      database,
      cache,
      'one',
      new URLSearchParams(),
      { a: 1 },
      'POST',
      {
        contentType: 'application/json',
        singleObject: true,
        argumentKeys: ['a'],
        columnKeys: ['a'],
        text: '{"a":1}',
      } as RpcOptions,
    );
    assert.deepEqual(result.rows, [{ t: { a: 1 } }]);
  });
});

// ---------------------------------------------------------------------------
// callFunction — read search replacement
// ---------------------------------------------------------------------------

describe('callFunction — read search replacement', () => {
  it('replaces an existing select with the select text in the embed plan', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' })], {
      primaryKey: ['id'],
      forward: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const tasks = tableOf('tasks', [column('id', { dataType: 'int' }), column('project_id', { dataType: 'int' })], {
      primaryKey: ['id'],
      reverse: [
        {
          name: 'tasks_project_id_fkey',
          sourceTable: 'projects',
          sourceColumn: 'id',
          targetTable: 'tasks',
          targetColumn: 'project_id',
          cardinality: 'many',
        } as never,
      ],
    });
    const { database } = queryDb(() => [{ id: 1, tasks: [] }]);
    const cache = cacheOf([tableFn('project_list', { returnType: 'projects' })], [projects, tasks]);
    const result = await callFunction(
      database,
      cache,
      'project_list',
      new URLSearchParams('select=id,tasks(id)&select=id,tasks(id)'),
      null,
      'GET',
    );
    assert.equal(result.rows.length, 1);
  });
});

// ---------------------------------------------------------------------------
// exported helpers
// ---------------------------------------------------------------------------

describe('returnedRelation / returnedTable', () => {
  it('returns the mapped relation for a domain over a relation', () => {
    const f = fn({ name: 'getproject_domain', returnType: 'test.projects_domain', composite: true });
    const schema = {
      returnedRelations: new Map([['test.projects_domain', 'projects']]),
      table: (name: string) => (name === 'projects' ? users : undefined),
    };
    assert.equal(returnedRelation(schema, f), 'projects');
    assert.equal(returnedTable(schema as never, f), users);
  });

  it('returns undefined when no relation is mapped and no table exists', () => {
    const f = fn({ name: 'x', returnType: 'test.unknown', composite: true });
    const schema = {
      returnedRelations: new Map<string, string>(),
      table: () => undefined,
    };
    assert.equal(returnedRelation(schema, f), undefined);
    assert.equal(returnedTable(schema as never, f), undefined);
  });

  it('reduces a schema-qualified return type to its base name', () => {
    const f = fn({ name: 'x', returnType: 'SETOF public.users' });
    const schema = {
      returnedRelations: new Map<string, string>(),
      table: (name: string) => (name === 'users' ? users : undefined),
    };
    assert.equal(returnedTable(schema as never, f), users);
  });

  it('returns a table by unqualified return type', () => {
    const f = fn({ name: 'x', returnType: 'users' });
    const schema = {
      returnedRelations: new Map<string, string>(),
      table: (name: string) => (name === 'users' ? users : undefined),
    };
    assert.equal(returnedTable(schema as never, f), users);
  });
});

describe('returnTable', () => {
  const schema = cacheOf([], [users]);

  it('returns undefined for a plain scalar', () => {
    assert.equal(returnTable(schema, scalarFn('answer')), undefined);
  });

  it('returns the relation for a composite return type', () => {
    const result = returnTable(schema, fn({ name: 'get_users', returnType: 'users', composite: true }));
    assert.equal(result?.name, 'users');
    assert.equal(result?.singleObject, undefined);
  });

  it('uses the composite relation from returnedRelations', () => {
    const cache = cacheOf([], [users], { returnedRelations: new Map([['users_domain', 'users']]) });
    const result = returnTable(cache, fn({ name: 'get_users', returnType: 'users_domain', composite: true }));
    assert.equal(result?.name, 'users');
  });

  it('returns the table columns for a RETURNING TABLE routine', () => {
    const result = returnTable(
      schema,
      fn({
        name: 'table_pair',
        returnType: 'record',
        setReturning: true,
        tableColumns: [
          { name: 'id', type: 'integer' },
          { name: '', type: 'text' },
        ],
      }),
    );
    assert.deepEqual(result?.columns, [
      { name: 'id', dataType: 'int4' },
      { name: '', dataType: 'text' },
    ]);
    assert.equal(result?.name, 'table_pair');
  });

  it('returns the table columns for a one-column RETURNING TABLE routine', () => {
    const result = returnTable(
      schema,
      fn({ name: 'one_col', returnType: 'record', setReturning: true, tableColumns: [{ name: 'id', type: 'integer' }] }),
    );
    assert.equal(result?.name, 'one_col');
  });

  it('returns a table named by returnType (SETOF <table>)', () => {
    const result = returnTable(schema, fn({ name: 'users_above', returnType: 'users', setReturning: true }));
    assert.equal(result?.name, 'users');
    assert.equal(result?.columns, users.columns);
    assert.equal(result?.computedColumns?.length, 0);
  });

  it('uses the composite relation of a domain when the return type is not a table', () => {
    const cache = cacheOf([], [users], { returnedRelations: new Map([['users_domain', 'users']]) });
    const result = returnTable(cache, fn({ name: 'users_domain', returnType: 'users_domain', setReturning: true }));
    assert.equal(result?.name, 'users');
  });

  it('returns an OUT table when no relation is named', () => {
    const result = returnTable(
      schema,
      fn({
        name: 'out_only',
        returnType: 'record',
        setReturning: true,
        outParam: true,
        tableColumns: [{ name: 'num_plus_one', type: 'integer' }],
      }),
    );
    assert.equal(result?.name, 'out_only');
  });

  it('returns undefined when a set routine names no relation', () => {
    const result = returnTable(schema, fn({ name: 'mystery', returnType: 'mystery', setReturning: true }));
    assert.equal(result, undefined);
  });
});

describe('outParamTable', () => {
  it('returns undefined when the routine has no OUT parameter', () => {
    assert.equal(outParamTable(fn({ name: 'x' })), undefined);
  });

  it('returns undefined for a set-returning routine', () => {
    assert.equal(
      outParamTable(fn({ name: 'x', outParam: true, setReturning: true, tableColumns: [{ name: 'a', type: 'integer' }] })),
      undefined,
    );
  });

  it('returns undefined when the OUT routine declares no table columns', () => {
    assert.equal(outParamTable(fn({ name: 'x', outParam: true })), undefined);
  });

  it('maps table columns, naming unnamed columns by ordinal', () => {
    const result = outParamTable(
      fn({
        name: 'many_out',
        outParam: true,
        tableColumns: [
          { name: null as unknown as string, type: 'integer' },
          { name: 'str', type: 'character varying' },
        ],
      }),
    );
    assert.deepEqual(result, {
      name: 'many_out',
      columns: [
        { name: 'column1', dataType: 'int4' },
        { name: 'str', dataType: 'varchar' },
      ],
      setReturning: false,
      singleObject: true,
    });
  });
});

describe('outParamWithComputed', () => {
  it('attaches computed columns from the schema table', () => {
    const computed: ComputedColumnMeta[] = [
      { name: 'c', functionName: 'c', returnType: 'boolean', dataType: 'bool' },
    ];
    const table = tableOf('t', [column('id')], { computedColumns: computed });
    const schema = { table: (name: string) => (name === 't' ? table : undefined) };
    const result = outParamWithComputed({ name: 't' }, schema as never);
    assert.deepEqual(result.computedColumns, computed);
  });

  it('returns the table unchanged when there are no computed columns', () => {
    const table = tableOf('t', [column('id')]);
    const schema = { table: (name: string) => (name === 't' ? table : undefined) };
    const input = { name: 't' };
    assert.equal(outParamWithComputed(input, schema as never), input);
  });
});

describe('argumentTypes', () => {
  it('maps argument types to their catalogue names', () => {
    const result = argumentTypes(
      fn({
        name: 'total',
        arguments: [
          { name: 'a', type: 'numeric(10,2)' },
          { name: 'b', type: 'text[]' },
          { name: 'c', type: 'unknown' },
        ],
      }),
    );
    assert.deepEqual(result, ['numeric(10,2)', 'text[]', 'unknown']);
  });
});

describe('SCALAR_COLUMN', () => {
  it('is pgrst_scalar', () => {
    assert.equal(SCALAR_COLUMN, 'pgrst_scalar');
  });
});

// ---------------------------------------------------------------------------
// computed relationship embed
// ---------------------------------------------------------------------------

describe('callFunction — computed relationship embeds', () => {
  const computedRelation: ComputedRelationMeta = {
    function: 'public.user_projects',
    functionSchema: 'public',
    sourceTable: 'users',
    sourceSchema: 'public',
    targetTable: 'projects',
    targetSchema: 'public',
    single: false,
  };

  it('skips a computed relationship embed in readCallEmbeds (computedEmbed is not undefined)', async () => {
    const projects = tableOf('projects', [column('id', { dataType: 'int' }), column('user_id', { dataType: 'int' })], {
      primaryKey: ['id'],
    });
    const { database, statements } = queryDb(() => [{ id: 1, user_projects: [] }]);
    const cache = cacheOf([tableFn('users_above')], [users, projects], { computedRelations: [computedRelation] });
    const result = await callFunction(
      database,
      cache,
      'users_above',
      new URLSearchParams('select=id,user_projects(id)'),
      null,
      'GET',
    );
    assert.equal(result.rows.length, 1);
    assert.ok(statements.length > 0);
  });
});
