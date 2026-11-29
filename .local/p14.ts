import knex from "knex";
import { seedDemo } from "../src/demo.ts";
import { createAnygrest } from "../src/app.ts";
const db = knex({ client: "sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
await seedDemo(db);
console.log(await db("comments").update({ post_id: 2 }).whereIn("id", [2]));
const api = await createAnygrest({ knex: db, dialect: "sqlite" });
async function show(path: string, headers: any = {}) {
  const res = await api.app.fetch(new Request(`http://x/${path}`, { headers }));
  console.log(path, res.status, res.headers.get("content-range"), await res.text());
}
await show("posts?select=id,comments(id)&order=id.asc&comments.order=id.asc");
await show("posts?select=id,comments(id)&order=id.asc&comments.order=id.desc&comments.limit=1");
await show("posts?select=id,comments(id)&order=id.asc&comments.limit=2");
await show("posts?select=id,comments(id)&order=id.asc&comments.limit=2&comments.offset=1");
await show("posts?select=id,comments!inner(id)&order=id.asc&comments.limit=1");
await show("posts?select=id,comments(id,users(name))&order=id.asc&comments.limit=1");
await show("posts?select=id,comments(count)&order=id.asc&comments.limit=1");
await show("users?select=id,posts(id)&order=id.asc&posts.limit=1");
await show("posts?select=id,comments(id)&order=id.asc&comments.limit=1", { prefer: "count=exact" });
await api.close();
