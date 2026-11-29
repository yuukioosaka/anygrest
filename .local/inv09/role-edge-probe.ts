/**
 * Probe: claim/role rendering edge cases through the real app (SQLite), e.g.
 * `"role": "admin,authenticated"` which PostgREST sends as `set local role "admin,authenticated"`.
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
  const app = await createAnygrest({ knex: db, dialect: 'sqlite' }, { jwt: { secret: 'potato', anonymousRole: 'anon' } });
  for (const role of ['admin,authenticated', '', 42, ['a', 'b'], null]) {
    const res = await app.app.fetch(new Request('http://localhost/posts?select=id', { headers: { authorization: `Bearer ${hs({ role })}` } }));
    console.log(`role=${JSON.stringify(role)} ->`, res.status, (await res.text()).slice(0, 90));
  }
  await app.close();
  await db.destroy();
}
main().catch((e) => { console.error(e); process.exit(1); });
