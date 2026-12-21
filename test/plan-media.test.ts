import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalMediaType,
  decodePlanMediaType,
  planContentType,
  PLAN_OPTIONS,
  type PlanRequest,
} from '../src/http/plan-media.js';

describe('plan media type', () => {
  it('reads the format from the subtype', () => {
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan'), { format: 'text', options: [], for: 'application/json' });
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan+text'), { format: 'text', options: [], for: 'application/json' });
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan+json'), { format: 'json', options: [], for: 'application/json' });
  });

  it('compares the type case-insensitively', () => {
    assert.equal(decodePlanMediaType('APPLICATION/VND.PGRST.PLAN+JSON')?.format, 'json');
  });

  it('is null for anything that is not a plan type', () => {
    assert.equal(decodePlanMediaType('application/json'), null);
    assert.equal(decodePlanMediaType('text/csv'), null);
    assert.equal(decodePlanMediaType('*/*'), null);
    assert.equal(decodePlanMediaType('nope'), null);
  });

  it('reads options in canonical order, ignoring unknown values and duplicates', () => {
    const plan = decodePlanMediaType('application/vnd.pgrst.plan+json; options=wal|analyze|foo|analyze');
    assert.deepEqual(plan?.options, ['analyze', 'wal']);
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan+json; options=')?.options, []);
    assert.deepEqual(PLAN_OPTIONS, ['analyze', 'verbose', 'settings', 'buffers', 'wal']);
  });

  it('reads a quoted for parameter and canonicalizes it', () => {
    assert.equal(
      decodePlanMediaType('application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object"')?.for,
      'application/vnd.pgrst.object+json',
    );
    assert.equal(decodePlanMediaType('application/vnd.pgrst.plan+json; for="text/xml"')?.for, 'text/xml');
    assert.equal(decodePlanMediaType('application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object+json;nulls=stripped"')?.for, 'application/vnd.pgrst.object+json;nulls=stripped');
  });

  it('accepts a trailing semicolon and unquoted parameters', () => {
    const plan = decodePlanMediaType('application/vnd.pgrst.plan+json; options=analyze;');
    assert.deepEqual(plan?.options, ['analyze']);
    assert.equal(decodePlanMediaType('application/vnd.pgrst.plan+json;options=verbose')?.options[0], 'verbose');
  });

  it('builds the Content-Type PostgREST echoes', () => {
    const base: PlanRequest = { format: 'json', options: [], for: 'application/json' };
    assert.equal(planContentType(base), 'application/vnd.pgrst.plan+json; for="application/json"; charset=utf-8');
    assert.equal(
      planContentType({ ...base, options: ['analyze', 'wal'] }),
      'application/vnd.pgrst.plan+json; for="application/json"; options=analyze|wal; charset=utf-8',
    );
    assert.equal(
      planContentType({ format: 'text', options: ['verbose'], for: 'application/vnd.pgrst.object+json' }),
      'application/vnd.pgrst.plan+text; for="application/vnd.pgrst.object+json"; options=verbose; charset=utf-8',
    );
  });

  it('canonicalizes for media types like toMime', () => {
    assert.equal(canonicalMediaType('application/vnd.pgrst.array'), 'application/json');
    assert.equal(canonicalMediaType('application/vnd.pgrst.array+json;nulls=stripped'), 'application/vnd.pgrst.array+json;nulls=stripped');
    assert.equal(canonicalMediaType('application/vnd.twkb'), 'application/vnd.twkb');
  });

  it('keeps the canonical name of every media type it knows', () => {
    for (const [input, expected] of [
      ['application/geo+json', 'application/geo+json'],
      ['application/openapi+json', 'application/openapi+json'],
      ['application/x-www-form-urlencoded', 'application/x-www-form-urlencoded'],
      ['application/octet-stream', 'application/octet-stream'],
      ['text/csv', 'text/csv'],
      ['text/plain', 'text/plain'],
      ['text/xml', 'text/xml'],
      ['application/vnd.pgrst.object', 'application/vnd.pgrst.object+json'],
    ] as const) {
      assert.equal(canonicalMediaType(input), expected, input);
    }
  });

  it('lowercases a for value that is not a media type', () => {
    assert.equal(canonicalMediaType(' Not A Type '), 'not a type');
    assert.equal(decodePlanMediaType('application/vnd.pgrst.plan; for="not a type"')?.for, 'not a type');
  });

  it('accepts spaces around parameters and ignores a malformed tail', () => {
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan ; options = analyze|wal ; for = "text/csv";'), {
      format: 'text',
      options: ['analyze', 'wal'],
      for: 'text/csv',
    });
    assert.equal(decodePlanMediaType('application/vnd.pgrst.plan; for="application/json"')?.for, 'application/json');
    // A parameter without a value, with an empty name, an unterminated quote or
    // a trailing word is dropped; the entry itself is still a plan type.
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan; key'), {
      format: 'text',
      options: [],
      for: 'application/json',
    });
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan; =v')?.options, []);
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan; a="unterminated')?.options, []);
    assert.deepEqual(decodePlanMediaType('application/vnd.pgrst.plan; options=analyze foo')?.options, ['analyze']);
    assert.equal(decodePlanMediaType('app lication/json'), null);
    assert.equal(decodePlanMediaType('application/js on'), null);
  });
});
