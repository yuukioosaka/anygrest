/**
 * Relations and columns whose names need care in a URL (s15).
 *
 * PostgREST splits the raw path into segments and decodes each of them
 * (`ApiRequest.hs:113,177-185`, wai's `pathInfo`), keeps a relation's name
 * exactly as the engine spells it (`SchemaCache.hs:101`, a `HashMap` keyed by
 * `TableName`), and decodes each query-string pair on its own
 * (`QueryParams.hs:179`). The upstream spec's "weird requests" exercise all
 * three with `Escap3e;`, `ghostBusters`, `Server Today` and a column with
 * spaces (`QuerySpec.hs:1445-1483`).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { SchemaCache } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';

let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  await database.knex.raw(`
    CREATE TABLE "Escap3e; Workaround2" ("so6meIdColumn" INTEGER PRIMARY KEY)
  `);
  await database.knex.raw(`INSERT INTO "Escap3e; Workaround2" VALUES (1), (2)`);
  await database.knex.raw(`
    CREATE TABLE "Server Today" ("cHostname" TEXT, "Just A Server Model" TEXT)
  `);
  await database.knex.raw(
    `INSERT INTO "Server Today" VALUES ('host1', 'IBM,9113-550'), ('host2', 'Dell,PowerEdge')`,
  );
  anygrest = await createAnygrest(database);
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('a table name with reserved characters (weird requests)', () => {
  it('splits the request path before decoding each segment', async () => {
    // `Escap3e%3B%20Workaround2` is one segment; the `;` and the space belong
    // to the name, they are not a second path segment.
    const { status, body } = await request('/Escap3e%3B%20Workaround2?select=so6meIdColumn&order=so6meIdColumn.asc');
    assert.deepEqual(body, [{ so6meIdColumn: 1 }, { so6meIdColumn: 2 }]);
    // No `limit` and no count: the whole table is the page, and an unknown
    // total still answers 200 (`RangeQuery.hs:107`).
    assert.equal(status, 200);
    // The decoded name re-split into two segments used to answer 404 for `Escap3e;`.
    const twoSegments = await request('/Escap3e%3B/Workaround2?select=so6meIdColumn');
    assert.equal(twoSegments.status, 404);
  });

  it('reads the request URL as sent, escapes and all', async () => {
    // The handler splits the path of the fetch `Request` before decoding it, so
    // the `%20` keeps the table name in one segment instead of splitting it.
    const response = await app.fetch(new Request('http://localhost/Escap3e%3B%20Workaround2?select=so6meIdColumn'));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ so6meIdColumn: 1 }, { so6meIdColumn: 2 }]);
  });

  it('keeps an escaped slash inside the name it was written in', async () => {
    // wai splits `pathInfo` before decoding, so `%2F` never starts a second
    // segment: with the name deleted from the cache it is still that name that
    // is missing (`PGRST205`), not a table called `Escap3e%3B`.
    const table = anygrest.schema.tables.get('Escap3e; Workaround2')!;
    anygrest.schema.tables.delete('Escap3e; Workaround2');
    try {
      const { status, body } = await request('/Escap3e%3B%2FWorkaround2?select=so6meIdColumn');
      assert.equal(status, 404);
      assert.match((body as { message: string }).message, /'public\.Escap3e;\/Workaround2'/);
    } finally {
      anygrest.schema.tables.set('Escap3e; Workaround2', table);
    }
  });

  it('reads a quoted column that has spaces in select, order and filter', async () => {
    const quoted = encodeURIComponent('"Just A Server Model"');
    const selected = await request(`/Server%20Today?select=${quoted}&order=cHostname.asc`);
    assert.equal(selected.status, 200);
    assert.deepEqual(selected.body, [
      { 'Just A Server Model': 'IBM,9113-550' },
      { 'Just A Server Model': 'Dell,PowerEdge' },
    ]);

    // The filter key and `order` term are written without quotes, like the
    // spec's `Just%20A%20Server%20Model=like.*91*` (`QuerySpec.hs:1476`).
    const filtered = await request('/Server%20Today?select=cHostname&Just%20A%20Server%20Model=like.*91*');
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.body, [{ cHostname: 'host1' }]);
    const ordered = await request('/Server%20Today?select=cHostname&order=Just%20A%20Server%20Model.desc&limit=1');
    // A bare `limit` asks for no count, so the total is unknown and it is 200
    // (`RangeQuery.hs:107` `rangeStatus _ _ Nothing = status200`).
    assert.equal(ordered.status, 200);
    assert.deepEqual(ordered.body, [{ cHostname: 'host1' }]);
  });

  it('rejects a relation or column spelled in another case (PostgreSQL names are exact)', () => {
    // The table as SQLite introspects it, named as it was created. PostgreSQL
    // keys such a cache by exact name, SQLite without regard to case.
    const foldedTable = anygrest.schema.table('server today');
    assert.ok(foldedTable);
    const cache = new SchemaCache(database.knex, 'postgres', new Map([
      ['Server Today', { ...foldedTable, name: 'Server Today' }],
    ]));
    assert.equal(cache.table('Server Today')?.name, 'Server Today');
    assert.equal(cache.table('server today'), undefined);
    // An engine that matches names without regard to case finds the same table
    // under any spelling.
    const folded = new SchemaCache(database.knex, 'sqlite', cache.tables);
    assert.equal(folded.table('server today')?.name, 'Server Today');
  });
});

describe('a filter value without an operator (weird requests)', () => {
  it('is PGRST100, not a 404 for the table', async () => {
    const { status, body } = await request('/users?id=0');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST100');
  });

  it('reports an empty value the same way', async () => {
    const { status, body } = await request('/users?name=');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST100');
    // `pRequestFilter` reports the value alone, with Parsec's position.
    assert.equal((body as { message: string }).message, '"failed to parse filter ()" (line 1, column 1)');
  });
});
