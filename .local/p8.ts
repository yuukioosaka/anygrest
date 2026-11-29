import knex from "knex";
for (const [client, idfn, src] of [["pg","id","x"],["mssql","id","x"],["oracledb","id","x"]] as const) {
  const db = knex({ client, useNullAsDefault: true });
  const raw = db.raw("row_number() over (partition by ?? order by ??, ??) as ??", ["pid", [idfn, "ORDER"], "id desc", "rn"]);
  console.log(client, raw.toSQL().toNative().sql);
}
