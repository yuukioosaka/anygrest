import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { AnygrestError } from '../src/errors.ts';
import type { TableMeta } from '../src/db/schema.ts';
import {
  assertIdentifier,
  buildSelectList,
  castExpression,
  castItem,
  castTarget,
  columnType,
  computedExpression,
  findColumn,
  jsonColumnToJson,
  jsonExpression,
  projectedAlias,
  selectedColumnNames,
  splitAggregates,
  sqlStringLiteral,
} from '../src/sql/select.ts';
import type { ColumnNode, JsonPath, SelectNode } from '../src/query/ast.ts';
import { column, tableOf } from './fake-knex.ts';

const client = (dialect: string): Knex =>
  knex({ client: dialect, useNullAsDefault: true } as Knex.Config);

const table: TableMeta = tableOf('items', [
  column('id', { dataType: 'int', isPrimaryKey: true }),
  column('name'),
  column('data', { dataType: 'jsonb' }),
  column('a.dotted'),
]);

const sqlOf = (items: Array<string | Knex.Raw>): string =>
  items.map((item) => (typeof item === 'string' ? item : item.toSQL().sql)).join(', ');

describe('assertIdentifier', () => {
  it('rejects control characters and empty names', () => {
    assert.equal(assertIdentifier('ok'), 'ok');
    assert.throws(() => assertIdentifier(''), (error: unknown) => {
      assert.ok(error instanceof AnygrestError);
      assert.equal(error.status, 400);
      assert.match(error.message, /invalid identifier/);
      return true;
    });
    assert.throws(() => assertIdentifier('bad\u0001name'), /invalid identifier/);
  });
});

describe('cast targets per dialect', () => {
  it('maps every type family onto the engine spellings', () => {
    const mysql = client('mysql2');
    for (const type of ['tinyint', 'double precision', 'timestamptz', 'bytea', 'inet', 'money', 'interval', 'oid']) {
      assert.ok(castTarget(mysql, type, 'mysql').length > 0, type);
    }
    const mariadb = client('mysql2');
    for (const type of ['tinyint', 'double precision', 'timestamptz', 'bytea', 'inet', 'money', 'interval', 'oid']) {
      assert.ok(castTarget(mariadb, type, 'mariadb').length > 0, type);
    }
    const mssql = client('mssql');
    for (const type of ['tinyint', 'boolean', 'timestamptz', 'json', 'bytea', 'uuid', 'inet', 'money', 'interval', 'oid']) {
      assert.ok(castTarget(mssql, type, 'mssql').length > 0, type);
    }
    const oracle = client('oracledb');
    for (const type of ['tinyint', 'boolean', 'timestamptz', 'json', 'bytea', 'uuid', 'inet', 'money', 'interval', 'oid']) {
      assert.ok(castTarget(oracle, type, 'oracle').length > 0, type);
    }
  });

  it('accepts an engine-native type name verbatim and rejects unknown ones', () => {
    assert.equal(castTarget(client('mssql'), 'xml', 'mssql'), 'xml');
    assert.equal(castTarget(client('oracledb'), 'binary_float', 'oracle'), 'binary_float');
    assert.throws(() => castTarget(client('mysql2'), 'xml', 'mysql'), (error: unknown) => {
      assert.ok(error instanceof AnygrestError);
      assert.equal(error.code, '42704');
      assert.match(error.message, /type "xml" does not exist/);
      return true;
    });
  });

  it('rejects a cast type that is not a plain type name', () => {
    assert.throws(() => castExpression(client('pg'), 'id', 'text; drop table x', 'x', 'postgres'), (error: unknown) => {
      assert.ok(error instanceof AnygrestError);
      assert.equal(error.status, 400);
      assert.match(error.message, /invalid cast type/);
      return true;
    });
  });

  it('casts to text with a jsonb stamp when the item is forceText', () => {
    assert.equal(castItem(client('pg'), 'id', 'int', 'myId', true), 'id::text::jsonb as "myId"');
    assert.equal(castItem(client('pg'), 'id', 'int', undefined, false), 'id::int');
    assert.equal(castItem(client('mysql2'), 'id', 'int', 'myId', true, 'mysql'), 'CAST(id AS signed) as `myId`');
  });
});

describe('identifier quoting', () => {
  it('keeps a dotted column as one identifier on every dialect', () => {
    const sql = (dialect: string, name: string): string =>
      sqlOf(buildSelectList(table, [{ kind: 'column', column: name, alias: name } as ColumnNode], client(dialect), undefined, [], true, undefined, dialect));
    assert.equal(sql('postgres', 'a.dotted'), '"a.dotted"');
    assert.equal(sql('mysql', 'a.dotted'), '`a.dotted`');
    assert.equal(sql('mssql', 'a.dotted'), '[a.dotted]');
    assert.equal(sql('postgres', 'id'), '"id"');
  });

  it('quotes through the compiler fallback when the client has no wrapIdentifierImpl', () => {
    const fake = {
      client: {
        wrapIdentifier: (value: string, origImpl: (v: string) => string) => `[${origImpl(value)}]`,
      },
      raw: (text: string) => ({ toSQL: () => ({ sql: text }) }),
    } as unknown as Knex;
    const sql = sqlOf(buildSelectList(table, [{ kind: 'column', column: 'a.dotted', alias: 'a.dotted' } as ColumnNode], fake, undefined, [], true, undefined, 'postgres'));
    assert.equal(sql, '["a.dotted"]');
  });
});

describe('column lookup and typing', () => {
  it('throws 42703 naming the requested column when a column does not exist', () => {
    assert.throws(() => findColumn(table, 'missing'), (error: unknown) => {
      assert.ok(error instanceof AnygrestError);
      assert.equal(error.code, '42703');
      assert.match(error.message, /column items\.missing does not exist/);
      return true;
    });
    assert.throws(() => findColumn(table, 'Missing'), /column items\.missing does not exist/);
    const upper = tableOf('upper', [column('ID', { dataType: 'int' })]);
    assert.equal(findColumn(upper, 'id', true).name, 'ID');
  });

  it('returns the catalogue type from columnType', () => {
    const type = columnType(table);
    assert.equal(type('id'), 'int');
    assert.equal(type('missing'), undefined);
    assert.equal(type('A.DOTTED'), undefined);
    const withComputed = columnType({
      columns: [{ name: 'id', dataType: 'int' }],
      computedColumns: [{ name: 'always', returnType: 'boolean' }],
    });
    assert.equal(withComputed('always'), 'boolean');
  });
});

describe('JSON casts and paths', () => {
  it('applies a cast to a JSON path, using jsonb for a json cast', () => {
    const path: JsonPath = { operations: [{ kind: 'text', operand: { key: 'a', index: false } }] };
    const build = (cast: string, alias: string): string =>
      sqlOf(buildSelectList(table, [{ kind: 'column', column: 'data', alias, jsonPath: path, cast } as ColumnNode], client('pg'), undefined, [], true, undefined, 'postgres'));
    assert.match(build('json', 'x'), /AS json \)::jsonb as "x"/);
    assert.match(build('integer', 'n'), /AS integer \) as "n"/);
    assert.doesNotMatch(build('text', ''), / as "text"/);
  });

  it('renders a json expression and decides whether to wrap the column in to_jsonb', () => {
    assert.equal(jsonColumnToJson(column('data', { dataType: 'jsonb' })), false);
    assert.equal(jsonColumnToJson(column('data', { dataType: 'text' })), true);
    assert.equal(jsonColumnToJson(undefined), true);
    const path: JsonPath = { operations: [{ kind: 'text', operand: { key: 'a', index: false } }] };
    assert.match(jsonExpression(client('pg'), 'data', path, 'postgres', true), /to_jsonb\(data\) ->> 'a'/);
    assert.doesNotMatch(jsonExpression(client('mysql2'), 'data', path, 'mysql', true), /to_jsonb/);
    assert.match(jsonExpression(client('mysql2'), 'data', path, 'mariadb', false), /json_extract/i);
    assert.match(jsonExpression(client('pg'), 'data', path), /data ->> 'a'/);
  });

  it('renames a json path that collides with another output name', () => {
    const path: JsonPath = { operations: [{ kind: 'text', operand: { key: 'name', index: false } }] };
    const sql = sqlOf(
      buildSelectList(
        table,
        [
          { kind: 'column', column: 'name', alias: 'name' } as ColumnNode,
          { kind: 'column', column: 'data', alias: 'name', jsonPath: path } as ColumnNode,
        ],
        client('pg'),
        undefined,
        [],
        true,
        undefined,
        'postgres',
      ),
    );
    assert.match(sql, /"name", data ->> 'name' as "name"/);
  });

  it('projects an aggregate over a JSON path and an input cast', () => {
    const path: JsonPath = { operations: [{ kind: 'text', operand: { key: 'a', index: false } }] };
    const sql = sqlOf(
      buildSelectList(
        table,
        [{ kind: 'column', column: 'data', alias: 's', jsonPath: path, inputCast: 'integer', aggregate: 'sum', cast: 'text' } as ColumnNode],
        client('pg'),
        undefined,
        [],
        false,
        undefined,
        'postgres',
      ),
    );
    assert.match(sql, /sum\(CAST\(/);
    assert.match(sql, /AS text\) as "s"/);
  });

  it('computes a column expression with and without a prefix and formatter', () => {
    assert.equal(computedExpression(client('pg'), 'p', { name: 'items' }, { functionName: 'f' }), '"f"("p"."items")');
    assert.equal(computedExpression(client('pg'), undefined, { name: 'items' }, { functionName: 'f' }, 'fmt'), 'fmt("f"(items))');
  });

  it('escapes string literals per dialect', () => {
    assert.equal(sqlStringLiteral('postgres', "a'b\\c"), "'a''b\\c'");
    assert.equal(sqlStringLiteral('mysql', "a'b\\c"), "'a''b\\\\c'");
    assert.equal(sqlStringLiteral('mariadb', "a'b\\c"), "'a''b\\\\c'");
  });
});

describe('projection helpers', () => {
  it('lists selected column names and splits aggregates', () => {
    const select: SelectNode[] = [
      { kind: 'column', column: '*', alias: '*' },
      { kind: 'column', column: 'id', alias: 'id' },
      { kind: 'column', column: 'id', alias: 'c', aggregate: 'count' } as ColumnNode,
      { kind: 'relation', table: 'c', alias: 'c' } as never,
    ];
    assert.deepEqual(selectedColumnNames(select), ['id', 'id']);
    const split = splitAggregates(select);
    assert.equal(split.counts.length, 1);
    assert.equal(split.rest.length, 3);
  });

  it('keeps the first of two aliases and numbers later duplicates', () => {
    const sql = sqlOf(
      buildSelectList(
        table,
        [
          { kind: 'column', column: 'id', alias: 'x' } as ColumnNode,
          { kind: 'column', column: 'name', alias: 'x' } as ColumnNode,
        ],
        client('pg'),
        undefined,
        [],
        true,
        undefined,
        'postgres',
      ),
    );
    assert.match(sql, /"id" as "x", "name" as "x"/);
  });

  it('extracts aliases from raw SQL', () => {
    assert.equal(projectedAlias('select "id" as "x"'), 'x');
    assert.equal(projectedAlias('select id'), null);
    assert.equal(projectedAlias(''), null);
  });
});
