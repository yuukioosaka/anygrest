import { test } from "node:test";
import assert from "node:assert/strict";
import { parseViewColumns, viewKeyDependencies } from "../src/db/introspect/view-keys";

test("parses a MySQL view definition with back-ticked, schema-qualified columns and a parenthesised join", () => {
  const text =
    "select `c`.`id` AS `id`,`p`.`name` AS `pro_name`,`c`.`name` AS `cli_name` " +
    "from (`upstream`.`projects` `p` join `upstream`.`clients` `c` on((`p`.`client_id` = `c`.`id`)))";
  assert.deepEqual(parseViewColumns(text), [
    { viewColumn: "id", schema: "upstream", table: "clients", column: "id" },
    { viewColumn: "pro_name", schema: "upstream", table: "projects", column: "name" },
    { viewColumn: "cli_name", schema: "upstream", table: "clients", column: "name" },
  ]);
});

test("parses a MySQL three-part column reference", () => {
  const text =
    "select `upstream`.`article_stars`.`article_id` AS `articleId`,`upstream`.`article_stars`.`user_id` AS `userId` " +
    "from `upstream`.`article_stars`";
  assert.deepEqual(parseViewColumns(text), [
    { viewColumn: "articleId", schema: "upstream", table: "article_stars", column: "article_id" },
    { viewColumn: "userId", schema: "upstream", table: "article_stars", column: "user_id" },
  ]);
});

test("parses a SQL Server CREATE VIEW with bracket identifiers", () => {
  const text =
    "CREATE VIEW [articleStars] AS\n SELECT article_stars.article_id AS [articleId],\n" +
    "    article_stars.user_id AS [userId]\n   FROM article_stars;";
  assert.deepEqual(parseViewColumns(text), [
    { viewColumn: "articleId", table: "article_stars", column: "article_id" },
    { viewColumn: "userId", table: "article_stars", column: "user_id" },
  ]);
});

test("parses a SQL Server view with schema-qualified, aliased sources", () => {
  const text =
    "CREATE VIEW [v] AS SELECT DISTINCT x.id, b.name AS n FROM [dbo].[a] AS [x] JOIN dbo.b ON x.id = b.a_id";
  assert.deepEqual(parseViewColumns(text), [
    { viewColumn: "id", schema: "dbo", table: "a", column: "id" },
    { viewColumn: "n", schema: "dbo", table: "b", column: "name" },
  ]);
});

test("expands select * and t.* through the table columns the catalogue reports", () => {
  const columns = new Map([
    ["student", ["id", "code", "name"]],
    ["info", ["id", "address"]],
  ]);
  assert.deepEqual(parseViewColumns("create view v as select * from student", columns), [
    { viewColumn: "id", table: "student", column: "id" },
    { viewColumn: "code", table: "student", column: "code" },
    { viewColumn: "name", table: "student", column: "name" },
  ]);
  assert.deepEqual(parseViewColumns("create view v as select s.* from student s join info i on s.id = i.id", columns), [
    { viewColumn: "id", table: "student", column: "id" },
    { viewColumn: "code", table: "student", column: "code" },
    { viewColumn: "name", table: "student", column: "name" },
  ]);
});

test("drops expression columns and subquery sources but keeps a plain column of the outer query", () => {
  const text = "create view v as select id, (select count(*) from other) as c from projects p where p.id > 0";
  assert.deepEqual(parseViewColumns(text), [{ viewColumn: "id", table: "projects", column: "id" }]);
});

test("builds key dependencies only when the view selects every key column", () => {
  const deps = viewKeyDependencies(
    [
      { name: "articleStars", text: "select article_stars.article_id as articleId, article_stars.user_id as userId from article_stars" },
      { name: "names_only", text: "select article_stars.user_id as userId from article_stars" },
    ],
    [{ name: "PRIMARY", table: "article_stars", type: "p", columns: ["article_id", "user_id"] }],
    new Map([["article_stars", "upstream"]]),
    "upstream",
  );
  assert.deepEqual(deps, [
    {
      baseSchema: "upstream",
      baseTable: "article_stars",
      viewTable: "articleStars",
      constraint: "PRIMARY",
      type: "p",
      columns: [
        { column: "article_id", viewColumns: ["articleId"] },
        { column: "user_id", viewColumns: ["userId"] },
      ],
    },
  ]);
});

test("resolves a CTE source to nothing while keeping the main select's base table", () => {
  const deps = viewKeyDependencies(
    [{ name: "v", text: "with c as (select id from t) select p.id from projects p" }],
    [{ name: "PRIMARY", table: "projects", type: "p", columns: ["id"] }],
    new Map([["projects", "upstream"]]),
    "upstream",
  );
  assert.equal(deps.length, 1);
  assert.equal(deps[0]!.baseTable, "projects");
});