/**
 * Probe: CockroachDB 25P02 retry re-runs the handler. The session instance is
 * shared, and the first attempt may already have switched to the `anygrest.*`
 * GUC fallback; attempt 2 then writes the fallback names while the hook reads
 * `request.*`. Shows the statement sequence with a fake transaction.
 */
import type { Knex } from 'knex';
import { PostgresSession, withRequestContext, type RequestContext } from '../../src/db/session.ts';

const ctx: RequestContext = { claims: { sub: 'u1', role: 'authenticated' }, role: 'authenticated', method: 'GET', path: '/posts', headers: {}, cookies: {} };

const log: string[] = [];
const trx = {
  transaction: async () => trx,
  raw(sql: string, bindings?: unknown[]) {
    const text = `${sql} ${JSON.stringify(bindings ?? [])}`;
    log.push(text.slice(0, 200));
    if (/set_config\(\?, \?, true\)/.test(sql) && text.includes('"request.jwt.claims"') && !log.some((l) => l.includes('anygrest.jwt_claims'))) {
      return Promise.reject(Object.assign(new Error('invalid configuration parameter: request.jwt.claims'), { code: '22023' }));
    }
    return Promise.resolve([]);
  },
  isCompleted: () => false,
  commit: async () => undefined,
  rollback: async () => undefined,
} as unknown as Knex.Transaction;

let runs = 0;
await withRequestContext({ transaction: async () => trx } as unknown as Knex, new PostgresSession(true), ctx, async () => {
  runs++;
  if (runs === 1) throw Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'), { code: '25P02' });
  return 'ok';
});
console.log('handler runs:', runs);
for (const line of log) console.log('  ', line);
