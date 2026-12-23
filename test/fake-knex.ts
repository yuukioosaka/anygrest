import knex from 'knex';
import type { Database } from '../src/db/knex.ts';
import type { ColumnMeta, TableMeta } from '../src/db/schema.ts';
import { SchemaCache } from '../src/db/schema.ts';
import type { QueryAST } from '../src/query/ast.ts';

/** A compiled statement a fake engine answered. */
export interface Compiled {
  sql: string;
  bindings: readonly unknown[];
  /** Knex's statement method (`select`, `insert`, `update`, `delete`, `raw`). */
  method: string;
}

export type Answer = (statement: Compiled) => unknown;

const CLIENTS: Record<string, string> = {
  postgres: 'pg',
  cockroachdb: 'pg',
  mysql: 'mysql',
  mariadb: 'mariadb',
  mssql: 'mssql',
  oracle: 'oracledb',
  sqlite: 'sqlite3',
};

/**
 * A knex-shaped client for an engine with no live server: every builder is
 * compiled by the real Knex dialect compiler (so the SQL, its bindings and its
 * identifier quoting are the driver's own) and its execution is answered by
 * `answer` instead of a socket. `raw` calls and builder awaits both go through
 * `answer`, and every statement is recorded in `calls`.
 */
export function fakeDatabase(
  dialect: Database['dialect'],
  answer: Answer,
  options: { oracleExecute?: (sql: string, binds: unknown[]) => Promise<unknown> } = {},
): { database: Database; calls: Compiled[]; client: knex.Knex; executed: Array<{ sql: string; binds: unknown[] }> } {
  const calls: Compiled[] = [];
  const executed: Array<{ sql: string; binds: unknown[] }> = [];
  const client = knex({ client: CLIENTS[dialect] as string, useNullAsDefault: true });
  const answerStatement = (statement: Compiled): unknown => {
    calls.push(statement);
    return answer(statement);
  };
  const wrap = (builder: knex.Knex.QueryBuilder): knex.Knex.QueryBuilder =>
    new Proxy(builder, {
      get(target, property, receiver) {
        if (property === 'then') {
          return (resolve: (value: unknown) => void, reject: (error: unknown) => void): void => {
            try {
              const compiled = target.toSQL();
              Promise.resolve(
                answerStatement({
                  sql: compiled.sql,
                  bindings: compiled.bindings as unknown[],
                  method: compiled.method,
                }),
              ).then(resolve, reject);
            } catch (error) {
              reject(error);
            }
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (result === target) return wrap(target);
          if (result !== null && typeof result === 'object' && typeof (result as { toSQL?: unknown }).toSQL === 'function') {
            return wrap(result as knex.Knex.QueryBuilder);
          }
          return result;
        };
      },
    });
  const knexFn = ((table: string) => wrap(client(table))) as unknown as Database['knex'];
  // `knex.raw` is both a query (awaited on its own) and a SQL fragment (passed
  // into a builder as a column), so it is wrapped like a builder: its `toSQL`
  // still composes into the outer statement, while awaiting it answers the
  // statement through the handler.
  (knexFn as unknown as { raw: (sql: string, bindings?: unknown[]) => unknown }).raw = (
    sql: string,
    bindings?: unknown[],
  ): unknown => wrap(client.raw(sql, bindings as knex.Knex.RawBinding[]) as unknown as knex.Knex.QueryBuilder);
  (knexFn as unknown as { client: unknown }).client = options.oracleExecute === undefined
    ? client.client
    : {
        wrapIdentifier: (name: string): string => client.client.wrapIdentifier(name),
        acquireConnection: async () => ({
          executeAsync: async (sql: string, binds: unknown[]): Promise<{ outBinds?: unknown[] }> => {
            executed.push({ sql, binds });
            return { outBinds: [await options.oracleExecute!(sql, binds)] };
          },
        }),
        releaseConnection: async (): Promise<void> => {},
      };
  (knexFn as unknown as { transaction: () => Promise<unknown> }).transaction = async () => knexFn;
  (knexFn as unknown as { destroy: () => Promise<void> }).destroy = async () => {
    await client.destroy();
  };
  return { database: { knex: knexFn, dialect } as Database, calls, client, executed };
}

export function column(name: string, over: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'text',
    nullable: true,
    defaultValue: null,
    isGenerated: false,
    isPrimaryKey: false,
    isUnique: false,
    foreignKey: null,
    ...over,
  };
}

export function tableOf(name: string, columns: ColumnMeta[], primaryKey: string[] = []): TableMeta {
  return {
    name,
    kind: 'table',
    columns,
    primaryKey,
    forward: [],
    reverse: [],
  } as TableMeta;
}

export const postsTable = tableOf(
  'posts',
  [
    column('id', { dataType: 'int', isGenerated: true, isPrimaryKey: true, isUnique: true }),
    column('title', { nullable: false }),
    column('body'),
    column('published', { dataType: 'tinyint(1)', defaultValue: '0' }),
  ],
  ['id'],
);

export function schemaOf(dialect: Database['dialect'], tables: TableMeta[]): SchemaCache {
  return new SchemaCache(null, dialect, new Map(tables.map((table) => [table.name, table])));
}

export const queryOf = (table: string, over: Partial<QueryAST> = {}): QueryAST => ({
  table,
  select: [{ kind: 'column', column: '*', alias: '*' }],
  filters: null,
  orders: [],
  ...over,
});
