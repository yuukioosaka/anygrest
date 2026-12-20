import { serve } from '@hono/node-server';
import { createAnygrest } from '../src/app.js';
import { clientFromUrl, connectDatabase, type DatabaseConfig } from '../src/db/knex.js';
import { createSqliteKnex } from '../src/db/sqlite.js';
import { seedDemo } from '../src/demo.js';
import { parsePort, parseServerOptions } from './server-env.js';

// Every setting is parsed strictly before anything connects: a malformed value
// throws here (a `RangeError` naming the variable) and the process exits 1
// with that message instead of starting with a silently wrong limit.
const port = parsePort(process.env.PORT);
const options = parseServerOptions(process.env);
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

const anygrest = await createAnygrest(database, options);

serve({ fetch: anygrest.fetch, port, hostname: process.env.HOST }, (info) => {
  console.log(`anygrest listening on http://localhost:${info.port} (${database.dialect})`);
  if (isMemorySqlite) {
    console.log('Seeded demo data: tables users, posts, comments');
    console.log('Try: curl "http://localhost:' + info.port + '/posts?select=id,title,users(name),comments(body)"');
  }
});
