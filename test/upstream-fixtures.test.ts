import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computedFunction, computedFunctionStatements, convert, cutAtArrayColumns, copyFromStdin, exposedComputedFunctions, identityWrap, padDefaults, skipReason, statementSchemas, statements, valuesFromSeries } from './integration/upstream-fixtures.ts';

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

  it('skips a partition child, which PostgreSQL\'s PostgREST leaves out of its schema cache too', () => {
    const child = 'create table car_models_2021 partition of car_models for values in (2021)';
    assert.equal(skipReason('mysql', child), 'partition');
  });

  it('lifts a reference on an added column into a table constraint, which MySQL honours', () => {
    const mysql = convert(
      'mysql',
      'alter table test.car_models add column car_brand_name varchar(64) references test.car_brands(name);',
    );
    assert.equal(
      mysql,
      'alter table car_models add column car_brand_name varchar(64);\nalter table car_models add constraint car_models_car_brand_name_fkey foreign key (car_brand_name) references car_brands (name);',
    );
    const mssql = convert(
      'mssql',
      'alter table test.car_models add column car_brand_name varchar(64) references test.car_brands(name) on delete cascade;',
    );
    assert.match(mssql, /alter table car_models add car_brand_name varchar\(64\);\n/);
    assert.match(mssql, /alter table car_models add constraint \[car_models_car_brand_name_fkey\] foreign key \(car_brand_name\) references car_brands \(name\) on delete cascade/);
    const oracle = convert(
      'oracle',
      'alter table test.car_models add car_brand_name varchar2(64) references test.car_brands(name);',
    );
    assert.match(oracle, /alter table car_models add constraint car_models_car_brand_name_fkey foreign key \(car_brand_name\) references car_brands \(name\);/);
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

  it('lifts a bracket-quoted column reference on SQL Server under the PostgreSQL key name', () => {
    const converted = convert(
      'mssql',
      'CREATE TABLE bar(\n  id int primary key,\n  "fooId" int references "Foo"(id)\n);',
    );
    assert.match(converted, /\[fooId\] int,\n\s*constraint \[bar_fooId_fkey\] foreign key \(\[fooId\]\) references \[Foo\] \(\[id\]\)/);
  });

  it('names an unnamed table-level foreign key as PostgreSQL does', () => {
    const converted = convert(
      'mssql',
      'CREATE TABLE capital (\n  country_id int,\n  foreign key (country_id) references country(id)\n);',
    );
    assert.match(converted, /constraint \[capital_country_id_fkey\] foreign key \(country_id\) references country\(id\)/);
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

  it('splits a multi-arm `alter table` on SQL Server and drops the `column` keyword', () => {
    const converted = convert(
      'mssql',
      'alter table comments\n  add constraint a foreign key (x) references t(id),\n  add constraint b foreign key (y) references t(id);',
    );
    assert.match(converted, /references t\(id\);\nalter table comments\n  add constraint b/);
    assert.doesNotMatch(converted, /,\s*$/);
    assert.match(convert('mssql', 'alter table car_models add column car_brand_name varchar(64) references car_brands(name);'), /alter table car_models add car_brand_name/);
  });

  it('turns a generated column into a computed column and `limit` into `top` on SQL Server', () => {
    const table = convert('mssql', "create table foo (\n  a text,\n  b text GENERATED ALWAYS AS (case when a = 'x' then 'y' end) stored\n);");
    assert.match(table, /^  b AS \(/m);
    assert.match(table, /end\) PERSISTED/);
    const view = convert('mssql', 'select coalesce((select 1 from forties_books where author_id = x.id limit 1), 0) as has_book from authors x;');
    assert.match(view, /\(select top 1 1 from forties_books where author_id = x\.id \)/);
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

  it('drops only the array column and keeps the columns after it', () => {
    const out = cutAtArrayColumns(
      'insert into complex_items (id, name, settings, arr_data, "field-with_sep") values (3, \'Three\', \'{"foo":1}\', \'{1,2,3}\', 3);',
      'oracle',
    );
    assert.match(out, /insert into complex_items \(id, name, settings, "field-with_sep"\) values \(3, 'Three', '\{"foo":1\}', 3\);/);
  });

  it('cuts a row whose header is the full table, and one already cut', () => {
    const full = cutAtArrayColumns(
      "INSERT INTO entities (id, name, arr, text_search_vector) values (1, 'entity 1', '{1}', ''bar'':1');",
    );
    assert.match(full, /insert into entities \(id, name, text_search_vector\) values \(1, 'entity 1', ''bar'':1'\)/);
    const already = cutAtArrayColumns("insert into entities (id, name) values (2, 'entity 2');");
    assert.equal(already, "insert into entities (id, name) values (2, 'entity 2');");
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
    assert.match(oracle, /insert into complex_items \(id, name, settings, "field-with_sep"\) values/);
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
    // The array is the first column: the columns after it still keep their
    // own values under their own names.
    const firstArray = cutAtArrayColumns(
      'insert into complex_items ([arr_data], [id], [name]) values (\'{1}\', 1, \'One\');',
      'mssql',
    );
    assert.match(firstArray, /insert into complex_items \(\[id\], \[name\]\) values \(1, 'One'\)/);
  });

  it('leaves an identity column the row omits out of the pad', () => {
    const schema = 'create table items (\n  id bigint identity(1,1) primary key,\n  name nvarchar(4000)\n);';
    const sql = 'INSERT INTO items (name) values (\'x\');';
    assert.equal(padDefaults('mssql', sql, schema), sql);
    const oracle = 'create table places (\n  id number generated by default as identity primary key,\n  name varchar2(4000) not null\n);';
    const places = 'INSERT INTO places (name) values (\'Lake\');';
    assert.equal(padDefaults('oracle', places, oracle), places);
  });

  it('does not wrap an identity insert that omits the identity column', () => {
    const schema = ['create table items (\n  id bigint identity(1,1) primary key,\n  name text\n)'];
    const sql = 'INSERT INTO items (name) values (\'x\');\nGO\n';
    const wrapped = identityWrap(schema, sql);
    assert.doesNotMatch(wrapped, /IDENTITY_INSERT/);
    assert.match(wrapped, /INSERT INTO items \(name\) values \('x'\);/);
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

describe('converting the fixture for Oracle', () => {
  it('keeps a lower-case quoted word that is not reserved bare, and a reserved word quoted', () => {
    assert.equal(
      convert('oracle', 'INSERT INTO app_users (id, email, "password") VALUES (1, \'a@b\',\'pass\')'),
      "INSERT INTO app_users (id, email, password) VALUES (1, 'a@b','pass')",
    );
    const create = convert('oracle', 'CREATE TABLE menagerie (\n  "integer" integer NOT NULL,\n  date date NOT NULL\n)');
    assert.match(create, /"integer" number NOT NULL/);
    assert.match(create, /"DATE" varchar2\(255\) NOT NULL/);
  });

  it('quotes a reserved insert column in a list written without a space', () => {
    assert.equal(
      convert('oracle', "INSERT INTO car_model_sales(date, quantity) VALUES ('2021-01-14',7)"),
      "INSERT INTO car_model_sales(\"DATE\", quantity) VALUES ('2021-01-14',7)",
    );
    assert.equal(
      convert('oracle', "insert into bitchar_with_length (bit, char) values ('00000', 'aaaaa')"),
      "insert into bitchar_with_length (bit, \"CHAR\") values ('00000', 'aaaaa')",
    );
  });

  it('quotes a reserved column named by a primary key', () => {
    const create = convert('oracle', 'create table car_model_sales (\n  date varchar2(10) not null,\n  primary key (date)\n) partition by range (date)');
    assert.match(create, /"DATE" varchar2\(255\) not null/);
    assert.match(create, /primary key \("DATE"\)/);
  });

  it('rewrites a uuid literal and a timestamp with an offset', () => {
    assert.match(
      convert('oracle', "INSERT INTO jobs (job_id) VALUES ('bc5d5362-b881-438f-b9f5-7417e08704ed')"),
      /hextoraw\('bc5d5362b881438fb9f57417e08704ed'\)/,
    );
    assert.match(
      convert('oracle', "INSERT INTO timestamps (t) values ('2023-10-18 12:37:59.611000+0000')"),
      /to_timestamp_tz\('2023-10-18 12:37:59\.611000 \+00:00', 'YYYY-MM-DD HH24:MI:SS\.FF TZH:TZM'\)/,
    );
  });

  it('drops truncate, which cannot run against a referenced table', () => {
    assert.equal(convert('oracle', 'TRUNCATE TABLE v1.parents CASCADE'), '');
    assert.equal(convert('oracle', 'TRUNCATE TABLE "Escap3e;" CASCADE'), '');
  });

  it('keeps the quoted column spelling of a copy block', () => {
    const sql = ['COPY "Server Today" ("cHostname", "Just A Server Model") FROM STDIN CSV DELIMITER \'|\';', 'a|b', '\\.'].join('\n');
    const converted = copyFromStdin('oracle', sql);
    assert.match(converted, /INSERT INTO "Server Today" \("cHostname", "Just A Server Model"\) values \('a', 'b'\)/);
  });

  it('keeps a default call with a comma whole in the pad', () => {
    const schema = 'create table datarep_todos (\n  id number,\n  created_at varchar2(255) default to_timestamp(\'2017-12-14 01:02:30\', \'YYYY-MM-DD HH24:MI:SS.FF\')\n);';
    const padded = padDefaults('oracle', 'INSERT INTO datarep_todos (id) values (3);', schema);
    assert.match(padded, /values \(to_timestamp\('2017-12-14 01:02:30', 'YYYY-MM-DD HH24:MI:SS\.FF'\), 3\)/);
  });
});

describe('computed column functions of the fixture', () => {
  const alwaysTrue = [
    'SET search_path = test, pg_catalog;',
    'CREATE FUNCTION always_true(test.items) RETURNS boolean',
    '    LANGUAGE sql IMMUTABLE',
    '    AS $$ SELECT true $$;',
    'CREATE FUNCTION computed_overload(test.items) RETURNS boolean',
    '    LANGUAGE sql IMMUTABLE',
    '    AS $$ SELECT true $$;',
    'CREATE FUNCTION is_first(test.items) RETURNS boolean',
    '    LANGUAGE sql IMMUTABLE',
    '    AS $$ SELECT $1.id = 1 $$;',
    'CREATE FUNCTION anti_id(test.items) RETURNS bigint',
    '    LANGUAGE sql IMMUTABLE',
    '    AS $_$ SELECT $1.id * -1 $_$;',
  ].join('\n');
  const alwaysFalse = [
    'SET search_path = public, pg_catalog;',
    'CREATE FUNCTION always_false(test.items) RETURNS boolean',
    '    LANGUAGE sql IMMUTABLE',
    '    AS $$ SELECT false $$;',
  ].join('\n');

  it('reads a function over a table row type as a computed column', () => {
    const fn = computedFunction('CREATE FUNCTION is_first(test.items) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT $1.id = 1 $$;');
    assert.deepEqual(fn, { schema: 'test', name: 'is_first', table: 'items', returnType: 'boolean', body: 'p_arg = 1' });
    assert.equal(computedFunction('CREATE FUNCTION search(id BIGINT) RETURNS SETOF items LANGUAGE plpgsql AS $$ BEGIN END $$;'), undefined);
    assert.equal(computedFunction('CREATE FUNCTION other.public(items) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;'), undefined);
  });

  it('tells a computed column in `public` from one in the exposed schema', () => {
    const list = statements(`${alwaysTrue}\n${alwaysFalse}`);
    // `always_false` is created after `SET search_path = public`, so it belongs
    // to `public` and no target creates it (the spec asserts it 400s).
    assert.deepEqual(exposedComputedFunctions(list).map((fn) => fn.name), ['always_true', 'computed_overload', 'is_first', 'anti_id']);
    const schemas = statementSchemas(list);
    assert.equal(schemas[0], 'test');
    assert.equal(schemas[schemas.length - 1], 'public');
    assert.notEqual(skipReason('mysql', list[list.length - 1]!, 'public'), undefined);
    assert.equal(skipReason('mysql', list[1]!, 'test'), undefined);
  });

  it('emits a scalar function named after the table and column for MySQL', () => {
    const emitted = computedFunctionStatements('mysql', exposedComputedFunctions(statements(alwaysTrue)));
    assert.deepEqual(emitted, [
      'CREATE FUNCTION `items__always_true`(p_arg bigint) RETURNS tinyint(1) DETERMINISTIC NO SQL RETURN TRUE',
      'CREATE FUNCTION `items__computed_overload`(p_arg bigint) RETURNS tinyint(1) DETERMINISTIC NO SQL RETURN TRUE',
      'CREATE FUNCTION `items__is_first`(p_arg bigint) RETURNS tinyint(1) DETERMINISTIC NO SQL RETURN p_arg = 1',
      'CREATE FUNCTION `items__anti_id`(p_arg bigint) RETURNS bigint DETERMINISTIC NO SQL RETURN p_arg * -1',
    ]);
  });

  it('returns bits from a CASE on SQL Server, which has no boolean literal', () => {
    const emitted = computedFunctionStatements('mssql', exposedComputedFunctions(statements(alwaysTrue)));
    assert.match(emitted[0]!, /CREATE FUNCTION \[dbo\]\.\[items__always_true\] \(@p_arg bigint\) RETURNS bit AS BEGIN RETURN 1; END/);
    assert.match(emitted[2]!, /RETURNS bit AS BEGIN RETURN case when @p_arg = 1 then 1 else 0 end; END/);
    assert.match(emitted[3]!, /RETURNS bigint AS BEGIN RETURN @p_arg \* -1; END/);
  });

  it('returns a real BOOLEAN from Oracle 23 and terminates the block with `/`', () => {
    const emitted = computedFunctionStatements('oracle', exposedComputedFunctions(statements(alwaysTrue)));
    assert.match(emitted[0]!, /^CREATE OR REPLACE FUNCTION items__always_true \(p_arg number\) RETURN boolean DETERMINISTIC IS BEGIN RETURN TRUE; END;/);
    assert.match(emitted[0]!, /\n\/\n--$/);
    assert.match(emitted[2]!, /RETURN boolean DETERMINISTIC IS BEGIN RETURN p_arg = 1; END/);
    assert.match(emitted[3]!, /RETURN number DETERMINISTIC IS BEGIN RETURN p_arg \* -1; END/);
  });

  it('creates nothing for PostgreSQL, which calls the row function itself', () => {
    assert.deepEqual(computedFunctionStatements('postgres', exposedComputedFunctions(statements(alwaysTrue))), []);
  });
});
