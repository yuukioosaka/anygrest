import knex from "knex";
import { parseSelect } from "../src/query/parser.ts";
const db = knex({ client: "sqlite3", useNullAsDefault: true });
console.log(JSON.stringify(parseSelect("note,data->>note", { colonSeparated: false })));
