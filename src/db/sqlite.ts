import knex, { type Knex } from 'knex';

/**
 * Helper for SQLite via the `sqlite3` driver (declared as a devDependency for
 * the demo server; production users installing the library must add it).
 */
export function createSqliteKnex(filename = ':memory:'): Knex {
  return knex({
    client: 'sqlite3',
    connection: { filename },
    useNullAsDefault: true,
  });
}

export async function sqlitePragmaForeignKeys(db: Knex): Promise<void> {
  await db.raw('PRAGMA foreign_keys = ON');
}
