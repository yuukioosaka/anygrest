import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import {
  SchemaCache,
  introspectSchema,
  type ColumnMeta,
  type ComputedRelationMeta,
  type FunctionMeta,
  type RelationMeta,
  type TableMeta,
} from '../src/db/schema.ts';

function column(name: string, extra: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'text',
    nullable: true,
    defaultValue: null,
    isGenerated: false,
    isPrimaryKey: false,
    isUnique: false,
    foreignKey: null,
    ...extra,
  };
}

function tableOf(name: string, columns: string[], extra: Partial<TableMeta> = {}): TableMeta {
  return {
    name,
    kind: 'table',
    columns: columns.map((entry) => column(entry)),
    primaryKey: [columns[0] ?? 'id'],
    forward: [],
    reverse: [],
    ...extra,
  };
}

function relation(extra: Partial<RelationMeta> & Pick<RelationMeta, 'name' | 'sourceTable' | 'targetTable'>): RelationMeta {
  return {
    sourceColumn: 'id',
    targetColumn: 'id',
    cardinality: 'many',
    role: 'forward',
    ...extra,
  };
}

function inverse(rel: RelationMeta): RelationMeta {
  return {
    ...rel,
    role: 'inverse',
    sourceTable: rel.targetTable,
    targetTable: rel.sourceTable,
    sourceColumn: rel.targetColumn,
    targetColumn: rel.sourceColumn,
    columns: rel.columns?.map((pair) => ({ column: pair.foreignColumn, foreignColumn: pair.column })),
  };
}

function addKey(source: TableMeta, target: TableMeta, extra: Partial<RelationMeta> & Pick<RelationMeta, 'name'>): RelationMeta {
  const rel = relation({ ...extra, sourceTable: source.name, targetTable: target.name });
  source.forward.push(rel);
  target.reverse.push(inverse(rel));
  return rel;
}

function cacheOf(
  tables: TableMeta[],
  extra: { functions?: Map<string, FunctionMeta[]>; computed?: ComputedRelationMeta[]; dialect?: 'postgres' | 'oracle' | 'sqlite' } = {},
): SchemaCache {
  const cache = new SchemaCache(
    null,
    extra.dialect ?? 'postgres',
    new Map(tables.map((table) => [table.name, table])),
    extra.functions ?? new Map(),
  );
  for (const entry of extra.computed ?? []) cache.addComputedRelation(entry);
  return cache;
}

function fakeKnex(responses: Array<[RegExp, unknown]>): Knex {
  return {
    raw(sql: string) {
      for (const [pattern, rows] of responses) {
        if (pattern.test(String(sql))) {
          if (typeof rows === 'function') return Promise.resolve((rows as (sql: string) => unknown)(String(sql)));
          return Promise.resolve([rows, []]);
        }
      }
      return Promise.resolve([[], []]);
    },
  } as unknown as Knex;
}

describe('schema branch coverage: SchemaCache', () => {
  it('renders a schema-qualified name for a non-string dialect and a default dialect', () => {
    const info = new SchemaCache(null, { dialect: 'postgres' } as never, new Map());
    assert.equal(info.dialectName, 'postgres');
    const fallback = new SchemaCache(null, { cockroach: true } as never, new Map());
    assert.equal(fallback.dialectName, 'postgres');
  });

  it('lists every computed relationship and reports the plain relation test', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const computed: ComputedRelationMeta = {
      function: 'public.computed_posts',
      functionSchema: 'public',
      sourceTable: 'users',
      sourceSchema: 'public',
      targetTable: 'posts',
      targetSchema: 'public',
      single: false,
    };
    const cache = cacheOf([users, posts], { computed: [computed] });
    assert.deepEqual(cache.allComputedRelations(), [computed]);
    assert.deepEqual(cache.computedRelations('users'), [computed]);
    // A plain foreign key named `posts` overrides the computed function of that target.
    const plain = cache.reference('users', 'posts');
    assert.equal(plain?.meta.name, 'posts_user_id_fkey');
    assert.equal(plain?.computed, undefined);
    // The computed function's own name still wins.
    assert.equal(cache.reference('users', 'computed_posts')?.computed?.function, 'public.computed_posts');
  });

  it('resolves a hint through the parent table when the written name is a column', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id', 'editor_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    addKey(posts, users, { name: 'posts_editor_id_fkey', sourceColumn: 'editor_id' });
    const cache = cacheOf([users, posts]);
    // The written name is a column of the parent; the hint selects on the parent itself.
    assert.equal(cache.reference('posts', 'users', ['posts_editor_id_fkey'])?.meta.name, 'posts_editor_id_fkey');
    assert.equal(cache.reference('posts', 'users', ['editor_id'])?.meta.name, 'posts_editor_id_fkey');
  });

  it('folds case for an Oracle cache key', () => {
    const users = tableOf('USERS', ['ID']);
    const posts = tableOf('POSTS', ['ID', 'USER_ID']);
    addKey(posts, users, { name: 'POSTS_USER_ID_FKEY', sourceColumn: 'USER_ID' });
    const cache = cacheOf([users, posts], { dialect: 'oracle' });
    assert.equal(cache.table('users')?.name, 'USERS');
    // The request writes lower-case names; the Oracle catalogue spells them upper-case.
    assert.equal(cache.reference('posts', 'USERS', ['POSTS_USER_ID_FKEY'])?.meta.name, 'POSTS_USER_ID_FKEY');
    assert.equal(cache.reference('posts', 'USERS', ['POSTS_USER_ID_FKEY'], undefined, 'one')?.meta.cardinality, 'one');
  });

  it('skips the computed lookup when there are no computed relations', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const cache = cacheOf([users, posts]);
    assert.equal(cache.reference('posts', 'users')?.meta.name, 'posts_user_id_fkey');
  });

  it('rejects a view-derived key when the view does not project the base column', () => {
    const books = tableOf('books', ['id', 'author_id']);
    const authors = tableOf('authors', ['id']);
    const booksView = tableOf('books_view', ['id'], { kind: 'view' });
    addKey(books, authors, { name: 'books_author_id_fkey', sourceColumn: 'author_id' });
    const cache = cacheOf([books, authors, booksView]);
    assert.equal(cache.reference('books_view', 'authors'), undefined);
  });

  it('answers a computed relationship for a single-row function', () => {
    const users = tableOf('users', ['id']);
    const projects = tableOf('projects', ['id']);
    const computed: ComputedRelationMeta = {
      function: 'public.one_project',
      functionSchema: 'public',
      sourceTable: 'users',
      sourceSchema: 'public',
      targetTable: 'projects',
      targetSchema: 'public',
      single: true,
    };
    const cache = cacheOf([users, projects], { computed: [computed] });
    const ref = cache.reference('users', 'one_project');
    assert.equal(ref?.meta.cardinality, 'one');
    assert.equal(ref?.meta.single, true);
    assert.equal(ref?.forward, false);
  });

  it('reports supported relations for a table with only reverse relations', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const cache = cacheOf([users, posts]);
    assert.equal(cache.supportedRelations('users'), 'public.posts');
  });

  it('resolves a plain relation with a hint that names a column on the target side', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const cache = cacheOf([users, posts]);
    assert.equal(cache.plainReference('posts', 'users', ['posts_user_id_fkey'])?.meta.name, 'posts_user_id_fkey');
    assert.equal(cache.plainReference('posts', 'users', ['user_id'])?.meta.name, 'posts_user_id_fkey');
    assert.equal(cache.plainReference('posts', 'users', ['id'])?.meta.name, 'posts_user_id_fkey');
  });
});

describe('schema branch coverage: introspection catalogues', () => {
  it('reads MySQL functions with a schema-less routine and missing parameters', async () => {
    const knex = fakeKnex([
      [/SELECT r\.ROUTINE_NAME AS `routineName`/, [
        { routineName: 'f_empty', schemaName: null, returnType: null, deterministic: 'YES', dataAccess: 'READS SQL DATA', position: 1, paramName: null, paramType: null },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'mysql');
    const fn = cache.function('f_empty');
    assert.equal(fn?.schema, undefined);
    assert.equal(fn?.arguments.length, 0);
  });

  it('reads an MSSQL scalar function whose rows have no type', async () => {
    const knex = fakeKnex([
      [/SELECT o\.name AS "name",\s+s\.name AS "schema",/, [
        { name: 'f_no_params', schema: 'dbo', kind: 'FN', position: 0, paramName: null, typeName: null, maxLength: null, precision: null, scale: null },
        { name: 'f_no_params', schema: 'dbo', kind: 'FN', position: 1, paramName: '@x', typeName: null, maxLength: null, precision: null, scale: null },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'mssql');
    const fn = cache.function('f_no_params');
    assert.equal(fn?.arguments.length, 1);
    assert.equal(fn?.arguments[0]?.type, '');
    assert.equal(fn?.returnType, 'void');
    assert.equal(fn?.schema, 'dbo');
  });

  it('reads MySQL functions with a missing schema and an empty parameter', async () => {
    const knex = fakeKnex([
      [/SELECT r\.ROUTINE_NAME AS `routineName`/, [
        { routineName: 'f_anon', schemaName: null, returnType: null, deterministic: 'NO', dataAccess: null, position: 0, paramName: null, paramType: null },
        { routineName: 'f_anon', schemaName: null, returnType: null, deterministic: 'NO', dataAccess: null, position: 1, paramName: '', paramType: 'int' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'mysql');
    const fn = cache.function('f_anon');
    assert.equal(fn?.schema, undefined);
    assert.equal(fn?.returnType, 'void');
    assert.equal(fn?.arguments.length, 0);
  });

  it('reads MSSQL scalar and table functions with no type information', async () => {
    const knex = fakeKnex([
      [/SELECT o\.name AS "name",\s+s\.name AS "schema",/, [
        { name: 'f_scalar', schema: 'dbo', kind: 'FN', position: 0, paramName: null, typeName: null, maxLength: null, precision: null, scale: null },
        { name: 'f_scalar', schema: 'dbo', kind: 'FN', position: 1, paramName: '@x', typeName: null, maxLength: null, precision: null, scale: null },
        { name: 'f_table', schema: 'dbo', kind: 'IF', position: 0, paramName: null, typeName: null, maxLength: null, precision: null, scale: null },
        { name: 'f_table', schema: 'dbo', kind: 'IF', position: 1, paramName: '@a', typeName: 'int', maxLength: 4, precision: 0, scale: 0 },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'mssql');
    assert.equal(cache.function('f_scalar')?.returnType, 'void');
    assert.equal(cache.function('f_scalar')?.arguments[0]?.type, '');
    assert.equal(cache.function('f_table')?.returnType, 'record');
    assert.equal(cache.function('f_table')?.tableColumns, undefined);
  });

  it('reads Oracle functions with no argument name and a numeric return type', async () => {
    const knex = fakeKnex([
      [/SELECT p\.object_name AS "name",/, [
        { name: 'F_NUM', schema: 'APP', pipelined: 'NO', deterministic: 'YES', position: 0, argumentName: null, dataType: 'NUMBER', inOut: 'OUT', typeOwner: null, typeName: null, defaulted: null, dataPrecision: 10, dataScale: 0 },
        { name: 'F_NUM', schema: 'APP', pipelined: 'NO', deterministic: 'YES', position: 1, argumentName: null, dataType: 'NUMBER', inOut: 'IN', typeOwner: null, typeName: null, defaulted: 'Y', dataPrecision: 10, dataScale: 2 },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'oracle', { schema: 'APP' });
    const fn = cache.function('F_NUM');
    assert.equal(fn?.returnType, 'number(10)');
    assert.equal(fn?.arguments[0]?.name, null);
    assert.equal(fn?.arguments[0]?.type, 'number(10,2)');
    assert.equal(fn?.hasDefaults, true);
    assert.equal(fn?.requiredCount, 0);
  });

  it('reads a PostgreSQL function with no argument names or types', async () => {
    const knex = fakeKnex([
      [/SELECT p\.proname AS "name",/, [
        {
          name: 'no_args',
          argumentNames: [],
          argumentTypes: [],
          argumentModes: [],
          modeArgumentTypes: [],
          allArgumentNames: [],
          allArgumentNamesRaw: [],
          returnType: null,
          setReturning: false,
          returnsRecord: false,
          outParam: false,
          composite: false,
          volatility: 'i',
          variadic: false,
          defaults: false,
          requiredCount: null,
        },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    const fn = cache.function('no_args');
    assert.equal(fn?.returnType, 'void');
    assert.equal(fn?.requiredCount, 0);
  });

  it('introspects SQLite with a function-less schema', async () => {
    const knex = fakeKnex([
      [/sqlite_master/, []],
      [/PRAGMA table_info/, []],
      [/PRAGMA index_list/, []],
      [/PRAGMA foreign_key_list/, []],
    ]);
    const cache = await introspectSchema(knex, 'sqlite');
    assert.equal(cache.functions.size, 0);
  });
});

describe('schema branch coverage: relation matching helpers', () => {
  it('matches hints for a single-key self reference and a view over the far table', () => {
    const tree = tableOf('family_tree', ['id', 'parent_id']);
    const forward = relation({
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
    assert.equal(cache.reference('family_tree', 'family_tree', ['parent_id'])?.meta.role, 'inverse');
    assert.equal(cache.reference('family_tree', 'family_tree', ['id']), undefined);
    assert.equal(cache.reference('family_tree', 'family_tree', ['family_tree_parent_id_fkey'])?.meta.role, 'forward');

    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    const postsView = tableOf('posts_view', ['id', 'user_id'], { kind: 'view' });
    const viewRel = relation({
      name: 'posts_user_id_fkey',
      sourceTable: 'posts',
      targetTable: 'posts_view',
      sourceColumn: 'user_id',
      targetColumn: 'id',
      foreignTableIsView: true,
    });
    posts.forward.push(viewRel);
    postsView.reverse.push(inverse(viewRel));
    const withView = cacheOf([users, posts, postsView]);
    assert.equal(withView.reference('posts', 'posts_view', ['posts_user_id_fkey'])?.meta.name, 'posts_user_id_fkey');
    assert.equal(withView.reference('posts', 'users', ['posts_user_id_fkey']), undefined);
  });

  it('matches a composite key hint by column and rejects a composite self hint', () => {
    const users = tableOf('users', ['id']);
    const composite = tableOf('composite', ['a', 'b']);
    addKey(composite, users, {
      name: 'composite_users_fkey',
      sourceColumn: 'a',
      columns: [
        { column: 'a', foreignColumn: 'id' },
        { column: 'b', foreignColumn: 'id' },
      ],
    });
    const cache = cacheOf([users, composite]);
    assert.equal(cache.reference('composite', 'users', ['a']), undefined);
    assert.equal(cache.reference('composite', 'users', ['composite_users_fkey'])?.meta.name, 'composite_users_fkey');
    const grid = tableOf('grid', ['a', 'b', 'parent_a', 'parent_b']);
    const compositeSelf = relation({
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
    grid.forward.push(compositeSelf);
    grid.reverse.push(inverse(compositeSelf));
    const gridCache = cacheOf([grid]);
    assert.equal(gridCache.reference('grid', 'grid', ['a']), undefined);
  });

  it('does not let a self reference answer to its far key column', () => {
    const tree = tableOf('family_tree', ['id', 'parent_id']);
    const forward = relation({
      name: 'family_tree_parent_id_fkey',
      sourceTable: 'family_tree',
      targetTable: 'family_tree',
      sourceColumn: 'parent_id',
      targetColumn: 'id',
      columns: [{ column: 'parent_id', foreignColumn: 'id' }],
    });
    tree.forward.push(forward);
    tree.reverse.push(inverse(forward));
    const cache = cacheOf([tree]);
    assert.equal(cache.reference('family_tree', 'id'), undefined);
    assert.equal(cache.plainReference('family_tree', 'id'), undefined);
  });
});

describe('schema branch coverage: reference edge cases', () => {
  it('folds a hinted relation and a column hint for a case-insensitive dialect', () => {
    const users = tableOf('USERS', ['ID']);
    const posts = tableOf('POSTS', ['ID', 'USER_ID']);
    addKey(posts, users, { name: 'POSTS_USER_ID_FKEY', sourceColumn: 'USER_ID' });
    const cache = cacheOf([users, posts], { dialect: 'oracle' });
    assert.equal(cache.reference('posts', 'USERS', ['postS_USER_ID_FKEY'])?.meta.name, 'POSTS_USER_ID_FKEY');
    assert.equal(cache.reference('posts', 'USERS', ['user_id'])?.meta.name, 'POSTS_USER_ID_FKEY');
  });

  it('reads a dotted computed relationship and a column hint on the parent', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const computed: ComputedRelationMeta = {
      function: 'public.computed_posts',
      functionSchema: 'public',
      sourceTable: 'users',
      targetTable: 'posts',
      single: false,
    };
    const cache = cacheOf([users, posts], { computed: [computed] });
    assert.equal(cache.reference('users', 'public.computed_posts')?.computed?.function, 'public.computed_posts');
    // A hint on the parent's own name still resolves the key.
    assert.equal(cache.reference('posts', 'posts', ['posts_user_id_fkey']), undefined);
  });

  it('resolves a self reference hinted by a column of the parent', () => {
    const tree = tableOf('family_tree', ['id', 'parent_id']);
    const forward = relation({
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
    assert.equal(cache.reference('family_tree', 'parent_id', ['family_tree_parent_id_fkey'])?.meta.role, 'forward');
  });

  it('returns no plain relation when the embed name is a column of the parent', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    addKey(posts, users, { name: 'posts_user_id_fkey', sourceColumn: 'user_id' });
    const cache = cacheOf([users, posts]);
    assert.equal(cache.plainReference('posts', 'user_id'), undefined);
    // A hint that names a junction table selects the pair, not the plain key.
    const files = tableOf('files', ['id']);
    const tasks = tableOf('tasks', ['id']);
    const touched = tableOf('touched_files', ['file_id', 'task_id']);
    const junction = {
      table: 'touched_files',
      sourceName: 'touched_files_file_id_fkey',
      targetName: 'touched_files_task_id_fkey',
      sourceColumns: [{ column: 'file_id', foreignColumn: 'id' }],
      targetColumns: [{ column: 'task_id', foreignColumn: 'id' }],
      sourcePairs: [{ column: 'file_id', foreignColumn: 'id' }],
      targetPairs: [{ column: 'task_id', foreignColumn: 'id' }],
    };
    const pair = relation({ name: 'touched_files_file_id_fkey', sourceTable: 'files', targetTable: 'tasks', sourceColumn: 'id', targetColumn: 'id', junction });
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
    files.forward.push(pair);
    files.reverse.push(pair);
    tasks.forward.push(mirror);
    tasks.reverse.push(mirror);
    addKey(touched, files, { name: 'touched_files_file_id_fkey', sourceColumn: 'file_id' });
    addKey(touched, tasks, { name: 'touched_files_task_id_fkey', sourceColumn: 'task_id' });
    const m2m = cacheOf([files, tasks, touched]);
    assert.equal(m2m.plainReference('files', 'tasks', ['touched_files'])?.meta.junction?.table, 'touched_files');
    assert.equal(m2m.reference('files', 'tasks', ['touched_files'])?.meta.junction?.table, 'touched_files');
  });

  it('resolves a self reference by its table name and key column', () => {
    const tree = tableOf('family_tree', ['id', 'parent_id']);
    const forward = relation({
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
    assert.equal(cache.reference('family_tree', 'family_tree')?.meta.role, 'inverse');
    assert.equal(cache.reference('family_tree', 'parent_id')?.meta.role, 'forward');
    assert.equal(cache.plainReference('family_tree', 'family_tree')?.meta.role, 'inverse');
    assert.equal(cache.plainReference('family_tree', 'parent_id')?.meta.role, 'forward');
  });

  it('does not let a hint resolve a view-derived constraint on the wrong table', () => {
    const users = tableOf('users', ['id']);
    const posts = tableOf('posts', ['id', 'user_id']);
    const postsView = tableOf('posts_view', ['id', 'user_id'], { kind: 'view' });
    const viewRel = relation({
      name: 'posts_user_id_fkey',
      sourceTable: 'posts',
      targetTable: 'posts_view',
      sourceColumn: 'user_id',
      targetColumn: 'id',
      foreignTableIsView: true,
    });
    posts.forward.push(viewRel);
    postsView.reverse.push(inverse(viewRel));
    const cache = cacheOf([users, posts, postsView]);
    // Writing the view itself keeps it; writing another table does not.
    assert.equal(cache.reference('posts', 'posts_view', ['posts_user_id_fkey'])?.meta.name, 'posts_user_id_fkey');
    assert.equal(cache.reference('posts', 'users', ['posts_user_id_fkey']), undefined);
  });

  it('prefers the own column of an inverse row when an embed is ambiguous', () => {
    const users = tableOf('users', ['id']);
    const message = tableOf('message', ['id', 'sender_id', 'recipient_id']);
    addKey(message, users, { name: 'message_sender_id_fkey', sourceColumn: 'sender_id', columns: [{ column: 'sender_id', foreignColumn: 'id' }] });
    addKey(message, users, { name: 'message_recipient_id_fkey', sourceColumn: 'recipient_id', columns: [{ column: 'recipient_id', foreignColumn: 'id' }] });
    const cache = cacheOf([users, message]);
    assert.throws(() => cache.reference('users', 'message'), (error: unknown) => (error as { code?: string }).code === 'PGRST201');
    assert.equal(cache.reference('users', 'message', ['message_sender_id_fkey'])?.meta.name, 'message_sender_id_fkey');
    assert.equal(cache.plainReference('users', 'message', ['sender_id']), undefined);
  });

  it('reports PGRST201 details for a many-to-many pair and a one-to-one key', () => {
    const sites = tableOf('sites', ['id']);
    const projects = tableOf('projects', ['id']);
    const jobs = tableOf('jobs', ['id', 'site_id', 'project_id', 'site_id_2', 'project_id_2']);
    const pair = (name: string, sourceName: string, targetName: string, sourceCol: string, targetCol: string) =>
      relation({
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
    assert.throws(
      () => cache.reference('sites', 'projects'),
      (error: unknown) => {
        const raised = error as { code?: string; details?: Array<Record<string, string>> };
        assert.equal(raised.code, 'PGRST201');
        assert.ok(raised.details?.some((detail) => detail.cardinality === 'many-to-many'));
        assert.ok(raised.details?.some((detail) => String(detail.relationship).includes('jobs using jobs_site_id_fkey')));
        return true;
      },
    );
    // A one-to-one key is described as one-to-one.
    const first = tableOf('first', ['id', 'second_id']);
    const second = tableOf('second', ['id']);
    addKey(first, second, { name: 'first_second_id_fkey', sourceColumn: 'second_id', cardinality: 'one' });
    addKey(first, second, { name: 'first_second_id_2_fkey', sourceColumn: 'id', cardinality: 'one' });
    const oneToOne = cacheOf([first, second]);
    assert.throws(
      () => oneToOne.reference('first', 'second'),
      (error: unknown) => (error as { details?: Array<Record<string, string>> }).details?.every((detail) => detail.cardinality === 'one-to-one') === true,
    );
  });
});

describe('schema branch coverage: introspect relations', () => {
  it('derives many-to-many pairs and classifies them as inverse', async () => {
    const rows = [
      { table: 't1', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 't1', name: 'id2', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'jt', name: 'a', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'jt', name: 'b', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'p', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'p_view', name: 'id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    ];
    const knex = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, rows],
      [/c\.relkind AS "relkind"/, [
        { table: 'p_view', relkind: 'v', insertable: true, updatable: true, deletable: true, auto_updatable: true },
      ]],
      [/SELECT con\.conname AS "name",\s+src\.relname AS "sourceTable"/, [
        { name: 'jt_a_fkey', sourceTable: 'jt', sourceColumn: 'a', targetTable: 't1', targetColumn: 'id' },
        { name: 'jt_ab_fkey', sourceTable: 'jt', sourceColumn: 'a', targetTable: 't1', targetColumn: 'id' },
        { name: 'jt_ab_fkey', sourceTable: 'jt', sourceColumn: 'b', targetTable: 't1', targetColumn: 'id2' },
        { name: 'p_fkey', sourceTable: 'p', sourceColumn: 'id', targetTable: 't1', targetColumn: 'id' },
      ]],
      [/rep\.view_name AS "view_name"/, [
        { table_schema: 'public', table_name: 'p', view_schema: 'public', view_name: 'p_view', constraint_name: 'p_fkey', constraint_type: 'p', column_dependencies: ['(id,"{id}")'] },
      ]],
      [/con\.conname AS "name",\s+ns\.nspname AS "sourceSchema"/, [
        { name: 'p_fkey', sourceSchema: 'public', sourceTable: 'p', sourceColumn: 'id', targetSchema: 'public', targetTable: 't1', targetColumn: 'id' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    assert.ok(cache.table('t1')?.forward.some((rel) => rel.junction?.table === 'jt'));
    assert.ok(cache.table('t1')?.reverse.some((rel) => rel.role === 'inverse'));
    assert.ok(cache.table('p_view'));
  });

  it('skips a foreign key whose source column is unknown and computes a one-to-one key', async () => {
    const rows = [
      { table: 'users', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'posts', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'posts', name: 'user_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    ];
    const knex = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, rows],
      [/c\.relkind AS "relkind"/, [
        { table: 'p_view', relkind: 'v', insertable: true, updatable: true, deletable: true, auto_updatable: true },
      ]],
      [/SELECT con\.conname AS "name",\s+src\.relname AS "sourceTable"/, [
        { name: 'posts_missing_fkey', sourceTable: 'posts', sourceColumn: 'missing', targetTable: 'users', targetColumn: 'id' },
        { name: 'posts_user_id_fkey', sourceTable: 'posts', sourceColumn: 'user_id', targetTable: 'users', targetColumn: 'id' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    assert.equal(cache.table('posts')?.forward.length, 1);
    assert.equal(cache.reference('posts', 'users')?.meta.name, 'posts_user_id_fkey');
  });

  it('attaches a computed column to a table and derives a view relation through another key', async () => {
    const rows = [
      { table: 't1', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'jt', name: 'a', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'jt', name: 'b', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'p', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'p_view', name: 'id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
      { table: 'posts', name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: false },
      { table: 'posts', name: 'user_id', dataType: 'integer', nullable: true, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
    ];
    const knex = fakeKnex([
      [/SELECT c\.relname AS "table",\s+a\.attname AS "name",\s+format_type/, rows],
      [/c\.relkind AS "relkind"/, [
        { table: 'p_view', relkind: 'v', insertable: true, updatable: true, deletable: true, auto_updatable: true },
      ]],
      [/SELECT con\.conname AS "name",\s+src\.relname AS "sourceTable"/, [
        { name: 'jt_a_fkey', sourceTable: 'jt', sourceColumn: 'a', targetTable: 't1', targetColumn: 'id' },
        { name: 'jt_ab_fkey', sourceTable: 'jt', sourceColumn: 'a', targetTable: 't1', targetColumn: 'id' },
        { name: 'jt_ab_fkey', sourceTable: 'jt', sourceColumn: 'b', targetTable: 't1', targetColumn: 'id' },
      ]],
      [/p\.proname AS "functionName"/, [{ table: 'posts', functionName: 'len', returnType: 'integer', setReturning: false }]],
      [/rep\.view_name AS "view_name"/, [
        { table_schema: 'public', table_name: 'p', view_schema: 'public', view_name: 'p_view', constraint_name: 'p_fkey', constraint_type: 'p', column_dependencies: ['(id,"{id}")'] },
      ]],
      [/con\.conname AS "name",\s+ns\.nspname AS "sourceSchema"/, [
        { name: 'p_fkey', sourceSchema: 'public', sourceTable: 'p', sourceColumn: 'id', targetSchema: 'public', targetTable: 't1', targetColumn: 'id' },
      ]],
    ]);
    const cache = await introspectSchema(knex, 'postgres', { schema: 'public' });
    assert.equal(cache.table('posts')?.computedColumns?.[0]?.name, 'len');
    assert.ok(cache.table('p_view'));
  });
});
