import { dialectFamily } from "../src/db/knex.ts";
console.log(dialectFamily("redshift"), dialectFamily("oracle"), dialectFamily("mssql"));
import knex from "knex";
const db = knex({ client: "pg", useNullAsDefault: true });
console.log(db("t").select(db.raw("row_number() over (partition by ?? order by ??) as ??", ["a","b","rn"])).toSQL().toNative());
console.log(db("t").select(db.raw("count(*) as ??", ["c"])).toSQL().toNative());
