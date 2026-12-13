/**
 * An embed named after the column the foreign key is built on.
 *
 * `Test.Hspec.PostgREST` "works when using column as target" embeds a one-to-one
 * relation with the *column* rather than the related table: with
 * `capital(id, name, country_id)` and `capital_country_id_fkey (country_id) →
 * country(id)`, all of these name the same relation (`QuerySpec.hs:895-905`)
 *
 *     /capital?select=name,country_id(name)
 *     /capital?select=name,capital_country_id_fkey(name)
 *     /country?select=name,capital_country_id_fkey(name)
 *
 * PostgREST resolves an embed by table name, then by the foreign key constraint
 * name, then by the key column (`SchemaCache.hs` `findRel`; `Plan.hs:643-650`),
 * so the name that reaches the read plan is often the key column — which is
 * not a table and must not be looked up as one.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';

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
  await knex.raw('CREATE TABLE country (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
  await knex.raw(
    'CREATE TABLE capital (' +
      'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
      'name TEXT NOT NULL, ' +
      'country_id INTEGER NOT NULL REFERENCES country(id))',
  );
  await knex('country').insert([{ name: 'Afghanistan' }, { name: 'Algeria' }]);
  await knex('capital').insert([
    { name: 'Kabul', country_id: 1 },
    { name: 'Algiers', country_id: 2 },
  ]);
  anygrest = await createAnygrest(database, { maxRows: 100 });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('embedding a relation by its key column', () => {
  /** The constraint name the engine reports (`RelationMeta.name`). */
  const constraint = () => anygrest.schema.table('capital')!.forward[0]!.name;

  it('embeds through the column the foreign key is built on', async () => {
    const { status, body } = await request('/capital?select=name,country_id(name)&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Kabul', country_id: { name: 'Afghanistan' } },
      { name: 'Algiers', country_id: { name: 'Algeria' } },
    ]);
  });

  it('embeds a many-to-one relation named after its constraint', async () => {
    const name = constraint();
    const { status, body } = await request(`/capital?select=name,${name}(name)&order=id.asc`);
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Kabul', [name]: { name: 'Afghanistan' } },
      { name: 'Algiers', [name]: { name: 'Algeria' } },
    ]);
  });

  it('embeds the reverse relation named after its constraint', async () => {
    const name = constraint();
    const { status, body } = await request(`/country?select=name,${name}(name)&order=id.asc`);
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Afghanistan', [name]: [{ name: 'Kabul' }] },
      { name: 'Algeria', [name]: [{ name: 'Algiers' }] },
    ]);
  });

  it('embeds the reverse relation named after the key column it points at', async () => {
    // `id` is the column of `country` that `capital.country_id` points at. The
    // cardinality is the engine's: SQLite cannot see that the key column is
    // unique, so the embed is an array there and an object on PostgreSQL.
    const { status, body } = await request('/country?select=name,id(name)&order=id.asc');
    assert.equal(status, 200);
    const [first, second] = body as Array<{ name: string; id: unknown }>;
    const names = (value: unknown): string[] =>
      (Array.isArray(value) ? value : [value]).map((row) => (row as { name: string }).name);
    assert.equal(first?.name, 'Afghanistan');
    assert.deepEqual(names(first?.id), ['Kabul']);
    assert.equal(second?.name, 'Algeria');
    assert.deepEqual(names(second?.id), ['Algiers']);
  });

  it('keeps an own column that no relation of this side names a column when it is filtered', async () => {
    // `capital` holds `country_id`, not `id`, so `id` in the logic tree is a
    // plain column of `capital` (`Plan.hs:643-650`). A key name it does hold
    // stays the relation it names, which the test below covers.
    const { status, body } = await request('/capital?select=name&country_id=eq.1&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Kabul' }]);
  });

  it('keeps embedding a relation when its key column is filtered, not selected', async () => {
    // Reaching the relation `country` through `id` is what
    // `?select=name,id(name)` does, whether `id` is selected or filtered
    // (`Plan.hs:683-694` `matchFKSingleCol`).
    const { status, body } = await request('/country?select=name&id=eq.1&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ name: 'Afghanistan' }]);
  });

  it('still embeds by the table name', async () => {
    const { status, body } = await request('/country?select=name,capital(name)&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Afghanistan', capital: [{ name: 'Kabul' }] },
      { name: 'Algeria', capital: [{ name: 'Algiers' }] },
    ]);
  });

  it('answers a name that is neither a relation nor a column with PGRST200', async () => {
    const { status, body } = await request('/capital?select=name,nope(name)');
    assert.equal(status, 400);
    const error = body as { code: string; message: string };
    assert.equal(error.code, 'PGRST200');
    assert.match(error.message, /Could not find a relationship between 'capital' and 'nope'/);
  });
});
