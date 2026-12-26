/**
 * CockroachDB — speaks the PostgreSQL wire protocol with a few gaps.
 *
 * It carries `ILIKE`, `~`, `RETURNING` and `ON CONFLICT`, but:
 * - `EXPLAIN (FORMAT JSON)` is refused, so `count=planned` must not be asked
 *   (a refused statement aborts the transaction the read runs in, 25P02);
 * - `SET CONSTRAINTS ALL IMMEDIATE` answers "unimplemented: this syntax", so
 *   the deferred-constraint check is not asked for;
 * - Knex's `pg` dialect runs `select version()` on every connection and its
 *   parser throws on `CockroachDB CCL …` — handled by `neutralizeVersionCheck`
 *   in `db/knex.ts` (keyed on `isCockroach`).
 */
import { postgresSql, withCapabilities } from './shared.js';
import type { DialectSpec } from './types.js';

export const cockroachdb: DialectSpec = {
  name: 'cockroachdb',
  family: 'postgres',
  label: 'CockroachDB',
  aliases: ['cockroachdb', 'cockroach', 'cockroach-db'],
  knexClient: 'pg',
  urlSchemes: ['cockroachdb', 'cockroach', 'cockroach-db'],
  capabilities: withCapabilities({
    storedRoutines: true,
    emptyObjectJsonInsert: true,
    jsonbWrap: true,
    pgJsonFamily: true,
    nativeIlike: true,
    insertReturning: true,
    booleanLiterals: true,
    upsert: true,
    explainJson: false,
    nullsOrdering: true,
    rowId: true,
    rowIdCast: true,
    computedRelations: true,
    deferredConstraints: false,
    explain: true,
    outputInserted: false,
    formTextCoercion: true,
    jsonColumnBinding: false,
    searchPath: true,
    jsonbOperand: true,
    routineReturnShapes: true,
    dottedIdentifierIsOne: true,
  }),
  upsertStyle: 'onconflict',
  connection: { kind: 'network', pgTextParsers: true, neutralizeVersionCheck: true },
  sql: postgresSql({
    hookRoutineStatement: (routine: string) => `select * from ${routine}()`,
  }),
  session: { supported: true, deferredConstraints: false },
};
