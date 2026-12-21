import { test } from "node:test";
import assert from "node:assert/strict";
import { fromSources, parseViewColumns, viewKeyDependencies } from "../src/db/introspect/view-keys";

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

test("escapes a doubled quote inside a quoted identifier of the select list", () => {
  assert.deepEqual(parseViewColumns("select 'it''s' as s, [c]]d] as cd, id from t"), [
    { viewColumn: "cd", table: "t", column: "c]d" },
    { viewColumn: "id", table: "t", column: "id" },
  ]);
});

test("strips parentheses around a quoted column and keeps an expression that is not one", () => {
  assert.deepEqual(parseViewColumns("select ([col]) as x from t"), [
    { viewColumn: "x", table: "t", column: "col" },
  ]);
  assert.deepEqual(parseViewColumns("select (coalesce(t.x, 'a')) as y from t"), []);
  assert.deepEqual(parseViewColumns("select (a) + (b) as z from t"), []);
});

test("strips a CREATE VIEW header with a quoted name and a column list", () => {
  assert.deepEqual(parseViewColumns('CREATE VIEW "v""x" AS SELECT id FROM t'), [
    { viewColumn: "id", table: "t", column: "id" },
  ]);
  assert.deepEqual(parseViewColumns("CREATE VIEW v (id, name) AS SELECT id, name FROM t"), [
    { viewColumn: "id", table: "t", column: "id" },
    { viewColumn: "name", table: "t", column: "name" },
  ]);
});

test("ignores an expression whose trailing word is not an alias", () => {
  assert.deepEqual(parseViewColumns("select a + b from t"), []);
  assert.deepEqual(parseViewColumns("select count(*) total from t"), []);
  // A keyword after a qualified column is not read as an alias either.
  assert.deepEqual(parseViewColumns("select p.id order from projects p"), []);
});

test("finds the main SELECT after a CTE that contains a quoted string", () => {
  assert.deepEqual(parseViewColumns("with c as (select 'x' as s from t) select p.id from projects p"), [
    { viewColumn: "id", table: "projects", column: "id" },
  ]);
});

test("reads a doubled bracket escape inside a FROM source name", () => {
  assert.deepEqual(parseViewColumns("select id from [a]]b]"), [
    { viewColumn: "id", table: "a]b", column: "id" },
  ]);
});

test("skips a string literal inside the FROM clause", () => {
  assert.deepEqual(parseViewColumns("select a.id from a join b on b.name = 'x'"), [
    { viewColumn: "id", table: "a", column: "id" },
  ]);
});

test("resolves a comma-separated FROM list", () => {
  assert.deepEqual(parseViewColumns("select a.id, b.name from a, b"), [
    { viewColumn: "id", table: "a", column: "id" },
    { viewColumn: "name", table: "b", column: "name" },
  ]);
});

test("skips a USING clause with and without parentheses", () => {
  assert.deepEqual(parseViewColumns("select a.id from a join b using (id)"), [
    { viewColumn: "id", table: "a", column: "id" },
  ]);
  assert.deepEqual(parseViewColumns("select a.id from a join b using id"), [
    { viewColumn: "id", table: "a", column: "id" },
  ]);
});

test("ignores the alias of a subquery source", () => {
  assert.deepEqual(parseViewColumns("select s.x from (select 1 as x) s"), []);
});

test("reads a three-part FROM source as db.schema.table", () => {
  assert.deepEqual(parseViewColumns("select id from mydb.dbo.t"), [
    { viewColumn: "id", schema: "dbo", table: "t", column: "id" },
  ]);
});
test("returns no references for text that has no select list or no FROM", () => {
  assert.deepEqual(parseViewColumns("select id"), []);
  assert.deepEqual(parseViewColumns("select from t"), []);
  assert.deepEqual(parseViewColumns("with c as (select 1)"), []);
  assert.deepEqual(parseViewColumns("with c as (select id from t)"), []);
  assert.deepEqual(parseViewColumns("CREATE VIEW v SELECT 1"), []);
  assert.deepEqual(parseViewColumns("CREATE VIEW v AS"), []);
});

test("ignores a keyword in place of a column and a dangling AS in FROM", () => {
  assert.deepEqual(parseViewColumns("select null from t"), []);
  assert.deepEqual(parseViewColumns("select (a) desc from t"), []);
  assert.deepEqual(parseViewColumns("select id * from t"), []);
  assert.deepEqual(parseViewColumns("select id from t as"), [
    { viewColumn: "id", table: "t", column: "id" },
  ]);
  assert.deepEqual(parseViewColumns("select id from t only"), [
    { viewColumn: "id", table: "t", column: "id" },
  ]);
  assert.deepEqual(parseViewColumns("select id from 'x'"), []);
  assert.deepEqual(parseViewColumns("select id from t;"), [
    { viewColumn: "id", table: "t", column: "id" },
  ]);
});

test("reads a qualified column with a bare alias", () => {
  assert.deepEqual(parseViewColumns("select t.id ident from t"), [
    { viewColumn: "id", table: "t", column: "id" },
  ]);
});

test("keeps a doubled bracket escape in a CREATE VIEW header and around a column", () => {
  assert.deepEqual(parseViewColumns("CREATE VIEW [a]]b] AS SELECT id FROM t"), [
    { viewColumn: "id", table: "t", column: "id" },
  ]);
  assert.deepEqual(parseViewColumns("select ([a]]]) as x from t"), [
    { viewColumn: "x", table: "t", column: "a]" },
  ]);
});

test("skips an unterminated quote and an unbalanced subquery", () => {
  assert.deepEqual(parseViewColumns("select 'oops from t"), []);
  assert.deepEqual(parseViewColumns("select s.x from (select 1 as x"), []);
});

test("fromSources reads a statement without a FROM or main SELECT as no sources", () => {
  assert.deepEqual([...fromSources("with c as (select 1)")], []);
  assert.deepEqual([...fromSources("select 1")], []);
  assert.deepEqual([...fromSources("from t")], [["t", { schema: undefined, table: "t" }]]);
});

test("expands a qualified star for a lower-cased alias and skips an unknown one", () => {
  const columns = new Map([["student", ["id", "name"]]]);
  assert.deepEqual(parseViewColumns("select S.* from student s", columns), [
    { viewColumn: "id", table: "student", column: "id" },
    { viewColumn: "name", table: "student", column: "name" },
  ]);
  assert.deepEqual(parseViewColumns("select nope.* from student s", columns), []);
  assert.deepEqual(parseViewColumns("select s.* from student s"), []);
  assert.deepEqual(parseViewColumns("select * from dbo.student", columns), [
    { viewColumn: "id", schema: "dbo", table: "student", column: "id" },
    { viewColumn: "name", schema: "dbo", table: "student", column: "name" },
  ]);
});

test("skips an empty select item", () => {
  assert.deepEqual(parseViewColumns("select id, , name from t"), [
    { viewColumn: "id", table: "t", column: "id" },
    { viewColumn: "name", table: "t", column: "name" },
  ]);
});

test("falls back to the view schema and drops a reference from another schema", () => {
  const key = { name: "PRIMARY", table: "projects", type: "p" as const, columns: ["id"] };
  const deps = viewKeyDependencies(
    [{ name: "v", text: "select p.id from projects p" }],
    [key],
    new Map(),
    "public",
  );
  assert.equal(deps[0]!.baseSchema, "public");
  assert.deepEqual(
    viewKeyDependencies([{ name: "v", text: "select t.id from other.t" }], [{ ...key, table: "t" }], new Map([["t", "public"]]), "public"),
    [],
  );
});
