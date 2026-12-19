import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';

/*
 * A junction table whose key is exactly the columns of two foreign keys is a
 * many-to-many relation in PostgREST (`SchemaCache.hs` `addM2MRels`): the two
 * tables embed each other through the intermediate table, and every row of it
 * is a pairing.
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
  await knex.raw('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
  await knex.raw('CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
  await knex.raw(
    'CREATE TABLE users_projects (' +
      'user_id INTEGER NOT NULL REFERENCES users(id), ' +
      'project_id INTEGER NOT NULL REFERENCES projects(id), ' +
      'PRIMARY KEY (user_id, project_id))',
  );
  await knex('users').insert([{ name: 'Ada' }, { name: 'Alan' }, { name: 'Grace' }]);
  await knex('projects').insert([{ name: 'Engines' }, { name: 'Machines' }]);
  await knex('users_projects').insert([
    { user_id: 1, project_id: 1 },
    { user_id: 1, project_id: 2 },
    { user_id: 2, project_id: 2 },
  ]);
  anygrest = await createAnygrest(database, { maxRows: 100, dbAggregates: true, clientErrorVerbosity: 'verbose' });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('many-to-many relations', () => {
  it('infers both directions from the junction table', () => {
    const users = anygrest.schema.table('users');
    const forward = users?.forward.find((relation) => relation.targetTable === 'projects');
    assert.ok(forward);
    assert.equal(forward.junction?.table, 'users_projects');
    // The pair is listed from both directions of the junction, and every row
    // names its source table even when it also mirrors the other side.
    assert.equal(users?.reverse.some((relation) => relation.sourceTable === 'projects'), true);
  });

  it('embeds the related rows of each parent', async () => {
    const { status, body } = await request('/users?select=id,projects(name)&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, projects: [{ name: 'Engines' }, { name: 'Machines' }] },
      { id: 2, projects: [{ name: 'Machines' }] },
      { id: 3, projects: [] },
    ]);
  });

  it('embeds the pair in the reverse direction', async () => {
    const { status, body } = await request('/projects?select=name,users(name)&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Engines', users: [{ name: 'Ada' }] },
      { name: 'Machines', users: [{ name: 'Ada' }, { name: 'Alan' }] },
    ]);
  });

  it('counts the pairings of each parent', async () => {
    const forward = await request('/users?select=id,projects(count)&order=id.asc');
    assert.deepEqual(forward.body, [
      { id: 1, projects: [{ count: 2 }] },
      { id: 2, projects: [{ count: 1 }] },
      { id: 3, projects: [{ count: 0 }] },
    ]);

    const reverse = await request('/projects?select=name,users(count)&order=id.asc');
    assert.deepEqual(reverse.body, [
      { name: 'Engines', users: [{ count: 1 }] },
      { name: 'Machines', users: [{ count: 2 }] },
    ]);
  });

  it('filters the related rows and drops the parents they leave empty', async () => {
    const filtered = await request('/users?select=id,projects(name)&projects.name=eq.Engines&order=id.asc');
    assert.deepEqual(filtered.body, [
      { id: 1, projects: [{ name: 'Engines' }] },
      { id: 2, projects: [] },
      { id: 3, projects: [] },
    ]);

    const inner = await request('/users?select=id,projects!inner(name)&projects.name=eq.Engines');
    assert.deepEqual(inner.body, [{ id: 1, projects: [{ name: 'Engines' }] }]);
  });

  it('embeds the junction table itself when it is named', async () => {
    const { body } = await request('/projects?select=name,users_projects(project_id)&order=id.asc');
    assert.deepEqual(body, [
      { name: 'Engines', users_projects: [{ project_id: 1 }] },
      { name: 'Machines', users_projects: [{ project_id: 2 }, { project_id: 2 }] },
    ]);
  });

  it('sends no hint for an embed nothing is close to', async () => {
    const { status, body } = await request('/users?select=id,nope(id)');
    assert.equal(status, 400);
    const error = body as { code: string; hint: string | null };
    assert.equal(error.code, 'PGRST200');
    // `noRelBetweenHint` answers `Nothing` when no name reaches the fuzzy
    // threshold (`Error.hs:324-337`), so the hint is null rather than a list.
    assert.equal(error.hint, null);
  });
});

describe('embedding controls', () => {
  it('orders the embedded rows, not the parent rows', async () => {
    const { status, body } = await request('/users?select=id,projects(name)&projects.order=name.desc&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, projects: [{ name: 'Machines' }, { name: 'Engines' }] },
      { id: 2, projects: [{ name: 'Machines' }] },
      { id: 3, projects: [] },
    ]);
  });

  it('rejects a control that names the root table', async () => {
    // PostgREST resolves a control against the read plan's *children*
    // (`Plan.hs` `updateNode`), so `users.order` on `/users` names no embed:
    // `PGRST108`, never a root order.
    const { status, body } = await request('/users?select=id&users.order=id.desc');
    assert.equal(status, 400);
    const error = body as { code: string; message: string; hint: string };
    assert.equal(error.code, 'PGRST108');
    assert.equal(error.message, "'users' is not an embedded resource in this request");
    assert.match(error.hint, /^Verify that 'users' is included in the 'select' query parameter\./);
  });

  it('quotes the requested name of an aliased embed', async () => {
    // `the_tasks` is an alias of `projects` in this select; the error names the
    // embed the request wrote, not the table it resolves to.
    const aliased = await request('/users?select=id,the_tasks:projects(name)&the_tasks.limit=1');
    assert.equal(aliased.status, 200);
    assert.deepEqual(
      (aliased.body as Array<{ the_tasks: Array<{ name: string }> }>).map((row) => row.the_tasks.length),
      [1, 1, 0],
    );

    const ordered = await request(
      '/users?select=id,the_tasks:projects(name)&the_tasks.order=name.desc&the_tasks.limit=1&order=id.asc',
    );
    assert.equal(ordered.status, 200);
    assert.deepEqual(
      (ordered.body as Array<{ the_tasks: Array<{ name: string }> }>).map((row) => row.the_tasks),
      [[{ name: 'Machines' }], [{ name: 'Machines' }], []],
    );

    const absent = await request('/users?select=id&the_tasks.order=name');
    assert.equal(absent.status, 400);
    assert.equal(
      (absent.body as { message: string }).message,
      "'the_tasks' is not an embedded resource in this request",
    );
  });

  it('routes a logically combined embed filter to the embed', async () => {
    const { status, body } = await request(
      '/users?select=id,projects(name)&or=(projects.name.eq.Engines,projects.name.eq.Machines)&order=id.asc',
    );
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, projects: [{ name: 'Engines' }, { name: 'Machines' }] },
      { id: 2, projects: [{ name: 'Machines' }] },
      { id: 3, projects: [] },
    ]);

    // The same combination over an alias keeps the rows the terms select.
    const aliased = await request(
      '/users?select=id,my_projects:projects(name)&or=(my_projects.name.eq.Engines,my_projects.name.eq.Machines)&order=id.asc',
    );
    assert.equal(aliased.status, 200);
    assert.deepEqual(aliased.body, [
      { id: 1, my_projects: [{ name: 'Engines' }, { name: 'Machines' }] },
      { id: 2, my_projects: [{ name: 'Machines' }] },
      { id: 3, my_projects: [] },
    ]);
  });

  it('rejects a control naming a table that is not embedded', async () => {
    const { status, body } = await request('/users?select=id&projects.order=name');
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST108');
  });

  it('still validates the other filters of a request with an embedded order', async () => {
    // An `<embed>.order` control must not exempt the rest of the request from
    // planning: the embed's own order column and every sibling filter are
    // still checked against the schema cache.
    const ordered = await request('/users?select=id,projects(id,name)&projects.order=name.desc&order=id.asc');
    assert.equal(ordered.status, 200);

    const unknownColumn = await request('/users?select=id,projects(id,name)&projects.order=name.desc&nickname=eq.x');
    assert.equal(unknownColumn.status, 400);
    assert.equal((unknownColumn.body as { code: string }).code, 'PGRST204');

    const unknownOrder = await request('/users?select=id,projects(id,name)&projects.order=nickname.desc');
    assert.equal(unknownOrder.status, 400);
    assert.equal((unknownOrder.body as { code: string }).code, 'PGRST204');
  });

  it('rejects a filter naming a nested resource that is not embedded', async () => {
    // `not_a_relation` is not embedded, and PostgREST refuses the request
    // rather than dropping the condition (QuerySpec.hs:630-638).
    const { status, body } = await request(
      '/users?select=id,projects(id,users(name))&projects.not_a_relation.name=like.Design*',
    );
    assert.equal(status, 400);
    const error = body as { code: string; message: string; hint: string };
    assert.equal(error.code, 'PGRST108');
    assert.equal(error.message, "'not_a_relation' is not an embedded resource in this request");
    assert.equal(error.hint, "Verify that 'not_a_relation' is included in the 'select' query parameter.");

    // A path through an embed the select does not have stops there: the
    // resource named is the first node missing from the select, not the leaf
    // (`updateNode` descends one node per step, Plan.hs:1083-1086).
    const missingParent = await request(
      '/users?select=id,projects(id)&projects.users.not_a_relation.id=eq.1',
    );
    assert.equal(missingParent.status, 400);
    assert.equal(
      (missingParent.body as { message: string }).message,
      "'users' is not an embedded resource in this request",
    );
    const nested = await request(
      '/users?select=id,projects(id,users(name))&projects.users.not_a_relation.id=eq.1',
    );
    assert.equal(nested.status, 400);
    assert.equal(
      (nested.body as { message: string }).message,
      "'not_a_relation' is not an embedded resource in this request",
    );

    // A nested resource the select does embed keeps its filter.
    const embedded = await request('/users?select=id,projects(id,name)&projects.name=eq.Engines&order=id.asc');
    assert.equal(embedded.status, 200);
    assert.deepEqual(embedded.body, [
      { id: 1, projects: [{ id: 1, name: 'Engines' }] },
      { id: 2, projects: [] },
      { id: 3, projects: [] },
    ]);
  });
});

/*
 * A junction with composite foreign keys, the shape PostgREST's query spec uses
 * for `files` ↔ `users_tasks` through `touched_files` (`QuerySpec.hs:790-820`):
 * the pairing is only identified by both columns of each key, so the join has
 * to use the whole pair. The junction's key also covers more than the two
 * foreign keys, which `addM2MRels` still accepts (`S.isSubsetOf`).
 */
describe('many-to-many over composite foreign keys', () => {
  let composite: Anygrest;
  let compositeApp: AnygrestApp;
  let compositeDatabase: Database;

  async function fetch(path: string): Promise<{ status: number; body: unknown }> {
    const response = await compositeApp.fetch(new Request(`http://localhost${path}`));
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  before(async () => {
    compositeDatabase = { knex: createSqliteKnex(), dialect: 'sqlite' };
    const knex = compositeDatabase.knex;
    await knex.raw('PRAGMA foreign_keys = ON');
    await knex.raw('CREATE TABLE tasks (user_id INTEGER NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (user_id, id))');
    await knex.raw('CREATE TABLE files (project_id INTEGER NOT NULL, filename TEXT NOT NULL, PRIMARY KEY (project_id, filename))');
    await knex.raw(
      'CREATE TABLE touched_files (' +
        'user_id INTEGER NOT NULL, task_id INTEGER NOT NULL, ' +
        'project_id INTEGER NOT NULL, filename TEXT NOT NULL, ' +
        'PRIMARY KEY (user_id, task_id, project_id, filename), ' +
        'FOREIGN KEY (user_id, task_id) REFERENCES tasks(user_id, id), ' +
        'FOREIGN KEY (project_id, filename) REFERENCES files(project_id, filename))',
    );
    await knex('tasks').insert([
      { user_id: 1, id: 1 },
      { user_id: 1, id: 2 },
    ]);
    await knex('files').insert([
      { project_id: 1, filename: 'autoexec.bat' },
      { project_id: 1, filename: 'command.com' },
      { project_id: 2, filename: 'README.md' },
      { project_id: 2, filename: 'marketing.key' },
    ]);
    await knex('touched_files').insert([
      { user_id: 1, task_id: 1, project_id: 1, filename: 'autoexec.bat' },
      { user_id: 1, task_id: 1, project_id: 1, filename: 'command.com' },
      { user_id: 1, task_id: 1, project_id: 2, filename: 'README.md' },
      { user_id: 1, task_id: 2, project_id: 2, filename: 'marketing.key' },
    ]);
    composite = await createAnygrest(compositeDatabase, { maxRows: 100 });
    compositeApp = composite.app;
  });

  after(async () => {
    await compositeDatabase.knex.destroy();
  });

  it('infers the pair for a junction keyed by more than its foreign keys', () => {
    const files = composite.schema.table('files');
    const pair = files?.forward.find((relation) => relation.targetTable === 'tasks');
    assert.ok(pair);
    assert.equal(pair.junction?.table, 'touched_files');
    // The whole join condition, source side first: both columns of each key.
    assert.deepEqual(pair.junction?.sourcePairs, [
      { column: 'project_id', foreignColumn: 'project_id' },
      { column: 'filename', foreignColumn: 'filename' },
    ]);
    assert.deepEqual(pair.junction?.targetPairs, [
      { column: 'user_id', foreignColumn: 'user_id' },
      { column: 'task_id', foreignColumn: 'id' },
    ]);
  });

  it('embeds the related rows on every column of the pair', async () => {
    const { status, body } = await fetch(
      '/tasks?user_id=eq.1&id=eq.1&select=user_id,id,files(filename)&files.order=filename',
    );
    assert.equal(status, 200);
    // Only the pairings of task 1: `project_id` alone would have pulled in
    // `marketing.key` of task 2 (same project, different task).
    assert.deepEqual(body, [
      { user_id: 1, id: 1, files: [{ filename: 'README.md' }, { filename: 'autoexec.bat' }, { filename: 'command.com' }] },
    ]);
  });

  it('embeds the pair named by the junction table', async () => {
    const explicit = await fetch(
      '/tasks?user_id=eq.1&id=eq.1&select=user_id,id,files!touched_files(filename)&files.order=filename',
    );
    const implicit = await fetch('/tasks?user_id=eq.1&id=eq.1&select=user_id,id,files(filename)&files.order=filename');
    assert.equal(explicit.status, 200);
    assert.deepEqual(explicit.body, implicit.body);
  });

  it('embeds the pair in the reverse direction', async () => {
    const { status, body } = await fetch(
      '/files?project_id=eq.2&select=project_id,filename,tasks(user_id,id)&order=filename',
    );
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { project_id: 2, filename: 'README.md', tasks: [{ user_id: 1, id: 1 }] },
      { project_id: 2, filename: 'marketing.key', tasks: [{ user_id: 1, id: 2 }] },
    ]);
  });
});
