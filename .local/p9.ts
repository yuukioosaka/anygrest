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

await db.raw('ALTER TABLE posts ADD COLUMN note TEXT');
await db.raw("ALTER TABLE posts ADD COLUMN data TEXT");
await db('posts').where('id', 1).update({ note: 'column note', data: JSON.stringify({ note: 'json note' }) });
await db('posts').where('id', 2).update({ note: 'other', data: JSON.stringify({ note: 'json other' }) });
await api.reload();

await show('posts?select=email:id,id&order=id.asc');
await show('posts?select=a:id,b:id&order=id.asc');
await show('posts?select=note,data->>note&order=id.asc');
await show('posts?select=id,note,data->>note,title&order=id.asc');
await show('posts?select=id,data->>note,note&order=id.asc');
await show('posts?select=id,comments(id,author_name:body)&order=id.asc');
await show('posts?select=id,comments(id)&id=eq.1');
await show('posts?select=n:note,data->>note&order=id.asc');
await show('posts?select=*,id&order=id.asc&limit=1');
await api.close();
