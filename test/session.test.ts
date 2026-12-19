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
  guardDisposedConnections,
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
  await session.apply(trx, context, session.track?.());
  return calls;
}

/** Applies one request to `session` and returns the tracker its cleanup needs. */
async function begin(session: DialectSession, context = CONTEXT, trx?: Knex.Transaction): Promise<NonNullable<ReturnType<NonNullable<DialectSession['track']>>>> {
  const tracker = session.track?.();
  const target = trx ?? recorder().trx;
  await session.apply(target, context, tracker);
  return tracker!;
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
  it('stores the claims and request metadata in user variables, then switches role with SET ROLE', async () => {
    const calls = await apply(new MysqlSession());
    assert.equal(calls.length, 2);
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
    assert.equal(calls[1]!.sql, 'SET ROLE `web_user`');
  });

  it('clears the connection-scoped values and resets the role after the request', async () => {
    const session = new MysqlSession();
    const tracker = await begin(session);
    const { trx, calls } = recorder();
    await session.reset!(trx, tracker);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.sql, 'SET ROLE NONE');
    assert.match(calls[1]!.sql, /SET @jwt_claims = NULL/);
  });

  it('falls back to SET ROLE DEFAULT when a server rejects SET ROLE NONE', async () => {
    const calls: Call[] = [];
    const trx = {
      raw(sql: string, bindings?: unknown[]) {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), bindings: bindings ?? [] });
        if (/SET ROLE NONE/.test(sql)) return Promise.reject(new Error('ERROR: syntax error near NONE'));
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;
    const session = new MysqlSession();
    const tracker = await begin(session, CONTEXT, trx);
    await session.reset!(trx, tracker);
    assert.deepEqual(calls.map((call) => call.sql).slice(-3), ['SET ROLE NONE', 'SET ROLE DEFAULT', "SET @jwt_claims = NULL, @request_method = NULL, @request_path = NULL, @request_headers = NULL, @request_cookies = NULL"]);
  });

  it('skips SET ROLE and the role reset when no role is resolved (legacy required: false)', async () => {
    const session = new MysqlSession();
    const { trx: applyTrx, calls } = recorder();
    const tracker = await begin(session, { ...CONTEXT, role: undefined }, applyTrx);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /^SET @jwt_claims/);
    const { trx, calls: reset } = recorder();
    await session.reset!(trx, tracker);
    assert.equal(reset.length, 1);
    assert.match(reset[0]!.sql, /SET @jwt_claims = NULL/);
  });

  it('rejects a role name that is not a plain identifier and issues no SET ROLE', async () => {
    for (const role of ['web_user`; DROP TABLE posts; --', 'web user', 'web_user@%', '', 'role`']) {
      const { trx, calls } = recorder();
      await assert.rejects(() => new MysqlSession().apply(trx, { ...CONTEXT, role }), /invalid MySQL role name/);
      assert.ok(calls.every((call) => !/SET ROLE/.test(call.sql)), `no SET ROLE for ${role}`);
    }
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
    const tracker = await begin(session);
    const { trx, calls } = recorder();
    await session.reset!(trx, tracker);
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

  it('clears the keys the request wrote through the package', async () => {
    const session = new OracleSession();
    const tracker = await begin(session);
    const { trx, calls } = recorder();
    await session.reset!(trx, tracker);
    // The package wrote the context and the identifier was never touched; the
    // request's role (CONTEXT.role) is reset with SET ROLE NONE after the
    // context is cleared.
    assert.deepEqual(calls.map((call) => call.sql), [
      'BEGIN anygrest_ctx.clear_namespace(?); END;',
      'SET ROLE NONE',
    ]);
    assert.deepEqual(calls[0]!.bindings, ['anygrest']);
  });

  it('clears the identifier after a request that used the CLIENT_IDENTIFIER fallback', async () => {
    const trx = {
      raw(sql: string) {
        if (/set_value/.test(sql)) return Promise.reject(new Error('ORA-06550: line 1, column 7: PL/SQL: Statement ignored'));
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;
    const session = new OracleSession();
    const tracker = await begin(session, CONTEXT, trx);
    const { trx: resetTrx, calls } = recorder();
    await session.reset!(resetTrx, tracker);
    // `jwt_claims` is attempted before the package is found missing, so the
    // cleanup still tries to clear it (a partial write must not be assumed
    // away) and clears the identifier the request set.
    assert.deepEqual(calls.map((call) => call.sql), [
      'BEGIN anygrest_ctx.clear_namespace(?); END;',
      'BEGIN DBMS_SESSION.CLEAR_IDENTIFIER(); END;',
      'SET ROLE NONE',
    ]);
  });

  it('rejects when clear_namespace fails and still attempts the identifier cleanup', async () => {
    const session = new OracleSession();
    // The package is missing: the request wrote the identifier only.
    const applyTrx = {
      raw(sql: string) {
        if (/set_value/.test(sql)) return Promise.reject(new Error('ORA-06550: line 1, column 7: PL/SQL: Statement ignored'));
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;
    const tracker = await begin(session, CONTEXT, applyTrx);
    const calls: Call[] = [];
    const trx = {
      raw(sql: string, bindings?: unknown[]) {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), bindings: bindings ?? [] });
        if (/clear_namespace/.test(sql)) return Promise.reject(new Error('ORA-01031: insufficient privileges'));
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;
    await assert.rejects(() => session.reset!(trx, tracker), /ORA-01031/);
    assert.deepEqual(calls.map((call) => call.sql), [
      'BEGIN anygrest_ctx.clear_namespace(?); END;',
      'BEGIN DBMS_SESSION.CLEAR_IDENTIFIER(); END;',
      'SET ROLE NONE',
    ]);
  });

  it('clears the keys it wrote directly when the installed package has no clear_namespace', async () => {
    const session = new OracleSession();
    const tracker = await begin(session);
    const calls: Call[] = [];
    const trx = {
      raw(sql: string, bindings?: unknown[]) {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), bindings: bindings ?? [] });
        if (/clear_namespace/.test(sql)) {
          return Promise.reject(new Error('ORA-06550: line 1, column 7: PLS-00302: component \'CLEAR_NAMESPACE\' must be declared'));
        }
        return Promise.resolve([]);
      },
    } as unknown as Knex.Transaction;
    await session.reset!(trx, tracker);
    const clears = calls.filter((call) => call.sql === 'BEGIN DBMS_SESSION.CLEAR_CONTEXT(?, ?, NULL); END;');
    assert.deepEqual(
      clears.map((call) => call.bindings),
      [
        ['anygrest', 'jwt_claims'],
        ['anygrest', 'request_method'],
        ['anygrest', 'request_path'],
        ['anygrest', 'request_headers'],
        ['anygrest', 'request_cookies'],
      ],
    );
    // No blind `CLEAR_CONTEXT(ns, NULL)`: that only clears the default attribute.
    assert.ok(calls.every((call) => !/CLEAR_CONTEXT\(\?, NULL\)/.test(call.sql)));
  });

  it('leaves a connection alone when the request wrote nothing to it', async () => {
    const session = new OracleSession();
    const { trx, calls } = recorder();
    await session.reset!(trx, session.track?.());
    assert.equal(calls.length, 0);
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

  it('rejects a schema, namespace or package name that is not a plain identifier', () => {
    // These names are written into Oracle SQL unquoted (`ALTER SESSION SET
    // CURRENT_SCHEMA`, `BEGIN <pkg>.set_value(...)`), so a quote or separator
    // must fail before any statement is built.
    assert.throws(() => new OracleSession({ schema: "api'; DROP TABLE x; --" }), /invalid Oracle schema name/);
    assert.throws(() => new OracleSession({ schema: 'a.b' }), /invalid Oracle schema name/);
    assert.throws(() => new OracleSession({ namespace: "ns'" }), /invalid Oracle namespace name/);
    assert.throws(() => new OracleSession({ package: 'pkg; DROP TABLE x' }), /invalid Oracle package name/);
  });

  it('accepts plain Oracle identifier names', async () => {
    const calls = await apply(new OracleSession({ schema: 'api', namespace: 'app_ctx', package: 'app_ctx_pkg' }));
    assert.equal(calls[1]!.sql, 'ALTER SESSION SET CURRENT_SCHEMA = API');
    assert.equal(calls[2]!.sql, 'BEGIN app_ctx_pkg.set_value(?, ?, ?); END;');
    assert.deepEqual(calls[2]!.bindings, ['app_ctx', 'jwt_claims', JSON.stringify(CONTEXT.claims)]);
  });
});

describe('Redshift session', () => {
  it('writes the context to the temp table and switches the session user', async () => {
    const calls = await apply(new RedshiftSession());
    assert.match(calls[0]!.sql, /CREATE TEMP TABLE IF NOT EXISTS "anygrest_ctx"/);
    assert.equal(calls[1]!.sql, 'DELETE FROM "anygrest_ctx"');
    assert.match(calls[2]!.sql, /INSERT INTO "anygrest_ctx" \(key, value\) VALUES \(\?, \?\)/);
    assert.equal(calls[calls.length - 1]!.sql, 'SET SESSION AUTHORIZATION "web_user"');
  });

  it('quotes the configured context table as one identifier instead of splicing it into SQL', async () => {
    const calls = await apply(new RedshiftSession({ contextTable: 'ctx"; DROP TABLE x; --' }));
    assert.match(calls[0]!.sql, /CREATE TEMP TABLE IF NOT EXISTS "ctx""; DROP TABLE x; --"/);
    assert.equal(calls[1]!.sql, 'DELETE FROM "ctx""; DROP TABLE x; --"');
    const statements = calls.filter((call) => /anygrest_ctx|ctx""|TEMP TABLE|DELETE FROM|INSERT INTO/.test(call.sql));
    assert.equal(statements.length, 8, 'table creation, delete, six inserts');
    for (const call of statements) assert.ok(call.sql.includes('"ctx""; DROP TABLE x; --"'), call.sql);
  });

  it('restores the session user with RESET SESSION AUTHORIZATION after a role switch', async () => {
    const session = new RedshiftSession();
    const tracker = await begin(session);
    const { trx, calls } = recorder();
    await session.reset!(trx, tracker);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.sql, 'RESET SESSION AUTHORIZATION');
  });

  it('does not reset when no role was applied (no-op)', async () => {
    const session = new RedshiftSession();
    const tracker = await begin(session, { ...CONTEXT, role: undefined });
    const { trx, calls } = recorder();
    await session.reset!(trx, tracker);
    assert.equal(calls.length, 0);
  });
});

describe('withRequestContext', () => {
  class FakeTransaction {
    readonly calls: string[] = [];
    completed = false;
    /** When set, `raw()` rejects for statements matching the pattern. */
    failRaw?: RegExp;
    /** When set, `commit()` fails with this error instead of completing. */
    commitError?: Error;
    /** Present on real transactions; its absence makes Knex bypass `raw`. */
    readonly transaction = async () => this;
    async raw(sql: string): Promise<unknown[]> {
      const statement = sql.replace(/\s+/g, ' ').trim();
      this.calls.push(statement);
      if (this.failRaw && this.failRaw.test(statement)) throw new Error(`raw failed: ${statement}`);
      return [];
    }
    async commit(): Promise<void> {
      this.calls.push('COMMIT');
      if (this.commitError) throw this.commitError;
      this.completed = true;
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
   * A pool that hands out a fresh connection (and a fresh transaction over it)
   * per acquire and records how each was released. `connections[i]` is the
   * connection of attempt `i + 1`, `transactions[i]` its transaction, and
   * `disposed[i]` is `true` when attempt `i + 1`'s connection was marked
   * `__knex__disposed` before release.
   */
  function pooledKnex(options: { count?: number } = {}): {
    knex: Knex;
    connections: Array<Record<string, unknown>>;
    transactions: FakeTransaction[];
    disposed: boolean[];
    released: number[];
    newTransaction: (index: number) => FakeTransaction;
  } {
    const count = options.count ?? 1;
    const connections: Array<Record<string, unknown>> = Array.from({ length: count }, (_, index) => ({ connection: index }));
    const transactions: FakeTransaction[] = [];
    const newTransaction = (index: number) => {
      const trx = transactions[index] ?? new FakeTransaction();
      transactions[index] = trx;
      return trx;
    };
    const disposed: boolean[] = [];
    const released: number[] = [];
    let acquired = 0;
    const client = {
      acquireConnection: async () => connections[acquired++],
      releaseConnection: async (connection: Record<string, unknown>) => {
        const index = connections.indexOf(connection);
        disposed[index] = connection.__knex__disposed === true;
        released.push(index);
      },
    };
    const transaction = async (_container: undefined, config: { connection: Record<string, unknown> }) => {
      assert.ok(config.connection, "the transaction runs on the request's own connection");
      return newTransaction(connections.indexOf(config.connection));
    };
    return { knex: { client, transaction } as unknown as Knex, connections, transactions, disposed, released, newTransaction };
  }

  /**
   * The request opens a connection of its own and runs its transaction on it,
   * so the driver states the `BEGIN` and the end there. `connection` is the
   * object handed to the pool on release, so tests can inspect its disposal
   * mark.
   */
  function fakeKnex(trx: FakeTransaction, connection: Record<string, unknown> = { connection: true }): Knex {
    const client = {
      acquireConnection: async () => connection,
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
    // The variables are cleared and the role reset before the connection
    // returns to the pool, and the transaction ends after that.
    const lines = trx.calls;
    assert.match(lines[0] ?? '', /^SET @jwt_claims = \?/);
    assert.equal(lines[1], 'SET ROLE `web_user`');
    assert.equal(lines[2], 'SET ROLE NONE');
    assert.match(lines[3] ?? '', /SET @jwt_claims = NULL/);
    assert.equal(lines[4], "COMMIT");
  });

  it('resets the MySQL role when the handler throws', async () => {
    const trx = new FakeTransaction();
    const session = new MysqlSession();
    await assert.rejects(
      withRequestContext(fakeKnex(trx), session, CONTEXT, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.ok(trx.calls.some((call) => call === 'SET ROLE NONE'), 'the role must be reset');
    assert.equal(trx.calls[trx.calls.length - 1], 'ROLLBACK');
  });

  it('discards the MySQL connection when SET ROLE fails, after trying SET ROLE NONE', async () => {
    // A `SET ROLE` that throws may have been applied by the server before the
    // driver saw the error (or its reply was lost): the reset must still run
    // `SET ROLE NONE`, and the connection must not be released for reuse.
    const trx = new FakeTransaction();
    trx.failRaw = /^SET ROLE `web_user`$/;
    const session = new MysqlSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1),
      /raw failed: SET ROLE `web_user`/,
    );
    assert.ok(trx.calls.includes('SET ROLE NONE'), 'the failed SET ROLE is still followed by SET ROLE NONE');
    assert.match(trx.calls.at(-2) ?? '', /SET @jwt_claims = NULL/);
    assert.equal(trx.calls.at(-1), 'ROLLBACK');
    assert.equal(connection.__knex__disposed, true, 'a connection with an unknown role must be discarded');
  });

  it('discards the MySQL connection when the role reset fails after a failed SET ROLE', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /SET ROLE/;
    const session = new MysqlSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1),
      /raw failed: SET ROLE `web_user`/,
    );
    // The role reset was tried on both paths (success and error) and failed
    // both ways, so the connection is discarded rather than pooled.
    assert.equal(connection.__knex__disposed, true);
  });

  it('discards the MySQL connection when the role reset cannot restore default roles', async () => {
    // SET ROLE NONE rejected and the SET ROLE DEFAULT fallback failing too: the
    // session role is unknown, so the connection must not be pooled even if
    // the user variables were cleared.
    const failingSession = new MysqlSession();
    const failingTrx = new FakeTransaction();
    failingTrx.failRaw = /SET ROLE NONE|SET ROLE DEFAULT/;
    const connection: Record<string, unknown> = { connection: true };
    await withRequestContext(fakeKnex(failingTrx, connection), failingSession, CONTEXT, async () => 1);
    assert.ok(failingTrx.calls.includes('SET ROLE DEFAULT'), 'the fallback was tried');
    assert.ok(failingTrx.calls.some((call) => /SET @jwt_claims = NULL/.test(call)), 'the variables are cleared too');
    assert.equal(connection.__knex__disposed, true, 'an un-resettable role must discard the connection');
  });

  it('does not reuse the connection for the CockroachDB retry once apply ran on it', async () => {
    // The retry is only safe on a connection the failed attempt never touched
    // (or one whose state was fully reverted). An aborted transaction cannot
    // run `reset` (the driver rejects statements in the aborted transaction in
    // production, the fake does not), so the attempt is disposed and the next
    // attempt runs on a fresh connection.
    const pool = pooledKnex({ count: 2 });
    const aborted = new FakeTransaction();
    aborted.failRaw = /select set_config/;
    aborted.raw = async function (this: FakeTransaction, sql: string): Promise<unknown[]> {
      const statement = sql.replace(/\s+/g, ' ').trim();
      this.calls.push(statement);
      if (/select set_config/.test(statement)) {
        const error = new Error('current transaction is aborted, commands ignored until end of transaction block');
        (error as { code?: string }).code = '25P02';
        throw error;
      }
      return [];
    };
    pool.transactions[0] = aborted;
    const session = new PostgresSession(true);
    const result = await withRequestContext(pool.knex, session, CONTEXT, async () => 7);
    assert.equal(result, 7);
    assert.equal(pool.transactions.length, 2, 'the retry ran on a second connection');
    assert.equal(pool.disposed[0], true, 'the connection of the failed attempt is discarded');
    assert.equal(pool.disposed[1], false, 'the successful attempt keeps its connection');
    assert.deepEqual(pool.released, [0, 1]);
  });

  it('does not retry an aborted transaction for engines that do not retry', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /^SET ROLE `web_user`$/;
    const session = new MysqlSession();
    const pool = pooledKnex({ count: 2 });
    pool.transactions[0] = trx;
    await assert.rejects(withRequestContext(pool.knex, session, CONTEXT, async () => 1), /raw failed/);
    assert.equal(pool.transactions.length, 1, 'no retry for MySQL');
    assert.equal(pool.disposed[0], true, 'the connection is discarded');
  });

  it('discards the MSSQL connection when EXECUTE AS USER fails, after trying REVERT', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /^EXECUTE AS USER/;
    const session = new MssqlSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1),
      /raw failed: EXECUTE AS USER/,
    );
    assert.ok(trx.calls.some((call) => /REVERT/.test(call)), 'a failed impersonation is still reverted');
    assert.equal(connection.__knex__disposed, true, 'a connection with an unknown impersonation must be discarded');
  });

  it('discards the Redshift connection when SET SESSION AUTHORIZATION fails, after trying RESET', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /^SET SESSION AUTHORIZATION/;
    const session = new RedshiftSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1),
      /raw failed: SET SESSION AUTHORIZATION/,
    );
    assert.ok(trx.calls.includes('RESET SESSION AUTHORIZATION'), 'a failed switch is still reset');
    assert.equal(connection.__knex__disposed, true, 'a connection with an unknown session user must be discarded');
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

  it('resets the Redshift session user before commit, and re-runs reset when the handler fails', async () => {
    const trx = new FakeTransaction();
    trx.commitError = new Error('deferred constraint violated');
    const session = new RedshiftSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1),
      /deferred constraint violated/,
    );
    // The reset runs before the commit attempt and the commit failure is
    // surfaced; the connection is only discarded if reset itself failed.
    assert.equal(trx.calls.filter((call) => call === 'RESET SESSION AUTHORIZATION').length, 1);
    assert.ok(trx.calls.indexOf('RESET SESSION AUTHORIZATION') < trx.calls.indexOf('COMMIT'));
    assert.equal(connection.__knex__disposed, undefined, 'successful reset keeps the connection');

    // Now a request whose reset fails: the failure marks the connection for
    // destruction instead of handing a role-switched connection to the pool.
    const trx2 = new FakeTransaction();
    trx2.failRaw = /RESET SESSION AUTHORIZATION/;
    const session2 = new RedshiftSession();
    const connection2: Record<string, unknown> = { connection: true };
    await withRequestContext(fakeKnex(trx2, connection2), session2, CONTEXT, async () => 1);
    assert.equal(trx2.calls.filter((call) => /RESET SESSION AUTHORIZATION/.test(call)).length, 1);
    assert.equal(connection2.__knex__disposed, true);
  });

  it('marks the connection disposed when the Redshift reset fails', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /RESET SESSION AUTHORIZATION/;
    const session = new RedshiftSession();
    const connection: Record<string, unknown> = { connection: true };
    const result = await withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1);
    assert.equal(result, 1);
    assert.equal(connection.__knex__disposed, true, 'a connection with an un-reverted role must be discarded');
  });

  it('marks the connection disposed when the MSSQL REVERT fails', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /REVERT/;
    const session = new MssqlSession();
    const connection: Record<string, unknown> = { connection: true };
    const result = await withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1);
    assert.equal(result, 1);
    assert.equal(connection.__knex__disposed, true, 'a connection with an un-reverted impersonation must be discarded');
  });

  it('marks the connection disposed when the MSSQL session-context reset fails', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /sp_set_session_context @key = \?, @value = NULL/;
    const session = new MssqlSession();
    const connection: Record<string, unknown> = { connection: true };
    const result = await withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1);
    assert.equal(result, 1);
    assert.equal(connection.__knex__disposed, true, 'a connection with stale session context must be discarded');
  });

  it('clears the Oracle context before commit, and keeps the connection', async () => {
    const trx = new FakeTransaction();
    const session = new OracleSession();
    const connection: Record<string, unknown> = { connection: true };
    const result = await withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1);
    assert.equal(result, 1);
    const lines = trx.calls;
    assert.equal(lines.filter((line) => line === 'BEGIN anygrest_ctx.clear_namespace(?); END;').length, 1);
    assert.ok(
      lines.indexOf('BEGIN anygrest_ctx.clear_namespace(?); END;') < lines.indexOf('COMMIT'),
      'the claims are cleared before the connection is released',
    );
    assert.equal(connection.__knex__disposed, undefined, 'successful reset keeps the connection');
  });

  it('marks the connection disposed when the Oracle clear_namespace fails', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /clear_namespace/;
    const session = new OracleSession();
    const connection: Record<string, unknown> = { connection: true };
    const result = await withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1);
    assert.equal(result, 1);
    assert.equal(trx.calls.filter((call) => /clear_namespace/.test(call)).length, 1, 'the failing reset is not retried on the success path');
    assert.equal(
      connection.__knex__disposed,
      true,
      'a connection whose claims could not be cleared must be discarded, not pooled',
    );
  });

  it('discards the connection when the Oracle clear_namespace fails and the handler also throws', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /clear_namespace/;
    const session = new OracleSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(connection.__knex__disposed, true);
    assert.equal(trx.calls[trx.calls.length - 1], 'ROLLBACK');
  });

  it('discards the connection when a partial Oracle context write cannot be cleared after the set_value failure', async () => {
    // `jwt_claims` lands, then `request_method` fails with something other
    // than a missing package: `apply` throws after the claims are already in
    // the session. The error path calls reset, and that reset also fails here.
    const trx = new FakeTransaction();
    trx.raw = (async (sql: string, bindings?: unknown[]): Promise<unknown[]> => {
      trx.calls.push(sql.replace(/\s+/g, ' ').trim());
      if (/set_value/.test(sql) && bindings?.[1] === 'request_method') {
        throw new Error('ORA-01031: insufficient privileges');
      }
      if (/clear_namespace/.test(sql)) throw new Error('ORA-01031: insufficient privileges');
      return [];
    }) as (sql: string, bindings?: unknown[]) => Promise<unknown[]>;
    const session = new OracleSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1),
      /ORA-01031/,
    );
    assert.ok(trx.calls.includes('BEGIN anygrest_ctx.set_value(?, ?, ?); END;'), 'the claims were written before the failure');
    assert.ok(trx.calls.includes('BEGIN anygrest_ctx.clear_namespace(?); END;'), 'the error path tried to clear the partial write');
    assert.equal(connection.__knex__disposed, true, 'claims that could not be cleared must not reach another request');
    assert.equal(trx.calls[trx.calls.length - 1], 'ROLLBACK');
  });

  it('clears a partial Oracle context write on the error path and keeps the connection when the cleanup succeeds', async () => {
    const trx = new FakeTransaction();
    trx.raw = (async (sql: string, bindings?: unknown[]): Promise<unknown[]> => {
      trx.calls.push(sql.replace(/\s+/g, ' ').trim());
      if (/set_value/.test(sql) && bindings?.[1] === 'request_method') {
        throw new Error('ORA-01031: insufficient privileges');
      }
      return [];
    }) as (sql: string, bindings?: unknown[]) => Promise<unknown[]>;
    const session = new OracleSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => 1),
      /ORA-01031/,
    );
    // `jwt_claims` was written and `request_method` failed, so the request
    // never reached the handler: only the first key is pending.
    assert.deepEqual(
      trx.calls.filter((call) => /set_value/.test(call)).length,
      2,
      'jwt_claims then the failing request_method',
    );
    assert.ok(trx.calls.includes('BEGIN anygrest_ctx.clear_namespace(?); END;'), 'the error path cleared the partial write');
    // `apply` itself failed on a session-scoped engine: the connection may
    // carry a half-applied role/context (e.g. a lost reply), so it is always
    // discarded rather than trusted after a reset in an aborted transaction.
    assert.equal(connection.__knex__disposed, true, 'a connection whose apply failed is discarded');
    assert.equal(trx.calls[trx.calls.length - 1], 'ROLLBACK');
  });

  it('discards the connection when reset fails and the handler also throws', async () => {
    const trx = new FakeTransaction();
    trx.failRaw = /REVERT/;
    const session = new MssqlSession();
    const connection: Record<string, unknown> = { connection: true };
    await assert.rejects(
      withRequestContext(fakeKnex(trx, connection), session, CONTEXT, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(connection.__knex__disposed, true);
    assert.equal(trx.calls[trx.calls.length - 1], 'ROLLBACK');
  });

  it('wraps the pool validate so a disposed connection is destroyed on next acquire', async () => {
    const checked: unknown[] = [];
    const pool = {
      validate: (connection: unknown) => {
        checked.push(connection);
        return true;
      },
    };
    guardDisposedConnections(pool);
    const bad = { __knex__disposed: true };
    const good = {};
    assert.equal(pool.validate(bad), false, 'disposed connections are rejected by the pool');
    assert.equal(pool.validate(good), true, 'healthy connections keep the original answer');
    assert.deepEqual(checked, [good], 'original validate is only asked about healthy connections');
    // Idempotent: wrapping twice does not double the original validation.
    guardDisposedConnections(pool);
    assert.equal(pool.validate(good), true);
    assert.equal(checked.length, 2);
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
