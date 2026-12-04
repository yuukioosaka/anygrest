/**
 * A read names its output keys: an alias, an aggregate name or a JSON leaf comes
 * from the request (`select=id,__proto__:title`, `<alias>.<column>`, …). The row
 * it renders is a fresh object, so assigning to `row[alias]` reached
 * `Object.prototype.__proto__` and let the request set the global prototype —
 * shattering every object meanwhile (a string value leaves `{}` a string, whose
 * `length` is no longer `undefined` and whose own keys are gone). PostgREST
 * renders own fields only.
 *
 * These requests are the reported shapes. PostgREST renders an own `__proto__`
 * key for them, which no plain object can read back (`obj['__proto__']` answers
 * the prototype), so what is checked is that nothing global changed and that the
 * ordinary payload of the same read still renders.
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

/**
 * The writes anygrest itself makes to a row carrying an alias named like a
 * prototype member.
 *
 * It records the value and the identity of the target, then installs the key as
 * an own data property so the rest of the request sees the value a legitimate
 * key would carry (a `__proto__` assignment would otherwise swap the target's
 * prototype and lose its other keys). Installing it is also what keeps the probe
 * from being confused by the `sqlite3` driver, which builds every result row by
 * assigning `row[column] = value` and so reaches this same setter for the SQL
 * column the alias names — before any anygrest code runs, once per row. Those
 * writes cannot be intercepted from here; what is asserted is that anygrest's
 * own shaping does not add to them.
 */
function watchPrototype(): () => void {
  const original = Object.getOwnPropertyDescriptor(Object.prototype, '__proto__')!;
  const setter = original.set!;
  const reached: Array<{ target: object; value: unknown }> = [];
  Object.defineProperty(Object.prototype, '__proto__', {
    ...original,
    set(this: object, value: unknown) {
      if (Object.hasOwn(this, '__proto__')) {
        setter.call(this, value);
        return;
      }
      reached.push({ target: this, value });
      Object.defineProperty(this, '__proto__', {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  });
  return () => {
    Object.defineProperty(Object.prototype, '__proto__', original);
    // The driver writes one value per result row (two owners × one pet each).
    const driverRows = 2;
    assert.equal(
      reached.length,
      driverRows,
      `Object.prototype.__proto__ was assigned ${reached.length} time(s): ${JSON.stringify(reached.map((entry) => entry.value))}`,
    );
    for (const entry of reached) {
      assert.equal(
        Object.hasOwn(entry.target, '__proto__'),
        true,
        'every write installed the key on the row it was given',
      );
    }
  };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await database.knex.schema.createTable('owners', (table) => {
    table.integer('id').primary();
    table.text('name');
  });
  await database.knex.schema.createTable('pets', (table) => {
    table.integer('id').primary();
    table.integer('owner_id').references('id').inTable('owners');
    table.text('name');
  });
  await database.knex('owners').insert([
    { id: 1, name: 'ada' },
    { id: 2, name: 'grace' },
  ]);
  await database.knex('pets').insert([
    { id: 1, owner_id: 1, name: 'rex' },
    { id: 2, owner_id: 1, name: 'tom' },
  ]);
  anygrest = await createAnygrest(database, { dbAggregates: true });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('an output key named like a prototype member', () => {
  it('does not change the global prototype through an embed alias', async () => {
    // Before the helper this assigned a pet `name` (a string) to
    // `pets['__proto__']`, so every object answered `undefined` afterwards.
    const check = watchPrototype();
    try {
      const { status } = await request('/owners?select=name,pets(__proto__:name)&order=id');
      assert.equal(status, 200);
    } finally {
      check();
    }
  });

  it('does not change it through an aggregate or a spread alias', async () => {
    const check = watchPrototype();
    try {
      await request('/owners?select=id,pets(__proto__:count)&order=id');
      await request('/owners?select=name,...pets(__proto__:name)&order=id');
    } finally {
      check();
    }
  });

  it('renders the ordinary payload of the same read', async () => {
    const { status, body } = await request('/owners?select=id,pets(name)&order=id');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, pets: [{ name: 'rex' }, { name: 'tom' }] },
      { id: 2, pets: [] },
    ]);
  });

  it('keeps the later value of a key selected twice', async () => {
    // The row is a plain object, so a repeated key still answers the last value
    // (the helper defines it exactly as an assignment would).
    const { status, body } = await request('/owners?select=id,name,name&order=id');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { id: 1, name: 'ada' },
      { id: 2, name: 'grace' },
    ]);
  });
});
