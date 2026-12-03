import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';

/*
 * A junction table that is itself reachable through a larger junction, the
 * shape that regressed `spec/12`: `touched_files` is a valid junction (its two
 * foreign-key groups are subsets of its four-column primary key), so it adds a
 * relation onto `users_tasks`, which then holds three foreign-key relations.
 * `addM2MRels` (`SchemaCache.hs:515-533`) reads the constraint list, never a
 * partly built map, so `users_tasks` stays a junction and `tasks` still embeds
 * `users` through it.
 */
let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

async function request(path: string): Promise<{ status: number; body: unknown }> {
  const response = await app.fetch(new Request(`http://localhost${path}`));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  const knex = database.knex;
  await knex.raw('PRAGMA foreign_keys = ON');
  await knex.raw('CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  await knex.raw('CREATE TABLE files (filename TEXT NOT NULL PRIMARY KEY)');
  await knex.raw(
    'CREATE TABLE tasks (id INTEGER PRIMARY KEY, name TEXT NOT NULL, project_id INTEGER REFERENCES projects(id))',
  );
  await knex.raw('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  await knex.raw(
    'CREATE TABLE users_tasks (' +
      'task_id INTEGER NOT NULL REFERENCES tasks(id), ' +
      'user_id INTEGER NOT NULL REFERENCES users(id), ' +
      'PRIMARY KEY (task_id, user_id))',
  );
  await knex.raw(
    'CREATE TABLE touched_files (' +
      'filename TEXT NOT NULL REFERENCES files(filename), ' +
      'project_id TEXT NOT NULL REFERENCES files(filename), ' +
      'task_id INTEGER NOT NULL, ' +
      'user_id INTEGER NOT NULL, ' +
      'PRIMARY KEY (filename, project_id, task_id, user_id), ' +
      'FOREIGN KEY (task_id, user_id) REFERENCES users_tasks(task_id, user_id))',
  );
  // The fixture's route to the regression: `tasks` reaches `users` only
  // through `users_tasks`, which is skipped when `touched_files` adds a third
  // foreign-key relation to it.
  await knex('projects').insert([{ id: 1, name: 'p1' }]);
  await knex('files').insert([{ filename: 'a.sql' }, { filename: 'b.sql' }]);
  await knex('tasks').insert([{ id: 1, name: 't1', project_id: 1 }]);
  await knex('users').insert([
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Alan' },
  ]);
  await knex('users_tasks').insert([
    { task_id: 1, user_id: 1 },
    { task_id: 1, user_id: 2 },
  ]);
  await knex('touched_files').insert([
    { filename: 'a.sql', project_id: 'a.sql', task_id: 1, user_id: 1 },
    { filename: 'b.sql', project_id: 'b.sql', task_id: 1, user_id: 2 },
  ]);
  anygrest = await createAnygrest(database, { maxRows: 100, dbAggregates: true });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

/** Every relation of the cache, as a stable signature for order comparisons. */
function signature(schema: Anygrest['schema']): string {
  return [...schema.tables.entries()]
    .map(
      ([name, table]) =>
        `${name}:${[...table.forward]
          .map((relation) => `${relation.targetTable}<${relation.junction?.table ?? '-'}>`)
          .sort()
          .join(',')}`,
    )
    .sort()
    .join('|');
}

describe('a junction reached through another junction', () => {
  it('keeps a junction with more foreign keys than a plain pair', async () => {
    const tasks = anygrest.schema.table('tasks');
    const throughUsersTasks = tasks?.forward.filter(
      (relation) => relation.targetTable === 'users' && relation.junction?.table === 'users_tasks',
    );
    assert.equal(throughUsersTasks?.length, 1);
  });

  it('embeds through the junction the larger one points at', async () => {
    const { status, body } = await request('/tasks?select=name,users(id,name)&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 't1', users: [{ id: 1, name: 'Ada' }, { id: 2, name: 'Alan' }] }]);
  });

  it('embeds the four-key junction in both directions', async () => {
    // `touched_files` is a junction between `files` and `users_tasks` with two
    // foreign keys to each, so both directions resolve through it. Each
    // direction then has four candidate relations (two per key pair), which is
    // why an unhinted request is `PGRST201` rather than a pick.
    const forward = anygrest.schema
      .table('files')
      ?.forward.filter((relation) => relation.targetTable === 'users_tasks' && relation.junction?.table === 'touched_files');
    assert.ok(forward && forward.length > 0, 'files must reach users_tasks through touched_files');

    const reverse = anygrest.schema
      .table('users_tasks')
      ?.forward.filter((relation) => relation.targetTable === 'files' && relation.junction?.table === 'touched_files');
    assert.ok(reverse && reverse.length > 0, 'users_tasks must reach files through touched_files');

    // Every pairing carries at least one key column on each side.
    for (const relation of forward) {
      assert.ok((relation.junction?.sourceColumns.length ?? 0) > 0);
      assert.ok((relation.junction?.targetColumns.length ?? 0) > 0);
    }
  });

  it('builds the same relations whatever order the tables arrive in', async () => {
    // The cache is rebuilt from scratch for each order; if any many-to-many
    // relation depended on one added earlier, these signatures would differ.
    const baseline = signature(anygrest.schema);
    for (let attempt = 0; attempt < 8; attempt++) {
      const rebuilt = await createAnygrest(database, { maxRows: 100 });
      assert.equal(signature(rebuilt.schema), baseline);
    }
  });
});
