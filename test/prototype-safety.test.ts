import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defineSafeProperty } from '../src/db/knex.ts';
import { parseCookies } from '../src/db/session.ts';

describe('defineSafeProperty', () => {
  it('writes a normal key as an own, enumerable, writable property', () => {
    const target: Record<string, unknown> = {};
    defineSafeProperty(target, 'name', 'Ada');
    assert.deepEqual(target, { name: 'Ada' });
    assert.deepEqual(Object.keys(target), ['name']);
    defineSafeProperty(target, 'name', 'Grace');
    assert.equal(target.name, 'Grace');
  });

  it('writes __proto__ as an own property instead of replacing the prototype', () => {
    // `target['__proto__'] = value` reaches `Object.prototype.__proto__`; the
    // helper must not (CodeQL `js/prototype-polluting-assignment`).
    const target: Record<string, unknown> = {};
    defineSafeProperty(target, '__proto__', 'stored');
    assert.equal(Object.getPrototypeOf(target), Object.prototype);
    assert.deepEqual(Object.keys(target), ['__proto__']);
    assert.equal(Object.getOwnPropertyDescriptor(target, '__proto__')?.value, 'stored');
    assert.equal(({} as Record<string, unknown>).length, undefined, 'the global prototype is untouched');
  });

  it('accepts a null-prototype target', () => {
    const target: Record<string, unknown> = Object.create(null);
    defineSafeProperty(target, 'constructor', 1);
    assert.deepEqual(Object.keys(target), ['constructor']);
  });
});

describe('request headers and cookies named like prototype members', () => {
  it('keeps a cookie called __proto__ as an own key', () => {
    const cookies = parseCookies({ cookie: '__proto__=evil; b=2' });
    assert.equal(Object.getPrototypeOf(cookies), Object.prototype);
    assert.deepEqual(Object.keys(cookies).sort(), ['__proto__', 'b']);
    assert.equal(Object.getOwnPropertyDescriptor(cookies, '__proto__')?.value, 'evil');
  });
});
