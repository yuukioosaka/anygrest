import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { applyFilters } from '../src/sql/filters.ts';
import { parseFilters } from '../src/query/parser.ts';
import { booleanTypeCast, connectDatabase, type Dialect } from '../src/db/knex.ts';

// The `mssql` case asserts the grouping `applyFilters` builds, not the client's
// own quoting/binding, so it compiles through the `?`-formatting client.
function build(dialect: Dialect, query: string): string {
  const client = dialect === 'postgres' ? 'pg' : dialect === 'mysql' ? 'mysql2' : dialect === 'mssql' ? 'mysql2' : 'sqlite3';
  const db: Knex = knex({
    client,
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
    // The dotted spelling compiles to the same list of `LIKE`s.
    assert.match(build('postgres', 'title=like.anyof.{%25a%25,%25b%25}'), /"title" LIKE \$1 or "title" LIKE \$2/i);
    assert.match(build('postgres', 'title=not.like.allof.{%25a%25,%25b%25}'), /not \(\("?title"? LIKE \$1 and "?title"? LIKE \$2\)\)/i);
    // An empty list is `ANY` / `ALL` over an empty set: no row / every row.
    assert.match(build('postgres', 'title=like(anyof).{}'), /where \(1 = 0\)/i);
    assert.match(build('postgres', 'title=like(allof).{}'), /where \(1 = 1\)/i);
    assert.match(build('postgres', 'title=match.^a'), /"title" ~ \$1/i);
    assert.match(build('postgres', 'title=imatch.^a'), /"title" ~\* \$1/i);
    assert.match(build('mysql', 'title=match.^a'), /REGEXP_LIKE\(`title`, \?, 'c'\)/i);
    assert.match(build('mysql', 'title=imatch.^a'), /REGEXP_LIKE\(`title`, \?, 'i'\)/i);
    assert.match(build('postgres', 'id=isdistinct.1'), /"id" IS DISTINCT FROM \$1/i);
    // MySQL, MariaDB and Oracle have no `IS DISTINCT FROM`; each spells the
    // null-safe comparison its own way instead of failing with a 500.
    assert.match(build('mysql', 'id=isdistinct.1'), /NOT \(`id` <=> \?\)/i);
    assert.match(build('mariadb', 'id=isdistinct.1'), /NOT \(`id` <=> \?\)/i);
    assert.match(build('oracle', 'id=isdistinct.1'), /DECODE\([`"]id[`"], \?, 0, 1\) = 1/i);
    assert.match(build('postgres', 'id=not.eq.1'), /not \("id" = \$1\)/i);
    assert.throws(() => build('sqlite', 'title=match.^a'), /not supported by sqlite/);
  });

  it('compiles full-text search to the matching to_tsquery variant', () => {
    // A text column is wrapped in `to_tsvector` the same way (`SqlFragment.hs:281`).
    assert.match(build('postgres', 'title=fts.ada'), /to_tsvector\("title"\) @@ to_tsquery\(\$1::text\)/i);
    assert.match(build('postgres', 'title=plfts.ada'), /plainto_tsquery\(\$1::text\)/i);
    assert.match(build('postgres', 'title=phfts.ada'), /phraseto_tsquery\(\$1::text\)/i);
    assert.match(build('postgres', 'title=wfts.ada'), /websearch_to_tsquery\(\$1::text\)/i);
    // The search configuration is a string literal: unquoted, PostgreSQL reads it as a column.
    assert.match(build('postgres', 'title=fts(english).ada'), /to_tsquery\('english', \$1::text\)/i);
    assert.match(build('postgres', 'title=not.fts.ada'), /not \(\(to_tsvector\("title"\) @@ to_tsquery\(\$1::text\)\)\)/i);
    assert.throws(() => build('mysql', 'title=fts.ada'), /not supported by mysql/);
  });

  it('takes the dictionary of every text-search operator, optionally', () => {
    assert.match(build('postgres', 'title=fts(german).ada'), /to_tsquery\('german', \$1::text\)/i);
    assert.match(build('postgres', 'title=plfts(german).ada'), /plainto_tsquery\('german', \$1::text\)/i);
    assert.match(build('postgres', 'title=phfts(german).ada'), /phraseto_tsquery\('german', \$1::text\)/i);
    assert.match(build('postgres', 'title=wfts(german).ada'), /websearch_to_tsquery\('german', \$1::text\)/i);
    assert.match(build('postgres', 'title=phfts(german).Art%20Spass'), /phraseto_tsquery\('german', \$1::text\)/i);
    assert.match(
      build('postgres', 'title=not.phfts(german).ada'),
      /not \(\(to_tsvector\('german', "title"\) @@ phraseto_tsquery\('german', \$1::text\)\)\)/i,
    );
    // Without a dictionary the default configuration applies.
    assert.match(build('postgres', 'title=phfts.ada'), /phraseto_tsquery\(\$1::text\)/i);
  });

  it('refuses a dictionary that is not a bare identifier', () => {
    // The grammar only reads `[\w$]+` inside the parentheses; a quote, a
    // parenthesis or a space cannot become SQL text.
    for (const dictionary of ['bad%27%3B%20drop', 'a%2Cb', 'a%20b', 'a)', 'a)(b', 'a%0A']) {
      assert.throws(() => build('postgres', `title=fts(${dictionary}).x`), /failed to parse filter/);
    }
  });

  it('re-checks a dictionary that reaches the renderer by another route', () => {
    // The parser only lets `[A-Za-z0-9_$]+` through, so the renderer is the
    // last line of defence; a NUL defeats a `\w` / `^…$` check, so it is here.
    const db: Knex = knex({ client: 'pg' });
    const render = (dictionary: string) =>
      applyFilters(
        db('posts').select('*'),
        { kind: 'condition', column: 'title', operator: `fts(${dictionary})`, value: 'a', raw: 'a' },
        { dialect: 'postgres', knex: db },
      ).toSQL();
    for (const dictionary of [`bad\u0000'); drop table x; --`, `bad'); drop table x; --`, 'bad; drop', 'a b', 'a)(b']) {
      assert.throws(() => render(dictionary), /invalid text search configuration/, dictionary);
    }
    // Not even a recognised operator: `\r`/`\n` end the `$`-anchored match.
    assert.throws(() => render('a\n'), /unsupported operator/);
    // A valid dictionary with the same shape still renders, quoted.
    assert.match(render('german').sql, /to_tsquery\('german', \?::text\)/);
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

  it('ANDs a repeated filter key as two conditions, like qsFilters', () => {
    const sql = build('postgres', 'id=eq.1&id=lt.5');
    assert.match(sql, /"id" = \$1/i);
    assert.match(sql, /"id" < \$2/i);
    assert.match(sql, /= \$1\)+ and \(+\("id" < \$2\)/i);
  });

  it('spells every one-literal operator bare, with the operand bound as written', () => {
    // `simpleOperator` (SqlFragment.hs:131-138): `-|-` is written as is, next
    // to a bare `?`. `pgFmtFilter` -> `Op op val` binds the operand unchanged
    // (`pgFmtUnknownLiteralForField`, SqlFragment.hs:424-426/409-412).
    const expected: Record<string, string> = {
      cs: '"tags" @>',
      cd: '"tags" <@',
      ov: '"tags" &&',
      sl: '"tags" <<',
      sr: '"tags" >>',
      nxr: '"tags" &<',
      nxl: '"tags" &>',
      adj: '"tags" -|-',
    };
    for (const [operator, prefix] of Object.entries(expected)) {
      assert.ok(build('postgres', `tags=${operator}.{1,2}`).includes(`${prefix} $1`));
    }
  });
});

describe('range operand rendering', () => {
  const bindings = (query: string): unknown[] => {
    const db: Knex = knex({ client: 'pg' });
    const qb = db('posts').select('*');
    applyFilters(qb, parseFilters(new URLSearchParams(query)), { dialect: 'postgres', knex: db });
    return qb.toSQL().bindings as unknown[];
  };

  it('binds the operand exactly as written for every operator', () => {
    // Upstream expects `/ranges?range=cs.[1,2]` to match `[1,3]`
    // (test/spec/Feature/Query/AndOrParamsSpec.hs:141) and
    // `/entities?arr=cs.{1,2}` to match arrays holding both
    // (AndOrParamsSpec.hs:179), so neither form is rewritten.
    assert.deepEqual(bindings('tags=cs.[1,2]'), ['[1,2]']);
    assert.deepEqual(bindings('tags=cd.[1,6]'), ['[1,6]']);
    assert.deepEqual(bindings('tags=cs.{1,2}'), ['{1,2}']);
    assert.deepEqual(bindings('tags=ov.{1,2}'), ['{1,2}']);
    assert.deepEqual(bindings('tags=adj.(3,10]'), ['(3,10]']);
  });
});


describe('text search on a domain column', () => {
  /** Renders `payload=fts.ada` with the type information given for `payload`. */
  const render = (column: { dataType: string; baseType?: string }): string => {
    const db: Knex = knex({ client: 'pg' });
    return applyFilters(db('docs').select('*'), parseFilters(new URLSearchParams('payload=fts.ada')), {
      dialect: 'postgres',
      knex: db,
      columns: new Map([['payload', column]]),
    })
      .toSQL()
      .toNative()
      .sql;
  };

  it('casts a domain over json/jsonb to text, exactly as the plain type', () => {
    // `to_tsvector(<jsonb>)` has no such function: PostgREST reaches the `text`
    // signature through the `text` intermediate representation, which casts the
    // field (`Plan.hs:389`). The recursive base type decides (`baseTypesCte`,
    // `Catalog/Query.hs:18-58`), not the declared name.
    for (const base of ['json', 'jsonb']) {
      assert.match(render({ dataType: `public.${base}_doc`, baseType: base }), /to_tsvector\("payload"::text\) @@/i, base);
      // A domain and its plain type render identically: one code path.
      assert.equal(render({ dataType: `public.${base}_doc`, baseType: base }), render({ dataType: base }));
    }
  });

  it('leaves a domain over tsvector unwrapped, like the plain type', () => {
    // `Plan.hs:353-356` clears `cfToTsVector` for a `tsvector` column; a domain
    // over one is that same column, so a `to_tsvector` wrapper would both change
    // the meaning and be rejected by `@@`.
    assert.match(render({ dataType: 'public.tsvec', baseType: 'tsvector' }), /where \(\("payload" @@ to_tsquery/i);
    assert.equal(render({ dataType: 'public.tsvec', baseType: 'tsvector' }), render({ dataType: 'tsvector' }));
  });

  it('never casts a domain whose base type is not json-like', () => {
    // A domain over `text` needs no cast, and one over an integer keeps the
    // engine's own `to_tsvector` resolution.
    assert.equal(render({ dataType: 'public.title', baseType: 'text' }), render({ dataType: 'text' }));
    assert.match(render({ dataType: 'public.title', baseType: 'text' }), /to_tsvector\("payload"\) @@/i);
  });
});

describe('boolean columns on an engine with no boolean type', () => {
  // `mysql2` reports `TINYINT(1)` as a number, so a `boolean` column would fill
  // the row with `0`/`1` where every other engine writes `false`/`true`
  // (InsertSpec, "returns the inserted row on return=representation").
  const cast = (type: string, length: number, value: unknown): unknown =>
    booleanTypeCast({ type, length }, () => value);

  it('renders a TINYINT(1) as the boolean it stands for', () => {
    assert.equal(cast('TINY', 1, 0), false);
    assert.equal(cast('TINY', 1, 1), true);
  });

  it('keeps a NULL a NULL rather than folding it to false', () => {
    assert.equal(cast('TINY', 1, null), null);
    assert.equal(cast('TINY', 1, undefined), undefined);
  });

  it('leaves a wider integer alone: only TINYINT(1) is this engine\'s boolean', () => {
    assert.equal(cast('TINY', 4, 7), 7);
    assert.equal(cast('LONG', 11, 0), 0);
    assert.equal(cast('INT', 1, 5), 5);
  });
});

describe('a connection URL the driver will not parse itself', () => {
  // `tedious` rejects a URL string outright ("config.options.port property must
  // be of type number"), so `sqlserver://` has to reach it as an object. Before
  // this, `sqlserver://` could not start a server at all.
  it('hands SQL Server the object shape tedious expects', () => {
    const { knex: instance } = connectDatabase({
      client: 'mssql',
      connection: 'sqlserver://sa:p%40ss@db.example:51433/upstream',
    });
    const connection = (instance.client.config.connection ?? {}) as {
      server?: string;
      user?: string;
      password?: string;
      options?: { port?: number; database?: string };
    };
    assert.equal(connection.server, 'db.example');
    assert.equal(connection.user, 'sa');
    assert.equal(connection.password, 'p@ss');
    assert.equal(connection.options?.port, 51433);
    assert.equal(connection.options?.database, 'upstream');
  });
});
