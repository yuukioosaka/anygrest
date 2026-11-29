/**
 * Probe: full set_config bundle (all bindings) as emitted for PostgreSQL,
 * plus claim text rendering edge cases.
 *
 * Output to copy into the report is in setconfig-probe.out.txt. Note: the
 * fake transaction's `raw` receives bindings as passed, so the exact SQL text
 * (`select set_config(?, ?, true), ...`) is what `trx.raw` hands to Knex.
 */
import type { Knex } from 'knex';
import { PostgresSession, type RequestContext } from '../../src/db/session.ts';

const ctx: RequestContext = {
  claims: { sub: 'u1', role: 'authenticated', email: 'ada@example.com', exp: 1700000000 },
  role: 'authenticated',
  method: 'PATCH',
  path: '/posts?id=eq.1&select=*',
  headers: { 'user-agent': 'curl/8', authorization: 'Bearer abc.def.ghi', cookie: 'sessionId=abc; theme=dark' },
  cookies: { sessionId: 'abc', theme: 'dark' },
  timezone: 'Europe/Berlin',
};

const calls: Array<{ sql: string; bindings: unknown[] }> = [];
const trx = { raw: (sql: string, bindings?: unknown[]) => { calls.push({ sql, bindings: bindings ?? [] }); return Promise.resolve([]); } } as unknown as Knex.Transaction;

const session = new PostgresSession(false);
await session.apply(trx, ctx);
for (const call of calls) {
  console.log(call.sql.replace(/\s+/g, ' '));
  const pairs: string[] = [];
  for (let i = 0; i < call.bindings.length; i += 2) pairs.push(`${String(call.bindings[i])} = ${String(call.bindings[i + 1])}`);
  for (const p of pairs) console.log('   ', p.slice(0, 300));
}

console.log('\n## role absent (anon without anonymousRole):');
const c2: unknown[] = [];
const t2 = { raw: (sql: string, b?: unknown[]) => { c2.push([sql, b]); return Promise.resolve([]); } } as unknown as Knex.Transaction;
await new PostgresSession(false).apply(t2, { ...ctx, role: undefined, claims: {} });
console.log(JSON.stringify(c2));

