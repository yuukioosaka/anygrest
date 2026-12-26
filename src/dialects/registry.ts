/**
 * The one place that knows every engine anygrest supports.
 *
 * `SPECS` is typed as `Record<Dialect, DialectSpec>`: adding a name to the
 * `Dialect` union in `names.ts` makes TypeScript demand its spec here, so an
 * engine cannot be half-registered. Everything else in the codebase reads an
 * engine through `specFor()` instead of switching on the name.
 */
import { DEFAULT_DIALECT, dialectName, isKnownDialect, normalizeDialect, type Dialect, type DialectInfo } from './names.js';
import { DIALECT_SPECS } from './specs.js';
import type { DialectCapabilities, DialectSpec } from './types.js';

function buildRegistry(specs: readonly DialectSpec[]): Record<Dialect, DialectSpec> {
  const registry = {} as Record<Dialect, DialectSpec>;
  for (const spec of specs) {
    if (registry[spec.name] !== undefined) {
      throw new Error(`duplicate dialect spec: ${spec.name}`);
    }
    registry[spec.name] = spec;
  }
  return registry;
}

/** Every dialect's spec, keyed by `Dialect`. */
export const SPECS: Readonly<Record<Dialect, DialectSpec>> = buildRegistry(DIALECT_SPECS);

/** The spec of a dialect (or of a `{ dialect }` info object). */
/** The spec of a dialect, or the plainest engine's for a name that is not one of them. */
export function specFor(dialect: DialectInfo | string): DialectSpec {
  const name = dialectName(dialect);
  return SPECS[name] ?? SPECS[normalizeDialect(name) ?? 'sqlite'] ?? SPECS.sqlite;
}

/** The capability table of a dialect. */
export function capabilitiesOf(dialect: DialectInfo | string): DialectCapabilities {
  return specFor(dialect).capabilities;
}

/** The human label of a dialect (`PostgreSQL`, `SQL Server`, …). */
export { DEFAULT_DIALECT, isKnownDialect };

export function dialectLabel(dialect: DialectInfo | string): string {
  return specFor(dialect).label;
}

/** SQLServer is the one engine whose Knex client wants `.version` pre-seeded; see `knex.ts`. */
export { SPECS as DIALECT_SPECS };
