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

await show('posts?select=id,comments(id)&comments.order=id.asc');
await show('posts?select=id,comments(id)&comments.order=id.asc&comments.limit=1');
await show('posts?select=id,comments(id)&comments.order=id.asc&comments.limit=2&comments.offset=1');
await show('posts?select=id,comments!inner(id)&comments.order=id.asc&comments.limit=1');
await show('posts?select=id,comments(id)&comments.order=id.asc&comments.limit=0');
await show('posts?select=id,users(name)&limit=2');
await show('posts?select=id::int,title&limit=1');
await show('posts?select=id::jsonb&limit=1');
await show('posts?select=id::bigint&limit=1');
await show('posts?select=id::boolean&limit=1');
await show('posts?select=created_at::timestamp&limit=1');
await show('posts?select=id::text[]&limit=1');
await show('posts?select=id::integer&limit=1');
await show('posts?select=id::text&limit=1');
await show('posts?select=uuid:id::uuid&limit=1');
await show('posts?select=id::money&limit=1');
await show('posts?select=id::nonexistent&limit=1');
await api.close();
