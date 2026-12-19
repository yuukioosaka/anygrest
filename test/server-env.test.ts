/**
 * Launcher environment parsing (`src/server-env.ts`, finding H: the dev server
 * hardcoded `debug: true` and parsed `MAX_BODY_BYTES` with a bare `Number()`).
 *
 * Each setting is parsed strictly: a malformed value fails the start with a
 * `RangeError` naming the variable, `debug` is off unless asked for, and the
 * body limit can only be a positive whole number of bytes (or `Infinity`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { parseDebug, parseMaxBodyBytes, parseMaxRows, parsePort } from '../src/server-env.ts';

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

  describe('src/server.ts wiring', () => {
    const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');

    it('does not hardcode debug: true', () => {
      assert.doesNotMatch(source, /\bdebug\s*:\s*true\b/);
      assert.match(source, /debug,/);
    });

    it('parses MAX_BODY_BYTES and MAX_ROWS through the strict helpers', () => {
      assert.doesNotMatch(source, /Number\(process\.env\.(MAX_BODY_BYTES|MAX_ROWS|PORT)/);
      assert.match(source, /parseMaxBodyBytes\(process\.env\.MAX_BODY_BYTES\)/);
      assert.match(source, /parseMaxRows\(process\.env\.MAX_ROWS\)/);
      assert.match(source, /parsePort\(process\.env\.PORT\)/);
      assert.match(source, /parseDebug\(process\.env\.ANYGREST_DEBUG\)/);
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
});
