/**
 * PostgREST authentication defaults (RC5, items A1, A1d, A1e, A1f, A2, A2b,
 * A4, A4b). Every expectation cites PostgREST v14 source:
 * `Auth/Jwt.hs` (decode + `checkForErrors` + `parseClaims`), `Auth/JwtCache.hs`
 * (`JwtSecretMissing`), `Error.hs:636-697` (status, code, message, header).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { createAnygrest, type Anygrest, type AnygrestOptions } from '../src/app.ts';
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

function unsigned(claims: Record<string, unknown>): string {
  return `${base64Url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${base64Url(JSON.stringify(claims))}.`;
}

function bearer(jwt: string): RequestInit {
  return { headers: { authorization: `Bearer ${jwt}` } };
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

type Api = { api: Anygrest; fetch: (url?: string, init?: RequestInit) => Promise<Response> };

describe('PostgREST auth defaults', () => {
  let db: Knex;
  const opened: Anygrest[] = [];

  async function api(jwt: AnygrestOptions['jwt'], anonymousRole?: string): Promise<Api> {
    const instance = await createAnygrest(
      { knex: db, dialect: 'sqlite' },
      { jwt: anonymousRole === undefined ? jwt : { ...jwt, anonymousRole } },
    );
    opened.push(instance);
    return { api: instance, fetch: async (url = 'http://localhost/posts?select=id', init) => instance.app.fetch(new Request(url, init)) };
  }

  async function body(response: Response): Promise<{ code: string; details: string | null; hint: string | null; message: string }> {
    return (await response.json()) as { code: string; details: string | null; hint: string | null; message: string };
  }

  before(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await seedDemo(db);
  });

  after(async () => {
    for (const instance of opened) await instance.close();
    await db.destroy();
  });

  describe('A1 — jwt configured without a key', () => {
    it('answers 500 PGRST300 for a request that sends a token (JwtSecretMissing)', async () => {
      const { fetch } = await api({}, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user' })));
      assert.equal(response.status, 500);
      assert.deepEqual(await body(response), {
        code: 'PGRST300',
        details: null,
        hint: null,
        message: 'Server lacks JWT secret',
      });
      // JwtSecretMissing sets no WWW-Authenticate (Error.hs:638,645).
      assert.equal(response.headers.get('www-authenticate'), null);
    });

    it('never trusts an unsigned alg:none token with an elevated role', async () => {
      const { fetch } = await api({}, 'anon');
      for (const claims of [{ role: 'owner' }, { role: 'postgres' }, { role: 'web_user' }]) {
        const response = await fetch('http://localhost/posts?select=id', bearer(unsigned(claims)));
        assert.equal(response.status, 500);
        assert.equal((await body(response)).code, 'PGRST300');
      }
    });

    it('still serves a request that sends no token (NoJwtSecretSpec.hs:36-37)', async () => {
      const { fetch } = await api({}, 'anon');
      const response = await fetch();
      assert.equal(response.status, 200);
    });
  });

  describe('A1 — algorithm allow-list', () => {
    it('rejects an alg:none token as "Wrong or unsupported encoding algorithm" (PGRST301, ErrorSpec.hs:200-210)', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(unsigned({ role: 'owner' })));
      assert.equal(response.status, 401);
      // `ErrorSpec.hs:203-211` pins jose's `BadAlgorithm` detail for `alg: none`.
      assert.deepEqual(await body(response), {
        code: 'PGRST301',
        details: "JWT is unsecured but expected 'alg' was not 'none'",
        hint: null,
        message: 'Wrong or unsupported encoding algorithm',
      });
    });

    it('rejects an algorithm that is not in the configured allow-list', async () => {
      // With both a secret and a public key an HS256 token must not be accepted
      // because the RSA key cannot verify it (no algorithm confusion).
      const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const { fetch } = await api(
        { secret: 'potato', publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
        'anon',
      );
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user' })));
      assert.equal(response.status, 401);
      const payload = await body(response);
      assert.equal(payload.code, 'PGRST301');
      assert.equal(payload.message, 'Wrong or unsupported encoding algorithm');
    });
  });

  describe('A2b — no role claim', () => {
    it('answers 401 PGRST302 + WWW-Authenticate: Bearer without an anonymousRole', async () => {
      const { fetch } = await api({ secret: 'potato' });
      for (const init of [bearer(token({ sub: 'u1', aud: 'elsewhere' })), undefined]) {
        const response = await fetch('http://localhost/posts?select=id', init);
        assert.equal(response.status, 401);
        assert.deepEqual(await body(response), {
          code: 'PGRST302',
          details: null,
          hint: null,
          message: 'Anonymous access is disabled',
        });
        assert.equal(response.headers.get('www-authenticate'), 'Bearer');
      }
    });

    it('falls back to the anonymousRole when the token has no role (Auth/Jwt.hs:118-121)', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ sub: 'u1' })));
      assert.equal(response.status, 200);
    });

    it('falls back to the anonymousRole when the role claim is an empty array', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: [] })));
      assert.equal(response.status, 200);
    });

    it('runs a tokenless request as the anonymousRole (A2)', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const response = await fetch();
      assert.equal(response.status, 200);
    });
  });

  describe('A4/A4b — decode and claim errors', () => {
    it('reports an empty bearer token as PGRST301 "Empty JWT is sent in Authorization header"', async () => {
      const { api: instance } = await api({ secret: 'potato' }, 'anon');
      // `Authorization: Bearer` with nothing after it sends an empty token
      // (`Auth/Jwt.hs:90` `parseToken _ "" = EmptyAuthHeader`). `Headers` trims
      // trailing spaces, so the bare scheme is used.
      const response = await instance.app.fetch(
        new Request('http://localhost/posts?select=id', { headers: { authorization: 'Bearer' } }),
      );
      assert.equal(response.status, 401);
      assert.equal((await body(response)).code, 'PGRST301');
      assert.equal(
        response.headers.get('www-authenticate'),
        'Bearer error="invalid_token", error_description="Empty JWT is sent in Authorization header"',
      );
    });

    it('reports the part count of a malformed token', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer('eyJpZCI6MX0.y4vZuu1dDdwAl0-S00MCRWRYMlJ5YAMSir6Es6WtWx0'));
      assert.equal(response.status, 401);
      assert.equal((await body(response)).message, 'Expected 3 parts in JWT; got 2');
    });
  });

  describe('A1d — 30 s clock skew', () => {
    it('accepts a token that expired 20 s ago and rejects one expired 40 s ago', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const recentlyExpired = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', exp: nowSeconds() - 20 })));
      assert.equal(recentlyExpired.status, 200);

      const expired = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', exp: nowSeconds() - 40 })));
      assert.equal(expired.status, 401);
      const payload = await body(expired);
      assert.equal(payload.code, 'PGRST303');
      assert.equal(payload.message, 'JWT expired');
    });

    it('accepts an nbf 20 s in the future and rejects one 40 s ahead', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const soon = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', nbf: nowSeconds() + 20 })));
      assert.equal(soon.status, 200);

      const future = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', nbf: nowSeconds() + 40 })));
      assert.equal(future.status, 401);
      assert.equal((await body(future)).message, 'JWT not yet valid');
    });

    it('reports a future iat as "JWT issued at future" (Error.hs:666)', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', iat: nowSeconds() + 40 })));
      assert.equal(response.status, 401);
      assert.equal((await body(response)).message, 'JWT issued at future');
    });
  });

  describe('A1e — aud is opt-in and accepts an array', () => {
    it('ignores aud when no audience is configured', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', aud: 'anything' })));
      assert.equal(response.status, 200);
    });

    it('accepts a token whose aud array contains the configured audience', async () => {
      const { fetch } = await api({ secret: 'potato', audience: 'mine' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', aud: ['other', 'mine'] })));
      assert.equal(response.status, 200);
    });

    it('rejects a token whose aud does not match', async () => {
      const { fetch } = await api({ secret: 'potato', audience: 'mine' }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', aud: ['other'] })));
      assert.equal(response.status, 401);
      assert.deepEqual(await body(response), {
        code: 'PGRST303',
        details: null,
        hint: null,
        message: 'JWT not in audience',
      });
    });

    it('rejects an aud that is not a string or an array of strings', async () => {
      const { fetch } = await api({ secret: 'potato', audience: 'mine' }, 'anon');
      for (const aud of [{ mine: true }, [1, 2]]) {
        const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', aud })));
        assert.equal(response.status, 401);
        assert.equal((await body(response)).message, "The JWT 'aud' claim must be a string or an array of strings");
      }
    });
  });

  describe('A1f — numeric claims', () => {
    it('rejects non-numeric exp, nbf and iat with PGRST303', async () => {
      const { fetch } = await api({ secret: 'potato' }, 'anon');
      const cases: Array<[string, unknown]> = [
        ['exp', 'soon'],
        ['nbf', 'soon'],
        ['iat', 'soon'],
      ];
      for (const [claim, value] of cases) {
        const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user', [claim]: value })));
        assert.equal(response.status, 401);
        const payload = await body(response);
        assert.equal(payload.code, 'PGRST303');
        assert.equal(payload.message, `The JWT '${claim}' claim must be a number`);
      }
    });
  });

  describe('legacy jwt.required === false', () => {
    it('runs a tokenless request as the anonymous role', async () => {
      const { fetch } = await api({ secret: 'potato', required: false }, 'anon');
      // Without `required`, a tokenless request is 401 PGRST302; the legacy
      // switch keeps it running as `db-anon-role`.
      const response = await fetch();
      assert.equal(response.status, 200);
    });

    it('answers any token with PGRST300 when there is no secret to verify it', async () => {
      const { fetch } = await api({ required: false }, 'anon');
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user' })));
      assert.equal(response.status, 500);
      assert.equal((await body(response)).code, 'PGRST300');
    });
  });
});
