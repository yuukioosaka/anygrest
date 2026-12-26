import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DIALECT_ALIASES, KNEX_CLIENTS, URL_SCHEMES, normalizeDialect } from '../src/dialects/names.ts';
import { SPECS, capabilitiesOf, specFor } from '../src/dialects/registry.ts';
import { DIALECT_SPECS } from '../src/dialects/specs.ts';

describe('dialect registry', () => {
  it('registers every dialect with a spec, a Knex client, aliases and URL schemes', () => {
    const names = new Set(DIALECT_SPECS.map((spec) => spec.name));
    assert.deepEqual([...Object.keys(SPECS)].sort(), [...names].sort());
    for (const name of names) {
      const spec = specFor(name);
      assert.equal(spec.name, name);
      assert.equal(KNEX_CLIENTS[name], spec.knexClient, name);
      assert.equal(normalizeDialect(name), name, `alias for ${name}`);
      assert.ok(spec.label.length > 0, `label for ${name}`);
      assert.ok(Object.isFrozen(spec.capabilities), `capabilities of ${name}`);
    }
  });

  it('resolves every alias and URL scheme back to a registered dialect', () => {
    for (const [alias, dialect] of Object.entries(DIALECT_ALIASES)) {
      assert.equal(normalizeDialect(alias), dialect, alias);
      assert.equal(specFor(alias).name, dialect, alias);
    }
    for (const [scheme, dialect] of Object.entries(URL_SCHEMES)) {
      assert.equal(normalizeDialect(scheme), dialect, scheme);
      assert.equal(specFor(scheme).name, dialect, scheme);
    }
  });

  it('gives every engine distinct capability values only where it differs', () => {
    assert.equal(capabilitiesOf('postgres').nativeIlike, true);
    assert.equal(capabilitiesOf('cockroachdb').deferredConstraints, false);
    assert.equal(capabilitiesOf('sqlite').insertReturning, true);
    assert.equal(capabilitiesOf('mssql').caseInsensitiveNames, true);
    assert.equal(capabilitiesOf('oracle').numericBooleans, true);
    assert.equal(capabilitiesOf('mysql').backslashEscapes, true);
  });

  it('falls back to the SQLite spec for an unknown dialect name', () => {
    assert.equal(specFor('unknown').name, 'sqlite');
    assert.equal(capabilitiesOf('unknown').nativeIlike, false);
  });
});
