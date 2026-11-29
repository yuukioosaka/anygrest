/**
 * Probe: the real app over a broken PostgreSQL endpoint. The pool acquires a
 * connection only on the first query, so this exercises the request-context
 * apply stage (set_config / set local role) and the /rpc path that skips
 * options.preRequest. If a PostgreSQL server is reachable (PGURL), the same
 * run proves the RLS/role-switch probes.
 */
process.env.ANYGREST_SERVE = 'false';
import { createHmac } from 'node:crypto';
import type { Knex } from 'knex';
import { createAnygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function hs(claims: Record<string, unknown>, secret = 'potato'): string {
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify(claims));
  return `${header}.${payload}.${b64(createHmac('sha256', secret).update(`${header}.${payload}`).digest())}`;
}

const url = process.env.PGURL ?? 'postgres://authenticator:pw@127.0.0.1:59999/app';
const timeout = process.env.PGTIMEOUT ?? '1500ms';

async function main(): Promise<void> {
  const { knex, dialect } = connectDatabase({
    client: 'postgres',
    connection: url,
    options: { pool: { min: 0, max: 1 }, acquireConnectionTimeout: 1500, connectionTimeoutMillis: 1000, options: `-c statement_timeout=${timeout}` },
  });
  let app: Awaited<ReturnType<typeof createAnygrest>> | undefined;
  try {
    app = await createAnygrest({ knex, dialect }, {
      jwt: { secret: 'potato', anonymousRole: 'anon', required: false },
      preRequest: 'pre_request',
      debug: false,
    });
  } catch (e) {
    console.log('## createAnygrest failed (introspection needs the DB):', (e as Error).message.slice(0, 160));
    await knex.destroy().catch(() => undefined);
    return;
  }

  const requests: Array<[string, string, RequestInit]> = [
    ['table, valid token', 'GET', { headers: { authorization: `Bearer ${hs({ role: 'web_user', sub: 'u1' })}` } }],
    ['table, anon', 'GET', {}],
    ['rpc POST, valid token (preRequest configured)', 'POST', { headers: { authorization: `Bearer ${hs({ role: 'web_user', sub: 'u1' })}`, 'content-type': 'application/json' }, body: '{"a":1,"b":2}' }],
  ];
  for (const [label, method, init] of requests) {
    const started = Date.now();
    const res = await app.app.fetch(new Request(`http://localhost/${label.startsWith('rpc') ? 'rpc/add' : 'posts?select=id'}`, { method, ...init }));
    console.log(`## ${label} -> ${res.status} (${Date.now() - started}ms)`, (await res.text()).slice(0, 200));
  }

  // Without a token and without anonymousRole the connecting role is used:
  const noAnon = await createAnygrest({ knex, dialect }, { jwt: { secret: 'potato', required: false } });
  const res = await noAnon.app.fetch(new Request('http://localhost/posts?select=id'));
  console.log('## no anonymousRole, no token ->', res.status, (await res.text()).slice(0, 160));

  await app.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
