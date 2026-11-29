/**
 * Probe: evaluateClaimsPath / resolveRole edge cases and claim validation.
 * These decide which DB role a token can ask for.
 */
import { evaluateClaimsPath, resolveRole, validateClaims } from '../../src/auth/jwt.ts';

const claims = {
  role: 'authenticated',
  app_metadata: { provider: 'email', roles: ['editor', 'admin'] },
  'https://example.com/role': 'custom_role',
  nested: { deep: { role: 'deep_role' }, list: [{ name: 'x' }, { name: 'y' }] },
};

const paths = ['$.role', '$', '$', '$["role"]', '$.app_metadata.roles[1]', '$.app_metadata.roles[-1]', '$.app_metadata.roles[*]', "$['https://example.com/role']", '$.roles[?(@ == \'admin\')]', '$.nested..name', '$.nested.deep.role', '$.app_metadata.profile->role', 'role', '$.role '];
for (const p of paths) {
  try {
    console.log(`path ${JSON.stringify(p)} ->`, JSON.stringify(evaluateClaimsPath(claims, p)));
  } catch (e) {
    console.log(`path ${JSON.stringify(p)} -> THROW ${(e as Error).message}`);
  }
}

const roleCases: Array<[string, string, string | undefined]> = [
  ['string role', 'authenticated', 'anon'],
  ['number role', '123', 'anon'],
  ['object role', '{"a":1}', 'anon'],
  ['array role', '["a","b"]', 'anon'],
  ['empty string role', '""', 'anon'],
  ['null role', 'null', 'anon'],
];
for (const [label, json, anon] of roleCases) {
  const c = { role: JSON.parse(json === 'authenticated' ? '"authenticated"' : json) } as Record<string, unknown>;
  console.log(`${label} ->`, JSON.stringify(resolveRole(c, '$.role', anon)));
}
console.log('no anon, no role ->', JSON.stringify(resolveRole({}, '$.role', undefined)));
console.log('bad path string ->', (() => { try { return JSON.stringify(resolveRole(claims, 'not-a-path', 'anon')); } catch (e) { return `THROW ${(e as Error).message}`; } })());

const now = Math.floor(Date.now() / 1000);
const validations: Array<[string, Record<string, unknown>, string | undefined]> = [
  ['exp 30s x 1', { exp: now + 30 }, undefined],
  ['exp 1s ago (inside 30s skew)', { exp: now - 1 }, undefined],
  ['exp 60s ago', { exp: now - 60 }, undefined],
  ['nbf 10s future', { nbf: now + 10 }, undefined],
  ['iat 10s future', { iat: now + 10 }, undefined],
  ['exp float', { exp: now + 30.5 }, undefined],
  ['exp string num', { exp: String(now + 30) }, undefined],
  ['aud missing', {}, 'x'],
  ['aud array', { aud: ['a', 'x'] }, 'x'],
];
for (const [label, c, aud] of validations) console.log(`validateClaims ${label} ->`, JSON.stringify(validateClaims(c, aud)));
