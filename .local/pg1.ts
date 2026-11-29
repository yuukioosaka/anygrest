import knex from "knex";
import { createAnygrest } from "../src/app.ts";
const db = knex({ client: "pg", connection: { connectionString: "postgres://postgres:postgres@127.0.0.1:4099/app" }, pool: { min: 0, max: 2 } });
await db.raw("drop table if exists comments; drop table if exists posts; drop table if exists users;");
await db.raw(`create table users (id serial primary key, name text not null, email text not null unique, bio text, created_at timestamp not null default now())`);
await db.raw(`create table posts (id serial primary key, user_id int not null references users(id), title text not null, body text, published boolean not null default false, created_at timestamp not null default now())`);
await db.raw(`create table comments (id serial primary key, post_id int not null references posts(id), author_name text not null, body text not null, created_at timestamp not null default now(), data jsonb)`);
await db("users").insert([{ name: "Ada", email: "ada@example.com" }, { name: "Alan", email: "alan@example.com" }, { name: "Grace", email: "grace@example.com" }]);
await db("posts").insert([{ user_id: 1, title: "P1", published: true }, { user_id: 1, title: "P2", published: false }, { user_id: 2, title: "P3", published: true }, { user_id: 3, title: "P4", published: true }]);
await db("comments").insert([
  { post_id: 1, author_name: "A", body: "a", data: JSON.stringify({ note: "n1" }) },
  { post_id: 2, author_name: "B", body: "b" },
  { post_id: 1, author_name: "C", body: "c" },
  { post_id: 3, author_name: "D", body: "d" },
  { post_id: 1, author_name: "E", body: "e" },
  { post_id: 2, author_name: "F", body: "f" },
  { post_id: 3, author_name: "G", body: "g" },
]);
const api = await createAnygrest({ knex: db, dialect: "postgres" });
async function show(path: string) {
  const res = await api.app.fetch(new Request(`http://x/${path}`));
  console.log(path, res.status, await res.text());
}
await show("posts?select=id,comments(id)&order=id.asc&comments.order=id.desc&comments.limit=2");
await show("posts?select=id,comments(id)&order=id.asc&comments.order=id.asc&comments.limit=1&comments.offset=1");
await show("posts?select=id,comments!inner(id)&order=id.asc&comments.limit=1");
await show("posts?select=id::int,title&limit=1");
await show("posts?select=id::jsonb&limit=1");
await show("posts?select=id::text[]&limit=1");
await show("posts?select=id::bigint&limit=1");
await show("posts?select=id::boolean&limit=1");
await show("posts?select=created_at::timestamp&limit=1");
await show("posts?select=id::nosuchtype&limit=1");
await show("posts?select=email:id,id&order=id.asc&limit=1");
await show("posts?select=a:id,b:id&order=id.asc&limit=1");
await show("posts?select=id,comments(count)&order=id.asc");
await show("posts?select=id,comments(id,author:author_name)&order=id.asc&comments.limit=1");
await show("comments?select=id,data->>note&order=id.asc&limit=1");
await api.close();
await db.destroy();
