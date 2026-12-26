/**
 * MySQL 8 — `REGEXP_LIKE(..., 'c'|'i')`, `ON DUPLICATE KEY`, no `RETURNING`,
 * no `NULLS FIRST|LAST`, a case-insensitive default collation (so `like` is
 * forced with `BINARY`) and backslash escapes in plain string literals.
 */
import { mysqlConnection } from './connections.js';
import { mysqlSql, SESSION_SUPPORTED, withCapabilities } from './shared.js';
import { CAST_DIALECTS } from './casts.js';
import type { DialectSpec } from './types.js';

export const mysql: DialectSpec = {
  name: 'mysql',
  family: 'mysql',
  label: 'MySQL',
  aliases: ['mysql', 'mysql2'],
  knexClient: 'mysql2',
  urlSchemes: ['mysql'],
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
  }),
  connection: { kind: 'network', normalize: mysqlConnection },
  upsertStyle: 'onDuplicateKey',
  cast: CAST_DIALECTS.mysql,
  sql: mysqlSql(),
  session: SESSION_SUPPORTED,
};
