import { test } from "node:test";
import assert from "node:assert/strict";
import { addViewM2OAndO2ORels, decodeColumnDependencies, type TableMeta, type ViewKeyDependency } from "../src/db/schema";

const table = (name: string, kind: "table" | "view", columns: string[]): TableMeta => ({
  name,
  kind,
  columns: columns.map((column) => ({
    table: name,
    name: column,
    dataType: "integer",
    nullable: true,
    defaultValue: null,
    isGenerated: false,
    isPrimaryKey: false,
    isUnique: false,
    foreignKey: null,
  })) as TableMeta["columns"],
  primaryKey: [],
  forward: [],
  reverse: [],
});

test("decodes the composite array a view key dependency query returns", () => {
  assert.deepEqual(decodeColumnDependencies('{"(id,{id})"}'), [{ column: "id", viewColumns: ["id"] }]);
  assert.deepEqual(decodeColumnDependencies('{"(roleId,{actorId})","(actorId,{roleId})"}'), [
    { column: "roleId", viewColumns: ["actorId"] },
    { column: "actorId", viewColumns: ["roleId"] },
  ]);
  // An upper-case view column is quoted inside the inner array, with a doubled
  // quote standing for a literal one.
  assert.deepEqual(decodeColumnDependencies('{"(a,{\\"B\\"})","(a,{\\"c\"\"d\\"})"}'), [
    { column: "a", viewColumns: ["B"] },
    { column: "a", viewColumns: ["c\"d"] },
  ]);
  assert.deepEqual(decodeColumnDependencies("{}"), []);
});

/**
 * Upstream's documented sample (`SchemaCache.hs:420-452`) derives a view-to-view
 * many-to-one from `personnages_role_id_fkey | f,r_ref`:
 *
 *   private | personnages      | test | actors_view  | personnages_role_id_fkey | f_ref   | {"(role_id,actorId)"}
 *   test    | personnages_view | test | actors_view  | personnages_role_id_fkey | f,r_ref | {"(roleId,actorId)"}
 */
test("derives view relations for a key exposed by a view on both sides", () => {
  const personnages = table("personnages", "table", ["film_id", "role_id"]);
  const actors = table("actors", "table", ["id", "name"]);
  const personnagesView = table("personnages_view", "view", ["roleId", "actorId", "filmId"]);
  const actorsView = table("actors_view", "view", ["id", "actorId"]);

  personnages.forward.push({
    name: "personnages_role_id_fkey",
    sourceTable: "personnages",
    sourceColumn: "role_id",
    targetTable: "actors",
    targetColumn: "id",
    cardinality: "many",
  });
  actors.reverse.push(personnages.forward[0]!);

  const keyDeps: ViewKeyDependency[] = [
    // `personnages_role_id_fkey | f`: the view selecting the key's own column.
    { baseSchema: "test", baseTable: "personnages", viewTable: "personnages_view", constraint: "personnages_role_id_fkey", type: "f", columns: [{ column: "role_id", viewColumns: ["roleId"] }] },
    // `personnages_role_id_fkey | f_ref`: the view selecting the referenced column.
    { baseSchema: "test", baseTable: "actors", viewTable: "actors_view", constraint: "personnages_role_id_fkey", type: "f_ref", columns: [{ column: "id", viewColumns: ["actorId"] }] },
  ];

  const tables = new Map<string, TableMeta>([
    ["personnages", personnages],
    ["actors", actors],
    ["personnages_view", personnagesView],
    ["actors_view", actorsView],
  ]);
  const relations = addViewM2OAndO2ORels(keyDeps, tables);

  const viewView = relations.find((relation) => relation.sourceTable === "personnages_view" && relation.targetTable === "actors_view");
  assert.ok(viewView, "view-to-view relation");
  assert.deepEqual(viewView.columns, [{ column: "roleId", foreignColumn: "actorId" }]);
  assert.equal(viewView.cardinality, "many");
  assert.equal(viewView.tableIsView, true);
  assert.equal(viewView.foreignTableIsView, true);

  // A view standing in for the key's own table keeps the table on the other side.
  const tableView = relations.find((relation) => relation.sourceTable === "personnages_view" && relation.targetTable === "actors");
  assert.deepEqual(tableView?.columns, [{ column: "roleId", foreignColumn: "id" }]);
  assert.equal(tableView?.foreignTableIsView, undefined);

  // A view standing in for the referenced table keeps the table as the source.
  const viewTable = relations.find((relation) => relation.sourceTable === "personnages" && relation.targetTable === "actors_view");
  assert.deepEqual(viewTable?.columns, [{ column: "role_id", foreignColumn: "actorId" }]);
  assert.equal(viewTable?.tableIsView, undefined);
  assert.equal(viewTable?.foreignTableIsView, true);
});

test("keeps one relation per view column selecting a key column", () => {
  const books = table("books", "table", ["id", "author_id"]);
  const authors = table("authors", "table", ["id"]);
  books.forward.push({
    name: "books_author_id_fkey",
    sourceTable: "books",
    sourceColumn: "author_id",
    targetTable: "authors",
    targetColumn: "id",
    cardinality: "many",
  });
  authors.reverse.push(books.forward[0]!);

  const tables = new Map<string, TableMeta>([
    ["books", books],
    ["authors", authors],
    ["books_view", table("books_view", "view", ["id", "author", "author_id"])],
  ]);
  // `expandKeyDepCols`: one base column may be selected by several view columns.
  const relations = addViewM2OAndO2ORels(
    [
      {
        baseSchema: "test", baseTable: "books",
        viewTable: "books_view",
        constraint: "books_author_id_fkey",
        type: "f",
        columns: [{ column: "author_id", viewColumns: ["author", "author_id"] }],
      },
    ],
    tables,
  );
  assert.deepEqual(
    relations.map((relation) => [relation.sourceTable, relation.sourceColumn, relation.targetTable, relation.targetColumn]),
    [
      ["books_view", "author", "authors", "id"],
      ["books_view", "author_id", "authors", "id"],
    ],
  );
});
