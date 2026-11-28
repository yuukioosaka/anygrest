import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import { dialectCapabilities, dialectFamily, isCockroach, normalizeDialect, type Dialect } from '../src/db/knex.ts';
import { sessionFor, supportsSessionContext } from '../src/db/session.ts';
import { parseFilters } from '../src/query/parser.ts';
import { applyFilters } from '../src/sql/filters.ts';

const CLIENTS: Record<Dialect, string> = {
  sqlite: 'sqlite3',
  postgres: 'pg',
  cockroachdb: 'pg',
  redshift: 'pg',
  mysql: 'mysql2',
  mariadb: 'mysql2',
  mssql: 'mssql',
  oracle: 'oracledb',
};

/** Knex instance used only for SQL compilation (no connection is opened). */
function client(dialect: Dialect): Knex {
  return knex({ client: CLIENTS[dialect] as string, useNullAsDefault: true } as Knex.Config);
}

function build(dialect: Dialect, query: string): string {
  const db = client(dialect);
  const qb = db('posts').select('*');
  applyFilters(qb, parseFilters(new URLSearchParams(query)), { dialect, knex: db });
  return qb.toSQL().toNative().sql;
}

describe('dialect normalization', () => {
  it('maps driver names and aliases onto dialects', () => {
    assert.equal(normalizeDialect('postgresql'), 'postgres');
    assert.equal(normalizeDialect('PG'), 'postgres');
    assert.equal(normalizeDialect('cockroach'), 'cockroachdb');
    assert.equal(normalizeDialect('redshift'), 'redshift');
    assert.equal(normalizeDialect('mysql2'), 'mysql');
    assert.equal(normalizeDialect('mariadb'), 'mariadb');
    assert.equal(normalizeDialect('mssql'), 'mssql');
    assert.equal(normalizeDialect('sqlserver'), 'mssql');
    assert.equal(normalizeDialect('oracledb'), 'oracle');
    assert.equal(normalizeDialect('sqlite3'), 'sqlite');
    assert.equal(normalizeDialect('nope'), undefined);
  });

  it('groups dialects into families', () => {
    assert.equal(dialectFamily('cockroachdb'), 'postgres');
    assert.equal(dialectFamily('redshift'), 'postgres');
    assert.equal(dialectFamily('mariadb'), 'mysql');
    assert.equal(dialectFamily('mssql'), 'mssql');
    assert.equal(dialectFamily('oracle'), 'oracle');
    assert.ok(isCockroach({ dialect: 'postgres', cockroach: true }));
    assert.ok(!isCockroach('postgres'));
  });

  it('reports engine capabilities', () => {
    assert.deepEqual(dialectCapabilities('postgres'), {
      nativeIlike: true,
      insertReturning: true,
      booleanLiterals: true,
      upsert: true,
    });
    assert.equal(dialectCapabilities('mysql').insertReturning, false);
    assert.equal(dialectCapabilities('mssql').nativeIlike, false);
    assert.equal(dialectCapabilities('oracle').upsert, false);
    assert.equal(dialectCapabilities('sqlite').insertReturning, true);
  });
});

describe('filters on MySQL / MSSQL / Oracle', () => {
  it('renders booleans for engines without a native boolean type', () => {
    assert.match(build('mssql', 'published=is.true'), /\[published\] = 1/i);
    assert.match(build('oracle', 'published=is.true'), /"published" = 1/i);
    assert.match(build('mariadb', 'published=is.false'), /`published` = 0/i);
    assert.match(build('cockroachdb', 'published=is.true'), /"published" is true/i);
  });

  it('falls back to LOWER(...) for ilike everywhere but the PostgreSQL family', () => {
    assert.match(build('mssql', 'title=ilike.%25x%25'), /LOWER\(\[title\]\) LIKE LOWER\(/i);
    assert.match(build('oracle', 'title=ilike.%25x%25'), /LOWER\("title"\) LIKE LOWER\(/i);
    assert.match(build('redshift', 'title=ilike.%25x%25'), /"title" ilike/i);
  });

  it('uses the dialect placeholder syntax', () => {
    assert.match(build('mssql', 'id=eq.1'), /@p0|@1|\$1/);
    assert.match(build('oracle', 'id=eq.1'), /:1/);
    assert.match(build('mysql', 'id=eq.1'), /\?/);
  });
});

describe('session context support', () => {
  it('is available on every engine except SQLite', () => {
    assert.equal(supportsSessionContext('sqlite'), false);
    for (const dialect of ['postgres', 'cockroachdb', 'mysql', 'mariadb', 'mssql', 'oracle', 'redshift'] as Dialect[]) {
      assert.equal(supportsSessionContext(dialect), true, dialect);
    }
    assert.throws(() => sessionFor('sqlite'), /SQLite has no session variables/);
  });

  it('reports the correct scope per engine', () => {
    assert.equal(sessionFor('postgres').scope, 'transaction');
    assert.equal(sessionFor('cockroachdb').scope, 'transaction');
    assert.equal(sessionFor('mysql').scope, 'connection');
    assert.equal(sessionFor('mssql').scope, 'connection');
    assert.equal(sessionFor('oracle').scope, 'session');
    assert.equal(sessionFor('redshift').scope, 'session');
  });
});
