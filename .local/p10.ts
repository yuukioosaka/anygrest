import knex from "knex";
import { buildSelectList } from "../src/sql/select.ts";
const db = knex({ client: "sqlite3", useNullAsDefault: true });
const table:any = { name: "posts", columns: [{name:"id"},{name:"note"},{name:"data"}] };
const sel:any = [
  {kind:"column",column:"note",alias:"note"},
  {kind:"column",column:"data",alias:"data",jsonPath:{kind:"text",key:"note"}},
];
const list = buildSelectList(table, sel, db);
console.log(list.map((i:any)=> typeof i === "string" ? i : i.toSQL().sql));
