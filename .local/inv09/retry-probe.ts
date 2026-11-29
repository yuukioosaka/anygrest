/**
 * Probe: does the request context leak on `withRequestContext` retries?
 * The CockroachDB retry loop re-uses the SAME DialectSession instance; when the
 * handler fails after the CockroachDB GUC fallback was applied (e.g. the
 * pre-request hook throws), attempt 2 writes `anygrest.*` GUCs instead of the
 * PostgREST `request.*` variables, so the pre-request hook / policies that read
 * `current_setting('request.headers')` see nothing. Recorded with a fake
 * transaction to show the statement sequence.
 */
import type { Knex } from 'knex';
import { PostgresSession, withRequestContext, type RequestContext } from '../../src/db/session.ts';

const ctx: RequestContext = {
  claims: { sub: 'u1', role: 'authenticated' },
  role: 'authenticated',
  method: 'GET',
  path: '/posts',
  headers: { 'x-pre': '1' },
  cookies: {},
};

function fakeTransaction(log: string[], rejects: Set<string>, abOrError: () => never) {
  const trx = {
    transaction: async () => trx,
    raw(sql: string, bindings?: unknown[]) {
      const text = `${sql} ${JSON.stringify(bindings ?? [])}`;
      log.push(text.slice(0, 120));
      if (/request\.jwt\.claims/.test(text) && rejects.size > 0 && !rejects.has('fallback')) {
        rejects.add('fallback');
        return Promise.reject(Object.assign(new Error('unrecognized configuration parameter "request.jwt.claims"'), { code: '42704' }));
      }
      return Promise.resolve([]);
    },
    isCompleted: () => false,
    commit: async () => undefined,
    rollback: async () => undefined,
  } as unknown as Knex.Transaction;
  void abOrError;
  return trx;
}

async function main(): Promise<void> {
  const log: string[] = [];
  const rejects = new Set<string>();
  const trx = fakeTransaction(log, rejects, () => undefined);
  const session = new PostgresSession(true);

  let hookRuns = 0;
  try {
    await withRequestContext({ transaction: async () => trx } as unknown as Knex, session, ctx, async () => {
      hookRuns++;
      if (hookRuns === 1) {
        // The pre-request hook aborts the transaction (25P02 on the next statement).
        throw Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'), { code: '25P02' });
      }
      return 'ok';
    });
  } catch (error) {
    console.log('final error:', (error as Error).message);
  }
  console.log('hook runs:', hookRuns);
  for (const line of log) console.log('  ', line);
}

main().catch((e) => { console.error(e); process.exit(1); });
