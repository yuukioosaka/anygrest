/**
 * Public entry point for the dialect model.
 *
 * Re-exports the vocabulary (`Dialect`, `DialectFamily`), the registry
 * (`SPECS`, `specFor`), and the helpers the rest of anygrest uses to ask
 * "which engine is this?" without switching on a string.
 */
export {
  DIALECT_ALIASES,
  KNEX_CLIENTS,
  URL_SCHEMES,
  clientFromUrl,
  detectDialectFromKnexClient,
  dialectFamily,
  dialectName,
  isCockroach,
  normalizeDialect,
  type Dialect,
  type DialectFamily,
  type DialectInfo,
} from './names.js';
export { DIALECT_SPECS, SPECS, capabilitiesOf, dialectLabel, specFor } from './registry.js';
export type { DialectCapabilities, DialectSessionSpec, DialectSpec, DialectSql } from './types.js';
export { matchOracleColumn, mssqlSqlState, oracleSqlState } from './errors.js';
