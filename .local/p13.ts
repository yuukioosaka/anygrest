import knex from "knex";
import { buildSelectList, shapeSelectOrder } from "../src/sql/select.ts";
const db = knex({ client: "sqlite3", useNullAsDefault: true });
const table:any = { name: "posts", columns: [{name:"id"},{name:"note"},{name:"data"},{name:"title"}] };
const sel:any = [
  {kind:"column",column:"id",alias:"id"},
  {kind:"column",column:"note",alias:"note"},
  {kind:"column",column:"data",alias:"note",jsonPath:{kind:"text",key:"note"}},
  {kind:"column",column:"title",alias:"title"},
];
const list = buildSelectList(table, sel, db);
console.log(list.map((i:any)=> typeof i === "string" ? i : i.toSQL().sql));
const row = { id: 1, note: "x", __anygrest_note: "y", title: "t" };
console.log(shapeSelectOrder(row, sel));
