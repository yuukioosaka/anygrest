import knex, { type Knex } from 'knex';
import { createRequire } from 'node:module';
import { registerSqliteFunctions, type SqliteFunctions } from './knex.js';

/**
 * Helper for SQLite via the `sqlite3` driver (declared as a devDependency for
 * the demo server; production users installing the library must add it).
 *
 * With `sqliteFunctions`, the connections are Node's built-in `node:sqlite`
 * (`DatabaseSync`), which has `db.function` (the `sqlite3` package does not):
 * the host registers application-defined functions and anygrest feeds them the
 * request context (see `docs/rls.md`, SQLite).
 */
export function createSqliteKnex(
  filename = ':memory:',
  sqliteFunctions?: SqliteFunctions,
): Knex {
  const instance = knex({
    client: 'sqlite3',
    connection: { filename },
    useNullAsDefault: true,
  });
  if (sqliteFunctions) {
    useNodeSqlite(instance, filename, sqliteFunctions);
    registerSqliteFunctions(instance, sqliteFunctions);
  }
  return instance;
}

/**
 * Points a Knex `sqlite3` client at `node:sqlite`'s `DatabaseSync`: one shared
 * connection (SQLite's pool is a single connection anyway), every statement
 * through `prepare`, and `function()` available on the connection.
 */
function useNodeSqlite(instance: Knex, filename: string, sqliteFunctions: SqliteFunctions): void {
  // Loaded lazily so a caller without `sqliteFunctions` never touches it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const client = instance.client as unknown as {
    acquireRawConnection: () => Promise<unknown>;
    destroyRawConnection: (connection: unknown) => Promise<void>;
    _query: (connection: unknown, obj: { sql: string; bindings?: unknown[]; method?: string; response?: unknown; context?: unknown }) => Promise<unknown>;
  };
  const db = new DatabaseSync(filename);
  sqliteFunctions.define(db);
  client.acquireRawConnection = async () => db;
  client.destroyRawConnection = async () => db.close();
  client._query = (connection, obj) =>
    new Promise((resolve, reject) => {
      try {
        const conn = connection as InstanceType<typeof DatabaseSync>;
        const bindings = (obj.bindings ?? []) as Array<string | number | bigint | null | Uint8Array>;
        const statement = conn.prepare(obj.sql);
        const method = obj.method;
        if (method === 'insert' || method === 'update' || method === 'del' || method === 'counter') {
          if ((method === 'insert' || method === 'update') && obj.response !== undefined) {
            obj.response = statement.all(...bindings);
          } else {
            const result = statement.run(...bindings);
            obj.response = result;
            obj.context = { lastID: result.lastInsertRowid, changes: result.changes };
          }
        } else {
          obj.response = statement.all(...bindings);
        }
        resolve(obj);
      } catch (error) {
        reject(error);
      }
    });
}

export async function sqlitePragmaForeignKeys(db: Knex): Promise<void> {
  await db.raw('PRAGMA foreign_keys = ON');
}
