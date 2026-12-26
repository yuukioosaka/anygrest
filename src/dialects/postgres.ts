/**
 * PostgreSQL — the reference engine anygrest targets.
 *
 * Everything PostgREST relies on natively is on here: `ILIKE`, `~` / `~*`,
 * `IS DISTINCT FROM`, `to_tsquery`, `RETURNING`, `ON CONFLICT`,
 * `EXPLAIN (FORMAT JSON)`, `NULLS FIRST|LAST`, `ctid` and `LATERAL`.
 */
import { postgresSql, SESSION_SUPPORTED, withCapabilities } from './shared.js';
import type { DialectSpec } from './types.js';

export const postgres: DialectSpec = {
  name: 'postgres',
  family: 'postgres',
  label: 'PostgreSQL',
  aliases: ['postgres', 'postgresql', 'pg'],
  knexClient: 'pg',
  urlSchemes: ['postgres', 'postgresql'],
  keepsRawNames: true,
  capabilities: withCapabilities({
    storedRoutines: true,
    emptyObjectJsonInsert: true,
    jsonbWrap: true,
    pgJsonFamily: true,
    nativeIlike: true,
    insertReturning: true,
    booleanLiterals: true,
    upsert: true,
    explainJson: true,
    nullsOrdering: true,
    rowId: true,
    rowIdCast: true,
    computedRelations: true,
    deferredConstraints: true,
    explain: true,
    namedArguments: true,
    outputInserted: false,
    formTextCoercion: false,
    jsonColumnBinding: true,
    searchPath: true,
    jsonbOperand: true,
    routineReturnShapes: true,
    dottedIdentifierIsOne: true,
  }),
  upsertStyle: 'onconflict',
  connection: { kind: 'network', pgTextParsers: true },
  sql: postgresSql({
    hookRoutineStatement: (routine: string) => `select * from ${routine}()`,
  }),
  session: { supported: true, deferredConstraints: true },
};
