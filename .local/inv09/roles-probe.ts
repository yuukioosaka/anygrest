/**
 * Probe: role switch / translateDbError surface for permission failures,
 * plus preRequest statement generation and the role-mapping path.
 */
process.env.ANYGREST_SERVE = 'false';
import { createHmac } from 'node:crypto';
import knex from 'knex';
import { createAnygrest } from '../../src/app.ts';
import { seedDemo } from '../../src/demo.ts';
import { translateDbError } from '../../src/errors.ts';

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function hs(claims: Record<string, unknown>, secret = 'potato'): string {
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify(claims));
  return `${header}.${payload}.${b64(createHmac('sha256', secret).update(`${header}.${payload}`).digest())}`;
}

// ---- driver error -> HTTP surface ----
const cases: Array<[string, Record<string, unknown>]> = [
  ['PG role does not exist (22023)', { code: '22023', message: 'role "nope" does not exist' }],
  ['PG permission denied for role (42501)', { code: '42501', message: 'permission denied to set role "service_role"' }],
  ['MySQL SET ROLE not granted (3530)', { code: 'ER_SPECIFIC_ACCESS_DENIED_ERROR', errno: 1227, message: "Access denied; you need (at least one of) the SET USER privilege(s) for this operation" }],
  ['MSSQL EXECUTE AS USER failed (15517)', { code: 'EREQUEST', number: 15517, message: "Cannot execute as the database principal because the principal \"x\" does not exist" }],
  ['Oracle ORA-01924 role not granted', { code: 'ORA-01924', message: 'ORA-01924: role \'WEB_USER\' not granted or does not exist' }],
  ['Oracle ORA-01031 insufficient privileges', { code: 'ORA-01031', message: 'ORA-01031: insufficient privileges' }],
];
for (const [label, err] of cases) {
  const out = translateDbError({ ...err, code: String(err.code) }, 'postgres');
  console.log(`## ${label}\n   -> ${out.status} ${out.code} ${JSON.stringify(out.toJSON())}`);
}

async function main(): Promise<void> {
  const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await seedDemo(db);

  // preRequest statements per dialect: capture what would be sent by faking raw
  const statements: Record<string, string[]> = {};
  for (const dialect of ['postgres', 'cockroachdb', 'redshift', 'mssql', 'oracle', 'mysql', 'mariadb'] as const) {
    // Build the app against SQLite but with a fake dialect would introspect wrongly,
    // so instead exercise the wrapper directly through withRequestContext.
    const { sessionFor } = await import('../../src/db/session.ts');
    const session = sessionFor(dialect, {});
    const calls: string[] = [];
    const trx = {
      transaction: async () => trx,
      raw(sql: string) {
        calls.push(sql.replace(/\s+/g, ' ').trim());
        return Promise.resolve([]);
      },
      isCompleted: () => false,
      commit: async () => undefined,
      rollback: async () => undefined,
    };
    const { withRequestContext } = await import('../../src/db/session.ts');
    await withRequestContext({ transaction: async () => trx } as never, session, {
      claims: { role: 'web_user' }, role: 'web_user', method: 'GET', path: '/posts', headers: {}, cookies: {},
    }, async () => undefined);
    statements[dialect] = calls;
  }
  console.log('## statements per dialect');
  for (const [k, v] of Object.entries(statements)) console.log(`  ${k}:`, JSON.stringify(v.map((s) => s.slice(0, 90))));

  // ---- RPC: does it send anything auth-wise besides the transaction context? ----
  const app = await createAnygrest({ knex: db, dialect: 'sqlite' }, { jwt: { secret: 'potato', anonymousRole: 'anon', required: false } });
  for (const [method, url] of [
    ['GET', 'http://localhost/rpc/add?a=1&b=2'],
    ['POST', 'http://localhost/rpc/add'],
    ['PUT', 'http://localhost/rpc/add'],
    ['DELETE', 'http://localhost/rpc/add'],
  ] as const) {
    const res = await app.app.fetch(new Request(url, { method, headers: { authorization: `Bearer ${hs({ role: 'web_user' })}` }, ...(method === 'POST' ? { body: '{"a":1,"b":2}' } : {}) }));
    console.log(`## rpc ${method} -> ${res.status} ${JSON.stringify(res.headers.get('content-type'))} ${(await res.text()).slice(0, 100)}`);
  }

  await app.close();
  await db.destroy();
}

main().catch((e) => { console.error(e); process.exit(1); });
