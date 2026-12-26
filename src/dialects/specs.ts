/**
 * The list of engines anygrest supports, assembled from the per-engine files.
 *
 * Adding an engine means adding its `Dialect` name to `names.ts`, writing
 * `src/dialects/<name>.ts`, and adding its import here; `registry.ts` then
 * demands it through `Record<Dialect, DialectSpec>`.
 */
import { cockroachdb } from './cockroachdb.js';
import { mariadb } from './mariadb.js';
import { mssql } from './mssql.js';
import { mysql } from './mysql.js';
import { oracle } from './oracle.js';
import { postgres } from './postgres.js';
import { sqlite } from './sqlite.js';
import type { DialectSpec } from './types.js';

/** Every engine, in the order the docs list them. */
export const DIALECT_SPECS: readonly DialectSpec[] = [
  postgres,
  cockroachdb,
  mysql,
  mariadb,
  mssql,
  oracle,
  sqlite,
];
