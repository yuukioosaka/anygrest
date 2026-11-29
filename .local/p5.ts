import knex from "knex";
for (const client of ["pg","mysql2","oracledb","sqlite3"]) {
  const db = knex({ client, useNullAsDefault: true });
  const inner = db("comments").select("id").select(db.raw("row_number() over (partition by ?? order by ??) as ??", ["post_id","id","__anygrest_rn"])).where("post_id","=",1).orderBy("id","asc");
  const window = db.from(db.raw("(?) as ??", [inner, "__anygrest_window"])).select("*").where("__anygrest_rn","<=",4);
  const page = db.from(db.raw("(?) as ??", [window, "__anygrest_page"])).select("*").where("__anygrest_rn",">",2);
  const final = db.from(page.as("__anygrest_embed")).select("*").orderBy("post_id","asc").limit(2);
  console.log(client, "=>", final.toSQL().toNative().sql, JSON.stringify(final.toSQL().toNative().bindings));
}
const mssql = knex({ client: "mssql", useNullAsDefault: true });
const inner = mssql("comments").select("id").select(mssql.raw("row_number() over (partition by ?? order by ??) as ??", ["post_id","id","__anygrest_rn"])).where("post_id","=",1).orderBy("id","asc");
const window = mssql.from(mssql.raw("(?) as ??", [inner, "__anygrest_window"])).select("*").where("__anygrest_rn","<=",4);
const page = mssql.from(window.as("__anygrest_page")).select("*").where("__anygrest_rn",">",2);
const final = mssql.from(page.as("__anygrest_embed")).select("*").orderBy("post_id","asc").limit(2);
console.log("mssql =>", final.toSQL().toNative().sql, JSON.stringify(final.toSQL().toNative().bindings));
