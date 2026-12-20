import assert from 'node:assert/strict';
import knex from 'knex';
import { after, before, describe, it } from 'node:test';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import { seedDemo } from '../src/demo.ts';
import { defaultLiteral } from '../src/sql/write.ts';

/**
 * H1: a client-supplied JSON object shaped like an expression default
 * (`{"sql":"pg_sleep(10)"}`) must never be rendered as raw SQL, while a real
 * column default that is an expression (`datetime('now')`) still is.
 */
let db: ReturnType<typeof knex>;
let app: AnygrestApp;
let anygrest: Anygrest;
const statements: string[] = [];

function json(body: unknown, prefer: string): RequestInit {
  return {
    method: 'PATCH',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', prefer },
  };
}

async function request(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await seedDemo(db as never);
  anygrest = await createAnygrest({ knex: db, dialect: 'sqlite' } as never, { maxRows: 100, debug: false });
  app = anygrest.app;
  db.on('query', (query: { sql: string }) => {
    if (!/sqlite_master|PRAGMA/i.test(query.sql)) statements.push(query.sql.replace(/\s+/g, ' ').trim());
  });
});

after(async () => {
  await db.destroy();
});

describe('write defaults never execute client expressions (H1)', () => {
  it('binds a client object shaped like an expression as a value, not as SQL', async () => {
    statements.length = 0;
    // `created_at` has the expression default `datetime('now')`; the body
    // sends an object that looks exactly like an internal expression default.
    const { status } = await request('/posts?id=eq.1&columns=created_at', json(
      { created_at: { sql: 'pg_sleep(10)' } },
      'missing=default',
    ));
    assert.equal(status, 204);
    const updates = statements.filter((sql) => /^update /i.test(sql));
    assert.equal(updates.length, 1);
    assert.ok(
      !/pg_sleep/i.test(updates[0]!),
      `client-supplied SQL must never be inlined: ${updates[0]}`,
    );
    // The object was bound as a plain value, not a raw expression.
    assert.match(updates[0]!, /set `created_at` = \?/);
    const stored = await db('posts').where({ id: 1 }).first();
    assert.equal(typeof stored.created_at, 'string');
    assert.notEqual(stored.created_at, 'pg_sleep(10)');
  });

  it('still renders a real DB expression default for a column the payload leaves out', async () => {
    statements.length = 0;
    const { status } = await request('/posts?id=eq.1&columns=created_at,published', json(
      { published: 1 },
      'missing=default',
    ));
    assert.equal(status, 204);
    const update = statements.find((sql) => /^update /i.test(sql));
    assert.ok(update);
    assert.ok(
      update.includes("(datetime('now'))"),
      `a server-side expression default must still render: ${update}`,
    );
  });

  it('treats only exact true/false column defaults as booleans', () => {
    assert.equal(defaultLiteral('true'), true);
    assert.equal(defaultLiteral('FALSE'), false);
    // Before the regex fix `/^true|false$/i` matched these too: a default
    // value like `truex` was classified as the boolean `false` instead of an
    // expression default.
    assert.equal(defaultLiteral('truex'), undefined);
    assert.equal(defaultLiteral('xfalse'), undefined);
    assert.equal(defaultLiteral("'true'"), 'true');
  });
});
