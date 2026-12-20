import type { Knex } from 'knex';
import type { BenchDialect } from './ddl.ts';
import { createTableStatements, dropTableStatements } from './ddl.ts';
import type { BenchTable } from './schema.ts';

/** Rows per table: the first few tables are the "big" ones, the rest a modest size. */
export function rowsPerTable(tableCount: number, tableIndex: number): number {
  if (tableIndex === 0) return 5000;
  if (tableIndex < 5) return 1000;
  return 50;
}

function identifier(dialect: BenchDialect, name: string): string {
  return dialect === 'oracle' ? name.toUpperCase() : name;
}

function rowValue(
  dialect: BenchDialect,
  table: string,
  column: string,
  kind: string,
  t: number,
  r: number,
): string | number | boolean | Date | null {
  if (kind === 'fk') return (r % 40) + 1;
  switch (kind) {
    case 'varchar':
      return column === 'code' ? `c-${t}-${r}` : `name ${t}-${r}`;
    case 'text':
      return r % 5 === 0 ? null : `description for ${table} row ${r}`;
    case 'int':
      return column === 'status' ? r % 7 : r % 5;
    case 'boolean':
      return dialect === 'mssql' || dialect === 'oracle' ? r % 2 : r % 2 === 1;
    case 'timestamp':
      return column === 'created_at'
        ? new Date(Date.UTC(2024, 0, 1) + r * 1000)
        : r % 3 === 0
          ? null
          : new Date(Date.UTC(2024, 5, 1) + r * 1000);
    case 'numeric':
      return r % 4 === 0 ? null : Math.round(r * 150) / 100;
    case 'uuid':
      return r % 6 === 0 ? null : `00000000-0000-4000-8000-${String(r).padStart(12, '0')}`;
    case 'json':
      return r % 7 === 0 ? null : JSON.stringify({ n: r, t: table });
    default:
      return null;
  }
}

const MAX_PARAMS: Record<BenchDialect, number> = {
  postgres: 1000,
  cockroachdb: 1000,
  mysql: 1000,
  mariadb: 1000,
  mssql: 1500,
  oracle: 300,
  sqlite: 900,
};

/**
 * Drops and recreates the benchmark tables on `knex`, then fills them. The
 * parent of a foreign key is always an earlier table (see `buildBenchSchema`),
 * so inserting table by table in order satisfies every reference.
 */
export async function createAndSeed(
  knex: Knex,
  dialect: BenchDialect,
  tables: BenchTable[],
  log: (message: string) => void = () => {},
): Promise<void> {
  // CockroachDB does not accept `DROP TABLE` on a table another table still
  // references, so its drops run in batches with `CASCADE`.
  if (dialect === 'cockroachdb') {
    const names = tables.map((t) => `public.${t.name}`).join(', ');
    try {
      await knex.raw(`drop table if exists ${names} cascade`);
    } catch {
      // A first run has nothing to drop.
    }
  } else {
    for (const statement of dropTableStatements(dialect, tables)) {
      try {
        await knex.raw(statement);
      } catch {
        // A first run has nothing to drop.
      }
    }
  }
  for (const table of tables) {
    for (const statement of createTableStatements(dialect, table)) {
      await knex.raw(statement);
    }
  }
  for (let t = 0; t < tables.length; t++) {
    const table = tables[t]!;
    const count = rowsPerTable(tables.length, t);
    const name = dialect === 'cockroachdb' ? `public.${table.name}` : identifier(dialect, table.name);
    const columns = table.columns.filter((c) => c.kind !== 'id');
    const perInsert = Math.max(1, Math.floor(MAX_PARAMS[dialect] / columns.length));
    const started = Date.now();
    for (let start = 0; start < count; start += perInsert) {
      // Oracle's driver does not bind `raw(sql, [values])` arrays with `:n`
      // placeholders through Knex; the query builder emits its own binds.
      if (dialect === 'oracle') {
        const batch = [];
        for (let r = start; r < Math.min(count, start + perInsert); r++) {
          batch.push(
            Object.fromEntries(
              columns.map((column) => [column.name, rowValue(dialect, table.name, column.name, column.kind, t, r)]),
            ),
          );
        }
        await knex(name).insert(batch);
        continue;
      }
      const rows: Array<Array<string | number | boolean | Date | null>> = [];
      for (let r = start; r < Math.min(count, start + perInsert); r++) {
        rows.push(columns.map((column) => rowValue(dialect, table.name, column.name, column.kind, t, r)));
      }
      const placeholders = rows.map((row) => `(${row.map(() => '?').join(', ')})`).join(', ');
      const sql =
        `insert into ${name} (${columns.map((c) => identifier(dialect, c.name)).join(', ')}) ` +
        `values ${placeholders}`;
      await knex.raw(sql, rows.flat());
    }
    if (t < 5 || t % 50 === 0) log(`  seeded ${table.name}: ${count} rows (${Date.now() - started} ms)`);
  }
}
