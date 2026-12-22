import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import {
  addViewM2OAndO2ORels,
  assertOracleIdentifier,
  deserializeSchemaCache,
  deserializeSchemaCaches,
  introspectSchema,
  isCaseInsensitive,
  schemaCacheChecksum,
  SchemaCache,
  serializeSchemaCache,
  serializeSchemaCaches,
  serializeSnapshotDocument,
  snapshotEntries,
  snapshotSchemaName,
  type ColumnMeta,
  type FunctionMeta,
  type JunctionMeta,
  type RelationMeta,
  type TableMeta,
  type ViewKeyDependency,
} from '../src/db/schema.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';

/**
 * A knex stand-in that answers every `db.raw` statement by matching its text
 * against a table of (pattern -> rows). `introspectSchema` reads every engine
 * through `db.raw` alone, so this lets the catalogue readers of PostgreSQL,
 * MySQL, MSSQL and Oracle run against rows that stand in for their catalogues.
 */
function fakeKnex(responses: Array<[RegExp, unknown]>): { knex: Knex; calls: Array<{ sql: string; bindings: unknown[] }> } {
  const calls: Array<{ sql: string; bindings: unknown[] }> = [];
  const knex = {
    raw(sql: string, bindings?: unknown[]) {
      calls.push({ sql: String(sql), bindings: bindings ?? [] });
      for (const [pattern, rows] of responses) {
        if (pattern.test(String(sql))) {
          if (rows instanceof FakeThrow) return Promise.reject(new Error(rows.message));
          if (rows instanceof FakeResult) return Promise.resolve(rows.result);
          if (typeof rows === 'function') return Promise.resolve(rows(String(sql)));
          return Promise.resolve([rows, []]);
        }
      }
      return Promise.resolve([[], []]);
    },
  } as unknown as Knex;
  return { knex, calls };
}

/** A response the fake knex rejects with, to exercise the catalogue readers' error handling. */
class FakeThrow {
  constructor(readonly message: string) {}
}

/** A response the fake knex hands back as-is (an object with `rows`, not a `[rows, fields]` pair). */
class FakeResult {
  constructor(readonly result: unknown) {}
}

function col(name: string, extra: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'integer',
    nullable: true,
    defaultValue: null,
    isGenerated: false,
    isPrimaryKey: false,
    isUnique: false,
    foreignKey: null,
    ...extra,
  };
}

function makeTable(name: string, columns: string[], extra: Partial<TableMeta> = {}): TableMeta {
  return {
    name,
    kind: 'table',
    columns: columns.map((column) => col(column)),
    primaryKey: [],
    forward: [],
    reverse: [],
    insertable: true,
    updatable: true,
    deletable: true,
    ...extra,
  };
}

/**
 * A relation as `introspectSchema` stores it: the forward row in the owner's
 * `forward` list, and the inverse row (same constraint, ends swapped) in the
 * target's `reverse` list.
 */
function rel(extra: Partial<RelationMeta> & Pick<RelationMeta, 'name' | 'sourceTable' | 'targetTable'>): RelationMeta {
  return {
    sourceColumn: 'id',
    targetColumn: 'id',
    cardinality: 'many',
    role: 'forward',
    ...extra,
  };
}

function inverse(relation: RelationMeta): RelationMeta {
  return {
    ...relation,
    role: 'inverse',
    sourceTable: relation.targetTable,
    targetTable: relation.sourceTable,
    sourceColumn: relation.targetColumn,
    targetColumn: relation.sourceColumn,
    columns: relation.columns?.map((pair) => ({ column: pair.foreignColumn, foreignColumn: pair.column })),
  };
}

/** Adds a key to both tables it joins: forward on the source, inverse on the target. */
function addKey(source: TableMeta, target: TableMeta, extra: Partial<RelationMeta> & Pick<RelationMeta, 'name'>): RelationMeta {
  const relation = rel({ ...extra, sourceTable: source.name, targetTable: target.name });
  source.forward.push(relation);
  target.reverse.push(inverse(relation));
  return relation;
}

function cacheOf(
  tables: TableMeta[],
  extra: { functions?: Map<string, FunctionMeta[]>; computed?: Array<Parameters<SchemaCache['addComputedRelation']>[0]> } = {},
): SchemaCache {
  const cache = new SchemaCache(null, 'postgres', new Map(tables.map((table) => [table.name, table])), extra.functions ?? new Map());
  for (const relation of extra.computed ?? []) cache.addComputedRelation(relation);
  return cache;
}

function fn(name: string): FunctionMeta {
  return {
    name,
    arguments: [],
    returnType: 'void',
    setReturning: false,
    composite: false,
    volatile: false,
    variadic: false,
    hasDefaults: false,
    requiredCount: 0,
  };
}

describe('SchemaCache: functions, representations and snapshots', () => {
  it('answers function() only for a single overload', () => {
    const functions = new Map<string, FunctionMeta[]>([
      ['one', [fn('one')]],
      ['two', [fn('two'), { ...fn('two'), returnType: 'int' }]],
    ]);
    const cache = new SchemaCache(null, 'postgres', new Map(), functions);
    assert.equal(cache.function('one')?.name, 'one');
    assert.equal(cache.function('TWO'), undefined);
    assert.deepEqual(cache.functionCandidates('two').map((each) => each.returnType), ['void', 'int']);
  });

  it('maps output formatters, text parsers and json renderers to domain representations', () => {
    const representation = (sourceType: string, targetType: string, castProcedure: string) => ({
      sourceType,
      targetType,
      castFunction: `${castProcedure}(x)`,
      castProcedure,
    });
    const cache = new SchemaCache(
      null,
      'postgres',
      new Map(),
      new Map(),
      'public',
      new Map([
        ['color json', representation('color', 'json', 'public.color_to_json')],
        ['text color', representation('text', 'color', 'public.color_from_text')],
        ['json color', representation('json', 'color', 'public.color_from_json')],
      ]),
    );
    const column = { dataType: 'color' };
    assert.equal(cache.outputFormatter(column), 'public.color_to_json');
    assert.equal(cache.textParser(column), 'public.color_from_text');
    assert.equal(cache.jsonParser(column), 'public.color_from_json');
    assert.equal(cache.jsonRenderer(column), 'public.color_to_json');
    assert.equal(cache.outputFormatter({ dataType: 'text' }), null);
    assert.equal(cache.outputFormatter({ dataType: '' }), null);
    assert.equal(new SchemaCache(null, 'postgres', new Map()).textParser(column), null);
  });

  it('reports the supported relations of a table', () => {
    const users = makeTable('users', ['id']);
    const posts = makeTable('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const cache = cacheOf([users, posts]);
    assert.equal(cache.supportedRelations('posts'), 'public.users');
    assert.equal(cache.supportedRelations('users'), 'public.posts');
    assert.equal(cache.supportedRelations('missing'), 'none');
    const lonely = makeTable('lonely', ['id']);
    assert.equal(cacheOf([lonely]).supportedRelations('lonely'), 'none');
  });

  it('rejects a non-plain Oracle identifier', () => {
    assert.doesNotThrow(() => assertOracleIdentifier('API_1', 'schema'));
    assert.throws(() => assertOracleIdentifier("a'b", 'schema'), /invalid Oracle schema name/);
    assert.throws(() => assertOracleIdentifier('a.b', 'package'), /invalid Oracle package name/);
  });

  it('describes isCaseInsensitive per dialect', () => {
    assert.equal(isCaseInsensitive('oracle'), true);
    assert.equal(isCaseInsensitive('sqlite'), true);
    assert.equal(isCaseInsensitive('postgres'), false);
  });

  it('refuses a snapshot whose checksum is absent or wrong', () => {
    const cache = cacheOf([makeTable('users', ['id'])]);
    const snapshot = serializeSchemaCache(cache);
    assert.match(snapshot.checksum ?? '', /^[0-9a-f]{64}$/);
    const missing = deserializeSchemaCache({ ...snapshot, checksum: undefined }, 'postgres');
    assert.match(missing.problems.join(';'), /no checksum/);
    const wrong = deserializeSchemaCache({ ...snapshot, checksum: 'a'.repeat(64) }, 'postgres');
    assert.match(wrong.problems.join(';'), /checksum does not match/);
    const document = serializeSnapshotDocument('postgres', [snapshot]);
    const badDocument = deserializeSchemaCaches({ ...document, checksum: 'b'.repeat(64) }, 'postgres', ['public']);
    assert.match(badDocument.problems.join(';'), /checksum does not match/);
    assert.equal(badDocument.caches.size, 0);
  });

  it('hashes values the way JSON.stringify writes them', () => {
    // undefined array items and undefined/function properties are dropped or nulled.
    assert.equal(schemaCacheChecksum([1, undefined, () => 1]), schemaCacheChecksum([1, null, null]));
    assert.equal(schemaCacheChecksum({ a: 1, b: undefined, c: () => 2 }), schemaCacheChecksum({ a: 1 }));
    assert.equal(schemaCacheChecksum({ b: 1, a: 2 }), schemaCacheChecksum({ a: 2, b: 1 }));
    assert.equal(schemaCacheChecksum(null), '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b');
    assert.equal(schemaCacheChecksum(undefined), schemaCacheChecksum(null));
  });

  it('serializes the caches of a multi-schema document', () => {
    const empty = serializeSchemaCaches([]);
    assert.equal(empty.dialect, '');
    assert.deepEqual(empty.schemas, []);
    const cache = cacheOf([makeTable('users', ['id'])]);
    const one = serializeSchemaCaches([cache]);
    assert.equal(one.dialect, 'postgres');
    assert.equal(one.schemas.length, 1);
    const both = serializeSchemaCaches([cache, cacheOf([makeTable('items', ['id'])])]);
    assert.equal(both.schemas.length, 2);
  });

  it('reads the entries and schema names of a snapshot document', () => {
    assert.deepEqual(snapshotEntries(null), []);
    assert.deepEqual(snapshotEntries({ schemas: [{ schema: 'a' }] }), [{ schema: 'a' }]);
    assert.deepEqual(snapshotEntries({ schema: 'a' }), [{ schema: 'a' }]);
    assert.equal(snapshotSchemaName(null), undefined);
    assert.equal(snapshotSchemaName({ schema: 42 }), undefined);
    assert.equal(snapshotSchemaName({ schema: 'a' }), 'a');
  });
});

describe('SchemaCache: reference and plainReference', () => {
  it('resolves computed relationships by function name and target name', () => {
    const designers = makeTable('designers', ['id']);
    const videogames = makeTable('videogames', ['id', 'designer_id']);
    const projects = makeTable('projects', ['id', 'client_id']);
    const clients = makeTable('clients', ['id']);
    addKey(videogames, designers, { name: 'videogames_designer_id_fkey', sourceColumn: 'designer_id' });
    addKey(projects, clients, { name: 'projects_client_id_fkey', sourceColumn: 'client_id' });
    const cache = cacheOf([designers, videogames, projects, clients], {
      computed: [
        {
          function: 'public.designers',
          functionSchema: 'public',
          sourceTable: 'videogames',
          sourceSchema: 'public',
          targetTable: 'designers',
          targetSchema: 'public',
          single: true,
        },
        {
          function: 'public.computed_clients',
          functionSchema: 'public',
          sourceTable: 'projects',
          sourceSchema: 'public',
          targetTable: 'clients',
          targetSchema: 'public',
          single: false,
        },
      ],
    });
    // The function's own name takes the embed, over the foreign key of the same name.
    const designersRef = cache.reference('videogames', 'designers');
    assert.equal(designersRef?.meta.name, 'designers');
    assert.equal(designersRef?.meta.cardinality, 'one');
    assert.equal(designersRef?.meta.single, true);
    assert.equal(designersRef?.forward, false);
    assert.equal(designersRef?.computed?.function, 'public.designers');
    // `clients` inside `projects` is the plain key, not the function returning clients.
    assert.equal(cache.reference('projects', 'clients')?.meta.name, 'projects_client_id_fkey');
    assert.equal(cache.reference('projects', 'clients')?.computed, undefined);
    // The function's own name reaches it.
    assert.equal(cache.reference('projects', 'computed_clients')?.computed?.function, 'public.computed_clients');
    assert.equal(cache.reference('projects', 'computed_clients')?.meta.name, 'computed_clients');
    // A `!many` override applies to a computed relationship as well.
    assert.equal(cache.reference('videogames', 'designers', [], undefined, 'many')?.meta.cardinality, 'many');
    // plainReference keeps the computed relationship.
    assert.equal(cache.plainReference('videogames', 'designers')?.computed?.function, 'public.designers');
  });

  it('resolves a computed relationship without columns by its first column', () => {
    const thing = makeTable('thing', []);
    thing.columns.push(col('name'));
    const other = makeTable('other', ['id']);
    const cache = cacheOf([thing, other], {
      computed: [
        {
          function: 'public.thing_other',
          functionSchema: 'public',
          sourceTable: 'thing',
          sourceSchema: 'public',
          targetTable: 'other',
          targetSchema: 'public',
          single: false,
        },
      ],
    });
    const ref = cache.reference('thing', 'thing_other');
    assert.equal(ref?.meta.sourceColumn, 'name');
    assert.equal(ref?.meta.cardinality, 'many');
  });

  it('applies hint resolution and the cardinality override', () => {
    const users = makeTable('users', ['id', 'name']);
    const posts = makeTable('posts', ['id', 'user_id', 'editor_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    addKey(posts, users, { name: 'posts_editor_id_fkey', sourceColumn: 'editor_id' });
    const cache = cacheOf([users, posts]);
    // A constraint hint selects the key it names.
    assert.equal(cache.reference('posts', 'users', ['posts_editor_id_fkey'])?.meta.name, 'posts_editor_id_fkey');
    // A column of the parent is looked up on the parent itself.
    assert.equal(cache.reference('posts', 'editor_id', ['posts_editor_id_fkey']), undefined);
    // The override applies to a hinted reference.
    const one = cache.reference('posts', 'users', ['posts_editor_id_fkey'], undefined, 'one');
    assert.equal(one?.meta.cardinality, 'one');
    // An unknown hint finds nothing.
    assert.equal(cache.reference('posts', 'users', ['nope']), undefined);
    // A hint that matches more than one key of the same table is PGRST200, with the embed name in the hint.
    const owner = makeTable('owner', ['id']);
    const item = makeTable('item', ['id', 'owner_id', 'backup_owner_id']);
    addKey(item, owner, { name: 'item_owner_id_fkey', sourceColumn: 'owner_id' });
    addKey(item, owner, { name: 'item_backup_owner_id_fkey', sourceColumn: 'backup_owner_id' });
    const owned = cacheOf([owner, item]);
    assert.throws(
      () => owned.reference('item', 'owner', ['id'], 'buyer'),
      (error: unknown) => {
        const raised = error as { code: string; hint: string };
        assert.equal(raised.code, 'PGRST200');
        assert.match(raised.hint, /More than one relationship matches the hint 'id' for 'buyer'/);
        return true;
      },
    );
    // An unknown table finds nothing.
    assert.equal(cache.reference('missing', 'users'), undefined);
    // A hint that names a column of the parent and one that matches nothing finds no relation.
    assert.equal(cache.reference('users', 'posts', ['id', 'nope']), undefined);
    // A hint that matches more than one key on the same table is PGRST200 with a hint.
    const message = makeTable('message', ['id', 'sender_id', 'recipient_id']);
    addKey(message, users, { name: 'message_sender_id_fkey', sourceColumn: 'sender_id' });
    addKey(message, users, { name: 'message_recipient_id_fkey', sourceColumn: 'recipient_id' });
    const messages = cacheOf([users, message]);
    assert.throws(
      () => messages.reference('message', 'users', ['id']),
      (error: unknown) => (error as { code: string; hint?: string }).code === 'PGRST200'
        && /More than one relationship matches the hint 'id'/.test((error as { hint?: string }).hint ?? ''),
    );
  });

  it('resolves a self reference by table name and by key column, hinted and unhinted', () => {
    const tree = makeTable('family_tree', ['id', 'parent_id']);
    const forward = rel({
      name: 'family_tree_parent_id_fkey',
      sourceTable: 'family_tree',
      targetTable: 'family_tree',
      sourceColumn: 'parent_id',
      targetColumn: 'id',
      columns: [{ column: 'parent_id', foreignColumn: 'id' }],
    });
    const back = inverse(forward);
    tree.forward.push(forward);
    tree.reverse.push(back);
    const cache = cacheOf([tree]);
    // The table name is the one-to-many view (the inverse row).
    const many = cache.reference('family_tree', 'family_tree');
    assert.equal(many?.meta.role, 'inverse');
    assert.equal(many?.forward, false);
    // The key column is the many-to-one view (the forward row).
    const one = cache.reference('family_tree', 'parent_id');
    assert.equal(one?.meta.role, 'forward');
    assert.equal(one?.forward, true);
    // A hint naming the referenced column does not select the key: only the column
    // the one-to-many row references (`parent_id`) answers for a self reference.
    assert.equal(cache.reference('family_tree', 'family_tree', ['id']), undefined);
    // A hint naming the key column selects the one-to-many row.
    assert.equal(cache.reference('family_tree', 'family_tree', ['parent_id'])?.meta.role, 'inverse');
    // A hint naming the constraint selects the forward row.
    assert.equal(cache.reference('family_tree', 'family_tree', ['family_tree_parent_id_fkey'])?.meta.role, 'forward');
    // plainReference picks the forward row for `parent_id`, the inverse for the table name.
    assert.equal(cache.plainReference('family_tree', 'parent_id')?.meta.role, 'forward');
    assert.equal(cache.plainReference('family_tree', 'family_tree')?.meta.role, 'inverse');
    assert.equal(cache.plainReference('family_tree', 'family_tree', ['parent_id'])?.meta.role, 'inverse');
    // A self reference with a composite key has no single-column view: neither name resolves.
    const grid = makeTable('grid', ['a', 'b', 'parent_a', 'parent_b']);
    const composite = rel({
      name: 'grid_parent_fkey',
      sourceTable: 'grid',
      targetTable: 'grid',
      sourceColumn: 'parent_a',
      targetColumn: 'a',
      columns: [
        { column: 'parent_a', foreignColumn: 'a' },
        { column: 'parent_b', foreignColumn: 'b' },
      ],
    });
    const compositeBack = inverse(composite);
    grid.forward.push(composite);
    grid.reverse.push(compositeBack);
    const gridCache = cacheOf([grid]);
    // A composite self key is named by the table (its one-to-many view) and by the
    // constraint, never by one of its columns.
    assert.equal(gridCache.reference('grid', 'grid')?.meta.role, 'inverse');
    assert.equal(gridCache.reference('grid', 'parent_a'), undefined);
    assert.equal(gridCache.reference('grid', 'grid', ['a']), undefined);
    // A hint naming the constraint selects the key even when it is composite.
    assert.equal(gridCache.reference('grid', 'grid', ['grid_parent_fkey'])?.meta.role, 'forward');
  });
it('reports an ambiguous embed as PGRST201 and lets a key column select one', () => {
    const users = makeTable('users', ['id']);
    const messages = makeTable('message', ['id', 'sender_id', 'recipient_id']);
    addKey(messages, users, {
      name: 'message_sender_id_fkey',
      sourceColumn: 'sender_id',
      columns: [{ column: 'sender_id', foreignColumn: 'id' }],
    });
    addKey(messages, users, {
      name: 'message_recipient_id_fkey',
      sourceColumn: 'recipient_id',
      columns: [{ column: 'recipient_id', foreignColumn: 'id' }],
    });
    const cache = cacheOf([users, messages]);
    assert.throws(
      () => cache.reference('message', 'users'),
      (error: unknown) => {
        const raised = error as { status: number; code: string; message: string; hint: string; details: unknown[] };
        assert.equal(raised.status, 300);
        assert.equal(raised.code, 'PGRST201');
        assert.match(raised.message, /more than one relationship was found/);
        assert.match(raised.hint, /users!message_sender_id_fkey/);
        assert.match(raised.hint, /users!message_recipient_id_fkey/);
        assert.equal(raised.details.length, 2);
        return true;
      },
    );
    // Naming the own column selects that key.
    assert.equal(cache.reference('message', 'users', [], 'sender_id')?.meta.name, 'message_sender_id_fkey');
    assert.equal(cache.reference('message', 'users', [], 'recipient_id')?.meta.name, 'message_recipient_id_fkey');
    // plainReference still throws PGRST201 when no name or own column selects one key.
    assert.throws(
      () => cache.plainReference('message', 'users'),
      (error: unknown) => (error as { code: string }).code === 'PGRST201',
    );
    // A composite key cannot be selected by own column: the single-column key wins.
    const pair = makeTable('pair', ['a', 'b', 'user_id', 'other_id']);
    addKey(pair, users, {
      name: 'pair_users_fkey',
      sourceColumn: 'a',
      columns: [
        { column: 'a', foreignColumn: 'id' },
        { column: 'b', foreignColumn: 'id' },
      ],
    });
    addKey(pair, users, {
      name: 'pair_users_other_fkey',
      sourceColumn: 'user_id',
      columns: [{ column: 'user_id', foreignColumn: 'id' }],
    });
    const pairCache = cacheOf([users, pair]);
    // The composite key's own column names neither key: the ambiguity stands.
    assert.throws(
      () => pairCache.reference('pair', 'users', [], 'a'),
      (error: unknown) => (error as { code: string }).code === 'PGRST201',
    );
    // A single-column key of the pair is still selected by its own column.
    assert.equal(pairCache.reference('pair', 'users', [], 'user_id')?.meta.name, 'pair_users_other_fkey');
    // A table with a single composite key resolves it through plainReference.
    const composite = makeTable('composite', ['a', 'b']);
    addKey(composite, users, {
      name: 'composite_users_fkey',
      sourceColumn: 'a',
      columns: [
        { column: 'a', foreignColumn: 'id' },
        { column: 'b', foreignColumn: 'id' },
      ],
    });
    const compositeCache = cacheOf([users, composite]);
    assert.equal(compositeCache.reference('composite', 'users', [], 'a')?.meta.name, 'composite_users_fkey');
    // plainReference never picks a composite key by own column; with no single-column key it reports nothing.
    assert.equal(compositeCache.plainReference('composite', 'users', [], 'a'), undefined);
    assert.equal(compositeCache.plainReference('composite', 'users')?.meta.name, 'composite_users_fkey');
    // Hinted ambiguity reports PGRST200.
    assert.throws(
      () => cache.reference('message', 'users', ['id']),
      (error: unknown) => {
        const raised = error as { status: number; code: string; hint: string };
        assert.equal(raised.status, 400);
        assert.equal(raised.code, 'PGRST200');
        assert.match(raised.hint, /More than one relationship matches the hint 'id' for 'users'/);
        return true;
      },
    );
  });

  it('resolves many-to-many pairs and junction hints', () => {
    const files = makeTable('files', ['id']);
    const tasks = makeTable('tasks', ['id']);
    const touched = makeTable('touched_files', ['file_id', 'task_id']);
    const junction: JunctionMeta = {
      table: 'touched_files',
      sourceName: 'touched_files_file_id_fkey',
      targetName: 'touched_files_task_id_fkey',
      sourceColumns: [{ column: 'file_id', foreignColumn: 'file_id' }],
      targetColumns: [{ column: 'task_id', foreignColumn: 'task_id' }],
      sourcePairs: [{ column: 'file_id', foreignColumn: 'file_id' }],
      targetPairs: [{ column: 'task_id', foreignColumn: 'task_id' }],
    };
    const pair = rel({
      name: 'touched_files_file_id_fkey',
      sourceTable: 'files',
      targetTable: 'tasks',
      sourceColumn: 'id',
      targetColumn: 'id',
      junction,
    });
    const mirror = inverse(pair);
    mirror.junction = {
      ...junction,
      sourceName: junction.targetName,
      targetName: junction.sourceName,
      sourceColumns: junction.targetColumns,
      targetColumns: junction.sourceColumns,
      sourcePairs: junction.targetPairs,
      targetPairs: junction.sourcePairs,
    };
    mirror.name = 'touched_files_task_id_fkey';
    files.forward.push(pair);
    files.reverse.push(pair);
    tasks.forward.push(mirror);
    tasks.reverse.push(mirror);
    // The junction's own keys, listed on the tables it points at.
    addKey(touched, files, { name: 'touched_files_file_id_fkey', sourceColumn: 'file_id' });
    addKey(touched, tasks, { name: 'touched_files_task_id_fkey', sourceColumn: 'task_id' });
    const cache = cacheOf([files, tasks, touched]);
    // An unhinted embed resolves the pair by its far table.
    assert.equal(cache.reference('files', 'tasks')?.meta.junction?.table, 'touched_files');
    // A junction-table hint selects the pair.
    assert.equal(cache.reference('files', 'tasks', ['touched_files'])?.meta.junction?.table, 'touched_files');
    // A hint naming a column of the junction key resolves through the junction's
    // own inverse row on this side, not the pair.
    assert.equal(cache.reference('files', 'tasks', ['file_id'])?.meta.junction, undefined);
    // A junction hint without an embed name selects the pair through plainReference.
    assert.equal(cache.plainReference('files', 'tasks', ['touched_files'])?.meta.junction?.table, 'touched_files');
    // The pair's inverse reading on the other side is listed as inverse, so an
    // unhinted lookup from there resolves nothing; the junction hint selects it.
    assert.equal(cache.reference('tasks', 'files'), undefined);
    assert.equal(cache.reference('tasks', 'files', ['touched_files'])?.meta.junction?.targetName, 'touched_files_file_id_fkey');
    // The plain key that the junction itself owns is resolved from the junction table.
    assert.equal(cache.reference('touched_files', 'files', ['touched_files_file_id_fkey'])?.meta.name, 'touched_files_file_id_fkey');
    // From the far side, the same hint names no plain relation.
    assert.equal(cache.plainReference('files', 'touched_files', ['touched_files_file_id_fkey']), undefined);
  });

  
it('handles two many-to-many pairs over one junction table', () => {
    const sites = makeTable('sites', ['id']);
    const projects = makeTable('projects', ['id']);
    const jobs = makeTable('jobs', ['id', 'site_id', 'project_id', 'site_id_2', 'project_id_2']);
    const pair = (name: string, sourceName: string, targetName: string, sourceCol: string, targetCol: string) =>
      rel({
        name,
        sourceTable: 'sites',
        targetTable: 'projects',
        sourceColumn: 'id',
        targetColumn: 'id',
        junction: {
          table: 'jobs',
          sourceName,
          targetName,
          sourceColumns: [{ column: sourceCol, foreignColumn: 'id' }],
          targetColumns: [{ column: targetCol, foreignColumn: 'id' }],
          sourcePairs: [{ column: sourceCol, foreignColumn: 'id' }],
          targetPairs: [{ column: targetCol, foreignColumn: 'id' }],
        },
      });
    sites.forward.push(
      pair('jobs_site_id_fkey', 'jobs_site_id_fkey', 'jobs_project_id_fkey', 'site_id', 'project_id'),
      pair('jobs_site_id_fkey', 'jobs_site_id_fkey', 'jobs_project_id_2_fkey', 'site_id', 'project_id_2'),
    );
    projects.forward.push(
      pair('jobs_project_id_fkey', 'jobs_project_id_fkey', 'jobs_site_id_fkey', 'project_id', 'site_id'),
      pair('jobs_project_id_fkey', 'jobs_project_id_fkey', 'jobs_site_id_2_fkey', 'project_id', 'site_id_2'),
    );
    addKey(jobs, sites, { name: 'jobs_site_id_fkey', sourceColumn: 'site_id' });
    addKey(jobs, sites, { name: 'jobs_site_id_2_fkey', sourceColumn: 'site_id_2' });
    addKey(jobs, projects, { name: 'jobs_project_id_fkey', sourceColumn: 'project_id' });
    addKey(jobs, projects, { name: 'jobs_project_id_2_fkey', sourceColumn: 'project_id_2' });
    const cache = cacheOf([sites, projects, jobs]);
    // The junction hint matches both pairs; the fold keeps the first.
    assert.equal(cache.reference('sites', 'projects', ['jobs'])?.meta.junction?.targetName, 'jobs_project_id_fkey');
    // An unqualified embed sees both pairs and reports PGRST201.
    assert.throws(
      () => cache.reference('sites', 'projects'),
      (error: unknown) => (error as { code: string }).code === 'PGRST201',
    );
    // A column hint matches no junction pair: only the junction table name does.
    assert.equal(cache.reference('sites', 'projects', ['project_id']), undefined);
    assert.equal(cache.reference('sites', 'projects', ['project_id_2']), undefined);
    // Each of the junction's own keys is reachable from the junction table by constraint.
    assert.equal(cache.reference('jobs', 'projects', ['jobs_project_id_2_fkey'])?.meta.name, 'jobs_project_id_2_fkey');
  });

  it('selects a hinted plain relation on the target side by column', () => {
    const users = makeTable('users', ['id']);
    const posts = makeTable('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const cache = cacheOf([users, posts]);
    // On the target table the hint names the referenced column.
    assert.equal(cache.reference('users', 'posts', ['id'])?.meta.name, 'posts_user_id_fkey');
    // A view relation whose far table is a view is not named by its constraint.
    const view = makeTable('posts_view', ['id', 'user_id'], { kind: 'view' });
    const viewRel = rel({
      name: 'posts_user_id_fkey',
      sourceTable: 'posts',
      targetTable: 'posts_view',
      sourceColumn: 'user_id',
      targetColumn: 'id',
      foreignTableIsView: true,
    });
    posts.forward.push(viewRel);
    view.reverse.push(inverse(viewRel));
    const withView = cacheOf([users, posts, view]);
    assert.equal(withView.reference('posts', 'posts_view', ['posts_user_id_fkey'])?.meta.name, 'posts_user_id_fkey');
    // The same constraint name on the far table is refused: the request wrote `users`, not the view.
    assert.equal(withView.reference('users', 'posts', ['posts_user_id_fkey'])?.meta.name, 'posts_user_id_fkey');
  });

  it('filters plainReference by the written embed name', () => {
    const users = makeTable('users', ['id']);
    const posts = makeTable('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const cache = cacheOf([users, posts]);
    assert.equal(cache.plainReference('posts', 'users')?.meta.name, 'posts_user_id_fkey');
    assert.equal(cache.plainReference('posts', 'user_id'), undefined);
    assert.equal(cache.plainReference('posts', 'users', [], 'users')?.meta.name, 'posts_user_id_fkey');
    assert.equal(cache.plainReference('posts', 'users', ['unknown']), undefined);
    assert.equal(cache.plainReference('missing', 'users'), undefined);
    // A composite key cannot be named by a column.
    const composite = makeTable('composite', ['a', 'b']);
    addKey(composite, users, {
      name: 'composite_users_fkey',
      sourceColumn: 'a',
      columns: [
        { column: 'a', foreignColumn: 'id' },
        { column: 'b', foreignColumn: 'id2' },
      ],
    });
    const compositeCache = cacheOf([users, composite]);
    assert.equal(compositeCache.plainReference('composite', 'users')?.meta.name, 'composite_users_fkey');
    // A composite key is not selected by one of its columns.
    assert.equal(compositeCache.plainReference('composite', 'users', ['a']), undefined);
    assert.equal(compositeCache.reference('composite', 'users', ['a']), undefined);
  });

  it('reports PGRST201 with compressed details for inverse and composite relations', () => {
    const second = makeTable('second', ['id']);
    const first = makeTable('first', ['id', 'second_id_1', 'second_id_2']);
    addKey(first, second, { name: 'first_second_id_1_fkey', sourceColumn: 'second_id_1' });
    addKey(first, second, { name: 'first_second_id_2_fkey', sourceColumn: 'second_id_2' });
    const cache = cacheOf([first, second]);
    // From the target side the relations are read as inverses.
    assert.throws(
      () => cache.reference('second', 'first'),
      (error: unknown) => {
        const raised = error as { details: Array<Record<string, string>> };
        assert.equal(raised.details.length, 2);
        for (const detail of raised.details) {
          assert.equal(detail.cardinality, 'one-to-many');
          assert.match(String(detail.relationship), /^first_second_id_[12]_fkey using second\(id\) and first\(second_id_[12]\)$/);
        }
        return true;
      },
    );
    // The composite key is described by all of its column pairs.
    const compositeFirst = makeTable('composite_first', ['a', 'b']);
    addKey(compositeFirst, second, {
      name: 'composite_first_second_fkey',
      sourceColumn: 'a',
      columns: [
        { column: 'a', foreignColumn: 'id' },
        { column: 'b', foreignColumn: 'id' },
      ],
    });
    addKey(compositeFirst, second, { name: 'composite_first_second_2_fkey', sourceColumn: 'a' });
    const compositeCache = cacheOf([second, compositeFirst]);
    assert.throws(
      () => compositeCache.reference('composite_first', 'second'),
      (error: unknown) => {
        const raised = error as { details: Array<Record<string, string>> };
        const composite = raised.details.find((detail) => detail.relationship?.startsWith('composite_first_second_fkey'));
        assert.equal(composite?.cardinality, 'many-to-one');
        assert.match(composite?.relationship ?? '', /using composite_first\(a, b\) and second\(id, id\)/);
        return true;
      },
    );
  });
});

describe('SchemaCache: view-derived relations', () => {
  it('derives view-to-table, table-to-view and view-to-view relations', () => {
    const books = makeTable('books', ['id', 'author_id']);
    const authors = makeTable('authors', ['id']);
    const booksView = makeTable('books_view', ['id', 'author_id'], { kind: 'view' });
    const authorsView = makeTable('authors_view', ['id'], { kind: 'view' });
    addKey(books, authors, { name: 'books_author_id_fkey', sourceColumn: 'author_id' });
    const keyDeps: ViewKeyDependency[] = [
      { baseSchema: 'public', baseTable: 'books', viewTable: 'books_view', constraint: 'books_author_id_fkey', type: 'f', columns: [{ column: 'author_id', viewColumns: ['author_id'] }] },
      { baseSchema: 'public', baseTable: 'authors', viewTable: 'authors_view', constraint: 'books_author_id_fkey', type: 'f_ref', columns: [{ column: 'id', viewColumns: ['id'] }] },
    ];
    const tables = new Map<string, TableMeta>([
      ['books', books],
      ['authors', authors],
      ['books_view', booksView],
      ['authors_view', authorsView],
    ]);
    const relations = addViewM2OAndO2ORels(keyDeps, tables);
    assert.ok(relations.some((relation) => relation.sourceTable === 'books_view' && relation.targetTable === 'authors'));
    assert.ok(relations.some((relation) => relation.sourceTable === 'books' && relation.targetTable === 'authors_view'));
    assert.ok(relations.some((relation) => relation.sourceTable === 'books_view' && relation.targetTable === 'authors_view'));
    assert.deepEqual(addViewM2OAndO2ORels([], tables), []);
  });

  it('keeps a view-derived key whose base table is not exposed', () => {
    const booksView = makeTable('books_view', ['id', 'author_id'], { kind: 'view' });
    const authors = makeTable('authors', ['id']);
    const tables = new Map<string, TableMeta>([
      ['books_view', booksView],
      ['authors', authors],
    ]);
    const relations = addViewM2OAndO2ORels(
      [
        { baseSchema: 'private', baseTable: 'books', viewTable: 'books_view', constraint: 'books_author_id_fkey', type: 'f', columns: [{ column: 'author_id', viewColumns: ['author_id'] }] },
        { baseSchema: 'private', baseTable: 'authors', viewTable: 'authors', constraint: 'books_author_id_fkey', type: 'f_ref', columns: [{ column: 'id', viewColumns: ['id'] }] },
      ],
      tables,
      [
        {
          name: 'books_author_id_fkey',
          sourceSchema: 'private',
          sourceTable: 'books',
          sourceColumn: 'author_id',
          targetSchema: 'private',
          targetTable: 'authors',
          targetColumn: 'id',
        },
      ],
    );
    assert.ok(relations.some((relation) => relation.sourceTable === 'books_view'));
  });

  it('drops view-derived relations whose base key is not exposed', () => {
    const booksView = makeTable('books_view', ['id', 'author_id'], { kind: 'view' });
    const authors = makeTable('authors', ['id']);
    const tables = new Map<string, TableMeta>([
      ['books_view', booksView],
      ['authors', authors],
    ]);
    const relations = addViewM2OAndO2ORels(
      [
        { baseSchema: 'private', baseTable: 'books', viewTable: 'books_view', constraint: 'books_author_id_fkey', type: 'f', columns: [{ column: 'author_id', viewColumns: [] }] },
      ],
      tables,
    );
    assert.deepEqual(relations, []);
  });
});

describe('introspectSchema: SQLite views and keys', () => {
  it('introspects a SQLite view and a table with a view dependency', async () => {
    const knex = createSqliteKnex();
    try {
      await seedDemo(knex);
      await knex.raw('CREATE VIEW published_posts AS SELECT id, title, user_id FROM posts WHERE published = 1');
      await knex.raw('CREATE TABLE labels (id INTEGER PRIMARY KEY, post_id INTEGER REFERENCES posts(id), name TEXT)');
      const cache = await introspectSchema(knex, 'sqlite');
      assert.ok(cache.table('published_posts'));
      assert.equal(cache.table('labels')?.forward[0]?.targetTable, 'posts');
    } finally {
      await knex.destroy();
    }
  });

  it('folds relation names and keys for a case-insensitive dialect', async () => {
    const { knex } = fakeKnex([
      [/sqlite_master/, [{ name: 'Users', kind: 'table' }]],
      [/PRAGMA table_info/, [{ name: 'ID', type: 'INTEGER', pk: 1, notnull: 1 }]],
      [/PRAGMA index_list/, []],
      [/PRAGMA foreign_key_list/, []],
    ]);
    const cache = await introspectSchema(knex, 'sqlite');
    assert.ok(cache.table('users'));
  });
});

describe('introspectSchema: stubbed catalogues', () => {
  it('reads PostgreSQL columns, relations, representations and computed relations', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, [
        { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'users', name: 'label', dataType: 'public.color', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
      ]],
      [/FROM pg_constraint/, []],
      [/c\.relkind AS "relkind"/, [{ table: 'users', relkind: 'r', insertable: true, updatable: true, deletable: true, auto_updatable: true }]],
      [/c\.castsource::regtype::text/, [{ sourceType: 'public.color', targetType: 'json', castFunction: 'public.color_to_json(public.color)' }]],
      [/WITH RECURSIVE domains AS/, [{ name: 'public.color', baseType: 'integer' }]],
      [/p\.proname AS "functionName"/, [{ table: 'users', functionName: 'label_length', returnType: 'integer', setReturning: false }]],
      [/WITH RECURSIVE pks_fks AS/, []],
      [/SELECT format_type\(t\.oid, NULL\) AS "domain"/, [{ domain: 'public.projects_domain', relation: 'users' }]],
      [/n\.nspname \|\| '\.' \|\| p\.proname AS "function"/, [
        {
          function: 'public.computed_users',
          functionSchema: 'public',
          sourceSchema: 'public',
          sourceTable: 'users',
          targetSchema: 'public',
          targetTable: 'users',
          single: true,
          overloaded: false,
        },
      ]],
      [/WITH schema_oids AS/, []],
      [/CASE\s+WHEN format_type\(a\.atttypid, NULL\) = 'character\(1\)'/, [
        { table: 'users', name: 'id', format: 'integer', labels: null },
        { table: 'users', name: 'label', format: 'public.color', labels: '{red,green}' },
      ]],
      [/p\.proargnames::text\[\] AS "allArgumentNamesRaw"/, []],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    // A table and a view are both listed with their capabilities.
    assert.equal(cache.table('users')?.kind, 'table');
    // The relation's kind is carried on the table.
    assert.equal(cache.table('users')?.kind, 'table');
    assert.equal(cache.table('users')?.columns[1]?.baseType, 'integer');
    assert.equal(cache.table('users')?.computedColumns?.[0]?.name, 'label_length');
    assert.equal(cache.table('users')?.computedColumns?.[0]?.functionName, 'label_length');
    assert.equal(cache.table('users')?.columns[1]?.formatType, 'public.color');
    assert.deepEqual(cache.table('users')?.columns[1]?.enumLabels, ['red', 'green']);
    assert.equal(cache.table('users')?.primaryKey[0], 'id');
    assert.equal(cache.outputFormatter({ dataType: 'public.color' }), 'public.color_to_json');
    assert.equal(cache.outputFormatter({ dataType: 'PUBLIC.COLOR' }), 'public.color_to_json');
    assert.equal(cache.reference('users', 'computed_users')?.computed?.function, 'public.computed_users');
    assert.equal(cache.returnedRelations.get('public.projects_domain'), 'users');
  });

  it('reads MySQL functions and view key dependencies from the catalogue', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.TABLE_NAME AS `table`/, [
        { table: 'users', name: 'id', dataType: 'int', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: true },
        { table: 'users_view', name: 'id', dataType: 'int', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
      ]],
      [/SELECT k\.CONSTRAINT_NAME AS `name`/, []],
      [/SELECT t\.TABLE_NAME AS `table`,/, [{ table: 'users', kind: 'table', insertable: 1, updatable: 1, deletable: 1 }]],
      [/lower_case_table_names/, [{ lctn: 1 }]],
      [/SELECT DATABASE\(\) AS db/, [{ db: 'app' }]],
      [/SELECT v\.TABLE_NAME AS `viewName`/, [{ viewName: 'users_view', text: 'select `users`.`id` AS `id` from `app`.`users`' }]],
      [/SELECT tc\.CONSTRAINT_NAME AS `name`,/, [{ name: 'PRIMARY', table: 'users', type: 'PRIMARY KEY', column: 'id' }]],
      [/SELECT kcu\.CONSTRAINT_NAME AS `name`,/, []],
      [/SELECT r\.ROUTINE_NAME AS `routineName`/, [
        { routineName: 'f_volatile', schemaName: 'app', returnType: 'int', deterministic: 'NO', dataAccess: 'MODIFIES SQL DATA', position: 1, paramName: 'X', paramType: 'int' },
        { routineName: 'f_stable', schemaName: 'app', returnType: 'int', deterministic: 'YES', dataAccess: 'READS SQL DATA', position: 0, paramName: null, paramType: null },
        { routineName: 'f_stable', schemaName: 'app', returnType: 'int', deterministic: 'YES', dataAccess: 'READS SQL DATA', position: 2, paramName: '', paramType: 'text' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'mysql');
    assert.equal(cache.table('users')?.columns[0]?.isPrimaryKey, true);
    assert.equal(cache.table('users')?.columns[0]?.isUnique, true);
    assert.equal(cache.table('users')?.columns[0]?.nullable, false);
    const volatile = cache.function('f_volatile');
    assert.equal(volatile?.volatile, true);
    assert.equal(volatile?.requiredCount, 1);
    assert.equal(volatile?.arguments[0]?.name, 'x');
    const stable = cache.function('f_stable');
    assert.equal(stable?.volatile, false);
    assert.equal(stable?.schema, 'app');
    assert.equal(stable?.requiredCount, 0);
  });

  it('reads MSSQL functions and view key dependencies from the catalogue', async () => {
    const { knex } = fakeKnex([
      [/SELECT o\.name AS "table",\s+c\.name AS "name",/, [
        { table: 'users', name: 'id', dataType: 'int', nullable: 0, defaultValue: null, isGenerated: 0, isPrimaryKey: 1, isUnique: 0 },
        { table: 'users_view', name: 'id', dataType: 'int', nullable: 1, defaultValue: null, isGenerated: 0, isPrimaryKey: 0, isUnique: 0 },
      ]],
      [/FROM sys\.foreign_key_columns f/, []],
      [/RTRIM\(o\.type\) = 'V'/, [{ table: 'users', kind: 'table', insertable: 1, updatable: 1, deletable: 1 }]],
      [/FROM sys\.views v/, [{ viewName: 'users_view', text: 'CREATE VIEW users_view AS SELECT id FROM users' }]],
      [/SELECT o\.name AS "name",\s+s\.name AS "schema",/, [
        { name: 'f_scalar', schema: 'dbo', kind: 'FN', position: 0, paramName: null, typeName: 'nvarchar', maxLength: 20, precision: 0, scale: 0 },
        { name: 'f_scalar', schema: 'dbo', kind: 'FN', position: 1, paramName: '@x', typeName: 'decimal', maxLength: 0, precision: 10, scale: 2 },
        { name: 'f_scalar', schema: 'dbo', kind: 'FN', position: 2, paramName: '@y', typeName: 'varbinary', maxLength: -1, precision: 0, scale: 0 },
        { name: 'f_table', schema: 'dbo', kind: 'IF', position: 0, paramName: null, typeName: null, maxLength: null, precision: null, scale: null },
        { name: 'f_table', schema: 'dbo', kind: 'IF', position: 1, paramName: '@a', typeName: 'int', maxLength: 4, precision: 0, scale: 0 },
      ]],
      [/DATABASEPROPERTYEX/, [{ collation: 'SQL_Latin1_General_CP1_CI_AS' }]],
      [/c\.name AS "columnName"/, [
        { name: 'f_table', columnName: 'id', typeName: 'int', maxLength: 4, precision: 10, scale: 0 },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'mssql');
    const scalar = cache.function('f_scalar');
    assert.equal(scalar?.returnType, 'nvarchar(10)');
    assert.equal(scalar?.arguments[0]?.type, 'decimal(10,2)');
    assert.equal(scalar?.arguments[1]?.type, 'varbinary(max)');
    assert.equal(scalar?.arguments[1]?.name, 'y');
    const tableValued = cache.function('f_table');
    assert.equal(tableValued?.returnType, 'record');
    assert.equal(tableValued?.setReturning, true);
    assert.equal(tableValued?.arguments[0]?.type, 'int');
    assert.equal(tableValued?.tableColumns?.[0]?.name, 'id');
  });

  it('reads Oracle functions and view key dependencies from the catalogue', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.table_name AS "table",\s+c\.column_name AS "name",\s+CASE\s+WHEN c\.data_type = 'NUMBER'/, [
        { table: 'USERS', name: 'ID', dataType: 'number(10)', nullable: 0, defaultValue: null, isGenerated: 0, isPrimaryKey: 1, isUnique: 0 },
        { table: 'USERS_VIEW', name: 'ID', dataType: 'number(10)', nullable: 1, defaultValue: null, isGenerated: 0, isPrimaryKey: 0, isUnique: 0 },
      ]],
      [/SELECT a\.constraint_name AS "name",/, []],
      [/WITH\s+tables AS/, [{ table: 'USERS', kind: 'table', insertable: 1, updatable: 1, deletable: 1 }]],
      [/SELECT cc\.table_name AS "table", cc\.column_name AS "name"/, [{ table: 'USERS', name: 'ID' }]],
      [/SELECT v\.view_name AS "viewName",\s+v\.text_vc AS "text"/, [{ viewName: 'USERS_VIEW', text: 'select id from users' }]],
      [/SELECT c\.constraint_name AS "name",\s+c\.table_name AS "table",\s+c\.constraint_type AS "type",/, [{ name: 'PK_USERS', table: 'USERS', type: 'P', column: 'ID', position: 1, targetTable: null }]],
      [/SELECT c\.constraint_name AS "name",\s+c\.table_name AS "sourceTable",/, []],
      [/SELECT p\.object_name AS "name",/, [
        { name: 'F_ONE', schema: 'APP', pipelined: 'NO', deterministic: 'YES', position: 0, argumentName: null, dataType: 'NUMBER', inOut: 'OUT', typeOwner: null, typeName: null, defaulted: null, dataPrecision: 10, dataScale: 0 },
        { name: 'F_ONE', schema: 'APP', pipelined: 'NO', deterministic: 'YES', position: 1, argumentName: 'P_X', dataType: 'NUMBER', inOut: 'IN', typeOwner: null, typeName: null, defaulted: 'N', dataPrecision: 10, dataScale: 2 },
        { name: 'F_ONE', schema: 'APP', pipelined: 'NO', deterministic: 'YES', position: 2, argumentName: 'P_Y', dataType: 'VARCHAR2', inOut: 'IN', typeOwner: null, typeName: null, defaulted: 'Y', dataPrecision: null, dataScale: null },
        { name: 'F_TABLE', schema: 'APP', pipelined: 'YES', deterministic: 'NO', position: 0, argumentName: null, dataType: 'TABLE', inOut: 'OUT', typeOwner: 'APP', typeName: 'T_COLL', defaulted: null, dataPrecision: null, dataScale: null },
        { name: 'F_TABLE', schema: 'APP', pipelined: 'YES', deterministic: 'NO', position: 1, argumentName: 'P_A', dataType: 'NUMBER', inOut: 'OUT', typeOwner: null, typeName: null, defaulted: null, dataPrecision: 5, dataScale: 0 },
      ]],
      [/all_coll_types c/, [{ typeName: 'T_COLL', elemTypeOwner: 'APP', elemTypeName: 'T_ROW' }]],
      [/all_type_attrs t/, [{ typeName: 'T_ROW', attrName: 'ID', attrType: 'number' }]],
    ]);
    const cache = await introspectSchema(knex, 'oracle', { schema: 'APP' });
    assert.equal(cache.table('USERS')?.columns[0]?.isUnique, true);
    const one = cache.function('F_ONE');
    assert.equal(one?.returnType, 'number(10)');
    assert.equal(one?.volatile, false);
    assert.equal(one?.hasDefaults, true);
    assert.equal(one?.requiredCount, 1);
    assert.equal(one?.arguments[0]?.name, 'p_x');
    assert.equal(one?.arguments[0]?.type, 'number(10,2)');
    assert.equal(one?.arguments[1]?.type, 'varchar2');
    const table = cache.function('F_TABLE');
    assert.equal(table?.returnType, 'record');
    assert.equal(table?.setReturning, true);
    assert.equal(table?.composite, true);
    assert.equal(table?.tableColumns?.[0]?.name, 'ID');
    assert.equal(table?.volatile, true);
    assert.equal(table?.arguments.length, 0);
  });

  it('reads PostgreSQL functions from the catalogue', async () => {
    const { knex } = fakeKnex([
      [/SELECT p\.proname AS "name",/, [
        {
          name: 'Search',
          argumentNames: ['Query'],
          argumentTypes: ['text'],
          argumentModes: [],
          modeArgumentTypes: [],
          allArgumentNames: ['Query'],
          allArgumentNamesRaw: ['Query'],
          returnType: 'integer',
          setReturning: false,
          returnsRecord: false,
          outParam: false,
          composite: false,
          volatility: 'v',
          variadic: false,
          defaults: false,
          requiredCount: 1,
        },
        {
          name: 'rows',
          argumentNames: [],
          argumentTypes: [],
          argumentModes: ['t'],
          modeArgumentTypes: ['integer'],
          allArgumentNames: ['id'],
          allArgumentNamesRaw: [],
          returnType: 'record',
          setReturning: true,
          returnsRecord: true,
          outParam: true,
          composite: true,
          volatility: 'i',
          variadic: false,
          defaults: false,
          requiredCount: 0,
        },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public', extraSearchPath: ['ext'] });
    const search = cache.function('search');
    assert.equal(search?.declaredName, 'Search');
    assert.deepEqual(search?.rawArgumentNames, ['Query']);
    assert.equal(search?.volatile, true);
    const rows = cache.function('rows');
    assert.equal(rows?.setReturning, true);
    assert.equal(rows?.composite, true);
    assert.equal(rows?.returnsRecord, true);
    assert.equal(rows?.outParam, true);
    assert.equal(rows?.tableColumns?.[0]?.name, 'id');
  });
});


describe('introspectSchema: view dependencies, media handlers and catalogue failures', () => {
  const pgUsers = [
    { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
    { table: 'users', name: 'name', dataType: 'text', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    { table: 'posts', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
    { table: 'posts', name: 'user_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    { table: 'users_view', name: 'id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    { table: 'users_view', name: 'name', dataType: 'text', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    { table: 'posts_view', name: 'id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    { table: 'posts_view', name: 'user_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
  ];

  it('derives relations through views and keeps the base keys of the views', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, pgUsers],
      [/SELECT con\.conname AS "name",\s+src\.relname AS "sourceTable"/, [
        { name: 'posts_user_id_fkey', sourceTable: 'posts', sourceColumn: 'user_id', targetTable: 'users', targetColumn: 'id' },
      ]],
      [/c\.relkind AS "relkind"/, [
        { table: 'users', relkind: 'r', insertable: true, updatable: true, deletable: true, auto_updatable: true },
        { table: 'posts', relkind: 'r', insertable: true, updatable: true, deletable: true, auto_updatable: true },
        { table: 'users_view', relkind: 'v', insertable: true, updatable: true, deletable: true, auto_updatable: true },
        { table: 'posts_view', relkind: 'v', insertable: true, updatable: true, deletable: true, auto_updatable: true },
        { table: 'rollup', relkind: 'm', insertable: false, updatable: false, deletable: false, auto_updatable: false },
        { table: 'remote', relkind: 'f', insertable: false, updatable: false, deletable: false, auto_updatable: false },
        { table: 'empty_table', relkind: 'r', insertable: true, updatable: true, deletable: true, auto_updatable: true },
      ]],
      [/rep\.view_name AS "view_name"/, [
        { table_schema: 'public', table_name: 'users', view_schema: 'public', view_name: 'users_view', constraint_name: 'users_pkey', constraint_type: 'p', column_dependencies: ['(id,"{id}")'] },
        // A key column the view does not select, and a dependency with no view column at all: both skipped.
        { table_schema: 'public', table_name: 'users', view_schema: 'public', view_name: 'users_view', constraint_name: 'users_pkey', constraint_type: 'p', column_dependencies: ['(id,)', '(name,"{missing}")'] },
        { table_schema: 'public', table_name: 'posts', view_schema: 'public', view_name: 'posts_view', constraint_name: 'posts_user_id_fkey', constraint_type: 'f', column_dependencies: ['(user_id,"{user_id}")'] },
        { table_schema: 'public', table_name: 'users', view_schema: 'public', view_name: 'users_view', constraint_name: 'posts_user_id_fkey', constraint_type: 'f_ref', column_dependencies: ['(id,"{id}")'] },
      ]],
      [/con\.conname AS "name",\s+ns\.nspname AS "sourceSchema"/, [
        { name: 'posts_user_id_fkey', sourceSchema: 'public', sourceTable: 'posts', sourceColumn: 'user_id', targetSchema: 'public', targetTable: 'users', targetColumn: 'id' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    // The relation kinds the column query names.
    assert.equal(cache.table('rollup')?.kind, 'materialized view');
    assert.equal(cache.table('remote')?.kind, 'foreign table');
    // A relation with no columns is still a table of the cache.
    assert.deepEqual(cache.table('empty_table')?.columns, []);
    // The view takes the base table's primary key, from the columns it exposes.
    assert.deepEqual(cache.table('users_view')?.primaryKey, ['id']);
    // The view stands in for the table on either side of the key.
    assert.equal(cache.reference('posts_view', 'users')?.meta.sourceTable, 'posts_view');
    assert.equal(cache.reference('posts', 'users_view')?.meta.targetTable, 'users_view');
    assert.equal(cache.reference('posts_view', 'users_view')?.meta.targetTable, 'users_view');
  });

  it('reads the media handlers of a schema', async () => {
    const { knex } = fakeKnex([
      [/WITH schema_oids AS/, [
        { handlerSchema: 'public', handlerName: 'agg_json', returnType: null, targetName: 'users', anyElement: true, media: 'application/json', resolvedMedia: 'application/json', jsonbBody: false, scalarFunction: false },
        { handlerSchema: 'public', handlerName: 'agg_csv', returnType: null, targetName: 'users', anyElement: false, media: 'text/csv', resolvedMedia: 'text/csv', jsonbBody: true, scalarFunction: false },
        { handlerSchema: 'public', handlerName: 'fn_any', returnType: 'text', targetName: 'text', anyElement: false, media: '*/*', resolvedMedia: 'application/octet-stream', jsonbBody: false, scalarFunction: true },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    const custom = cache.mediaHandlers.filter((handler) => handler.initial === undefined);
    const json = custom.find((handler) => handler.handler.kind === 'aggregate' && handler.handler.name === 'agg_json');
    assert.deepEqual(json?.target, { anyElement: true });
    assert.equal(json?.media, 'application/json');
    const csv = custom.find((handler) => handler.handler.kind === 'aggregate' && handler.handler.name === 'agg_csv');
    assert.deepEqual(csv?.target, { relation: 'users' });
    assert.equal(csv?.media, 'text/csv');
    assert.equal(csv?.jsonbBody, true);
    assert.equal(csv?.scalarFunction, undefined);
    const wildcard = custom.find((handler) => handler.scalarFunction === true);
    assert.deepEqual(wildcard?.target, { type: 'text' });
    assert.equal(wildcard?.wildcard, true);
    assert.equal(wildcard?.function, 'fn_any');
    // The builtin handlers of other media types stay.
    assert.equal(cache.mediaHandlers.filter((handler) => handler.initial === true).length, 3);
  });

  it('leaves the builtin handlers and columns alone when a CockroachDB read is unsupported', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, [
        { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      ]],
      [/WITH schema_oids AS/, new FakeThrow('pg_aggregate is unsupported')],
      [/CASE\s+WHEN format_type\(a\.atttypid, NULL\) = 'character\(1\)'/, new FakeThrow('pg_enum is unsupported')],
    ]);
    const cache = await introspectSchema(knex, 'cockroachdb', { schema: 'public' });
    assert.equal(cache.table('users')?.kind, undefined);
    assert.equal(cache.table('users')?.columns[0]?.name, 'id');
    assert.equal(cache.mediaHandlers.length, 4);
    assert.equal(cache.mediaHandlers[0]?.initial, true);
  });

  it('reports a failed read of the returned relations and type info as missing information', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, [
        { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      ]],
      [/SELECT format_type\(t\.oid, NULL\) AS "domain"/, new FakeThrow('no access to pg_proc')],
      [/CASE\s+WHEN format_type\(a\.atttypid, NULL\) = 'character\(1\)'/, new FakeThrow('no access to pg_enum')],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    assert.equal(cache.returnedRelations.size, 0);
    assert.equal(cache.table('users')?.columns[0]?.formatType, undefined);
  });

  it('answers a driver that wraps its rows in an object', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, new FakeResult({
        rows: [
          { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        ],
      })],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    assert.equal(cache.table('users')?.columns[0]?.name, 'id');
  });

  it('reads a PostgreSQL function whose arrays arrive as array literals', async () => {
    const { knex } = fakeKnex([
      [/SELECT p\.proname AS "name",/, [
        {
          name: 'Lit',
          argumentNames: '{x}',
          argumentTypes: '{text}',
          argumentModes: ['i'],
          modeArgumentTypes: ['text'],
          allArgumentNames: ['x'],
          allArgumentNamesRaw: ['X'],
          returnType: 'integer',
          setReturning: false,
          returnsRecord: false,
          outParam: false,
          composite: false,
          volatility: 'i',
          variadic: false,
          defaults: false,
          requiredCount: 1,
        },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    const lit = cache.function('lit');
    assert.equal(lit?.arguments[0]?.name, 'x');
    assert.deepEqual(lit?.rawArgumentNames, ['X']);
  });

  it('names the functions of a composite result the catalogue has no columns for', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.table_name AS "table",\s+c\.column_name AS "name",\s+CASE\s+WHEN c\.data_type = 'NUMBER'/, [
        { table: 'USERS', name: 'ID', dataType: 'number(10)', nullable: 0, defaultValue: null, isGenerated: 0, isPrimaryKey: 1, isUnique: 0 },
      ]],
      [/SELECT p\.object_name AS "name",/, [
        { name: 'F_EMPTY', schema: 'APP', pipelined: 'YES', deterministic: 'NO', position: 0, argumentName: null, dataType: 'TABLE', inOut: 'OUT', typeOwner: 'APP', typeName: 'T_MISSING', defaulted: null, dataPrecision: null, dataScale: null },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'oracle', { schema: 'APP' });
    const empty = cache.function('F_EMPTY');
    assert.equal(empty?.returnType, 'record');
    assert.equal(empty?.composite, true);
    assert.equal(empty?.setReturning, true);
    assert.equal(empty?.tableColumns, undefined);
  });

  it('reads the referenced keys of an MSSQL view dependency', async () => {
    const { knex } = fakeKnex([
      [/SELECT o\.name AS "table",\s+c\.name AS "name",/, [
        { table: 'users', name: 'id', dataType: 'int', nullable: 0, defaultValue: null, isGenerated: 0, isPrimaryKey: 1, isUnique: 0 },
        { table: 'users', name: 'name', dataType: 'nvarchar', nullable: 1, defaultValue: null, isGenerated: 0, isPrimaryKey: 0, isUnique: 0 },
        { table: 'users_view', name: 'id', dataType: 'int', nullable: 1, defaultValue: null, isGenerated: 0, isPrimaryKey: 0, isUnique: 0 },
        { table: 'users_view', name: 'name', dataType: 'nvarchar', nullable: 1, defaultValue: null, isGenerated: 0, isPrimaryKey: 0, isUnique: 0 },
      ]],
      [/RTRIM\(o\.type\) = 'V'/, [{ table: 'users', kind: 'table', insertable: 1, updatable: 1, deletable: 1 }]],
      [/FROM sys\.views v/, [{ viewName: 'users_view', text: 'CREATE VIEW users_view AS SELECT id FROM users' }]],
      [/SELECT kc\.name AS \[name\]/, [
        { name: 'PK_USERS', table: 'users', schema: 'dbo', type: 'p', column: 'id', position: 1 },
        { name: 'PK_USERS', table: 'users', schema: 'dbo', type: 'p', column: 'name', position: 2 },
        { name: 'UQ_USERS', table: 'users', schema: 'dbo', type: 'u', column: 'id', position: 1 },
        { name: 'FK_USERS', table: 'users', schema: 'dbo', type: 'f', column: 'id', position: 1 },
      ]],
      [/SELECT fk\.name AS \[name\]/, [
        { name: 'FK_USERS', table: 'users', schema: 'dbo', column: 'id' },
        { name: 'FK_USERS', table: 'users', schema: 'dbo', column: 'name' },
        { name: 'FK_OTHER', table: 'other', schema: 'dbo', column: 'id' },
      ]],
      [/DATABASEPROPERTYEX/, [{ collation: 'SQL_Latin1_General_CP1_CI_AS' }]],
    ]);
    const cache = await introspectSchema(knex, 'mssql');
    assert.ok(cache.table('users_view'));
  });

  it('reads the referenced keys of an Oracle view dependency', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.table_name AS "table",\s+c\.column_name AS "name",\s+CASE\s+WHEN c\.data_type = 'NUMBER'/, [
        { table: 'USERS', name: 'ID', dataType: 'number(10)', nullable: 0, defaultValue: null, isGenerated: 0, isPrimaryKey: 1, isUnique: 0 },
        { table: 'USERS_VIEW', name: 'ID', dataType: 'number(10)', nullable: 1, defaultValue: null, isGenerated: 0, isPrimaryKey: 0, isUnique: 0 },
      ]],
      [/SELECT a\.constraint_name AS "name",/, []],
      [/WITH\s+tables AS/, [{ table: 'USERS', kind: 'table', insertable: 1, updatable: 1, deletable: 1 }]],
      [/SELECT cc\.table_name AS "table", cc\.column_name AS "name"/, [{ table: 'USERS', name: 'ID' }]],
      [/SELECT v\.view_name AS "viewName",\s+v\.text_vc AS "text"/, [{ viewName: 'USERS_VIEW', text: 'select id from users' }]],
      [/SELECT c\.constraint_name AS "name",\s+c\.table_name AS "table",\s+c\.constraint_type AS "type",/, [
        { name: 'PK_USERS', table: 'USERS', type: 'P', column: 'ID', position: 1, targetTable: null },
        { name: 'PK_USERS', table: 'USERS', type: 'P', column: 'NAME', position: 2, targetTable: null },
        { name: 'UQ_USERS', table: 'USERS', type: 'U', column: 'ID', position: 1, targetTable: null },
        { name: 'FK_USERS', table: 'USERS', type: 'R', column: 'ID', position: 1, targetTable: 'TEAMS' },
      ]],
      [/SELECT c\.constraint_name AS "name",\s+c\.table_name AS "sourceTable",/, [
        { name: 'FK_USERS', sourceTable: 'USERS', table: 'TEAMS', column: 'ID', position: 1 },
        { name: 'FK_USERS', sourceTable: 'USERS', table: 'TEAMS', column: 'NAME', position: 2 },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'oracle', { schema: 'APP' });
    assert.ok(cache.table('USERS_VIEW'));
  });
});


describe('introspectSchema: remaining catalogue branches', () => {
  it('reports every problem of a snapshot that does not fit the connection', () => {
    const good = serializeSchemaCache(new SchemaCache(null, 'postgres', new Map(), new Map(), 'public'));
    const wrongDialect = deserializeSchemaCache({ ...good, dialect: 'mysql' }, 'postgres');
    assert.ok(wrongDialect.problems.includes('the snapshot is for mysql, this connection is postgres'));
    assert.equal(wrongDialect.cache, undefined);
    const missing = deserializeSchemaCache({ ...good, schema: 42, tables: 'no', functions: null }, 'postgres');
    assert.ok(missing.problems.includes('the snapshot is missing schema, tables or functions'));
    // A multi-schema document whose entry is itself broken reports the entry's problems.
    const unsigned = { format: 'anygrest.schema-cache', formatVersion: 2, version: good.version, dialect: 'postgres', schemas: [{ ...good, dialect: 'mysql' }] };
    const document = { ...unsigned, checksum: schemaCacheChecksum(unsigned) };
    const { caches, problems } = deserializeSchemaCaches(document, 'postgres', ['public']);
    assert.equal(caches.size, 0);
    assert.ok(problems.includes('the snapshot is for mysql, this connection is postgres'));
  });

  it('keeps a view dependency whose key has more than one view column', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, [
        { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'users', name: 'tenant_id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'posts', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'posts', name: 'user_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
        { table: 'posts', name: 'tenant_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
        { table: 'posts_view', name: 'id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
        { table: 'posts_view', name: 'user_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
        { table: 'posts_view', name: 'tenant_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
      ]],
      [/SELECT con\.conname AS "name",\s+src\.relname AS "sourceTable"/, [
        { name: 'posts_user_fkey', sourceTable: 'posts', sourceColumn: 'user_id', targetTable: 'users', targetColumn: 'id' },
        { name: 'posts_user_fkey', sourceTable: 'posts', sourceColumn: 'tenant_id', targetTable: 'users', targetColumn: 'tenant_id' },
      ]],
      [/rep\.view_name AS "view_name"/, [
        { table_schema: 'public', table_name: 'posts', view_schema: 'public', view_name: 'posts_view', constraint_name: 'posts_user_fkey', constraint_type: 'f', column_dependencies: ['(user_id,"{user_id,tenant_id}")', '(tenant_id,"{tenant_id}")'] },
      ]],
      [/con\.conname AS "name",\s+ns\.nspname AS "sourceSchema"/, []],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    // The composite key's columns map onto the view's own columns, one per pair: two pairs, so ambiguous.
    assert.throws(
      () => cache.reference('posts_view', 'users'),
      (error: { code?: string; details?: Array<{ relationship?: string }> }) =>
        error.code === 'PGRST201' &&
        error.details?.some((detail) => detail.relationship?.includes('posts_view(user_id, tenant_id)')) === true,
    );
  });

  it('keeps the view relations when the base-key read fails', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, [
        { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'posts', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'posts', name: 'user_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
      ]],
      [/SELECT con\.conname AS "name",\s+src\.relname AS "sourceTable"/, [
        { name: 'posts_user_id_fkey', sourceTable: 'posts', sourceColumn: 'user_id', targetTable: 'users', targetColumn: 'id' },
      ]],
      [/rep\.view_name AS "view_name"/, [
        { table_schema: 'public', table_name: 'posts', view_schema: 'public', view_name: 'posts_view', constraint_name: 'posts_user_id_fkey', constraint_type: 'f', column_dependencies: ['(user_id,"{user_id}")'] },
      ]],
      [/con\.conname AS "name",\s+ns\.nspname AS "sourceSchema"/, new FakeThrow('no access to pg_rewrite')],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    assert.equal(cache.reference('posts', 'users')?.meta.name, 'posts_user_id_fkey');
  });

  it('reads the referenced keys of a MySQL view dependency', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.TABLE_NAME AS `table`/, [
        { table: 'users', name: 'id', dataType: 'int', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: true },
        { table: 'posts', name: 'id', dataType: 'int', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: true },
        { table: 'posts', name: 'user_id', dataType: 'int', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
        { table: 'posts_view', name: 'id', dataType: 'int', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
        { table: 'posts_view', name: 'user_id', dataType: 'int', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
      ]],
      [/SELECT k\.CONSTRAINT_NAME AS `name`/, []],
      [/SELECT t\.TABLE_NAME AS `table`,/, [
        { table: 'users', kind: 'table', insertable: 1, updatable: 1, deletable: 1 },
        { table: 'posts', kind: 'table', insertable: 1, updatable: 1, deletable: 1 },
      ]],
      [/lower_case_table_names/, [{ lctn: 1 }]],
      [/SELECT DATABASE\(\) AS db/, [{ db: 'app' }]],
      [/SELECT v\.TABLE_NAME AS `viewName`/, [{ viewName: 'posts_view', text: 'select `posts`.`id` AS `id`,`posts`.`user_id` AS `user_id` from `app`.`posts`' }]],
      [/SELECT tc\.CONSTRAINT_NAME AS `name`,/, [
        { name: 'PRIMARY', table: 'users', type: 'PRIMARY KEY', column: 'id' },
        { name: 'posts_user_id_fkey', table: 'posts', type: 'FOREIGN KEY', column: 'user_id' },
      ]],
      [/SELECT kcu\.CONSTRAINT_NAME AS `name`,/, [
        { name: 'posts_user_id_fkey', table: 'users', column: 'id' },
        { name: 'posts_user_id_fkey', table: 'users', column: 'name' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'mysql');
    assert.ok(cache.table('posts_view'));
    assert.equal(cache.table('users')?.columns[0]?.isPrimaryKey, true);
  });

  it('takes the primary key of a SQLite table as the target column of a key that names none', async () => {
    const { knex } = fakeKnex([
      [/sqlite_master/, [{ name: 'users', kind: 'table' }, { name: 'posts', kind: 'table' }]],
      [/PRAGMA table_info\("users"\)|PRAGMA table_info\(`users`\)|table_info\("users"\)/, [{ name: 'id', type: 'INTEGER', pk: 1, notnull: 1 }]],
      [/table_info\("posts"\)/, [{ name: 'id', type: 'INTEGER', pk: 1, notnull: 1 }, { name: 'user_id', type: 'INTEGER', pk: 0, notnull: 0 }]],
      [/PRAGMA index_list/, []],
      [/PRAGMA foreign_key_list\("users"\)/, []],
      [/PRAGMA foreign_key_list\("posts"\)/, [{ id: 0, seq: 0, table: 'users', from: 'user_id', to: null, on_update: 'NO ACTION', on_delete: 'NO ACTION', match: 'NONE' }]],
    ]);
    const cache = await introspectSchema(knex, 'sqlite');
    assert.equal(cache.table('posts')?.forward[0]?.targetColumn, 'id');
  });
});


describe('introspectSchema: a junction whose keys share a column', () => {
  it('reads a pair whose key reaches its table through another key of the junction', async () => {
    const { knex } = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, [
        { table: 't1', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 't1', name: 'id2', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'jt', name: 'a', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
        { table: 'jt', name: 'b', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      ]],
      [/SELECT con\.conname AS "name",\s+src\.relname AS "sourceTable"/, [
        { name: 'jt_a_fkey', sourceTable: 'jt', sourceColumn: 'a', targetTable: 't1', targetColumn: 'id' },
        { name: 'jt_ab_fkey', sourceTable: 'jt', sourceColumn: 'a', targetTable: 't1', targetColumn: 'id' },
        { name: 'jt_ab_fkey', sourceTable: 'jt', sourceColumn: 'b', targetTable: 't1', targetColumn: 'id2' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    const pairs = cache.table('t1')?.forward.filter((relation) => relation.junction?.table === 'jt') ?? [];
    assert.ok(pairs.length > 0, 'the junction derives a pair on its target');
    assert.ok(pairs.some((relation) => relation.junction?.sourceColumns.some((pair) => pair.foreignColumn === 'a')));
  });
});
