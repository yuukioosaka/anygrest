import { createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { AnygrestError } from '../errors.js';

export type Claims = Record<string, unknown>;

export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512' | 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512';

const HMAC_ALGORITHMS: Record<string, string> = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' };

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

/**
 * Verifies JWT signatures and claim validity the way PostgREST does: HMAC
 * secrets support `HS*`, a PEM public key supports `RS*`/`ES*`, `aud` must
 * match when configured, and `exp` / `nbf` / `iat` are checked.
 */
export function createJwtVerifier(options: JwtVerifierOptions): JwtVerifier {
  if (!options.secret && !options.publicKey) {
    throw new Error('createJwtVerifier requires a secret or a publicKey');
  }
  const algorithms =
    options.algorithms ?? (options.publicKey ? ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512'] : ['HS256', 'HS384', 'HS512']);
  const publicKey = options.publicKey ? createPublicKey(options.publicKey) : undefined;
  const secret = options.secret;

  return {
    verify(token: string): Claims | null {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

      let header: { alg?: string };
      try {
        header = JSON.parse(base64UrlToBuffer(headerPart).toString('utf8')) as { alg?: string };
      } catch {
        return null;
      }
      const algorithm = header.alg as JwtAlgorithm | undefined;
      if (!algorithm || !algorithms.includes(algorithm)) return null;

      const signingInput = Buffer.from(`${headerPart}.${payloadPart}`);
      if (!verifySignature(algorithm, signingInput, base64UrlToBuffer(signaturePart), secret, publicKey)) return null;

      let claims: Claims;
      try {
        claims = JSON.parse(base64UrlToBuffer(payloadPart).toString('utf8')) as Claims;
      } catch {
        return null;
      }
      if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;

      if (validateClaims(claims, options.audience, options.clockTolerance ?? 0) !== null) return null;
      return claims;
    },
  };
}

function verifySignature(
  algorithm: JwtAlgorithm,
  input: Buffer,
  signature: Buffer,
  secret: string | undefined,
  publicKey: KeyObject | undefined,
): boolean {
  const hmacHash = HMAC_ALGORITHMS[algorithm];
  if (hmacHash) {
    if (secret === undefined) return false;
    const expected = createHmac(hmacHash, secret).update(input).digest();
    return expected.length === signature.length && timingSafeEqual(expected, signature);
  }

  if (!publicKey) return false;
  const nodeAlgorithm = algorithm.startsWith('ES') ? 'sha256' : `sha${algorithm.slice(2)}`;
  try {
    const key = algorithm.startsWith('ES') ? { key: publicKey, dsaEncoding: 'ieee-p1363' as const } : publicKey;
    return cryptoVerify(nodeAlgorithm, input, key, signature);
  } catch {
    return false;
  }
}

/**
 * PostgREST-compatible claim validation (`jwt-aud` / `exp` / `nbf` / `iat`).
 * Returns a message describing the failure, or `null` when valid.
 */
export function validateClaims(claims: Claims, audience: string | string[] | undefined, clockTolerance = 0): string | null {
  const now = Math.floor(Date.now() / 1000);

  if (audience !== undefined) {
    const expected = Array.isArray(audience) ? audience : [audience];
    const aud = claims.aud;
    const ok = Array.isArray(aud) ? aud.some((value) => expected.includes(String(value))) : expected.includes(String(aud));
    if (!ok) return 'JWT audience is not authorized';
  }

  const exp = numericDate(claims.exp);
  if (exp !== null && now > exp + clockTolerance) return 'JWT expired';

  const nbf = numericDate(claims.nbf);
  if (nbf !== null && now < nbf - clockTolerance) return 'JWT not yet valid';

  const iat = numericDate(claims.iat);
  if (iat !== null && now < iat - clockTolerance) return 'JWT issued at a future time';

  return null;
}

function numericDate(value: unknown): number | null {
  if (typeof value === 'number') return Math.floor(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Math.floor(Number(value));
  return null;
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
      current = (current as Record<string, unknown>)[match[1]!];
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
      current = (current as Record<string, unknown>)[match[1]!];
      continue;
    }

    match = /^\[\s*\*?\s*\]/.exec(rest) ?? /^\s*\.\s*\*\s*/.exec(rest);
    if (match) {
      index += match[0].length;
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
    if (key in object) return object[key];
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
  const found = evaluateClaimsPath(claims, roleClaimKey);
  if (typeof found === 'string') return found;
  if (found !== undefined && found !== null) return JSON.stringify(found);
  return anonymousRole ?? null;
}

/** Claims as PostgREST stores them in `request.jwt.claims`: `role` included. */
export function claimsWithRole(claims: Claims, role: string): Claims {
  return { ...claims, role };
}

/** 401 PGRST303 — the token is invalid or its claims do not validate. */
export function jwtError(message: string): AnygrestError {
  return new AnygrestError(401, 'PGRST303', message, null, null);
}

/** 401 PGRST301 — a token is required but was not sent. */
export function jwtRequired(): AnygrestError {
  return new AnygrestError(401, 'PGRST301', 'JWT required', null, null);
}
