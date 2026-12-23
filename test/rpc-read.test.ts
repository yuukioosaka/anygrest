import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { AnygrestError, translateDbError } from '../src/errors.js';
import type { DbHandle } from '../src/db/knex.js';
import {
  buildCall,
  functionCandidates,
  matchQueryString,
  resolveFunction,
  rpcProjectedTypes,
  rpcProjection,
  rpcQueryParameters,
  scriptName,
  typeOf,
} from '../src/sql/rpc-read.js';
import { validatedType } from '../src/sql/rpc-types.js';
import type { FunctionMeta, SchemaCache, TableMeta } from '../src/db/schema.js';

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

const schema = (functions: FunctionMeta[], tables: TableMeta[] = []): SchemaCache => {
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
  } as unknown as SchemaCache;
};

const column = (name: string) => ({ name, dataType: 'text', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false, foreignKey: null });
const table = (name: string, columns: string[]): TableMeta => ({
  name,
  columns: columns.map(column),
  primaryKey: [columns[0]!],
  forward: [],
  reverse: [],
});

describe('RPC query parameters (K4)', () => {
  it('splits arguments from result controls like pRequestFilter does', () => {
    const search = new URLSearchParams('id=5&id=gt.2&select=id&order=id.asc&limit=3&offset=1');
    const parsed = rpcQueryParameters(search, true, schema([]), 'f');
    assert.equal(parsed.keys.join(','), 'id');
    assert.equal(parsed.args.get('id'), '5');
    assert.ok(parsed.filters, 'the gt.2 value is a filter');
    assert.equal(parsed.orders.length, 1);
    assert.equal(parsed.limit, 3);
    assert.equal(parsed.offset, 1);
  });

  it('parses a filter-looking value on POST as the filter it is', () => {
    // `pRequestFilter` (`QueryParams.hs:259-271`) takes the value as an
    // operator expression for an invoke: an invoke's query string carries no
    // arguments, and `?id=gt.2` filters the rows the call answers.
    const parsed = rpcQueryParameters(new URLSearchParams('id=gt.2'), false, schema([]), 'f');
    assert.equal(parsed.args.get('id'), undefined);
    assert.ok(parsed.filters, 'gt.2 is a filter');
  });

  it('keeps the last value of a repeated argument', () => {
    const parsed = rpcQueryParameters(new URLSearchParams('name=ignored&name=world'), true, schema([]), 'f');
    assert.equal(parsed.args.get('name'), 'world');
  });

  it('rejects a deeply nested select and logic for a routine with PGRST100', () => {
    const deepSelect = `${'a('.repeat(40)}id${')'.repeat(40)}`;
    assert.throws(
      () => rpcQueryParameters(new URLSearchParams({ select: deepSelect }), true, schema([]), 'f'),
      (error: unknown) => {
        const parseError = error as { code?: string; status?: number; message?: string };
        assert.equal(parseError.code, 'PGRST100');
        assert.equal(parseError.status, 400);
        assert.match(parseError.message ?? '', /nesting is deeper than the limit/);
        return true;
      },
    );
    const deepLogic = `or=(${'or=('.repeat(40)}id.eq.1${')'.repeat(40)})`;
    assert.throws(
      () => rpcQueryParameters(new URLSearchParams(deepLogic), false, schema([]), 'f'),
      (error: unknown) => (error as { code?: string }).code === 'PGRST100',
    );
  });
});

describe('RPC overload resolution (K3/K4)', () => {
  it('resolves named arguments to the overload whose parameters exist', () => {
    const one = fn({ name: 'add', arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }] });
    const other = fn({ name: 'add', arguments: [{ name: 'a', type: 'text' }, { name: 'b', type: 'text' }, { name: 'c', type: 'text' }] });
    const resolved = resolveFunction(schema([one, other]), 'add', matchQueryString(new URLSearchParams('a=1&b=2&c=3'), schema([one, other]), 'add'), 'GET');
    assert.equal(resolved.fn.name, 'add');
    assert.equal(resolved.fn.arguments.length, 3); // the (a, b, c) text overload
  });

  it('answers 300 PGRST203 for an ambiguous overload', () => {
    const int = fn({ name: 'same', arguments: [{ name: 'arg', type: 'integer' }, { name: 'num', type: 'integer' }] });
    const xml = fn({ name: 'same', arguments: [{ name: 'arg', type: 'xml' }, { name: 'num', type: 'xml' }] });
    assert.throws(
      () => resolveFunction(schema([int, xml]), 'same', matchQueryString(new URLSearchParams('arg=value&num=value'), schema([int, xml]), 'same'), 'GET'),
      (error: unknown) =>
        error instanceof AnygrestError &&
        error.status === 300 &&
        error.code === 'PGRST203' &&
        error.message ===
          'Could not choose the best candidate function between: public.same(arg => integer, num => integer), public.same(arg => xml, num => xml)',
    );
  });

  it('answers 404 PGRST202 with the PostgREST message and details', () => {
    const hello = fn({ name: 'sayhello', arguments: [{ name: 'name', type: 'text' }] });
    assert.throws(
      () => resolveFunction(schema([hello]), 'sayhello', matchQueryString(new URLSearchParams('nam=Peter'), schema([hello]), 'sayhello'), 'GET'),
      (error: unknown) =>
        error instanceof AnygrestError &&
        error.status === 404 &&
        error.code === 'PGRST202' &&
        error.message === 'Could not find the function public.sayhello(nam) in the schema cache' &&
        error.details === 'Searched for the function public.sayhello with parameter nam, but no matches were found in the schema cache.' &&
        error.hint === 'Perhaps you meant to call the function public.sayhello(name)',
    );
  });

  it('suggests the closest parameter list when the request adds an argument', () => {
    // `RpcSpec` "should not ignore unknown args and fail with 404": the hint
    // comes from `Data.FuzzySet` (gram sizes 3 then 2, Levenshtein scoring,
    // 0.33 minimum), where `(a, b)` scores 0.375 against `(a, b, smthelse)`.
    // A longest-common-substring ratio gives 0.3125 and loses the hint.
    const addThem = fn({ name: 'add_them', arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }] });
    assert.throws(
      () =>
        resolveFunction(
          schema([addThem]),
          'add_them',
          matchQueryString(new URLSearchParams('a=1&b=2&smthelse=blabla'), schema([addThem]), 'add_them'),
          'GET',
        ),
      (error: unknown) =>
        error instanceof AnygrestError &&
        error.status === 404 &&
        error.code === 'PGRST202' &&
        error.hint === 'Perhaps you meant to call the function public.add_them(a, b)',
    );
  });

  it('suggests no function for an unknown name without a close match', () => {
    const hello = fn({ name: 'sayhello', arguments: [{ name: 'name', type: 'text' }] });
    assert.throws(
      () => resolveFunction(schema([hello]), 'nope', matchQueryString(new URLSearchParams(), schema([hello]), 'nope'), 'GET'),
      (error: unknown) =>
        error instanceof AnygrestError &&
        error.message === 'Could not find the function public.nope without parameters in the schema cache' &&
        error.details === 'Searched for the function public.nope without parameters, but no matches were found in the schema cache.' &&
        error.hint === null,
    );
  });
});

describe('RPC argument types (K1)', () => {
  it('validates PostgreSQL type names before they can reach SQL', () => {
    assert.equal(validatedType('numeric(10,2)'), 'numeric(10,2)');
    assert.equal(validatedType('timestamp with time zone'), 'timestamp with time zone');
    assert.equal(validatedType('text[]'), 'text[]');
    assert.equal(validatedType('CHARACTER VARYING(5)'), 'character varying(5)');
    assert.equal(validatedType('integer; drop table users'), null);
    assert.equal(validatedType('integer) as x; select pg_sleep(10); --'), null);
    // A name outside `pg_catalog` is what `format_type()` writes for an enum, a
    // domain or a composite argument (`test.enum_menagerie_type`), so a bare
    // name is accepted; only statement text is refused.
    assert.equal(validatedType('my_unknown_domain'), 'my_unknown_domain');
    assert.equal(validatedType('test.enum_menagerie_type'), 'test.enum_menagerie_type');
    // The quoted part keeps its case: PostgreSQL reads quoted names
    // case-sensitively, while the unquoted parts are folded.
    assert.equal(validatedType('private."Music"'), 'private."Music"');
    assert.equal(validatedType('PRIVATE."Music"'), 'private."Music"');
    assert.equal(validatedType('test.bad type'), null);
    assert.equal(validatedType('a.b; drop table users'), null);
    assert.equal(validatedType('numeric(10,2)[]'), 'numeric(10,2)[]');
    const explicit = fn({ name: 'neg', arguments: [{ name: 'n', type: 'numeric(10,2)' }] });
    assert.equal(typeOf(explicit.arguments[0]!), 'numeric(10,2)');
    assert.equal(scriptName('public', 'neg', explicit.arguments), 'public.neg');
  });
});

describe('RPC call construction (K1)', () => {
  const callDb = (dialect: DbHandle['dialect']): DbHandle => ({
    knex: knex({ client: 'pg', useNullAsDefault: true } as Knex.Config),
    dialect,
  });

  it('calls a CockroachDB routine positionally from the query string', () => {
    const add = fn({ name: 'add', arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }] });
    const match = resolveFunction(
      schema([add]),
      'add',
      matchQueryString(new URLSearchParams('a=1&b=2'), schema([add]), 'add'),
      'GET',
    );
    const call = buildCall(callDb('cockroachdb'), match, 'public');
    assert.equal(call.sql, 'select ("public"."add"(?, ?))::text as "t"');
    assert.deepEqual(call.bindings, ['1', '2']);
  });

  it('binds a CockroachDB call in declaration order, not request order', () => {
    // The request writes `b` first, so `declareArguments` reorders the names
    // for a named call; a positional call must still bind `a` first.
    const mix = fn({
      name: 'mix',
      arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'text' }],
    });
    const match = resolveFunction(
      schema([mix]),
      'mix',
      matchQueryString(new URLSearchParams('b=x&a=1'), schema([mix]), 'mix'),
      'GET',
    );
    const call = buildCall(callDb('cockroachdb'), match, 'public');
    assert.deepEqual(call.bindings, ['1', 'x']);
  });

  it('calls a CockroachDB routine positionally from a JSON body', () => {
    const mix = fn({
      name: 'mix',
      arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'text' }],
    });
    // CockroachDB takes positional arguments only, so a JSON body is bound by
    // position from the request's own document.
    const call = buildCall(
      callDb('cockroachdb'),
      { fn: mix, declared: mix.arguments, named: new Map<string, unknown>([['a', 1], ['b', 'x']]), jsonBody: true, argumentKeys: [], text: '{"a":1,"b":"x"}' },
      'public',
    );
    assert.equal(
      call.sql,
      'select "t".* from (select ?::json as json_data) pgrst_payload, lateral (select * from json_to_record(pgrst_payload.json_data) as pgrst_body("a" integer, "b" text)) pgrst_body, lateral "public"."mix"("a", "b") "t"',
    );
    assert.deepEqual(call.bindings, ['{"a":1,"b":"x"}']);
  });

  it('refuses a CockroachDB call that would skip a parameter', () => {
    const gappy = fn({
      name: 'gappy',
      arguments: [
        { name: 'a', type: 'integer' },
        { name: 'b', type: 'integer' },
        { name: 'c', type: 'integer' },
      ],
      hasDefaults: true,
      requiredCount: 1,
    });
    assert.throws(
      () =>
        buildCall(
          callDb('cockroachdb'),
          { fn: gappy, declared: gappy.arguments, named: new Map<string, unknown>([['a', '1'], ['c', '3']]), jsonBody: false, argumentKeys: [] },
          'public',
        ),
      (error: unknown) =>
        error instanceof AnygrestError &&
        error.status === 400 &&
        error.code === 'PGRST100' &&
        error.message ===
          "Cannot call public.gappy on CockroachDB: parameter 'b' is omitted but 'c' follows it",
    );
  });

  it('keeps PostgreSQL named arguments', () => {
    const add = fn({ name: 'add', arguments: [{ name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }] });
    const match = resolveFunction(
      schema([add]),
      'add',
      matchQueryString(new URLSearchParams('a=1&b=2'), schema([add]), 'add'),
      'GET',
    );
    const call = buildCall(callDb('postgres'), match, 'public');
    // A routine with no declared return type of its own answers one composite,
    // which is read as its JSON text (`funcReturnsSingleComposite`,
    // `QueryBuilder.hs:240`): `SELECT * FROM` would need a row description.
    assert.equal(call.sql, 'select ("public"."add"("a" := ?, "b" := ?))::text as "t"');
    assert.deepEqual(call.bindings, ['1', '2']);
  });

  it('quotes a parameter named like a reserved word', () => {
    // `varchar := 'x'` is `syntax error at or near ":="`, so a routine
    // parameter spelled like a type name must still be quoted
    // (`Security/QueryBuilder.hs` `pgFmtIdent (ppName a)`).
    const varied = fn({
      name: 'varied',
      arguments: [
        { name: 'varchar', type: 'character varying' },
        { name: 'integer', type: 'integer' },
      ],
    });
    const match = resolveFunction(
      schema([varied]),
      'varied',
      matchQueryString(new URLSearchParams('varchar=hi&integer=1'), schema([varied]), 'varied'),
      'GET',
    );
    const call = buildCall(callDb('postgres'), match, 'public');
    assert.equal(call.sql, 'select ("public"."varied"("varchar" := ?, "integer" := ?))::text as "t"');
    assert.deepEqual(call.bindings, ['hi', '1']);
  });

  it('encodes a RETURNS record result as JSON', () => {
    // `record` names no columns, so the catalogue does not mark it composite,
    // but the driver still hands back its `(1,"Windows 7",1)` text form; only
    // `to_jsonb` turns it into the object PostgREST sends (`RpcSpec.hs`
    // "returns a record type").
    const record = fn({ name: 'returns_record', returnType: 'record', returnsRecord: true });
    const match = resolveFunction(schema([record]), 'returns_record', matchQueryString(new URLSearchParams(''), schema([record]), 'returns_record'), 'POST');
    const call = buildCall(callDb('postgres'), match, 'public', 't', true);
    assert.equal(call.sql, 'select to_jsonb("public"."returns_record"()) as "t"');
  });

  it('leaves a scalar result unencoded', () => {
    const scalar = fn({ name: 'ret_integer', returnType: 'integer' });
    const match = resolveFunction(schema([scalar]), 'ret_integer', matchQueryString(new URLSearchParams(''), schema([scalar]), 'ret_integer'), 'POST');
    const call = buildCall(callDb('postgres'), match, 'public', 't', true);
    assert.equal(call.sql, 'select ("public"."ret_integer"()) as "t"');
  });
});

describe('RPC result projection (K4)', () => {
  const users = table('users', ['id', 'name']);
  it('projects the requested columns', () => {
    const projection = rpcProjection(users, [{ kind: 'column', column: 'name', alias: 'name' }]);
    // The column's type travels with the projection, so the driver's text form
    // of the value is formatted the way PostgREST sends it.
    assert.deepEqual(projection, [{ column: 'name', as: 'name', dataType: 'text', single: false, scalar: false }]);
  });

  it('rejects an unknown column with 42703', () => {
    assert.throws(
      () => rpcProjection(users, [{ kind: 'column', column: 'nope', alias: 'nope' }]),
      (error: unknown) => error instanceof AnygrestError && error.code === '42703',
    );
  });

  it('never returns 500 for a scalar result', () => {
    const scalar = table('integer', []);
    assert.throws(
      () => rpcProjection(scalar, [{ kind: 'column', column: 'id', alias: 'id' }]),
      (error: unknown) => error instanceof AnygrestError && error.status === 400,
    );
  });

  // The call's rows arrive as PostgreSQL text (`db/knex.ts`), so `id` would be
  // `"1"` and a computed `boolean` would be `"true"` unless the result is
  // formatted by the column types (`QuerySpec.hs` "computed column on rpc").
  it('formats a computed column by its return type', () => {
    const items = rpcProjection(users, [
      { kind: 'column', column: 'id', alias: 'id' },
      { kind: 'column', column: 'always_true', alias: 'always_true' },
    ], schema([], [{
      ...users,
      computedColumns: [{
        name: 'always_true',
        functionName: 'always_true',
        returnType: 'boolean',
        dataType: 'boolean',
      }],
    }]));
    assert.deepEqual(rpcProjectedTypes(items), new Map([['always_true', 'boolean']]));
  });

  it('has no projected types when only stored columns are selected', () => {
    const items = rpcProjection(users, [{ kind: 'column', column: 'id', alias: 'id' }]);
    assert.equal(rpcProjectedTypes(items), null);
  });
});

describe('RPC: database errors keep their PostgREST translation', () => {
  it('translates a driver failure', () => {
    const error = translateDbError({ code: '23505', message: 'duplicate key value violates unique constraint' }, 'postgres');
    assert.equal(error.status, 409);
    assert.equal(error.code, '23505');
  });
});

describe('RPC: function lookup helpers', () => {
  it('lists the overloads of a name', () => {
    const a = fn({ name: 'f' });
    const b = fn({ name: 'f', arguments: [{ name: 'x', type: 'integer' }] });
    assert.equal(functionCandidates(schema([a, b]), 'F').length, 2);
  });
});








