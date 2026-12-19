import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAnygrest } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import {
  deserializeSchemaCache,
  deserializeSchemaCaches,
  SCHEMA_CACHE_FORMAT_VERSION,
  schemaCacheChecksum,
  serializeSchemaCache,
  serializeSchemaCaches,
  serializeSnapshotDocument,
} from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';

/**
 * A temp directory with a file-backed SQLite database and a snapshot path, so
 * each app gets its own connection (as two server processes would) while
 * seeing the same rows. `cleanup` removes the directory.
 */
function workspace(): { dir: string; file: string; cachePath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'anygrest-schema-cache-'));
  return {
    dir,
    file: join(dir, 'data.sqlite'),
    cachePath: join(dir, 'schema-cache.json'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A fresh connection to a SQLite file that already holds the demo rows. */
function openDatabase(file: string): Database {
  return { knex: createSqliteKnex(file), dialect: 'sqlite' };
}

/** Saves a snapshot of the file's schema and returns the document written. */
async function saveSnapshot(file: string, cachePath: string): Promise<Record<string, unknown>> {
  const database = openDatabase(file);
  const anygrest = await createAnygrest(database, { logLevel: 'crit', schemaCache: { path: cachePath, save: true } });
  await anygrest.close();
  return JSON.parse(readFileSync(cachePath, 'utf8')) as Record<string, unknown>;
}

describe('schema cache snapshot', () => {
  it('saves the introspection result as a JSON document', async () => {
    const ws = workspace();
    try {
      const database = openDatabase(ws.file);
      await seedDemo(database.knex);
      await database.knex.destroy();

      const doc = await saveSnapshot(ws.file, ws.cachePath);
      assert.equal(doc.format, 'anygrest.schema-cache');
      assert.equal(doc.formatVersion, SCHEMA_CACHE_FORMAT_VERSION);
      assert.equal(doc.dialect, 'sqlite');
      const schemas = doc.schemas as Array<Record<string, unknown>>;
      assert.equal(schemas.length, 1);
      assert.equal(schemas[0]!.schema, 'public');
      const tables = schemas[0]!.tables as Array<{ name: string; forward: unknown[] }>;
      assert.deepEqual(
        tables.map((table) => table.name).sort(),
        ['comments', 'posts', 'users'],
      );
      assert.equal(tables.find((table) => table.name === 'posts')!.forward.length, 1);
    } finally {
      ws.cleanup();
    }
  });

  it('serves from the snapshot without introspecting, and reload() introspects again', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      await seed.knex.destroy();
      await saveSnapshot(ws.file, ws.cachePath);

      // A table added after the snapshot is not in the loaded cache until reload().
      const writer = openDatabase(ws.file);
      await writer.knex.raw('CREATE TABLE later (id INTEGER PRIMARY KEY, label TEXT)');
      await writer.knex.destroy();

      const database = openDatabase(ws.file);
      const loader = await createAnygrest(database, { logLevel: 'crit', schemaCache: { path: ws.cachePath, load: true } });
      try {
        assert.equal(loader.schema.table('later'), undefined);
        assert.equal((await loader.fetch(new Request('http://localhost/later?select=id'))).status, 404);
        assert.equal((await loader.fetch(new Request('http://localhost/posts?select=title'))).status, 200);

        await loader.reload();
        assert.ok(loader.schema.table('later'));
        assert.equal((await loader.fetch(new Request('http://localhost/later?select=id'))).status, 200);
      } finally {
        await loader.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it('round-trips the cache so embeds and relations survive a load', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      await seed.knex.destroy();
      await saveSnapshot(ws.file, ws.cachePath);

      const database = openDatabase(ws.file);
      const loader = await createAnygrest(database, { logLevel: 'crit', schemaCache: { path: ws.cachePath, load: true } });
      try {
        const response = await loader.fetch(
          new Request('http://localhost/posts?select=id,title,users(name)&order=id.asc&limit=1'),
        );
        assert.equal(response.status, 200);
        const body = (await response.json()) as Array<{ id: number; users: { name: string } }>;
        assert.equal(body[0]?.users.name, 'Ada Lovelace');
        assert.deepEqual(loader.schema.table('posts')?.primaryKey, ['id']);
        assert.equal(loader.schema.table('users')?.reverse.length, 1);
      } finally {
        await loader.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it('falls back to introspection when the snapshot is missing or for another dialect', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      await seed.knex.destroy();
      const original = await saveSnapshot(ws.file, ws.cachePath);

      // Missing snapshot.
      rmSync(ws.cachePath);
      let database = openDatabase(ws.file);
      let anygrest = await createAnygrest(database, { logLevel: 'crit', schemaCache: { path: ws.cachePath, load: true } });
      try {
        assert.ok(anygrest.schema.table('posts'));
      } finally {
        await anygrest.close();
      }

      // A snapshot written for another dialect.
      writeFileSync(ws.cachePath, JSON.stringify({ ...original, dialect: 'postgres' }));
      database = openDatabase(ws.file);
      anygrest = await createAnygrest(database, { logLevel: 'crit', schemaCache: { path: ws.cachePath, load: true } });
      try {
        assert.ok(anygrest.schema.table('posts'));
        assert.equal((await anygrest.fetch(new Request('http://localhost/users?select=id'))).status, 200);
      } finally {
        await anygrest.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it('applies tables on a loaded snapshot', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      await seed.knex.destroy();
      await saveSnapshot(ws.file, ws.cachePath);

      const database = openDatabase(ws.file);
      const loader = await createAnygrest(database, {
        logLevel: 'crit',
        tables: ['posts'],
        schemaCache: { path: ws.cachePath, load: true },
      });
      try {
        assert.deepEqual([...loader.schema.tables.keys()].sort(), ['posts']);
      } finally {
        await loader.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it('reports every reason an unusable snapshot cannot be trusted', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      const anygrest = await createAnygrest(seed, { logLevel: 'crit' });
      const snapshot = serializeSchemaCache(anygrest.schema);
      await anygrest.close();

      const ok = deserializeSchemaCache(snapshot, 'sqlite');
      assert.deepEqual(ok.problems, []);
      assert.ok(ok.cache?.table('posts'));

      assert.match(deserializeSchemaCache({ ...snapshot, formatVersion: 999 }, 'sqlite').problems.join(';'), /formatVersion/);
      assert.match(deserializeSchemaCache({ ...snapshot, format: 'other' }, 'sqlite').problems.join(';'), /format/);
      assert.match(deserializeSchemaCache({ ...snapshot, version: '0.0.0-other' }, 'sqlite').problems.join(';'), /version|written by/);
      assert.ok(deserializeSchemaCache(null, 'sqlite').problems.length > 0);
    } finally {
      ws.cleanup();
    }
  });

  it('does not write a snapshot on a load-only start when the snapshot was usable', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      await seed.knex.destroy();
      await saveSnapshot(ws.file, ws.cachePath);
      const before = readFileSync(ws.cachePath, 'utf8');

      const database = openDatabase(ws.file);
      const loader = await createAnygrest(database, {
        logLevel: 'crit',
        schemaCache: { path: ws.cachePath, load: true, save: true },
      });
      await loader.close();
      assert.equal(readFileSync(ws.cachePath, 'utf8'), before);
    } finally {
      ws.cleanup();
    }
  });

  it('accepts a file URL as path', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      await seed.knex.destroy();
      await saveSnapshot(ws.file, ws.cachePath);

      const writer = openDatabase(ws.file);
      await writer.knex.raw('CREATE TABLE later (id INTEGER PRIMARY KEY, label TEXT)');
      await writer.knex.destroy();

      const database = openDatabase(ws.file);
      const loader = await createAnygrest(database, {
        logLevel: 'crit',
        schemaCache: { path: pathToFileURL(ws.cachePath), load: true },
      });
      try {
        assert.equal(loader.schema.table('later'), undefined);
        assert.equal((await loader.fetch(new Request('http://localhost/posts?select=title'))).status, 200);
      } finally {
        await loader.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it('loads a single-schema snapshot of the first format from its top level', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      const app = await createAnygrest(seed, { logLevel: 'crit' });
      const legacy = serializeSchemaCache(app.schema);
      await app.close();

      // The format before multi-schema documents: one snapshot at the top level.
      writeFileSync(ws.cachePath, JSON.stringify(legacy));
      const writer = openDatabase(ws.file);
      await writer.knex.raw('CREATE TABLE later (id INTEGER PRIMARY KEY, label TEXT)');
      await writer.knex.destroy();

      const database = openDatabase(ws.file);
      const loader = await createAnygrest(database, { logLevel: 'crit', schemaCache: { path: ws.cachePath, load: true } });
      try {
        assert.equal(loader.schema.table('later'), undefined);
        assert.equal((await loader.fetch(new Request('http://localhost/posts?select=title'))).status, 200);
      } finally {
        await loader.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it('serves every schema of a multi-schema document', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      const app = await createAnygrest(seed, { logLevel: 'crit' });
      const publicSnapshot = serializeSchemaCache(app.schema);
      await app.close();
      const apiSnapshot = { ...publicSnapshot, schema: 'api' };
      const document = { ...serializeSchemaCaches([app.schema]), schemas: [publicSnapshot, apiSnapshot] };
      writeFileSync(ws.cachePath, JSON.stringify(document));

      const database = openDatabase(ws.file);
      const loader = await createAnygrest(database, {
        logLevel: 'crit',
        schemas: ['public', 'api'],
        schemaCache: { path: ws.cachePath, load: true },
      });
      try {
        const publicResponse = await loader.fetch(new Request('http://localhost/posts?select=title'));
        assert.equal(publicResponse.status, 200);
        const apiResponse = await loader.fetch(
          new Request('http://localhost/posts?select=title', { headers: { 'Accept-Profile': 'api' } }),
        );
        assert.equal(apiResponse.status, 200);
        assert.ok(Array.isArray(await apiResponse.json()));
      } finally {
        await loader.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it('reports a snapshot entry that is not one of the served schemas', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      const app = await createAnygrest(seed, { logLevel: 'crit' });
      const snapshot = serializeSchemaCache(app.schema);
      await app.close();
      // A snapshot of a schema that is not served: the same metadata under
      // another name, with its own digest recomputed for that name.
      const foreign = serializeSnapshotDocument('sqlite', [{ ...snapshot, schema: 'other' }]).schemas[0]!;
      foreign.checksum = schemaCacheChecksum(foreign);
      const result = deserializeSchemaCaches(
        serializeSnapshotDocument('sqlite', [snapshot, foreign]),
        'sqlite',
        ['public'],
      );
      assert.ok(result.caches.has('public'));
      assert.match(result.problems.join(';'), /other/);
    } finally {
      ws.cleanup();
    }
  });

  it('finds a snapshot bundled beside the module that calls createAnygrest', async () => {
    const ws = workspace();
    try {
      const seed = openDatabase(ws.file);
      await seedDemo(seed.knex);
      await seed.knex.destroy();
      await saveSnapshot(ws.file, ws.cachePath);

      // The module a bundler would emit, beside the snapshot it ships with.
      const root = join(dirname(fileURLToPath(import.meta.url)), '..');
      const entry = join(ws.dir, 'server.mjs');
      writeFileSync(join(ws.dir, 'schemaCache.json'), readFileSync(ws.cachePath));
      writeFileSync(
        entry,
        [
          'import { createAnygrest } from ' + JSON.stringify(pathToFileURL(join(root, 'src', 'app.ts')).href) + ';',
          'import { createSqliteKnex } from ' + JSON.stringify(pathToFileURL(join(root, 'src', 'db', 'sqlite.ts')).href) + ';',
          'const anygrest = await createAnygrest(',
          '  { knex: createSqliteKnex(process.env.ANYGREST_TEST_DB), dialect: "sqlite" },',
          '  { logLevel: "crit", schemaCache: { bundled: true } },',
          ');',
          'console.log(JSON.stringify([...anygrest.schema.tables.values()].map((table) => table.name).sort()));',
          'await anygrest.close();',
        ].join('\n'),
      );

      const database = openDatabase(ws.file);
      await database.knex.raw('CREATE TABLE later (id INTEGER PRIMARY KEY, label TEXT)');
      await database.knex.destroy();

      const result = spawnSync(process.execPath, ['--import', 'tsx', entry], {
        encoding: 'utf8',
        env: { ...process.env, ANYGREST_TEST_DB: ws.file },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)!), ['comments', 'posts', 'users']);
    } finally {
      ws.cleanup();
    }
  });
});
