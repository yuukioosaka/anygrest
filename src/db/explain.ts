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
import type { DbHandle, Dialect } from './knex.js';
import { AnygrestError } from '../errors.js';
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
      const parts: string[] = [];
      if (options.includes('analyze')) parts.push('ANALYZE');
      if (options.includes('verbose')) parts.push('VERBOSE');
      const sql = `EXPLAIN ${parts.length > 0 ? `(${parts.join(', ')}) ` : ''}${statement.sql}`;
      const rows = await rawRows(handle, sql, statement.bindings);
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
          const parsed = typeof value === 'string' ? JSON.parse(value) : value;
          return plan.format === 'text'
            ? { format: 'text', body: textOf(value) }
            : { format: 'json', body: [mysqlPlan(parsed)] };
        }
        const rows = await rawRows(handle, `EXPLAIN ANALYZE ${statement.sql}`, statement.bindings);
        const text = rows.map((row) => textOf(firstColumn(row))).join('\n');
        return plan.format === 'text' ? { format: 'text', body: text } : { format: 'json', body: [textPlan(text)] };
      }
      const rows = await rawRows(handle, `EXPLAIN FORMAT=JSON ${statement.sql}`, statement.bindings);
      const value = firstColumn(rows[0] ?? {});
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return plan.format === 'text'
        ? { format: 'text', body: textOf(value) }
        : { format: 'json', body: [mysqlPlan(parsed)] };
    },
  };
}

function mysqlPlan(native: unknown): CommonPlanDocument {
  const root = (native ?? {}) as Record<string, unknown>;
  const queryBlock = root.query_block ?? root.table ?? root;
  const plan: PlanNode = { 'Node Type': 'MySQL' };
  const table = (queryBlock as Record<string, unknown>).table_name ?? (queryBlock as Record<string, unknown>).table;
  if (typeof table === 'string') plan['Relation Name'] = table;
  const cost = (queryBlock as Record<string, unknown>).cost_info as Record<string, unknown> | undefined;
  const total = cost?.['query_cost'] ?? cost?.['read_cost'];
  if (total !== undefined && Number.isFinite(Number(total))) plan['Total Cost'] = Number(total);
  const rows = (queryBlock as Record<string, unknown>).rows_examined_per_scan;
  if (rows !== undefined && Number.isFinite(Number(rows))) plan['Plan Rows'] = Number(rows);
  plan.native = root;
  return { Plan: plan };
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
      // The session options affect the whole connection, so they are set,
      // used and restored in a `finally`; a dedicated connection would be
      // ideal, but the pool's transaction handle is the one the request holds.
      const set = (value: 'ON' | 'OFF', what: 'SHOWPLAN_XML' | 'STATISTICS XML') =>
        knex.raw(`SET ${what} ${value}`);
      await set('ON', analyze ? 'STATISTICS XML' : 'SHOWPLAN_XML');
      try {
        const result = statement.bindings === undefined
          ? await knex.raw(statement.sql)
          : await knex.raw(statement.sql, statement.bindings as never[]);
        const rows = Array.isArray(result)
          ? (result as unknown[]).filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object')
          : ((result as { rows?: Array<Record<string, unknown>> }).rows ?? []);
        const xml = rows.map((row) => textOf(isCaseInsensitiveKey(row, 'Microsoft SQL Server 2005 XML Showplan') ?? Object.values(row)[0])).join('\n');
        if (plan.format === 'text') return { format: 'text', body: xml };
        return { format: 'json', body: [mssqlPlan(xml)] };
      } finally {
        await set('OFF', analyze ? 'STATISTICS XML' : 'SHOWPLAN_XML');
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
      const rows = await rawRows(handle, "SELECT DBMS_XPLAN.DISPLAY(NULL, NULL, 'BASIC +COST +ROWS') AS plan FROM DUAL");
      const text = rows.map((row) => textOf(isCaseInsensitiveKey(row, 'PLAN'))).join('\n');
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
