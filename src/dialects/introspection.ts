/**
 * Which introspection reader each engine uses (the readers themselves live in
 * `db/schema.ts`; only the selection is dialect knowledge).
 */
import type { Knex } from 'knex';
import type { FunctionMeta, IntrospectOptions, RawSchema } from '../db/schema.js';
import {
  readMssqlFunctions,
  readMssqlSchema,
  readMysqlFunctions,
  readMysqlSchema,
  readOracleFunctions,
  readOracleSchema,
  readPostgresFunctions,
  readPostgresSchema,
  readSqliteSchema,
} from '../db/schema.js';
import type { DialectInfo } from './names.js';
import { specFor } from './registry.js';

export type SchemaReader = (db: Knex, options: IntrospectOptions) => Promise<RawSchema>;
export type FunctionsReader = (db: Knex, options: IntrospectOptions) => Promise<Map<string, FunctionMeta[]>>;

const SCHEMA_READERS: Record<string, SchemaReader> = {
  postgres: (db, options) => readPostgresSchema(db, { schema: options.schema }),
  cockroachdb: (db, options) => readPostgresSchema(db, { cockroach: true, schema: options.schema }),
  mysql: (db) => readMysqlSchema(db, 'mysql'),
  mariadb: (db) => readMysqlSchema(db, 'mariadb'),
  mssql: (db, options) => readMssqlSchema(db, options.schema ?? '', 'mssql'),
  oracle: (db, options) => readOracleSchema(db, options.schema ?? '', 'oracle'),
  sqlite: (db) => readSqliteSchema(db),
};

const FUNCTIONS_READERS: Record<string, FunctionsReader> = {
  postgres: (db, options) => readPostgresFunctions(db, options),
  mysql: (db) => readMysqlFunctions(db),
  mariadb: (db) => readMysqlFunctions(db),
  mssql: (db) => readMssqlFunctions(db),
  oracle: (db, options) => readOracleFunctions(db, options),
};

function dialectKey(dialect: DialectInfo | string): string {
  return specFor(dialect).name;
}

/** The schema reader for a dialect; SQLite is the fallback for unknown names. */
export function schemaReader(dialect: DialectInfo | string): SchemaReader {
  return SCHEMA_READERS[dialectKey(dialect)] ?? SCHEMA_READERS.sqlite!;
}

/** The `/rpc` function reader for a dialect, or `undefined` when it has none. */
export function functionsReader(dialect: DialectInfo | string): FunctionsReader | undefined {
  return FUNCTIONS_READERS[dialectKey(dialect)];
}
