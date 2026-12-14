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
    // MySQL and MariaDB have no `rename constraint` at all, and `alter table ?
    // rename to ?` is not their spelling either.
    assert.equal(skipReason('mysql', 'alter table x rename to y'), 'rename');
  });
});

describe('statements the fixture produces but psql never does', () => {
  it('does not read a `$` inside a table name as a dollar-quote opener', () => {
    const sql = 'CREATE TABLE do$llar$s (a numeric);\nCREATE TABLE after_it (id int);';
    assert.deepEqual(statements(sql), ['CREATE TABLE do$llar$s (a numeric)', 'CREATE TABLE after_it (id int)']);
  });

  it('keeps the column-name/type split when the column is named after its type', () => {
    const converted = convert('mysql', 'CREATE TABLE m (\n    double double precision not null\n);');
    // `double` is a reserved word in MySQL, so the name is quoted and the type
    // keeps its own spelling.
    assert.match(converted, /`double` double not null/);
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

  it('lifts a column-level reference into a table constraint, which MySQL honours', () => {
    // MySQL parses a column-level `references` and silently discards it, so the
    // table is created without the foreign key and every embed over it fails.
    const converted = convert(
      'mysql',
      'CREATE TABLE projects (\n    id integer primary key,\n    client_id integer REFERENCES clients(id)\n)',
    );
    assert.match(converted, /client_id int,\n.*constraint .*foreign key \(client_id\) references clients \(`id`\)/s);
    assert.doesNotMatch(converted, /client_id int references/i);
  });

  it('keeps a named reference and its `on delete` action on the lifted constraint', () => {
    const converted = convert(
      'mysql',
      'CREATE TABLE c (\n  id int primary key,\n  p int constraint c_p_fkey references p(id) on delete cascade\n)',
    );
    assert.match(converted, /constraint c_p_fkey foreign key \(p\) references p \(`id`\) on delete cascade/i);
  });

  it('leaves a table-level foreign key alone', () => {
    const statement =
      'CREATE TABLE personnages (\n  film_id int not null,\n  constraint p_film_fkey foreign key (film_id) references films(id)\n)';
    const converted = convert('mysql', statement);
    // Its own constraint is already table-level, so nothing is lifted: the one
    // `foreign key` that was there is still the only one.
    assert.equal(converted.match(/foreign key/gi)?.length, 1);
    assert.match(converted, /constraint p_film_fkey foreign key \(film_id\) references films\(id\)/i);
  });

  it('does not quote the keywords of a generated column expression', () => {
    // The expression is indented like a column, and `case` / `when` / `then` are
    // reserved words: quoting them would be a syntax error.
    const converted = convert(
      'mysql',
      "CREATE TABLE foo (\n  a varchar(1),\n  b varchar(16) generated always as (\n      case when a = 'x' then 'y' else 'z' end) stored\n)",
    );
    assert.match(converted, /case when a = 'x' then 'y' else 'z' end/);
  });

  it('names an unnamed table constraint, which Oracle cannot read at all', () => {
    // Oracle reads `constraint foreign key (a) references t (b)` as a column
    // named `constraint` and refuses it with ORA-00902.
    const converted = convert(
      'oracle',
      'create table t (\n  a number not null,\n  constraint foreign key (a) references other ("ID")\n);',
    );
    assert.match(converted, /constraint t_foreign_key_1 foreign key \(a\) references other \("ID"\)/);
    assert.doesNotMatch(converted, /constraint foreign key/);
  });

  it('upper-cases the quoted name of a column named after its own type', () => {
    // Oracle folds an unquoted identifier to upper case, so a backtick-quoted
    // name is both a syntax error and unresolvable.
    const converted = convert('oracle', 'create table t (\n  blob bytea\n);');
    assert.match(converted, /"BLOB" blob/);
    assert.doesNotMatch(converted, /`/);
  });

  it('spells the current timestamp and orders `default` before `not null`', () => {
    const converted = convert(
      'oracle',
      "create table t (\n  created_at timestamp with time zone default now() not null,\n  body text not null default ''\n);",
    );
    assert.match(converted, /default systimestamp not null/i);
    assert.match(converted, /default '' not null/i);
  });

  it('splits a multi-arm `alter table` into one statement per arm', () => {
    const converted = convert(
      'oracle',
      'alter table comments\n  add constraint a foreign key (x) references t(id),\n  add constraint b foreign key (y) references t(id);',
    );
    // Each arm is its own statement, so the table name is repeated.
    assert.match(converted, /references t\(id\);\nalter table comments\n  add constraint b/);
  });

  it('retypes a table written on one line', () => {
    assert.match(convert('oracle', 'create table t ( name text )'), /varchar2\(4000\)/);
  });


  it('leaves a PostgreSQL-family type the alias table omits alone', () => {
    // `postgres` and `cockroachdb` map nothing, and the empty `UNKNOWN_TYPE`
    // erased `bigserial` from every table when the fallback was unconditional.
    const sql = 'CREATE TABLE items (\n    id bigserial primary key\n);';
    assert.match(convert('postgres', sql), /id bigserial primary key/);
    assert.match(convert('cockroachdb', sql), /id bigserial primary key/);
  });

  it('retypes the integer family on every target', () => {
    // `int` missing from an alias table sent the column to `UNKNOWN_TYPE`, so
    // every id became a string and every foreign key to it was retyped too.
    const sql = 'CREATE TABLE chores (\n  id int primary key\n, name text\n, done bool\n);';
    assert.match(convert('mssql', sql), /id int primary key/);
    assert.match(convert('oracle', sql), /id number primary key/);
    assert.match(convert('mysql', sql), /id int primary key/);
  });

  it('skips the statements only PostgreSQL can run', () => {
    assert.equal(
      skipReason('mysql', 'create or replace view test.r as\nselect * from test.r'),
      'recursive view',
    );
    assert.equal(skipReason('mysql', "create table empty_string as select 1 as id, ''::text as s"), 'create table as select');
    assert.equal(skipReason('mysql', "update pg_proc set oid = 'x' where oid = 'y'"), 'catalog write');
    assert.equal(skipReason('mysql', "create index b on bets ((data_json ->>'contractId'))"), 'functional index');
  });
});
