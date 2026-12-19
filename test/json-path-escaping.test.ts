import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { createAnygrest, type AnygrestApp } from '../src/app.ts';
import type { Dialect } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import type { JsonPath } from '../src/query/ast.ts';
import { parseFilters, parseOrder, parseSelect } from '../src/query/parser.ts';
import { applyFilters } from '../src/sql/filters.ts';
import { buildSelectList, jsonExpression, sqlStringLiteral } from '../src/sql/select.ts';

type Engine = 'mysql' | 'standard';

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

function client(dialect: Dialect): Knex {
  return knex({ client: CLIENTS[dialect] as string, useNullAsDefault: true } as Knex.Config);
}

function toPath(key: string, kind: 'text' | 'json' = 'json'): JsonPath {
  return { operations: [{ kind, operand: { key, index: false } }] };
}

/**
 * Reads `sql` from its first single quote on as one string literal, tokenized
 * the way `engine` does. Throws when the literal is still open at the end (an
 * escape swallowed the closing quote, or a quote the engine sees is not
 * closed) — the unterminated-literal state the injection relied on.
 */
function closingQuote(sql: string, engine: Engine): { position: number; value: string } {
  const start = sql.indexOf("'");
  assert.notEqual(start, -1, `no string literal in ${sql}`);
  let value = '';
  for (let index = start + 1; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (engine === 'mysql' && char === '\\') {
      index += 1;
      assert.ok(index < sql.length, `unterminated escape in ${sql}`);
      value += sql[index];
      continue;
    }
    if (char !== "'") {
      value += char;
      continue;
    }
    if (sql[index + 1] === "'") {
      value += "'";
      index += 1;
      continue;
    }
    return { position: index, value };
  }
  assert.fail(`unterminated string literal in ${sql}`);
}

/** The text after the first literal closes — where the rest of the query must be. */
function bodyAfterLiteral(sql: string, engine: Engine): string {
  return sql.slice(closingQuote(sql, engine).position + 1);
}

/**
 * The keys of a `$`-rooted JSON path (`$.k`, `$."k"`), as the engines parse
 * it: `\` unescapes the next character inside a quoted segment.
 */
function pathKeys(path: string): string[] {
  const keys: string[] = [];
  for (const match of path.matchAll(/\$\.(?:([A-Za-z_][A-Za-z0-9_-]*)|"((?:[^"\\]|\\.)*)")/g)) {
    keys.push(match[1] ?? match[2]!.replace(/\\(.)/g, '$1'));
  }
  return keys;
}

describe('SQL string literal escaping', () => {
  it('doubles quotes everywhere and backslashes only where the engine reads them', () => {
    for (const dialect of ['postgres', 'cockroachdb', 'redshift', 'sqlite', 'mssql', 'oracle', '']) {
      assert.equal(sqlStringLiteral(dialect, "a\\b'c"), "'a\\b''c'", dialect);
    }
    for (const dialect of ['mysql', 'mariadb']) {
      assert.equal(sqlStringLiteral(dialect, "a\\b'c"), "'a\\\\b''c'", dialect);
    }
  });
});

describe('JSON path rendering of hostile keys', () => {
  // A key ending in a backslash: before the fix MariaDB got `'$.a\'`, whose
  // closing quote the backslash escaped, and a key holding `'` closed the
  // literal outright, so the rest of the request was read as SQL.
  const trailingBackslash = 'a\\';
  const quoteKey = "a' OR 1=1 --";
  const mixed = "a\\' OR 1=1 --";

  it('keeps a trailing backslash inside the literal on every engine', () => {
    const path = toPath(trailingBackslash);
    // `$."a\\"` is the JSON path for the key `a\`: the segment escapes the
    // backslash once, and the SQL literal escapes it again where backslash is
    // a SQL escape.
    const expected: Array<[Dialect, Engine, string]> = [
      ['mariadb', 'mysql', `json_extract(data, '$."a\\\\\\\\"')`],
      ['mysql', 'mysql', "data ->> 'a\\\\'"],
      ['sqlite', 'standard', `json_extract(data, '$."a\\\\"')`],
      ['mssql', 'standard', `JSON_QUERY(data, '$."a\\\\"')`],
      ['oracle', 'standard', `JSON_QUERY(data, '$."a\\\\"')`],
      ['postgres', 'standard', "data -> 'a\\'"],
    ];
    for (const [dialect, engine, sql] of expected) {
      assert.equal(jsonExpression(client(dialect), 'data', path, dialect), sql, dialect);
      const literal = closingQuote(sql, engine);
      // The literal closes where the query expects: the path holds the single
      // JSON-escaped backslash and reads back as the key `a\`.
      assert.equal(sql.slice(literal.position + 1).replace(/^\)+/, ''), '', dialect);
      if (dialect === 'mysql') {
        assert.equal(literal.value, trailingBackslash, dialect);
      } else if (dialect !== 'postgres') {
        // MariaDB's literal already ends in `\\` and the tokenizer read it as
        // one backslash; SQLite keeps the two that JSON reads as one.
        assert.equal(literal.value, '$."a\\\\"', dialect);
        assert.deepEqual(pathKeys(literal.value), [trailingBackslash], dialect);
      }
    }
  });

  it('cannot terminate the literal with a crafted key on any engine', () => {
    // The path segment the key becomes, before the SQL literal escapes it:
    // `\` -> `\\` and `"` -> `\"`.
    const segment = (key: string): string => key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    // MySQL/MariaDB also read `\` in a SQL literal as an escape.
    const mysqlLiteral = (text: string): string => text.replace(/\\/g, '\\\\').replace(/'/g, "''");
    const standardLiteral = (text: string): string => text.replace(/'/g, "''");
    for (const key of [quoteKey, mixed]) {
      const path = `$."${segment(key)}"`;
      const cases: Array<[Dialect, Engine, string, string]> = [
        ['mysql', 'mysql', `data ->> '${mysqlLiteral(key)}'`, ''],
        ['mariadb', 'mysql', `json_unquote(json_extract(data, '${mysqlLiteral(path)}'))`, '))'],
        ['sqlite', 'standard', `json_extract(data, '${standardLiteral(path)}')`, ')'],
        ['mssql', 'standard', `JSON_VALUE(data, '${standardLiteral(path)}')`, ')'],
        ['oracle', 'standard', `JSON_VALUE(data, '${standardLiteral(path)}')`, ')'],
      ];
      for (const [dialect, engine, sql, after] of cases) {
        assert.equal(jsonExpression(client(dialect), 'data', toPath(key, 'text'), dialect), sql, dialect);
        // The literal closes where the query expects; nothing of the key is
        // SQL, and the key the engine reads is the key the request wrote.
        assert.equal(bodyAfterLiteral(sql, engine), after, dialect);
        // The SQL literal's own value, before the JSON path parser reads it:
        // the key on MySQL's arrow operand, the quoted and escaped path
        // segment elsewhere. Either way the key it decodes to is the request's.
        const literal = closingQuote(sql, engine).value;
        if (dialect === 'mysql') {
          assert.equal(literal, key, dialect);
        } else {
          assert.equal(literal, `$."${segment(key)}"`, dialect);
          assert.deepEqual(pathKeys(literal), [key], dialect);
        }
      }
    }
  });

  it('quotes a key that is not a plain identifier as a JSON path segment', () => {
    assert.equal(jsonExpression(client('sqlite'), 'data', toPath('a b'), 'sqlite'), `json_extract(data, '$."a b"')`);
    assert.equal(jsonExpression(client('mssql'), 'data', toPath('a b', 'text'), 'mssql'), `JSON_VALUE(data, '$."a b"')`);
    assert.equal(jsonExpression(client('oracle'), 'data', toPath('a b'), 'oracle'), `JSON_QUERY(data, '$."a b"')`);
    // A `"` in the key is escaped inside the quoted segment.
    assert.equal(jsonExpression(client('sqlite'), 'data', toPath('q"k'), 'sqlite'), `json_extract(data, '$."q\\"k"')`);
    assert.equal(jsonExpression(client('mariadb'), 'data', toPath('q"k'), 'mariadb'), `json_extract(data, '$."q\\\\"k"')`);
    // A plain key keeps the SQL it always had.
    assert.equal(jsonExpression(client('mariadb'), 'data', toPath('city'), 'mariadb'), "json_extract(data, '$.city')");
    assert.equal(jsonExpression(client('sqlite'), 'data', toPath('city'), 'sqlite'), "json_extract(data, '$.city')");
    assert.equal(jsonExpression(client('mssql'), 'data', toPath('city', 'text'), 'mssql'), "JSON_VALUE(data, '$.city')");
    // An index stays a path index, negative or not.
    const index: JsonPath = { operations: [{ kind: 'json', operand: { key: '0', index: true } }] };
    assert.equal(jsonExpression(client('mariadb'), 'data', index, 'mariadb'), "json_extract(data, '$[0]')");
    const negative: JsonPath = { operations: [{ kind: 'json', operand: { key: '1', index: true, negative: true } }] };
    assert.equal(jsonExpression(client('mssql'), 'data', negative, 'mssql'), "JSON_QUERY(data, '$[-1]')");
  });

  it('refuses a key holding a control character', () => {
    for (const key of ['a\u0000b', 'a\nb', 'a\u001fb']) {
      assert.throws(
        () => jsonExpression(client('mariadb'), 'data', toPath(key), 'mariadb'),
        (error: unknown) => {
          const thrown = error as { status: number; code: string };
          assert.equal(thrown.status, 400);
          assert.equal(thrown.code, 'PGRST100');
          return true;
        },
      );
    }
  });

  it('escapes the key in filters and selects on MariaDB', () => {
    const db = client('mariadb');
    const filter = parseFilters(new URLSearchParams({ [`data->"${mixed}"`]: 'eq.1' }));
    const qb = db('posts').select('*');
    applyFilters(qb, filter, { dialect: 'mariadb', knex: db });
    const filterSql = qb.toSQL().toNative().sql;
    assert.equal(filterSql, `select * from \`posts\` where (json_extract(\`data\`, '$."a\\\\\\\\'' OR 1=1 --"') = ?)`);
    // The literal ends at the path: the comparison and its placeholder follow.
    assert.equal(bodyAfterLiteral(filterSql, 'mysql'), ') = ?)');
    const filterPathLiteral = filterSql.match(/json_extract\(`data`, ('(?:[^']|'')*')/)![1]!;
    // The value the engine parses out of the literal (its SQL escapes undone)
    // is the quoted path, and the path's own escapes reduce to the request's
    // key. Before the fix this literal was `'$."a\\' OR 1=1 --"'`, whose `\'`
    // closed the string early or was read as an escaped quote.
    const filterPath = closingQuote(filterPathLiteral, 'mysql').value;
    assert.equal(filterPath, `$."${mixed.replace(/\\/g, '\\\\')}"`);
    assert.deepEqual(pathKeys(filterPath), [mixed]);

    const select = parseSelect(`data->"${mixed}"`);
    const list = buildSelectList(
      { name: 'posts', columns: [{ name: 'data', dataType: 'json', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false }], primaryKey: [], forward: [], reverse: [] } as never,
      select,
      db,
      undefined,
      [],
      false,
      undefined,
      'mariadb',
    );
    const selectSql = (list[0] as { toSQL(): { sql: string } }).toSQL().sql;
    // The alias is a quoted identifier, where a backslash is not an escape.
    assert.equal(selectSql, `json_extract(data, '$."a\\\\\\\\'' OR 1=1 --"') as \`a\\' OR 1=1 --\``);

    const order = parseOrder(`data->"${mixed}".asc`);
    assert.equal(order[0]?.jsonPath?.operations[0]?.operand.key, mixed);
  });

  it('reads the trickier key shapes the parser accepts', () => {
    // Both arrow forms reach the path build: a key with a trailing backslash
    // before the closing quote of a `->>` step.
    const select = parseSelect('data->a\\->>"x\'y"')[0];
    const path = select?.kind === 'column' ? select.jsonPath : undefined;
    if (path === undefined) assert.fail('expected a JSON path');
    assert.deepEqual(path.operations.map((operation) => operation.operand.key), ['a\\', "x'y"]);
    assert.equal(
      jsonExpression(client('sqlite'), 'data', path, 'sqlite'),
      `json_extract(json_extract(data, '$."a\\\\"'), '$."x''y"')`,
    );
    assert.equal(
      jsonExpression(client('mariadb'), 'data', path, 'mariadb'),
      `json_unquote(json_extract(json_extract(data, '$."a\\\\\\\\"'), '$."x''y"'))`,
    );
  });
});

describe('JSON path round trip on SQLite', () => {
  const keys = [
    'a\\', // ends in a backslash: the closing quote must survive
    'a\\b',
    "x' OR 1=1 --\\", // quote and backslash together
    'a b',
    'q"k',
    'a\\\\"b',
    'select',
    'a.b',
    'a-b',
  ];

  it('reads every key back through json_extract', async () => {
    const db = createSqliteKnex();
    const row: Record<string, number> = {};
    keys.forEach((key, index) => {
      row[key] = index + 1;
    });
    try {
      for (const key of keys) {
        const expression = jsonExpression(db, 'json_col', toPath(key, 'text'), 'sqlite');
        const result = await db.raw(`select ${expression} as v from (select ? as json_col)`, [JSON.stringify(row)]);
        assert.equal(Number(result[0].v), row[key], `key ${JSON.stringify(key)}`);
      }
      const array = JSON.stringify(['first', 'second']);
      const index: JsonPath = { operations: [{ kind: 'text', operand: { key: '0', index: true } }] };
      const first = await db.raw(`select ${jsonExpression(db, 'json_col', index, 'sqlite')} as v from (select ? as json_col)`, [array]);
      assert.equal(first[0].v, 'first');
    } finally {
      await db.destroy();
    }
  });

  it('answers a hostile select and filter through the HTTP layer without leaking SQL', async () => {
    const database = { knex: createSqliteKnex(), dialect: 'sqlite' as const };
    await database.knex.raw('create table items (id integer primary key, data text)');
    const backslashKey = 'a\\';
    const quoteKey = "x' OR 1=1 --";
    const payload: Record<string, string> = { [backslashKey]: 'backslash', [quoteKey]: 'injected' };
    await database.knex('items').insert({ id: 1, data: JSON.stringify(payload) });
    const anygrest = await createAnygrest(database, { maxRows: 100 });
    const app: AnygrestApp = anygrest.app;
    try {
      const select = await app.fetch(new Request(`http://localhost/items?select=id,${encodeURIComponent(`data->"${backslashKey}"`)}`));
      assert.equal(select.status, 200);
      assert.deepEqual(await select.json(), [{ id: 1, [backslashKey]: 'backslash' }]);

      const filter = await app.fetch(
        new Request(`http://localhost/items?id=eq.1&${encodeURIComponent(`data->"${quoteKey}"`)}=eq.injected`),
      );
      assert.equal(filter.status, 200);
      const rows = (await filter.json()) as Array<{ id: number }>;
      assert.deepEqual(rows.map((row) => row.id), [1]);

      const order = await app.fetch(
        new Request(`http://localhost/items?select=id&order=${encodeURIComponent(`data->"${backslashKey}"`)}.asc`),
      );
      assert.equal(order.status, 200);
      assert.deepEqual(await order.json(), [{ id: 1 }]);
    } finally {
      await database.knex.destroy();
    }
  });
});
