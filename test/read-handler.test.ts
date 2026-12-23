import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import type { Database } from '../src/db/knex.ts';
import type { ComputedRelationMeta, RelationMeta, RelationReference, SchemaCache, TableMeta } from '../src/db/schema.ts';
import { AnygrestError } from '../src/errors.ts';
import { parseQuery } from '../src/query/parser.ts';
import {
  deleteOwn,
  estimatedCount,
  handlerStatement,
  missingRelationHint,
  type ComputedJoin,
} from '../src/sql/read.ts';

const column = (name: string, dataType = 'text'): TableMeta['columns'][number] =>
  ({ name, dataType, nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false, foreignKey: null }) as TableMeta['columns'][number];

const table = (name: string, columns: string[] = ['id', 'name'], extra: Partial<TableMeta> = {}): TableMeta =>
  ({
    name,
    kind: 'table',
    columns: columns.map((entry) => column(entry)),
    primaryKey: [columns[0] ?? 'id'],
    forward: [],
    reverse: [],
    ...extra,
  }) as unknown as TableMeta;

function schemaOf(tables: TableMeta[], lookup = new Map<string, TableMeta>()): SchemaCache {
  const byName = new Map(tables.map((entry) => [entry.name, entry]));
  const schema = {
    schema: 'public',
    table: (name: string) => byName.get(name) ?? lookup.get(name),
    tables: byName,
  };
  return schema as unknown as SchemaCache;
}

describe('handlerStatement', () => {
  let database: Database;
  let schema: SchemaCache;

  before(async () => {
    database = { knex: createSqliteKnex(), dialect: 'sqlite' };
    await seedDemo(database.knex);
    schema = {
      schema: 'public',
      table: (name: string) => {
        if (name !== 'users') return undefined;
        return table('users', ['id', 'name', 'email', 'bio', 'created_at']);
      },
      outputFormatter: () => null,
      textParser: () => null,
      jsonParser: () => null,
    } as unknown as SchemaCache;
  });

  after(async () => {
    await database.knex.destroy();
  });

  const query = (text: string) => parseQuery(new URLSearchParams(text));

  it('refuses an unknown relation with PGRST205', () => {
    assert.throws(
      () => handlerStatement(database, schema, 'nope', 'public.agg', query('')),
      (error: unknown) => error instanceof AnygrestError && error.status === 404 && error.code === 'PGRST205',
    );
  });

  it('writes the aggregate call over the pgrst_source CTE', () => {
    const statement = handlerStatement(database, schema, 'users', '"public"."agg"', query('select=id,name&id=eq.1&order=id.asc&limit=2&offset=1'));
    assert.match(statement.sql, /^WITH pgrst_source AS \(select `id`, `name` from `users` where \(`id` = \?\) order by `id` asc limit \? offset \?\) SELECT \("public"\."agg"\(_postgrest_t::`public`\.`users`\)\)::text FROM pgrst_source AS _postgrest_t$/);
    assert.deepEqual(statement.bindings, ['1', 2, 1]);
  });

  it('renders an anyelement aggregate over the row itself', () => {
    const statement = handlerStatement(database, schema, 'users', '"public"."any_agg"', query(''), {
      builtin: 'aggregate',
      anyElement: true,
    });
    assert.match(statement.sql, /SELECT \("public"\."any_agg"\(_postgrest_t\)\)::text FROM pgrst_source AS _postgrest_t$/);
  });

  it('renders the geojson FeatureCollection handler', () => {
    const statement = handlerStatement(database, schema, 'users', 'ignored', query(''), { builtin: 'geojson' });
    assert.match(statement.sql, /SELECT json_build_object\('type', 'FeatureCollection', 'features', coalesce\(json_agg\(ST_AsGeoJSON\(_postgrest_t\)::json\), '\[\]'\)\) FROM pgrst_source AS _postgrest_t$/);
  });

  it('renders the csv handler with its header and body aggregate', () => {
    const statement = handlerStatement(database, schema, 'users', 'ignored', query(''), { builtin: 'csv' });
    assert.match(statement.sql, /json_object_keys\(r\)::text AS k/);
    assert.match(statement.sql, /\|\| chr\(10\) \|\| coalesce\(string_agg\(substring\(_postgrest_t::text/);
  });

  it('renders the json handler as json_agg over the rows', () => {
    const statement = handlerStatement(database, schema, 'users', 'ignored', query(''), { builtin: 'json' });
    assert.match(statement.sql, /SELECT coalesce\(json_agg\(_postgrest_t\), '\[\]'\) FROM pgrst_source AS _postgrest_t$/);
  });

  it('applies only the filters that target the relation columns', () => {
    const statement = handlerStatement(database, schema, 'users', '"public"."agg"', query('id=eq.3'));
    assert.deepEqual(statement.bindings, ['3']);
    const none = handlerStatement(database, schema, 'users', '"public"."agg"', query(''));
    assert.deepEqual(none.bindings, []);
  });
});

describe('estimatedCount', () => {
  it('keeps the table total when the cap was not reached', () => {
    assert.equal(estimatedCount(4, 10, 99), 4);
    assert.equal(estimatedCount(10, 10, 99), 10);
  });

  it('uses the planner guess when the page was capped', () => {
    assert.equal(estimatedCount(11, 10, 50), 50);
    assert.equal(estimatedCount(11, 10, 12), 12);
  });

  it('compares the guess against the total on an uncapped server', () => {
    assert.equal(estimatedCount(4, undefined, 5), 5);
    assert.equal(estimatedCount(4, undefined, 2), 4);
  });
});

describe('deleteOwn', () => {
  it('removes an own key without touching the prototype chain', () => {
    const row: Record<string, unknown> = {};
    Object.defineProperty(row, '__proto__', { value: 7, enumerable: true, writable: true, configurable: true });
    deleteOwn(row, '__proto__');
    assert.equal(Object.hasOwn(row, '__proto__'), false);
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    deleteOwn(row, 'toString');
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
  });
});

describe('missingRelationHint', () => {
  const relation = (sourceTable: string, targetTable: string): RelationMeta =>
    ({
      sourceTable,
      targetTable,
      sourceColumn: 'id',
      targetColumn: 'id',
      cardinality: 'many',
      columns: [{ column: 'id', foreignColumn: 'id' }],
    }) as unknown as RelationMeta;

  it('suggests a related table close to the written name', () => {
    const parent = table('users', ['id'], { forward: [relation('users', 'posts')] });
    assert.equal(missingRelationHint(parent, 'post'), "Perhaps you meant 'posts' instead of 'post'.");
  });

  it('suggests the parent table itself when the parent is not a relation of the schema', () => {
    const parent = table('userz', ['id']);
    const schema = { table: () => undefined, tables: new Map([['users', table('users')]]) };
    assert.equal(missingRelationHint(parent, 'zzzzzzzzzz', schema as never), "Perhaps you meant 'users' instead of 'userz'.");
  });

  it('returns no hint when nothing is close enough', () => {
    const parent = table('users', ['id']);
    assert.equal(missingRelationHint(parent, 'qqqqqqqqqqqq'), null);
    // The parent is a relation of the schema: the parent suggestion does not run.
    const schema = { table: (name: string) => (name === 'users' ? table('users') : undefined), tables: new Map() };
    assert.equal(missingRelationHint(parent, 'qqqqqqqqqqqq', schema as never), null);
  });

  it('gives no suggestion for a child that already names a relation', () => {
    const parent = table('users', ['id'], { reverse: [relation('posts', 'users')] });
    // An exact match is excluded: the hint problem is not a typo.
    assert.equal(missingRelationHint(parent, 'POSTS'), null);
});
  });

// The computed-embed helpers below are pure: they build a `ComputedJoin` and
// the row folding that goes with it.
describe('computed relation helpers', () => {
  const relationNode = (alias: string, tableName: string, children: unknown[] = []): never =>
    ({ kind: 'relation', alias, table: tableName, children }) as never;

  const computedSchema = (): SchemaCache => {
    const users = table('users', ['id', 'name']);
    const computed: ComputedRelationMeta = {
      function: 'public.greeting',
      sourceTable: 'users',
      targetTable: 'greeting',
      single: true,
    };
    const result = table('greeting', ['id', 'text']);
    const byName = new Map([
      ['users', users],
      ['greeting', result],
    ]);
    return {
      schema: 'public',
      dialect: 'postgres',
      table: (name: string) => byName.get(name),
      computedRelations: (name: string) => (name === 'users' ? [computed] : []),
    } as unknown as SchemaCache;
  };

  it('computedRelationOf finds the computed relationship of a parent table', async () => {
    const { computedRelationOf } = await import('../src/sql/read.ts');
    const schema = computedSchema();
    assert.equal(computedRelationOf(schema, table('users'), relationNode('greeting', 'greeting'))?.function, 'public.greeting');
    assert.equal(computedRelationOf(schema, table('users'), relationNode('nope', 'nope')), undefined);
    assert.equal(computedRelationOf(schema, table('unknown'), relationNode('greeting', 'greeting')), undefined);
  });

  it('computedColumnAlias and joinJoinAlias name the join and its value', async () => {
    const { computedColumnAlias, joinJoinAlias } = await import('../src/sql/read.ts');
    const join = { relation: relationNode('greeting', 'greeting') } as unknown as ComputedJoin;
    assert.equal(computedColumnAlias(join), 'anygrest_cr_greeting');
    assert.equal(joinJoinAlias(join), 'anygrest_join_greeting');
  });

  it('stripComputedColumns removes the join aliases from rows', async () => {
    const { computedColumnAlias, stripComputedColumns } = await import('../src/sql/read.ts');
    const join = { relation: relationNode('greeting', 'greeting') } as unknown as ComputedJoin;
    const rows = [{ id: 1, [computedColumnAlias(join)]: '{"text":"hi"}' }];
    stripComputedColumns([join], rows);
    assert.deepEqual(rows, [{ id: 1 }]);
    stripComputedColumns([], [{ id: 1 }]);
  });

  it('stripUnrequested keeps only the names the select asks for', async () => {
    const { stripUnrequested } = await import('../src/sql/read.ts');
    const rows = [{ id: 1, name: 'Ada', extra: true }];
    stripUnrequested(rows, [{ kind: 'column', column: 'id', alias: 'id' }]);
    assert.deepEqual(rows, [{ id: 1 }]);
    const starred = [{ id: 1, name: 'Ada' }];
    stripUnrequested(starred, [{ kind: 'column', column: '*', alias: '*' }]);
    assert.deepEqual(starred, [{ id: 1, name: 'Ada' }]);
    const embedded = [{ id: 1, child: [{ id: 2, hidden: true }], other: [{ id: 3, hidden: true }] }];
    stripUnrequested(embedded, [
      { kind: 'column', column: 'id', alias: 'id' },
      { kind: 'relation', alias: 'child', table: 'child', joinType: 'left', orders: [], children: [{ kind: 'column', column: 'id', alias: 'id' }] },
      { kind: 'relation', alias: 'other', table: 'other', joinType: 'left', orders: [], children: [{ kind: 'column', column: '*', alias: '*' }] },
    ]);
    assert.deepEqual(embedded, [{ id: 1, child: [{ id: 2 }], other: [{ id: 3, hidden: true }] }]);
  });

  it('foldComputedJoin renders a to-one and a to-many call result on its parents', async () => {
    const { computedColumnAlias, foldComputedJoin } = await import('../src/sql/read.ts');
    const schema = computedSchema();
    const single: ComputedJoin = {
      relation: relationNode('greeting', 'greeting', [{ kind: 'column', column: 'id', alias: 'id' }]) as never,
      child: schema.table('greeting')!,
      single: true,
      call: () => 'call()',
      havingBindings: () => [],
      from: () => 'from()',
    };
    const many: ComputedJoin = { ...single, single: false, relation: relationNode('greetings', 'greeting', [{ kind: 'column', column: 'id', alias: 'id' }]) as never };
    const rows = [
      {
        id: 1,
        [computedColumnAlias(single)]: { id: 1, text: 'hi' },
        [computedColumnAlias(many)]: [
          { id: 1, text: 'hi' },
          { id: 2, text: 'yo' },
        ],
      },
      { id: 2, [computedColumnAlias(single)]: null, [computedColumnAlias(many)]: [] },
    ];
    foldComputedJoin(single, rows);
    foldComputedJoin(many, rows);
    assert.deepEqual(rows[0]!.greeting, { id: 1 });
    assert.deepEqual(rows[0]!.greetings, [{ id: 1 }, { id: 2 }]);
    assert.equal(rows[1]!.greeting, undefined);
    assert.deepEqual(rows[1]!.greetings, []);
  });
});

describe('relation reference helpers', () => {
  it('relation references resolve through the schema', async () => {
    const { findFilteredRelation } = await import('../src/sql/read.ts');
    const parent = table('users', ['id'], {
      forward: [
        {
          sourceTable: 'users',
          targetTable: 'posts',
          sourceColumn: 'id',
          targetColumn: 'user_id',
          cardinality: 'many',
          columns: [{ column: 'id', foreignColumn: 'user_id' }],
        } as unknown as RelationMeta,
      ],
    });
    const schema = schemaOf([parent]);
    const select = [{ kind: 'relation', alias: 'posts', table: 'posts', children: [] }] as never;
    assert.equal(findFilteredRelation(schema, 'users', select, ['posts'])?.alias, 'posts');
    assert.equal(findFilteredRelation(schema, 'users', select, ['missing']), undefined);
  });


});

// The remaining pure helpers are exercised through a minimal fake schema.
describe('filtered relation lookup', () => {
  it('finds a relation by its path through nested embeds', async () => {
    const { findFilteredRelation } = await import('../src/sql/read.ts');
    const users = table('users', ['id']);
    const posts = table('posts', ['id', 'user_id']);
    const comments = table('comments', ['id', 'post_id']);
    const schema = { schema: 'public', table: (name: string) => ({ users, posts, comments })[name as 'users'] } as never;
    const select = [
      {
        kind: 'relation',
        alias: 'posts',
        table: 'posts',
        children: [{ kind: 'relation', alias: 'comments', table: 'comments', children: [] }],
      },
    ] as never;
    assert.equal(findFilteredRelation(schema, 'users', select, ['posts'])?.alias, 'posts');
    assert.equal(findFilteredRelation(schema, 'users', select, ['posts', 'comments'])?.alias, 'comments');
    assert.equal(findFilteredRelation(schema, 'users', select, ['posts', 'nope']), undefined);
    assert.equal(findFilteredRelation(schema, 'users', select, []), undefined);
    assert.equal(findFilteredRelation(schema, 'users', select, ['nope']), undefined);
  });
});





