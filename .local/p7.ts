import knex from "knex";
const db = knex({ client: "pg", useNullAsDefault: true });
console.log(db("comments").select(db.raw("row_number() over (partition by ?? order by ??) as ??", ["post_id", ["id asc"], "rn"])).toSQL().toNative());
console.log(db("comments").select(db.raw("row_number() over (partition by ?? order by ??) as ??", ["post_id", db.raw("??", ["id asc"]), "rn"])).toSQL().toNative());
