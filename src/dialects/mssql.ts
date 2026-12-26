/**
 * SQL Server (`tedious`) — `REGEXP_LIKE`, `JSON_VALUE` / `JSON_QUERY`, no
 * `RETURNING`, no upsert (`MERGE` is hand-written in `sql/write.ts`), no
 * `NULLS FIRST|LAST`, no row-valued `IN`, no `IS UNKNOWN`, and `bigint`
 * arrives as text.
 *
 * Driver error numbers are translated to PostgreSQL SQLSTATEs by
 * `mssqlSqlState`, so clients that branch on `error.code` see the same codes
 * as on PostgreSQL.
 */
import { mssqlSqlState } from './errors.js';
import { postgresSql, SESSION_SUPPORTED, withCapabilities } from './shared.js';
import { CAST_DIALECTS } from './casts.js';
import { mssqlConnection } from './connections.js';
import type { DialectSpec } from './types.js';

export const mssql: DialectSpec = {
  name: 'mssql',
  family: 'mssql',
  label: 'SQL Server',
  aliases: ['mssql', 'sqlserver', 'sql-server'],
  knexClient: 'mssql',
  urlSchemes: ['sqlserver', 'mssql'],
  capabilities: withCapabilities({
    storedRoutines: true,
    rowValuedIn: false,
    locationBooleanDigits: true,
    omitIdentityOnWrite: true,
    caseInsensitiveNames: true,
    stringBigInts: true,
    jsonPathFunction: true,
    explain: true,
    outputInserted: true,
    formTextCoercion: true,
    jsonColumnBinding: false,
    refusesArrayOperators: true,
  }),
  connection: { kind: 'network', normalize: mssqlConnection },
  upsertStyle: 'merge',
  cast: CAST_DIALECTS.mssql,
  sql: postgresSql({
    hookRoutineStatement: (routine: string) => `exec ${routine}`,
    ilike(cast: string, placeholder: string): string {
      return `LOWER(${cast}) LIKE LOWER(${placeholder})`;
    },
    regexMatch(cast: string, placeholders: readonly string[]): string {
      return `REGEXP_LIKE(${cast}, ${placeholders[0]})`;
    },
    regexIMatch(cast: string, placeholders: readonly string[]): string {
      return `REGEXP_LIKE(${cast}, ${placeholders[0]}, 'i')`;
    },
    jsonPath(kind, expression, pathLiteral, _operand): string {
      return `${kind === 'text' ? 'JSON_VALUE' : 'JSON_QUERY'}(${expression}, ${pathLiteral})`;
    },
    fullTextQuery(): string | null {
      return null;
    },
    rowIdExpression: null,
    quoteIdentifier(identifier: string): string {
      return `[${identifier.replace(/]/g, ']]')}]`;
    },
  }),
  session: SESSION_SUPPORTED,
  sqlState: (error) => mssqlSqlState(error as { number?: unknown }),
};
