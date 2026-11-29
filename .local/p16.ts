import knex from "knex";
import { seedDemo } from "../src/demo.ts";
import { createAnygrest } from "../src/app.ts";
const db = knex({ client: "sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
await seedDemo(db);
await db("comments").update({ post_id: 2 }).whereIn("id", [2]);
await db("comments").insert([
  { id: 4, post_id: 1, author_name: "B", body: "b" },
  { id: 5, post_id: 1, author_name: "C", body: "c" },
  { id: 6, post_id: 2, author_name: "D", body: "d" },
  { id: 7, post_id: 3, author_name: "E", body: "e" },
]);
const api = await createAnygrest({ knex: db, dialect: "sqlite" });
async function show(path: string, headers: any = {}) {
  const res = await api.app.fetch(new Request(`http://x/${path}`, { headers }));
  console.log(path, res.status, res.headers.get("content-range"), await res.text());
}
await show("comments?select=id,post_id&order=id.asc");
await show("posts?select=id,comments(id)&order=id.asc&comments.order=id.asc");
await show("posts?select=id,comments(id)&order=id.asc&comments.order=id.desc&comments.limit=1");
await show("posts?select=id,comments(id)&order=id.asc&comments.limit=2");
await show("posts?select=id,comments(id)&order=id.asc&comments.limit=2&comments.offset=1");
await show("posts?select=id,comments!inner(id)&order=id.asc&comments.limit=1");
await show("posts?select=id,comments(id,users:author_name)&order=id.asc&comments.limit=1");
await show("posts?select=id,comments(count)&order=id.asc&comments.limit=1");
await show("users?select=id,posts(id)&order=id.asc&posts.limit=1");
await api.close();
