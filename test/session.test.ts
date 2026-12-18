/**
 * Verifies the exact statements each engine receives for one request: the
 * PostgREST transaction variables, the role switch and the scope cleanup.
 *
 * The Mssql/Oracle/Redis … sessions are driven with a recording transaction so
 * the SQL can be checked without a server. PostgreSQL is additionally checked
 * against a real transaction through `withRequestContext` (the wrapper itself),
 * using SQLite only as a transaction source would be wrong — so that part is
 * covered by the statements the session emits.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import {
  MssqlSession,
  MysqlSession,
  OracleSession,
  PostgresSession,
  RedshiftSession,
  parseCookies,
  withRequestContext,
  type DialectSession,
  type RequestContext,
} from '../src/db/session.ts';

interface Call {
  sql: string;
  bindings: unknown[];
}

const CONTEXT: RequestContext = {
  claims: { sub: 'user-1', email: 'ada@example.com', role: 'web_user' },
  role: 'web_user',
  method: 'GET',
  path: '/posts',
  headers: { 'User-Agent': 'curl/8', cookie: 'sessionId=abc' },
  cookies: { sessionId: 'abc' },
  timezone: 'Europe/Berlin',
};

function recorder(): { trx: Knex.Transaction; calls: Call[] } {
  const calls: Call[] = [];
  const trx = {
    raw(sql: string, bindings?: unknown[]) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), bindings: bindings ?? [] });
      return Promise.resolve([]);
    },
  } as unknown as Knex.Transaction;
  return { trx, calls };
}

async function apply(session: DialectSession, context = CONTEXT): Promise<Call[]> {
  const { trx, calls } = recorder();
  await session.apply(trx, context);
  return calls;
}

describe('PostgreSQL session', () => {
  it('sets every PostgREST variable in one transaction-local set_config call, then SET LOCAL ROLE', async () => {
    const calls = await apply(new PostgresSession(false));

    assert.equal(calls.length, 2);
    assert.match(calls[0]!.sql, /^select set_config\(\?, \?, true\), set_config\(\?, \?, true\)/);
    // PostgREST order minus `role`: claims, method, path, headers, cookies, timezone.
    // `role` is applied with SET LOCAL ROLE; as a GUC it would not impersonate.
    assert.deepEqual(calls[0]!.bindings.slice(0, 2), ['request.jwt.claims', JSON.stringify(CONTEXT.claims)]);
    assert.deepEqual(calls[0]!.bindings.slice(2, 4), ['request.method', 'GET']);
    assert.deepEqual(calls[0]!.bindings.slice(4, 6), ['request.path', '/posts']);
    assert.deepEqual(calls[0]!.bindings.slice(6, 8), ['request.headers', JSON.stringify({ 'user-agent': 'curl/8', cookie: 'sessionId=abc' })]);
    assert.deepEqual(calls[0]!.bindings.slice(8, 10), ['request.cookies', JSON.stringify({ sessionId: 'abc' })]);
    assert.deepEqual(calls[0]!.bindings.slice(10), ['timezone', 'Europe/Berlin']);

    assert.equal(calls[1]!.sql, 'set local role "web_user"');
  });

  it('sets search_path as a transaction-local setting when a schema is configured', async () => {
    const calls = await apply(new PostgresSession(false, { schema: 'api', extraSearchPath: ['extensions'] }));
    assert.deepEqual(calls[0]!.bindings.slice(0, 2), ['search_path', '"api", "extensions"']);
  });

  it('skips the role switch when no role is resolved', async () => {
    const calls = await apply(new PostgresSession(false), { ...CONTEXT, role: undefined });
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.bindings.every((binding) => binding !== 'role'));
  });
});

describe('CockroachDB session', () => {
  it('behaves like PostgreSQL for the standard settings', async () => {
    const calls = await apply(new PostgresSession(true));
    assert.equal(calls.length, 2);
    assert.match(calls[0]!.sql, /set_config\(\?, \?, true\)/);
    assert.equal(calls[1]!.sql, 'set local role "web_user"');
  });
});

describe('MySQL / MariaDB session', () => {
  it('stores the claims and request metadata in user variables, without SET ROLE', async () => {
    const calls = await apply(new MysqlSession());
    // MySQL roles are `user@host` accounts, so no role switch is attempted.
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]!.sql,
      'SET @jwt_claims = ?, @request_method = ?, @request_path = ?, @request_headers = ?, @request_cookies = ?',
    );
    assert.deepEqual(calls[0]!.bindings, [
      JSON.stringify(CONTEXT.claims),
      'GET',
      '/posts',
      JSON.stringify({ 'user-agent': 'curl/8', cookie: 'sessionId=abc' }),
      JSON.stringify({ sessionId: 'abc' }),
    ]);
  });

  it('clears the connection-scoped values after the request', async () => {
    const session = new MysqlSession();
    await apply(session);
    const { trx, calls } = recorder();
    await session.reset!(trx);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /SET @jwt_claims = NULL/);
  });
});

describe('MSSQL session', () => {
  it('uses writable sp_set_session_context keys and EXECUTE AS USER', async () => {
    const calls = await apply(new MssqlSession());
    assert.equal(calls.length, 6);
    for (const call of calls.slice(0, 5)) {
      // Not `@read_only = 1`: SQL Server locks a read-only key for the whole
      // connection, so a pooled connection could never serve a second request.
      assert.match(call.sql, /EXEC sp_set_session_context @key = \?, @value = \?$/);
    }
    assert.deepEqual(calls.slice(0, 5).map((call) => call.bindings[0]), [
      'jwt_claims',
      'request_method',
      'request_path',
      'request_headers',
      'request_cookies',
    ]);
    assert.equal(calls[5]!.sql, "EXECUTE AS USER = N'web_user'");
  });

  it('reverts impersonation and resets the keys', async () => {
    const session = new MssqlSession();
    await apply(session);
    const { trx, calls } = recorder();
    await session.reset!(trx);
    assert.match(calls[0]!.sql, /REVERT/);
    assert.equal(calls.length, 6);
    assert.match(calls[1]!.sql, /sp_set_session_context @key = \?, @value = NULL$/);
  });
});

describe('Oracle session', () => {
  it('calls the trusted context package after SET ROLE', async () => {
    const calls = await apply(new OracleSession());
    assert.equal(calls.length, 6);
    // SET ROLE first: it resets the session's context, so the values follow.
    assert.equal(calls[0]!.sql, 'SET ROLE WEB_USER');
    for (const call of calls.slice(1, 6)) {
      assert.equal(call.sql, 'BEGIN anygrest_ctx.set_value(?, ?, ?); END;');
    }
    assert.deepEqual(calls[1]!.bindings, ['anygrest', 'jwt_claims', JSON.stringify(CONTEXT.claims)]);
  });

  it('falls back to CLIENT_IDENTIFIER when the package is missing', async () => {
    const calls: Call[] = [];
    const trx = {
      // Real transactions are knex instances; Knex only calls `raw` when it can
      // see `transaction`, so the stub exposes it.
      transaction: async () => trx,
      raw(sql: string, bindings?: unknown[]) {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), bindings: bindings ?? [] });
        if (/set_value/.test(sql)) return Promise.reject(new Error('ORA-06550: line 1, column 7: PL/SQL: Statement ignored'));
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;

    const session = new OracleSession();
    await session.apply(trx, CONTEXT);
    assert.ok(calls[1]!.sql.startsWith('BEGIN anygrest_ctx.set_value'), 'package is tried first');
    assert.equal(calls.length, 3);
    const last = calls[2]!;
    assert.equal(last.sql, 'BEGIN DBMS_SESSION.SET_IDENTIFIER(?); END;');
    assert.equal(last.bindings[0], JSON.stringify(CONTEXT.claims));
  });

  it('keeps the request when the identifier rejects long claims (ORA-28264)', async () => {
    const trx = {
      transaction: async () => trx,
      raw(sql: string) {
        if (/set_value/.test(sql)) return Promise.reject(new Error('ORA-06550: line 1, column 7: PL/SQL: Statement ignored'));
        if (/SET_IDENTIFIER/.test(sql)) {
          return Promise.reject(new Error('BEGIN DBMS_SESSION.SET_IDENTIFIER(:1); END; - ORA-28264: Client identifier is too long.'));
        }
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;

    await new OracleSession().apply(trx, CONTEXT);
  });

  it('still throws another identifier failure', async () => {
    const trx = {
      transaction: async () => trx,
      raw(sql: string) {
        if (/set_value/.test(sql)) return Promise.reject(new Error('ORA-06550: line 1, column 7: PL/SQL: Statement ignored'));
        if (/SET_IDENTIFIER/.test(sql)) return Promise.reject(new Error('ORA-01031: insufficient privileges'));
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;

    await assert.rejects(() => new OracleSession().apply(trx, CONTEXT), /ORA-01031/);
  });
});

describe('Redshift session', () => {
  it('writes the context to the temp table and switches the session user', async () => {
    const calls = await apply(new RedshiftSession());
    assert.match(calls[0]!.sql, /CREATE TEMP TABLE IF NOT EXISTS anygrest_ctx/);
    assert.equal(calls[1]!.sql, 'DELETE FROM anygrest_ctx');
    assert.match(calls[2]!.sql, /INSERT INTO anygrest_ctx \(key, value\) VALUES \(\?, \?\)/);
    assert.equal(calls[calls.length - 1]!.sql, 'SET SESSION AUTHORIZATION "web_user"');
  });
});

describe('withRequestContext', () => {
  class FakeTransaction {
    readonly calls: string[] = [];
    completed = false;
    /** Present on real transactions; its absence makes Knex bypass `raw`. */
    readonly transaction = async () => this;
    async raw(sql: string): Promise<unknown[]> {
      this.calls.push(sql.replace(/\s+/g, ' ').trim());
      return [];
    }
    async commit(): Promise<void> {
      this.completed = true;
      this.calls.push('COMMIT');
    }
    async rollback(): Promise<void> {
      this.completed = true;
      this.calls.push('ROLLBACK');
    }
    isCompleted(): boolean {
      return this.completed;
    }
  }

  /**
   * The request opens a connection of its own and runs its transaction on it,
   * so the driver states the `BEGIN` and the end there.
   */
  function fakeKnex(trx: FakeTransaction): Knex {
    const client = {
      acquireConnection: async () => ({ connection: true }),
      releaseConnection: async () => undefined,
    };
    const transaction = async (_container: undefined, config: { connection: unknown }) => {
      assert.ok(config.connection, "the transaction runs on the request's own connection");
      return trx;
    };
    return { client, transaction } as unknown as Knex;
  }

  it('commits when the handler succeeds, after clearing connection state', async () => {
    const trx = new FakeTransaction();
    const session = new MysqlSession();
    const result = await withRequestContext(fakeKnex(trx), session, CONTEXT, async (handle) => {
      assert.equal(handle, trx as unknown as Knex.Transaction);
      return 42;
    });
    assert.equal(result, 42);
    // The variables must be cleared before the connection returns to the pool,
    // and the transaction ends after that.
    const lines = trx.calls;
    assert.match(lines[0] ?? '', /SET @jwt_claims/);
    assert.match(lines[1] ?? '', /SET @jwt_claims = NULL/);
    assert.equal(lines[2], "COMMIT");
  });

  it('rolls back and still clears connection state when the handler throws', async () => {
    const trx = new FakeTransaction();
    const session = new MssqlSession();
    await assert.rejects(
      withRequestContext(fakeKnex(trx), session, CONTEXT, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(trx.calls[trx.calls.length - 1], 'ROLLBACK');
    assert.ok(trx.calls.some((call) => /REVERT/.test(call)), 'impersonation must be reverted');
  });
});

describe('forwarded client address', () => {
  // PostgREST surfaces the caller address to the database as `x-real-ip` in
  // `request.headers`, derived from the leftmost `X-Forwarded-For` entry. The
  // derivation happens in `headerObject`, so the session only ever sees the
  // resulting header — checked here through what the database receives.
  const withHeaders = (headers: Record<string, string>): RequestContext => ({ ...CONTEXT, headers });

  it('reaches the database as x-real-ip when the header chain was trusted', async () => {
    const calls = await apply(new MysqlSession(), {
      ...CONTEXT,
      headers: {
        'x-forwarded-for': '203.0.113.9, 10.0.0.1',
        'x-real-ip': '203.0.113.9',
      },
    });
    const headers = JSON.parse(String(calls[0]!.bindings[3])) as Record<string, string>;
    assert.equal(headers['x-real-ip'], '203.0.113.9');
    // The raw chain is passed through untouched, as PostgREST does.
    assert.equal(headers['x-forwarded-for'], '203.0.113.9, 10.0.0.1');
  });

  it('stays absent when no forwarded header was sent', async () => {
    const calls = await apply(new MysqlSession(), withHeaders({ 'user-agent': 'curl/8' }));
    const headers = JSON.parse(String(calls[0]!.bindings[3])) as Record<string, string>;
    assert.equal(headers['x-real-ip'], undefined);
  });
});

describe('cookie parsing', () => {
  it('parses the Cookie header into an object', () => {
    assert.deepEqual(parseCookies({ cookie: 'a=1; b=two%20words' }), { a: '1', b: 'two words' });
    assert.deepEqual(parseCookies({}), {});
  });
});
