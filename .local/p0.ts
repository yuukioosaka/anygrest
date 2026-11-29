import knex from 'knex';
import { seedDemo } from '../src/demo.ts';
import { createAnygrest } from '../src/app.ts';

const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await seedDemo(db);
const api = await createAnygrest({ knex: db, dialect: 'sqlite' });

async function show(path: string) {
  const res = await api.app.fetch(new Request(`http://x/${path}`));
  console.log(path, res.status, await res.text());
}

await show('posts?select=id,title&limit=1');
console.log(await db('posts').select('*'));
console.log(await db('comments').select('*'));
console.log(await db('users').select('*'));
await show('posts?select=id::int,title&limit=1');
await show('posts?select=id::jsonb&limit=1');
await show('posts?select=id::text[]&limit=1');
await show('posts?select=email:id,id');
await show('posts?select=a:id,b:id');
await show('posts?select=note,data->>note');
console.log(await api.openapi?.());
await api.close();
