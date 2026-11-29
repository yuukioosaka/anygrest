import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { applyFilters } from '../src/sql/filters.ts';
import { parseFilters } from '../src/query/parser.ts';

function build(dialect: 'postgres' | 'mysql' | 'sqlite', query: string): string {
  const db: Knex = knex({
    client: dialect === 'postgres' ? 'pg' : dialect === 'mysql' ? 'mysql2' : 'sqlite3',
    useNullAsDefault: true,
  });
  const qb = db('posts').select('*');
  applyFilters(qb, parseFilters(new URLSearchParams(query)), { dialect, knex: db });
  return qb.toSQL().toNative().sql;
}

describe('dialect compilation', () => {
  it('uses native ILIKE only on PostgreSQL', () => {
    assert.match(build('postgres', 'title=ilike.%25x%25'), /ilike/i);
    assert.doesNotMatch(build('postgres', 'title=ilike.%25x%25'), /lower/i);
    assert.match(build('mysql', 'title=ilike.%25x%25'), /LOWER\(`title`\) LIKE LOWER\(/i);
    assert.match(build('sqlite', 'title=ilike.%25x%25'), /LOWER\(`title`\) LIKE LOWER\(/i);
  });

  it('spells pattern lists, regex and distinct per engine', () => {
    assert.match(build('postgres', 'title=like(anyof).(%25a%25,%25b%25)'), /\(\("?title"? LIKE \$1 or "?title"? LIKE \$2\)\)/i);
    assert.match(build('postgres', 'title=like(allof).(%25a%25,%25b%25)'), /"title" LIKE \$1 and "title" LIKE \$2/i);
    assert.match(build('mysql', 'title=ilike(anyof).(%25a%25)'), /LOWER\(`title`\) LIKE LOWER\(/i);
    assert.match(build('postgres', 'title=match.^a'), /"title" ~ \$1/i);
    assert.match(build('postgres', 'title=imatch.^a'), /"title" ~\* \$1/i);
    assert.match(build('mysql', 'title=match.^a'), /`title` REGEXP \?/i);
    assert.match(build('postgres', 'id=isdistinct.1'), /"id" IS DISTINCT FROM \$1/i);
    assert.match(build('postgres', 'id=not.eq.1'), /not \("id" = \$1\)/i);
    assert.throws(() => build('sqlite', 'title=match.^a'), /not supported by sqlite/);
  });

  it('compiles full-text search to the matching to_tsquery variant', () => {
    assert.match(build('postgres', 'title=fts.ada'), /"title" @@ to_tsquery\(\$1::text\)/i);
    assert.match(build('postgres', 'title=plfts.ada'), /plainto_tsquery\(\$1::text\)/i);
    assert.match(build('postgres', 'title=phfts.ada'), /phraseto_tsquery\(\$1::text\)/i);
    assert.match(build('postgres', 'title=wfts.ada'), /websearch_to_tsquery\(\$1::text\)/i);
    // The search configuration is a string literal: unquoted, PostgreSQL reads it as a column.
    assert.match(build('postgres', 'title=fts(english).ada'), /to_tsquery\('english', \$1::text\)/i);
    assert.match(build('postgres', 'title=not.fts.ada'), /not \("title" @@ to_tsquery\(\$1::text\)\)/i);
    assert.throws(() => build('mysql', 'title=fts.ada'), /not supported by mysql/);
  });

  it('renders is.null and is.true per dialect', () => {
    assert.match(build('postgres', 'bio=is.null'), /"bio" is null/i);
    assert.match(build('postgres', 'published=is.true'), /is true/i);
    assert.match(build('sqlite', 'published=is.true'), /`published` = 1/i);
    assert.match(build('mysql', 'published=is.false'), /`published` = 0/i);
  });

  it('compiles or() as a single grouped expression', () => {
    const sql = build('postgres', 'or=(title.eq.a,title.eq.b)');
    assert.match(sql, /where \(\(+"title" = \$1\)+ or \(+"title" = \$2\)+\)/i);
  });

  it('compiles in() lists as an OR list (SQL Server cannot group IN)', () => {
    assert.match(build('mysql', 'id=in.(1,2)'), /where \(\(`id` = \? or `id` = \?\)\)/i);
    // The builder used by the tests formats every dialect with `?` placeholders.
    assert.match(build('mssql', 'id=in.(1,2)'), /where \(\(`id` = \? or `id` = \?\)\)/i);
  });

  it('compiles not.and into SQL NOT without a De Morgan rewrite', () => {
    const sql = build('sqlite', 'not.and=(published.eq.1,id.eq.2)');
    assert.match(sql, /where \(not \(\(+`published` = \?\)+ and \(+`id` = \?\)+\)\)/i);
    assert.doesNotMatch(sql, / or /i);
  });

  it('compiles not.or into SQL NOT', () => {
    const sql = build('sqlite', 'not.or=(published.eq.1,id.eq.2)');
    assert.match(sql, /where \(not \(\(+`published` = \?\)+ or \(+`id` = \?\)+\)\)/i);
    assert.doesNotMatch(sql, / and /i);
  });

  it('compiles nested and/or trees', () => {
    const sql = build('postgres', 'and=(published.eq.1,or=(title.eq.a,title.eq.b))');
    assert.match(sql, /"published" = \$1\)+ and /i);
    assert.match(sql, /"title" = \$2\)+ or \(+"title" = \$3/i);
  });

  it('ANDs repeated or= trees as separate groups (H4)', () => {
    const sql = build('sqlite', 'or=(title.eq.a)&or=(title.eq.b)');
    // Two groups, so the trees are AND-ed instead of the second replacing the first.
    assert.match(sql, /where \(\(+`title` = \?\)+\) and \(\(+`title` = \?\)+\)/i);
  });
});