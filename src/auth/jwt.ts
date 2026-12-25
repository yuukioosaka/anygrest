import { createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify, type JsonWebKeyInput, type KeyObject } from 'node:crypto';
import { AnygrestError, type ErrorDetails } from '../errors.js';

export type Claims = Record<string, unknown>;

export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512' | 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512';

const HMAC_ALGORITHMS: Record<string, string> = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' };
const ES_HASHES = { ES256: 'sha256', ES384: 'sha384', ES512: 'sha512' } as const;

export interface JwtVerifierOptions {
  /** Shared secret for HS* tokens (PostgREST `jwt-secret`). */
  secret?: string;
  /** PEM public key for RS-xx / ES-xx tokens. */
  publicKey?: string;
  /** Accepted algorithms. Defaults to HS256/384/512 (PostgREST behaviour). */
  algorithms?: JwtAlgorithm[];
  /** Claims that must match (PostgREST `jwt-aud`). */
  audience?: string | string[];
  /** Clock tolerance in seconds for `exp` / `nbf` / `iat`. */
  clockTolerance?: number;
}

export interface JwtVerifier {
  /** Returns the claims of a valid token, or `null` when it must be rejected. */
  verify(token: string): Claims | null;
}

/** A rejected token: the PostgREST `JwtDecodeError` / `JwtClaimsError` with its message. */
export interface JwtRejection {
  /** `PGRST301` (signature / encoding) or `PGRST303` (claims). */
  code: 'PGRST301' | 'PGRST303';
  /** `Err` details, e.g. the Jose key error (PostgREST `Error.hs:674-678`). */
  details: string | null;
  /** `Err` message (PostgREST `Error.hs:654-672`). */
  message: string;
}

/**
 * PostgREST validates claims with a hard-coded 30 s tolerance
 * (`Auth/Jwt.hs:69` `allowedSkewSeconds = 30`).
 */
export const CLOCK_SKEW_SECONDS = 30;

/**
 * PostgREST's claim messages (`Error.hs:663-672`). The order of the entries is
 * the order PostgREST reports them: `checkForErrors` folds exp, nbf, iat, aud
 * with `mconcat` (`Auth/Jwt.hs:58-64`), and the leftmost error wins.
 */
const JWT_EXPIRED = 'JWT expired';
const JWT_NOT_YET_VALID = 'JWT not yet valid';
const JWT_ISSUED_AT_FUTURE = 'JWT issued at future';
const JWT_NOT_IN_AUDIENCE = 'JWT not in audience';
const CLAIMS_NOT_AN_OBJECT = 'Parsing claims failed';
const EXP_NOT_NUMBER = "The JWT 'exp' claim must be a number";
const NBF_NOT_NUMBER = "The JWT 'nbf' claim must be a number";
const IAT_NOT_NUMBER = "The JWT 'iat' claim must be a number";
const AUD_NOT_STRING_OR_ARRAY = "The JWT 'aud' claim must be a string or an array of strings";

/** PostgREST's `JwtDecodeError` messages (`Error.hs:654-661`). */
const EMPTY_TOKEN = 'Empty JWT is sent in Authorization header';
const NO_SUITABLE_KEY = 'No suitable key or wrong key type';
const UNSUPPORTED_ALGORITHM = 'Wrong or unsupported encoding algorithm';
const CRYPTO_FAILED = 'JWT cryptographic operation failed';
const UNSUPPORTED_TOKEN_TYPE = 'Unsupported token type';

/** Jose's details for a token no key could verify (`Jose/Jwt.hs`; `ErrorSpec.hs:86-98`). */
const KEY_ERROR_DETAILS = 'None of the keys was able to decode the JWT';
const NO_SUITABLE_KEY_DETAILS = 'No suitable key was found to decode the JWT';

/** The Jose error when its header `alg` is not an accepted signing algorithm. */
export const ALG_HEADER_MISMATCH = "The expected 'alg' was not found in the JWT header";
/** The Jose error for an `alg: none` header (`ErrorSpec.hs:203-211`). */
const UNPROTECTED_HEADER = "JWT is unsecured but expected 'alg' was not 'none'";
const ALG_ALGORITHM_NOT_ENABLED = "The JWT algorithm is not enabled";

function decodeRejection(message: string, details: string | null = null): JwtRejection {
  return { code: 'PGRST301', details, message };
}

function claimsRejection(message: string): JwtRejection {
  return { code: 'PGRST303', details: null, message };
}

/**
 * Verifies a token the way PostgREST (with its `jose` library) does:
 *
 * - an empty token is `EmptyAuthHeader`; not exactly 3 parts is `UnexpectedParts`;
 * - the `alg` header must be an accepted JWS algorithm and is checked against
 *   the configured allow-list, never trusted on its own (`alg: none`, missing
 *   `alg` and unlisted algorithms are `BadAlgorithm`);
 * - a key of the wrong type cannot verify the algorithm (`KeyError`); a token
 *   that fails to verify is the single jose `KeyError`
 *   "None of the keys was able to decode the JWT";
 * - the payload must be a JSON object, then `exp`/`nbf`/`iat`/`aud` are
 *   validated with a 30 s skew (`Auth/Jwt.hs:54-85`).
 *
 * `signature` replaces the built-in key check for custom verifiers, which
 * still get PostgREST's decoding and claim validation; `keys` are the loaded
 * built-in keys (so a PEM is parsed once).
 */
export function decodeJwt(
  token: string,
  options: JwtVerifierOptions,
  signature?: JwtVerifier,
  keys: KeySet = {},
): { claims: Claims } | { error: JwtRejection } {
  if (token === '') return { error: decodeRejection(EMPTY_TOKEN) };

  const segments = token.split('.');
  if (segments.length !== 3) {
    return { error: decodeRejection(`Expected 3 parts in JWT; got ${segments.length}`) };
  }

  let header: unknown;
  try {
    header = JSON.parse(base64UrlToBuffer(segments[0]!).toString('utf8'));
  } catch {
    // The header is decoded before any signature check, and a header that is
    // not JSON is a decoding error (jose's `Jwt.decode`, PGRST301), not a
    // claims error.
    return { error: decodeRejection(CRYPTO_FAILED) };
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    return { error: decodeRejection(CRYPTO_FAILED) };
  }
  const headerObject = header as { alg?: unknown };

  // Unsecured tokens (`alg: none`, or no `alg` at all) are never accepted
  // (jose `Jwt.decode`: `BadAlgorithm "JWT is unsecured but expected 'alg' was not 'none'"`,
  // `ErrorSpec.hs:203-211`).
  if (headerObject.alg === 'none') {
    return { error: decodeRejection(UNSUPPORTED_ALGORITHM, UNPROTECTED_HEADER) };
  }
  if (typeof headerObject.alg !== 'string') {
    return { error: decodeRejection(UNSUPPORTED_ALGORITHM, ALG_HEADER_MISMATCH) };
  }

  // The algorithm must be on the configured allow-list: never derive it from
  // the token header alone (algorithm confusion / `alg: none`).
  const algorithm = headerObject.alg as JwtAlgorithm;
  if (!acceptedAlgorithms(options).includes(algorithm)) {
    return { error: decodeRejection(UNSUPPORTED_ALGORITHM, ALG_ALGORITHM_NOT_ENABLED) };
  }

  // An accepted algorithm with no key of that type (`checkKeys []`) is a KeyError.
  if (signature) {
    if (!signature.verify(token)) return { error: decodeRejection(NO_SUITABLE_KEY, KEY_ERROR_DETAILS) };
  } else {
    const secret = options.secret ?? keys.secret;
    // A JWK/JWKSet secret supplies several keys; any one of them may verify
    // the token (jose's `checkKeys` tries each in turn). A JWK is not also an
    // HMAC secret, so `secret` stays out of the asymmetric path.
    const candidates = options.publicKey
      ? [publicKeyFor(options.publicKey)]
      : keys.publicKeys ?? [keys.publicKey];
    const publicKeys = candidates.filter((key): key is KeyObject => key !== undefined);
    const hmacSecret = options.publicKey || keys.publicKeys ? undefined : secret;
    if (!usableFor(algorithm, hmacSecret, publicKeys)) {
      return { error: decodeRejection(NO_SUITABLE_KEY, NO_SUITABLE_KEY_DETAILS) };
    }
    const input = { headerPart: segments[0]!, payloadPart: segments[1]!, signature: base64UrlToBuffer(segments[2]!) };
    const verified = publicKeys.some((publicKey) => verifySignature(algorithm, input, hmacSecret, publicKey)) ||
      verifySignature(algorithm, input, hmacSecret, undefined);
    if (!verified) {
      // Every per-key failure is swallowed and reported as one `KeyError`.
      return { error: decodeRejection(NO_SUITABLE_KEY, KEY_ERROR_DETAILS) };
    }
  }

  let payload: unknown;
  try {
    payload = JSON.parse(base64UrlToBuffer(segments[1]!).toString('utf8'));
  } catch {
    return { error: claimsRejection(CLAIMS_NOT_AN_OBJECT) };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { error: claimsRejection(CLAIMS_NOT_AN_OBJECT) };
  }

  const failure = validateClaims(payload as Claims, options.audience, options.clockTolerance);
  if (failure) return { error: claimsRejection(failure) };
  return { claims: payload as Claims };
}

/**
 * Loaded keys for signature checks. A PostgREST `jwt-secret` may also be a JWK
 * or a JWKSet (`Config.hs` `parseSecret`), in which case `publicKeys` holds
 * every usable key and `secret` stays undefined.
 */
export interface KeySet {
  secret?: string | undefined;
  publicKey?: KeyObject | undefined;
  publicKeys?: KeyObject[] | undefined;
}

/**
 * A PEM that is not a public key makes every verification a Jose `KeyError`
 * ("No suitable key or wrong key type", `Auth/Jwt.hs:109`), not a crash.
 */
const invalidPublicKey = Symbol('invalid public key');

const publicKeyCache = new Map<string, KeyObject | typeof invalidPublicKey>();

function publicKeyFor(pem: string): KeyObject | undefined {
  let key = publicKeyCache.get(pem);
  if (key === undefined) {
    try {
      key = createPublicKey(pem);
    } catch {
      key = invalidPublicKey;
    }
    publicKeyCache.set(pem, key);
  }
  return key === invalidPublicKey ? undefined : key;
}

function acceptedAlgorithms(options: JwtVerifierOptions): JwtAlgorithm[] {
  if (options.algorithms) return options.algorithms;
  return options.publicKey || options.secret?.trimStart().startsWith('{')
    ? ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512']
    : ['HS256', 'HS384', 'HS512'];
}

/**
 * The keys a `jwt-secret` carries when it is a JWK or a JWKSet (a JSON object
 * with a `keys` array) instead of an HMAC secret — PostgREST's `parseSecret`
 * (`Config.hs`). Keys that are not asymmetric signature keys (`oct`,
 * `use: "enc"`, `key_ops` without `verify`) are skipped, as jose does. An
 * unparsable JWK yields no key, so every RS/ES token is then a `KeyError`.
 */
export function jwkKeys(json: string): KeyObject[] {
  let document: unknown;
  try {
    document = JSON.parse(json);
  } catch {
    return [];
  }
  if (!document || typeof document !== 'object') return [];
  const record = document as Record<string, unknown>;
  const entries = Array.isArray(record.keys) ? record.keys : [record];
  const keys: KeyObject[] = [];
  for (const entry of entries) {
    const key = jwkKey(entry);
    if (key) keys.push(key);
  }
  return keys;
}

function jwkKey(entry: unknown): KeyObject | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const jwk = entry as Record<string, unknown>;
  if (jwk.kty !== 'RSA' && jwk.kty !== 'EC') return null;
  if (jwk.use !== undefined && jwk.use !== 'sig') return null;
  if (Array.isArray(jwk.key_ops) && !jwk.key_ops.includes('verify')) return null;
  // `key_ops` and `use` never reach `createPublicKey`: Node rejects some of
  // them and they are not part of the key material.
  const { key_ops: _ops, use: _use, alg: _alg, kid: _kid, ...material } = jwk;
  try {
    return createPublicKey({ key: material as unknown as JsonWebKeyInput['key'], format: 'jwk' });
  } catch {
    return null;
  }
}

/**
 * Verifies JWT signatures and claim validity the way PostgREST does: HMAC
 * secrets support `HS*`, a PEM public key or JWK/JWKSet supports `RS*`/`ES*`,
 * `aud` must match when configured, and `exp` / `nbf` / `iat` are checked.
 */
/**
 * The keys a `jwt-secret`/`jwt-public-key` supplies. A JWK or JWKSet is parsed
 * once here rather than per request (`Config.hs` `parseSecret` -> `configJWKS`).
 */
export function createKeySet(options: JwtVerifierOptions): KeySet {
  if (options.publicKey) return { publicKey: publicKeyFor(options.publicKey) };
  if (isJwk(options.secret)) return { publicKeys: jwkKeys(options.secret!) };
  return { secret: options.secret };
}

export function createJwtVerifier(options: JwtVerifierOptions): JwtVerifier {
  if (!options.secret && !options.publicKey) {
    throw new Error('createJwtVerifier requires a secret or a publicKey');
  }
  const keys = createKeySet(options);

  return {
    verify(token: string): Claims | null {
      const result = decodeJwt(token, options, undefined, keys);
      return 'claims' in result ? result.claims : null;
    },
  };
}

/**
 * A verifier that remembers the claims of the tokens it accepted, so a repeated
 * token costs no signature check (`JwtCache.hs`). Only a token whose claims
 * carry an `exp` is cached — without one the token never expires and jose's own
 * `exp` check could never evict it — and only until that `exp`.
 */
export class JwtCache implements JwtVerifier {
  private readonly entries = new Map<string, { claims: Claims; expiresAt: number }>();

  constructor(
    private readonly inner: JwtVerifier,
    /** `jwt-cache-max-entries`; 0 disables the cache (`Config.hs`). */
    private readonly maxEntries = 0,
  ) {}

  verify(token: string): Claims | null {
    if (this.maxEntries <= 0) return this.inner.verify(token);
    const now = Date.now();
    const hit = this.entries.get(token);
    if (hit && hit.expiresAt > now) return hit.claims;
    if (hit) this.entries.delete(token);

    const claims = this.inner.verify(token);
    if (claims === null) return null;
    const exp = claims.exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return claims;
    // Insertion order is insertion time order, so the oldest entry is evicted
    // first once the cache is full.
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(token, { claims, expiresAt: exp * 1000 });
    return claims;
  }
}

function isJwk(secret: string | undefined): secret is string {
  return secret !== undefined && secret.trimStart().startsWith('{');
}

/**
 * Verifies a JWS signature. `false` is a failed cryptographic check; `'key'`
 * is a key that cannot verify the algorithm (wrong type or curve).
 */
function verifySignature(
  algorithm: JwtAlgorithm,
  input: { headerPart: string; payloadPart: string; signature: Buffer },
  secret: string | undefined,
  publicKey: KeyObject | undefined,
): boolean | 'key' {
  const hmacHash = HMAC_ALGORITHMS[algorithm];
  if (hmacHash) {
    if (secret === undefined) return false;
    const expected = createHmac(hmacHash, secret).update(`${input.headerPart}.${input.payloadPart}`).digest();
    return expected.length === input.signature.length && timingSafeEqual(expected, input.signature);
  }

  if (!publicKey) return 'key';
  const data = Buffer.from(`${input.headerPart}.${input.payloadPart}`);
  const nodeAlgorithm = algorithm.startsWith('ES') ? ES_HASHES[algorithm as 'ES256' | 'ES384' | 'ES512'] : `sha${algorithm.slice(2)}`;
  try {
    const key = algorithm.startsWith('ES') ? { key: publicKey, dsaEncoding: 'ieee-p1363' as const } : publicKey;
    return cryptoVerify(nodeAlgorithm, data, key, input.signature);
  } catch {
    return 'key';
  }
}

/** Whether any configured key can verify this algorithm (jose filters the key set). */
function usableFor(algorithm: JwtAlgorithm, secret: string | undefined, publicKeys: KeyObject[]): boolean {
  if (HMAC_ALGORITHMS[algorithm]) return secret !== undefined;
  return publicKeys.some((publicKey) => keyUsableFor(algorithm, publicKey));
}

function keyUsableFor(algorithm: JwtAlgorithm, publicKey: KeyObject): boolean {
  if (publicKey.asymmetricKeyType !== (algorithm.startsWith('ES') ? 'ec' : 'rsa')) return false;
  const curve = curveFor(algorithm);
  return curve === undefined || publicKey.asymmetricKeyDetails?.namedCurve === curve;
}

function curveFor(algorithm: JwtAlgorithm): string | undefined {
  switch (algorithm) {
    case 'ES256':
      return 'prime256v1';
    case 'ES384':
      return 'secp384r1';
    case 'ES512':
      return 'secp521r1';
    default:
      return undefined;
  }
}

/**
 * PostgREST-compatible claim validation (`jwt-aud` / `exp` / `nbf` / `iat`).
 * Returns a message describing the failure, or `null` when valid.
 *
 * Mirrors `checkForErrors` (`Auth/Jwt.hs:54-85`): claims are checked with a
 * 30 s skew by default; `aud` is only enforced when configured; the first
 * error in PostgREST's fold order wins (exp &rarr; nbf &rarr; iat &rarr; aud).
 */
export function validateClaims(claims: Claims, audience: string | string[] | undefined, clockTolerance = CLOCK_SKEW_SECONDS): string | null {
  const now = Math.floor(Date.now() / 1000);
  const skew = clockTolerance;

  const exp = numericDate(claims.exp);
  if (exp.kind === 'invalid') return EXP_NOT_NUMBER;
  if (exp.kind === 'value' && now - skew > exp.seconds) return JWT_EXPIRED;

  const nbf = numericDate(claims.nbf);
  if (nbf.kind === 'invalid') return NBF_NOT_NUMBER;
  if (nbf.kind === 'value' && now + skew < nbf.seconds) return JWT_NOT_YET_VALID;

  const iat = numericDate(claims.iat);
  if (iat.kind === 'invalid') return IAT_NOT_NUMBER;
  if (iat.kind === 'value' && now + skew < iat.seconds) return JWT_ISSUED_AT_FUTURE;

  // `aud` as PostgREST's `ValidAud` (`Auth/Jwt.hs:67-86`). The shape is always
  // checked and reported with its own message; only the *match* is opt-in, and
  // when it is configured a string must equal it (`""` therefore fails), an
  // array is ignored when empty or when any element matches, and `null` passes.
  const aud = audienceOf(claims.aud);
  if (aud === 'invalid') return AUD_NOT_STRING_OR_ARRAY;

  if (audience !== undefined) {
    const wanted = Array.isArray(audience) ? audience : [audience];
    if (aud.kind === 'string' && !wanted.includes(aud.value)) return JWT_NOT_IN_AUDIENCE;
    if (aud.kind === 'array' && aud.values.length > 0 && !aud.values.some((v) => wanted.includes(v))) {
      return JWT_NOT_IN_AUDIENCE;
    }
  }

  return null;
}

type NumericDate = { kind: 'absent' } | { kind: 'value'; seconds: number } | { kind: 'invalid' };

/** `exp`/`nbf`/`iat` must be a JSON number (`Auth/Jwt.hs:70` `Sci.toBoundedInteger`). */
function numericDate(value: unknown): NumericDate {
  if (value === undefined) return { kind: 'absent' };
  if (typeof value !== 'number' || !Number.isFinite(value)) return { kind: 'invalid' };
  return { kind: 'value', seconds: Math.floor(value) };
}

/** `invalid` when the claim is not a `ValidAud` (`Auth/Jwt.hs:57-58,84`). */
type Audience =
  | 'invalid'
  | { kind: 'absent' | 'null' }
  | { kind: 'string'; value: string }
  | { kind: 'array'; values: string[] };

/**
 * PostgREST's `ValidAud` (`Auth/Jwt.hs:57-58`) parses a string or an array of
 * strings and nothing else; `aud: null` is the absent claim, so it never fails
 * on shape.
 */
function audienceOf(value: unknown): Audience {
  if (value === undefined) return { kind: 'absent' };
  if (value === null) return { kind: 'null' };
  if (typeof value === 'string') return { kind: 'string', value };
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return { kind: 'array', values: value as string[] };
  }
  return 'invalid';
}

/** Decodes a token without verifying it (for use behind an authenticating proxy). */
export function decodeClaims(token: string): Claims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(base64UrlToBuffer(parts[1]!).toString('utf8')) as unknown;
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
    return claims as Claims;
  } catch {
    return null;
  }
}

function base64UrlToBuffer(value: string): Buffer {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

/**
 * Resolves a JSON-path expression against the claims, as configured by
 * PostgREST's `jwt-role-claim-key` (e.g. `$.role`, `$.app_metadata.roles[0]`,
 * `$['https://example.com/role']`, `$.roles[?(@ == 'admin')]`).
 */
export function evaluateClaimsPath(claims: Claims, expression: string): unknown {
  const path = expression.trim();
  if (!path || path === '$' || path === '$$') return claims;
  const offset = path.startsWith('$$') ? 2 : 1;
  if (path[0] !== '$') return undefined;

  let current: unknown = claims;
  let index = offset;

  while (index < path.length && current !== undefined && current !== null) {
    const rest = path.slice(index);

    if (rest.startsWith('..')) {
      index += 2;
      const match = /^[A-Za-z_$][\w$-]*/.exec(path.slice(index));
      if (!match) throw new Error(`invalid JSON path '${path}'`);
      index += match[0].length;
      current = findRecursive(current, match[0]);
      continue;
    }

    let match = /^\.([A-Za-z_$][\w$-]*)/.exec(rest);
    if (match) {
      index += match[0].length;
      current = ownProperty(current, match[1]!);
      continue;
    }

    match = /^\[\s*(\d+)\s*\]/.exec(rest);
    if (match) {
      index += match[0].length;
      current = Array.isArray(current) ? (current as unknown[])[Number(match[1])] : undefined;
      continue;
    }

    match = /^\[\s*'([^']*)'\s*\]/.exec(rest) ?? /^\[\s*"([^"]*)"\s*\]/.exec(rest);
    if (match) {
      index += match[0].length;
      current = ownProperty(current, match[1]!);
      continue;
    }

    const wildcardLength = matchWildcardSegment(rest);
    if (wildcardLength !== undefined) {
      index += wildcardLength;
      continue;
    }

    match = /^\[\s*\?\(\s*@\s*==\s*['"]([^'"]*)['"]\s*\)\s*\]/.exec(rest);
    if (match) {
      index += match[0].length;
      current = Array.isArray(current) ? (current as unknown[]).find((item) => item === match![1]) : undefined;
      continue;
    }

    match = /^\[\s*\?\s*search\(\s*@\s*,\s*['"]([^'"]*)['"]\s*\)\s*\]/.exec(rest);
    if (match) {
      index += match[0].length;
      const pattern = new RegExp(match[1]!, 'i');
      current = Array.isArray(current)
        ? (current as unknown[]).find((item) => typeof item === 'string' && pattern.test(item))
        : undefined;
      continue;
    }

    throw new Error(`unsupported JSON path segment in '${path}'`);
  }

  return current;
}

function matchWildcardSegment(rest: string): number | undefined {
  let index = 0;

  if (rest[index] === '[') {
    index += 1;
    index = skipJsonPathWhitespace(rest, index);
    if (rest[index] === '*') index += 1;
    index = skipJsonPathWhitespace(rest, index);
    if (rest[index] === ']') return index + 1;
    return undefined;
  }

  index = skipJsonPathWhitespace(rest, index);
  if (rest[index] !== '.') return undefined;
  index += 1;
  index = skipJsonPathWhitespace(rest, index);
  if (rest[index] !== '*') return undefined;
  index += 1;
  return skipJsonPathWhitespace(rest, index);
}

function skipJsonPathWhitespace(value: string, index: number): number {
  while (index < value.length && /\s/.test(value[index]!)) index += 1;
  return index;
}

/** Reads an own property of a claims object, never one inherited from its prototype. */
function ownProperty(current: unknown, key: string): unknown {
  return current !== null && typeof current === 'object' && Object.hasOwn(current, key)
    ? (current as Record<string, unknown>)[key]
    : undefined;
}

function findRecursive(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRecursive(item, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (Object.hasOwn(object, key)) return object[key];
    for (const child of Object.values(object)) {
      const found = findRecursive(child, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * PostgREST role extraction: the value at `jwt-role-claim-key` (default
 * `$.role`), falling back to the anonymous role. Non-string scalars are
 * rendered as JSON text, as PostgREST does.
 */
export function resolveRole(claims: Claims, roleClaimKey: string, anonymousRole: string | undefined): string | null {
  return roleFromClaims(claims, roleClaimKey) ?? anonymousRole ?? null;
}

/**
 * The role claim as PostgREST reads it (`Auth/Jwt.hs:118-130`):
 * `evaluateJSPath` takes the first match, and a selection that finds nothing —
 * including an empty array — falls back to `db-anon-role`. A present value is
 * used as is: a string as the role, anything else as its JSON text (so a
 * `null` claim selects the literal role `null` and fails in the database,
 * exactly like PostgREST).
 */
export function roleFromClaims(claims: Claims, roleClaimKey: string): string | undefined {
  let found: unknown;
  try {
    found = evaluateClaimsPath(claims, roleClaimKey);
  } catch {
    return undefined;
  }
  return roleValue(found);
}

/** A JSONPath result is a node list: the role is its first node. */
function roleValue(found: unknown): string | undefined {
  if (Array.isArray(found)) return found.length === 0 ? undefined : roleValue(found[0]);
  if (typeof found === 'string') return found;
  if (found !== undefined) return JSON.stringify(found);
  return undefined;
}

/**
 * Claims without a usable role: `anonymousRole` when PostgREST has a
 * `db-anon-role`, otherwise 401 PGRST302 (`Auth/Jwt.hs:115-121`: a role only
 * comes from the configured claim path or `db-anon-role` — never from the
 * connecting role). `jwt.required === false` keeps the connecting role only
 * for a request that sent *no* token and only while a key is configured: with
 * none there is no `jwt` to authenticate against, so the request is still the
 * anonymous one. A token that was sent is verified by the caller and rejected
 * when invalid — it is never routed through here.
 */
export function anonymousClaims(anonymousRole: string | undefined, required?: boolean, hasKey = true): Claims {
  if (!anonymousRole && required === false && hasKey) return {};
  if (!anonymousRole) throw jwtTokenRequired();
  return claimsWithRole({}, anonymousRole);
}

/**
 * The role a request runs as: the token's role claim, or `db-anon-role`
 * (`Auth/Jwt.hs:115-121`). PostgREST's `anonRole` falls back to
 * `db-role-claims-key`'s default only — never to the connecting role — so a
 * verified token without a role claim and no `db-anon-role` is 401 PGRST302.
 */
export function requestRole(claims: Claims, roleClaimKey: string, anonymousRole: string | undefined): string {
  const role = roleFromClaims(claims, roleClaimKey) ?? anonymousRole;
  if (!role) throw jwtTokenRequired();
  return role;
}

/** Claims as PostgREST stores them in `request.jwt.claims`: `role` included. */
export function claimsWithRole(claims: Claims, role: string): Claims {
  return { ...claims, role };
}

/**
 * An authentication error with its PostgREST status, code, body and
 * `WWW-Authenticate` header (`Error.hs:636-697`).
 */
export class JwtAuthError extends AnygrestError {
  override readonly headers: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: ErrorDetails,
    headers: Record<string, string>,
  ) {
    super(status, code, message, details, null);
    this.name = 'JwtAuthError';
    this.headers = headers;
  }
}

/**
 * `Bearer error="invalid_token", error_description="<message>"` (`Error.hs:642,644,692-694`).
 * A `"` or `\` in the description is backslash-escaped (RFC 9110 quoted-string)
 * and a control character would be refused by the HTTP layer, so it is replaced
 * by a space; a claim-derived message can otherwise not break the header.
 */
export function invalidTokenHeader(message: string): Record<string, string> {
  const quoted = message
    .replace(/["\\]/g, (char) => `\\${char}`)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  return { 'www-authenticate': `Bearer error="invalid_token", error_description="${quoted}"` };
}

/** `WWW-Authenticate: Bearer` (`Error.hs:643,696-697`). */
const REQUIRED_TOKEN_HEADER: Record<string, string> = { 'www-authenticate': 'Bearer' };

/** 500 PGRST300 — jwt configured without a key (`Error.hs:638,648,653`; no header). */
export function jwtSecretMissing(): JwtAuthError {
  return new JwtAuthError(500, 'PGRST300', 'Server lacks JWT secret', null, {});
}

/** 401 PGRST302 "Anonymous access is disabled" — no token and no `db-anon-role` (`Auth/Jwt.hs:119-121`). */
export function jwtTokenRequired(): JwtAuthError {
  return new JwtAuthError(401, 'PGRST302', 'Anonymous access is disabled', null, REQUIRED_TOKEN_HEADER);
}

/** 401 PGRST301/PGRST303 — the token could not be decoded or its claims are invalid. */
export function jwtRejected(rejection: JwtRejection): JwtAuthError {
  return new JwtAuthError(401, rejection.code, rejection.message, rejection.details, invalidTokenHeader(rejection.message));
}

/** 403 — an authenticated role lacks the privilege; PostgREST sends no `WWW-Authenticate` (`Error.hs:460-463`). */
export function forbidden(error: AnygrestError): AnygrestError {
  return new AnygrestError(403, error.code, error.message, error.details, error.hint);
}

/** 401 — insufficient privilege for an anonymous request (`Error.hs:583`). */
export function unauthorized(error: AnygrestError): JwtAuthError {
  return new JwtAuthError(401, error.code, error.message, error.details, REQUIRED_TOKEN_HEADER);
}

/** 401 PGRST303 — the token's claims do not validate. */
export function jwtError(message: string): JwtAuthError {
  return new JwtAuthError(401, 'PGRST303', message, null, invalidTokenHeader(message));
}

/** 401 PGRST301 — a token is required but was not sent (legacy name of `jwtTokenRequired`). */
export function jwtRequired(): JwtAuthError {
  return jwtTokenRequired();
}
