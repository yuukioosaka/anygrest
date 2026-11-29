import knex from "knex";
for (const client of ["pg","mysql2","mssql","oracledb","sqlite3"]) {
  const db = knex({ client, useNullAsDefault: true });
  const inner = db("comments").select("id").select(db.raw("row_number() over (partition by ?? order by ??) as ??", ["post_id","id","__anygrest_rn"])).where("post_id","=",1).orderBy("id","asc");
  let sql: string;
  try {
    if (client === "mssql") {
      sql = db.from(db.raw("(select * from (?) as ?? where __anygrest_rn <= ?) as ??", [inner, "__anygrest_window", 2, "__anygrest_page"])).select("*").orderBy("post_id","asc").toSQL().toNative().sql;
    } else {
      const page = db.from(db.raw("(?) as ??", [inner, "__anygrest_window"])).select("*").where("__anygrest_rn","<=",2);
      sql = db.from(db.raw("(?) as ??", [page, "__anygrest_page"])).select("*").orderBy("post_id","asc").toSQL().toNative().sql;
    }
  } catch (e) { sql = "ERR " + (e as Error).message; }
  console.log(client, "=>", sql);
}
