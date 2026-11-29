/**
 * Probe: request context — SQLite behaviour (no session context) and the
 * exact statements each engine emits, incl. preRequest ordering and
 * role-switch failures. Uses recording fake transactions for the engines
 * that need a server.
 */
process.env.ANYGREST_SERVE = 'false';
import { createHmac } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { createAnygrest, type Anygrest } from '../../src/app.ts';
import { seedDemo } from '../../src/demo.ts';
import { PostgresSession, MysqlSession, withRequestContext, type RequestContext } from '../../src/db/session.ts';
import { connectDatabase, normalizeDialect } from '../../src/db/knex.ts';

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function hs(claims: Record<string, unknown>, secret = 'potato'): string {
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify(claims));
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64(sig)}`;
}
const auth = (claims: Record<string, unknown>) => ({ headers: { authorization: `Bearer ${hs(claims)}` } });

async function main(): Promise<void> {
  const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await seedDemo(db);

  // ---- SQLite: does any request context exist? ----
  const logs: string[] = [];
  db.on('query', (q: { sql: string; bindings?: unknown[] }) => logs.push(q.sql.replace(/\s+/g, ' ').trim().slice(0, 160)));
  const app = await createAnygrest({ knex: db, dialect: 'sqlite' }, { jwt: { secret: 'potato', anonymousRole: 'anon' } });

  logs.length = 0;
  const r1 = await app.app.fetch(new Request('http://localhost/posts?select=id,title', auth({ role: 'service_role', sub: 'u1' })));
  console.log('## SQLite: request as role=service_role');
  console.log('status:', r1.status, 'body:', (await r1.text()).slice(0, 120));
  console.log('sql issued:', JSON.stringify(logs));
  console.log('any BEGIN/COMMIT?', logs.filter((s) => /^begin|^commit|^rollback/i.test(s)));

  // connection concurrency: 6 parallel requests with different roles
  logs.length = 0;
  const many = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      app.app.fetch(new Request('http://localhost/posts?select=id', auth({ role: `role_${i}`, sub: `u${i}` }))),
    ),
  );
  console.log('## SQLite parallel roles statuses:', many.map((r) => r.status));
  await Promise.all(many.map((r) => r.text()));

  // ---- read uncommitted data inside a "request" on SQLite? default isolation ----
  const journal = await db.raw('PRAGMA journal_mode');
  console.log('## SQLite journal_mode:', JSON.stringify(journal));

  // ---- preRequest on SQLite: silently skipped ----
  const pre = await createAnygrest({ knex: db, dialect: 'sqlite' }, { preRequest: 'reject_everything' });
  const r2 = await pre.app.fetch(new Request('http://localhost/posts?select=id'));
  console.log('## SQLite preRequest=reject_everything ->', r2.status, (await r2.text()).slice(0, 80));
  await pre.close();

  // ---- recording transaction: full statement ordering (PG) ----
  const calls: string[] = [];
  const fakeTrx = {
    transaction: async () => fakeTrx,
    raw(sql: string, bindings?: unknown[]) {
      calls.push(`${sql.replace(/\s+/g, ' ').trim()} ${JSON.stringify(bindings ?? [])}`.slice(0, 200));
      return Promise.resolve([]);
    },
    isCompleted: () => false,
    commit: async () => undefined,
    rollback: async () => undefined,
  } as unknown as Knex.Transaction;
  const fakeKnex = { transaction: async () => fakeTrx } as unknown as Knex;
  const ctx: RequestContext = { claims: { sub: 'u1', role: 'authenticated' }, role: 'authenticated', method: 'GET', path: '/posts', headers: {}, cookies: {} };
  await withRequestContext(fakeKnex, new PostgresSession(false), ctx, async () => undefined);
  console.log('## PG statements for one request:');
  for (const c of calls) console.log('   ', c);

  // ---- role switch failure: what error surfaces? ----
  const failing = new PostgresSession(false);
  let caught: unknown;
  await withRequestContext(fakeKnex, failing, { ...ctx, role: 'no_such_role' }, async () => undefined).catch((e) => (caught = e));
  console.log('## (role failure surface is via translateDbError; see errors probe)');

  // ---- identifiers: injection attempt in the role claim ----
  for (const role of ['role"; drop table x; --', 'Role With Spaces', 'rôle']) {
    const c: string[] = [];
    const t = { raw: (sql: string) => { c.push(sql); return Promise.resolve([]); } } as unknown as Knex.Transaction;
    try {
      await new PostgresSession(false).apply(t, { ...ctx, role });
      console.log(`## PG role ${JSON.stringify(role)} ->`, JSON.stringify(c[c.length - 1]));
    } catch (e) {
      console.log(`## PG role ${JSON.stringify(role)} -> THROW`, (e as Error).message);
    }
  }
  for (const role of ['role"; drop table x; --', 'Role With Spaces']) {
    const c: string[] = [];
    const t = { raw: (sql: string) => { c.push(sql); return Promise.resolve([]); } } as unknown as Knex.Transaction;
    await new MysqlSession().apply(t, { ...ctx, role });
    console.log(`## MySQL role ${JSON.stringify(role)} -> role never used; statements use @vars only:`, c.length);
  }

  // ---- dialect normalization sanity ----
  console.log('## normalizeDialect oracle:', JSON.stringify(normalizeDialect('oracle')));
  console.log('## connectDatabase returns dialect:', (() => { const { knex: k } = connectDatabase({ client: 'postgres', connection: {} } as never); void k; return 'ok'; })());

  await app.close();
  await db.destroy();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
