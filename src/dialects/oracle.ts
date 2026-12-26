/**
 * Oracle 23ai — `REGEXP_LIKE`, `DECODE(a, b, 0, 1) = 1` for `IS DISTINCT FROM`,
 * `JSON_VALUE` / `JSON_QUERY`, `NULLS FIRST|LAST`, `ROWID`, no `RETURNING` and
 * no upsert (`MERGE` is hand-written in `sql/write.ts`).
 *
 * Oracle folds every unquoted identifier to upper case: schema names are
 * upper-cased on the way in (`schema.ts`), hook routines are quoted upper-case
 * (`app.ts`), and result keys are folded back with `caseInsensitiveKeys`.
 * The sub-query alias has no `AS` (`(select …) t`, not `(select …) as t`),
 * and `ORA-nnnnn` error numbers are mapped to PostgreSQL SQLSTATEs.
 */
import { matchOracleColumn, oracleSqlState } from './errors.js';
import { postgresSql, SESSION_SUPPORTED, withCapabilities } from './shared.js';
import { CAST_DIALECTS } from './casts.js';
import { assertOracleIdentifier } from '../db/schema.js';
import type { DialectSpec } from './types.js';

export const oracle: DialectSpec = {
  name: 'oracle',
  family: 'oracle',
  label: 'Oracle',
  aliases: ['oracle', 'oracledb'],
  knexClient: 'oracledb',
  urlSchemes: ['oracle'],
  capabilities: withCapabilities({
    storedRoutines: true,
    nullsOrdering: true,
    caseInsensitiveNames: true,
    jsonPathFunction: true,
    numericBooleans: true,
    rowId: true,
    explain: true,
    outputInserted: false,
    formTextCoercion: true,
    jsonColumnBinding: false,
    dottedIdentifierIsOne: true,
    refusesArrayOperators: true,
    multiRowValues: false,
    returningInto: true,
    lowerCasePayloadKeys: true,
    catalogueNamesQuoted: true,
    setReturningTableFunction: true,
  }),
  connection: { kind: 'network', extra: oracleIdentifying },
  upsertStyle: 'merge',
  cast: CAST_DIALECTS.oracle,
  sql: postgresSql({
    hookRoutineStatement: (routine: string) => `begin ${routine}; end;`,
    ilike(cast: string, placeholder: string): string {
      return `LOWER(${cast}) LIKE LOWER(${placeholder})`;
    },
    regexMatch(cast: string, placeholders: readonly string[]): string {
      return `REGEXP_LIKE(${cast}, ${placeholders[0]})`;
    },
    regexIMatch(cast: string, placeholders: readonly string[]): string {
      return `REGEXP_LIKE(${cast}, ${placeholders[0]}, 'i')`;
    },
    distinctFrom(cast: string, right: string): string {
      return `DECODE(${cast}, ${right}, 0, 1) = 1`;
    },
    jsonPath(kind, expression, pathLiteral, _operand): string {
      return `${kind === 'text' ? 'JSON_VALUE' : 'JSON_QUERY'}(${expression}, ${pathLiteral})`;
    },
    fullTextQuery(): string | null {
      return null;
    },
    rowIdExpression: 'ROWID',
    subqueryAlias: ' ',
    fromClause: ' from dual',
    setReturningCall(name: string, props: string, alias: string): string {
      return `select * from table(${name}(${props})) ${alias}`;
    },
    mergeTargetAlias: ' target',
    mergeSourceAlias(entry, wrap): string {
      const columns = entry.map(([key], index) => `? as ${wrap(key)}`).join(', ');
      return `(select ${columns} from dual) source`;
    },
    mergeCondition(match: string): string {
      return `on (${match})`;
    },
  }),
  session: SESSION_SUPPORTED,
  sqlState: (error) => oracleSqlState(error as { errorNum?: unknown; code?: unknown }),
  unknownColumn: matchOracleColumn,
  assertSchemaIdentifier: (name, label) => assertOracleIdentifier(name, label),
  /** Oracle refuses a schema name that is not a plain identifier it can fold. */
  validateSchemaName(name: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_$#]*$/.test(name);
  },
};

/** Knex's identifier quoting for Oracle: only a plain name the engine would fold is upper-cased. */
export function oracleIdentifying(): Record<string, unknown> {
  return {
    wrapIdentifier: (value: string, origImpl: (v: string) => string) => {
      if (value === '*') return origImpl(value);
      // Only a name Oracle itself folds -- one it stores upper-case because it
      // is plain and unquoted -- is upper-cased. A quoted name keeps the
      // spelling it was created with, and mixed case or any character an
      // unquoted identifier cannot hold (`field-with_sep`, `myId`) means it
      // was quoted, so it is passed through as written.
      const plain = /^[A-Za-z_][A-Za-z0-9_$#]*$/.test(value);
      const folded = value === value.toUpperCase() || value === value.toLowerCase();
      return origImpl(plain && folded ? value.toUpperCase() : value);
    },
  };
}

