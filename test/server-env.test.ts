/**
 * Launcher environment parsing (`docker/server-env.ts`, finding H: the dev server
 * hardcoded `debug: true` and parsed `MAX_BODY_BYTES` with a bare `Number()`).
 *
 * Each setting is parsed strictly: a malformed value fails the start with a
 * `RangeError` naming the variable, `debug` is off unless asked for, and the
 * body limit can only be a positive whole number of bytes (or `Infinity`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { parseDebug, parseMaxBodyBytes, parseMaxRows, parsePort, parseServerOptions } from '../docker/server-env.ts';

describe('server environment parsing', () => {
  describe('parseMaxBodyBytes', () => {
    it('unset leaves the createAnygrest default (undefined)', () => {
      assert.equal(parseMaxBodyBytes(undefined), undefined);
    });

    it('accepts a positive safe integer in plain decimal, tolerating surrounding whitespace', () => {
      assert.equal(parseMaxBodyBytes('1048576'), 1048576);
      assert.equal(parseMaxBodyBytes(' 10 '), 10);
      assert.equal(parseMaxBodyBytes(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
    });

    it('accepts the literal Infinity to lift the limit', () => {
      assert.equal(parseMaxBodyBytes('Infinity'), Infinity);
      assert.equal(parseMaxBodyBytes(' Infinity '), Infinity);
    });

    it('refuses 0, negatives, fractions, exponent notation, NaN and empty', () => {
      for (const raw of ['0', '-1', '1.5', '1e3', 'NaN', '', '   ', 'abc', '10MB', '+10', '0x10', '-Infinity']) {
        assert.throws(() => parseMaxBodyBytes(raw), RangeError, `expected ${JSON.stringify(raw)} to be refused`);
      }
    });

    it('refuses a value past the safe-integer range instead of silently rounding it', () => {
      assert.throws(() => parseMaxBodyBytes('9007199254740993'), RangeError);
      assert.throws(() => parseMaxBodyBytes('1' + '0'.repeat(400)), RangeError);
    });

    it('a malformed value fails the start with a message naming the variable', () => {
      assert.throws(() => parseMaxBodyBytes('abc'), /MAX_BODY_BYTES/);
    });
  });

  describe('parseDebug', () => {
    it('defaults to off', () => {
      assert.equal(parseDebug(undefined), false);
      assert.equal(parseDebug(''), false);
    });

    it('is opt-in through ANYGREST_DEBUG', () => {
      assert.equal(parseDebug('true'), true);
      assert.equal(parseDebug('TRUE'), true);
      assert.equal(parseDebug(' true '), true);
      assert.equal(parseDebug('1'), true);
    });

    it('turns off explicitly on false / 0', () => {
      assert.equal(parseDebug('false'), false);
      assert.equal(parseDebug('FALSE'), false);
      assert.equal(parseDebug('0'), false);
    });

    it('refuses anything else instead of guessing', () => {
      for (const raw of ['yes', 'on', '2', 'truee', 'disabled']) {
        assert.throws(() => parseDebug(raw), RangeError, `expected ${JSON.stringify(raw)} to be refused`);
      }
      assert.throws(() => parseDebug('maybe'), /ANYGREST_DEBUG/);
    });
  });

  describe('parsePort', () => {
    it('unset keeps the fallback', () => {
      assert.equal(parsePort(undefined), 3000);
      assert.equal(parsePort(undefined, 4300), 4300);
    });

    it('accepts 1..65535', () => {
      assert.equal(parsePort('8080'), 8080);
      assert.equal(parsePort(' 3000 '), 3000);
      assert.equal(parsePort('1'), 1);
      assert.equal(parsePort('65535'), 65535);
    });

    it('refuses 0, out-of-range and malformed values', () => {
      for (const raw of ['0', '-1', '65536', '80.5', '1e3', 'abc', '', 'Infinity', 'NaN']) {
        assert.throws(() => parsePort(raw), RangeError, `expected ${JSON.stringify(raw)} to be refused`);
      }
    });
  });

  describe('docker/server.ts wiring', () => {
    const source = readFileSync(new URL('../docker/server.ts', import.meta.url), 'utf8');

    it('does not hardcode debug: true', () => {
      assert.doesNotMatch(source, /\bdebug\s*:\s*true\b/);
      assert.match(source, /parseServerOptions\(process\.env\)/);
    });

    it('parses every option through parseServerOptions and the strict PORT helper', () => {
      assert.doesNotMatch(source, /Number\(process\.env\.(MAX_BODY_BYTES|MAX_ROWS|PORT)/);
      assert.match(source, /parseServerOptions\(process\.env\)/);
      assert.match(source, /createAnygrest\(database, options\)/);
      assert.match(source, /parsePort\(process\.env\.PORT\)/);
    });
  });

  describe('parseMaxRows', () => {
    it('unset keeps the launcher default of 1000', () => {
      assert.equal(parseMaxRows(undefined), 1000);
    });

    it('accepts a non-negative integer, including 0', () => {
      assert.equal(parseMaxRows('2'), 2);
      assert.equal(parseMaxRows('0'), 0);
      assert.equal(parseMaxRows(' 500 '), 500);
    });

    it('refuses negative, fractional and non-numeric values', () => {
      for (const raw of ['-1', '1.5', '1e3', 'abc', '', 'Infinity', 'NaN']) {
        assert.throws(() => parseMaxRows(raw), RangeError, `expected ${JSON.stringify(raw)} to be refused`);
      }
    });
  });

  describe('parseServerOptions', () => {
    it('maps every launcher variable to the matching createAnygrest option', () => {
      const options = parseServerOptions({
        ANYGREST_DEBUG: 'true',
        MAX_ROWS: '42',
        MAX_BODY_BYTES: '1024',
        MAX_INSERT_ROWS: '5',
        ANYGREST_SCHEMA: 'api',
        ANYGREST_EXTRA_SEARCH_PATH: 'extensions, shared',
        PGRST_DB_TX_ROLLBACK_ALL: 'true',
        PGRST_DB_TX_ALLOW_OVERRIDE: 'false',
        JWT_SECRET: 'secret',
        JWT_PUBLIC_KEY: '-----BEGIN PUBLIC KEY-----\\nKEY\\n-----END PUBLIC KEY-----',
        JWT_ALGORITHMS: 'RS256,ES256',
        JWT_AUDIENCE: 'aud1,aud2',
        JWT_ANONYMOUS_ROLE: 'anon',
        JWT_ROLE_CLAIM_KEY: '$.role',
        JWT_REQUIRED: 'true',
        JWT_CACHE_MAX_ENTRIES: '16',
        JWT_ROLES: 'admin=web_user, guest=anon',
        ANYGREST_OPENAPI: 'true',
        ANYGREST_OPENAPI_MODE: 'disabled',
        ANYGREST_OPENAPI_SERVER_PROXY_URI: 'https://proxy.example',
        ANYGREST_OPENAPI_CACHE_MAX_ENTRIES: '8',
        ANYGREST_OPENAPI_SECURITY_ACTIVE: 'true',
        ANYGREST_ROOT_SPEC: 'root',
        ANYGREST_OPENAPI_TITLE: 'Title',
        ANYGREST_OPENAPI_DESCRIPTION: 'Description',
        ANYGREST_OPENAPI_VERSION: '1.2.3',
        ANYGREST_TABLES: 'users,posts',
        ANYGREST_DB_AGGREGATES: 'true',
        ANYGREST_DB_PLAN_ENABLED: 'false',
        ANYGREST_SERVER_TIMING: 'false',
        ANYGREST_CLIENT_ERROR_VERBOSITY: 'verbose',
        ANYGREST_PRE_REQUEST: 'pre',
        ANYGREST_URL_USE_LEGACY_TARGET_NAMES: 'false',
        ANYGREST_SCHEMAS: 'api,public',
        ANYGREST_READ_ONLY: 'true',
        ANYGREST_CACHE_CONTROL: 'private, max-age=60',
        ANYGREST_TRUST_FORWARDED_FOR: 'true',
        ANYGREST_PATH_PREFIX: 'rest,v1',
        CORS_ALLOWED_ORIGINS: 'https://a.example,https://b.example',
        CORS_MAX_AGE: '60',
        ANYGREST_LOG_LEVEL: 'info',
        ANYGREST_TRACE_HEADER: 'x-request-id',
        ANYGREST_SCHEMA_CACHE_PATH: '/tmp/cache.json',
        ANYGREST_SCHEMA_CACHE_LOAD: 'true',
        ANYGREST_SCHEMA_CACHE_SAVE: 'true',
      });
      assert.deepEqual(options, {
        debug: true,
        maxRows: 42,
        maxBodyBytes: 1024,
        maxInsertRows: 5,
        context: { schema: 'api', extraSearchPath: ['extensions', 'shared'] },
        txRollbackAll: true,
        txAllowOverride: false,
        jwt: {
          secret: 'secret',
          publicKey: '-----BEGIN PUBLIC KEY-----\nKEY\n-----END PUBLIC KEY-----',
          algorithms: ['RS256', 'ES256'],
          audience: ['aud1', 'aud2'],
          anonymousRole: 'anon',
          roleClaimKey: '$.role',
          required: true,
          cacheMaxEntries: 16,
          roles: { admin: 'web_user', guest: 'anon' },
        },
        openapi: true,
        openApiMode: 'disabled',
        openApiServerProxyUri: 'https://proxy.example',
        openApiCacheMaxEntries: 8,
        openApiSecurityActive: true,
        rootSpec: 'root',
        openApiTitle: 'Title',
        openApiDescription: 'Description',
        openApiVersion: '1.2.3',
        tables: ['users', 'posts'],
        dbAggregates: true,
        dbPlanEnabled: false,
        serverTiming: false,
        clientErrorVerbosity: 'verbose',
        preRequest: 'pre',
        urlUseLegacyTargetNames: false,
        schemas: ['api', 'public'],
        readOnly: true,
        cacheControl: 'private, max-age=60',
        trustForwardedFor: true,
        pathPrefix: ['rest', 'v1'],
        cors: { allowedOrigins: ['https://a.example', 'https://b.example'], maxAge: 60 },
        logLevel: 'info',
        traceHeader: 'x-request-id',
        schemaCache: { path: '/tmp/cache.json', load: true, save: true },
      });
    });

    it('leaves JWT off and uses the createAnygrest defaults when no setting is given', () => {
      const options = parseServerOptions({});
      assert.deepEqual(options, { debug: false, maxRows: 1000 });
    });

    it('ANYGREST_DB_PLAN_ENABLED defaults to off and accepts true/false', () => {
      assert.equal(parseServerOptions({}).dbPlanEnabled, undefined);
      assert.equal(parseServerOptions({ ANYGREST_DB_PLAN_ENABLED: 'true' }).dbPlanEnabled, true);
      assert.equal(parseServerOptions({ ANYGREST_DB_PLAN_ENABLED: '0' }).dbPlanEnabled, false);
    });

    it('refuses a malformed value with the variable name', () => {
      assert.throws(() => parseServerOptions({ ANYGREST_OPENAPI: 'maybe' }), /ANYGREST_OPENAPI/);
      assert.throws(() => parseServerOptions({ ANYGREST_DB_PLAN_ENABLED: 'maybe' }), /ANYGREST_DB_PLAN_ENABLED/);
      assert.throws(() => parseServerOptions({ JWT_ALGORITHMS: 'HS999' }), /JWT_ALGORITHMS/);
      assert.throws(() => parseServerOptions({ ANYGREST_CLIENT_ERROR_VERBOSITY: 'loud' }), /ANYGREST_CLIENT_ERROR_VERBOSITY/);
      assert.throws(() => parseServerOptions({ MAX_INSERT_ROWS: '0' }), /MAX_INSERT_ROWS/);
      assert.throws(() => parseServerOptions({ JWT_ROLES: 'broken' }), /JWT_ROLES/);
      assert.throws(() => parseServerOptions({ JWT_SECRET: '' }), /JWT_SECRET/);
    });
  });
});