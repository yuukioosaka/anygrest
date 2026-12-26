/**
 * Building blocks shared by the per-engine `DialectSpec` files.
 *
 * Each engine file imports these helpers and overrides only what its dialect
 * spells differently, so a reader opening `oracle.ts` sees exactly what makes
 * Oracle Oracle.
 */
import type { Dialect, DialectFamily } from './names.js';
import type { DialectCapabilities, DialectSessionSpec, DialectSql } from './types.js';

/** Every capability off unless the engine turns it on. */
export const BASE_CAPABILITIES: DialectCapabilities = {
  nativeIlike: false,
  insertReturning: false,
  booleanLiterals: false,
  upsert: false,
  explainJson: false,
  nullsOrdering: false,
  caseInsensitiveNames: false,
  backslashEscapes: false,
  likeIsCaseInsensitive: false,
  numericBooleans: false,
  stringBigInts: false,
  jsonPathFunction: false,
  rowId: false,
  rowIdCast: false,
  computedRelations: false,
  deferredConstraints: false,
  explain: false,
  namedArguments: false,
  outputInserted: false,
  formTextCoercion: false,
  jsonColumnBinding: false,
  searchPath: false,
  jsonbOperand: false,
  routineReturnShapes: false,
  dottedIdentifierIsOne: false,
  refusesArrayOperators: false,
  roleGrantsViaShowGrants: false,
  analyzeFormatJson: false,
  storedRoutines: false,
  boundedMutations: true,
  rowValuedIn: true,
  jsonbWrap: false,
  pgJsonFamily: false,
  locationBooleanDigits: false,
  multiRowValues: true,
  returningInto: false,
  omitIdentityOnWrite: false,
  lowerCasePayloadKeys: false,
  emptyObjectJsonInsert: false,
  catalogueNamesQuoted: false,
  setReturningTableFunction: false,
  strictLiteralTypes: true,
  returningUpsertTargets: false,
};

/** Capabilities = base plus the engine's overrides. */
export function withCapabilities(overrides: Partial<DialectCapabilities>): DialectCapabilities {
  return Object.freeze({ ...BASE_CAPABILITIES, ...overrides });
}

/** `contains` / `overlap` / range operators need PostgreSQL array/range types. */
function unsupportedArrayOperator(operator: string, dialect: Dialect): never {
  throw Object.assign(
    new Error(`the '${operator}' operator is not supported by ${dialect}`),
    { name: 'AnygrestError', code: 'PGRST100' },
  );
}

/** The PostgreSQL-family `->`/`->>` reader, the baseline of `jsonPath`. */
function arrowJsonPath(kind: 'text' | 'json', expression: string, _path: string, operand: string, dialect: Dialect): string {
  const arrow = kind === 'text' || dialect !== 'postgres' ? '->>' : '->';
  return `${expression} ${arrow} ${operand}`;
}

/** A dialect whose SQL spellings are Postgres-like except where overridden. */
export function postgresSql(overrides: Partial<DialectSql> = {}): DialectSql {
  return {
    ilike(cast: string, placeholder: string): string {
      return `${cast} ILIKE ${placeholder}`;
    },
    regexMatch(cast: string, placeholders: readonly string[]): string {
      return `${cast} ~ ${placeholders[0]}`;
    },
    regexIMatch(cast: string, placeholders: readonly string[]): string {
      return `${cast} ~* ${placeholders[0]}`;
    },
    regexBindings(_insensitive: boolean, value: string): string[] {
      return [value];
    },
    distinctFrom(cast: string, right: string): string {
      return `${cast} IS DISTINCT FROM ${right}`;
    },
    jsonPath(kind, expression, path, operand): string {
      return arrowJsonPath(kind, expression, path, operand, 'postgres');
    },
    fullTextQuery(kind, dictionary, term): string | null {
      const fn = kind === 'fts'
        ? 'to_tsquery'
        : kind === 'plfts'
          ? 'plainto_tsquery'
          : kind === 'phfts'
            ? 'phraseto_tsquery'
            : 'websearch_to_tsquery';
      const config = dictionary === null ? '' : `'${dictionary.replace(/'/g, "''")}', `;
      return `${fn}(${config}${term})`;
    },
    rowIdExpression: 'ctid',
    subqueryAlias: ' as ',
    joinAlias: ' as ',
    quoteIdentifier(identifier: string): string {
      return `"${identifier.replace(/"/g, '""')}"`;
    },
    fromClause: '',
    setReturningCall(name: string, props: string, alias: string): string {
      return `select * from ${name}(${props}) ${alias}`;
    },
    mergeTargetAlias: ' as target',
    mergeSourceAlias(entry, _wrap, values, columns): string {
      return `(values (${values})) as source (${columns})`;
    },
    mergeCondition(match: string): string {
      return `on ${match}`;
    },
    ...overrides,
  };
}

/** A dialect with no native `ILIKE` / regex / full-text (MySQL family base). */
export function mysqlSql(overrides: Partial<DialectSql> = {}): DialectSql {
  return postgresSql({
    ilike(cast: string, placeholder: string): string {
      return `LOWER(${cast}) LIKE LOWER(${placeholder})`;
    },
    regexMatch(cast: string, placeholders: readonly string[]): string {
      return `REGEXP_LIKE(${cast}, ${placeholders[0]}, 'c')`;
    },
    regexIMatch(cast: string, placeholders: readonly string[]): string {
      return `REGEXP_LIKE(${cast}, ${placeholders[0]}, 'i')`;
    },
    distinctFrom(cast: string, right: string): string {
      return `NOT (${cast} <=> ${right})`;
    },
    jsonPath(kind, expression, _path, operand): string {
      return arrowJsonPath(kind, expression, _path, operand, 'mysql');
    },
    fullTextQuery(): string | null {
      return null;
    },
    rowIdExpression: null,
    quoteIdentifier(identifier: string): string {
      return `\`${identifier.replace(/`/g, '``')}\``;
    },
    ...overrides,
  });
}

/** The session spec for engines that support request context. */
export const SESSION_SUPPORTED: DialectSessionSpec = { supported: true, deferredConstraints: false };

/** A throw for an operator the engine cannot express. */
export { unsupportedArrayOperator };

/** A type alias so engine files can annotate their spec without importing `types.ts` twice. */
export type EngineFamily = DialectFamily;
