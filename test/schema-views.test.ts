import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { introspectSchema, type TableMeta } from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import {
  MYSQL_RELATIONS_SQL,
  MSSQL_OBJECT_COLUMNS_SQL,
  MSSQL_RELATIONS_SQL,
  ORACLE_OBJECT_COLUMNS_SQL,
  ORACLE_RELATIONS_SQL,
  ORACLE_SCOPE,
  readRelations,
  relationCapabilities,
  viewCatalog,
  type RelationRow,
} from '../src/db/introspect/views.ts';
import { tableAllow } from '../src/http/response.ts';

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

function table(name: string): TableMeta {
  const meta = anygrest.schema.table(name);
  assert.ok(meta, `table '${name}' was not introspected`);
  return meta;
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  await database.knex.raw(`
    CREATE VIEW published_posts AS
    SELECT p.id, p.title, p.body, p.user_id
    FROM posts p
    WHERE p.published = 1
  `);
  anygrest = await createAnygrest(database);
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('views (K7: exposed on every engine)', () => {
  it('introspects a SQLite view as a relation with its columns (K7)', () => {
    const view = table('published_posts');
    assert.deepEqual(
      view.columns.map((column) => column.name),
      ['id', 'title', 'body', 'user_id'],
    );
    // Types come from the view's SELECT: SQLite keeps the source column types.
    assert.equal(view.columns.find((column) => column.name === 'title')?.dataType, 'text');
  });

  it('GET /<view> returns the view rows instead of 404 PGRST205 (K7)', async () => {
    const { status, body } = await request('/published_posts?order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(
      (body as Array<{ title: string }>).map((row) => row.title),
      ['Intro to PostgREST', 'On Computable Numbers'],
    );
  });

  it('GET /<view>?select=* and a column filter work on a view (K7)', async () => {
    const all = await request('/published_posts?select=*&id=eq.3');
    assert.equal(all.status, 200);
    assert.deepEqual(all.body, [{ id: 3, title: 'On Computable Numbers', body: 'Halting problem', user_id: 2 }]);
  });

  it('honours the table filter for views (K7)', async () => {
    // A separate connection: closing this instance must not touch the shared one.
    const knex = createSqliteKnex();
    try {
      await seedDemo(knex);
      await knex.raw('CREATE VIEW published_posts AS SELECT id, title FROM posts WHERE published = 1');
      const filtered = await createAnygrest(
        { knex, dialect: 'sqlite' },
        { tables: (meta: TableMeta) => meta.name !== 'published_posts' },
      );
      try {
        assert.equal(filtered.schema.table('published_posts'), undefined);
        const response = await filtered.app.fetch(new Request('http://localhost/published_posts'));
        assert.equal(response.status, 404);
        assert.equal(((await response.json()) as { code: string }).code, 'PGRST205');
        // The filtered-out view leaves no relation behind that pointed at it.
        for (const table of filtered.schema.tables.values()) {
          assert.ok(!table.forward.some((relation) => relation.targetTable === 'published_posts'));
          assert.ok(!table.reverse.some((relation) => relation.sourceTable === 'published_posts'));
        }
      } finally {
        await filtered.close();
      }
    } finally {
      await knex.destroy();
    }
  });
});

describe('views (K8: no invented primary key)', () => {
  it('reports an empty primary key and typed columns for a view (K8)', () => {
    const view = table('published_posts');
    assert.deepEqual(view.primaryKey, []);
    assert.equal(view.kind, 'view');
    // Types are not invented either: every column is typed.
    assert.ok(view.columns.every((column) => column.dataType.length > 0));
  });

  it('keeps the primary key of a real table unchanged (K8)', () => {
    assert.deepEqual(table('posts').primaryKey, ['id']);
    assert.equal(table('posts').kind, undefined);
  });

  it('lists PUT on a view the database rewrites itself (OptionsSpec)', () => {
    // A SQLite view is never auto-updatable, so `PUT` stays gated on a primary
    // key; the PostgreSQL arm is asserted through `relationCapabilities`.
    const auto = relationCapabilities({
      name: 'projects_auto_updatable_view_without_pk',
      kind: 'view',
      insertable: true,
      updatable: true,
      deletable: true,
      autoUpdatable: true,
    });
    assert.equal(auto.capabilities.autoUpdatable, true);
    const allow = tableAllow(
      { table: () => ({ name: 'v', columns: [], primaryKey: [], forward: [], reverse: [], kind: 'view', ...auto.capabilities }) } as never,
      'v',
    );
    assert.equal(allow, 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');

    const triggered = relationCapabilities({
      name: 'projects_view_with_all_triggers_without_pk',
      kind: 'view',
      insertable: true,
      updatable: true,
      deletable: true,
      autoUpdatable: false,
    });
    const triggeredAllow = tableAllow(
      { table: () => ({ name: 'v', columns: [], primaryKey: [], forward: [], reverse: [], kind: 'view', ...triggered.capabilities }) } as never,
      'v',
    );
    assert.equal(triggeredAllow, 'OPTIONS,GET,HEAD,POST,PATCH,DELETE');
  });
});

describe('views (K9: read-only flag)', () => {
  it('marks a SQLite view read-only (K9)', () => {
    // SQLite views cannot be written without INSTEAD OF triggers.
    assert.equal(table('published_posts').readOnly, true);
    assert.equal(table('posts').readOnly, undefined);
  });

  it('marks a materialised view read-only regardless of the engine (K9)', () => {
    const row: RelationRow = { name: 'mat_posts', kind: 'materialized view', insertable: true, updatable: true, deletable: true };
    assert.deepEqual(relationCapabilities(row), {
      kind: 'materialized view',
      capabilities: { readOnly: true },
    });
  });

  it('reports per-verb capability for a plain view (K9)', () => {
    const updatable = relationCapabilities({ name: 'v', kind: 'view', insertable: true, updatable: true, deletable: false });
    assert.deepEqual(updatable.capabilities, { insertable: true, updatable: true, deletable: false });
    // Any single writable verb is enough to not be "read-only".
    assert.equal((updatable.capabilities as { readOnly?: boolean }).readOnly, undefined);
    const readOnly = relationCapabilities({ name: 'v', kind: 'view', insertable: 0, updatable: 0, deletable: 'N' });
    assert.deepEqual(readOnly.capabilities, { insertable: false, updatable: false, deletable: false, readOnly: true });
  });
});

describe('views (K8b: no bogus embeds)', () => {
  it('does not expose a view as a foreign-key embed target (K8b)', () => {
    // A view carries no foreign keys: it must not appear in either direction.
    const view = table('published_posts');
    assert.deepEqual(view.forward, []);
    assert.deepEqual(view.reverse, []);
    for (const other of anygrest.schema.tables.values()) {
      assert.ok(!other.forward.some((relation) => relation.targetTable === 'published_posts'));
      assert.ok(!other.reverse.some((relation) => relation.sourceTable === 'published_posts'));
    }
  });

  it('embedding through the underlying table still works (K8b)', async () => {
    const { status, body } = await request('/posts?select=title,users(name)&id=eq.1');
    assert.equal(status, 200);
    // The view's `id`/`title` columns do not shadow the embed: the FK to
    // `users` is still resolved from `posts` itself.
    assert.equal((body as Array<Record<string, unknown>>)[0]?.title, 'Intro to PostgREST');
    assert.equal((body as Array<{ users: { name: string } }>)[0]?.users.name, 'Ada Lovelace');
  });

  it('does not resolve an embed of the view by name (K8b)', async () => {
    const related = anygrest.schema.relation('posts', 'published_posts');
    assert.equal(related, undefined);
  });
});

describe('views (introspectSchema surface)', () => {
  it('exposes views through introspectSchema directly (K7)', async () => {
    const knex = createSqliteKnex();
    try {
      await seedDemo(knex);
      await knex.raw('CREATE VIEW published_posts AS SELECT id, title FROM posts WHERE published = 1');
      const cache = await introspectSchema(knex, 'sqlite');
      const view = cache.table('published_posts');
      assert.ok(view);
      assert.equal(view.kind, 'view');
      assert.deepEqual(view.primaryKey, []);
      assert.equal(cache.table('posts')?.kind, undefined);
    } finally {
      await knex.destroy();
    }
  });

  it('infers the relation of a target table whose name is not lower-case', async () => {
    // The foreign-key pass reads the target by the exact name the catalogue
    // reports (`SchemaCache.hs:101`, a `HashMap` keyed by `TableName`), so a
    // mixed-case name is not looked up folded — upstream's
    // `/Escap3e;?select=*,ghostBusters(*)` ("will embed a collection").
    const knex = createSqliteKnex();
    try {
      await knex.raw('CREATE TABLE "Escap3e;" ("so6meIdColumn" integer primary key)');
      await knex.raw('CREATE TABLE "ghostBusters" ("escapeId" integer references "Escap3e;"("so6meIdColumn"))');
      const cache = await introspectSchema(knex, 'sqlite');
      assert.equal(cache.table('escap3e;')?.reverse.length, 1);
      assert.equal(cache.table('ghostbusters')?.forward[0]?.targetTable, 'escap3e;');
      assert.equal(cache.table('GhostBusters')?.forward[0]?.sourceColumn, 'escapeId');
    } finally {
      await knex.destroy();
    }
  });
});

describe('views: the catalogue of each non-PostgreSQL engine', () => {
  it('returns no catalogue for an engine without view introspection', () => {
    assert.equal(viewCatalog('sqlite'), undefined);
    assert.equal(viewCatalog('postgres'), undefined);
  });

  it('returns the relations SQL for MySQL and SQL Server', () => {
    assert.equal(viewCatalog('mysql')?.relationsSql, MYSQL_RELATIONS_SQL);
    assert.equal(viewCatalog('mariadb')?.relationsSql, MYSQL_RELATIONS_SQL);
    assert.equal(viewCatalog('mysql')?.columnsSql, undefined);
    assert.equal(viewCatalog('mssql')?.relationsSql, MSSQL_RELATIONS_SQL);
    assert.equal(viewCatalog('mssql')?.columnsSql, MSSQL_OBJECT_COLUMNS_SQL);
  });

  it('sizes the Oracle bindings from the placeholders in the SQL', () => {
    const oracle = viewCatalog('oracle');
    assert.ok(oracle);
    assert.equal(oracle.relationsSql, ORACLE_RELATIONS_SQL);
    assert.equal(oracle.columnsSql, ORACLE_OBJECT_COLUMNS_SQL);
    const bindings = oracle.relationsBindings!('HR');
    assert.equal(bindings.length, (ORACLE_RELATIONS_SQL.match(/\?/g) ?? []).length);
    assert.ok(bindings.length > 0);
    assert.ok(bindings.every((value) => value === 'HR'));
    assert.deepEqual(oracle.columnsBindings!('HR'), ['HR']);
  });

  it('spells the Oracle scope the way the SQL uses it', () => {
    assert.equal(ORACLE_SCOPE, "COALESCE(NULLIF(?, ''), SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'))");
    assert.equal(ORACLE_RELATIONS_SQL.includes(ORACLE_SCOPE), true);
    assert.equal(ORACLE_OBJECT_COLUMNS_SQL.includes(ORACLE_SCOPE), true);
  });

  it('normalises the kind a catalogue reports, in either key spelling', async () => {
    const rows = [
      { name: 'a', kind: 'TABLE' },
      { table: 'b', KIND: 'View' },
      { name: 'c', kind: 'materialized view' },
      { name: 'd', kind: 'materialised view' },
      { name: 'e', kind: 'foreign table' },
      { name: 'f', kind: 'something else' },
      { TABLE: 'g' },
    ];
    const catalog = viewCatalog('mysql')!;
    const seen: Array<{ sql: string; bindings: string[] | undefined }> = [];
    const relations = await readRelations(
      async (sql, bindings) => {
        seen.push({ sql, bindings });
        return rows;
      },
      catalog,
      'db',
    );
    assert.deepEqual(
      relations.map((row) => [row.name, row.kind]),
      [
        ['a', 'table'],
        ['b', 'view'],
        ['c', 'materialized view'],
        ['d', 'materialized view'],
        ['e', 'foreign table'],
        ['f', 'table'],
        ['g', 'table'],
      ],
    );
    assert.equal(seen[0]!.sql, catalog.relationsSql);
    assert.equal(seen[0]!.bindings, undefined);
  });
});
