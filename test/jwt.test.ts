import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import {
  claimsWithRole,
  createJwtVerifier,
  decodeClaims,
  evaluateClaimsPath,
  invalidTokenHeader,
  resolveRole,
  validateClaims,
} from '../src/auth/jwt.ts';

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signHs256(claims: Record<string, unknown>, secret = 'potato'): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify(claims));
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${base64Url(signature)}`;
}

const future = Math.floor(Date.now() / 1000) + 3600;
const past = Math.floor(Date.now() / 1000) - 3600;

describe('JWT verification', () => {
  const verifier = createJwtVerifier({ secret: 'potato' });

  it('accepts a valid HS256 token', () => {
    const claims = { role: 'web_user', sub: 'user-1' };
    assert.deepEqual(verifier.verify(signHs256(claims)), claims);
  });

  it('rejects a wrong secret, malformed token and wrong part count', () => {
    assert.equal(verifier.verify(signHs256({ role: 'x' }, 'other')), null);
    assert.equal(verifier.verify('not-a-jwt'), null);
    assert.equal(verifier.verify('a.b'), null);
    assert.equal(verifier.verify(`${base64Url('{}')}.${base64Url('{}')}.${base64Url('x')}`), null);
  });

  it('rejects expired and not-yet-valid tokens, like PostgREST (PGRST303)', () => {
    assert.equal(verifier.verify(signHs256({ role: 'x', exp: past })), null);
    assert.equal(verifier.verify(signHs256({ role: 'x', nbf: future })), null);
    assert.equal(verifier.verify(signHs256({ role: 'x', iat: future })), null);
    assert.ok(verifier.verify(signHs256({ role: 'x', exp: future, nbf: past })));
  });

  it('enforces the configured audience', () => {
    const strict = createJwtVerifier({ secret: 'potato', audience: 'anygrest' });
    assert.equal(strict.verify(signHs256({ role: 'x', aud: 'other' })), null);
    assert.ok(strict.verify(signHs256({ role: 'x', aud: 'anygrest' })));
    assert.ok(strict.verify(signHs256({ role: 'x', aud: ['anygrest', 'other'] })));
  });

  it('only accepts the allowed algorithms (alg confusion)', () => {
    // An HS256 token is never accepted by an HS512-only verifier.
    const hsOnly = createJwtVerifier({ secret: 'potato', algorithms: ['HS512'] });
    assert.equal(hsOnly.verify(signHs256({ role: 'x' })), null);

    const header = base64Url(JSON.stringify({ alg: 'HS512', typ: 'JWT' }));
    const payload = base64Url(JSON.stringify({ role: 'x' }));
    const signature = createHmac('sha512', 'potato').update(`${header}.${payload}`).digest();
    assert.deepEqual(hsOnly.verify(`${header}.${payload}.${base64Url(signature)}`), { role: 'x' });
  });

  it('verifies RS256 tokens with a public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(JSON.stringify({ role: 'admin', exp: future }));
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey);
    const token = `${header}.${payload}.${base64Url(signature)}`;

    const asPemPublic = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const verifier = createJwtVerifier({ publicKey: asPemPublic });
    assert.deepEqual(verifier.verify(token), { role: 'admin', exp: future });

    // An RS256 verifier must not accept HS256 (or vice versa).
    assert.equal(verifier.verify(signHs256({ role: 'admin' })), null);
  });

  it('can decode without verifying (proxy-authenticated setups)', () => {
    const token = signHs256({ role: 'web_user' }, 'anything');
    assert.deepEqual(decodeClaims(token), { role: 'web_user' });
    assert.equal(decodeClaims('nope'), null);
  });

  it('rejects an empty token as a decoding error', () => {
    // A bare `Authorization: Bearer` carries an empty token (`Auth/Jwt.hs:90`).
    assert.equal(verifier.verify(''), null);
  });

  it('accepts a JWK and a JWKSet as the secret', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(JSON.stringify({ role: 'author' }));
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey);
    const token = `${header}.${payload}.${base64Url(signature)}`;

    const jwk = { ...publicKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256' };
    assert.deepEqual(createJwtVerifier({ secret: JSON.stringify(jwk) }).verify(token), { role: 'author' });
    assert.deepEqual(createJwtVerifier({ secret: JSON.stringify({ keys: [jwk] }) }).verify(token), {
      role: 'author',
    });
    // A JWK is key material, not an HMAC secret: HS256 tokens stop verifying.
    assert.equal(createJwtVerifier({ secret: JSON.stringify(jwk) }).verify(signHs256({ role: 'x' })), null);
  });
});

describe('audience claim', () => {
  it('matches the string and array forms', () => {
    assert.equal(validateClaims({ aud: 'a' }, 'a'), null);
    assert.equal(validateClaims({ aud: 'b' }, 'a'), 'JWT not in audience');
    assert.equal(validateClaims({ aud: ['b', 'a'] }, 'a'), null);
    assert.equal(validateClaims({ aud: ['b'] }, 'a'), 'JWT not in audience');
  });

  it('fails on an empty string only when jwt-aud is configured', () => {
    // `AudienceJwtSecretSpec.hs:53` (configured) vs `:194` (not configured).
    assert.equal(validateClaims({ aud: '' }, 'a'), 'JWT not in audience');
    assert.equal(validateClaims({ aud: '' }, undefined), null);
  });

  it('ignores an empty array and a null audience', () => {
    // `AudienceJwtSecretSpec.hs:130,145` and `disabledSpec:239`/`spec:202`.
    assert.equal(validateClaims({ aud: [] }, 'a'), null);
    assert.equal(validateClaims({ aud: null }, 'a'), null);
    assert.equal(validateClaims({ aud: [] }, undefined), null);
    assert.equal(validateClaims({ aud: null }, undefined), null);
  });

  it('passes an absent audience claim', () => {
    // `claim` folds `mempty` when the key is absent (`Auth/Jwt.hs:86`).
    assert.equal(validateClaims({}, 'a'), null);
    assert.equal(validateClaims({}, undefined), null);
  });

  it('rejects a malformed audience even without jwt-aud', () => {
    // Only the *match* is opt-in; the shape has its own message (`Auth/Jwt.hs:72-75`).
    assert.equal(validateClaims({ aud: 1 }, undefined), "The JWT 'aud' claim must be a string or an array of strings");
    assert.equal(validateClaims({ aud: ['a', 1] }, undefined), "The JWT 'aud' claim must be a string or an array of strings");
  });
});

describe('claim validation', () => {
  it('matches PostgREST semantics', () => {
    assert.equal(validateClaims({}, undefined), null);
    assert.equal(validateClaims({ exp: 100 }, undefined), 'JWT expired');
    // `aud` is opt-in (Config.hs:79): no configured audience, no check.
    assert.equal(validateClaims({ aud: 'a' }, undefined), null);
    assert.equal(validateClaims({ aud: 'b' }, 'a'), 'JWT not in audience');
    assert.equal(validateClaims({ aud: ['b', 'a'] }, 'a'), null);
  });
});

describe('role claim extraction (jwt-role-claim-key)', () => {
  it('supports $.role by default and falls back to the anonymous role', () => {
    assert.equal(resolveRole({ role: 'web_user' }, '$.role', 'anon'), 'web_user');
    assert.equal(resolveRole({}, '$.role', 'anon'), 'anon');
    assert.equal(resolveRole({}, '$.role', undefined), null);
  });

  it('supports nested paths, array indexes and bracket keys', () => {
    const claims = {
      app_metadata: { roles: ['reader', 'admin'] },
      'https://example.com/role': { key: 'editor' },
      postgrest: { roles: [null, 'author'] },
    };
    assert.equal(evaluateClaimsPath(claims, '$.app_metadata.roles[1]'), 'admin');
    assert.equal(evaluateClaimsPath(claims, "$['https://example.com/role'].key"), 'editor');
    assert.equal(evaluateClaimsPath(claims, '$.postgrest.roles[1]'), 'author');
    assert.equal(evaluateClaimsPath(claims, '$$.app_metadata.roles[0]'), 'reader');
    assert.equal(evaluateClaimsPath(claims, '$.roles[?(@ == "admin")]'), undefined);
    assert.equal(evaluateClaimsPath({ roles: ['a', 'author'] }, "$.roles[?(@ == 'author')]"), 'author');
    assert.equal(evaluateClaimsPath({ roles: ['reader', 'author'] }, "$.roles[?search(@, '^au')]"), 'author');
  });

  it('supports spaced wildcard path segments', () => {
    const claims = { roles: ['reader', 'admin'] };
    assert.equal(evaluateClaimsPath(claims, '$.roles[ * ]'), claims.roles);
    assert.equal(evaluateClaimsPath(claims, '$.roles . *'), claims.roles);
  });

  it('renders non-string roles as JSON text, as PostgREST does', () => {
    assert.equal(resolveRole({ role: 42 }, '$.role', 'anon'), '42');
  });

  it('injects the resolved role into the stored claims', () => {
    assert.deepEqual(claimsWithRole({ sub: 'u1' }, 'web_user'), { sub: 'u1', role: 'web_user' });
  });
});

describe('invalidTokenHeader', () => {
  it('escapes quotes and backslashes and strips control characters from error_description', () => {
    assert.equal(
      invalidTokenHeader('bad "role" \\ value')['www-authenticate'],
      'Bearer error="invalid_token", error_description="bad \\"role\\" \\\\ value"',
    );
    assert.equal(
      invalidTokenHeader('line\r\nbreak\u0000')['www-authenticate'],
      'Bearer error="invalid_token", error_description="line  break "',
    );
    // The sanitized header is always a valid Headers value.
    assert.doesNotThrow(() => new Headers(invalidTokenHeader('x\r\nInjected: 1')));
  });
});
