/**
 * The request-context session implementation of each engine.
 *
 * Lives inside `src/dialects/` so the engine mapping is not spread over the
 * session code; `src/db/session.ts` keeps the classes and the generic
 * transaction handling.
 */
import {
  MssqlSession,
  MysqlSession,
  OracleSession,
  PostgresSession,
  type ContextOptions,
  type DialectSession,
} from '../db/session.js';
import type { Dialect, DialectInfo } from './names.js';
import { SPECS, specFor } from './registry.js';
import type { DialectSpec } from './types.js';

/** The session class of an engine (PostgreSQL family: CockroachDB is the alternate form). */
export function createSession(dialect: DialectInfo, options: ContextOptions = {}): DialectSession {
  const spec = specFor(dialect);
  if (!spec.session.supported) {
    throw new Error(spec.session.unsupportedMessage ?? `${spec.label} does not support request context`);
  }
  switch (spec.family) {
    case 'postgres':
      return new PostgresSession(spec.name === 'cockroachdb', options);
    case 'mysql':
      return new MysqlSession();
    case 'mssql':
      return new MssqlSession();
    case 'oracle':
      return new OracleSession(options);
    default:
      throw new Error(`${spec.label} does not support request context`);
  }
}

/** Every dialect that has request-context support. */
export const SESSION_CONTEXT_DIALECTS: readonly Dialect[] = (Object.values(SPECS) as DialectSpec[])
  .filter((spec) => spec.session.supported)
  .map((spec) => spec.name);
