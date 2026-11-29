/**
 * Probe: one SQLite app that serves both /posts and a "secret" table, with a
 * role-based check attempted via options.authenticate. Shows that the
 * per-request role is never visible to user code.
 */
process.env.ANYGREST_SERVE = 'false';
import { createHmac } from 'node:crypto';
import knex from 'knex';
import { createAnygrest } from '../../src/app.ts';
import { seedDemo } from '../../src/demo.ts';

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function hs(claims: Record<string, unknown>, secret = 'potato'): string {
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify(claims));
  return `${header}.${payload}.${b64(createHmac('sha256', secret).update(`${header}.${payload}`).digest())}`;
}

async function main(): Promise<void> {
  const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await seedDemo(db);
  await db.raw('CREATE TABLE secrets (id INTEGER PRIMARY KEY, value TEXT)');
  await db('secrets').insert([{ value: 'top-secret' }]);

  const seen: string[] = [];
  // User code wants to expose `secrets` only to the service_role.
  const app = await createAnygrest(
    { knex: db, dialect: 'sqlite' },
    {
      jwt: { secret: 'potato', anonymousRole: 'anon' },
      authenticate: (req) => {
        seen.push(`authenticate(${new URL(req.url).pathname}) auth=${req.headers.get('authorization') ? 'yes' : 'no'}`);
        return true;
      },
    },
  );
  for (const role of ['anon', 'authenticated', 'service_role']) {
    const res = await app.app.fetch(new Request('http://localhost/secrets', { headers: { authorization: `Bearer ${hs({ role })}` } }));
    console.log(`role=${role} GET /secrets ->`, res.status, (await res.text()).slice(0, 80));
  }
  console.log('authenticate callback saw:', seen);
  await app.close();
  await db.destroy();
}
main().catch((e) => { console.error(e); process.exit(1); });
