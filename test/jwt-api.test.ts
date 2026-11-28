import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHmac } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { createAnygrest, type Anygrest } from '../src/app.ts';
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
      { jwt: { secret: 'potato', anonymousRole: 'anon' } },
    );
  });

  after(async () => {
    await anygrest.close();
  });

  it('rejects requests without a token (PGRST301)', async () => {
    const response = await anygrest.app.fetch(new Request('http://localhost/posts'));
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST301');
  });

  it('rejects a token signed with another secret (PGRST303)', async () => {
    const response = await anygrest.app.fetch(
      new Request('http://localhost/posts', auth(token({ role: 'web_user' }, 'wrong'))),
    );
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST303');
  });

  it('rejects an expired token (PGRST303)', async () => {
    const expired = Math.floor(Date.now() / 1000) - 60;
    const response = await anygrest.app.fetch(
      new Request('http://localhost/posts', auth(token({ role: 'web_user', exp: expired }))),
    );
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST303');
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

  it('authenticates through a custom verifier', async () => {
    const custom = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: { verifier: { verify: (value) => (value === 'shared' ? { role: 'web_user' } : null) } } },
    );
    const ok = await custom.app.fetch(new Request('http://localhost/posts?select=id', auth('shared')));
    assert.equal(ok.status, 200);
    const rejected = await custom.app.fetch(new Request('http://localhost/posts?select=id', auth('other')));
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
});
