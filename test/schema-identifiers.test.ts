/**
 * Schema names come from configuration (`schemas`, `context.schema`,
 * `context.extraSearchPath`). PostgreSQL accepts any identifier character in a
 * schema name, so the introspection statements must bind the name rather than
 * splice it into SQL text; Oracle cannot bind an identifier and rejects a name
 * that is not a plain identifier at the start.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import { assertOracleIdentifier, introspectSchema } from '../src/db/schema.ts';

interface Captured {
  sql: string;
  bindings: unknown[];
}

/** A knex stub that records every statement and answers with no rows. */
function recordingKnex(): { knex: Knex; calls: Captured[] } {
  const calls: Captured[] = [];
  const knex = {
    raw(sql: string, bindings?: unknown[]) {
      calls.push({ sql: String(sql), bindings: bindings ?? [] });
      return Promise.resolve([[], []]);
    },
  } as unknown as Knex;
  return { knex, calls };
}

describe('schema names in introspection SQL', () => {
  it('binds a PostgreSQL schema holding a quote instead of writing it into the statement', async () => {
    const { knex, calls } = recordingKnex();
    await introspectSchema(knex, 'postgres', { schema: "we'ird", functions: false }).catch(() => undefined);

    assert.ok(calls.length > 0);
    // No statement carries the schema as SQL text; every one that uses it
    // passes it as a binding.
    for (const call of calls) {
      assert.ok(!call.sql.includes("we'ird"), `schema spliced into SQL: ${call.sql}`);
      assert.ok(!call.sql.includes("we''ird"), `schema spliced into SQL: ${call.sql}`);
    }
    const bound = calls.filter((call) => call.bindings.includes("we'ird"));
    // Column, FK, relations, computed columns and media handlers all bind it.
    assert.ok(bound.length >= 5, `expected the schema to be bound, got ${bound.length} statements`);
    assert.ok(bound.some((call) => /pg_namespace WHERE nspname = \?/.test(call.sql)));
  });

  it('binds the schema once per placeholder in the view key dependency query', async () => {
    const { knex, calls } = recordingKnex();
    await introspectSchema(knex, 'postgres', {
      schema: "a'b",
      extraSearchPath: ['ext?ra', 'third'],
    }).catch(() => undefined);

    const viewDeps = calls.find((call) => call.sql.includes('WITH RECURSIVE') && call.sql.includes('pks_fks'));
    assert.ok(viewDeps, 'the view key dependency query ran');
    // Two placeholders: the view namespaces array and the recursion seed. Both
    // are bound (the same schema: the view query searches the served schema),
    // and neither the quote nor anything else of the name is SQL text.
    const placeholders = (viewDeps.sql.match(/\?::text/g) ?? []).length;
    assert.equal(placeholders, 2);
    assert.deepEqual(viewDeps.bindings, ["a'b", "a'b"]);
    assert.ok(!viewDeps.sql.includes("a'b"));
  });

  it('rejects an Oracle schema name that is not a plain identifier before querying', async () => {
    const { knex, calls } = recordingKnex();
    await assert.rejects(
      () => introspectSchema(knex, 'oracle', { schema: "api'; DROP TABLE x; --" }),
      /invalid Oracle schema name/,
    );
    assert.equal(calls.length, 0);
    await assert.rejects(
      () => introspectSchema(knex, 'oracle', { schema: 'api', extraSearchPath: ["ex'tra"] }),
      /invalid Oracle extra search path schema name/,
    );
    assert.equal(calls.length, 0);
  });

  it('accepts a plain Oracle schema name', async () => {
    const { knex } = recordingKnex();
    await introspectSchema(knex, 'oracle', { schema: 'API_1', functions: false }).catch(() => undefined);
  });

  it('validates Oracle identifiers by the same rule the Oracle session uses', () => {
    for (const name of ['api', 'API_1', '_$x']) assert.doesNotThrow(() => assertOracleIdentifier(name, 'schema'));
    for (const name of ["a'b", 'a.b', 'a b', 'a"b', 'a;b', '']) {
      assert.throws(() => assertOracleIdentifier(name, 'schema'), /invalid Oracle schema name/);
    }
  });

  it('passes the configured extra search path schemas through untouched', async () => {
    // PostgreSQL keeps any identifier character, so an unusual name is accepted
    // and only ever bound, never rejected.
    const { knex, calls } = recordingKnex();
    await introspectSchema(knex, 'postgres', {
      schema: 'Mixed "Case"',
      extraSearchPath: ["o'neil", 'we?ird'],
      functions: false,
    }).catch(() => undefined);
    assert.ok(calls.some((call) => call.bindings.includes('Mixed "Case"')));
    for (const call of calls) {
      assert.ok(!call.sql.includes('Mixed "Case"'));
      assert.ok(!call.sql.includes("o'neil"));
    }
  });
});
