import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';

/*
 * A logic group is named by the last step of its key and attaches to the embed
 * its `EmbedPath` reaches (`QueryParams.hs:165` `endingIn`, `:893-899`
 * `pLogicPath`; `Plan.hs:1080-1097` `updateNode` applies the tree only once the
 * whole path is walked). The fixture below makes the two readings differ: the
 * `children` rows and the `gChildren` rows are numbered so that filtering one by
 * `id` selects different parents than filtering the other.
 *
 *   entities 1 -> children 1 (grandchildren 1, 2), children 2 (grandchild 3)
 *   entities 2 -> children 3 (grandchild 4)
 *   entities 3 -> no children
 *
 * `children.gChildren.or=(id.eq.1,id.eq.2)` reaches grandchildren 1 and 2, so
 * entity 1 keeps children 1 and 2 and entity 2 its child (whose grandchildren
 * are filtered out). Attaching the group to `children` instead would filter the
 * *children* by id 1 and 2, which keeps child 2's grandchild 3 and drops child 3.
 */
let database: Database;
let anygrest: Anygrest;
let app: AnygrestApp;

async function request(path: string): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await app.fetch(new Request(`http://localhost${path}`));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await database.knex.schema.createTable('entities', (table) => {
    table.integer('id').primary();
  });
  await database.knex.schema.createTable('child_entities', (table) => {
    table.integer('id').primary();
    table.integer('parent_id').references('id').inTable('entities');
  });
  await database.knex.schema.createTable('grandchild_entities', (table) => {
    table.integer('id').primary();
    table.integer('parent_id').references('id').inTable('child_entities');
  });
  await database.knex('entities').insert([{ id: 1 }, { id: 2 }, { id: 3 }]);
  await database.knex('child_entities').insert([
    { id: 1, parent_id: 1 },
    { id: 2, parent_id: 1 },
    { id: 3, parent_id: 2 },
  ]);
  await database.knex('grandchild_entities').insert([
    { id: 1, parent_id: 1 },
    { id: 2, parent_id: 1 },
    { id: 3, parent_id: 2 },
    { id: 4, parent_id: 3 },
  ]);
  anygrest = await createAnygrest(database, { maxRows: 100, clientErrorVerbosity: 'verbose' });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('embedded logic groups', () => {
  it('attaches a group to the innermost embed its path names', async () => {
    const { status, body } = await request(
      '/entities?select=id,children:child_entities(id,gChildren:grandchild_entities(id))' +
        '&children.and=(id.in.(1,2,3))&children.gChildren.or=(id.eq.1,id.eq.2)&order=id.asc',
    );
    assert.equal(status, 200);
    assert.deepEqual(body, [
      {
        id: 1,
        children: [
          { id: 1, gChildren: [{ id: 1 }, { id: 2 }] },
          { id: 2, gChildren: [] },
        ],
      },
      { id: 2, children: [{ id: 3, gChildren: [] }] },
      { id: 3, children: [] },
    ]);
  });

  it('does not attach the group to the embed that holds the path', async () => {
    // The plausible-but-wrong reading: `children` filtered by `id IN (1,2)`.
    // It keeps child 1 and 2 and drops child 3, so entity 2 would lose its
    // child and child 2 would keep grandchild 3 — neither is in the body above.
    const { body } = await request(
      '/entities?select=id,children:child_entities(id,gChildren:grandchild_entities(id))' +
        '&children.gChildren.or=(id.eq.1,id.eq.2)&order=id.asc',
    );
    const rows = body as Array<{ id: number; children: Array<{ id: number; gChildren: unknown[] }> }>;
    assert.deepEqual(
      rows.map((row) => [row.id, row.children.map((child) => [child.id, child.gChildren.length])]),
      [
        [1, [[1, 2], [2, 0]]],
        [2, [[3, 0]]],
        [3, []],
      ],
    );
  });

  it('filters the outer embed when the group names it', async () => {
    const { body } = await request(
      '/entities?select=id,children:child_entities(id)&children.or=(id.eq.1,id.eq.2)&order=id.asc',
    );
    assert.deepEqual(body, [
      { id: 1, children: [{ id: 1 }, { id: 2 }] },
      { id: 2, children: [] },
      { id: 3, children: [] },
    ]);
  });

  it('keeps a nested group negated and outside the outer embed', async () => {
    const { body } = await request(
      '/entities?select=id,children:child_entities(id,gChildren:grandchild_entities(id))' +
        '&children.gChildren.not.or=(id.eq.1,id.eq.2)&order=id.asc',
    );
    assert.deepEqual(body, [
      {
        id: 1,
        children: [
          { id: 1, gChildren: [] },
          { id: 2, gChildren: [{ id: 3 }] },
        ],
      },
      { id: 2, children: [{ id: 3, gChildren: [{ id: 4 }] }] },
      { id: 3, children: [] },
    ]);
  });

  it('answers PGRST108 for a path step that is not embedded', async () => {
    const { status, body } = await request(
      '/entities?select=id,children:child_entities(id)&children.nope.or=(id.eq.1)',
    );
    assert.equal(status, 400);
    assert.equal((body as { code: string }).code, 'PGRST108');
    assert.equal(
      (body as { message: string }).message,
      "'children.nope' is not an embedded resource in this request",
    );
  });

  it('applies a nested control key to the embed it names', async () => {
    const { status, body } = await request(
      '/entities?select=id,children:child_entities(id,gChildren:grandchild_entities(id))' +
        '&children.gChildren.id=in.(1,4)&order=id.asc',
    );
    assert.equal(status, 200);
    assert.deepEqual(body, [
      {
        id: 1,
        children: [
          { id: 1, gChildren: [{ id: 1 }] },
          { id: 2, gChildren: [] },
        ],
      },
      { id: 2, children: [{ id: 3, gChildren: [{ id: 4 }] }] },
      { id: 3, children: [] },
    ]);
  });

  it('warns with 299 when a control names an aliased embed by its table', async () => {
    const allowed = await request('/entities?select=id,my_children:child_entities(id)&child_entities.id=eq.1');
    assert.equal(allowed.status, 200);
    const warning = allowed.headers.get('warning');
    assert.ok(warning, 'a legacy target name must carry a Warning header');
    // `postgrest.cabal` declares one version component, so `prettyVersion` tags
    // it a pre-release (`Version.hs`) and `App.hs:294` drops the spaces.
    assert.match(warning, /^299 PostgRESTv17\(pre-release\) "/);
    assert.match(warning, /Update `child_entities` to `my_children`/);
    // The embed is filtered, so only entity 1 keeps a child.
    assert.deepEqual(allowed.body, [
      { id: 1, my_children: [{ id: 1 }] },
      { id: 2, my_children: [] },
      { id: 3, my_children: [] },
    ]);

    // No alias, no warning.
    const plain = await request('/entities?select=id,child_entities(id)&child_entities.id=eq.1');
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get('warning'), null);
  });

  it('refuses a legacy target name when url-use-legacy-target-names is off', async () => {
    const strict = await createAnygrest(database, { maxRows: 100, urlUseLegacyTargetNames: false, clientErrorVerbosity: 'verbose' });
    const response = await strict.app.fetch(new Request(
      'http://localhost/entities?select=id,my_children:child_entities(id)&child_entities.id=eq.1',
    ));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      code: 'PGRST108',
      details: 'Target names are not allowed in filters if they have an alias',
      hint: "Change 'child_entities' to 'my_children' in filters, orders or limits.",
      message: "'child_entities' is not an embedded resource in this request",
    });
    await strict.close();
  });
});
