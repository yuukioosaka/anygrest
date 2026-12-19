import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHmac } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import { seedDemo } from '../src/demo.ts';

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function token(claims: Record<string, unknown>, secret = 'potato'): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify(claims));
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${base64Url(signature)}`;
}

function auth(jwt: string): RequestInit {
  return { headers: { authorization: `Bearer ${jwt}` } };
}

describe('JWT authentication over SQLite', () => {
  let db: Knex;
  let anygrest: Anygrest;

  before(async () => {
    process.env.ANYGREST_SERVE = 'false';
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await seedDemo(db);
    anygrest = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { secret: 'potato', anonymousRole: 'anon' }, clientErrorVerbosity: 'verbose' },
    );
  });

  after(async () => {
    await anygrest.close();
  });

  it('treats a request without a token as anonymous when an anonymousRole exists (A2)', async () => {
    // PostgREST runs a tokenless request as `db-anon-role` — it never asks for
    // a token then (`Auth/Jwt.hs:119-121`); this is what apikey-only
    // `@supabase/supabase-js` calls rely on.
    const response = await anygrest.app.fetch(new Request('http://localhost/posts'));
    assert.equal(response.status, 200);
  });

  it('sends WWW-Authenticate for an invalid token (A4, A4b)', async () => {
    const response = await anygrest.app.fetch(new Request('http://localhost/posts', auth('not-a-token')));
    assert.equal(response.status, 401);
    const body = (await response.json()) as { code: string; message: string };
    assert.equal(body.code, 'PGRST301');
    assert.equal(body.message, 'Expected 3 parts in JWT; got 1');
    // PostgREST Error.hs:642,692-694
    assert.equal(
      response.headers.get('www-authenticate'),
      'Bearer error="invalid_token", error_description="Expected 3 parts in JWT; got 1"',
    );
  });

  it('answers a bare Bearer with PGRST301 rather than treating it as anonymous', async () => {
    const response = await anygrest.app.fetch(
      new Request('http://localhost/posts', { headers: { authorization: 'Bearer' } }),
    );
    assert.equal(response.status, 401);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, 'PGRST301');
  });

  it('rejects a token signed with another secret (PGRST301, Error.hs:657)', async () => {    const response = await anygrest.app.fetch(
      new Request('http://localhost/posts', auth(token({ role: 'web_user' }, 'wrong'))),
    );
    assert.equal(response.status, 401);
    const body = (await response.json()) as { code: string; message: string; details: string };
    assert.equal(body.code, 'PGRST301');
    // jose's `Jwt.decode` swallows a bad signature into one KeyError
    // (`Jose/Jwt.hs`, ErrorSpec.hs:86-98).
    assert.equal(body.message, 'No suitable key or wrong key type');
    assert.equal(body.details, 'None of the keys was able to decode the JWT');
  });

  it('rejects an expired token (PGRST303)', async () => {
    // Outside PostgREST's 30 s skew (Auth/Jwt.hs:69).
    const expired = Math.floor(Date.now() / 1000) - 60;
    const response = await anygrest.app.fetch(
      new Request('http://localhost/posts', auth(token({ role: 'web_user', exp: expired }))),
    );
    assert.equal(response.status, 401);
    const body = (await response.json()) as { code: string; message: string };
    assert.equal(body.code, 'PGRST303');
    assert.equal(body.message, 'JWT expired');
    assert.equal(
      response.headers.get('www-authenticate'),
      'Bearer error="invalid_token", error_description="JWT expired"',
    );
  });

  it('accepts a valid token and keeps the PostgREST API working', async () => {
    const response = await anygrest.app.fetch(
      new Request('http://localhost/posts?select=id,users(name)&order=id', auth(token({ role: 'web_user', sub: 'u1' }))),
    );
    assert.equal(response.status, 200);
    const rows = (await response.json()) as Array<{ users: { name: string } }>;
    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.users.name, 'Ada Lovelace');
  });

  it('allows anonymous requests when jwt.required is false', async () => {
    const relaxed = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { secret: 'potato', anonymousRole: 'anon', required: false } },
    );
    const response = await relaxed.app.fetch(new Request('http://localhost/posts?select=id'));
    assert.equal(response.status, 200);
  });

  it('rejects an invalid token with 401 even when jwt.required is false', async () => {
    // `required: false` only relaxes a *missing* token: one that is sent and
    // cannot be verified is still 401 PGRST301, never the anonymous role.
    const relaxed = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { secret: 'potato', anonymousRole: 'anon', required: false } },
    );
    const response = await relaxed.app.fetch(
      new Request('http://localhost/posts?select=id', auth(token({ role: 'web_user' }, 'other-secret'))),
    );
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST301');
  });

  it('answers a token on a server without jwt-secret with PGRST300', async () => {
    const secretless = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { anonymousRole: 'anon', required: false } },
    );
    const response = await secretless.app.fetch(new Request('http://localhost/posts', auth(token({ role: 'web_user' }))));
    assert.equal(response.status, 500);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST300');
  });

  it('authenticates through a custom verifier', async () => {
    // The token is decoded like PostgREST does (3 parts, JWS, claims); the
    // custom verifier decides whether the signature is acceptable.
    const accepted = token({ sub: 'shared' }, 'anything');
    const custom = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { verifier: { verify: (value) => (value === accepted ? { role: 'web_user' } : null) }, anonymousRole: 'anon' } },
    );
    const ok = await custom.app.fetch(new Request('http://localhost/posts?select=id', auth(accepted)));
    assert.equal(ok.status, 200);
    const rejected = await custom.app.fetch(new Request('http://localhost/posts?select=id', auth(token({ sub: 'other' }, 'anything'))));
    assert.equal(rejected.status, 401);
  });

  it('resolves the role from a nested claim path', async () => {
    const nested = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { secret: 'potato', roleClaimKey: '$.app_metadata.roles[0]', anonymousRole: 'anon' } },
    );
    const response = await nested.app.fetch(
      new Request('http://localhost/posts?select=id', auth(token({ app_metadata: { roles: ['web_user'] } }))),
    );
    assert.equal(response.status, 200);
  });

  it('enforces the configured audience', async () => {
    const strict = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { secret: 'potato', audience: 'anygrest', anonymousRole: 'anon' } },
    );
    const bad = await strict.app.fetch(
      new Request('http://localhost/posts?select=id', auth(token({ role: 'web_user', aud: 'other' }))),
    );
    assert.equal(bad.status, 401);
    const good = await strict.app.fetch(
      new Request('http://localhost/posts?select=id', auth(token({ role: 'web_user', aud: 'anygrest' }))),
    );
    assert.equal(good.status, 200);
  });

  it('answers a token outside the audience with 401 PGRST303, never a database 403 (ErrorSpec.hs:166-180)', async () => {
    const strict = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { secret: 'potato', audience: 'anygrest', anonymousRole: 'anon' }, clientErrorVerbosity: 'verbose' },
    );
    const response = await strict.app.fetch(
      new Request('http://localhost/posts?select=id', auth(token({ role: 'web_user', aud: 'other' }))),
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {
      code: 'PGRST303',
      details: null,
      hint: null,
      message: 'JWT not in audience',
    });
    assert.equal(response.headers.get('proxy-status'), 'PostgREST; error=PGRST303');
  });

  it('sends Proxy-Status: PostgREST; error=<code> on every error (Error.hs:88-90)', async () => {
    const response = await anygrest.app.fetch(new Request('http://localhost/no_such_table?select=id'));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('proxy-status'), 'PostgREST; error=PGRST205');
    const invalidPath = await anygrest.app.fetch(new Request('http://localhost/a/b/c'));
    assert.equal(invalidPath.status, 404);
    assert.equal(invalidPath.headers.get('proxy-status'), 'PostgREST; error=PGRST125');
  });

  it("hides details and hint by default and with client-error-verbosity 'minimal' (errorPayload)", async () => {
    const minimal = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { clientErrorVerbosity: 'minimal' },
    );
    const response = await minimal.app.fetch(new Request('http://localhost/no_such_table?select=id'));
    assert.equal(response.status, 404);
    // Only `code` and `message`, in that order (`ErrorPayload` `Minimal`).
    assert.equal(
      await response.text(),
      '{"code":"PGRST205","message":"Could not find the table \'public.no_such_table\' in the schema cache"}',
    );
    // The default (unset clientErrorVerbosity) is `minimal` too.
    const byDefault = await createAnygrest({ knex: db, dialect: 'sqlite' }, {});
    const defaultResponse = await byDefault.app.fetch(new Request('http://localhost/no_such_table?select=id'));
    assert.equal(defaultResponse.status, 404);
    assert.equal(
      await defaultResponse.text(),
      '{"code":"PGRST205","message":"Could not find the table \'public.no_such_table\' in the schema cache"}',
    );
  });
});
