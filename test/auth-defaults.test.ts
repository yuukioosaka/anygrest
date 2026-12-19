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
      { jwt: anonymousRole === undefined ? jwt : { ...jwt, anonymousRole }, clientErrorVerbosity: 'verbose' },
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

    it('rejects an invalid token with 401 PGRST301 even when anonymousRole is set', async () => {
      const { fetch } = await api({ secret: 'potato', required: false }, 'anon');
      const wrongSignature = await fetch(
        'http://localhost/posts?select=id',
        bearer(token({ role: 'web_user' }, 'other-secret')),
      );
      assert.equal(wrongSignature.status, 401);
      assert.deepEqual(await body(wrongSignature), {
        code: 'PGRST301',
        details: 'None of the keys was able to decode the JWT',
        hint: null,
        message: 'No suitable key or wrong key type',
      });
      const malformed = await fetch('http://localhost/posts?select=id', bearer('not-a-token'));
      assert.equal(malformed.status, 401);
      assert.equal((await body(malformed)).code, 'PGRST301');
      const empty = await api({ secret: 'potato', required: false }, 'anon');
      const bare = await empty.api.app.fetch(
        new Request('http://localhost/posts?select=id', { headers: { authorization: 'Bearer' } }),
      );
      assert.equal(bare.status, 401);
      assert.equal((await body(bare)).code, 'PGRST301');
    });

    it('rejects an expired token with 401 PGRST303 even when anonymousRole is set', async () => {
      const { fetch } = await api({ secret: 'potato', required: false }, 'anon');
      const response = await fetch(
        'http://localhost/posts?select=id',
        bearer(token({ role: 'web_user', exp: nowSeconds() - 60 })),
      );
      assert.equal(response.status, 401);
      const payload = await body(response);
      assert.equal(payload.code, 'PGRST303');
      assert.equal(payload.message, 'JWT expired');
    });

    it('rejects a token outside the configured audience with 401 PGRST303 when required is false', async () => {
      const { fetch } = await api({ secret: 'potato', required: false, audience: 'mine' }, 'anon');
      const response = await fetch(
        'http://localhost/posts?select=id',
        bearer(token({ role: 'web_user', aud: 'other' })),
      );
      assert.equal(response.status, 401);
      assert.deepEqual(await body(response), {
        code: 'PGRST303',
        details: null,
        hint: null,
        message: 'JWT not in audience',
      });
    });

    it('runs a tokenless request as the connecting role when required is false and no anonymousRole is set', async () => {
      const { fetch } = await api({ secret: 'potato', required: false });
      const response = await fetch('http://localhost/posts?select=id');
      assert.equal(response.status, 200);
    });

    it('answers 500 PGRST300 to a bearer token when required is false and no secret is configured', async () => {
      // Without an anonymousRole, a request with a token skips the anonymous
      // 401 (PGRST302) and reaches verification, which reports the missing key.
      const { fetch } = await api({ required: false });
      const response = await fetch('http://localhost/posts?select=id', bearer(token({ role: 'web_user' })));
      assert.equal(response.status, 500);
      assert.deepEqual(await body(response), {
        code: 'PGRST300',
        details: null,
        hint: null,
        message: 'Server lacks JWT secret',
      });
    });
  });

  describe('jwt.roles — role claim renaming', () => {
    it('maps a configured role name to the database role and passes unmapped names through', async () => {
      // SQLite applies no role switch, so the mapped role is observed through
      // the `beforeWrite` hook's `context.role` (the hook runs inside the
      // request's transaction, after the role was resolved).
      const seen: Array<string | undefined> = [];
      const instance = await createAnygrest(
        { knex: db, dialect: 'sqlite' },
        {
          jwt: { secret: 'potato', anonymousRole: 'anon', roles: { anon: 'mapped_anon', web_user: 'mapped_user' } },
          hooks: {
            beforeWrite: (context, payload) => {
              seen.push(context.role);
              return payload;
            },
          },
        },
      );
      opened.push(instance);
      const write = (claim: string): Promise<Response> =>
        instance.app.fetch(
          new Request('http://localhost/posts', {
            method: 'POST',
            headers: { authorization: `Bearer ${token({ role: claim, sub: 'u1' })}`, 'content-type': 'application/json' },
            body: JSON.stringify({ user_id: 1, title: 'role-probe' }),
          }),
        );
      for (const claim of ['web_user', 'anon', 'other_role']) {
        const response = await write(claim);
        assert.ok([200, 201].includes(response.status), `write as ${claim}: ${response.status}`);
      }
      // A mapped claim name becomes the database role; an unmapped claim value
      // is used verbatim (PostgREST takes the claim as the role; `roles` is a
      // rename map, not an allow-list).
      assert.deepEqual(seen, ['mapped_user', 'mapped_anon', 'other_role']);
    });
  });
});
