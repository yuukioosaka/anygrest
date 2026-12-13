import { serve } from '@hono/node-server';
import { createAnygrest } from './app.js';
import { connectDatabase, type DatabaseConfig } from './db/knex.js';
import { createSqliteKnex } from './db/sqlite.js';
import { seedDemo } from './demo.js';

const port = Number(process.env.PORT ?? 3000);
const databaseUrl = process.env.DATABASE_URL;

function resolveDatabase(): ReturnType<typeof connectDatabase> {
  if (!databaseUrl || databaseUrl.startsWith('sqlite:')) {
    const filename = databaseUrl?.replace(/^sqlite:(\/\/)?/, '') || process.env.SQLITE_FILE || ':memory:';
    return { knex: createSqliteKnex(filename), dialect: 'sqlite' };
  }
  if (databaseUrl.startsWith('postgres') || databaseUrl.startsWith('postgresql')) {
    const config: DatabaseConfig = { client: 'postgres', connection: databaseUrl };
    return connectDatabase(config);
  }
  if (databaseUrl.startsWith('mysql') || databaseUrl.startsWith('mariadb')) {
    const config: DatabaseConfig = { client: 'mysql', connection: databaseUrl };
    return connectDatabase(config);
  }
  if (databaseUrl.startsWith('cockroach')) {
    const config: DatabaseConfig = { client: 'cockroachdb', connection: databaseUrl };
    return connectDatabase(config);
  }
  if (databaseUrl.startsWith('sqlserver') || databaseUrl.startsWith('mssql')) {
    const config: DatabaseConfig = { client: 'mssql', connection: databaseUrl };
    return connectDatabase(config);
  }
  if (databaseUrl.startsWith('oracle')) {
    const config: DatabaseConfig = { client: 'oracle', connection: databaseUrl };
    return connectDatabase(config);
  }
  throw new Error(
    `Unsupported DATABASE_URL '${databaseUrl}'. Use sqlite:./file.db, postgres://..., cockroachdb://..., mysql://..., mariadb://..., sqlserver://... or oracle://...`,
  );
}

const database = resolveDatabase();
const isMemorySqlite = database.dialect === 'sqlite' && (!databaseUrl || databaseUrl === ':memory:');

if (isMemorySqlite) {
  await seedDemo(database.knex);
}

const anygrest = await createAnygrest(database, {
  debug: true,
  maxRows: Number(process.env.MAX_ROWS ?? 1000),
  // PostgREST's `db-schemas`: the schema `/` addresses and the transaction's
  // `search_path`. `ANYGREST_SCHEMA` matches `examples/postgrest-spec`, which
  // is what points a run at a fixture schema other than `public`.
  ...(process.env.ANYGREST_SCHEMA ? { context: { schema: process.env.ANYGREST_SCHEMA } } : {}),
});

serve({ fetch: anygrest.fetch, port }, (info) => {
  console.log(`anygrest listening on http://localhost:${info.port} (${database.dialect})`);
  if (isMemorySqlite) {
    console.log('Seeded demo data: tables users, posts, comments');
    console.log('Try: curl "http://localhost:' + info.port + '/posts?select=id,title,users(name),comments(body)"');
  }
});
