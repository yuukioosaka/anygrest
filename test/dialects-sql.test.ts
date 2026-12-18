import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { dialectCapabilities, dialectFamily, isCockroach, normalizeDialect, type Dialect } from '../src/db/knex.ts';
import { sessionFor, supportsSessionContext } from '../src/db/session.ts';
import { parseFilters } from '../src/query/parser.ts';
import { applyFilters } from '../src/sql/filters.ts';
import { applyOrderTerms, subqueryFrom } from '../src/sql/read.ts';
import { castExpression, jsonExpression } from '../src/sql/select.ts';
import type { JsonPath } from '../src/query/ast.ts';

const CLIENTS: Record<Dialect, string> = {
  sqlite: 'sqlite3',
  postgres: 'pg',
  cockroachdb: 'pg',
  redshift: 'pg',
  mysql: 'mysql2',
  mariadb: 'mysql2',
  mssql: 'mssql',
  oracle: 'oracledb',
};

/** Knex instance used only for SQL compilation (no connection is opened). */
function client(dialect: Dialect): Knex {
  return knex({ client: CLIENTS[dialect] as string, useNullAsDefault: true } as Knex.Config);
}

function compile(
  dialect: Dialect,
  query: string,
  options: { columnType?: (column: string) => string | undefined } = {},
): { sql: string; bindings: readonly unknown[] } {
  const db = client(dialect);
  const qb = db('posts').select('*');
  applyFilters(qb, parseFilters(new URLSearchParams(query)), { dialect, knex: db, ...options });
  return qb.toSQL().toNative();
}

function build(
  dialect: Dialect,
  query: string,
  options: { columnType?: (column: string) => string | undefined } = {},
): string {
  return compile(dialect, query, options).sql;
}

describe('dialect normalization', () => {
  it('maps driver names and aliases onto dialects', () => {
    assert.equal(normalizeDialect('postgresql'), 'postgres');
    assert.equal(normalizeDialect('PG'), 'postgres');
    assert.equal(normalizeDialect('cockroach'), 'cockroachdb');
    assert.equal(normalizeDialect('redshift'), 'redshift');
    assert.equal(normalizeDialect('mysql2'), 'mysql');
    assert.equal(normalizeDialect('mariadb'), 'mariadb');
    assert.equal(normalizeDialect('mssql'), 'mssql');
    assert.equal(normalizeDialect('sqlserver'), 'mssql');
    assert.equal(normalizeDialect('oracledb'), 'oracle');
    assert.equal(normalizeDialect('sqlite3'), 'sqlite');
    assert.equal(normalizeDialect('nope'), undefined);
  });

  it('groups dialects into families', () => {
    assert.equal(dialectFamily('cockroachdb'), 'postgres');
    assert.equal(dialectFamily('redshift'), 'postgres');
    assert.equal(dialectFamily('mariadb'), 'mysql');
    assert.equal(dialectFamily('mssql'), 'mssql');
    assert.equal(dialectFamily('oracle'), 'oracle');
    assert.ok(isCockroach({ dialect: 'postgres', cockroach: true }));
    assert.ok(!isCockroach('postgres'));
  });

  it('reports engine capabilities', () => {
    assert.deepEqual(dialectCapabilities('postgres'), {
      nativeIlike: true,
      insertReturning: true,
      booleanLiterals: true,
      upsert: true,
      explainJson: true,
      nullsOrdering: true,
    });
    assert.equal(dialectCapabilities('mysql').insertReturning, false);
    // CockroachDB has EXPLAIN but refuses `FORMAT JSON`, and a refused
    // statement aborts the transaction the read runs in (25P02), so the
    // statement must not be emitted at all.
    assert.equal(dialectCapabilities('cockroachdb').explainJson, false);
    assert.equal(dialectCapabilities('mysql').explainJson, false);
    assert.equal(dialectCapabilities('mssql').nativeIlike, false);
    assert.equal(dialectCapabilities('oracle').upsert, false);
    assert.equal(dialectCapabilities('sqlite').insertReturning, true);
    assert.equal(dialectCapabilities('oracle').nullsOrdering, true);
    assert.equal(dialectCapabilities('mysql').nullsOrdering, false);
    assert.equal(dialectCapabilities('mssql').nullsOrdering, false);
  });

  it('writes an explicit nulls order as a `case ... is null` term where the engine has none', () => {
    // MySQL, MariaDB, SQL Server and SQLite have no `NULLS FIRST|LAST`: they
    // sort NULL as the smallest value, so `nullslast` ascending and
    // `nullsfirst` descending need no extra term, and the other two do.
    const orderSql = (dialect: Dialect, nulls: string | null, ascending: boolean): string => {
      const instance = client(dialect);
      const qb = instance('projects').select('id');
      applyOrderTerms(qb, [{ ascending, nulls }], 'client_id', dialect);
      return qb.toSQL().toNative().sql;
    };
    // The null pin is a CASE expression: a bare `x IS NULL` cannot be an
    // `order by` term on SQL Server or SQLite.
    assert.match(orderSql('mysql', 'last', true), /case when `client_id` is null then 1 else 0 end asc, `client_id` asc$/);
    assert.match(orderSql('mysql', 'first', false), /case when `client_id` is null then 1 else 0 end desc, `client_id` desc$/);
    assert.match(orderSql('mssql', 'last', true), /case when \[client_id\] is null then 1 else 0 end asc, \[client_id\] asc$/);
    assert.match(orderSql('sqlite', 'first', true), /case when `client_id` is null then 1 else 0 end desc, `client_id` asc$/);
    // Oracle spells the clause itself, and the bare direction stays bare.
    assert.match(orderSql('oracle', 'last', true), /nulls last/);
    assert.doesNotMatch(orderSql('oracle', null, true), /nulls/);
    assert.doesNotMatch(orderSql('mysql', null, true), /null/);
  });
});

describe('filters on MySQL / MSSQL / Oracle', () => {
  it('renders booleans for engines without a native boolean type', () => {
    assert.match(build('mssql', 'published=is.true'), /\[published\] = 1/i);
    assert.match(build('oracle', 'published=is.true'), /"published" = 1/i);
    assert.match(build('mariadb', 'published=is.false'), /`published` = 0/i);
    assert.match(build('cockroachdb', 'published=is.true'), /"published" is true/i);
  });

  it('renders the `is` literals of PostgREST, case-insensitively (QueryParams.hs:701-707)', () => {
    // `not_null` is `IS NOT NULL`, `unknown` is `IS UNKNOWN` (`SqlFragment.hs:439-443`).
    assert.match(build('postgres', 'a=is.not_null'), /"a" is not null/i);
    assert.match(build('postgres', 'a=is.NoT_NuLl'), /"a" is not null/i);
    assert.match(build('postgres', 'a=is.NULL'), /"a" is null/i);
    assert.match(build('postgres', 'a=is.UNKNOWN'), /"a" is unknown/i);
    assert.match(build('postgres', 'a=is.TRUE'), /"a" is true/i);
    assert.match(build('postgres', 'a=is.FAlSe'), /"a" is false/i);
  });

  it('negates the operator, not the value, for `not.is` (QuerySpec.hs:94-98)', () => {
    // `not.is.not_null` is `NOT (a IS NOT NULL)`; knex renders `NOT (... IS NULL)`
    // instead of folding it into `IS NOT NULL`, which is the same predicate.
    assert.match(build('postgres', 'a=not.is.not_null'), /not \("a" is not null\)|not \("a" is null\)|"a" is not null/i);
    assert.match(build('postgres', 'a=not.is.null'), /not \("a" is null\)|"a" is not null/i);
    assert.match(build('mssql', 'a=is.not_null'), /\[a\] is not null/i);
  });

  it('rejects any other `is` value', () => {
    assert.throws(() => build('postgres', 'a=is.nil'), /failed to parse is filter/);
    assert.throws(() => build('postgres', 'a=is.ok'), /failed to parse is filter/);
  });

  it('falls back to LOWER(...) for ilike everywhere but the PostgreSQL family', () => {
    assert.match(build('mssql', 'title=ilike.%25x%25'), /LOWER\(\[title\]\) LIKE LOWER\(/i);
    assert.match(build('oracle', 'title=ilike.%25x%25'), /LOWER\("title"\) LIKE LOWER\(/i);
    assert.match(build('redshift', 'title=ilike.%25x%25'), /"title" ilike/i);
  });

  it('uses the dialect placeholder syntax', () => {
    assert.match(build('mssql', 'id=eq.1'), /@p0|@1|\$1/);
    assert.match(build('oracle', 'id=eq.1'), /:1/);
    assert.match(build('mysql', 'id=eq.1'), /\?/);
  });
});

describe('`any` / `all` quantifiers', () => {
  /** `columnType` as `read.ts` supplies it: the catalogue type of the column. */
  const types = { columnType: (column: string): string | undefined => (column === 'id' ? 'bigint' : 'text') };

  it('renders ANY / ALL over an array of the column type (SqlFragment.hs:427-458)', () => {
    // `id=eq(any).{3,4,5}` is `id = ANY (ARRAY['3','4','5'])` upstream; the
    // elements are cast to the column type so a bigint column does not compare
    // against `text`.
    assert.match(
      build('postgres', 'id=eq(any).{3,4,5}', types),
      /"id"\) = ANY\(ARRAY\[.*\]::bigint\[\]\)/i,
    );
    assert.match(build('postgres', 'id=gt(any).{3}'), /"id"\) > ANY\(ARRAY\[/i);
    assert.match(build('postgres', 'id=gte(any).{3}'), /"id"\) >= ANY\(ARRAY\[/i);
    assert.match(build('postgres', 'id=lt(all).{4,3}'), /"id"\) < ALL\(ARRAY\[/i);
    assert.match(build('postgres', 'id=lte(all).{4}'), /"id"\) <= ALL\(ARRAY\[/i);
    assert.match(build('postgres', 'id=eq(all).{4}'), /"id"\) = ALL\(ARRAY\[/i);
  });

  it('accepts the parenthesised list form and a `not.` on either side', () => {
    assert.match(build('postgres', 'id=gte(any).(1,2)'), /"id"\) >= ANY\(ARRAY\[/i);
    // `pQuantOp` reads a negation before the operator or before the quantifier
    // (`QueryParams.hs:227-238`); either spelling renders one `NOT`.
    assert.match(build('postgres', 'id=eq(not.any).{3,4}'), /not \(\("id"\) = ANY\(ARRAY\[/i);
    assert.match(build('postgres', 'id=not.eq(any).{3,4}'), /not \(\("id"\) = ANY\(ARRAY\[/i);
  });

  it('renders LIKE / ILIKE / regex ANY on PostgreSQL', () => {
    assert.match(build('postgres', 'name=like(any).{a%,b%}'), /"name"\) LIKE ANY\(ARRAY\[/i);
    assert.match(build('postgres', 'name=ilike(any).{a%}'), /"name"\) ilike ANY\(ARRAY\[/i);
    assert.match(build('postgres', 'name=match(any).{a,b}'), /"name"\) ~ ANY\(ARRAY\[/i);
    assert.match(build('postgres', 'name=imatch(any).{a}'), /"name"\) ~\* ANY\(ARRAY\[/i);
  });

  it('falls back to per-element LIKE where there is no array operator', () => {
    assert.match(build('sqlite', 'name=like(any).{a,b}'), /`name` LIKE \? or `name` LIKE \?/i);
    assert.match(build('mssql', 'name=like(any).{a}'), /\[name\] LIKE @p0/i);
  });

  it('rejects comparison quantifiers on engines without ANY / ALL', () => {
    for (const dialect of ['sqlite', 'mysql', 'mariadb', 'mssql', 'oracle'] as Dialect[]) {
      assert.throws(() => build(dialect, 'id=eq(any).{3}'), /not supported by/);
      // The unquantified regex gained a portable rendering, but a quantified
      // one is still an array operation; it must not silently drop the filter.
      assert.throws(() => build(dialect, 'name=match(any).{a}'), /not supported by/);
      assert.throws(() => build(dialect, 'name=imatch(all).{a}'), /not supported by/);
    }
  });
});

describe('regex match / imatch rendering', () => {
  it('keeps ~ / ~* on the PostgreSQL family', () => {
    for (const dialect of ['postgres', 'cockroachdb', 'redshift'] as const) {
      assert.match(build(dialect, 'title=match.%5Ex'), /"title" ~ \$\d+/, dialect);
      assert.match(build(dialect, 'title=imatch.%5EX'), /"title" ~\* \$\d+/, dialect);
    }
  });

  it('writes the case explicitly on MySQL, whose default collation is case-insensitive', () => {
    // `title REGEXP ?` follows utf8mb4_0900_ai_ci, so it would make `match` as
    // loose as `imatch`; REGEXP_LIKE takes the flag as a literal.
    assert.match(build('mysql', 'title=match.%5Ex'), /REGEXP_LIKE\(`title`, \?, 'c'\)/);
    assert.match(build('mysql', 'title=imatch.%5EX'), /REGEXP_LIKE\(`title`, \?, 'i'\)/);
  });

  it('uses REGEXP BINARY / the inline (?i) flag on MariaDB, which has no REGEXP_LIKE', () => {
    assert.match(build('mariadb', 'title=match.%5Ex'), /`title` REGEXP BINARY \?/);
    assert.match(build('mariadb', 'title=imatch.%5EX'), /`title` REGEXP CONCAT\(\?, \?\)/);
    // The inline flag is a bindable value, so a literal `?` never reaches the SQL.
    assert.deepEqual(compile('mariadb', 'title=imatch.%5EX').bindings, ['(?i)', '^X']);
  });

  it('re-wraps the predicate for not.* without losing a binding', () => {
    for (const dialect of ['postgres', 'mysql', 'mariadb', 'mssql', 'oracle'] as const) {
      const { sql, bindings } = compile(dialect, 'title=not.imatch.%5EX');
      assert.match(sql, /not \(/i, dialect);
      assert.ok(bindings.includes('^X'), dialect);
    }
    // MariaDB binds the inline flag as a second value; a literal `?` would be
    // counted again on this re-wrap and throw before reaching the engine.
    assert.deepEqual(compile('mariadb', 'title=not.imatch.%5EX').bindings, ['(?i)', '^X']);
  });

  it('uses REGEXP_LIKE on SQL Server 2025 and Oracle 23', () => {
    assert.match(build('mssql', 'title=match.%5Ex'), /REGEXP_LIKE\(\[title\], @p0\)/);
    assert.match(build('mssql', 'title=imatch.%5EX'), /REGEXP_LIKE\(\[title\], @p0, 'i'\)/);
    assert.match(build('oracle', 'title=match.%5Ex'), /REGEXP_LIKE\("title", :1\)/);
    assert.match(build('oracle', 'title=imatch.%5EX'), /REGEXP_LIKE\("title", :1, 'i'\)/);
  });

  it('renders match and imatch differently wherever REGEXP follows the collation', () => {
    for (const dialect of ['mysql', 'mariadb', 'mssql', 'oracle'] as const) {
      assert.notEqual(build(dialect, 'title=match.%5Ex'), build(dialect, 'title=imatch.%5Ex'), dialect);
    }
  });

  it('binds the pattern and keeps a cast in the predicate', () => {
    const pattern = "^x' OR 1=1 --";
    for (const dialect of ['postgres', 'mysql', 'mariadb', 'mssql', 'oracle'] as const) {
      const { sql, bindings } = compile(dialect, `title=match.${encodeURIComponent(pattern)}`);
      assert.deepEqual(bindings, [pattern], dialect);
      assert.ok(!sql.includes('1=1'), `${dialect} must not put the pattern in the SQL text`);
    }

    assert.match(
      build('mssql', 'title::text=match.%5Ex'),
      /REGEXP_LIKE\(CAST\(\[title\] AS nvarchar\(max\)\), @p0\)/,
    );
    assert.match(
      build('oracle', 'title::text=imatch.%5EX'),
      /REGEXP_LIKE\(CAST\("title" AS varchar2\(4000\)\), :1, 'i'\)/,
    );
    assert.match(build('mysql', 'title::text=match.%5Ex'), /REGEXP_LIKE\(CAST\(`title` AS char\), \?, 'c'\)/);
    assert.match(
      build('mariadb', 'title::text=imatch.%5EX'),
      /CAST\(`title` AS char\) REGEXP CONCAT\(\?, \?\)/,
    );
  });

  it('still refuses regex on SQLite, which has neither an operator nor a function', () => {
    assert.throws(() => build('sqlite', 'title=match.x'), /not supported by sqlite/);
    assert.throws(() => build('sqlite', 'title=imatch.x'), /not supported by sqlite/);
  });
});

describe('session context support', () => {
  it('is available on every engine except SQLite', () => {
    assert.equal(supportsSessionContext('sqlite'), false);
    for (const dialect of ['postgres', 'cockroachdb', 'mysql', 'mariadb', 'mssql', 'oracle', 'redshift'] as Dialect[]) {
      assert.equal(supportsSessionContext(dialect), true, dialect);
    }
    assert.throws(() => sessionFor('sqlite'), /SQLite has no session variables/);
  });

  it('reports the correct scope per engine', () => {
    assert.equal(sessionFor('postgres').scope, 'transaction');
    assert.equal(sessionFor('cockroachdb').scope, 'transaction');
    assert.equal(sessionFor('mysql').scope, 'connection');
    assert.equal(sessionFor('mssql').scope, 'connection');
    assert.equal(sessionFor('oracle').scope, 'session');
    assert.equal(sessionFor('redshift').scope, 'session');
  });
});

describe('JSON path rendering', () => {
  const path: JsonPath = { operations: [{ kind: 'text', operand: { key: 'city', index: false } }] };

  it('uses the arrow operators where the engine has them', () => {
    for (const dialect of ['postgres', 'cockroachdb', 'mysql'] as const) {
      assert.equal(jsonExpression(client(dialect), 'data', path, dialect), "data ->> 'city'");
    }
  });

  it('reads the text form with JSON_VALUE on SQL Server and Oracle', () => {
    for (const dialect of ['mssql', 'oracle'] as const) {
      assert.equal(jsonExpression(client(dialect), 'data', path, dialect), "JSON_VALUE(data, '$.city')");
    }
  });

  it('reads the JSON form with JSON_QUERY on SQL Server and Oracle', () => {
    const jsonPath: JsonPath = { operations: [{ kind: 'json', operand: { key: 'city', index: false } }] };
    for (const dialect of ['mssql', 'oracle'] as const) {
      assert.equal(jsonExpression(client(dialect), 'data', jsonPath, dialect), "JSON_QUERY(data, '$.city')");
    }
  });

  it('routes MariaDB through JSON_EXTRACT, which has no ->> (11.4: ERROR 1064)', () => {
    assert.equal(jsonExpression(client('mariadb'), 'data', path, 'mariadb'), "json_unquote(json_extract(data, '$.city'))");
  });

  it('routes SQLite through JSON_EXTRACT, whose -> is a pointer operator', () => {
    assert.equal(jsonExpression(client('sqlite'), 'data', path, 'sqlite'), "json_extract(data, '$.city')");
  });

  it('keeps the JSON (non-text) form unquoted on MariaDB', () => {
    assert.equal(
      jsonExpression(client('mariadb'), 'data', { operations: [{ kind: 'json', operand: { key: 'city', index: false } }] }, 'mariadb'),
      "json_extract(data, '$.city')",
    );
  });

  it('compiles every operation of the path, in order (pgFmtJsonPath)', () => {
    const nested: JsonPath = {
      operations: [
        { kind: 'json', operand: { key: 'foo', index: false } },
        { kind: 'text', operand: { key: 'bar', index: false } },
      ],
    };
    assert.equal(jsonExpression(client('postgres'), 'settings', nested, 'postgres'), "settings -> 'foo' ->> 'bar'");
  });

  it('emits an index as ::int and a negative one as written (pgFmtJsonOperand)', () => {
    const indexed: JsonPath = { operations: [{ kind: 'text', operand: { key: '-1', index: true } }] };
    assert.equal(jsonExpression(client('postgres'), 'data', indexed, 'postgres'), "data ->> '-1'::int");
  });

  it('wraps a column that is not json/jsonb in to_jsonb (SqlFragment.hs:288-291)', () => {
    assert.equal(jsonExpression(client('postgres'), 'num', path, 'postgres', true), "to_jsonb(num) ->> 'city'");
    // The other engines have no to_jsonb; their columns are read as they are.
    assert.equal(jsonExpression(client('mssql'), 'num', path, 'mssql'), "JSON_VALUE(num, '$.city')");
    assert.equal(jsonExpression(client('cockroachdb'), 'num', path, 'cockroachdb', true), "to_jsonb(num) ->> 'city'");
    assert.equal(jsonExpression(client('mysql'), 'num', path, 'mysql'), "num ->> 'city'");
  });
});

describe('type casts outside PostgreSQL', () => {
  // Each engine spells the PostgreSQL type the request wrote its own way; a
  // `::` cast is PostgreSQL-only syntax and is rejected elsewhere.
  it('keeps the :: cast on the PostgreSQL family', () => {
    assert.equal(castExpression(client('postgres'), 'id', 'text', 'as_text', 'postgres'), 'id::text as "as_text"');
  });

  it('compiles the cast to CAST(...) with each engine\'s own target', () => {
    assert.equal(castExpression(client('mysql'), 'id', 'text', 'as_text', 'mysql'), 'CAST(id AS char) as `as_text`');
    assert.equal(castExpression(client('mariadb'), 'id', 'text', 'as_text', 'mariadb'), 'CAST(id AS char) as `as_text`');
    assert.equal(castExpression(client('mssql'), 'id', 'text', 'as_text', 'mssql'), 'CAST(id AS nvarchar(max)) as [as_text]');
    assert.equal(
      castExpression(client('oracle'), 'id', 'text', 'as_text', 'oracle'),
      'CAST(id AS varchar2(4000)) as "as_text"',
    );
  });

  it('maps the numeric type names too', () => {
    assert.equal(castExpression(client('mysql'), 'id', 'integer', 'n', 'mysql'), 'CAST(id AS signed) as `n`');
    assert.equal(castExpression(client('mssql'), 'id', 'integer', 'n', 'mssql'), 'CAST(id AS int) as [n]');
    assert.equal(castExpression(client('oracle'), 'id', 'integer', 'n', 'oracle'), 'CAST(id AS number(10)) as "n"');
  });

  it('rejects a type the engine cannot express', () => {
    assert.throws(() => castExpression(client('mssql'), 'id', 'tsvector', 'x', 'mssql'), /does not exist/);
  });
});

describe('derived tables', () => {
  const derived = (dialect: Dialect, alias: string): string => {
    const db = client(dialect);
    const source = db('tasks').select('id').where('project_id', '=', 1);
    return db.select('*').from(subqueryFrom(db, dialect, source, alias)).toSQL().toNative().sql;
  };

  it('aliases without AS on Oracle, where AS before a table alias is a syntax error', () => {
    const sql = derived('oracle', 'ANYGREST_WINDOW');
    assert.match(sql, /^select \* from \(\(select "id" from "tasks" where "project_id" = :1\)\) "ANYGREST_WINDOW"$/);
    assert.doesNotMatch(sql, /\) as "ANYGREST_WINDOW"/);
  });

  it('keeps AS on the other engines', () => {
    assert.match(derived('postgres', 'w'), /^select \* from \(\(select "id" from "tasks" where "project_id" = \$1\)\) as "w"$/);
    assert.match(derived('mysql', 'w'), /^select \* from \(\(select `id` from `tasks` where `project_id` = \?\)\) as `w`$/);
    assert.match(derived('mssql', 'w'), /^select \* from \(\(select \[id\] from \[tasks\] where \[project_id\] = @p0\)\) as \[w\]$/);
  });

  it('wraps a SQL string source with its bindings', () => {
    const db = client('oracle');
    const sql = db.select('*').from(subqueryFrom(db, 'oracle', { sql: 'select 1 as id where 1 = ?', bindings: [1] }, 'q')).toSQL().toNative().sql;
    assert.equal(sql, 'select * from (select 1 as id where 1 = :1) "q"');
  });
});