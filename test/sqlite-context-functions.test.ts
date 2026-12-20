import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { createAnygrest } from '../src/app.ts';
import type { SqliteFunctions } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';

/**
 * SQLite view + application-defined function RLS (docs/rls.md): the host
 * registers `app_user()` on the driver connection and anygrest feeds it the
 * request's `sub` claim before each request (and clears it afterwards).
 */
function appUserFunctions(): SqliteFunctions & { current: string | null; connected: number } {
  const state = {
    current: null as string | null,
    connected: 0,
    define(connection: unknown) {
      state.connected++;
      (connection as { function: (name: string, fn: () => unknown) => void }).function('app_user', () => state.current);
    },
    context(context: { user: string | null }) {
      state.current = context.user;
    },
  };
  return state;
}

const SCHEMA = [
  'CREATE TABLE orders (order_id INTEGER PRIMARY KEY, sales_rep TEXT NOT NULL, amount REAL)',
  "INSERT INTO orders VALUES (1, 'tanaka', 10), (2, 'suzuki', 20)",
  'CREATE VIEW v_orders AS SELECT order_id, sales_rep, amount FROM orders WHERE sales_rep = app_user()',
  "CREATE TRIGGER v_orders_ins INSTEAD OF INSERT ON v_orders BEGIN SELECT RAISE(ABORT, 'forbidden') WHERE NEW.sales_rep <> app_user(); INSERT INTO orders (order_id, sales_rep, amount) VALUES (NEW.order_id, NEW.sales_rep, NEW.amount); END",
];

const SECRET = 'secret-0123456789abcdef0123456789abcdef';
const JWT = { secret: SECRET, anonymousRole: 'anon' };

function token(payload: Record<string, unknown>): string {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}

describe('SQLite context functions (view + application-defined function)', () => {
  it('feeds the request sub to app_user() and clears it after the response', async () => {
    const functions = appUserFunctions();
    const knex = createSqliteKnex(':memory:', functions);
    const database = { knex, dialect: 'sqlite' as const, sqliteFunctions: functions };
    for (const statement of SCHEMA) await knex.raw(statement);
    const anygrest = await createAnygrest(database, { logLevel: 'crit', jwt: JWT });
    try {
      const read = (sub?: string) =>
        anygrest.fetch(
          new Request('http://localhost/v_orders?select=order_id', {
            headers: sub ? { Authorization: `Bearer ${token({ sub, role: 'anon' })}` } : {},
          }),
        );
      const tanaka = await read('tanaka');
      assert.equal(tanaka.status, 200);
      assert.deepEqual(await tanaka.json(), [{ order_id: 1 }]);
      assert.equal(functions.current, null, 'cleared after the response');
      assert.ok(functions.connected >= 1, 'functions registered on the connection');

      const anonymous = await read();
      assert.equal(anonymous.status, 200);
      assert.deepEqual(await anonymous.json(), [], 'no sub -> app_user() is NULL');

      const suzuki = await read('suzuki');
      assert.deepEqual(await suzuki.json(), [{ order_id: 2 }]);

      const insertOther = await anygrest.fetch(
        new Request('http://localhost/v_orders', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token({ sub: 'tanaka', role: 'anon' })}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify({ order_id: 3, sales_rep: 'suzuki', amount: 5 }),
        }),
      );
      assert.ok(insertOther.status >= 400, 'trigger refuses another user row');
    } finally {
      await anygrest.close();
      await knex.destroy();
    }
  });
});
