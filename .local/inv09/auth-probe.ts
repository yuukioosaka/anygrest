/**
 * Probe: JWT verification / role resolution / error shape / CORS / apikey
 * over in-memory SQLite. Prints status, selected headers and body per case.
 */
process.env.ANYGREST_SERVE = 'false';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { createAnygrest, type Anygrest, type AnygrestOptions } from '../../src/app.ts';
import { seedDemo } from '../../src/demo.ts';

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function hs(claims: Record<string, unknown>, alg: 'HS256' | 'HS384' | 'HS512' = 'HS256', secret = 'potato'): string {
  const header = b64(JSON.stringify({ alg, typ: 'JWT' }));
  const payload = b64(JSON.stringify(claims));
  const hash = alg === 'HS256' ? 'sha256' : alg === 'HS384' ? 'sha384' : 'sha512';
  const sig = createHmac(hash, secret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64(sig)}`;
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const { privateKey: ecPriv, publicKey: ecPub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ES_PEM = ecPub.export({ type: 'spki', format: 'pem' }).toString();

function rs(claims: Record<string, unknown>, alg: 'RS256' = 'RS256', key = privateKey): string {
  const header = b64(JSON.stringify({ alg, typ: 'JWT' }));
  const payload = b64(JSON.stringify(claims));
  const sig = sign('sha256', Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${b64(sig)}`;
}
function es(claims: Record<string, unknown>): string {
  const header = b64(JSON.stringify({ alg: 'ES256', typ: 'JWT' }));
  const payload = b64(JSON.stringify(claims));
  const sig = sign('sha256', Buffer.from(`${header}.${payload}`), { key: ecPriv, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${b64(sig)}`;
}

let db: Knex;
const apps: Anygrest[] = [];

async function make(opts: AnygrestOptions): Promise<Anygrest> {
  const app = await createAnygrest({ knex: db, dialect: 'sqlite' }, opts);
  apps.push(app);
  return app;
}

const shown = ['www-authenticate', 'vary', 'access-control-allow-origin', 'content-type'];

async function probe(label: string, app: Anygrest, url: string, init: RequestInit = {}): Promise<void> {
  const res = await app.app.fetch(new Request(url, init));
  const text = await res.text();
  const hdrs: Record<string, string | null> = {};
  for (const h of shown) hdrs[h] = res.headers.get(h);
  console.log(`\n### ${label}`);
  console.log('status:', res.status, 'headers:', JSON.stringify(hdrs));
  console.log('body:', text.slice(0, 400));
}

const now = Math.floor(Date.now() / 1000);

async function main(): Promise<void> {
  db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await seedDemo(db);

  // ---- A. required vs optional token (default when jwt configured) ----
  const required = await make({ jwt: { secret: 'potato', anonymousRole: 'anon' } });
  await probe('A1 no token, jwt.required unset (default)', required, 'http://localhost/posts?select=id');
  await probe('A1b no token, OPTIONS preflight', required, 'http://localhost/posts', {
    method: 'OPTIONS',
    headers: { origin: 'http://app.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,apikey' },
  });
  await probe('A1c no token, supabase-js style apikey only', required, 'http://localhost/posts?select=id', {
    headers: { apikey: 'some-anon-key-ignored' },
  });
  await probe('A1d GET / (openapi) without token', required, 'http://localhost/');
  await probe('A1e unknown table without token (404 vs 401 order)', required, 'http://localhost/nope');

  const optional = await make({ jwt: { secret: 'potato', anonymousRole: 'anon', required: false } });
  await probe('A2 no token, required:false', optional, 'http://localhost/posts?select=id');
  await probe('A2b required:false, apikey header only', optional, 'http://localhost/posts?select=id', {
    headers: { apikey: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.bad' },
  });
  await probe('A2c required:false, malformed bearer', optional, 'http://localhost/posts?select=id', {
    headers: { authorization: 'Bearer not-a-jwt' },
  });
  await probe('A2d authorization header without Bearer scheme', optional, 'http://localhost/posts?select=id', {
    headers: { authorization: hs({ role: 'web_user' }) },
  });

  // ---- B. algorithm handling ----
  const hsApp = await make({ jwt: { secret: 'potato', anonymousRole: 'anon' } });
  await probe('B1 HS256 valid', hsApp, 'http://localhost/posts?select=id', { headers: { authorization: `Bearer ${hs({ role: 'web_user' })}` } });
  await probe('B2 HS384 valid', hsApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${hs({ role: 'web_user' }, 'HS384')}` },
  });
  await probe('B3 HS512 valid', hsApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${hs({ role: 'web_user' }, 'HS512')}` },
  });
  await probe('B4 alg=none (empty signature)', hsApp, 'http://localhost/posts?select=id', {
    headers: {
      authorization: `Bearer ${b64(JSON.stringify({ alg: 'none' }))}.${b64(JSON.stringify({ role: 'service_role' }))}.`,
    },
  });
  await probe('B5 RS256 against an HS secret (alg confusion)', hsApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${rs({ role: 'service_role' })}` },
  });
  await probe('B6 lowercase alg hs256', hsApp, 'http://localhost/posts?select=id', {
    headers: {
      authorization: `Bearer ${b64(JSON.stringify({ alg: 'hs256' }))}.${b64(JSON.stringify({ role: 'web_user' }))}.x`,
    },
  });

  const rsApp = await make({ jwt: { publicKey: PUB_PEM, anonymousRole: 'anon' } });
  await probe('B7 RS256 with public key (default algs)', rsApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${rs({ role: 'web_user' })}` },
  });
  const esApp = await make({ jwt: { publicKey: ES_PEM, anonymousRole: 'anon' } });
  await probe('B8 ES256 with EC public key', esApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${es({ role: 'web_user' })}` },
  });
  await probe('B9 HS256 against a public-key verifier (downgrade)', esApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${hs({ role: 'service_role' })}` },
  });
  // secret + publicKey together: are both accepted?
  const both = await make({ jwt: { secret: 'potato', publicKey: PUB_PEM, anonymousRole: 'anon' } });
  await probe('B10 secret+publicKey, RS256 accepted?', both, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${rs({ role: 'web_user' })}` },
  });
  await probe('B10b secret+publicKey, HS256 accepted?', both, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${hs({ role: 'web_user' })}` },
  });
  // RS256 token signed by a different key
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await probe('B11 RS256 wrong key', rsApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${rs({ role: 'web_user' }, 'RS256', other.privateKey as never)}` },
  });

  // ---- C. claim validation ----
  const claimsApp = hsApp;
  const tok = (claims: Record<string, unknown>) => ({ headers: { authorization: `Bearer ${hs(claims)}` } });
  await probe('C1 expired', claimsApp, 'http://localhost/posts?select=id', tok({ role: 'web_user', exp: now - 10 }));
  await probe('C2 exp exactly now', claimsApp, 'http://localhost/posts?select=id', tok({ role: 'web_user', exp: now }));
  await probe('C3 nbf future', claimsApp, 'http://localhost/posts?select=id', tok({ role: 'web_user', nbf: now + 120 }));
  await probe('C4 iat future', claimsApp, 'http://localhost/posts?select=id', tok({ role: 'web_user', iat: now + 120 }));
  await probe('C5 exp as string', claimsApp, 'http://localhost/posts?select=id', tok({ role: 'web_user', exp: String(now - 10) }));
  await probe('C6 exp non-numeric "soon"', claimsApp, 'http://localhost/posts?select=id', tok({ role: 'web_user', exp: 'soon' }));
  await probe('C7 array payload', claimsApp, 'http://localhost/posts?select=id', {
    headers: {
      authorization: `Bearer ${b64(JSON.stringify({ alg: 'HS256' }))}.${b64(JSON.stringify(['role']))}.${b64(
        createHmac('sha256', 'potato').update(`${b64(JSON.stringify({ alg: 'HS256' }))}.${b64(JSON.stringify(['role']))}`).digest(),
      )}`,
    },
  });
  await probe('C8 claims bear no token in error (wrong secret)', claimsApp, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${hs({ role: 'web_user', email: 'secret@example.com' }, 'HS256', 'wrong')}` },
  });
  await probe('C9 expired token error body (leak check)', claimsApp, 'http://localhost/posts?select=id', tok({ role: 'web_user', email: 'secret@example.com', exp: now - 10 }));

  const aud = await make({ jwt: { secret: 'potato', anonymousRole: 'anon', audience: 'authenticated' } });
  await probe('C10 aud array containing expected', aud, 'http://localhost/posts?select=id', tok({ role: 'web_user', aud: ['other', 'authenticated'] }));
  await probe('C11 aud missing when configured', aud, 'http://localhost/posts?select=id', tok({ role: 'web_user' }));
  await probe('C12 aud wrong', aud, 'http://localhost/posts?select=id', tok({ role: 'web_user', aud: 'other' }));

  // no secret configured at all: decodeClaims path
  const unverified = await make({ jwt: { anonymousRole: 'anon' } });
  await probe('C13 jwt without secret: unsigned HS token trusted?', unverified, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${hs({ role: 'service_role' }, 'HS256', 'anything')}` },
  });
  await probe('C14 jwt without secret: alg=none token trusted?', unverified, 'http://localhost/posts?select=id', {
    headers: { authorization: `Bearer ${b64(JSON.stringify({ alg: 'none' }))}.${b64(JSON.stringify({ role: 'service_role' }))}.` },
  });

  // ---- D. role resolution ----
  const roleApp = await make({ jwt: { secret: 'potato', anonymousRole: 'anon', roleClaimKey: '$.role' } });
  await probe('D1 token without role claim falls back to anonymousRole', roleApp, 'http://localhost/posts?select=id', tok({ sub: 'u1' }));
  const noAnon = await make({ jwt: { secret: 'potato' } });
  await probe('D2 token without role claim, no anonymousRole', noAnon, 'http://localhost/posts?select=id', tok({ sub: 'u1' }));
  const mapped = await make({ jwt: { secret: 'potato', anonymousRole: 'anon', roles: { web_user: 'mapped_role' } } });
  await probe('D3 jwt.roles mapping (observable only via PG)', mapped, 'http://localhost/posts?select=id', tok({ role: 'web_user' }));
  const pathRole = await make({ jwt: { secret: 'potato', anonymousRole: 'anon', roleClaimKey: '$.app_metadata.role' } });
  await probe('D4 role not at default path, default key -> anon', pathRole, 'http://localhost/posts?select=id', tok({ role: 'service_role' }));
  await probe('D5 role path hits array index', pathRole, 'http://localhost/posts?select=id', tok({ app_metadata: { role: 'authenticated' } }));

  // ---- E. CORS / error headers ----
  await probe('E1 401 headers full', required, 'http://localhost/posts?select=id', { headers: { origin: 'http://app.example' } });
  await probe('E2 401 on bad token with Origin', required, 'http://localhost/posts?select=id', {
    headers: { origin: 'http://app.example', authorization: 'Bearer bad' },
  });
  await probe('E3 200 with Origin (CORS on success)', hsApp, 'http://localhost/posts?select=id', {
    headers: { origin: 'http://app.example', authorization: `Bearer ${hs({ role: 'web_user' })}` },
  });
  await probe('E4 404 unknown route without token', hsApp, 'http://localhost/nope/x');
  await probe('E5 OPTIONS on unknown table', hsApp, 'http://localhost/nope', { method: 'OPTIONS' });

  // ---- F. superset: what supabase-js sends ----
  await probe('F1 apikey + valid bearer', hsApp, 'http://localhost/posts?select=id', {
    headers: {
      apikey: 'anon-key',
      authorization: `Bearer ${hs({ role: 'authenticated' })}`,
      'x-client-info': 'supabase-js-web/2.119.2',
    },
  });
  await probe('F2 apikey + Authorization: Bearer <same apikey>', hsApp, 'http://localhost/posts?select=id', {
    headers: { apikey: 'anon-key', authorization: 'Bearer anon-key' },
  });

  // anygrest authenticate option
  const customAuth = await make({ authenticate: (req) => req.headers.get('apikey') === 'secret' });
  await probe('G1 options.authenticate false -> 401 shape', customAuth, 'http://localhost/posts?select=id');
  await probe('G2 options.authenticate true -> runs as db login (no role)', customAuth, 'http://localhost/posts?select=id', {
    headers: { apikey: 'secret' },
  });

  for (const a of apps) await a.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
