import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { AnygrestError } from '../src/errors.ts';
import type { DbHandle } from '../src/db/knex.ts';
import {
  ambiguous,
  argumentBinding,
  arrayValue,
  bodyArguments,
  buildCall,
  functionCandidates,
  jsonBodyText,
  matchQueryString,
  mediaOf,
  noRpcError,
  parseRpcFilters,
  parseRpcOrders,
  parseRpcSelect,
  readCall,
  realignArguments,
  resolveFunction,
  routineTxMode,
  rpcHint,
  rpcProjectedTypes,
  rpcProjection,
  rpcQueryParameters,
  scriptName,
  typeOf,
  variadicBinding,
  variadicParam,
} from '../src/sql/rpc-read.ts';
import { SchemaCache } from '../src/db/schema.ts';
import type { FunctionMeta, TableMeta } from '../src/db/schema.ts';
import type { SelectNode } from '../src/query/ast.ts';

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

const schema = (
  functions: FunctionMeta[],
  tables: TableMeta[] = [],
  returnedRelations: Map<string, string> = new Map(),
): SchemaCache => {
  const functionsByName = new Map(
    [...new Set(functions.map((entry) => entry.name))].map((name) => [
      name,
      functions.filter((entry) => entry.name === name),
    ]),
  );
  const tablesByName = new Map(tables.map((entry) => [entry.name, entry]));
  return {
    schema: 'public',
    functions: functionsByName,
    functionCandidates: (name: string) => functionsByName.get(name.toLowerCase()) ?? [],
    table: (name: string) => tablesByName.get(name),
    tables: tablesByName,
    returnedRelations,
  } as unknown as SchemaCache;
};

const makeColumn = (name: string, dataType = 'text') => ({
  name,
  dataType,
  nullable: true,
  defaultValue: null,
  isGenerated: false,
  isPrimaryKey: false,
  isUnique: false,
  foreignKey: null,
});
const table = (name: string, columns: string[]): TableMeta => ({
  name,
  columns: columns.map((column) => makeColumn(column)),
  primaryKey: [columns[0]!],
  forward: [],
  reverse: [],
});

const pgKnex = (client: string): Knex =>
  knex({ client, useNullAsDefault: true, connection: {} } as Knex.Config);

const db = (dialect: DbHandle['dialect'], client = 'pg'): DbHandle => ({
  knex: pgKnex(client),
  dialect,
});

const compile = (query: object): [string, readonly unknown[]] => {
  const compiled = (query as { toSQL: () => { sql: string; bindings: readonly unknown[] } }).toSQL();
  return [compiled.sql, compiled.bindings];
};

/** A PostgreSQL knex handle that answers queries with canned rows instead of connecting. */
const queryDb = (
  dialect: DbHandle['dialect'],
  answer: (sql: string, bindings: readonly unknown[]) => unknown,
  client = 'pg',
): DbHandle => {
  const base = pgKnex(client);
  const wrap = (query: object): object =>
    new Proxy(query, {
      get(target, property) {
        if (property === 'then') {
          return (resolve: (value: unknown) => void, reject: (reason: unknown) => void) =>
            Promise.resolve().then(() => answer(...compile(query))).then(resolve, reject);
        }
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        return (...values: unknown[]) => {
          const next = value.apply(target, values);
          return next !== null && typeof next === 'object' && typeof (next as { toSQL?: unknown }).toSQL === 'function'
            ? wrap(next as object)
            : next;
        };
      },
    });
  const stub = new Proxy(base, {
    get(target, property) {
      if (property === 'raw') {
        return (sql: string, bindings: readonly unknown[] = []) => {
          const raw = base.raw(sql, bindings as Knex.RawBinding[]);
          const compiled = raw.toSQL();
          return Object.assign(Object.create(raw), {
            toSQL: () => ({ ...compiled, sql: compiled.sql, bindings: [...bindings] }),
          });
        };
      }
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...values: unknown[]) => {
        const result = value.apply(target, values);
        return result !== null && typeof result === 'object' && typeof (result as { toSQL?: unknown }).toSQL === 'function'
          ? wrap(result as object)
          : result;
      };
    },
  });
  return { knex: stub as unknown as Knex, dialect };
};

const stripComments = (sql: string): string => sql.replace(/\/\*[\s\S]*?\*\//g, '');

describe('RPC media types', () => {
  it('maps every content type to its payload media', () => {
    assert.equal(mediaOf(null), 'json');
    assert.equal(mediaOf(undefined), 'json');
    assert.equal(mediaOf(''), 'json');
    assert.equal(mediaOf('application/json; charset=utf-8'), 'json');
    assert.equal(mediaOf('application/vnd.pgrst.object+json'), 'json');
    assert.equal(mediaOf('text/csv'), 'csv');
    assert.equal(mediaOf('application/x-www-form-urlencoded'), 'form');
    assert.equal(mediaOf('text/plain'), 'text');
    assert.equal(mediaOf('text/xml'), 'xml');
    assert.equal(mediaOf('application/xml'), 'xml');
    assert.equal(mediaOf('application/octet-stream'), 'bytea');
    assert.equal(mediaOf('image/png'), 'other');
  });
});

describe('RPC query string parsing', () => {
  it('keeps reserved controls out of the argument map', () => {
    const search = new URLSearchParams('select=id&order=id.asc&limit=2&offset=1&and=(id.gt.1)&or=(id.lt.9)&not.and=(id.eq.2)&not.or=(id.eq.3)&on_conflict=id&columns=id&a=1');
    const parsed = rpcQueryParameters(search, true, schema([]), 'f');
    assert.deepEqual([...parsed.args.keys()], ['a']);
    assert.deepEqual(parsed.keys, ['a']);
    assert.ok(parsed.filters);
    assert.equal(parsed.limit, 2);
    assert.equal(parsed.offset, 1);
    assert.equal(parsed.selectText, 'id');
    assert.equal(parsed.selectExplicit, true);
  });

  it('reports the suggested type of an arg::type key and ignores invalid casts', () => {
    const parsed = rpcQueryParameters(
      new URLSearchParams('amount::numeric(10,2)=1.5&bad::integer;drop=x&none=1'),
      false,
      schema([]),
      'f',
    );
    assert.deepEqual(parsed.suggested, [{ name: 'amount', type: 'numeric(10,2)' }]);
    assert.deepEqual([...parsed.args.keys()].sort(), ['amount::numeric(10,2)', 'bad::integer;drop', 'none']);
  });

  it('collects repeated arguments for a variadic parameter', () => {
    const parsed = rpcQueryParameters(new URLSearchParams('v=hi&v=there'), true, schema([]), 'f');
    assert.deepEqual(parsed.variadic.get('v'), ['hi', 'there']);
    assert.equal(parsed.args.get('v'), 'there');
  });

  it('plans a filter-shaped value of a read as a filter, and only FILTER_VALUE on an invoke', () => {
    const read = rpcQueryParameters(new URLSearchParams('q=fts.cat&id=gt.2'), true, schema([]), 'f');
    assert.deepEqual(read.keys, []);
    assert.equal(read.args.get('q'), undefined);
    assert.ok(read.filters);
    const invoke = rpcQueryParameters(new URLSearchParams('q=fts.cat'), false, schema([]), 'f');
    assert.equal(invoke.args.get('q'), undefined);
    assert.ok(invoke.filters);
  });

  it('builds a read search with the select and the dotted embed controls', () => {
    const parsed = rpcQueryParameters(
      new URLSearchParams('id=2&select=id,clients(name)&clients.order=name.asc&clients.id=eq.1&clients.limit=1&id2=eq.3'),
      true,
      schema([]),
      'f',
    );
    const read = parsed.readSearch!;
    assert.equal(read.get('select'), 'id,clients(name)');
    assert.equal(read.get('clients.order'), null);
    assert.equal(read.get('clients.id'), 'eq.1');
    assert.equal(read.get('clients.limit'), null);
    assert.equal(read.get('id'), null);
    assert.equal(read.get('id2'), 'eq.3');
  });

  it('validates limit and offset as non-negative integers', () => {
    assert.throws(
      () => rpcQueryParameters(new URLSearchParams('limit=-1'), true, schema([]), 'f'),
      (error: unknown) =>
        error instanceof AnygrestError && error.status === 400 && error.code === 'PGRST100' && /failed to parse limit parameter/.test(error.message),
    );
    assert.throws(
      () => rpcQueryParameters(new URLSearchParams('offset=abc'), true, schema([]), 'f'),
      (error: unknown) => error instanceof AnygrestError && /failed to parse offset parameter/.test(error.message),
    );
    const blank = rpcQueryParameters(new URLSearchParams('limit=&offset='), true, schema([]), 'f');
    assert.equal(blank.limit, undefined);
    assert.equal(blank.offset, undefined);
  });

  it('parses a select, filters and orders with the RPC error shape', () => {
    assert.deepEqual(parseRpcSelect(null), [{ kind: 'column', column: '*', alias: '*' }]);
    assert.deepEqual(parseRpcSelect('  '), [{ kind: 'column', column: '*', alias: '*' }]);
    assert.deepEqual(parseRpcSelect('*'), [{ kind: 'column', column: '*', alias: '*' }]);
    assert.throws(
      () => parseRpcSelect('a.sum()', false),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST123',
    );
    assert.equal(parseRpcFilters(new URLSearchParams()), null);
    assert.ok(parseRpcFilters(new URLSearchParams('id=eq.1')));
    assert.throws(
      () => parseRpcFilters(new URLSearchParams('id=bogus')),
      (error: unknown) => error instanceof AnygrestError && error.status === 400 && error.code === 'PGRST100',
    );
    assert.deepEqual(parseRpcOrders(null), []);
    assert.deepEqual(parseRpcOrders(''), []);
    assert.equal(parseRpcOrders('id.desc').length, 1);
    assert.throws(
      () => parseRpcOrders('id.bogus'),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST100',
    );
  });

  it('rethrows a non-Anygrest error as a generic parse error', () => {
    assert.throws(
      () => parseRpcSelect(`${'a('.repeat(40)}id${')'.repeat(40)}`),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST100' && /nesting is deeper/.test(error.message),
    );
  });
});

describe('RPC body parsing', () => {
  it('reads an empty or absent body', () => {
    assert.deepEqual(bodyArguments(null, 'json'), { named: new Map(), raw: null, isJsonObject: false });
    assert.deepEqual(bodyArguments(new Uint8Array([1, 2]), 'bytea'), {
      named: new Map(),
      raw: new Uint8Array([1, 2]),
      isJsonObject: false,
    });
    const empty = bodyArguments('', 'json');
    assert.equal(empty.isJsonObject, true);
    assert.equal(empty.named.size, 0);
  });

  it('rejects invalid JSON with PGRST102', () => {
    assert.throws(
      () => bodyArguments('{bad', 'json'),
      (error: unknown) => error instanceof AnygrestError && error.status === 400 && error.code === 'PGRST102' && error.message === 'Empty or invalid json',
    );
  });

  it('keys a JSON object by its lower-case parameter name and keeps the written spelling', () => {
    const parsed = bodyArguments('{"FullName":"Ada","N":1}', 'json');
    assert.equal(parsed.isJsonObject, true);
    assert.equal(parsed.named.get('fullname'), 'Ada');
    assert.equal(parsed.written?.get('fullname'), 'FullName');
    assert.deepEqual(parsed.document, { FullName: 'Ada', N: 1 });
    assert.equal(parsed.raw, '{"FullName":"Ada","N":1}');
  });

  it('uses only the first object of a JSON array payload', () => {
    const parsed = bodyArguments('[{"A":1,"B":2},{"A":3}]', 'json');
    assert.equal(parsed.isJsonObject, true);
    assert.equal(parsed.named.get('a'), 1);
    assert.equal(parsed.raw, '{"A":1,"B":2}');
    assert.deepEqual(parsed.document, { A: 1, B: 2 });
    const scalarArray = bodyArguments('[1,2]', 'json');
    assert.equal(scalarArray.isJsonObject, false);
    assert.equal(scalarArray.named.size, 0);
  });

  it('treats a non-object JSON payload as raw', () => {
    for (const text of ['42', '"x"', 'true', 'null']) {
      const parsed = bodyArguments(text, 'json');
      assert.equal(parsed.isJsonObject, false, text);
      assert.equal(parsed.raw, text);
    }
  });

  it('parses a CSV body with quoted cells and NULL values', () => {
    const parsed = bodyArguments('a,b\n1,NULL', 'csv');
    assert.equal(parsed.isJsonObject, true);
    assert.equal(parsed.named.get('a'), '1');
    assert.equal(parsed.named.get('b'), null);
    const quoted = bodyArguments('a,b\n"x,y","he said ""hi"""', 'csv');
    assert.equal(quoted.named.get('a'), 'x,y');
    assert.equal(quoted.named.get('b'), 'he said "hi"');
    const empty = bodyArguments('', 'csv');
    assert.equal(empty.isJsonObject, false);
    assert.equal(empty.named.size, 0);
    const blankLines = bodyArguments('a\n\n2', 'csv');
    assert.equal(blankLines.named.get('a'), '2');
    const quotedNull = bodyArguments('a\n"NULL"', 'csv');
    assert.equal(quotedNull.named.get('a'), null);
  });

  it('parses a form body and keeps filter-shaped parameters as filters', () => {
    const parsed = bodyArguments('a=1&a=2&id=gt.3', 'form');
    assert.equal(parsed.named.get('a'), '2');
    assert.equal(parsed.isJsonObject, false);
    assert.deepEqual(parsed.form?.getAll('a'), ['1', '2']);
    assert.ok(parsed.filters);
  });

  it('returns an unknown media body as raw', () => {
    const parsed = bodyArguments('raw text', 'other');
    assert.equal(parsed.isJsonObject, false);
    assert.equal(parsed.raw, 'raw text');
  });

  it('serializes the arguments as JSON with the client spelling', () => {
    assert.equal(
      jsonBodyText(new Map<string, unknown>([['fullname', 'Ada']]), new Map([['fullname', 'FullName']])),
      '{"FullName":"Ada"}',
    );
    assert.equal(jsonBodyText(new Map<string, unknown>([['a', 1]])), '{"a":1}');
  });
});

describe('RPC argument resolution', () => {
  const add = fn({ name: 'add', arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }] });

  it('matches a plain GET query string', () => {
    const args = matchQueryString(new URLSearchParams('a=1&b=2'), schema([add]), 'add');
    assert.equal(args.method, 'GET');
    assert.equal(args.media, 'json');
    assert.equal(args.body.isJsonObject, false);
    assert.equal(args.query.args.get('a'), '1');
  });

  it('chooses the transaction mode from the method and volatility', () => {
    assert.equal(routineTxMode(matchQueryString(new URLSearchParams('a=1&b=2'), schema([add]), 'add')), 'read');
    const volatile = fn({ name: 'bump', arguments: [{ name: 'id', type: 'integer' }], volatile: true });
    const stable = fn({ name: 'peek', arguments: [{ name: 'id', type: 'integer' }] });
    const post = (fnMeta: FunctionMeta) => ({
      schema: schema([fnMeta]),
      name: fnMeta.name,
      query: rpcQueryParameters(new URLSearchParams('id=1'), false, schema([fnMeta]), fnMeta.name),
      body: bodyArguments('{"id":1}', 'json'),
      media: 'json' as const,
      method: 'POST',
    });
    assert.equal(routineTxMode(post(volatile)), 'write');
    assert.equal(routineTxMode(post(stable)), 'read');
    const overloaded = schema([stable, { ...stable, arguments: [{ name: 'id', type: 'text' }] }]);
    assert.equal(
      routineTxMode({
        schema: overloaded,
        name: 'peek',
        query: rpcQueryParameters(new URLSearchParams('id=1'), false, overloaded, 'peek'),
        body: bodyArguments('{"id":1}', 'json'),
        media: 'json',
        method: 'POST',
      }),
      'write',
    );
  });

  it('lists the overloads of a function name', () => {
    assert.equal(functionCandidates(schema([add]), 'ADD').length, 1);
  });

  it('realigns alphabetized parameter names with the suggested types', () => {
    const total = fn({
      name: 'total',
      arguments: [
        { name: 'at_date', type: 'date' },
        { name: 'amount', type: 'numeric' },
      ],
    });
    const realigned = realignArguments(total, [{ name: 'amount', type: 'numeric(10,2)' }]);
    assert.deepEqual(realigned.arguments, [
      { name: 'at_date', type: 'unknown' },
      { name: 'amount', type: 'unknown' },
    ]);
    const misaligned = realignArguments(
      fn({ name: 'total', arguments: [{ name: 'b', type: 'text' }, { name: 'a', type: 'integer' }] }),
      [{ name: 'b', type: 'numeric(10,2)' }],
    );
    assert.deepEqual(misaligned.arguments, [
      { name: 'b', type: 'numeric(10,2)' },
      { name: 'a', type: 'unknown' },
    ]);
    const ordered = fn({
      name: 'ordered',
      arguments: [
        { name: 'a', type: 'integer' },
        { name: 'b', type: 'integer' },
      ],
    });
    assert.equal(realignArguments(ordered), ordered);
    const unnamed = fn({
      name: 'unnamed',
      arguments: [
        { name: null, type: 'text' },
        { name: 'a', type: 'text' },
      ],
    });
    assert.equal(realignArguments(unnamed), unnamed);
    const single = fn({ name: 'single', arguments: [{ name: 'a', type: 'text' }] });
    assert.equal(realignArguments(single), single);
  });

  it('falls back to a routine with a single unnamed json parameter', () => {
    const takeJson = fn({ name: 'take_json', arguments: [{ name: null, type: 'json' }], returnType: 'json' });
    const args = {
      schema: schema([takeJson]),
      name: 'take_json',
      query: rpcQueryParameters(new URLSearchParams(), false, schema([takeJson]), 'take_json'),
      body: bodyArguments('{"A":1}', 'json'),
      media: 'json' as const,
      method: 'POST',
    };
    const match = resolveFunction(args.schema, 'take_json', args, 'POST');
    assert.equal(match.fn.name, 'take_json');
    assert.deepEqual(match.unnamed, { name: null, type: 'json' });
    assert.equal(match.raw, '{"A":1}');
    assert.deepEqual(match.body, { A: 1 });
    assert.equal(match.jsonBody, false);
    assert.equal(match.named.size, 0);
    assert.deepEqual(match.argumentKeys, ['a']);
  });

  it('builds a fallback for the text, xml, bytea and csv media', () => {
    for (const [media, type] of [['text', 'text'], ['xml', 'xml'], ['bytea', 'bytea']] as const) {
      const routine = fn({ name: 'echo', arguments: [{ name: null, type }] });
      const cache = schema([routine]);
      const match = resolveFunction(
        cache,
        'echo',
        {
          schema: cache,
          name: 'echo',
          query: rpcQueryParameters(new URLSearchParams(), false, cache, 'echo'),
          body: { named: new Map(), raw: '<x/>', isJsonObject: false },
          media,
          method: 'POST',
        },
        'POST',
      );
      assert.equal(match.raw, '<x/>');
      assert.equal(match.unnamed?.type, type);
    }
    const takeCsv = fn({ name: 'take_csv', arguments: [{ name: null, type: 'json' }], returnType: 'json' });
    const cache = schema([takeCsv]);
    const csvBody = bodyArguments('a\n1', 'csv');
    assert.equal(csvBody.raw, '{"a":"1"}');
    assert.equal(csvBody.named.get('a'), '1');
    assert.throws(
      () =>
        resolveFunction(
          cache,
          'take_csv',
          {
            schema: cache,
            name: 'take_csv',
            query: rpcQueryParameters(new URLSearchParams(), false, cache, 'take_csv'),
            body: csvBody,
            media: 'csv',
            method: 'POST',
          },
          'POST',
        ),
      (error: AnygrestError) =>
        error.code === 'PGRST202' && /with parameter a, but no matches/.test(String(error.details ?? '')),
    );
  });

  it('answers 300 PGRST203 when several single-unnamed-parameter routines fit', () => {
    const a = fn({ name: 'take', arguments: [{ name: null, type: 'json' }] });
    const b = fn({ name: 'take', arguments: [{ name: null, type: 'jsonb' }] });
    const cache = schema([a, b]);
    assert.throws(
      () =>
        resolveFunction(
          cache,
          'take',
          {
            schema: cache,
            name: 'take',
            query: rpcQueryParameters(new URLSearchParams(), false, cache, 'take'),
            body: bodyArguments('{"a":1}', 'json'),
            media: 'json',
            method: 'POST',
          },
          'POST',
        ),
      (error: unknown) => error instanceof AnygrestError && error.status === 300 && error.code === 'PGRST203',
    );
  });

  it('reports the keys the client wrote in the no-routine error', () => {
    const cache = schema([add]);
    assert.throws(
      () =>
        resolveFunction(
          cache,
          'add',
          {
            schema: cache,
            name: 'add',
            query: rpcQueryParameters(new URLSearchParams(), false, cache, 'add'),
            body: bodyArguments('{"A":1,"C":2}', 'json'),
            media: 'json',
            method: 'POST',
          },
          'POST',
        ),
      (error: unknown) =>
        error instanceof AnygrestError &&
        error.code === 'PGRST202' &&
        error.message === 'Could not find the function public.add(A, C) in the schema cache',
    );
  });

  it('restricts the JSON body keys to the ?columns= list', () => {
    const cache = schema([add]);
    const match = resolveFunction(
      cache,
      'add',
      {
        schema: cache,
        name: 'add',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'add'),
        body: bodyArguments('{"a":1,"b":2}', 'json'),
        media: 'json',
        method: 'POST',
        columnKeys: ['a', ' '],
      },
      'POST',
    );
    assert.deepEqual([...match.named], [['a', 1]]);
    assert.deepEqual(match.declared?.map((argument) => argument.name), []);
    const filtered = resolveFunction(
      cache,
      'add',
      {
        schema: cache,
        name: 'add',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'add'),
        body: bodyArguments('{"a":1,"b":2}', 'json'),
        media: 'json',
        method: 'POST',
        columnKeys: ['a'],
      },
      'POST',
    );
    assert.deepEqual([...filtered.named], [['a', 1]]);
  });

  it('resolves params=single-object onto a routine with one parameter', () => {
    const one = fn({ name: 'one', arguments: [{ name: 'payload', type: 'jsonb' }] });
    const cache = schema([one]);
    const match = resolveFunction(
      cache,
      'one',
      {
        schema: cache,
        name: 'one',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'one'),
        body: { ...bodyArguments('{"A":1}', 'json'), singleObject: true },
        media: 'json',
        method: 'POST',
        singleObject: true,
      },
      'POST',
    );
    assert.deepEqual(match.named.get('payload'), { A: 1 });
    assert.equal(match.jsonBody, true);
    assert.deepEqual(match.argumentKeys, ['a']);

    const unnamedOne = fn({ name: 'unnamed_one', arguments: [{ name: null, type: 'jsonb' }] });
    const cacheU = schema([unnamedOne]);
    const matchU = resolveFunction(
      cacheU,
      'unnamed_one',
      {
        schema: cacheU,
        name: 'unnamed_one',
        query: rpcQueryParameters(new URLSearchParams(), false, cacheU, 'unnamed_one'),
        body: { ...bodyArguments('{"A":1}', 'json'), singleObject: true },
        media: 'json',
        method: 'POST',
        singleObject: true,
      },
      'POST',
    );
    assert.equal(matchU.named.size, 0);
    assert.equal(matchU.jsonBody, true);
    assert.equal(matchU.argumentKeys.length, 1);

    const noParams = fn({ name: 'none', arguments: [] });
    const cache2 = schema([noParams]);
    assert.throws(
      () =>
        resolveFunction(
          cache2,
          'none',
          {
            schema: cache2,
            name: 'none',
            query: rpcQueryParameters(new URLSearchParams(), false, cache2, 'none'),
            body: { ...bodyArguments('{"a":1}', 'json'), singleObject: true },
            media: 'json',
            method: 'POST',
            singleObject: true,
          },
          'POST',
        ),
      (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST202',
    );
  });

  it('resolves an OUT routine to its row columns', () => {
    const out = fn({
      name: 'single_out',
      outParam: true,
      returnType: 'integer',
      arguments: [{ name: 'x', type: 'integer', inParam: false }],
      tableColumns: [{ name: 'num_plus_one', type: 'integer' }],
    });
    const cache = schema([out]);
    const match = resolveFunction(
      cache,
      'single_out',
      {
        schema: cache,
        name: 'single_out',
        query: rpcQueryParameters(new URLSearchParams('x=1'), true, cache, 'single_out'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.deepEqual(match.row, { name: 'single_out', columns: [{ name: 'num_plus_one', type: 'integer' }] });
    assert.deepEqual(match.argumentKeys, ['x']);
  });

  it('keeps the raw declared names and the body document', () => {
    const quoted = fn({
      name: 'quoted_params',
      arguments: [{ name: 'fullname', type: 'text' }],
      rawArgumentNames: ['fullName'],
    });
    const cache = schema([quoted]);
    const match = resolveFunction(
      cache,
      'quoted_params',
      {
        schema: cache,
        name: 'quoted_params',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'quoted_params'),
        body: bodyArguments('{"fullName":"x"}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    assert.deepEqual(match.rawDeclared, ['fullName']);
    assert.equal(match.text, '{"fullName":"x"}');
    assert.equal(match.document, '{"fullName":"x"}');
    assert.equal(match.written?.get('fullname'), 'fullName');
  });

  it('matches a parameterless routine only without arguments', () => {
    const none = fn({ name: 'answer' });
    const cache = schema([none]);
    const match = resolveFunction(
      cache,
      'answer',
      {
        schema: cache,
        name: 'answer',
        query: rpcQueryParameters(new URLSearchParams(), true, cache, 'answer'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.equal(match.fn.name, 'answer');
    assert.equal(
      resolveFunction(
        cache,
        'answer',
        {
          schema: cache,
          name: 'answer',
          query: rpcQueryParameters(new URLSearchParams(), true, cache, 'answer'),
          body: { named: new Map(), raw: null, isJsonObject: false },
          media: 'json',
          method: 'POST',
        },
        'POST',
      ).fn.name,
      'answer',
    );
  });

  it('orders the arguments by declaration when the request names every parameter', () => {
    const ordered = fn({
      name: 'ordered',
      arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'text' }],
    });
    const cache = schema([ordered]);
    const match = resolveFunction(
      cache,
      'ordered',
      {
        schema: cache,
        name: 'ordered',
        query: rpcQueryParameters(new URLSearchParams('b=x&a=1'), true, cache, 'ordered'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.deepEqual(match.declared?.map((argument) => argument.name), ['a', 'b']);
  });

  it('collects the variadic values from a form body', () => {
    const variadic = fn({
      name: 'variadic_param',
      variadic: true,
      arguments: [{ name: 'v', type: 'text[]' }],
    });
    const cache = schema([variadic]);
    const match = resolveFunction(
      cache,
      'variadic_param',
      {
        schema: cache,
        name: 'variadic_param',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'variadic_param'),
        body: bodyArguments('v=hi&v=there', 'form'),
        media: 'form',
        method: 'POST',
      },
      'POST',
    );
    assert.deepEqual(match.variadicValues, ['hi', 'there']);
  });

  it('collects the variadic values from repeated query arguments', () => {
    const variadic = fn({
      name: 'variadic_param',
      variadic: true,
      arguments: [{ name: 'v', type: 'text[]' }],
    });
    const cache = schema([variadic]);
    const match = resolveFunction(
      cache,
      'variadic_param',
      {
        schema: cache,
        name: 'variadic_param',
        query: rpcQueryParameters(new URLSearchParams('v=hi&v=there'), true, cache, 'variadic_param'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.deepEqual(match.variadicValues, ['hi', 'there']);
  });

  it('parses a single-object body that names a parameter', () => {
    const one = fn({ name: 'one', arguments: [{ name: 'payload', type: 'jsonb' }] });
    const cache = schema([one]);
    const match = resolveFunction(
      cache,
      'one',
      {
        schema: cache,
        name: 'one',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'one'),
        body: { ...bodyArguments('{"A":1}', 'json'), singleObject: true },
        media: 'json',
        method: 'POST',
        singleObject: true,
      },
      'POST',
    );
    assert.deepEqual(match.named.get('payload'), { A: 1 });
  });

  it('leaves a named parameterless single-object body empty', () => {
    const one = fn({ name: 'one', arguments: [{ name: null, type: 'jsonb' }] });
    const cache = schema([one]);
    const match = resolveFunction(
      cache,
      'one',
      {
        schema: cache,
        name: 'one',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'one'),
        body: { ...bodyArguments('{"A":1}', 'json'), singleObject: true },
        media: 'json',
        method: 'POST',
        singleObject: true,
      },
      'POST',
    );
    assert.equal(match.named.size, 0);
    assert.equal(match.jsonBody, true);
  });

  it('builds the ambiguity error with the written spelling', () => {
    const a = fn({ name: 'same', arguments: [{ name: 'arg', type: 'integer' }] });
    const b = fn({ name: 'same', arguments: [{ name: 'arg', type: 'xml' }] });
    const error = ambiguous('public', 'same', [a, b], new Map([['arg', 'ARG']]));
    assert.equal(error.status, 300);
    assert.equal(error.code, 'PGRST203');
    assert.match(error.message, /public\.same\(ARG => integer\), public\.same\(ARG => xml\)/);
  });

  it('builds the no-routine error for every media and parameter count', () => {
    const cache = schema([], [], new Map());
    const text = noRpcError(cache, 'f', [], { method: 'POST' as const, media: 'text' }, []);
    assert.equal(String(text.message), 'Could not find the function public.f in the schema cache');
    assert.equal(text.hint, null);
    const xml = noRpcError(cache, 'f', [], { method: 'POST' as const, media: 'xml' }, []);
    assert.match(String(xml.details ?? ''), /single unnamed xml parameter/);
    const bytea = noRpcError(cache, 'f', [], { method: 'POST' as const, media: 'bytea' }, []);
    assert.match(String(bytea.details ?? ''), /single unnamed bytea parameter/);
    const json = noRpcError(cache, 'f', [], { method: 'POST' as const, media: 'json' }, []);
    assert.match(String(json.details ?? ''), /without parameters or with a single unnamed json\/jsonb parameter/);
    const two = noRpcError(cache, 'f', ['a', 'b'], { method: 'POST' as const, media: 'json' }, []);
    assert.match(String(two.details ?? ''), /with parameters a, b or with a single unnamed json\/jsonb parameter/);
    const one = noRpcError(cache, 'f', ['a'], { method: 'GET' as const, media: 'json' }, []);
    assert.match(String(one.details ?? ''), /with parameter a, but no matches/);
  });

  it('hints the closest routine name or parameter list', () => {
    const hello = fn({ name: 'sayhello', arguments: [{ name: 'name', type: 'text' }] });
    const cache = schema([hello]);
    assert.equal(rpcHint(cache, 'sayhello', [], []), 'Perhaps you meant to call the function public.sayhello');
    assert.equal(rpcHint(cache, 'nope', [], []), null);
    assert.equal(
      rpcHint(cache, 'sayhello', ['nam'], [hello]),
      'Perhaps you meant to call the function public.sayhello(name)',
    );
    assert.equal(rpcHint(cache, 'sayhello', ['zzzzzzzzzz'], [hello]), null);
    const unnamed = fn({ name: 'sayhello', arguments: [{ name: null, type: 'text' }] });
    assert.equal(
      rpcHint(schema([unnamed]), 'sayhello', ['text'], [unnamed]),
      'Perhaps you meant to call the function public.sayhello(text)',
    );
  });
});

describe('RPC projection and binding', () => {
  it('projects all columns by default and refuses a scalar result', () => {
    const users = table('users', ['id', 'name']);
    assert.deepEqual(rpcProjection(users, [{ kind: 'column', column: '*', alias: '*' }]), []);
    assert.throws(
      () => rpcProjection(undefined, [{ kind: 'column', column: 'id', alias: 'id' }]),
      (error: unknown) => error instanceof AnygrestError && error.status === 400 && error.code === 'PGRST102',
    );
  });

  it('folds the column case on case-insensitive engines', () => {
    const users = table('users', ['ID', 'NAME']);
    const items = rpcProjection(users, [{ kind: 'column', column: 'id', alias: 'id' }], undefined, 'anygrest_rpc', 'oracle');
    assert.deepEqual(items[0]?.column, 'ID');
    assert.equal(items[0]?.scalar, false);
  });

  it('projects a single scalar column as itself', () => {
    const scalar = table('f', ['value']);
    const items = rpcProjection(scalar, [{ kind: 'column', column: 'value', alias: 'value' }]);
    assert.equal(items[0]?.scalar, true);
    assert.equal(items[0]?.dataType, 'text');
  });

  it('projects a computed column by its qualified name', () => {
    const users = table('users', ['id']);
    const items = rpcProjection(users, [{ kind: 'column', column: 'always_true', alias: 'always_true' }], schema([], [{
      ...users,
      computedColumns: [{ name: 'always_true', functionName: 'always_true', returnType: 'boolean', dataType: 'boolean' }],
    }]));
    assert.equal(items[0]?.computed?.name, 'always_true');
    assert.equal(items[0]?.computedRowType, 'anygrest_rpc::users');
    assert.equal(items[0]?.single, false);
  });

  it('projects the columns of an unnamed setof record by number', () => {
    const record = { name: 'f', columns: [{ name: 'f1' }, { name: 'f2' }], unnamed: true };
    assert.deepEqual(rpcProjection(record, [{ kind: 'column', column: 'f1', alias: 'first' }]), [
      { column: 'f1', as: 'first', single: true, scalar: true },
    ]);
    assert.deepEqual(rpcProjection(record, [{ kind: 'column', column: 'f2', alias: 'second' }]), [
      { column: 'f2', as: 'second', single: true, scalar: true },
    ]);
  });

  it('formats a computed column by its return type', () => {
    const users = table('users', ['id']);
    const items = rpcProjection(users, [
      { kind: 'column', column: 'id', alias: 'id' },
      { kind: 'column', column: 'always_true', alias: 'always_true' },
    ], schema([], [{
      ...users,
      computedColumns: [{ name: 'always_true', functionName: 'always_true', returnType: 'boolean', dataType: 'boolean' }],
    }]));
    assert.deepEqual(rpcProjectedTypes(items), new Map([['always_true', 'boolean']]));
  });

  it('types a JSON path by its last operation and cast', () => {
    const users = table('users', ['id', 'data']);
    const items = rpcProjection(users, [
      {
        kind: 'column',
        column: 'data',
        alias: 'name',
        jsonPath: { operations: [{ kind: 'text', key: 'name' }] },
      } as unknown as SelectNode,
      {
        kind: 'column',
        column: 'data',
        alias: 'raw',
        jsonPath: { operations: [{ kind: 'key', key: 'a' }] },
      } as unknown as SelectNode,
      {
        kind: 'column',
        column: 'data',
        alias: 'n',
        cast: 'integer',
        jsonPath: { operations: [{ kind: 'text', key: 'n' }] },
      } as unknown as SelectNode,
    ]);
    assert.deepEqual(rpcProjectedTypes(items), new Map([
      ['name', 'text'],
      ['raw', 'json'],
      ['n', 'integer'],
    ]));
  });

  it('binds argument values by type', () => {
    assert.equal(argumentBinding(null), null);
    assert.equal(argumentBinding(undefined), null);
    assert.equal(argumentBinding('x'), 'x');
    assert.equal(argumentBinding(3), 3);
    assert.equal(argumentBinding(true), true);
    assert.equal(argumentBinding([1, 'a', 'b"c', 'd\\e']), '{"1","a","b\\"c","d\\\\e"}');
    assert.equal(argumentBinding({ a: 1 }), '{"a":1}');
  });

  it('binds a variadic argument as an array literal', () => {
    assert.equal(variadicBinding(['a', 'b']), '{"a","b"}');
    assert.equal(variadicBinding([['a', 'b']]), '{"a","b"}');
    assert.equal(variadicBinding([{ a: 1 }]), '{"[object Object]"}');
  });

  it('finds the variadic array parameter', () => {
    assert.equal(variadicParam(fn({ name: 'f' })), undefined);
    const textVariadic = fn({
      name: 'f',
      variadic: true,
      arguments: [{ name: 'a', type: 'integer' }, { name: 'v', type: 'text[]' }],
    });
    assert.equal(variadicParam(textVariadic)?.name, 'v');
    const noArray = fn({ name: 'f', variadic: true, arguments: [{ name: 'v', type: 'text' }] });
    assert.equal(variadicParam(noArray), undefined);
  });

  it('names the script and validates argument types', () => {
    assert.equal(scriptName('public', 'neg'), 'public.neg');
    assert.equal(typeOf({ name: 'n', type: 'numeric(10,2)' }), 'numeric(10,2)');
    assert.equal(typeOf({ name: 'n', type: 'integer; drop table x' }), null);
  });

  it('handles array and JSON values', () => {
    assert.equal(arrayValue([1, 2]), '{"1","2"}');
    assert.equal(arrayValue('[1,2]'), '{"1","2"}');
    assert.equal(arrayValue('[not json'), '[not json');
    assert.equal(arrayValue('{a,b}'), '{a,b}');
    assert.equal(arrayValue(5), 5);
  });
});

describe('RPC call SQL per dialect', () => {
  const add = fn({ name: 'add', arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }] });
  const resolve = (cache: SchemaCache, name: string, query: string) =>
    resolveFunction(cache, name, matchQueryString(new URLSearchParams(query), cache, name), 'GET');

  it('calls a named-argument routine on PostgreSQL', () => {
    const cache = schema([add]);
    const call = buildCall(db('postgres'), resolve(cache, 'add', 'a=1&b=2'), 'public');
    assert.equal(call.sql, 'select ("public"."add"("a" := ?, "b" := ?))::text as "t"');
    assert.deepEqual(call.bindings, ['1', '2']);
  });

  it('calls a routine with its declared name and schema on PostgreSQL', () => {
    const quoted = fn({ name: 'quotedfunction', declaredName: 'quotedFunction', schema: 'test' });
    const cache = schema([quoted]);
    const call = buildCall(db('postgres'), resolve(cache, 'quotedfunction', ''), 'public');
    assert.equal(call.sql, 'select ("public"."quotedFunction"())::text as "t"');
    const noSchema = fn({ name: 'noschema' });
    const call2 = buildCall(db('postgres'), resolve(schema([noSchema]), 'noschema', ''), '');
    assert.equal(call2.sql, 'select ("noschema"())::text as "t"');
  });

  it('casts an unnamed argument to its validated type', () => {
    const echo = fn({ name: 'echo', arguments: [{ name: null, type: 'text' }] });
    const cache = schema([echo]);
    const match = resolveFunction(
      cache,
      'echo',
      {
        schema: cache,
        name: 'echo',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'echo'),
        body: { named: new Map(), raw: '"hi"', isJsonObject: false },
        media: 'text',
        method: 'POST',
      },
      'POST',
    );
    const call = buildCall(db('postgres'), match, 'public');
    assert.equal(call.sql, 'select ("public"."echo"(?::text))::text as "t"');
    assert.deepEqual(call.bindings, ['"hi"']);
    const noCast = buildCall(db('mysql', 'mysql2'), match, 'public');
    assert.equal(noCast.sql, 'select * from `echo`(?) as `t`');
    const badType = fn({ name: 'echo', arguments: [{ name: null, type: 'text; drop' }] });
    const badMatch = {
      fn: badType,
      unnamed: badType.arguments[0],
      raw: 'x',
      named: new Map<string, unknown>(),
      jsonBody: false,
      argumentKeys: [],
    };
    assert.equal(buildCall(db('postgres'), badMatch, 'public').sql, 'select ("public"."echo"(?))::text as "t"');
  });

  it('calls a routine with no bound arguments without a parameter list', () => {
    const withDefault = fn({
      name: 'with_default',
      arguments: [{ name: 'name', type: 'text' }],
      hasDefaults: true,
      requiredCount: 0,
    });
    const cache = schema([withDefault]);
    const call = buildCall(db('postgres'), resolve(cache, 'with_default', ''), 'public');
    assert.equal(call.sql, 'select ("public"."with_default"())::text as "t"');
    assert.deepEqual(call.bindings, []);
  });

  it('types json_to_record columns from a numeric-typed JSON body', () => {
    const amount = fn({
      name: 'charge',
      arguments: [{ name: 'amount', type: 'numeric(10,2)' }, { name: 'label', type: 'text' }],
      requiredCount: 2,
    });
    const cache = schema([amount]);
    const match = resolveFunction(
      cache,
      'charge',
      {
        schema: cache,
        name: 'charge',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'charge'),
        body: bodyArguments('{"amount":1.5,"label":"x"}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    const call = buildCall(db('postgres'), match, 'public');
    assert.match(call.sql, /json_to_record/);
    assert.match(call.sql, /"amount" numeric\(10,2\)/);
  });

  it('binds a JSON body positionally on MySQL', () => {
    const amount = fn({
      name: 'charge',
      arguments: [{ name: 'amount', type: 'numeric' }, { name: 'label', type: 'text' }],
      requiredCount: 2,
    });
    const cache = schema([amount]);
    const match = resolveFunction(
      cache,
      'charge',
      {
        schema: cache,
        name: 'charge',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'charge'),
        body: bodyArguments('{"amount":1.5,"label":"x"}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    const call = buildCall(db('mysql', 'mysql2'), match, 'public');
    assert.match(call.sql, /`charge`\(/);
    assert.deepEqual(call.bindings, [1.5, 'x']);
  });

  it('binds array, json and variadic arguments with a cast', () => {
    const total = fn({
      name: 'total',
      variadic: true,
      arguments: [
        { name: 'tags', type: 'text[]' },
        { name: 'meta', type: 'jsonb' },
        { name: 'v', type: 'text[]' },
      ],
    });
    const cache = schema([total]);
    const call = buildCall(
      db('postgres'),
      {
        fn: total,
        named: new Map<string, unknown>([['tags', ['a', 'b']], ['meta', { a: 1 }], ['v', 'x']]),
        variadicValues: ['x', 'y'],
        jsonBody: false,
        argumentKeys: [],
      },
      'public',
    );
    assert.equal(
      call.sql,
      'select ("public"."total"("tags" := ?::text[], "meta" := ?::jsonb, variadic "v" := ?::text[]))::text as "t"',
    );
    assert.deepEqual(call.bindings, ['{"a","b"}', { a: 1 }, '{"x","y"}']);
  });

  it('reads a JSON body through json_to_record on PostgreSQL', () => {
    const quoted = fn({
      name: 'quoted_params',
      arguments: [{ name: 'fullname', type: 'text' }, { name: 'ssn', type: 'text' }],
      rawArgumentNames: ['fullName', 'SSN'],
    });
    const cache = schema([quoted]);
    const match = resolveFunction(
      cache,
      'quoted_params',
      {
        schema: cache,
        name: 'quoted_params',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'quoted_params'),
        body: bodyArguments('{"fullName":"x","SSN":"y"}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    const call = buildCall(db('postgres'), match, 'public');
    assert.equal(
      call.sql,
      'select "t".* from (select ?::json as json_data) pgrst_payload, lateral (select * from json_to_record(pgrst_payload.json_data) as pgrst_body("fullName" text, "SSN" text)) pgrst_body, lateral "public"."quoted_params"("fullName" := "fullName", "SSN" := "SSN") "t"',
    );
    assert.deepEqual(call.bindings, ['{"fullName":"x","SSN":"y"}']);
  });

  it('reads a JSON body as a value when asked for the call result', () => {
    const returnsRecord = fn({
      name: 'returns_record_params',
      returnsRecord: true,
      returnType: 'record',
      arguments: [{ name: 'a', type: 'integer' }],
    });
    const cache = schema([returnsRecord]);
    const match = resolveFunction(
      cache,
      'returns_record_params',
      {
        schema: cache,
        name: 'returns_record_params',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'returns_record_params'),
        body: bodyArguments('{"a":1}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    const call = buildCall(db('postgres'), match, 'public', 'pgrst_call', true);
    assert.match(call.sql, /^select to_jsonb\("public"\."returns_record_params"\("a" := "a"\)\) as "pgrst_call" from \(select \?::json as json_data\)/);
    const scalar = fn({ name: 'scalar_param', arguments: [{ name: 'a', type: 'integer' }] });
    const cache2 = schema([scalar]);
    const match2 = resolveFunction(
      cache2,
      'scalar_param',
      {
        schema: cache2,
        name: 'scalar_param',
        query: rpcQueryParameters(new URLSearchParams(), false, cache2, 'scalar_param'),
        body: bodyArguments('{"a":1}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    const call2 = buildCall(db('postgres'), match2, 'public', 't', true);
    assert.match(call2.sql, /^select \("public"\."scalar_param"\("a" := "a"\)\) as "t" from /);
  });

  it('marks a variadic argument in a JSON body', () => {
    const variadic = fn({
      name: 'variadic_param',
      variadic: true,
      arguments: [{ name: 'v', type: 'text[]' }],
    });
    const cache = schema([variadic]);
    const match = resolveFunction(
      cache,
      'variadic_param',
      {
        schema: cache,
        name: 'variadic_param',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'variadic_param'),
        body: bodyArguments('{"v":["a","b"]}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    const call = buildCall(db('postgres'), match, 'public');
    assert.match(call.sql, /lateral "public"\."variadic_param"\(variadic "v" := "v"\) "t"/);
  });

  it('builds the json_to_record columns from every typed parameter', () => {
    const mixed = fn({
      name: 'mixed',
      arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'text; drop' }, { name: 'c', type: 'text' }],
    });
    const cache = schema([mixed]);
    const match = resolveFunction(
      cache,
      'mixed',
      {
        schema: cache,
        name: 'mixed',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'mixed'),
        body: bodyArguments('{"a":1,"c":"x"}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    const call = buildCall(db('postgres'), match, 'public');
    assert.match(call.sql, /as pgrst_body\("a" integer, "c" text\)/);
  });

  it('builds a PostgreSQL call for an OUT/INOUT row', () => {
    const out = fn({
      name: 'single_out',
      outParam: true,
      returnType: 'integer',
      arguments: [{ name: null, type: 'text', inParam: false }],
      tableColumns: [{ name: 'num_plus_one', type: 'integer' }],
    });
    const cache = schema([out]);
    const match = resolveFunction(
      cache,
      'single_out',
      {
        schema: cache,
        name: 'single_out',
        query: rpcQueryParameters(new URLSearchParams('x=1'), true, cache, 'single_out'),
        body: { named: new Map(), raw: '1', isJsonObject: false },
        media: 'text',
        method: 'POST',
      },
      'POST',
    );
    assert.equal(match.unnamed?.type, 'text');
    assert.equal(match.raw, '1');
    const row = buildCall(db('postgres'), match, 'public', 'pgrst_call');
    assert.equal(row.sql, 'select to_jsonb("pgrst_call") as "pgrst_call" from "public"."single_out"(?::text) as "pgrst_call"');
    const value = buildCall(db('postgres'), match, 'public', 'pgrst_call', true);
    assert.equal(value.sql, 'select to_jsonb("_pgrst_call".*) as "pgrst_call" from (select * from "public"."single_out"(?::text)) as "_pgrst_call"');
  });

  it('builds a PostgreSQL call for a RETURNS TABLE and a RETURNS SETOF record', () => {
    const tableRow = fn({
      name: 'table_row',
      returnType: 'record',
      setReturning: true,
      tableColumns: [{ name: 'id', type: 'integer' }, { name: 'label', type: 'text' }],
    });
    const cache = schema([tableRow]);
    const match = resolveFunction(
      cache,
      'table_row',
      {
        schema: cache,
        name: 'table_row',
        query: rpcQueryParameters(new URLSearchParams(), true, cache, 'table_row'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    const value = buildCall(db('postgres'), match, 'public', 't', true);
    assert.equal(value.sql, 'select to_jsonb("_pgrst_call") as "t" from (select * from "public"."table_row"()) as "_pgrst_call"');
    const row = buildCall(db('postgres'), match, 'public');
    assert.equal(row.sql, 'select * from "public"."table_row"() as "t"');

    const setRecord = fn({ name: 'set_record', returnType: 'record', returnsRecord: true, setReturning: true });
    const cache2 = schema([setRecord]);
    const match2 = resolveFunction(
      cache2,
      'set_record',
      {
        schema: cache2,
        name: 'set_record',
        query: rpcQueryParameters(new URLSearchParams(), true, cache2, 'set_record'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.equal(
      buildCall(db('postgres'), match2, 'public').sql,
      'select to_jsonb("t") as "t" from (select * from "public"."set_record"()) as "t"',
    );
  });

  it('builds a PostgreSQL value call for a json result, a single record and a scalar', () => {
    const jsonFn = fn({ name: 'total', returnType: 'jsonb' });
    const cache = schema([jsonFn]);
    const match = resolveFunction(
      cache,
      'total',
      {
        schema: cache,
        name: 'total',
        query: rpcQueryParameters(new URLSearchParams(), true, cache, 'total'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.equal(buildCall(db('postgres'), match, 'public', 't', true).sql, 'select ("public"."total"())::text as "t"');

    const composite = fn({ name: 'task_row', returnType: 'tasks', composite: true });
    const cache2 = schema([composite]);
    const match2 = resolveFunction(
      cache2,
      'task_row',
      {
        schema: cache2,
        name: 'task_row',
        query: rpcQueryParameters(new URLSearchParams(), true, cache2, 'task_row'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.equal(
      buildCall(db('postgres'), match2, 'public', 't', true).sql,
      'select to_jsonb("public"."task_row"()) as "t"',
    );

    const scalar = fn({ name: 'answer', returnType: 'integer' });
    const cache3 = schema([scalar]);
    const match3 = resolveFunction(
      cache3,
      'answer',
      {
        schema: cache3,
        name: 'answer',
        query: rpcQueryParameters(new URLSearchParams(), true, cache3, 'answer'),
        body: { named: new Map(), raw: null, isJsonObject: false },
        media: 'json',
        method: 'GET',
      },
      'GET',
    );
    assert.equal(
      buildCall(db('postgres'), match3, 'public', 't', true).sql,
      'select ("public"."answer"()) as "t"',
    );
  });

  it('calls MySQL and MariaDB positionally', () => {
    const cache = schema([add]);
    const match = resolve(cache, 'add', 'a=1&b=2');
    assert.equal(buildCall(db('mysql', 'mysql2'), match, 'public').sql, 'select * from `add`(?, ?) as `t`');
    const withSchema = fn({ name: 'f', schema: 'app', arguments: [{ name: 'a', type: 'integer' }] });
    const cache2 = schema([withSchema]);
    const match2 = resolve(cache2, 'f', 'a=1');
    assert.equal(buildCall(db('mariadb', 'mysql2'), match2, 'public').sql, 'select * from `app`.`f`(?) as `t`');
  });

  it('calls SQL Server and Oracle positionally with their quoting', () => {
    const cache = schema([add]);
    const match = resolve(cache, 'add', 'a=1&b=2');
    assert.equal(buildCall(db('mssql', 'mssql'), match, 'public').sql, 'select * from [add](?, ?) as [t]');
    assert.equal(buildCall(db('oracle', 'oracledb'), match, 'public').sql, 'select * from table("add"(?, ?)) "t"');
    const named = fn({ name: 'quotedfunction', declaredName: 'quotedFunction', arguments: [{ name: 'a', type: 'integer' }] });
    const cache2 = schema([named]);
    const match2 = resolve(cache2, 'quotedfunction', 'a=1');
    assert.equal(
      buildCall(db('oracle', 'oracledb'), match2, 'public', 't', true).sql,
      'select ("quotedFunction"(?)) as "t" from dual',
    );
    assert.equal(
      buildCall(db('mssql', 'mssql'), match2, 'public', 't', true).sql,
      'select ([quotedFunction](?)) as [t]',
    );
  });

  it('refuses a positional call that would skip a parameter on every engine', () => {
    const gappy = fn({
      name: 'gappy',
      arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }, { name: 'c', type: 'integer' }],
      hasDefaults: true,
      requiredCount: 1,
    });
    for (const [dialect, client, label] of [
      ['cockroachdb', 'pg', 'CockroachDB'],
      ['mysql', 'mysql2', 'MySQL'],
      ['mariadb', 'mysql2', 'MariaDB'],
      ['mssql', 'mssql', 'SQL Server'],
      ['oracle', 'oracledb', 'Oracle'],
    ] as const) {
      assert.throws(
        () =>
          buildCall(
            db(dialect, client),
            {
              fn: gappy,
              declared: gappy.arguments,
              named: new Map<string, unknown>([['a', '1'], ['c', '3']]),
              jsonBody: false,
              argumentKeys: [],
            },
            'public',
          ),
        (error: unknown) => error instanceof AnygrestError && error.message.includes(`on ${label}: parameter 'b' is omitted but 'c' follows it`),
        dialect,
      );
    }
  });

  it('omits a trailing default on a positional call', () => {
    const withDefault = fn({
      name: 'with_default',
      arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }],
      hasDefaults: true,
      requiredCount: 1,
    });
    const call = buildCall(
      db('mysql', 'mysql2'),
      { fn: withDefault, declared: withDefault.arguments, named: new Map<string, unknown>([['a', '1']]), jsonBody: false, argumentKeys: [] },
      'public',
    );
    assert.equal(call.sql, 'select * from `with_default`(?) as `t`');
    assert.deepEqual(call.bindings, ['1']);
  });

  it('binds a json argument with its cast', () => {
    const take = fn({ name: 'take', arguments: [{ name: 'meta', type: 'jsonb' }] });
    const call = buildCall(
      db('postgres'),
      { fn: take, named: new Map<string, unknown>([['meta', { a: 1 }]]), jsonBody: false, argumentKeys: [] },
      'public',
    );
    assert.equal(call.sql, 'select ("public"."take"("meta" := ?::jsonb))::text as "t"');
    assert.deepEqual(call.bindings, [{ a: 1 }]);
  });
});

describe('RPC read over the call result', () => {
  const users = table('users', ['id', 'name']);
  const routine = fn({ name: 'users_above', arguments: [{ name: 'min_id', type: 'integer' }], returnType: 'users', composite: true, setReturning: true });

  it('reads a call with filters, orders, limit and a count', async () => {
    const dbHandle = queryDb('postgres', () => [{ c: '3' }]);
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const seen: string[] = [];
    const statements: Array<{ sql: string; bindings: readonly unknown[] }> = [];
    const result = await readCall(
      dbHandle,
      call,
      {
        select: [
          { kind: 'column', column: 'id', alias: 'id' },
          { kind: 'column', column: 'name', alias: 'name' },
        ],
        filters: { kind: 'condition', column: 'id', operator: 'gt', value: '1', negated: false } as never,
        orders: [{ column: 'name', ascending: false, nulls: null } as never],
        limit: 5,
        offset: 1,
        count: 'exact',
        single: false,
        explain: async (statement) => {
          statements.push(statement);
          return { plan: true };
        },
      },
      { name: 'users', columns: users.columns, setReturning: true },
      cache,
    );
    assert.deepEqual(result, { rows: [], count: null, total: 0, plan: { plan: true } });
    assert.equal(statements.length, 2);
    assert.match(statements[0]!.sql, /select .*"id" as "id".*"name" as "name".*from \(.*\) as "anygrest_rpc"/);
    assert.match(statements[0]!.sql, /order by "name" desc/);
    assert.match(statements[0]!.sql, /limit \?/);
    assert.match(statements[0]!.sql, /offset \?/);
    assert.match(statements[1]!.sql, /select 1 as "pgrst_count"/);
    seen.push('ok');
  });

  it('explains a call without a count and with a single-row bound', async () => {
    const dbHandle = db('postgres');
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const statements: string[] = [];
    const result = await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'column', column: '*', alias: '*' }],
        filters: null,
        orders: [],
        single: true,
        maxRows: 10,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: users.columns, setReturning: true },
      cache,
    );
    assert.equal(statements.length, 1);
    assert.match(statements[0]!, /limit \?/);
    assert.deepEqual(result.rows, []);
  });

  it('reads an aggregate projection as a grouped read', async () => {
    const dbHandle = db('postgres');
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const statements: string[] = [];
    await readCall(
      dbHandle,
      call,
      {
        select: [
          { kind: 'column', column: 'id', alias: 'id', aggregate: 'count' } as unknown as SelectNode,
          { kind: 'column', column: 'name', alias: 'name' },
        ],
        filters: null,
        orders: [],
        single: false,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: users.columns, setReturning: true },
      cache,
    );
    assert.match(statements[0]!, /count\("id"\) as "id"/);
    assert.match(statements[0]!, /group by "name"/);
  });

  it('reads a call for a single object and for Oracle', async () => {
    const oracle = db('oracle', 'oracledb');
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(oracle, match, 'public');
    const statements: string[] = [];
    await readCall(
      oracle,
      call,
      {
        select: [{ kind: 'column', column: '*', alias: '*' }],
        filters: null,
        orders: [],
        single: false,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: users.columns, singleObject: true },
      cache,
    );
    assert.match(statements[0]!, /from \(.*\)/);
    assert.ok(statements[0]!.includes('table("users_above"'));
  });

  it('applies a computed filter and selects computed columns', async () => {
    const dbHandle = db('postgres');
    const computed = {
      name: 'always_true',
      functionName: 'always_true',
      returnType: 'boolean',
      dataType: 'boolean',
    };
    const usersWithComputed = { ...users, computedColumns: [computed] };
    const cache = schema([routine], [usersWithComputed]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const statements: string[] = [];
    await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'column', column: 'always_true', alias: 'always_true' }],
        filters: { kind: 'condition', column: 'always_true', operator: 'eq', value: 'true', negated: false } as never,
        orders: [],
        single: false,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: users.columns, setReturning: true },
      cache,
    );
    assert.match(statements[0]!, /"always_true"\(anygrest_rpc::users\)/);
    assert.match(statements[0]!, /where/);
  });

  it('reads a json, aggregate and json-path column through their own expressions', async () => {
    const dbHandle = db('postgres');
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const statements: string[] = [];
    await readCall(
      dbHandle,
      call,
      {
        select: [
          { kind: 'column', column: 'id', alias: 'id', jsonPath: { operations: [{ kind: 'text', operand: { key: 'x', index: false } }] } } as unknown as SelectNode,
          { kind: 'column', column: 'name', alias: 'name', jsonPath: { operations: [{ kind: 'text', operand: { key: 'y', index: false } }] } } as unknown as SelectNode,
          { kind: 'column', column: 'name', alias: 'plain' },
        ],
        filters: null,
        orders: [],
        single: false,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: users.columns, setReturning: true },
      cache,
    );
    assert.match(statements[0]!, /to_jsonb\(CAST\(id AS users\)\) ->> 'x' as "id"/);
    assert.match(statements[0]!, /to_jsonb\(CAST\(name AS users\)\) ->> 'y' as "name"/);
  });

  it('reads a scalar call with a json type as text', async () => {
    const dbHandle = db('postgres');
    const total = fn({ name: 'total', returnType: 'jsonb' });
    const cache = schema([total]);
    const match = resolveFunction(cache, 'total', matchQueryString(new URLSearchParams(), cache, 'total'), 'GET');
    const call = buildCall(dbHandle, match, 'public', 'pgrst_scalar', true);
    const statements: string[] = [];
    await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'column', column: 'pgrst_scalar', alias: 'pgrst_scalar' }],
        filters: null,
        orders: [],
        single: false,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'total', columns: [{ name: 'pgrst_scalar', dataType: 'jsonb' }], setReturning: false },
      cache,
    );
    assert.match(statements[0]!, /select "pgrst_scalar" as "pgrst_scalar" from \(select \("public"\."total"\(\)\)::text as "pgrst_scalar"\)/);
  });

  it('joins a computed relationship the result selects', async () => {
    const dbHandle = db('postgres');
    const tasks: TableMeta = { ...users, name: 'tasks', columns: [{ ...users.columns[0]!, name: 'user_id' }] };
    const cache = new SchemaCache(
      dbHandle.knex,
      'postgres',
      new Map<string, TableMeta>([['users', users], ['tasks', tasks]]),
      new Map([['users_above', [routine]]]),
      'public',
    );
    cache.addComputedRelation({
      function: 'public.user_tasks',
      functionSchema: 'public',
      sourceTable: 'users',
      sourceSchema: 'public',
      targetTable: 'tasks',
      targetSchema: 'public',
      single: false,
    });
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const statements: string[] = [];
    await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'relation', table: 'user_tasks', alias: 'user_tasks', children: [], joinType: 'left', orders: [] } as unknown as SelectNode],
        filters: null,
        orders: [],
        single: false,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: users.columns, setReturning: true },
      cache,
    );
    assert.match(statements[0]!, /LEFT JOIN/);
  });

  it('counts the rows the filters select', async () => {
    const dbHandle = queryDb('postgres', () => [{ c: '0' }]);
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const statements: string[] = [];
    await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'column', column: '*', alias: '*' }],
        filters: { kind: 'condition', column: 'id', operator: 'eq', value: '1', negated: false } as never,
        orders: [],
        single: false,
        count: 'planned',
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: users.columns, setReturning: true },
      cache,
    );
    assert.equal(statements.length, 2);
    assert.match(statements[1]!, /select 1 as "pgrst_count"/);
  });

  it('counts the rows of a singular read from the window total and reports 406', async () => {
    const dbHandle = queryDb('postgres', () => [
      { id: 1, name: 'Ada', pgrst_total: '3' },
      { id: 2, name: 'Alan', pgrst_total: '3' },
    ]);
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    await assert.rejects(
      readCall(
        dbHandle,
        call,
        {
          select: [
            { kind: 'column', column: 'id', alias: 'id' },
            { kind: 'column', column: 'name', alias: 'name' },
          ],
          filters: null,
          orders: [],
          single: true,
        },
        { name: 'users', columns: users.columns, setReturning: true },
        cache,
      ),
      (error: unknown) => {
        assert.ok(error instanceof AnygrestError);
        assert.equal(error.status, 406);
        assert.equal(error.code, 'PGRST116');
        assert.match(String(error.details ?? ''), /3 rows/);
        return true;
      },
    );
  });

  it('serializes a scalar json result as text and filters the all-NULL row of a scalar call', async () => {
    const jsonFn = fn({ name: 'total', returnType: 'jsonb' });
    const scalar = table('total', ['value']);
    const dbHandle = queryDb('postgres', () => [{ value: '{"A":1}' }]);
    const cache = schema([jsonFn], [scalar]);
    const match = resolveFunction(cache, 'total', matchQueryString(new URLSearchParams(), cache, 'total'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const result = await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'column', column: 'value', alias: 'value' }],
        filters: null,
        orders: [],
        single: false,
      },
      { name: 'total', columns: [{ name: 'value', dataType: 'jsonb' }], setReturning: false },
      cache,
    );
    assert.deepEqual(result.rows, [{ value: { A: 1 } }]);
    assert.equal(result.total, 1);

    const nullDb = queryDb('postgres', () => [{ value: null }]);
    const nullResult = await readCall(
      nullDb,
      buildCall(nullDb, match, 'public'),
      {
        select: [{ kind: 'column', column: 'value', alias: 'value' }],
        filters: null,
        orders: [],
        single: false,
      },
      { name: 'total', columns: [{ name: 'value', dataType: 'jsonb' }], setReturning: false },
      cache,
    );
    assert.deepEqual(nullResult.rows, []);
  });

  it('projects every column by number for an unnamed set-returning record', async () => {
    const record = { name: 'f', columns: [{ name: 'f1' }, { name: 'f2' }], unnamed: true };
    assert.deepEqual(
      rpcProjection(record, [{ kind: 'column', column: 'f1', alias: 'first' }, { kind: 'column', column: 'f2', alias: 'second' }]).map((item) => [item.column, item.as]),
      [['f1', 'first'], ['f2', 'second']],
    );
    const dbHandle = db('postgres');
    const cache = schema([routine], [users]);
    const match = resolveFunction(cache, 'users_above', matchQueryString(new URLSearchParams('min_id=1'), cache, 'users_above'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const statements: string[] = [];
    await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'column', column: 'f1', alias: 'f1' }],
        filters: null,
        orders: [],
        single: false,
        explain: async (statement) => {
          statements.push(statement.sql);
          return 'plan';
        },
      },
      { name: 'users', columns: [{ name: 'f1' }, { name: 'f2' }], setReturning: true, unnamed: true },
      cache,
    );
    assert.match(statements[0]!, /select "f1" as "t" from/);
  });

  it('reads a composite return type as one row', async () => {
    const compositeFn = fn({ name: 'task_row', returnType: 'tasks', composite: true });
    const tasks = table('tasks', ['id', 'name', 'done']);
    const dbHandle = queryDb('postgres', () => [{ id: 1, name: 'Windows 7', done: true }]);
    const cache = schema([compositeFn], [tasks]);
    const match = resolveFunction(cache, 'task_row', matchQueryString(new URLSearchParams(), cache, 'task_row'), 'GET');
    const call = buildCall(dbHandle, match, 'public');
    const result = await readCall(
      dbHandle,
      call,
      {
        select: [{ kind: 'column', column: '*', alias: '*' }],
        filters: null,
        orders: [],
        single: false,
      },
      { name: 'tasks', columns: tasks.columns, singleObject: true },
      cache,
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]!.id, '1');
    assert.equal(result.rows[0]!.name, 'Windows 7');
  });
});

describe('RPC argument matching', () => {
  it('rejects a call that omits a required parameter', () => {
    const routine = fn({
      name: 'add',
      arguments: [
        { name: 'a', type: 'integer' },
        { name: 'b', type: 'integer' },
      ],
      requiredCount: 2,
    });
    const cache = schema([routine]);
    assert.throws(
      () => resolveFunction(cache, 'add', matchQueryString(new URLSearchParams('a=1'), cache, 'add'), 'GET'),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, 'PGRST202');
        return true;
      },
    );
  });

  it('binds only the parameters a JSON body names, in declaration order', () => {
    const routine = fn({
      name: 'greet',
      arguments: [
        { name: 'a', type: 'text' },
        { name: 'b', type: 'text' },
      ],
      requiredCount: 2,
    });
    const cache = schema([routine]);
    const match = resolveFunction(
      cache,
      'greet',
      {
        schema: cache,
        name: 'greet',
        query: rpcQueryParameters(new URLSearchParams(), false, cache, 'greet'),
        body: bodyArguments('{"b":"x","a":"y"}', 'json'),
        media: 'json',
        method: 'POST',
      },
      'POST',
    );
    assert.deepEqual(match.declared?.map((argument) => argument.name), ['a', 'b']);
    assert.deepEqual([...match.named], [['a', 'y'], ['b', 'x']]);
  });
});
describe('validatedType', () => {
  it('accepts geometry, network and text search base types', async () => {
    const { validatedType } = await import('../src/sql/rpc-types.ts');
    for (const type of ['point', 'line', 'lseg', 'box', 'path', 'polygon', 'circle', 'geometry', 'geography', 'inet', 'cidr', 'bit varying', 'tsvector', 'int4range', 'pg_snapshot', 'bytea']) {
      assert.equal(validatedType(type), type);
    }
    assert.equal(validatedType('integer[]'), 'integer[]');
    assert.equal(validatedType('numeric(8,2)'), 'numeric(8,2)');
    assert.equal(validatedType('public.color'), 'public.color');
    assert.equal(validatedType('bad type!'), null);
    assert.equal(validatedType(null), null);
  });
});