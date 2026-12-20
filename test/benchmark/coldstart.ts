/**
 * Cold-start benchmark: how long `createAnygrest` takes on an N-table schema,
 * with introspection at startup vs. loading a saved `schemaCache` snapshot.
 *
 *   node --import tsx test/benchmark/coldstart.ts --setup          # (re)create the schema + rows
 *   node --import tsx test/benchmark/coldstart.ts                  # measure every reachable engine
 *   node --import tsx test/benchmark/coldstart.ts --engine postgres,mssql --rounds 5 --tables 200
 *   node --import tsx test/benchmark/coldstart.ts --json out.json
 *
 * Connection URLs default to the `test/integration/docker-compose.yml` services
 * and can be overridden with `ANYGREST_BENCH_<ENGINE>_URL` (or the
 * `ANYGREST_IT_<ENGINE>` variables the integration suite uses).
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createAnygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';
import { createSqliteKnex } from '../../src/db/sqlite.ts';
import type { BenchDialect } from './ddl.ts';
import { buildBenchSchema, schemaStats } from './schema.ts';
import { createAndSeed } from './seed.ts';

type EngineName = 'postgres' | 'cockroachdb' | 'mysql' | 'mariadb' | 'mssql' | 'oracle' | 'sqlite';

interface Engine {
  name: EngineName;
  dialect: BenchDialect;
  client: string;
  schema: string;
  url: string;
  env: string[];
}

const ENGINES: Engine[] = [
  {
    name: 'postgres',
    dialect: 'postgres',
    client: 'pg',
    schema: 'bench',
    url: 'postgres://bench:bench@localhost:55432/app',
    env: ['ANYGREST_BENCH_POSTGRES_URL', 'ANYGREST_IT_POSTGRES'],
  },
  {
    name: 'cockroachdb',
    dialect: 'cockroachdb',
    client: 'cockroachdb',
    schema: 'public',
    url: 'postgres://bench@localhost:52657/bench?sslmode=disable',
    env: ['ANYGREST_BENCH_COCKROACHDB_URL', 'ANYGREST_IT_COCKROACHDB'],
  },
  {
    name: 'mysql',
    dialect: 'mysql',
    client: 'mysql2',
    schema: 'bench',
    url: 'mysql://bench:bench@localhost:53306/bench',
    env: ['ANYGREST_BENCH_MYSQL_URL', 'ANYGREST_IT_MYSQL'],
  },
  {
    name: 'mariadb',
    dialect: 'mariadb',
    client: 'mysql2',
    schema: 'bench',
    url: 'mysql://bench:bench@localhost:53307/bench',
    env: ['ANYGREST_BENCH_MARIADB_URL', 'ANYGREST_IT_MARIADB'],
  },
  {
    name: 'mssql',
    dialect: 'mssql',
    client: 'mssql',
    schema: 'dbo',
    url: 'sqlserver://bench:Bench!Passw0rd@localhost:51433/bench?encrypt=false',
    env: ['ANYGREST_BENCH_MSSQL_URL', 'ANYGREST_IT_MSSQL'],
  },
  {
    name: 'oracle',
    dialect: 'oracle',
    client: 'oracle',
    schema: 'BENCH',
    url: 'oracle://bench:bench@localhost:51521/FREEPDB1',
    env: ['ANYGREST_BENCH_ORACLE_URL', 'ANYGREST_IT_ORACLE'],
  },
  {
    name: 'sqlite',
    dialect: 'sqlite',
    client: 'sqlite',
    schema: 'main',
    url: '',
    env: [],
  },
];

function resolveUrl(engine: Engine): string {
  for (const key of engine.env) {
    const value = process.env[key];
    if (value) return value;
  }
  return engine.url;
}

function openDatabase(engine: Engine, sqliteFile: string): ReturnType<typeof connectDatabase> {
  if (engine.name === 'sqlite') {
    return connectDatabase(createSqliteKnex(sqliteFile));
  }
  return connectDatabase({ client: engine.client as never, connection: resolveUrl(engine) as never });
}

interface Options {
  setup: boolean;
  engines: EngineName[];
  rounds: number;
  tables: number;
  json?: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    setup: false,
    engines: ENGINES.map((e) => e.name),
    rounds: 5,
    tables: 200,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--setup') options.setup = true;
    else if (arg === '--engine') options.engines = (argv[++i] ?? '').split(',').filter(Boolean) as EngineName[];
    else if (arg === '--rounds') options.rounds = Number(argv[++i] ?? 5);
    else if (arg === '--tables') options.tables = Number(argv[++i] ?? 200);
    else if (arg === '--json') options.json = argv[++i];
  }
  return options;
}

function stats(values: number[]): { median: number; min: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : ((sorted[mid - 1]! + sorted[mid]!) / 2);
  return { median, min: sorted[0]!, max: sorted[sorted.length - 1]! };
}

const round = (ms: number): number => Math.round(ms * 10) / 10;

async function timeStart(
  engine: Engine,
  sqliteFile: string,
  schemaCache: { path: string; load?: boolean; save?: boolean } | undefined,
): Promise<{ ms: number; tables: number; functions: number }> {
  const database = openDatabase(engine, sqliteFile);
  try {
    const started = performance.now();
    const app = await createAnygrest(database, {
      schemas: [engine.schema],
      context: { schema: engine.schema },
      schemaCache,
    });
    const ms = performance.now() - started;
    return { ms, tables: app.schema.tables.size, functions: app.schema.functions.size };
  } finally {
    await database.knex.destroy();
  }
}

interface EngineResult {
  engine: EngineName;
  schema: string;
  url: string;
  reachable: boolean;
  error?: string;
  rounds: number;
  tables: number;
  functions: number;
  schemaStats: ReturnType<typeof schemaStats>;
  introspect: { median: number; min: number; max: number; runs: number[] };
  cached: { median: number; min: number; max: number; runs: number[] };
  snapshotBytes: number;
  speedup: number;
}

async function benchmarkEngine(
  engine: Engine,
  options: Options,
  schemaTables: ReturnType<typeof buildBenchSchema>,
  workDir: string,
): Promise<EngineResult> {
  const sqliteFile = engine.name === 'sqlite' ? join(workDir, 'bench.sqlite') : '';
  const snapshotPath = join(workDir, `${engine.name}.schema-cache.json`);
  const result: EngineResult = {
    engine: engine.name,
    schema: engine.schema,
    url: engine.name === 'sqlite' ? sqliteFile : resolveUrl(engine),
    reachable: false,
    rounds: options.rounds,
    tables: 0,
    functions: 0,
    schemaStats: schemaStats(schemaTables),
    introspect: { median: 0, min: 0, max: 0, runs: [] },
    cached: { median: 0, min: 0, max: 0, runs: [] },
    snapshotBytes: 0,
    speedup: 0,
  };

  // Reachability + optional setup (one connection for the whole DDL/seed).
  try {
    const database = openDatabase(engine, sqliteFile);
    try {
      await database.knex.raw(engine.name === 'oracle' ? 'select 1 from dual' : 'select 1');
      if (options.setup) {
        console.log(`[${engine.name}] creating ${schemaTables.length} tables and seeding rows...`);
        await createAndSeed(database.knex, engine.dialect, schemaTables, (m) => console.log(`[${engine.name}]${m}`));
      }
      // CockroachDB creates the schema separately (`--setup --engine cockroachdb`),
      // one DDL statement per table taking about a second on a single node.
      const countRows = (await database.knex.raw(
        engine.name === 'oracle'
          ? `select count(*) as n from all_tables where owner = '${engine.schema.toUpperCase()}'`
          : engine.dialect === 'postgres' || engine.dialect === 'cockroachdb' || engine.dialect === 'mssql'
            ? `select count(*) as n from information_schema.tables where table_schema = '${engine.schema}'`
            : engine.name === 'sqlite'
              ? `select count(*) as n from sqlite_master where type = 'table' and name not like 'sqlite_%'`
              : `select count(*) as n from information_schema.tables where table_schema = database()`,
      )) as Array<Record<string, unknown>> | Array<[Array<Record<string, unknown>>, unknown]>;
      // mysql2 returns `[rows, fields]`; pg returns `{ rows }`; mssql returns `rows`.
      const row = Array.isArray(countRows[0])
        ? (countRows[0] as Array<Record<string, unknown>>)[0]
        : (countRows as Array<Record<string, unknown>>)[0];
      const n = row?.n ?? row?.N;
      if (engine.name === 'cockroachdb' && !options.setup) {
        result.tables = Number(n);
      } else if (Number(n) < schemaTables.length) {
        throw new Error(`only ${String(n)} tables in schema ${engine.schema}; run with --setup first`);
      }
      result.reachable = true;
    } finally {
      await database.knex.destroy();
    }
  } catch (error) {
    result.error = String((error as Error).message ?? error).split('\n')[0];
    return result;
  }

  // Warm the pool / engine caches once, then measure.
  await timeStart(engine, sqliteFile, undefined);

  for (let i = 0; i < options.rounds; i++) {
    const run = await timeStart(engine, sqliteFile, undefined);
    result.introspect.runs.push(round(run.ms));
    result.tables = run.tables;
    result.functions = run.functions;
  }
  result.introspect.median = round(stats(result.introspect.runs).median);
  result.introspect.min = round(stats(result.introspect.runs).min);
  result.introspect.max = round(stats(result.introspect.runs).max);

  // Write the snapshot once (same code path `save: true` takes at startup),
  // then load it on every round.
  await timeStart(engine, sqliteFile, { path: snapshotPath, save: true });
  result.snapshotBytes = statSync(snapshotPath).size;
  for (let i = 0; i < options.rounds; i++) {
    const run = await timeStart(engine, sqliteFile, { path: snapshotPath, load: true });
    result.cached.runs.push(round(run.ms));
  }
  result.cached.median = round(stats(result.cached.runs).median);
  result.cached.min = round(stats(result.cached.runs).min);
  result.cached.max = round(stats(result.cached.runs).max);
  result.speedup = result.cached.median > 0 ? Math.round((result.introspect.median / result.cached.median) * 10) / 10 : 0;
  return result;
}

function printTable(results: EngineResult[]): void {
  const header = ['engine', 'tables', 'introspect ms (median)', 'cached ms (median)', 'speedup', 'snapshot KB'];
  const rows = results.map((r) =>
    r.reachable
      ? [
          r.engine,
          String(r.tables),
          `${r.introspect.median} (${r.introspect.min}–${r.introspect.max})`,
          `${r.cached.median} (${r.cached.min}–${r.cached.max})`,
          `${r.speedup}x`,
          String(Math.round(r.snapshotBytes / 1024)),
        ]
      : [r.engine, '-', 'unreachable', '-', '-', '-'],
  );
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join(' | ');
  console.log('');
  console.log(line(header));
  console.log(widths.map((w) => '-'.repeat(w)).join('-|-'));
  for (const row of rows) console.log(line(row));
  for (const r of results.filter((x) => !x.reachable)) console.log(`${r.engine}: ${r.error}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const schemaTables = buildBenchSchema(options.tables);
  const workDir = mkdtempSync(join(tmpdir(), 'anygrest-bench-'));
  const results: EngineResult[] = [];
  try {
    for (const engine of ENGINES) {
      if (!options.engines.includes(engine.name)) continue;
      const result = await benchmarkEngine(engine, options, schemaTables, workDir);
      results.push(result);
      if (result.reachable) {
        console.log(
          `[${engine.name}] introspect ${result.introspect.median} ms, cached ${result.cached.median} ms ` +
            `(${result.speedup}x), ${result.tables} tables, snapshot ${Math.round(result.snapshotBytes / 1024)} KB`,
        );
      } else {
        console.log(`[${engine.name}] skipped: ${result.error}`);
      }
    }
    printTable(results);
    const report = {
      generatedAt: new Date().toISOString(),
      tables: options.tables,
      rows: { first: 5000, next4: 1000, rest: 50 },
      schemaStats: schemaStats(schemaTables),
      rounds: options.rounds,
      results,
    };
    if (options.json) {
      writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`);
      console.log(`\nwrote ${options.json}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
