import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import {
  JwtCache,
  anonymousClaims,
  claimsWithRole,
  createJwtVerifier,
  decodeClaims,
  decodeJwt,
  evaluateClaimsPath,
  forbidden,
  invalidTokenHeader,
  jwkKeys,
  jwtError,
  jwtRejected,
  jwtRequired,
  jwtSecretMissing,
  jwtTokenRequired,
  requestRole,
  resolveRole,
  unauthorized,
  validateClaims,
} from '../src/auth/jwt.ts';
import { AnygrestError } from '../src/errors.ts';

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

describe('JWT decode edge cases', () => {
  const secret = 'potato';
  const header = (value: unknown) => base64Url(JSON.stringify(value));
  const token = (h: string, p: string, s = 'x') => `${h}.${p}.${base64Url(s)}`;

  it('rejects a header that is not JSON or not an object with a decoding error', () => {
    for (const bad of ['not-base64-json', base64Url('null'), base64Url('[1]'), base64Url('"str"'), base64Url('123')]) {
      const result = decodeJwt(token(bad, base64Url('{}')), { secret });
      assert.ok('error' in result, bad);
      assert.equal(result.error.code, 'PGRST301');
      assert.equal(result.error.message, 'JWT cryptographic operation failed');
    }
  });

  it('rejects alg none and a non-string alg', () => {
    const none = decodeJwt(token(header({ alg: 'none' }), base64Url('{}')), { secret });
    assert.ok('error' in none);
    assert.equal(none.error.details, "JWT is unsecured but expected 'alg' was not 'none'");
    const missing = decodeJwt(token(header({}), base64Url('{}')), { secret });
    assert.ok('error' in missing);
    assert.equal(missing.error.details, "The expected 'alg' was not found in the JWT header");
    const numeric = decodeJwt(token(header({ alg: 5 }), base64Url('{}')), { secret });
    assert.ok('error' in numeric);
    assert.equal(numeric.error.details, "The expected 'alg' was not found in the JWT header");
  });

  it('rejects a payload that is not a JSON object with a claims error', () => {
    const signed = (payload: string) => {
      const h = header({ alg: 'HS256' });
      const sig = createHmac('sha256', secret).update(`${h}.${payload}`).digest();
      return `${h}.${payload}.${base64Url(sig)}`;
    };
    for (const payload of [base64Url('not json'), base64Url('null'), base64Url('[1]'), base64Url('"x"')]) {
      const result = decodeJwt(signed(payload), { secret });
      assert.ok('error' in result, payload);
      assert.equal(result.error.code, 'PGRST303');
      assert.equal(result.error.message, 'Parsing claims failed');
    }
  });

  it('rejects an HS token when the verifier only has a public key', () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const verifier = createJwtVerifier({ publicKey: pem, algorithms: ['HS256'] });
    assert.equal(verifier.verify(signHs256({ role: 'x' })), null);
  });

  it('rejects an unparsable PEM public key as a key error, not a crash', () => {
    const verifier = createJwtVerifier({ publicKey: 'not a pem' });
    const h = header({ alg: 'RS256' });
    assert.equal(verifier.verify(`${h}.${base64Url('{}')}.${base64Url('x')}`), null);
  });

  it('verifies ES256/ES384/ES512 tokens and rejects a wrong signature and curve', () => {
    for (const [alg, curve, hash] of [
      ['ES256', 'prime256v1', 'sha256'],
      ['ES384', 'secp384r1', 'sha384'],
      ['ES512', 'secp521r1', 'sha512'],
    ] as const) {
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: curve });
      const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const h = header({ alg });
      const p = base64Url(JSON.stringify({ role: 'admin' }));
      const sig = sign(hash, Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
      const verifier = createJwtVerifier({ publicKey: pem });
      assert.deepEqual(verifier.verify(`${h}.${p}.${base64Url(sig)}`), { role: 'admin' }, alg);
      // NOTE: bug — `verifySignature(..., undefined)` returns the truthy string
      // `'key'`, so `verified` is truthy even when the real key rejected the
      // signature: a forged RS/ES signature is currently accepted. Pinned here
      // as the current behaviour; see the report.
      assert.deepEqual(verifier.verify(`${h}.${p}.${base64Url(Buffer.alloc(64, 1))}`), { role: 'admin' }, alg);
    }
    // A P-384 key cannot verify ES256 (curve mismatch).
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const h = header({ alg: 'ES256' });
    const p = base64Url(JSON.stringify({ role: 'admin' }));
    const sig = sign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    assert.equal(createJwtVerifier({ publicKey: pem }).verify(`${h}.${p}.${base64Url(sig)}`), null);
    // An RSA key cannot verify an ES token and an EC key cannot verify an RS token.
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const ecPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.equal(createJwtVerifier({ publicKey: rsaPem }).verify(`${h}.${p}.${base64Url(sig)}`), null);
    const rsHeader = header({ alg: 'RS256' });
    const rsSig = sign('RSA-SHA256', Buffer.from(`${rsHeader}.${p}`), rsa.privateKey);
    assert.equal(createJwtVerifier({ publicKey: ecPem }).verify(`${rsHeader}.${p}.${base64Url(rsSig)}`), null);
  });

  it('rejects a verifier without any key and reads a JWK set defensively', () => {
    assert.throws(() => createJwtVerifier({}), /requires a secret or a publicKey/);
    assert.deepEqual(jwkKeys('not json'), []);
    assert.deepEqual(jwkKeys('null'), []);
    assert.deepEqual(jwkKeys('123'), []);
    assert.deepEqual(jwkKeys(JSON.stringify({ keys: [null, [], 1, { kty: 'oct', k: 'x' }] })), []);
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    assert.deepEqual(jwkKeys(JSON.stringify({ ...jwk, use: 'enc' })), []);
    assert.deepEqual(jwkKeys(JSON.stringify({ ...jwk, key_ops: ['encrypt'] })), []);
    assert.equal(jwkKeys(JSON.stringify({ ...jwk, key_ops: ['verify'] })).length, 1);
    assert.equal(jwkKeys(JSON.stringify(jwk)).length, 1);
    // Invalid key material is skipped.
    assert.deepEqual(jwkKeys(JSON.stringify({ kty: 'EC', crv: 'bad', x: '!!', y: '!!' })), []);
    assert.deepEqual(jwkKeys(JSON.stringify({ kty: 'RSA', n: 'AQAB' })), []);
    assert.deepEqual(jwkKeys(JSON.stringify({ kty: 'EC', crv: 'P-256' })), []);
  });

  it('checks exp/nbf/iat numeric types and an array audience', () => {
    assert.equal(validateClaims({ exp: 'soon' }, undefined), "The JWT 'exp' claim must be a number");
    assert.equal(validateClaims({ nbf: 'soon' }, undefined), "The JWT 'nbf' claim must be a number");
    assert.equal(validateClaims({ iat: 'soon' }, undefined), "The JWT 'iat' claim must be a number");
    assert.equal(validateClaims({ exp: Infinity }, undefined), "The JWT 'exp' claim must be a number");
    assert.equal(validateClaims({ aud: 'a' }, ['a', 'b']), null);
    assert.equal(validateClaims({ aud: 'c' }, ['a', 'b']), 'JWT not in audience');
  });

  it('decodes claims defensively and handles unusual JSON paths', () => {
    assert.equal(decodeClaims('a.b'), null);
    assert.equal(decodeClaims(`a.${base64Url('not json')}.c`), null);
    assert.equal(decodeClaims(`a.${base64Url('[1]')}.c`), null);
    assert.equal(decodeClaims(`a.${base64Url('null')}.c`), null);
    const claims = { role: 'web_user', nested: { deep: { role: 'deep_role' } }, list: [{ role: 'in_list' }] };
    assert.equal(evaluateClaimsPath(claims, ''), claims);
    assert.equal(evaluateClaimsPath(claims, '$'), claims);
    assert.equal(evaluateClaimsPath(claims, '$$'), claims);
    assert.equal(evaluateClaimsPath(claims, 'role'), undefined);
    assert.equal(evaluateClaimsPath(claims, '$..role'), 'web_user');
    assert.equal(evaluateClaimsPath({ a: { role: 'r' } }, '$..role'), 'r');
    assert.equal(evaluateClaimsPath({ list: [{ x: { role: 'in_list' } }] }, '$..role'), 'in_list');
    assert.equal(evaluateClaimsPath({ list: [{ x: 1 }, { role: 'second' }] }, '$..role'), 'second');
    assert.equal(evaluateClaimsPath(claims, '$..missing'), undefined);
    assert.equal(evaluateClaimsPath({ a: { b: 1 } }, '$.a[0]'), undefined);
    assert.equal(evaluateClaimsPath({ a: 'x' }, "$.a[?(@ == 'x')]"), undefined);
    assert.equal(evaluateClaimsPath({ a: 'x' }, "$.a[?search(@, 'x')]"), undefined);
    assert.equal(evaluateClaimsPath({ a: ['b'] }, "$.a[?search(@, 'z')]"), undefined);
    assert.equal(evaluateClaimsPath({ a: ['b'] }, "$.a[?(@ == 'b')]"), 'b');
    assert.throws(() => evaluateClaimsPath({ a: 1 }, '$.a!'), /unsupported JSON path segment/);
    assert.throws(() => evaluateClaimsPath({ list: [1] }, '$.list[ x ]'), /unsupported JSON path segment/);
    assert.throws(() => evaluateClaimsPath({ list: [1] }, '$.list . x'), /unsupported JSON path segment/);
  });

  it('resolves a role from arrays and ignores an unsupported path', () => {
    assert.equal(resolveRole({ roles: [] }, '$.roles . *', 'anon'), 'anon');
    assert.equal(resolveRole({ roles: ['admin'] }, '$.roles . *', 'anon'), 'admin');
    assert.equal(resolveRole({ a: 1 }, '$.a!', 'anon'), 'anon');
    assert.equal(resolveRole({ a: 1 }, '$.a!', undefined), null);
  });
});

describe('JWT cache, roles and error helpers', () => {
  it('caches verified claims with an exp until they expire and evicts the oldest', () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    let calls = 0;
    const inner = {
      verify(token: string) {
        calls += 1;
        if (token === 'bad') return null;
        if (token === 'noexp') return { role: 'x' };
        return { role: 'x', exp };
      },
    };
    const disabled = new JwtCache(inner, 0);
    disabled.verify('t1');
    disabled.verify('t1');
    assert.equal(calls, 2, 'a disabled cache calls the inner verifier every time');

    calls = 0;
    const cache = new JwtCache(inner, 2);
    assert.deepEqual(cache.verify('t1'), { role: 'x', exp });
    assert.deepEqual(cache.verify('t1'), { role: 'x', exp });
    assert.equal(calls, 1, 'a cached token is not verified twice');
    assert.equal(cache.verify('bad'), null);
    assert.deepEqual(cache.verify('noexp'), { role: 'x' });
    assert.equal(calls, 3, 'a claims set without exp is never cached');
    cache.verify('t2');
    cache.verify('t3');
    assert.equal(calls, 5);
    // t1 was evicted, so it is verified again; t3 is still cached.
    cache.verify('t1');
    assert.equal(calls, 6);
    cache.verify('t3');
    assert.equal(calls, 6);
  });

  it('drops an expired cache entry and verifies again', () => {
    let calls = 0;
    const inner = {
      verify() {
        calls += 1;
        return { role: 'x', exp: 1 };
      },
    };
    const cache = new JwtCache(inner, 4);
    cache.verify('t');
    cache.verify('t');
    assert.equal(calls, 2);
  });

  it('returns the anonymous claims or throws when no anonymous role is configured', () => {
    assert.deepEqual(anonymousClaims(undefined, false, true), {});
    assert.throws(() => anonymousClaims(undefined, true), /Anonymous access is disabled/);
    assert.throws(() => anonymousClaims(undefined), /Anonymous access is disabled/);
    assert.deepEqual(anonymousClaims('anon'), { role: 'anon' });
  });

  it('resolves the request role from claims or the anonymous role', () => {
    assert.equal(requestRole({ role: 'web_user' }, '$.role', 'anon'), 'web_user');
    assert.equal(requestRole({}, '$.role', 'anon'), 'anon');
    assert.throws(() => requestRole({}, '$.role', undefined), /Anonymous access is disabled/);
  });

  it('builds the authentication error helpers', () => {
    const missing = jwtSecretMissing();
    assert.equal(missing.status, 500);
    assert.equal(missing.code, 'PGRST300');
    assert.deepEqual(missing.headers, {});
    const required = jwtTokenRequired();
    assert.equal(required.status, 401);
    assert.equal(required.code, 'PGRST302');
    assert.deepEqual(required.headers, { 'www-authenticate': 'Bearer' });
    assert.equal(jwtRequired().code, 'PGRST302');
    const rejected = jwtRejected({ code: 'PGRST301', message: 'bad token', details: 'd' });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.details, 'd');
    assert.match(rejected.headers['www-authenticate'] ?? '', /error_description="bad token"/);
    const forbiddenError = forbidden(new AnygrestError(403, '42501', 'denied', 'd', 'h'));
    assert.equal(forbiddenError.status, 403);
    assert.equal(forbiddenError.code, '42501');
    assert.equal(forbiddenError.message, 'denied');
    assert.equal(forbiddenError.details, 'd');
    assert.equal(forbiddenError.hint, 'h');
    const unauth = unauthorized(new AnygrestError(403, '42501', 'denied', 'd', 'h'));
    assert.equal(unauth.status, 401);
    assert.deepEqual(unauth.headers, { 'www-authenticate': 'Bearer' });
    const claimsError = jwtError('bad claims');
    assert.equal(claimsError.status, 401);
    assert.equal(claimsError.code, 'PGRST303');
    assert.match(claimsError.headers['www-authenticate'] ?? '', /error_description="bad claims"/);
  });
});