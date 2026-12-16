import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { convert, cutAtArrayColumns, copyFromStdin, identityWrap, padDefaults, skipReason, statements, valuesFromSeries } from './integration/upstream-fixtures.ts';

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

  it('copies a partition child into a table of its own, since no target has declarative partitioning', () => {
    const child = 'create table car_models_2021 partition of car_models for values in (2021)';
    assert.equal(skipReason('mysql', child), undefined);
    // The child itself is left for `withPartitionTables`, which needs the
    // parent's column list; it becomes a copy of the parent's rows.
    assert.equal(convert('mysql', child), child);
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

  it('spells the current timestamp `getdate()` for SQL Server', () => {
    const converted = convert('mssql', 'create table t (\n  created_at datetimeoffset default now() not null\n);');
    assert.match(converted, /default getdate\(\)/i);
    assert.doesNotMatch(converted, /\bnow\s*\(/i);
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
    assert.equal(skipReason('mysql', 'create table t as select other.answer as answer'), 'create table as select');
    assert.equal(skipReason('mysql', "update pg_proc set oid = 'x' where oid = 'y'"), 'catalog write');
    assert.equal(skipReason('mysql', "create index b on bets ((data_json ->>'contractId'))"), 'functional index');
  });
});
describe('replaying the upstream data on the other engines', () => {
  const schema = [
    'create table t (',
    '  id int not null,',
    '  name text,',
    "  tag varchar(4) default 'new' not null",
    ');',
  ].join('\n');

  it('fills an omitted column only where a default makes the omission replayable', () => {
    // `id` carries no default, so only the last-column-tag case is padded; a
    // table whose `not null` columns all have defaults is what the fixture's
    // short rows rely on.
    // Every defaulted column is written before the columns the row named, so
    // the row keeps its own values in the columns they belong to.
    const converted = padDefaults('mysql', "insert into t (id, name, tag) values (1, 'One');", schema);
    assert.equal(converted, "insert into t (`tag`, `id`, `name`) values ('new', 1, 'One');");
    const all = 'create table d (\n  id int default 1 not null,\n  name text default \'x\'\n);';
    assert.match(padDefaults('mysql', "insert into d (id, name) values (2);", all), /values \('x', 2\);/);
    assert.match(padDefaults('mysql', "insert into d (id, name) values (2);", all), /values \('x', 2\);/);
  });

  it('writes the omitted trailing value instead of a short row', () => {
    // MySQL compares the value count against the column list, so a row that
    // stops early is `1136` even though PostgreSQL would have used the default.
    const all = 'create table p (\n  id int default 1 not null,\n  name text default \'x\' not null\n);';
    const converted = padDefaults('mysql', "insert into p (id, name) values (2);", all);
    assert.match(converted, /values \('x', 2\);/);
  });

  it('leaves a row that already writes every value alone', () => {
    const sql = "insert into t (id, name, tag) values (1, 'One', 'new');";
    assert.equal(padDefaults('mysql', sql, schema), sql);
  });

  it('is idempotent', () => {
    const once = padDefaults('mysql', "insert into t (id, name, tag) values (1, 'One');", schema);
    assert.equal(padDefaults('mysql', once, schema), once);
  });

  it('brackets an identity insert that already carries a column list', () => {
    // `columnListPass` writes the list first, and SQL Server still refuses an
    // explicit identity value until `IDENTITY_INSERT` is on for that table.
    const schema = ['create table items (\n  id bigint identity(1,1) primary key\n)'];
    const wrapped = identityWrap(schema, 'INSERT INTO items (id) values (1);\nGO\n');
    assert.match(wrapped, /SET IDENTITY_INSERT items ON;\nGO\nINSERT INTO items \(id\) values \(1\);\nGO\nSET IDENTITY_INSERT items OFF;/);
  });

  it('gives the column list to an identity insert that has none', () => {
    const schema = ['create table items (\n  id bigint identity(1,1) primary key\n  name text\n)'];
    const wrapped = identityWrap(schema, 'INSERT INTO items VALUES (1, \'x\');\nGO\n');
    assert.match(wrapped, /INSERT INTO items \(id, name\) VALUES/);
  });

  it('leaves an insert into a table without an identity column alone', () => {
    const schema = ['create table authors (\n  id bigint primary key\n)'];
    assert.equal(identityWrap(schema, 'INSERT INTO authors (id) values (1);\nGO\n'), 'INSERT INTO authors (id) values (1);\n');
  });

  it('reads a `copy ... from stdin` block as rows', () => {
    const sql = [
      'copy "Server Today" (cHostname, cPurpose, cCompany) from stdin;',
      'server1\tpurpose1\tcompany1',
      'server2\tpurpose2\tcompany2',
      '\\.',
    ].join('\n');
    const converted = copyFromStdin('mysql', sql);
    assert.match(converted, /INSERT INTO "Server Today" \(`cHostname`, `cPurpose`, `cCompany`\) values \('server1', 'purpose1', 'company1'\), \('server2', 'purpose2', 'company2'\)/);
    assert.doesNotMatch(converted, /from stdin|\\\./);
  });

  it('expands a generate_series insert into literal rows', () => {
    const converted = valuesFromSeries(
      'mysql',
      "insert into private.player\nselect 'player ' || i as name\nfrom generate_series(1, 3) as i;",
    );
    assert.match(converted, /values \('player 1'\), \('player 2'\), \('player 3'\)/);
  });
});

/**
 * `create table t as select ...` cannot run on any target, so the fixture's one
 * CTAS (`empty_string`) becomes a table plus the insert that fills it. Getting
 * this wrong leaves a table the specs read missing outright.
 */
/**
 * An array column becomes its element type on every non-PostgreSQL target, and
 * the `'{1,2}'` literal it would receive is one no engine can convert. The cut
 * keeps the columns before the first array and drops an insert that would put
 * an array anywhere else, so the table still exists and still holds its rows.
 */
describe('cutting rows before an array column', () => {
  const schema = [
    'create table complex_items (id bigint, name text, settings json, arr_data integer[], "field-with_sep" integer default 1 not null)',
    'create table entities (id integer primary key, name text, arr integer[], text_search_vector tsvector)',
    'create table arrays (id int primary key, numbers int[], numbers_mult int[][])',
    'create table bitchar_with_length (bit bit(5), char char(5), bit_arr bit(5)[], char_arr char(5)[])',
  ];
  for (const statement of schema) convert('oracle', statement);

  it('keeps the columns before the array and drops the rest of the row', () => {
    const out = cutAtArrayColumns(
      'insert into complex_items (id, name, settings, arr_data, "field-with_sep") values (3, \'Three\', \'{"foo":1}\', \'{1,2,3}\', 3);',
    );
    assert.match(out, /insert into complex_items \(id, name, settings\) values \(3, 'Three', '\{"foo":1\}'\);/);
  });

  it('cuts a row whose header is the full table, and one already cut', () => {
    const full = cutAtArrayColumns(
      "INSERT INTO entities (id, name, arr, text_search_vector) values (1, 'entity 1', '{1}', ''bar'':1');",
    );
    assert.match(full, /insert into entities \(id, name\) values \(1, 'entity 1'\)/);
    const already = cutAtArrayColumns("insert into entities (id, name) values (2, 'entity 2');");
    assert.equal(already, ';');
  });

  it('cuts every row of a multi-row values list', () => {
    const out = cutAtArrayColumns(
      "INSERT INTO arrays (id, numbers, numbers_mult) values (0, '{1,2,3}', '{{1}}'), (1, '{4}', '{{2}}');",
    );
    assert.match(out, /insert into arrays \(id\) values \(0\), \(1\);/);
  });

  it('keeps only the columns before an array that leads the table', () => {
    const out = cutAtArrayColumns(
      "INSERT INTO bitchar_with_length (bit, char, bit_arr, char_arr) values ('00000', 'aaaaa', '{0}', '{a}');",
    );
    assert.match(out, /insert into bitchar_with_length \(bit, `char`\) values \('00000', 'aaaaa'\);/);
  });

  it('quotes a hyphenated column the way each target spells it', () => {
    // Oracle resolves `"field-with_sep"` only quoted (unquoted it folds to
    // `FIELD-WITH-SEP`, which the schema never created), SQL Server only
    // bracketed; a plain name stays bare on Oracle.
    const oracle = cutAtArrayColumns(
      'insert into complex_items (id, name, settings, arr_data, "field-with_sep") values (3, \'Three\', \'{"foo":1}\', \'{1,2,3}\', 3);',
      'oracle',
    );
    assert.match(oracle, /insert into complex_items \(id, name, settings\) values/);
    const oraclePadded = cutAtArrayColumns(
      'insert into complex_items (`field-with_sep`, `id`, `name`, `settings`, `arr_data`) values (1, 1, \'One\', \'{"foo":1}\', \'{1}\');',
      'oracle',
    );
    assert.match(oraclePadded, /insert into complex_items \("field-with_sep", id, name, settings\) values/);
    const mssql = cutAtArrayColumns(
      'insert into complex_items ([field-with_sep], id, name, settings, arr_data) values (1, 1, \'One\', \'{"foo":1}\', \'{1}\');',
      'mssql',
    );
    assert.match(mssql, /insert into complex_items \(\[field-with_sep\], \[id\], \[name\], \[settings\]\) values/);
  });

  it('pads a default against the target quoting, not MySQL backticks', () => {
    const oracle = padDefaults(
      'oracle',
      'insert into t (id, name) values (1, \'One\');',
      'create table t (\n  id number default 1 not null,\n  name varchar2(10),\n  "field-with_sep" number default 1 not null\n);',
    );
    assert.equal(oracle, 'insert into t ("field-with_sep", id, name) values (1, 1, \'One\');');
  });

  it('leaves a table with no array column alone', () => {
    const sql = "insert into plain (id, name) values (1, 'one');";
    assert.equal(cutAtArrayColumns(sql), sql);
  });
});
describe('replaying a create table as select', () => {
  const text = "create table empty_string as select 1 as id, ''::text as string";

  it('declares the table from the select own columns', () => {
    const out = convert('mysql', text);
    assert.match(out, /create table empty_string \(\s*id int,\s*string varchar\(\d+\)/i);
  });

  it('keeps the row by selecting it into the new table', () => {
    const out = convert('mysql', text);
    assert.match(out, /insert into empty_string select 1 as id, ''$/i);
    assert.equal(skipReason('mysql', text), undefined);
  });

  it('reads the statement through its comment lines', () => {
    const commented = ['-- an empty string is a value, not a null', text].join('\n');
    assert.equal(skipReason('mysql', commented), undefined);
    assert.match(convert('oracle', commented), /create table empty_string/i);
  });

  it('still skips a select it cannot type', () => {
    const untyped = 'create table t as select other.answer as answer';
    assert.equal(skipReason('mysql', untyped), 'create table as select');
  });
});
