import { readFileSync } from "node:fs";
const src = readFileSync("src/sql/read.ts", "utf8");
const start = src.indexOf("async function embedRelation(");
const end = src.indexOf("/**\n * Resolves an aggregate embed");
console.log(start, end);
const lines = src.slice(0, start).split("\n").length;
console.log("embedRelation starts at line", lines);
