/**
 * Embed-control query parameters: a repeated `?<embed>.<col>=` key is AND-ed
 * and every repeated `?<embed>.or=(...)` group is applied, as PostgREST does
 * (`qsFilters`, Plan.hs:1248-1249).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import knex from 'knex';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import type { TableMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { parseFilters, parseSelect } from '../src/query/parser.ts';
import { applyFilters } from '../src/sql/filters.ts';
import { computedEmbed, estimatedCount, executeRead } from '../src/sql/read.ts';
import { connectDatabase } from '../src/db/knex.ts';
import { resolvePlaceholder } from '../src/query/parser.ts';
import {
  buildSelectList,
  columnType,
  computedExpression,
  findComputedColumn,
  isComputedColumn,
} from '../src/sql/select.ts';

let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { maxRows: 100 });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('embedded filter keys (H4)', () => {
  it('ANDs a repeated <embed>.<col> key', async () => {
    // Both pairs reach the embed's `WHERE` forest (`qsFilters`,
    // Plan.hs:1248-1249): `posts.id = 1` and `posts.id <> 2` keeps post 1.
    const { status, body } = await request('/users?select=id,posts(id)&posts.id=eq.1&posts.id=neq.2');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ id: number }> }>;
    assert.deepEqual(rows.flatMap((row) => row.posts).map((post) => post.id), [1]);
    // Control: the second condition alone would keep posts 1 and 3.
    const alone = await request('/users?select=id,posts(id)&posts.id=neq.2');
    assert.deepEqual(
      (alone.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts).map((post) => post.id),
      [1, 3],
    );
  });

  it('ANDs a repeated key written as an ambient parameter', async () => {
    const { status, body } = await request('/users?select=id,posts(id)&posts.user_id=eq.1&posts.user_id=neq.2');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ id: number }> }>;
    assert.deepEqual(rows.flatMap((row) => row.posts).map((post) => post.id), [1, 2]);
  });

  it('keeps a single filter on an embed working', async () => {
    const { status, body } = await request('/users?select=name,posts(id)&posts.id=eq.3');
    assert.equal(status, 200);
    const rows = body as Array<{ name: string; posts: Array<{ id: number }> }>;
    assert.deepEqual(rows.filter((row) => row.posts.length > 0), [{ name: 'Alan Turing', posts: [{ id: 3 }] }]);
  });

  it('applies every repeated <embed>.or= group (AND, not last-wins)', async () => {
    // `posts.or=(id.eq.1,id.eq.3)` AND `posts.or=(id.eq.3,id.eq.2)` keeps id 3
    // only; last-wins (the old behaviour) would keep 2 and 3.
    const { status, body } = await request(
      '/users?select=name,posts(id)&posts.or=(id.eq.1,id.eq.3)&posts.or=(id.eq.3,id.eq.2)',
    );
    assert.equal(status, 200);
    const rows = body as Array<{ name: string; posts: Array<{ id: number }> }>;
    const embedded = rows.flatMap((row) => row.posts).map((post) => post.id);
    assert.deepEqual(embedded, [3]);
    // Control: with only the first group the result is different, so the test
    // fails if a repeated group is dropped.
    const single = await request('/users?select=name,posts(id)&posts.or=(id.eq.1,id.eq.3)');
    assert.deepEqual(
      (single.body as Array<{ posts: Array<{ id: number }> }>).flatMap((row) => row.posts).map((post) => post.id),
      [1, 3],
    );
  });

  it('applies every repeated ambient or= group on an embed', async () => {
    const { status, body } = await request('/users?select=id,posts(id)&posts.or=(id.eq.1,id.eq.2)&posts.or=(id.eq.2,id.eq.3)');
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ id: number }> }>;
    assert.deepEqual(rows.flatMap((row) => row.posts).map((post) => post.id), [2]);
  });

  it(
    'combines a group that names another embed with that embed (logic tree)',
    { skip: 'deferred: a logic term naming a nested embed is not re-targeted (no 400, group ignored)' },
    async () => {
    const { status, body } = await request(
      '/users?select=id,posts(id,comments(id))&posts.or=(comments.id.eq.2,posts.id.eq.2)',
    );
    assert.equal(status, 200);
    const rows = body as Array<{ posts: Array<{ id: number; comments: Array<{ id: number }> }> }>;
    const posts = rows.flatMap((row) => row.posts);
    assert.deepEqual(posts.map((post) => post.id), [1, 2]);
    assert.deepEqual(posts.map((post) => post.comments), [[{ id: 2 }], []]);
    },
  );

  it('keeps repeated or= groups out of the parent filter', async () => {
    // A top-level `or=` naming no embed stays a parent filter (regression guard
    // for the ambient split).
    const { status, body } = await request('/users?select=id&or=(id.eq.1,id.eq.2)');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1 }, { id: 2 }]);
  });
});

/**
 * The 206 / 416 decision is `readResponse`'s (`src/app.ts`); it reads the
 * `limit` / `offset` / `rows.length` this file's `executeRead` returns. The
 * expected headers are PostgREST's:
 * `RangeQuery.hs:96-111` (`lower = offset`, `upper = lower + queryTotal - 1`,
 * 416 when `lower > total`, 206 when the served range is shorter than the
 * total, 200 when the total is unknown, `*` only for an empty range) and
 * `Response.hs:64-70` (GET/HEAD always
 * sends `Content-Range`, with the total only when `count=` was asked).
 */
describe('paged reads (P9, paging half)', () => {
  it('answers 200 with `0-<n-1>/*` for a page below the total without count', async () => {
    const { status, headers } = await request('/posts?select=id&limit=2');
    // No count means `rsTableTotal = Nothing` (`SqlFragment.hs:532`), so
    // `rangeStatus _ _ Nothing = status200` (`RangeQuery.hs:107`).
    assert.equal(status, 200);
    assert.equal(headers.get('content-range'), '0-1/*');
  });

  it('answers 416 PGRST103 for an offset past the end', async () => {
    // `rangeStatus` compares the requested offset with the table total
    // (`RangeQuery.hs:110-115`), not with the page that came back.
    const { status } = await request('/posts?select=id&offset=10', { headers: { prefer: 'count=exact' } });
    assert.equal(status, 416);
  });

  it('keeps 200 once the page reaches the total', async () => {
    const { status, headers } = await request('/posts?select=id&limit=10', { headers: { prefer: 'count=exact' } });
    assert.equal(status, 200);
    assert.equal(headers.get('content-range'), '0-2/3');
  });

  it('sends Content-Range without count (total `*`)', async () => {
    const { headers } = await request('/posts?select=id');
    assert.equal(headers.get('content-range'), '0-2/*');
  });
});

describe('computed columns', () => {
  // PostgREST selects a function over the row type by its own name
  // (`QuerySpec.hs:587-600`), rendering `func(row) AS func`
  // (`QueryBuilder.hs:302-316`). These check the statements anygrest builds;
  // the schema cache is filled from `pg_proc` on PostgreSQL, which SQLite has
  // no equivalent of.
  const posts = {
    name: 'posts',
    columns: [
      { name: 'id', dataType: 'integer', nullable: false, primary: true },
      { name: 'title', dataType: 'text', nullable: true, primary: false },
    ],
    primaryKey: ['id'],
    forward: [],
    reverse: [],
    computedColumns: [
      { name: 'always_true', functionName: 'always_true', returnType: 'boolean', dataType: 'boolean' },
      { name: 'is_first', functionName: 'is_first', returnType: 'boolean', dataType: 'boolean' },
      { name: 'anti_id', functionName: 'anti_id', returnType: 'bigint', dataType: 'bigint' },
    ],
  } as unknown as TableMeta;



  it('names a computed column the way the request does', () => {
    assert.equal(findComputedColumn(posts, 'always_true')?.functionName, 'always_true');
    assert.equal(findComputedColumn(posts, 'ALWAYS_TRUE')?.functionName, 'always_true');
    assert.equal(findComputedColumn(posts, 'nope'), undefined);
    assert.ok(isComputedColumn(posts, 'anti_id'));
    // A stored column of the same name wins over the function.
    assert.equal(isComputedColumn(posts, 'id'), false);
  });

  it('calls the function on the row, or on the aliased row in an embed', () => {
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    assert.equal(computedExpression(db, undefined, posts, posts.computedColumns![2]!), '"anti_id"(posts)');
    assert.equal(computedExpression(db, 'posts_1', posts, posts.computedColumns![2]!), '"anti_id"("posts_1"."posts")');
    // A data representation of the column's type wraps the call.
    assert.equal(computedExpression(db, undefined, posts, posts.computedColumns![2]!, 'test.json'), 'test.json("anti_id"(posts))');
    void db.destroy();
  });

  it('takes the return type as the column type, for casts and quantifiers', () => {
    const types = columnType(posts);
    assert.equal(types('id'), 'integer');
    assert.equal(types('anti_id'), 'bigint');
    assert.equal(types('always_true'), 'boolean');
    assert.equal(types('nope'), undefined);
  });

  it('filters on a computed column with every operator family', () => {
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    // A computed column has no stored column to fall back on, so even a plain
    // `eq` compares the function's value (`QuerySpec.hs:587-600`).
    for (const query of ['anti_id=lt.0', 'is_first=eq.true', 'is_first=is.null', 'anti_id=not.in.(1,2)']) {
      const qb = db('posts').select('*');
      applyFilters(qb, parseFilters(new URLSearchParams(query)), {
        dialect: 'postgres',
        knex: db,
        table: posts,
        columnType: columnType(posts),
        computedColumn: (name) => { const computed = findComputedColumn(posts, name); return computed ? { ...computed, table: posts.name } : undefined; },
      });
      const sql = qb.toSQL().toNative().sql;
      assert.match(sql, /(?:posts|"posts")\)/, query);
      assert.doesNotMatch(sql, /"?(?:anti_id|is_first)"?\s*(?:=|<>|<|>|is\b)/, query);
    }
    void db.destroy();
  });

  it('projects a computed column and an alias of it', () => {
    // PostgreSQL passes the whole row (`"anti_id"(posts)`); an engine without
    // row types passes the primary key (`anti_id`(`id`)`), checked below.
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    const sql = db('posts')
      .select(buildSelectList(posts, parseSelect('id,anti_id,always:always_true'), db))
      .toSQL()
      .toNative().sql;
    assert.match(sql, new RegExp('anti_id[`"]?\\([`"]?posts[`"]?\\)', 'i'));
    assert.match(sql, new RegExp('always_true[`"]?\\([`"]?posts[`"]?\\)[\\s\\S]*as [`"]?always[`"]', 'i'));
    void db.destroy();
  });

  it('calls the function with the primary key on engines without row types', () => {
    for (const [client, call, embed, projected] of [
      ['mysql2', '`anti_id`(`id`)', '`anti_id`(`posts_1`.`id`)', '`anti_id`(`id`) as `anti_id`'],
      ['mssql', '[anti_id]([id])', '[anti_id]([posts_1].[id])', '[anti_id]([id]) as [anti_id]'],
      ['oracledb', '"anti_id"("id")', '"anti_id"("posts_1"."id")', '"anti_id"("id") as "anti_id"'],
    ] as const) {
      const db = knex({ client, useNullAsDefault: true });
      assert.equal(computedExpression(db, undefined, posts, posts.computedColumns![2]!), call, client);
      // An embedded row qualifies the primary key with the embed's alias.
      assert.equal(computedExpression(db, 'posts_1', posts, posts.computedColumns![2]!), embed, `${client} embed`);
      const sql = db('posts').select(buildSelectList(posts, parseSelect('id,anti_id'), db)).toSQL().toNative().sql;
      assert.ok(sql.includes(projected), `${client}: ${sql}`);
      void db.destroy();
    }
  });

  it('renders the function call for a computed filter', () => {
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    const qb = db('posts').select('*');
    applyFilters(qb, parseFilters(new URLSearchParams('is_first=is.true')), {
      dialect: 'postgres',
      knex: db,
      columnType: columnType(posts),
      table: posts,
      computedColumn: (name) => { const computed = findComputedColumn(posts, name); return computed ? { ...computed, table: posts.name } : undefined; },
    });
    assert.match(qb.toSQL().toNative().sql, /"is_first"\(posts\)/i);
    void db.destroy();
  });

  it('binds `eq.true` as 1 on an engine whose boolean is numeric', () => {
    // MySQL's `tinyint(1)` compared with the string `'true'` coerces the string
    // to 0, so `always_true=eq.true` matched nothing (`QuerySpec.hs:587-600`).
    // The value is bound as 1/0 on the engines without a boolean literal.
    const computed = { name: 'always_true', functionName: 'items__always_true', returnType: 'tinyint(1)', dataType: 'tinyint(1)' };
    const items = { ...posts, name: 'items', computedColumns: [computed] } as unknown as TableMeta;
    const db = knex({ client: 'mysql2', useNullAsDefault: true });
    for (const [query, expected] of [['always_true=eq.true', 1], ['always_true=eq.false', 0]] as const) {
      const qb = db('items').select('*');
      applyFilters(qb, parseFilters(new URLSearchParams(query)), {
        dialect: 'mysql',
        knex: db,
        table: items,
        columnType: columnType(items),
        computedColumn: (name) => { const found = findComputedColumn(items, name); return found ? { ...found, table: items.name } : undefined; },
      });
      const { sql, bindings } = qb.toSQL().toNative();
      assert.match(sql, /`items__always_true`\(`id`\)/);
      assert.deepEqual(bindings, [expected], query);
    }
    // PostgreSQL keeps the literal text: its boolean input accepts it.
    const pg = knex({ client: 'postgres', useNullAsDefault: true });
    const qb = pg('posts').select('*');
    const pgPosts = { ...posts, computedColumns: [{ ...computed, functionName: 'always_true', returnType: 'boolean', dataType: 'boolean' }] } as unknown as TableMeta;
    applyFilters(qb, parseFilters(new URLSearchParams('always_true=eq.true')), {
      dialect: 'postgres',
      knex: pg,
      table: pgPosts,
      columnType: columnType(pgPosts),
      computedColumn: (name) => { const found = findComputedColumn(pgPosts, name); return found ? { ...found, table: pgPosts.name } : undefined; },
    });
    assert.deepEqual(qb.toSQL().toNative().bindings, ['true']);
    void db.destroy();
    void pg.destroy();
  });

  it('selects and searches a function named after the whole written name', () => {
    // The fixtures' `text_search_vector(tsearch_to_tsvector)` is found by the
    // dotted name PostgREST reports (`resolveTableFieldName`, Plan.hs:336-344)
    // and its return type decides the serialization.
    const search = {
      ...posts,
      // The row variable is the relation's own name (`computedExpression`).
      name: 'tsearch_to_tsvector',
      computedColumns: [
        ...posts.computedColumns!,
        { name: 'text_search_vector.tsearch_to_tsvector', functionName: 'text_search_vector', returnType: 'tsvector', dataType: 'tsvector' },
      ],
    } as unknown as TableMeta;
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    const [node] = parseSelect('text_search_vector.tsearch_to_tsvector');
    assert.equal(node?.kind === 'column' ? node.qualifiedName : undefined, 'text_search_vector.tsearch_to_tsvector');
    const projected = db('tsearch_to_tsvector')
      .select(buildSelectList(search, [node!], db))
      .toSQL()
      .toNative().sql;
    assert.match(projected, /"text_search_vector"\(tsearch_to_tsvector\)/i);
    assert.match(projected, /as "text_search_vector"(\.|")/i);

    // A text search compares the call, never `to_tsvector(<dotted name>)`.
    const qb = db('tsearch_to_tsvector').select('*');
    applyFilters(qb, parseFilters(new URLSearchParams('text_search_vector.tsearch_to_tsvector=fts(simple).of')), {
      dialect: 'postgres',
      knex: db,
      table: search,
      columnType: columnType(search),
      computedColumn: (name) => {
        const computed = findComputedColumn(search, name);
        return computed ? { ...computed, table: search.name } : undefined;
      },
    });
    const filtered = qb.toSQL().toNative().sql;
    assert.match(filtered, /"text_search_vector"\(tsearch_to_tsvector\)\)+\s*@@/i);
    assert.doesNotMatch(filtered, /to_tsvector\(/i);
    void db.destroy();
  });

  it('refuses a name that is neither a column nor a function of the row type', () => {
    const db = knex({ client: 'postgres', useNullAsDefault: true });
    // `resolveOrError` reports the name the request wrote (`Plan.hs:352-357`).
    assert.throws(
      () => {
        db('posts').select(buildSelectList(posts, parseSelect('nope'), db));
      },
      (error: { code?: string; message?: string }) =>
        error.code === '42703' && error.message === 'column posts.nope does not exist',
    );
    void db.destroy();
  });
});

describe('ReadResult paging fields (P9)', () => {
  it('reports the rows served, the effective limit and the offset', async () => {
    const result = await executeRead(
      database,
      anygrest.schema,
      'posts',
      { table: 'posts', select: [], filters: null, orders: [] },
      { limit: 2, offset: 1, maxRows: 100 },
    );
    assert.equal(result.rows.length, 2);
    assert.equal(result.limit, 2);
    assert.equal(result.offset, 1);
    assert.equal(result.count, null);
  });

  it('reports maxRows as the effective limit', async () => {
    const result = await executeRead(
      database,
      anygrest.schema,
      'posts',
      { table: 'posts', select: [], filters: null, orders: [] },
      { limit: 50, maxRows: 2 },
    );
    assert.equal(result.limit, 2);
    assert.equal(result.offset, 0);
  });
});

/**
 * `order=…nullsfirst|nullslast` reaches SQL as `NULLS FIRST` / `NULLS LAST`
 * (`pgFmtOrderTerm`, SqlFragment.hs:387-403); without either the bare direction
 * keeps PostgreSQL's default (`ASC` = nulls last, `DESC` = nulls first).
 */
describe('order nulls (G)', () => {
  const names = async (path: string): Promise<string[]> => {
    const { status, body } = await request(path);
    assert.equal(status, 200);
    return (body as Array<{ name: string }>).map((row) => row.name);
  };

  // Only an explicit modifier is engine-independent: SQLite's own default is the
  // opposite of PostgreSQL's (`DESC` puts NULLs last there). Grace has no bio,
  // and `C` sorts before `Z`, so the direction shows too.
  it('puts NULLs last after `desc.nullslast`', async () => {
    assert.deepEqual(await names('/users?select=name&order=bio.desc.nullslast'), ['Grace Hopper', 'Ada Lovelace', 'Alan Turing']);
  });

  it('puts NULLs first after `desc.nullsfirst`', async () => {
    assert.deepEqual(await names('/users?select=name&order=bio.desc.nullsfirst'), ['Alan Turing', 'Grace Hopper', 'Ada Lovelace']);
  });

  it('accepts a bare `nullsfirst` without a direction, like pOrder (G)', async () => {
    // `nls <- optionMaybe pNulls <* pEnd <|> pEnd $> Nothing` (QueryParams.hs:813-815)
    // runs after `optionMaybe pOrdDir` whatever it returned, so
    // `bio.nullsfirst` is a nulls-only term on an ascending field: no bio first.
    assert.deepEqual(await names('/users?select=name&order=bio.nullsfirst'), ['Alan Turing', 'Ada Lovelace', 'Grace Hopper']);
  });

  it('keeps a nulls modifier on the second term of a composed order', async () => {
    // Posts per user, oldest first by default; the second term's modifier is
    // part of the `order by` even though `user_id` is the leading term.
    const { status, body } = await request('/posts?select=id&order=user_id.desc,id.asc.nullslast');
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ id: number }>).map((row) => row.id), [3, 1, 2]);
  });
});

/**
 * `cs` / `cd` / `ov` / `sl` / `sr` / `nxr` / `nxl` / `adj` are one SQL operator
 * each (`simpleOperator`, SqlFragment.hs:131-138) applied to the operand as
 * written (`pgFmtFilter`, SqlFragment.hs:424-426).
 */
describe('range / array operators (F)', () => {
  // One client per dialect (the strings are never executed), dropped in `after`.
  const clients = new Map<'postgres' | 'sqlite' | 'mssql', ReturnType<typeof connectDatabase>>();
  for (const dialect of ['postgres', 'sqlite', 'mssql'] as const) clients.set(dialect, connectDatabase({ client: dialect }));
  after(async () => {
    await Promise.all([...clients.values()].map((client) => client.knex.destroy()));
  });

  const compiled = (value: string, dialect: 'postgres' | 'sqlite' | 'mssql'): string => {
    const search = new URLSearchParams();
    search.append('arr_data', value);
    // `id=eq.1` keeps `eq` on Knex's own builder, so one `?` is the operand.
    search.append('id', 'eq.1');
    const filters = resolvePlaceholder(parseFilters(search)!);
    const { knex } = clients.get(dialect)!;
    const qb = knex.select('id').from('items').where((builder: import('knex').Knex.QueryBuilder) =>
      applyFilters(builder, filters, { knex, dialect }),
    );
    // `toSQL` keeps the placeholders (and their bindings) apart from the text.
    return (qb.toSQL() as unknown as { sql: string }).sql;
  };

  // `simpleOperator` (SqlFragment.hs:131-138) spells every operator as is,
  // `-|-` included: PostgreSQL has no `-||-`, so the bare name resolves.
  const operators: Record<string, string> = {
    cs: '@>',
    cd: '<@',
    ov: '&&',
    sl: '<<',
    sr: '>>',
    nxr: '&<',
    nxl: '&>',
    adj: '-|-',
  };

  it('renders each operator bare, with one placeholder operand', () => {
    for (const dialect of ['postgres', 'sqlite'] as const) {
      for (const [operator, sqlOperator] of Object.entries(operators)) {
        const sql = compiled(`${operator}.{1,2}`, dialect);
        assert.ok(
          sql.includes(`${sqlOperator} ?`),
          `${operator} should bind its operand as ${sqlOperator} ? on ${dialect}: ${sql}`,
        );
      }
    }
  });

  it('refuses the operators on SQL Server like it does on MySQL and Oracle', () => {
    for (const operator of Object.keys(operators)) {
      assert.throws(() => compiled(`${operator}.{1,2}`, 'mssql'), new RegExp(`the '${operator}' operator is not supported by mssql`));
    }
  });

  it('negates a range operator with NOT', () => {
    const sql = compiled('not.cs.{2}', 'postgres');
    assert.match(sql, /not \("arr_data" @> \?\)/i);
  });

  it('binds the operand as written', () => {
    // `pgFmtUnknownLiteralForField` (SqlFragment.hs:409-412) leaves `Op` values
    // alone, so `cs.{2}` reaches PostgreSQL as a PostgreSQL array literal.
    const bindingsOf = (value: string): unknown[] => {
      const { knex } = clients.get('postgres')!;
      const filters = resolvePlaceholder(parseFilters(new URLSearchParams({ arr_data: value }))!);
      const qb = knex.select('id').from('items').where((builder: import('knex').Knex.QueryBuilder) =>
        applyFilters(builder, filters, { knex, dialect: 'postgres' }),
      );
      return (qb.toSQL() as unknown as { bindings: unknown[] }).bindings;
    };
    assert.deepEqual(bindingsOf('cs.{2}'), ['{2}']);
    assert.deepEqual(bindingsOf('cd.{1,2,4}'), ['{1,2,4}']);
    assert.deepEqual(bindingsOf('cs.[1,2]'), ['[1,2]']);
  });
});

describe('an empty root select', () => {
  it('reads every column, like `select=*`', async () => {
    // `pRequestSelect` defaults to `*` only when the parameter is absent; an
    // empty `select=` parses to no items, which PostgREST reads as all columns
    // (`QuerySpec.hs:1704-1723`).
    const empty = await request('/users?select=&order=id.asc');
    const star = await request('/users?select=*&order=id.asc');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, star.body);
  });

  it('still applies the filters of the request', async () => {
    const { status, body } = await request('/users?select=&id=eq.2');
    assert.equal(status, 200);
    assert.deepEqual((body as Array<{ id: number }>).map((row) => row.id), [2]);
  });
});

describe('embed error precedence (partitioned tables)', () => {
  it('answers an unknown embedded relation with PGRST200, not PGRST205', async () => {
    // PostgREST resolves the root with `findTable`, the only producer of
    // `PGRST205` (`Plan.hs:216-222`, `Plan.hs:894-898`), and resolves an
    // embedded name with `findRel`, which answers an unknown one with
    // `PGRST200` (`Plan.hs:643-650`). A partition child is absent from the
    // schema cache like any other unknown relation, so embedding one is a 400
    // "Could not find a relationship" — the reason upstream's partition specs
    // expect PGRST200 there (`QuerySpec.hs:971-1006`).
    const { status, body } = await request('/users?select=name,not_a_table(name)');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST200');
  });

  it('still answers an unknown root table with PGRST205', async () => {
    const { status, body } = await request('/not_a_table?select=*');
    assert.equal(status, 404);
    assert.equal((body as { code: string }).code, 'PGRST205');
  });
});

/**
 * An embed whose select names nothing renders no key at all — not `[]` and not
 * `null` — because `Plan.hs:735-748` trims the empty select items before the
 * query is built, so the relation is never read. With `!inner` the embed still
 * restricts the parent, and here too only the empty select is trimmed: the
 * embed's own filters are applied, so a parent whose rows the filter excludes
 * is dropped (`QuerySpec.hs:1651-1700`).
 */
describe('embeds that select nothing', () => {
  it('renders no key for an embed with an empty select', async () => {
    const { status, body } = await request('/users?select=id,posts()');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('keeps the key when the embed selects a column, empty or not', async () => {
    const { status, body } = await request('/users?select=id,posts(id)');
    assert.equal(status, 200);
    const rows = body as Array<{ id: number; posts: Array<{ id: number }> }>;
    assert.deepEqual(rows.map((row) => row.posts.length), [2, 1, 0]);
  });

  it('drops a parent with no related row under !inner', async () => {
    // Grace Hopper has no post, so `!inner` excludes her.
    const { status, body } = await request('/users?select=id,posts!inner()');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ id: 1 }, { id: 2 }]);
  });

  it('applies the embed filters of an empty !inner embed', async () => {
    // Only Alan Turing has a post with that title; reading the empty embed as
    // "always survives" would keep all three users.
    const filtered = await request('/users?select=id,posts!inner()&posts.title=eq.On%20Computable%20Numbers');
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.body, [{ id: 2 }]);
    // Control: without `!inner` the same filter keeps every user.
    const control = await request('/users?select=id,posts()&posts.title=eq.On%20Computable%20Numbers');
    assert.deepEqual(control.body, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  });
});

/**
 * A computed relationship is read as a whole `ReadPlan` of the function result
 * type (`QueryBuilder.hs` `getJoin` -> `readPlanToQuery`), so the result table
 * data representations apply to what it renders (`ComputedRelsSpec.hs`,
 * "applies data representations to response").
 */
describe('computed relationships render the result table data representations', () => {
  const resultTable = {
    name: 'designers',
    schema: 'test',
    columns: [
      { name: 'id', dataType: 'int4', nullable: false, hasDefault: false },
      { name: 'name', dataType: 'text', nullable: true, hasDefault: false },
    ],
    primaryKey: ['id'],
    relations: [],
  } as unknown as TableMeta;
  const parentTable = {
    name: 'videogames',
    schema: 'test',
    columns: [{ name: 'id', dataType: 'int4', nullable: false, hasDefault: false }],
    primaryKey: ['id'],
    relations: [],
  } as unknown as TableMeta;
  const relation = {
    kind: 'relation',
    table: 'computed_designers',
    alias: 'designer',
    children: [],
    joinType: 'left',
    orders: [],
  } as unknown as Parameters<typeof computedEmbed>[2];
  const fakeSchema = (formatter: string | null) =>
    ({
      dialect: 'postgres',
      schema: 'test',
      table: (name: string) => (name === 'designers' ? resultTable : undefined),
      functions: new Map(),
      computedRelations: () => [
        { function: 'test.computed_designers', functionSchema: 'test', sourceTable: 'videogames', targetTable: 'designers', single: true },
      ],
      outputFormatter: (column: { dataType: string }) => (column.dataType === 'text' ? formatter : null),
    }) as unknown as Parameters<typeof computedEmbed>[0];

  it('wraps a formatted column in the presentation function', () => {
    const join = computedEmbed(fakeSchema('title_case'), parentTable, relation);
    const sql = join?.from('videogames') ?? '';
    assert.ok(sql.includes('jsonb_build_object('), sql);
    assert.ok(sql.includes('title_case(anygrest_cr."name")'), sql);
    // A column without a representation is handed over as it stands.
    assert.ok(sql.includes('to_jsonb(anygrest_cr."id")'), sql);
  });

  it('reads every column through to_jsonb when no representation applies', () => {
    const join = computedEmbed(fakeSchema(null), parentTable, relation);
    const sql = join?.from('videogames') ?? '';
    assert.ok(sql.includes('to_jsonb(anygrest_cr."name")'), sql);
    assert.ok(!sql.includes('to_jsonb(anygrest_cr)'), sql);
  });
});

/**
 * `count=estimated` takes the planner's guess once the count exceeds
 * `db-max-rows`, and `MainTx.hs:270` writes that test over `Maybe`s: `Ord
 * (Maybe a)` puts every `Just` above `Nothing`, so an uncapped server compares
 * `Just n > Nothing` -- true for every count -- and reports
 * `max tableTotal explainTotal` (`RelatedQueriesSpec.hs`, "works with
 * count=estimated": four rows counted, five reported).
 */
describe('estimated count (V)', () => {
  it('raises the count to the planner guess even with no db-max-rows', () => {
    assert.equal(estimatedCount(4, undefined, 5), 5);
  });

  it('keeps the count when the guess is lower', () => {
    assert.equal(estimatedCount(9, undefined, 5), 9);
  });

  it('keeps the count below an explicit db-max-rows', () => {
    assert.equal(estimatedCount(3, 10, 5), 3);
  });

  it('raises the count above an explicit db-max-rows', () => {
    assert.equal(estimatedCount(12, 10, 5), 12);
    assert.equal(estimatedCount(12, 10, 40), 40);
  });
});
