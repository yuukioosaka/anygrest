import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { convert, skipReason, statements } from './integration/upstream-fixtures.ts';

/**
 * The converter feeds the upstream `test/spec/fixtures` to a non-PostgreSQL
 * engine, so the statement splitter has to agree with psql about where a
 * statement ends. The fixture is deliberately full of awkward names
 * (`"Escap3e;"`, `"SPECIAL ""@/\#~_-"`), and getting this wrong silently drops
 * or merges a table rather than failing loudly.
 */
describe('splitting the upstream fixtures', () => {
  it('keeps a `;` inside a quoted identifier with the statement', () => {
    const sql = 'CREATE TABLE "Escap3e;" (id integer);\nCREATE TABLE other (id integer);';
    const list = statements(sql);
    assert.deepEqual(list, ['CREATE TABLE "Escap3e;" (id integer)', 'CREATE TABLE other (id integer)']);
  });

  it('reads `""` inside a quoted identifier as a literal quote', () => {
    const sql = 'CREATE TABLE "SPECIAL ""@/\\#~_-" (id integer);';
    assert.deepEqual(statements(sql), ['CREATE TABLE "SPECIAL ""@/\\#~_-" (id integer)']);
  });

  it('keeps a `;` inside a string literal with the statement', () => {
    const sql = "insert into items values ('a;b');\ninsert into items values ('c');";
    assert.deepEqual(statements(sql), ["insert into items values ('a;b')", "insert into items values ('c')"]);
  });

  it('keeps a function body whole, including its inner semicolons', () => {
    const sql = 'create function f() returns void as $$ begin perform 1; end; $$ language plpgsql;\ncreate table t (id int);';
    const list = statements(sql);
    assert.equal(list.length, 2);
    assert.match(list[0]!, /\$\$ begin perform 1; end; \$\$/);
  });

  it('does not let a `--` comment end a statement early', () => {
    const sql = 'create table t (\n  id int -- a comment ; here\n);';
    assert.deepEqual(statements(sql), ['create table t (\n  id int -- a comment ; here\n)']);
  });
});

describe('converting a quoted identifier for another engine', () => {
  it('rewrites `"Escap3e;"` to the target spelling without dropping the name', () => {
    const converted = convert('mysql', 'CREATE TABLE "Escap3e;" (id integer);');
    assert.match(converted, /`Escap3e;`/);
  });

  it('brackets the same name for SQL Server', () => {
    const converted = convert('mssql', 'CREATE TABLE "Escap3e;" (id integer);');
    assert.match(converted, /\[Escap3e;\]/);
  });

  it('skips what the target has no equivalent for', () => {
    assert.equal(skipReason('mysql', 'create function test.f() returns int as $$ select 1; $$ language sql'), 'function');
    assert.equal(skipReason('mssql', 'alter table x rename to y'), 'rename');
    assert.equal(skipReason('mysql', 'alter table x rename to y'), undefined);
  });
});

describe('statements the fixture produces but psql never does', () => {
  it('does not read a `$` inside a table name as a dollar-quote opener', () => {
    const sql = 'CREATE TABLE do$llar$s (a numeric);\nCREATE TABLE after_it (id int);';
    assert.deepEqual(statements(sql), ['CREATE TABLE do$llar$s (a numeric)', 'CREATE TABLE after_it (id int)']);
  });

  it('keeps the column-name/type split when the column is named after its type', () => {
    const converted = convert('mysql', 'CREATE TABLE m (\n    double double precision not null\n);');
    assert.match(converted, /double double not null/);
  });

  it('drops `alter table only`, which is PostgreSQL inheritance syntax', () => {
    const converted = convert('mysql', 'alter table only comments add constraint c check (n > 0);');
    assert.doesNotMatch(converted, /\bonly\b/);
  });

  it('drops a schema a target would read as a database name', () => {
    const converted = convert('mysql', 'alter table x add constraint f foreign key (a) references private.articles(id);');
    assert.doesNotMatch(converted, /private\./);
  });

  it('skips declarative partitioning, which the targets spell differently', () => {
    assert.equal(skipReason('mysql', 'create table car_models_2021 partition of car_models for values in (2021)'), 'partition');
  });
});
