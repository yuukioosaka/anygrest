import { serve } from '@hono/node-server';
import { createAnygrest } from './app.js';
import { clientFromUrl, connectDatabase, type DatabaseConfig } from './db/knex.js';
import { createSqliteKnex } from './db/sqlite.js';
import { seedDemo } from './demo.js';

const port = Number(process.env.PORT ?? 3000);
const databaseUrl = process.env.DATABASE_URL;

function resolveDatabase(): ReturnType<typeof connectDatabase> {
  if (!databaseUrl || databaseUrl.startsWith('sqlite:')) {
    const filename = databaseUrl?.replace(/^sqlite:(\/\/)?/, '') || process.env.SQLITE_FILE || ':memory:';
    return { knex: createSqliteKnex(filename), dialect: 'sqlite' };
  }
  const client = clientFromUrl(databaseUrl);
  if (client !== undefined) {
    const config: DatabaseConfig = { client, connection: databaseUrl };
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
  // The request body size limit (`maxBodyBytes`, anygrest extension). Unset
  // leaves the 10 MiB default; `MAX_BODY_BYTES=0` or `Infinity` lifts it.
  ...(process.env.MAX_BODY_BYTES ? { maxBodyBytes: Number(process.env.MAX_BODY_BYTES) } : {}),
  // PostgREST's `db-schemas`: the schema `/` addresses and the transaction's
  // `search_path`. `ANYGREST_SCHEMA` matches `examples/postgrest-spec`, which
  // is what points a run at a fixture schema other than `public`.
  ...(process.env.ANYGREST_SCHEMA ? { context: { schema: process.env.ANYGREST_SCHEMA } } : {}),
  // PostgREST's `db-tx-rollback-all`: every request's transaction is rolled back
  // unless it asked to commit (`MainTx.hs` `rollbackRequested`). The upstream
  // spec suite needs it: without a rollback a write spec commits and every
  // later read asserts against drifted rows.
  ...(process.env.PGRST_DB_TX_ROLLBACK_ALL === 'true' ? { txRollbackAll: true } : {}),
  // `db-tx-allow-override`: off, `Prefer: tx=` is ignored (`Preferences.hs`
  // `fromHeaders`), which `RollbackDisallowedSpec` and `RollbackForcedSpec` test.
  ...(process.env.PGRST_DB_TX_ALLOW_OVERRIDE === 'false' ? { txAllowOverride: false } : {}),
});

serve({ fetch: anygrest.fetch, port }, (info) => {
  console.log(`anygrest listening on http://localhost:${info.port} (${database.dialect})`);
  if (isMemorySqlite) {
    console.log('Seeded demo data: tables users, posts, comments');
    console.log('Try: curl "http://localhost:' + info.port + '/posts?select=id,title,users(name),comments(body)"');
  }
});
