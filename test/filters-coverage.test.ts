import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { AnygrestError } from '../src/errors.ts';
import type { FilterNode } from '../src/query/ast.ts';
import {
  applyFilters,
  columnTypes,
  filterColumns,
  filterForEntity,
  filtersFromParams,
  tableFilterOptions,
  type ApplyFiltersOptions,
} from '../src/sql/filters.ts';
import { column, tableOf } from './fake-knex.ts';

const client = (dialect: string): Knex =>
  knex({ client: dialect, useNullAsDefault: true } as Knex.Config);

const table = tableOf('items', [
  column('id', { dataType: 'int' }),
  column('name'),
  column('data', { dataType: 'jsonb' }),
  column('label', { dataType: 'public.color', baseType: 'text' }),
]);
table.computedColumns = [{ name: 'always_true', functionName: 'always_true', returnType: 'boolean', dataType: 'boolean' }];

const compile = (dialect: string, filters: FilterNode | null, extra: Partial<ApplyFiltersOptions> = {}): { sql: string; bindings: unknown[] } => {
  const db = client(dialect === 'postgres' ? 'pg' : dialect === 'mariadb' ? 'mysql2' : dialect === 'oracle' ? 'oracledb' : dialect === 'mssql' ? 'mssql' : dialect === 'mysql' ? 'mysql2' : 'sqlite3');
  const qb = db('items').select('*');
  applyFilters(qb, filters, { dialect: dialect as never, knex: db, ...extra });
  const compiled = qb.toSQL();
  return { sql: compiled.sql, bindings: compiled.bindings as unknown[] };
};

const cond = (columnName: string, operator: string, value: unknown, extra: Record<string, unknown> = {}): FilterNode =>
  ({ kind: 'condition', column: columnName, operator, value, raw: String(value), ...extra } as FilterNode);

describe('tableFilterOptions', () => {
  it('exposes columns, computed columns and the domain text parser', () => {
    const db = client('pg');
    const schema = { textParser: (column: { dataType: string }) => (column.dataType === 'public.color' ? 'test.color' : null) };
    const options = tableFilterOptions({ dialect: 'postgres', knex: db }, table, schema, 't');
    assert.equal(options.prefix, 't');
    assert.equal(options.textParser?.('label'), 'test.color');
    assert.equal(options.textParser?.('LABEL'), 'test.color');
    assert.equal(options.textParser?.('missing'), null);
    assert.equal(options.computedColumn?.('id'), undefined);
    assert.deepEqual(options.computedColumn?.('always_true'), { name: 'always_true', functionName: 'always_true', returnType: 'boolean', dataType: 'boolean', table: 'items' });
    assert.equal(options.computedColumn?.('missing'), undefined);
    assert.equal(options.columns?.get('id')?.dataType, 'int');
    assert.equal(options.columns?.get('label')?.baseType, 'text');
    assert.equal(options.columnType?.('id'), 'int');
    const noSchema = tableFilterOptions({ dialect: 'postgres', knex: db }, table);
    assert.equal(noSchema.textParser, undefined);
    assert.equal(noSchema.prefix, undefined);
  });

  it('applies a computed column filter as the function call', () => {
    const options = tableFilterOptions({ dialect: 'postgres', knex: client('pg') }, table);
    const compiled = compile('postgres', cond('always_true', 'eq', 'true'), options);
    assert.match(compiled.sql, /"always_true"\(items\)/);
  });
});

describe('filter tree helpers', () => {
  it('prunes an embed-null node, keeping its own children out of the parent level', () => {
    const node: FilterNode = {
      kind: 'embed-null',
      alias: 'comments',
      negated: false,
      children: [cond('body', 'eq', 'x')],
    } as FilterNode;
    assert.deepEqual(filterForEntity(node, new Set(['id'])), { kind: 'embed-null', alias: 'comments', negated: false });
    const plain: FilterNode = { kind: 'embed-null', alias: 'comments', negated: true } as FilterNode;
    assert.equal(filterForEntity(plain, new Set(['id'])), plain);
    assert.equal(filterForEntity(null, new Set(['id'])), null);
  });

  it('keeps a not node around an embed-null test and prunes the rest', () => {
    const node: FilterNode = {
      kind: 'not',
      child: { kind: 'embed-null', alias: 'comments', negated: false } as FilterNode,
    } as FilterNode;
    assert.deepEqual(filterForEntity(node, new Set(['id'])), node);
  });

  it('parses filters from params and pairs', () => {
    const fromPairs = filtersFromParams({}, new Set(['id']), [['id', 'eq.1'], ['id', 'neq.2']]);
    assert.equal(fromPairs?.kind, 'logic');
    const fromObject = filtersFromParams({ name: 'eq.x' }, new Set(['name']));
    assert.equal(fromObject?.kind, 'condition');
    assert.equal(filtersFromParams({}, new Set(['id'])), null);
    assert.deepEqual(filterColumns(fromPairs), ['id', 'id']);
    assert.deepEqual(filterColumns(null), []);
    assert.deepEqual(filterColumns({ kind: 'not', child: cond('id', 'eq', '1') } as FilterNode), ['id']);
    assert.deepEqual(filterColumns({ kind: 'embed-null', alias: 'comments', negated: false } as FilterNode), ['comments']);
    assert.deepEqual(columnTypes([{ name: 'a', dataType: 'int' }]).get('a'), { dataType: 'int' });
  });
});

describe('applyFilters nodes', () => {
  it('compiles a not node and a negated logic node', () => {
    const not = compile('postgres', { kind: 'not', child: cond('id', 'eq', '1') } as FilterNode);
    assert.match(not.sql, /not/i);
    const negatedLogic = compile('postgres', {
      kind: 'logic',
      operator: 'or',
      negated: true,
      children: [cond('id', 'eq', '1'), cond('id', 'eq', '2')],
    } as FilterNode);
    assert.match(negatedLogic.sql, /not/i);
    assert.match(negatedLogic.sql, / or /i);
  });

  it('uses a resolved embed-null test and falls back to a column filter', () => {
    const node: FilterNode = { kind: 'embed-null', alias: 'comments', negated: false } as FilterNode;
    const resolved = compile('postgres', node, {
      embedNull: () => ({ sql: 'exists (select 1 from comments)', bindings: [] }),
    });
    assert.match(resolved.sql, /exists \(select 1 from comments\)/);
    const unresolved = compile('postgres', node);
    assert.match(unresolved.sql, /"comments" is null/);
    const negated = compile('postgres', { kind: 'embed-null', alias: 'comments', negated: true } as FilterNode);
    assert.match(negated.sql, /"comments" is null/);
  });

  it('throws when the filter tree is nested too deeply', () => {
    let node: FilterNode = cond('id', 'eq', '1');
    for (let i = 0; i < 14; i += 1) node = { kind: 'not', child: node } as FilterNode;
    assert.throws(() => compile('postgres', node), (error: unknown) => {
      assert.ok(error instanceof AnygrestError);
      assert.equal(error.status, 400);
      assert.match(error.message, /filter nesting is too deep/);
      return true;
    });
  });

  it('uses a plain column filter without a prefix or computed column', () => {
    const compiled = compile('postgres', cond('id', 'eq', '1'));
    assert.match(compiled.sql, /"id" = \?/);
    assert.deepEqual(compiled.bindings, ['1']);
  });
});

describe('domain text parser filters', () => {
  const parser = (): string | null => 'test.color';

  it('wraps the comparison in the parser for each operator', () => {
    const eq = compile('postgres', cond('label', 'eq', '000100'), { textParser: parser });
    assert.match(eq.sql, /test\.color\(\?\)/);
    const neq = compile('postgres', cond('label', 'neq', '000100'), { textParser: parser });
    assert.match(neq.sql, /<> test\.color\(\?\)/);
    const gt = compile('postgres', cond('label', 'gt', '000100'), { textParser: parser });
    assert.match(gt.sql, /> test\.color\(\?\)/);
    const gte = compile('postgres', cond('label', 'gte', '000100'), { textParser: parser });
    assert.match(gte.sql, />= test\.color\(\?\)/);
    const lt = compile('postgres', cond('label', 'lt', '000100'), { textParser: parser });
    assert.match(lt.sql, /< test\.color\(\?\)/);
    const lte = compile('postgres', cond('label', 'lte', '000100'), { textParser: parser });
    assert.match(lte.sql, /<= test\.color\(\?\)/);
  });

  it('leaves like/ilike to the plain path and handles in, isdistinct and like with a parser', () => {
    const like = compile('postgres', cond('label', 'like', '%a%'), { textParser: parser });
    assert.match(like.sql, /LIKE \?/);
    const inList = compile('postgres', cond('label', 'in', ['a', null, 'b']), { textParser: parser });
    assert.match(inList.sql, /test\.color\(\?\)/);
    assert.match(inList.sql, /is null/);
    const distinct = compile('postgres', cond('label', 'isdistinct', 'a'), { textParser: parser });
    assert.match(distinct.sql, /IS DISTINCT FROM test\.color\(\?\)/);
  });

  it('renders isdistinct per dialect and without a parser', () => {
    assert.match(compile('mysql', cond('label', 'isdistinct', 'a')).sql, /<=>/);
    assert.match(compile('oracle', cond('label', 'isdistinct', 'a')).sql, /DECODE/);
    assert.match(compile('mssql', cond('label', 'isdistinct', 'a')).sql, /IS DISTINCT FROM \?/);
  });
});

describe('quantified and boolean filters', () => {
  it('renders ANY/ALL arrays on PostgreSQL', () => {
    const any = compile('postgres', cond('id', 'eq(any)', ['1', '2']), { columnType: () => 'int' });
    assert.match(any.sql, /ARRAY\[\?::text, \?::text\]::int\[\]/);
    const all = compile('postgres', cond('id', 'lt(all)', ['1']));
    assert.match(all.sql, /< ALL\(ARRAY\[\?::text\]::text\[\]\)/);
    const jsonAny = compile('postgres', cond('data', 'eq(any)', ['a'], { jsonPath: { operations: [{ kind: 'text', operand: { key: 'k', index: false } }] } }));
    assert.match(jsonAny.sql, /::jsonb\[\]/);
  });

  it('renders a LIKE quantifier per element where there is no array type', () => {
    const any = compile('postgres', cond('name', 'like(any)', ['a', 'b']));
    assert.match(any.sql, /ARRAY\[\?::text, \?::text\]::text\[\]/);
    const all = compile('postgres', cond('name', 'ilike(all)', ['a']));
    assert.match(all.sql, /ILIKE ALL\(ARRAY\[\?::text\]::text\[\]\)/);
    const empty = compile('postgres', cond('name', 'like(any)', []));
    assert.match(empty.sql, /ARRAY\[\]::text\[\]/);
    const emptyAll = compile('postgres', cond('name', 'like(all)', []));
    assert.match(emptyAll.sql, /ARRAY\[\]::text\[\]/);
  });

  it('renders the trilean and boolean is filters', () => {
    assert.match(compile('postgres', cond('id', 'is', null, { trilean: 'unknown' })).sql, /IS UNKNOWN/);
    assert.match(compile('sqlite', cond('id', 'is', null, { trilean: 'unknown' })).sql, /`id` is null/);
    assert.match(compile('postgres', cond('id', 'is', true)).sql, /IS TRUE/);
    assert.match(compile('sqlite', cond('id', 'is', true)).sql, /= 1/);
    assert.match(compile('sqlite', cond('id', 'is', 'not_null', { cast: 'text' })).sql, /is not null/);
    assert.match(compile('sqlite', cond('id', 'is', null, { cast: 'text' })).sql, /is null/);
  });
});

describe('regex, like and array operators', () => {
  it('uses BINARY for like on MySQL/MariaDB and LOWER for ilike elsewhere', () => {
    assert.match(compile('mysql', cond('name', 'like', '%a%')).sql, /LIKE BINARY/);
    assert.match(compile('mariadb', cond('name', 'like', '%a%')).sql, /LIKE BINARY/);
    assert.match(compile('sqlite', cond('name', 'ilike', '%a%')).sql, /LOWER\(`name`\) LIKE LOWER\(\?\)/);
  });

  it('refuses the range operators on engines without arrays', () => {
    for (const dialect of ['mysql', 'mariadb', 'mssql', 'oracle']) {
      assert.throws(() => compile(dialect, cond('name', 'cs', '{1}')), (error: unknown) => {
        assert.ok(error instanceof AnygrestError);
        assert.match(error.message, /not supported by/);
        return true;
      });
    }
    assert.match(compile('postgres', cond('name', 'cs', '{1}')).sql, /@>/);
  });

  it('refuses a regex operator on SQLite and a quantified match off PostgreSQL', () => {
    assert.throws(() => compile('sqlite', cond('name', 'match', 'a')), /not supported by sqlite/);
    assert.throws(() => compile('mysql', cond('name', 'match(any)', ['a'])), /not supported by mysql/);
  });
});

describe('quoted and qualified columns', () => {
  it('qualifies columns with a plain or quoted prefix', () => {
    const plain = compile('postgres', cond('id', 'eq', '1'), { prefix: 'items' });
    assert.match(plain.sql, /items\.id::text = \?/);
    const quoted = compile('postgres', cond('ID', 'eq', '1'), { prefix: 'items' });
    assert.match(quoted.sql, /items\."ID"::text = \?/);
    const odd = compile('postgres', cond('id', 'eq', '1'), { prefix: 'my alias' });
    assert.match(odd.sql, /"my alias"\.id::text = \?/);
  });

  it('keeps a column already written with quotes', () => {
    const compiled = compile('postgres', cond('"Weird Name"', 'eq', '1'));
    assert.match(compiled.sql, /"Weird Name"/);
    const prefixed = compile('postgres', cond('"Weird Name"', 'eq', '1'), { prefix: 'items' });
    assert.match(prefixed.sql, /items\./);
  });
});

describe('text search filters', () => {
  it('renders to_tsquery variants with and without a dictionary', () => {
    const fts = compile('postgres', cond('name', 'fts', 'hello'));
    assert.match(fts.sql, /to_tsvector\("name"\) @@ to_tsquery\(\?::text\)/);
    const plfts = compile('postgres', cond('name', 'plfts(english)', 'hello world'));
    assert.match(plfts.sql, /plainto_tsquery\('english', \?::text\)/);
    const phfts = compile('postgres', cond('name', 'phfts(german)', 'a b'));
    assert.match(phfts.sql, /phraseto_tsquery\('german', \?::text\)/);
    const wfts = compile('postgres', cond('name', 'wfts', 'a or b'));
    assert.match(wfts.sql, /websearch_to_tsquery\(\?::text\)/);
  });

  it('casts a json column to text and leaves a tsvector column bare', () => {
    const json = compile('postgres', cond('data', 'fts', 'x'), { columns: columnTypes(table.columns) });
    assert.match(json.sql, /to_tsvector\("data"::text\)/);
    const tsvector = compile('postgres', cond('body', 'fts', 'x'), { columns: new Map([['body', { dataType: 'tsvector' }]]) });
    assert.match(tsvector.sql, /\(?"body" @@/);
    const domain = compile('postgres', cond('body', 'fts', 'x'), { columns: new Map([['body', { dataType: 'public.doc', baseType: 'jsonb' }]]) });
    assert.match(domain.sql, /to_tsvector\("body"::text\)/);
    const unknown = compile('postgres', cond('body', 'fts', 'x'));
    assert.match(unknown.sql, /to_tsvector\("body"\)/);
  });

  it('uses a computed column as the text search field', () => {
    const options = tableFilterOptions({ dialect: 'postgres', knex: client('pg') }, table);
    const compiled = compile('postgres', cond('always_true', 'fts', 'x'), options);
    assert.match(compiled.sql, /"always_true"\(items\)\) @@/);
    assert.match(compiled.sql, /"always_true"\(items\)/);
  });

  it('refuses a text search off PostgreSQL and an invalid dictionary', () => {
    assert.throws(() => compile('sqlite', cond('name', 'fts', 'x')), (error: unknown) => {
      assert.ok(error instanceof AnygrestError);
      assert.match(error.message, /not supported by sqlite/);
      return true;
    });
    assert.throws(() => compile('postgres', cond('name', "fts(bad')", 'x')), /invalid text search configuration/);
  });

  it('reads the catalogue type through columnType when columns has no entry', () => {
    const compiled = compile('postgres', cond('name', 'fts', 'x'), { columnType: () => 'jsonb' });
    assert.match(compiled.sql, /to_tsvector\("name"::text\)/);
  });
});

describe('columnType and computed column errors', () => {
  it('throws on an invalid identifier in a qualified filter', () => {
    assert.throws(() => compile('postgres', cond('bad\u0001name', 'eq', '1')), (error: unknown) => {
      assert.ok(error instanceof AnygrestError);
      assert.match(error.message, /invalid identifier/);
      return true;
    });
  });

  it('throws on a quantifier whose column type is unsafe', () => {
    assert.throws(
      () => compile('postgres', cond('id', 'eq(any)', ['1']), { columnType: () => 'int; drop table x' }),
      (error: unknown) => {
        assert.ok(error instanceof AnygrestError);
        assert.match(error.message, /invalid cast type/);
        return true;
      },
    );
  });
});
describe('plain comparison branches', () => {
  it('uses the plain builders for every comparison without a cast', () => {
    assert.match(compile('postgres', cond('id', 'neq', '1')).sql, /"id" <> \?/);
    assert.match(compile('postgres', cond('id', 'gt', '1')).sql, /"id" > \?/);
    assert.match(compile('postgres', cond('id', 'gte', '1')).sql, /"id" >= \?/);
    assert.match(compile('postgres', cond('id', 'lt', '1')).sql, /"id" < \?/);
    assert.match(compile('postgres', cond('id', 'lte', '1')).sql, /"id" <= \?/);
    assert.match(compile('postgres', cond('id', 'like', '%a%')).sql, /LIKE \?/);
    assert.match(compile('postgres', cond('id', 'ilike', '%a%')).sql, /ILIKE \?/);
  });

  it('uses a forced raw comparison when the condition is cast or computed', () => {
    assert.match(compile('postgres', cond('id', 'gt', '1', { cast: 'int' })).sql, /> \?/);
    const options = tableFilterOptions({ dialect: 'postgres', knex: client('pg') }, table);
    assert.match(compile('postgres', cond('always_true', 'neq', 'true'), options).sql, /<> \?/);
  });

  it('renders an in list with and without nulls and an empty list', () => {
    const list = compile('postgres', cond('id', 'in', ['1', '2']));
    assert.match(list.sql, /"id" = \? or "id" = \?/);
    const withNull = compile('postgres', cond('id', 'in', ['1', null]));
    assert.match(withNull.sql, /"id" is null/);
    const empty = compile('postgres', cond('id', 'in', []));
    assert.match(empty.sql, /1 = 0/);
    const onlyNull = compile('postgres', cond('id', 'in', [null]));
    assert.match(onlyNull.sql, /"id" is null/);
    const parsedEmpty = compile('postgres', cond('id', 'in', [], { textParser: () => 'test.color' }));
    assert.match(parsedEmpty.sql, /1 = 0/);
  });

  it('renders a json in list on a non-postgres dialect with the plain operand', () => {
    const path = { operations: [{ kind: 'value' as const, operand: { key: 'k', index: false } }] };
    const compiled = compile('mysql', cond('data', 'in', ['a'], { jsonPath: path } as never));
    assert.match(compiled.sql, / = \?/);
    const pg = compile('postgres', cond('data', 'in', ['a'], { jsonPath: path } as never));
    assert.match(pg.sql, /::jsonb/);
  });

  it('renders a json comparison on a non-postgres dialect with the plain operand', () => {
    const path = { operations: [{ kind: 'value' as const, operand: { key: 'k', index: false } }] };
    const compiled = compile('mysql', cond('data', 'eq', 'a', { jsonPath: path } as never));
    assert.match(compiled.sql, / = \?/);
  });
});

describe('is filter variants', () => {
  it('renders not_null, false and unknown without a forced expression', () => {
    assert.match(compile('postgres', cond('id', 'is', 'not_null')).sql, /"id" is not null/);
    assert.match(compile('postgres', cond('id', 'is', false)).sql, /IS FALSE/);
    assert.match(compile('sqlite', cond('id', 'is', false)).sql, /= 0/);
    assert.match(compile('sqlite', cond('id', 'is', null, { trilean: 'unknown' })).sql, /is null/);
    assert.match(compile('postgres', cond('id', 'is', null, { cast: 'text', trilean: 'unknown' })).sql, /IS UNKNOWN/);
  });

  it('throws on an unknown operator', () => {
    assert.throws(() => compile('postgres', cond('id', 'bogus', '1')), /unsupported operator/);
  });
});

describe('quantifier and regex variants', () => {
  it('renders every quantified operator on PostgreSQL', () => {
    const pg = { columnType: () => 'int' };
    assert.match(compile('postgres', cond('id', 'gt(any)', ['1'], {}), pg).sql, /> ANY\(/);
    assert.match(compile('postgres', cond('id', 'gte(all)', ['1'], {}), pg).sql, />= ALL\(/);
    assert.match(compile('postgres', cond('id', 'lt(any)', ['1'], {}), pg).sql, /< ANY\(/);
    assert.match(compile('postgres', cond('id', 'lte(all)', ['1'], {}), pg).sql, /<= ALL\(/);
    assert.match(compile('postgres', cond('name', 'match(any)', ['a'])).sql, /~ ANY\(/);
    assert.match(compile('postgres', cond('name', 'imatch(all)', ['a'])).sql, /~\* ALL\(/);
    assert.match(compile('postgres', cond('name', 'like(all)', ['a'])).sql, /LIKE ALL\(/);
    assert.match(compile('postgres', cond('name', 'not.ilike(any)', ['a'])).sql, /ILIKE ANY\(/);
  });

  it('filters out null elements from a quantified list', () => {
    const compiled = compile('postgres', cond('name', 'like(any)', ['a', null]));
    assert.deepEqual(compiled.bindings, ['a']);
  });

  it('renders per-element like quantifiers where there are no arrays', () => {
    const any = compile('sqlite', cond('name', 'like(any)', ['a', 'b']));
    assert.match(any.sql, /`name` LIKE \? or `name` LIKE \?/);
    const all = compile('sqlite', cond('name', 'ilike(all)', ['a', 'b']));
    assert.match(all.sql, /LOWER\(`name`\) LIKE LOWER\(\?\) and LOWER\(`name`\) LIKE LOWER\(\?\)/);
    const emptyAny = compile('sqlite', cond('name', 'like(any)', []));
    assert.match(emptyAny.sql, /1 = 0/);
    const emptyAll = compile('sqlite', cond('name', 'like(all)', []));
    assert.match(emptyAll.sql, /1 = 1/);
  });

  it('renders regex per dialect', () => {
    assert.match(compile('postgres', cond('name', 'match', 'a')).sql, /"name" ~ \?/);
    assert.match(compile('postgres', cond('name', 'imatch', 'a')).sql, /"name" ~\* \?/);
    assert.match(compile('mysql', cond('name', 'match', 'a')).sql, /REGEXP_LIKE\(`name`, \?, 'c'\)/);
    assert.match(compile('mysql', cond('name', 'imatch', 'a')).sql, /REGEXP_LIKE\(`name`, \?, 'i'\)/);
    assert.match(compile('mariadb', cond('name', 'match', 'a')).sql, /REGEXP BINARY \?/);
    const mariaInsensitive = compile('mariadb', cond('name', 'imatch', 'a'));
    assert.match(mariaInsensitive.sql, /REGEXP CONCAT\(\?, \?\)/);
    assert.deepEqual(mariaInsensitive.bindings, ['(?i)', 'a']);
    assert.match(compile('mssql', cond('name', 'match', 'a')).sql, /REGEXP_LIKE\(\[name\], \?\)/);
    assert.match(compile('mssql', cond('name', 'imatch', 'a')).sql, /REGEXP_LIKE\(\[name\], \?, 'i'\)/);
    assert.match(compile('oracle', cond('name', 'match', 'a')).sql, /REGEXP_LIKE\("name", \?\)/);
    assert.match(compile('oracle', cond('name', 'imatch', 'a')).sql, /REGEXP_LIKE\("name", \?, 'i'\)/);
  });
});

describe('identifier wrapping', () => {
  it('falls back to plain double quoting without a query compiler', () => {
    const db = client('sqlite3');
    const rawClient = db.client as unknown as {
      wrapIdentifier: (value: string, orig: (v: string) => string) => string;
      queryCompiler: unknown;
    };
    const originalWrap = rawClient.wrapIdentifier.bind(rawClient);
    const originalCompiler = rawClient.queryCompiler;
    rawClient.wrapIdentifier = (value, orig) => originalWrap(value, orig);
    const qb = db('items').select('*');
    rawClient.queryCompiler = undefined;
    try {
      applyFilters(qb, cond('name', 'eq', 'a'), { dialect: 'sqlite', knex: db });
    } finally {
      rawClient.queryCompiler = originalCompiler;
    }
    const sql = qb.toSQL().sql;
    assert.match(sql, /`name` = \?/);
  });
});