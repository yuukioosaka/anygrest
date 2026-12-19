import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { missingRelationHint } from '../src/sql/read.ts';

/*
 * Composite foreign keys and junction tables keyed by more than their two
 * foreign keys, the shapes the partitioned-table suite exercises: a foreign key
 * over several column pairs is one relation (`SchemaCache.hs`
 * `allM2OandO2ORels`), and a junction table is a pairing when its foreign keys
 * cover a subset of its primary key, not exactly its primary key (`addM2MRels`
 * `S.isSubsetOf`).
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
  await knex.raw(
    'CREATE TABLE models (name TEXT NOT NULL, year INTEGER NOT NULL, brand TEXT, PRIMARY KEY (name, year))',
  );
  await knex.raw('CREATE TABLE dealers (name TEXT NOT NULL, city TEXT NOT NULL, PRIMARY KEY (name, city))');
  await knex.raw(
    'CREATE TABLE sales (' +
      'id INTEGER PRIMARY KEY, ' +
      'model_name TEXT NOT NULL, model_year INTEGER NOT NULL, ' +
      'dealer_name TEXT NOT NULL, dealer_city TEXT NOT NULL, ' +
      'quantity INTEGER NOT NULL, ' +
      'FOREIGN KEY (model_name, model_year) REFERENCES models(name, year), ' +
      'FOREIGN KEY (dealer_name, dealer_city) REFERENCES dealers(name, city))',
  );
  /*
   * The junction's primary key holds its two foreign keys plus the quantity, so
   * neither foreign key alone identifies a row: the pair is a many-to-many
   * relation all the same.
   */
  await knex.raw(
    'CREATE TABLE model_dealers (' +
      'model_name TEXT NOT NULL, model_year INTEGER NOT NULL, ' +
      'dealer_name TEXT NOT NULL, dealer_city TEXT NOT NULL, ' +
      'quantity INTEGER NOT NULL DEFAULT 1, ' +
      'PRIMARY KEY (model_name, model_year, dealer_name, dealer_city, quantity), ' +
      'FOREIGN KEY (model_name, model_year) REFERENCES models(name, year), ' +
      'FOREIGN KEY (dealer_name, dealer_city) REFERENCES dealers(name, city))',
  );
  await knex('models').insert([
    { name: 'DeLorean', year: 1982, brand: 'DMC' },
    { name: 'Murcielago', year: 2001, brand: 'Lamborghini' },
  ]);
  await knex('dealers').insert([
    { name: 'Springfield Cars', city: 'Springfield' },
    { name: 'Franklin deals', city: 'Franklin' },
  ]);
  await knex('sales').insert([
    {
      id: 1,
      model_name: 'DeLorean',
      model_year: 1982,
      dealer_name: 'Springfield Cars',
      dealer_city: 'Springfield',
      quantity: 3,
    },
    {
      id: 2,
      model_name: 'Murcielago',
      model_year: 2001,
      dealer_name: 'Franklin deals',
      dealer_city: 'Franklin',
      quantity: 1,
    },
  ]);
  await knex('model_dealers').insert([
    { model_name: 'DeLorean', model_year: 1982, dealer_name: 'Springfield Cars', dealer_city: 'Springfield' },
    { model_name: 'Murcielago', model_year: 2001, dealer_name: 'Franklin deals', dealer_city: 'Franklin' },
  ]);
  anygrest = await createAnygrest(database, { maxRows: 100, dbAggregates: true, clientErrorVerbosity: 'verbose' });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('composite foreign keys', () => {
  it('makes one relation of a foreign key over several columns', () => {
    const models = anygrest.schema.table('models');
    // A row that reaches a table is the inverse of the key (`addInverseRels`),
    // so its ends and its column pairs are swapped: `sales` is now its target.
    const relations = models?.reverse.filter((relation) => relation.targetTable === 'sales') ?? [];
    // A relation per column pair would make the embed ambiguous (PGRST201) and
    // would list the embed twice in the hint.
    assert.equal(relations.length, 1);
    assert.equal(relations[0]?.role, 'inverse');
    assert.deepEqual(
      [...(relations[0]?.columns ?? [])].sort((left, right) => left.column.localeCompare(right.column)),
      [
        { column: 'name', foreignColumn: 'model_name' },
        { column: 'year', foreignColumn: 'model_year' },
      ],
    );
    assert.equal(anygrest.schema.table('dealers')?.reverse.filter((rel) => rel.targetTable === 'sales').length, 1);
  });

  it('embeds by every column pair of the foreign key', async () => {
    const { status, body } = await request('/sales?select=id,models(name,year)&order=id.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, models: { name: 'DeLorean', year: 1982 } },
      { id: 2, models: { name: 'Murcielago', year: 2001 } },
    ]);
  });

  it('keeps the key columns a star selects from a composite embed', async () => {
    // The join reads both pairs, so the second one is a column the embed
    // fetches only to stitch; a `*` selects it, and dropping it would answer a
    // row missing a column of the child table.
    const { status, body } = await request('/dealers?select=name,sales(*)&order=name.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      {
        name: 'Franklin deals',
        sales: [
          {
            id: 2,
            model_name: 'Murcielago',
            model_year: 2001,
            dealer_name: 'Franklin deals',
            dealer_city: 'Franklin',
            quantity: 1,
          },
        ],
      },
      {
        name: 'Springfield Cars',
        sales: [
          {
            id: 1,
            model_name: 'DeLorean',
            model_year: 1982,
            dealer_name: 'Springfield Cars',
            dealer_city: 'Springfield',
            quantity: 3,
          },
        ],
      },
    ]);
  });
  it('embeds the composite relation in the reverse direction', async () => {
    const { status, body } = await request('/dealers?select=name,sales(id,quantity)&order=name.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Franklin deals', sales: [{ id: 2, quantity: 1 }] },
      { name: 'Springfield Cars', sales: [{ id: 1, quantity: 3 }] },
    ]);
  });

  it('does not match a first column that the second one rules out', async () => {
    // `models`/`sales` above cannot show whether the join reads both columns:
    // `model_name` is unique there, so a join on it alone finds the same row.
    // Here the first key column repeats across the target, so a single-column
    // join would return both `engines` rows for every `fittings` row.
    const knex = database.knex;
    await knex.raw('CREATE TABLE engines (maker TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (maker, size))');
    await knex.raw(
      'CREATE TABLE fittings (' +
        'id INTEGER PRIMARY KEY, ' +
        'engine_maker TEXT NOT NULL, engine_size INTEGER NOT NULL, ' +
        'FOREIGN KEY (engine_maker, engine_size) REFERENCES engines(maker, size))',
    );
    await knex('engines').insert([
      { maker: 'Ford', size: 1600 },
      { maker: 'Ford', size: 2000 },
    ]);
    await knex('fittings').insert([
      { id: 1, engine_maker: 'Ford', engine_size: 1600 },
      { id: 2, engine_maker: 'Ford', engine_size: 2000 },
    ]);
    try {
      const reloaded = await createAnygrest(database, { maxRows: 100 });
      const response = await reloaded.app.fetch(new Request('http://localhost/fittings?select=id,engines(maker,size)&order=id.asc'));
      const body = JSON.parse(await response.text());
      assert.equal(response.status, 200);
      // `id` 1 must pair with `size` 1600 only: `maker` alone is `Ford` for
      // both target rows, so the second column is what identifies the row.
      assert.deepEqual(body, [
        { id: 1, engines: { maker: 'Ford', size: 1600 } },
        { id: 2, engines: { maker: 'Ford', size: 2000 } },
      ]);
    } finally {
      await knex.raw('DROP TABLE fittings');
      await knex.raw('DROP TABLE engines');
    }
  });
});

describe('junction tables keyed by more than their foreign keys', () => {
  it('infers the pair from a primary key that merely covers the foreign keys', async () => {
    const { status, body } = await request('/models?select=name,year,dealers(name,city)&order=name.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'DeLorean', year: 1982, dealers: [{ name: 'Springfield Cars', city: 'Springfield' }] },
      { name: 'Murcielago', year: 2001, dealers: [{ name: 'Franklin deals', city: 'Franklin' }] },
    ]);
  });

  it('embeds the pair in the reverse direction', async () => {
    const { status, body } = await request('/dealers?select=name,city,models(name)&order=name.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'Franklin deals', city: 'Franklin', models: [{ name: 'Murcielago' }] },
      { name: 'Springfield Cars', city: 'Springfield', models: [{ name: 'DeLorean' }] },
    ]);
  });

  it('counts the pairings of each parent', async () => {
    const { status, body } = await request('/models?select=name,dealers(count)&order=name.asc');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { name: 'DeLorean', dealers: [{ count: 1 }] },
      { name: 'Murcielago', dealers: [{ count: 1 }] },
    ]);
  });
});

describe('missing embeds', () => {
  it('suggests the relation whose name is closest', async () => {
    const { status, body } = await request('/models?select=name,dealer(name)');
    assert.equal(status, 400);
    const error = body as { code: string; details: string; hint: string };
    assert.equal(error.code, 'PGRST200');
    assert.equal(
      error.details,
      "Searched for a foreign key relationship between 'models' and 'dealer' in the schema 'public', but no matches were found.",
    );
    // `dealers` is the closest name among this fixture's relations.
    assert.equal(error.hint, "Perhaps you meant 'dealers' instead of 'dealer'.");
  });

  it('sends no hint when the embed names a relation exactly', async () => {
    // `suggestChild` drops a weight of exactly 1.0 (`Error.hs:336-337`): when
    // the name is already a relation PostgREST suggests nothing rather than
    // naming a different one. `models` reaches `dealers` through `sales`, so
    // `dealers` is an exact relation name here.
    const models = anygrest.schema.table('models')!;
    assert.equal(missingRelationHint(models, 'dealers', anygrest.schema), null);
  });

  it('sends no hint when no name is close', async () => {
    // Below the `getOne` floor of 0.33 (`Data.FuzzySet`), so `noRelBetweenHint`
    // answers `Nothing` and the hint is null.
    const { status, body } = await request('/models?select=name,nope(name)');
    assert.equal(status, 400);
    const error = body as { code: string; hint: string | null };
    assert.equal(error.code, 'PGRST200');
    assert.equal(error.hint, null);
  });

  it('suggests the closest name for a misspelt relation', async () => {
    const { status, body } = await request('/models?select=name,dealerz(name)');
    assert.equal(status, 400);
    const error = body as { code: string; hint: string };
    assert.equal(error.code, 'PGRST200');
    assert.equal(error.hint, "Perhaps you meant 'dealers' instead of 'dealerz'.");
  });

  it('names the partition child a key of its partition parent does not resolve to', async () => {
    // A partition child is not in the schema cache, so embeds on a partitioned
    // table resolve to nothing (`Plan.hs` `addRels` answers PGRST200 before the
    // filters are planned, which would otherwise be PGRST204 for `id`).
    const { status, body } = await request('/sales?select=id,name,sales_default(id)');
    assert.equal(status, 400);
    const error = body as { code: string; details: string };
    assert.equal(error.code, 'PGRST200');
    assert.match(error.details, /between 'sales' and 'sales_default'/);
  });
});
