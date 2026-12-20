/**
 * Query-plan adapters (`application/vnd.pgrst.plan`).
 *
 * PostgreSQL matches PostgREST exactly: `EXPLAIN (FORMAT JSON|TEXT, …)` on the
 * compiled statement, returning the engine's document unchanged. Every other
 * engine maps its native plan onto the same top-level shape
 * (`[{ Plan: {…}, Planning Time?, Execution Time? }]`), with unsupported
 * options ignored and `analyze` answered as unsupported where the engine has
 * no equivalent.
 */
import type { Knex } from 'knex';
import tedious from 'tedious';
import type { DbHandle, Dialect } from './knex.js';
import { AnygrestError } from '../errors.js';
import { expressionDefaultSql, isDefaultValue } from '../sql/write.js';
import { PLAN_OPTIONS, type PlanFormat, type PlanOption, type PlanRequest } from '../http/plan-media.js';

/** A plan node in the common shape (a subset of PostgreSQL's `EXPLAIN` node). */
export interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Plan Rows'?: number;
  'Total Cost'?: number;
  Plans?: PlanNode[];
  [key: string]: unknown;
}

export interface CommonPlanDocument {
  Plan: PlanNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
  [key: string]: unknown;
}

export interface ExplainStatement {
  /** The statement to explain (the compiled SQL the request builds). */
  sql: string;
  /** Bound values of the statement. */
  bindings?: readonly unknown[];
}

export interface ExplainResult {
  format: PlanFormat;
  /** JSON: the document(s) (PostgreSQL's array of plan documents). Text: the text lines. */
  body: unknown;
}

export interface DialectExplainer {
  readonly dialect: Dialect;
  /** Options the engine can express; the rest are ignored. */
  readonly options: readonly PlanOption[];
  /** Whether the engine can run `ANALYZE` (actually execute the statement). */
  readonly analyze: boolean;
  explain(handle: DbHandle, statement: ExplainStatement, plan: PlanRequest): Promise<ExplainResult>;
}

/** `406 PGRST107` for a plan the engine cannot produce. */
function planNotOffered(plan: PlanRequest): AnygrestError {
  return new AnygrestError(
    406,
    'PGRST107',
    `None of these media types are available: application/vnd.pgrst.plan+${plan.format}`,
  );
}

/** The options a request asks for that this explainer supports. */
function supportedOptions(plan: PlanRequest, supported: readonly PlanOption[]): PlanOption[] {
  return PLAN_OPTIONS.filter((option) => plan.options.includes(option) && supported.includes(option));
}

/** Runs raw SQL and reads rows from whatever shape the driver returns. */
async function rawRows(handle: DbHandle, sql: string, bindings?: readonly unknown[]): Promise<Array<Record<string, unknown>>> {
  const knex = handle.knex as Knex;
  const result = bindings === undefined ? await knex.raw(sql) : await knex.raw(sql, bindings as never[]);
  if (Array.isArray(result)) {
    // sqlite3 / better-sqlite3 style: an array of rows for a single statement.
    return (result as unknown[]).filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object');
  }
  if (result !== null && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: Array<Record<string, unknown>> }).rows;
  }
  return [];
}

/** The first column of each row, by its position-independent name. */
function firstColumn(row: Record<string, unknown>): unknown {
  return Object.values(row)[0];
}

function textOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/** Normalizes a text plan into the common node (used by engines without JSON plans). */
function textPlan(text: string): CommonPlanDocument {
  return { Plan: { 'Node Type': 'text', detail: text } };
}

function isCaseInsensitiveKey(row: Record<string, unknown>, name: string): unknown {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(row)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** PostgreSQL (`EXPLAIN (FORMAT JSON|TEXT, …)`), PostgREST's own path. */
function postgresExplainer(): DialectExplainer {
  return {
    dialect: 'postgres',
    options: PLAN_OPTIONS,
    analyze: true,
    async explain(handle, statement, plan) {
      const options = supportedOptions(plan, PLAN_OPTIONS);
      const parts: string[] = [`FORMAT ${plan.format === 'json' ? 'JSON' : 'TEXT'}`];
      for (const option of options) {
        switch (option) {
          case 'analyze':
            parts.push('ANALYZE');
            break;
          case 'verbose':
            parts.push('VERBOSE');
            break;
          case 'settings':
            parts.push('SETTINGS');
            break;
          case 'buffers':
            parts.push('BUFFERS');
            break;
          case 'wal':
            parts.push('WAL');
            break;
        }
      }
      // `WAL` needs `ANALYZE` (`EXPLAIN (ANALYZE, WAL …)`); a request asking
      // for `wal` alone is the error PostgreSQL itself reports.
      const sql = `EXPLAIN (${parts.join(', ')}) ${statement.sql}`;
      const rows = await rawRows(handle, sql, statement.bindings);
      if (plan.format === 'text') {
        return { format: 'text', body: rows.map((row) => textOf(firstColumn(row))) };
      }
      const value = firstColumn(rows[0] ?? {});
      if (typeof value === 'string') return { format: 'json', body: JSON.parse(value) };
      return { format: 'json', body: value ?? [] };
    },
  };
}

/** CockroachDB: text `EXPLAIN (VERBOSE, …)` and `EXPLAIN ANALYZE`. */
function cockroachExplainer(): DialectExplainer {
  const supported: PlanOption[] = ['analyze', 'verbose'];
  return {
    dialect: 'cockroachdb',
    options: supported,
    analyze: true,
    async explain(handle, statement, plan) {
      const options = supportedOptions(plan, supported);
      // CockroachDB only accepts `ANALYZE` as a bare keyword after `EXPLAIN`,
      // not inside the option list (`EXPLAIN (ANALYZE)` is a syntax error).
      // `VERBOSE` goes in the list after the keyword: `EXPLAIN ANALYZE (VERBOSE)`.
      const verbose = options.includes('verbose') ? ' (VERBOSE)' : '';
      const sql = options.includes('analyze')
        ? `EXPLAIN ANALYZE${verbose} ${statement.sql}`
        : `EXPLAIN${verbose} ${statement.sql}`;
      const analyze = options.includes('analyze');
      const rows = analyze && statement.bindings !== undefined
        ? await rawRows(handle, inlinePgBindings(sql, statement.bindings))
        : await rawRows(handle, sql, statement.bindings);
      const text = rows.map((row) => Object.values(row).map((value) => textOf(value)).join(' ')).join('\n');
      return plan.format === 'text' ? { format: 'text', body: text } : { format: 'json', body: [textPlan(text)] };
    },
  };
}

/** Redshift: text `EXPLAIN` only; analyze is not supported. */
function redshiftExplainer(): DialectExplainer {
  return {
    dialect: 'redshift',
    options: [],
    analyze: false,
    async explain(handle, statement, plan) {
      if (plan.options.includes('analyze')) throw planNotOffered(plan);
      const rows = await rawRows(handle, `EXPLAIN ${statement.sql}`, statement.bindings);
      const text = rows.map((row) => textOf(firstColumn(row))).join('\n');
      return plan.format === 'text' ? { format: 'text', body: text } : { format: 'json', body: [textPlan(text)] };
    },
  };
}

/** MySQL / MariaDB: `EXPLAIN FORMAT=JSON`, analyze on MySQL 8.0.18+ / MariaDB `ANALYZE FORMAT=JSON`. */
function mysqlExplainer(dialect: 'mysql' | 'mariadb'): DialectExplainer {
  const supported: PlanOption[] = ['analyze'];
  return {
    dialect,
    options: supported,
    analyze: true,
    async explain(handle, statement, plan) {
      if (plan.options.includes('analyze')) {
        // `EXPLAIN ANALYZE` runs the statement and answers text; MariaDB's
        // `ANALYZE FORMAT=JSON` answers JSON.
        if (dialect === 'mariadb') {
          const rows = await rawRows(handle, `ANALYZE FORMAT=JSON ${statement.sql}`, statement.bindings);
          const value = firstColumn(rows[0] ?? {});
          return plan.format === 'text'
            ? { format: 'text', body: textOf(value) }
            : { format: 'json', body: [mysqlPlan(parsePlanJson(value, textOf(value)))] };
        }
        const rows = await rawRows(handle, `EXPLAIN ANALYZE ${statement.sql}`, statement.bindings);
        const text = rows.map((row) => textOf(firstColumn(row))).join('\n');
        return plan.format === 'text' ? { format: 'text', body: text } : { format: 'json', body: [textPlan(text)] };
      }
      const rows = await rawRows(handle, `EXPLAIN FORMAT=JSON ${statement.sql}`, statement.bindings);
      // MySQL's driver names the single column after the statement (`EXPLAIN`),
      // so the value is the row's only column, not a named one.
      const value = firstColumn(rows[0] ?? {});
      return plan.format === 'text'
        ? { format: 'text', body: textOf(value) }
        : { format: 'json', body: [mysqlPlan(parsePlanJson(value, textOf(value)))] };
    },
  };
}

/** Plan JSON as the driver returned it; a document that does not parse stays text. */
function parsePlanJson(value: unknown, text: string): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return text;
  }
}

function mysqlPlan(native: unknown): CommonPlanDocument {
  if (typeof native === 'string') return textPlan(native);
  const root = (native ?? {}) as Record<string, unknown>;
  const queryBlock = (root.query_block ?? root) as Record<string, unknown>;
  const plan: PlanNode = { 'Node Type': 'MySQL' };
  // `query_block` wraps the operation (`ordering_operation`, `grouping_operation`,
  // …); the table is either on it or one `table` key inside the operation.
  const findTable = (node: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    if (!node) return undefined;
    if (typeof node.table_name === 'string') return node;
    if (node.table && typeof node.table === 'object') return node.table as Record<string, unknown>;
    for (const value of Object.values(node)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
      const found = findTable(value as Record<string, unknown>);
      if (found) return found;
    }
    return undefined;
  };
  const tableNode = findTable(queryBlock);
  const table = tableNode?.table_name;
  if (typeof table === 'string') plan['Relation Name'] = table;
  const cost = queryBlock.cost_info as Record<string, unknown> | undefined;
  const total = cost?.['query_cost'] ?? cost?.['read_cost'];
  if (total !== undefined && Number.isFinite(Number(total))) plan['Total Cost'] = Number(total);
  const rows = tableNode?.rows_examined_per_scan;
  if (rows !== undefined && Number.isFinite(Number(rows))) plan['Plan Rows'] = Number(rows);
  plan.native = root;
  return { Plan: plan };
}

type TediousConnection = {
  execSqlBatch(request: InstanceType<typeof tedious.Request>): void;
};

/**
 * Runs a batch on one physical MSSQL connection and collects its rows.
 * `SET SHOWPLAN_XML`/`SET STATISTICS XML` are session options and only
 * apply to the connection that issued them; knex's pool may hand the next
 * query to a different connection, so the plan query must share this one.
 */
function tediousBatch(connection: TediousConnection, sql: string): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const rows: Array<Record<string, unknown>> = [];
    const request = new tedious.Request(sql, (error: Error | null | undefined) => {
      if (error) reject(error);
      else resolve(rows);
    });
    request.on('row', (columns: Array<{ metadata: { colName: string }; value: unknown }>) => {
      const row: Record<string, unknown> = {};
      for (const column of columns) row[column.metadata.colName] = column.value;
      rows.push(row);
    });
    connection.execSqlBatch(request);
  });
}

/** Replaces knex's `?` placeholders with SQL literals (SHOWPLAN takes no parameters). */
function inlineMssqlBindings(sql: string, bindings: readonly unknown[]): string {
  let index = 0;
  let out = '';
  let inString = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (ch === "'") {
      // A doubled quote inside a literal stays inside it.
      if (inString && sql[i + 1] === "'") {
        out += "''";
        i += 1;
        continue;
      }
      inString = !inString;
      out += ch;
      continue;
    }
    if (!inString && ch === '?') {
      const value = bindings[index++];
      if (value === null || value === undefined) out += 'NULL';
      else if (typeof value === 'number' || typeof value === 'bigint') out += String(value);
      else if (typeof value === 'boolean') out += value ? '1' : '0';
      else if (value instanceof Date) out += `'${value.toISOString().replace('T', ' ').replace('Z', '')}'`;
      else if (value instanceof Uint8Array || Buffer.isBuffer(value)) out += `0x${Buffer.from(value as Uint8Array).toString('hex')}`;
      else out += `'${String(value).replace(/'/g, "''")}'`;
      continue;
    }
    out += ch;
  }
  return out;
}

/** A PostgreSQL array literal for `val`, as the `pg` driver writes it. */
function pgArrayLiteral(val: readonly unknown[]): string {
  let result = '{';
  for (let i = 0; i < val.length; i += 1) {
    if (i > 0) result += ',';
    const item = val[i];
    if (item == null) result += 'NULL';
    else if (Array.isArray(item)) result += pgArrayLiteral(item);
    else if (item instanceof Uint8Array || Buffer.isBuffer(item)) result += `\\\\x${Buffer.from(item).toString('hex')}`;
    else if (typeof item === 'object' && !(item instanceof Date)) result += `"${JSON.stringify(item).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    else result += `"${String(inlinePgScalar(item)).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return result + '}';
}

/** The text of a scalar literal (no surrounding quotes) for the array literal. */
function inlinePgScalar(value: unknown): string {
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (value instanceof Date) return value.toISOString().replace('T', ' ').replace('Z', '+00:00');
  return String(value);
}

/**
 * Replaces knex's `?` placeholders with PostgreSQL-family literals. CockroachDB's
 * `EXPLAIN ANALYZE` refuses placeholders ("EXPLAIN does not support placeholders").
 *
 * The values are the ones the write layer binds: `DEFAULT` (the symbol-marked
 * default placeholder), an expression default (server-created), a JSON object
 * (the driver sends its text), and the usual scalars. Anything else is quoted
 * as text, the way the driver would send it.
 */
function inlinePgBindings(sql: string, bindings: readonly unknown[]): string {
  let index = 0;
  let out = '';
  let inString = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (ch === "'") {
      if (inString && sql[i + 1] === "'") {
        out += "''";
        i += 1;
        continue;
      }
      inString = !inString;
      out += ch;
      continue;
    }
    if (!inString && ch === '?') {
      const value = bindings[index++];
      const expression = expressionDefaultSql(value);
      if (value === null || value === undefined) out += 'NULL';
      else if (typeof value === 'number' || typeof value === 'bigint') out += String(value);
      else if (typeof value === 'boolean') out += value ? 'true' : 'false';
      else if (isDefaultValue(value)) {
        // The `DEFAULT` keyword, as `renderDefaults` writes it: a cast the
        // placeholder carried (`?::json`) would make `DEFAULT::json` a syntax
        // error, so drop it.
        out += 'DEFAULT';
        const rest = /^::?\s*[A-Za-z_][\w ]*/u.exec(sql.slice(i + 1));
        if (rest) i += rest[0].length;
      }
      else if (expression !== null) out += `(${expression})`;
      else if (value instanceof Date) out += `'${value.toISOString().replace('T', ' ').replace('Z', '+00:00')}'`;
      else if (value instanceof Uint8Array || Buffer.isBuffer(value)) out += `'\\x${Buffer.from(value as Uint8Array).toString('hex')}'`;
      else if (Array.isArray(value)) out += `'${pgArrayLiteral(value).replace(/'/g, "''")}'`;
      else if (typeof value === 'object') out += `'${JSON.stringify(value).replace(/'/g, "''")}'`;
      else out += `'${String(value).replace(/'/g, "''")}'`;
      continue;
    }
    out += ch;
  }
  return out;
}

/** MSSQL: `SET SHOWPLAN_XML ON` (estimate) and `SET STATISTICS XML ON` (analyze). */
function mssqlExplainer(): DialectExplainer {
  const supported: PlanOption[] = ['analyze'];
  return {
    dialect: 'mssql',
    options: supported,
    analyze: true,
    async explain(handle, statement, plan) {
      const analyze = plan.options.includes('analyze');
      const knex = handle.knex as Knex;
      const client = (knex as unknown as {
        client?: { acquireConnection?: () => Promise<unknown>; releaseConnection?: (connection: unknown) => Promise<void> };
      }).client;
      const connection = (await client?.acquireConnection?.()) as TediousConnection | undefined;
      if (!connection) throw new AnygrestError(500, 'PGRST107', 'MSSQL explain requires a pooled connection');
      const option = analyze ? 'STATISTICS XML' : 'SHOWPLAN_XML';
      let enabled = false;
      try {
        // `SET` statements must be the only statement in their batch.
        await tediousBatch(connection, `SET ${option} ON`);
        enabled = true;
        // knex compiles every binding to the T-SQL `?` placeholder; a batch
        // cannot declare parameters, so the bound values are inlined here.
        const rows = await tediousBatch(connection, statement.bindings === undefined ? statement.sql : inlineMssqlBindings(statement.sql, statement.bindings));
        // SQL Server splits a plan wider than one 65,535-byte XML column into
        // continuation rows with the same column name; join them in order.
        const parts: string[] = [];
        for (const row of rows) {
          for (const value of Object.values(row)) {
            if (value === null || value === undefined) continue;
            if (typeof value === 'string' || value instanceof Uint8Array || Buffer.isBuffer(value)) parts.push(textOf(value));
          }
        }
        const xml = parts.join('');
        if (plan.format === 'text') return { format: 'text', body: xml };
        return { format: 'json', body: [mssqlPlan(xml)] };
      } finally {
        if (enabled) await tediousBatch(connection, `SET ${option} OFF`).catch(() => {});
        await client?.releaseConnection?.(connection);
      }
    },
  };
}

function mssqlPlan(xml: string): CommonPlanDocument {
  const nodes: PlanNode[] = [];
  const relRe = /RelOp\b[^>]*\bPhysicalOp="([^"]*)"[^>]*\bEstimateRows="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = relRe.exec(xml)) !== null) {
    const node: PlanNode = { 'Node Type': match[1] ?? 'RelOp' };
    const rows = Number(match[2]);
    if (Number.isFinite(rows)) node['Plan Rows'] = rows;
    nodes.push(node);
  }
  if (nodes.length === 0) return textPlan(xml);
  const [first, ...rest] = nodes;
  return { Plan: rest.length > 0 ? { ...first!, Plans: rest } : first! };
}

/** Oracle: `EXPLAIN PLAN FOR` + `DBMS_XPLAN.DISPLAY`, `GATHER_PLAN_STATISTICS` for analyze. */
function oracleExplainer(): DialectExplainer {
  const supported: PlanOption[] = ['analyze'];
  return {
    dialect: 'oracle',
    options: supported,
    analyze: true,
    async explain(handle, statement, plan) {
      const analyze = plan.options.includes('analyze');
      const sql = analyze ? `/*+ GATHER_PLAN_STATISTICS */ ${statement.sql}` : statement.sql;
      await rawRows(handle, `EXPLAIN PLAN FOR ${sql}`, statement.bindings);
      // `DISPLAY` is a table function, so it yields one row per line of the
      // plan under `PLAN_TABLE_OUTPUT`.
      const rows = await rawRows(handle, "SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, NULL, 'BASIC +COST +ROWS'))");
      const text = rows
        .map((row) => {
          const value = isCaseInsensitiveKey(row, 'plan_table_output') ?? isCaseInsensitiveKey(row, 'plan') ?? firstColumn(row);
          return value === null || value === undefined ? '' : textOf(value);
        })
        .join('\n')
        .trimEnd();
      if (plan.format === 'text') return { format: 'text', body: text };
      return { format: 'json', body: [textPlan(text)] };
    },
  };
}

/** SQLite: `EXPLAIN QUERY PLAN` rows become `detail` nodes; analyze is not supported. */
function sqliteExplainer(): DialectExplainer {
  return {
    dialect: 'sqlite',
    options: [],
    analyze: false,
    async explain(handle, statement, plan) {
      const rows = await rawRows(handle, `EXPLAIN QUERY PLAN ${statement.sql}`, statement.bindings);
      const details = rows.map((row) => textOf(isCaseInsensitiveKey(row, 'detail')));
      if (plan.format === 'text') return { format: 'text', body: details.join('\n') };
      return {
        format: 'json',
        body: [{ Plan: { 'Node Type': 'SQLite', Plans: details.map((detail) => ({ 'Node Type': 'detail', detail })) } }],
      };
    },
  };
}

const EXPLAINERS: Partial<Record<Dialect, () => DialectExplainer>> = {
  postgres: postgresExplainer,
  cockroachdb: cockroachExplainer,
  redshift: redshiftExplainer,
  mysql: () => mysqlExplainer('mysql'),
  mariadb: () => mysqlExplainer('mariadb'),
  mssql: mssqlExplainer,
  oracle: oracleExplainer,
  sqlite: sqliteExplainer,
};

/** The explainer of a dialect, or `null` when the dialect cannot explain. */
export function explainFor(dialect: Dialect): DialectExplainer | null {
  const factory = EXPLAINERS[dialect];
  return factory ? factory() : null;
}
