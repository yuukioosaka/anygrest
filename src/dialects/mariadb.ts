/**
 * MariaDB 11 — MySQL-compatible, but its own engine:
 * - no `REGEXP_LIKE`, so `match` is `REGEXP BINARY` and `imatch` binds PCRE's
 *   inline `(?i)` flag (`REGEXP CONCAT(?, ?)`);
 * - JSON is an alias for `LONGTEXT`, so a column declared `json` reports
 *   `longtext` and the JSON path read falls through to `JSON_EXTRACT` /
 *   `JSON_UNQUOTE`;
 * - `EXPLAIN ANALYZE` answers text rather than JSON (`db/explain.ts`).
 */
import { mysqlConnection } from './connections.js';
import { mysqlSql, SESSION_SUPPORTED, withCapabilities } from './shared.js';
import { CAST_DIALECTS } from './casts.js';
import type { DialectSpec } from './types.js';

export const mariadb: DialectSpec = {
  name: 'mariadb',
  family: 'mysql',
  label: 'MariaDB',
  aliases: ['mariadb'],
  knexClient: 'mysql2',
  urlSchemes: ['mariadb'],
  capabilities: withCapabilities({
    storedRoutines: true,
    upsert: true,
    caseInsensitiveNames: true,
    backslashEscapes: true,
    likeIsCaseInsensitive: true,
    numericBooleans: true,
    explain: true,
    outputInserted: false,
    formTextCoercion: true,
    jsonColumnBinding: true,
    refusesArrayOperators: true,
    roleGrantsViaShowGrants: true,
    analyzeFormatJson: true,
  }),
  connection: { kind: 'network', normalize: mysqlConnection },
  upsertStyle: 'onDuplicateKey',
  cast: CAST_DIALECTS.mariadb,
  sql: mysqlSql({
    regexMatch(cast: string, placeholders: readonly string[]): string {
      return `${cast} REGEXP BINARY ${placeholders[0]}`;
    },
    regexIMatch(cast: string, placeholders: readonly string[]): string {
      return `${cast} REGEXP CONCAT(?, ${placeholders[0]})`;
    },
    regexBindings(insensitive: boolean, value: string): string[] {
      return insensitive ? ['(?i)', value] : [value];
    },
    jsonPath(kind, expression, pathLiteral, _operand): string {
      const extracted = `json_extract(${expression}, ${pathLiteral})`;
      return kind === 'text' ? `json_unquote(${extracted})` : extracted;
    },
  }),
  session: SESSION_SUPPORTED,
};
