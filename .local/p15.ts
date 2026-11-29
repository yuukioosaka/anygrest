import knex from "knex";
import { seedDemo } from "../src/demo.ts";
const db = knex({ client: "sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
await seedDemo(db);
console.log(await db("comments").select("id","post_id"));
