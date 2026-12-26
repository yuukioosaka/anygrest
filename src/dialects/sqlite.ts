/**
 * SQLite — an embedded engine with no server, no roles and no session context:
 * `insertReturning` holds (3.35+), there is no `ILIKE`, no regex, no
 * full-text `to_tsquery`, no `NULLS FIRST|LAST`; JSON reads through
 * `json_extract`, the physical row id is `rowid`, and request context is
 * refused outright (`session.unsupportedMessage`).
 */
import { postgresSql, withCapabilities } from './shared.js';
import { CAST_DIALECTS } from './casts.js';
import type { DialectSpec } from './types.js';

export const sqlite: DialectSpec = {
  name: 'sqlite',
  family: 'sqlite',
  label: 'SQLite',
  aliases: ['sqlite', 'sqlite3'],
  knexClient: 'sqlite3',
  urlSchemes: [],
  capabilities: withCapabilities({
    strictLiteralTypes: false,
    returningUpsertTargets: true,
    insertReturning: true,
    upsert: true,
    caseInsensitiveNames: true,
    rowId: true,
    explain: true,
    outputInserted: false,
    formTextCoercion: true,
    jsonColumnBinding: true,
    dottedIdentifierIsOne: true,
  }),
  connection: { kind: 'file' },
  upsertStyle: 'onconflict',
  cast: CAST_DIALECTS.sqlite,
  sql: postgresSql({
    ilike(cast: string, placeholder: string): string {
      return `LOWER(${cast}) LIKE LOWER(${placeholder})`;
    },
    /** SQLite has no regex function (its driver cannot register one). */
    regexMatch(): string {
      throw regexUnsupported('match');
    },
    regexIMatch(): string {
      throw regexUnsupported('imatch');
    },
    jsonPath(_kind, expression, pathLiteral, _operand): string {
      return `json_extract(${expression}, ${pathLiteral})`;
    },
    fullTextQuery(): string | null {
      return null;
    },
    rowIdExpression: 'rowid',
  }),
  session: {
    supported: false,
    deferredConstraints: false,
    unsupportedMessage: 'SQLite has no session variables and does not support request context',
  },
};

function regexUnsupported(operator: string): never {
  // `AnygrestError` is imported by callers; the SQL builder rethrows with the
  // proper class when it wraps this. Kept as a plain Error to avoid a cycle
  // between `src/dialects` and `src/errors`.
  throw Object.assign(new Error(`the '${operator}' operator is not supported by sqlite`), { name: 'AnygrestError', code: 'PGRST100' });
}
