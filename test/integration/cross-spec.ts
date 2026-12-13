/**
 * Replays the *portable* part of the upstream PostgREST spec suite off
 * PostgreSQL.
 *
 *   npm run test:integration          # seeds the engines
 *   npm run spec:cross                # this
 *
 * The Haskell suite is PostgreSQL-only by construction: its fixtures and many
 * of its assertions are written against `SETOF`, arrays, ranges and `pg_catalog`.
 * A subset of its examples, though, asserts something an engine cannot change --
 * a JSON body, a status, a media type, a CORS header. Those are the ones worth
 * replaying elsewhere, because a failure means anygrest answered differently,
 * not that the engine lacks a Postgres feature.
 *
 * Each case below quotes the upstream example it replays. `expect` is the same
 * assertion, so a pass here says the engine produced the answer PostgREST's own
 * suite demands. A case an engine cannot host (no set-returning routine, no
 * column type) is `unavailable`, and says why.
 *
 *   * Feature.Query.NullsStripSpec  -- "strips nulls when Accept: …"
 *   * Feature.Query.RawOutputTypesSpec -- "responds json to a GET request …"
 *
 * The comparison is on the parsed body and the headers the case names, not on
 * byte equality: header order and `Date` differ per engine legitimately.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import type { Knex } from 'knex';
import { createAnygrest, type Anygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const here = dirname(fileURLToPath(import.meta.url));
const sqlFile = (name: string): string => readFileSync(join(here, 'sql', name), 'utf8').replace(/\r\n/g, '\n');
const JWT_SECRET = 'potato1234567890123456789012345678901234567890';

const url = (name: string): string | undefined => process.env[name];

function sign(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = encode({ alg: 'HS256', typ: 'JWT' });
  const body = encode(claims);
  const signature = createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}

/** One replayable example. */
interface Case {
  /** Upstream `module — "example name"`, for reporting. */
  id: string;
  /** The corpus this case comes from, so the summary can group by spec. */
  spec: string;
  request: { path: string; init?: RequestInit & { anonymous?: boolean }; method?: string };
  /** Status the upstream example asserts. */
  status: number;
  /** Body the upstream example asserts, compared structurally. */
  body?: unknown;
  /** Headers the upstream example asserts, by lower-case name. */
  headers?: Record<string, string>;
  /** Set by the runner when the engine cannot host the case. */
  unavailable?: 'set-returning-routine';
}

const ORGS = [
  { id: 1, name: 'Referee Org', manager_id: 1 },
  { id: 2, name: 'Auditor Org', manager_id: 2 },
  { id: 3, name: 'Acme', referee: 1, auditor: 2, manager_id: 3 },
  { id: 4, name: 'Umbrella', referee: 1, auditor: 2, manager_id: 4 },
  { id: 5, name: 'Cyberdyne', referee: 3, auditor: 4, manager_id: 5 },
  { id: 6, name: 'Oscorp', referee: 3, auditor: 4, manager_id: 6 },
];

const cases: Case[] = [
  // --- Feature.Query.NullsStripSpec -----------------------------------------
  {
    id: 'NullsStripSpec — strips nulls when Accept: application/vnd.pgrst.array+json;nulls=stripped',
    spec: 'Feature.Query.NullsStripSpec',
    request: { path: '/organizations?select=*', init: { headers: { accept: 'application/vnd.pgrst.array+json;nulls=stripped' } } },
    status: 200,
    body: ORGS,
  },
  {
    id: 'NullsStripSpec — strips nulls when Accept: application/vnd.pgrst.array;nulls=stripped',
    spec: 'Feature.Query.NullsStripSpec',
    request: { path: '/organizations?select=*', init: { headers: { accept: 'application/vnd.pgrst.array;nulls=stripped' } } },
    status: 200,
    body: ORGS,
  },
  {
    // "strip nulls from response" -> "doesn't strip nulls": the same read
    // without the media type must keep the nulls.
    id: 'NullsStripSpec — does not strip nulls without the media type',
    spec: 'Feature.Query.NullsStripSpec',
    request: { path: '/organizations?select=id,referee,auditor&id=eq.1' },
    status: 200,
    body: [{ id: 1, referee: null, auditor: null }],
  },

  // --- Feature.Query.RawOutputTypesSpec -------------------------------------
  {
    id: 'RawOutputTypesSpec — responds json to a GET with Firefox Accept headers',
    spec: 'Feature.Query.RawOutputTypesSpec',
    request: {
      path: '/items?id=eq.1',
      init: { headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } },
    },
    status: 200,
    body: [{ id: 1 }],
    headers: { 'content-type': 'application/json; charset=utf-8' },
  },
  {
    id: 'RawOutputTypesSpec — responds json to a GET with Chrome Accept headers',
    spec: 'Feature.Query.RawOutputTypesSpec',
    request: {
      path: '/items?id=eq.1',
      init: {
        headers: {
          accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3',
        },
      },
    },
    status: 200,
    body: [{ id: 1 }],
    headers: { 'content-type': 'application/json; charset=utf-8' },
  },
  {
    id: 'RawOutputTypesSpec — responds json to a GET to RPC with Firefox Accept headers',
    spec: 'Feature.Query.RawOutputTypesSpec',
    request: {
      path: '/rpc/get_projects_below?id=3',
      init: { headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } },
    },
    status: 200,
    body: [
      { id: 1, name: 'Windows 7', client_id: 1 },
      { id: 2, name: 'Windows 10', client_id: 1 },
    ],
    headers: { 'content-type': 'application/json; charset=utf-8' },
    unavailable: 'set-returning-routine',
  },

  // --- Feature.CorsSpec -----------------------------------------------------
  {
    id: 'CorsSpec — replies naively and permissively to preflight request',
    spec: 'Feature.CorsSpec',
    request: {
      path: '/',
      method: 'OPTIONS',
      init: {
        headers: {
          accept: '*/*',
          origin: 'http://example.com',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Foo,Bar',
        },
      },
    },
    status: 200,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS, HEAD',
      'access-control-allow-headers': 'Authorization, Foo, Bar, Accept, Accept-Language, Content-Language',
      'access-control-max-age': '86400',
    },
  },
  {
    id: 'CorsSpec — exposes necessary response headers to regular request',
    spec: 'Feature.CorsSpec',
    request: { path: '/items', init: { headers: { origin: 'http://example.com' } } },
    status: 200,
    headers: {
      'access-control-expose-headers':
        'Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit',
    },
  },

  // --- Feature.Query.ErrorSpec (the engine-independent errors) --------------
  {
    id: 'ErrorSpec — works with ApiRequest error',
    spec: 'Feature.Query.ErrorSpec',
    request: { path: '/invalid/nested/paths' },
    status: 404,
    body: { code: 'PGRST125', details: null, hint: null, message: 'Invalid path specified in request URL' },
    headers: { 'proxy-status': 'PostgREST; error=PGRST125' },
  },
  {
    id: 'ErrorSpec — works with SchemaCache error',
    spec: 'Feature.Query.ErrorSpec',
    request: { path: '/non_existent_table' },
    status: 404,
    // The message names the schema the server exposes, which is not the same
    // on every engine (`spec` on PostgreSQL, `public` on CockroachDB, none
    // on the engines addressed by database rather than schema).
    body: { code: 'PGRST205', details: null, hint: null, message: "Could not find the table '{schema}.non_existent_table' in the schema cache" },
    headers: { 'proxy-status': 'PostgREST; error=PGRST205' },
  },
  {
    id: 'ErrorSpec — works with Jwt error',
    spec: 'Feature.Query.ErrorSpec',
    // The malformed token replaces the fixture JWT rather than joining it,
    // which is what the upstream example sends.
    request: {
      path: '/authors_only',
      init: {
        anonymous: true,
        headers: { authorization: 'Bearer ey9zdGdyZXN0X3Rlc3RfYXV0aG9yIiwiaWQiOiJqZG9lIn0.y4vZuu1dDdwAl0-S00MCRWRYMlJ5YAMSir6Es6WtWx0' },
      },
    },
    status: 401,
    body: { message: 'Expected 3 parts in JWT; got 2', code: 'PGRST301', hint: null, details: null },
    headers: { 'proxy-status': 'PostgREST; error=PGRST301' },
  },
  {
    id: 'ErrorSpec — when partial token is provided',
    spec: 'Feature.Query.ErrorSpec',
    request: {
      path: '/authors_only',
      init: { anonymous: true, headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.bm90IGFuIG9iamVjdA' } },
    },
    status: 401,
    body: { code: 'PGRST301', details: null, hint: null, message: 'Expected 3 parts in JWT; got 2' },
  },
  {
    id: 'ErrorSpec — when token is complete but random characters',
    spec: 'Feature.Query.ErrorSpec',
    request: {
      path: '/authors_only',
      init: { anonymous: true, headers: { authorization: 'Bearer quifquirndsjagnrgniur.fonvoienqhhdj.iuqvnvhojah' } },
    },
    status: 401,
    body: { code: 'PGRST301', details: null, hint: null, message: 'JWT cryptographic operation failed' },
  },
  {
    id: 'ErrorSpec — when token with algorithm none is used',
    spec: 'Feature.Query.ErrorSpec',
    request: {
      path: '/authors_only',
      init: {
        anonymous: true,
        headers: { authorization: 'Bearer eyJ0eXAiOiJKV1QiLCJhbGciOiJub25lIn0.e30.yOBhlOIqn56T-4NvyEXCjfi3UmyQZ-BzXtePMO2NgRI' },
      },
    },
    status: 401,
    body: {
      code: 'PGRST301',
      details: "JWT is unsecured but expected 'alg' was not 'none'",
      hint: null,
      message: 'Wrong or unsupported encoding algorithm',
    },
  },
  {
    // The pagination and range contract, which no engine changes.
    id: 'QuerySpec — limits and offsets on a plain read',
    spec: 'Feature.Query.QuerySpec',
    request: { path: '/organizations?select=id&order=id&limit=2&offset=1' },
    status: 200,
    body: [{ id: 2 }, { id: 3 }],
  },
  {
    id: 'QuerySpec — Range header beyond the page answers 416',
    spec: 'Feature.Query.RangeSpec',
    // Upstream needs `count=exact`: without a count the server has no total
    // to report and answers an empty 200 instead.
    request: {
      path: '/projects?select=id&order=id',
      init: { headers: { range: '99-100', prefer: 'count=exact' } },
    },
    status: 416,
    body: {
      code: 'PGRST103',
      details: 'An offset of 99 was requested, but there are only 4 rows.',
      hint: null,
      message: 'Requested range not satisfiable',
    },
    headers: { 'content-range': '*/4' },
  },
  {
    id: 'QuerySpec — single object with Accept: application/vnd.pgrst.object+json',
    spec: 'Feature.Query.QuerySpec',
    request: { path: '/organizations?id=eq.1&select=id', init: { headers: { accept: 'application/vnd.pgrst.object+json' } } },
    status: 200,
    body: { id: 1 },
  },
  {
    id: 'QuerySpec — supplying more than one object for a single-object response is 406',
    spec: 'Feature.Query.QuerySpec',
    request: { path: '/organizations?select=id&limit=2', init: { headers: { accept: 'application/vnd.pgrst.object+json' } } },
    status: 406,
  },
  {
    id: 'QuerySpec — a horizontal filter (a path with three segments) is PGRST108',
    spec: 'Feature.Query.QuerySpec',
    request: { path: '/organizations?referee.name=eq.x' },
    status: 400,
    body: {
      code: 'PGRST108',
      details: null,
      // `Error.hs:222`: the hint of `NotEmbedded resource Nothing`.
      hint: "Verify that 'referee' is included in the 'select' query parameter.",
      message: "'referee' is not an embedded resource in this request",
    },
  },

  // --- AggregateFunctionsSpec -------------------------------------------------
  // Scalar aggregates only: `count()`, `sum()`, `min()`, `max()` and a group by.
  // `avg()` is left out on purpose -- PostgreSQL returns numeric with a fixed
  // scale (`1100.0000000000000000`), which no other engine reproduces.
  {
    id: 'AggregateFunctionsSpec — returns the count of all rows when no other fields are selected',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/entities?select=count()' },
    status: 200,
    body: [{ count: 4 }],
  },
  {
    id: 'AggregateFunctionsSpec — allows you to specify an alias for the count',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/entities?select=cnt:count()' },
    status: 200,
    body: [{ cnt: 4 }],
  },
  {
    id: 'AggregateFunctionsSpec — returns the count of all rows (backwards compat)',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/entities?select=count' },
    status: 200,
    body: [{ count: 4 }],
  },
  {
    id: 'AggregateFunctionsSpec — supports sum()',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/project_invoices?select=invoice_total.sum()' },
    status: 200,
    body: [{ sum: 8800 }],
  },
  {
    id: 'AggregateFunctionsSpec — supports min()',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/project_invoices?select=invoice_total.min()' },
    status: 200,
    body: [{ min: 100 }],
  },
  {
    id: 'AggregateFunctionsSpec — supports max()',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/project_invoices?select=invoice_total.max()' },
    status: 200,
    body: [{ max: 4000 }],
  },
  {
    id: 'AggregateFunctionsSpec — supports count() on a field',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/project_invoices?select=invoice_total.count()' },
    status: 200,
    body: [{ count: 8 }],
  },
  {
    id: 'AggregateFunctionsSpec — groups by any fields selected that do not have an aggregate applied',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/project_invoices?select=invoice_total.sum(),invoice_total.max(),invoice_total.min(),project_id&order=project_id.desc' },
    status: 200,
    body: [
      { sum: 4100, max: 4000, min: 100, project_id: 4 },
      { sum: 3200, max: 2000, min: 1200, project_id: 3 },
      { sum: 1200, max: 700, min: 500, project_id: 2 },
      { sum: 300, max: 200, min: 100, project_id: 1 },
    ],
  },
  {
    id: 'AggregateFunctionsSpec — allows you to specify an alias for the aggregate',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/project_invoices?select=total_charged:invoice_total.sum(),project_id&order=project_id.desc' },
    status: 200,
    body: [
      { total_charged: 4100, project_id: 4 },
      { total_charged: 3200, project_id: 3 },
      { total_charged: 1200, project_id: 2 },
      { total_charged: 300, project_id: 1 },
    ],
  },
  {
    id: 'AggregateFunctionsSpec — allows you to cast the result of the aggregate',
    spec: 'Feature.Query.AggregateFunctionsSpec',
    request: { path: '/project_invoices?select=total_charged:invoice_total.sum()::text,project_id&order=project_id.desc' },
    status: 200,
    body: [
      { total_charged: '4100', project_id: 4 },
      { total_charged: '3200', project_id: 3 },
      { total_charged: '1200', project_id: 2 },
      { total_charged: '300', project_id: 1 },
    ],
  },

  // --- SingularSpec -----------------------------------------------------------
  // A single object out of `items`, which every engine has.
  {
    id: 'SingularSpec — will select an existing object',
    spec: 'Feature.Query.SingularSpec',
    request: { path: '/items?id=eq.5', init: { headers: { accept: 'application/vnd.pgrst.object+json' } } },
    status: 200,
    body: { id: 5 },
  },
  {
    id: 'SingularSpec — fails for zero rows',
    spec: 'Feature.Query.SingularSpec',
    request: { path: '/items?id=gt.0&id=lt.0', init: { headers: { accept: 'application/vnd.pgrst.object+json' } } },
    status: 406,
  },
  {
    id: 'SingularSpec — raises an error for multiple rows',
    spec: 'Feature.Query.SingularSpec',
    request: { path: '/items?id=lt.3', init: { headers: { accept: 'application/vnd.pgrst.object+json' } } },
    status: 406,
    body: {
      code: 'PGRST116',
      details: 'The result contains 2 rows',
      hint: null,
      message: 'Cannot coerce the result to a single JSON object',
    },
  },
]

type Outcome = 'pass' | 'fail' | 'unavailable';

interface Result {
  id: string;
  spec: string;
  outcome: Outcome;
  detail?: string;
}

interface EngineRun {
  name: string;
  client: string;
  connection: string;
  claims: Record<string, unknown>;
  anonymousRole: string;
  schema?: string;
  /** `false` when the engine cannot define a set-returning routine. */
  setReturningRoutine: boolean;
  /** Oracle folds identifiers to upper case, so its schema reads `APP`. */
  upperCaseSchema?: boolean;
  /** Fixture statements, in order. */
  fixture: () => string[];
  /**
  * A login that may create the schema, when the test login may not (the
  * PostgreSQL fixture is `drop schema` + `create schema`).
  */
  admin?: string;
}

function engines(): EngineRun[] {
  const list: EngineRun[] = [];
  const pgClaims = { sub: 'user-1', email: 'ada@example.com', role: 'web_user' };

  if (url('ANYGREST_IT_POSTGRES')) {
    list.push({
      name: 'PostgreSQL',
      client: 'postgres',
      connection: url('ANYGREST_IT_POSTGRES')!,
      claims: pgClaims,
      anonymousRole: 'web_user',
      schema: 'spec',
      setReturningRoutine: true,
      admin: url('ANYGREST_IT_POSTGRES_ADMIN'),
      // The fixture is one file with its own drops, so it runs as a script.
      fixture: () => [sqlFile('cross-spec-postgres.sql')],
    });
  }
  if (url('ANYGREST_IT_COCKROACHDB')) {
    list.push({
      name: 'CockroachDB',
      client: 'cockroachdb',
      connection: url('ANYGREST_IT_COCKROACHDB')!,
      claims: { sub: 'user-1', email: 'ada@example.com', role: 'anon' },
      anonymousRole: 'anon',
      schema: 'public',
      setReturningRoutine: true,
      fixture: () => statementsOf(sqlFile('cross-spec-cockroachdb.sql')),
    });
  }
  for (const [name, env, adminEnv, client] of [
    ['MySQL', 'ANYGREST_IT_MYSQL', 'ANYGREST_IT_MYSQL_ADMIN', 'mysql'],
    ['MariaDB', 'ANYGREST_IT_MARIADB', 'ANYGREST_IT_MARIADB_ADMIN', 'mariadb'],
  ] as const) {
    if (!url(env)) continue;
    list.push({
      name,
      client,
      connection: url(env)!,
      claims: { sub: 'user-1', email: 'ada@example.com', role: 'app_reader' },
      anonymousRole: 'app_reader',
      schema: 'public',
      setReturningRoutine: false,
      admin: url(adminEnv),
      fixture: () => statementsOf(sqlFile('cross-spec-mysql.sql')),
    });
  }
  if (url('ANYGREST_IT_MSSQL')) {
    const parsed = new URL(url('ANYGREST_IT_MSSQL')!);
    list.push({
      name: 'MSSQL',
      client: 'mssql',
      connection: url('ANYGREST_IT_MSSQL')!,
      claims: pgClaims,
      anonymousRole: 'web_user',
      schema: 'public',
      setReturningRoutine: true,
      fixture: () => statementsOf(section(sqlFile('cross-spec-other.sql'), 'mssql')),
    });
  }
  if (url('ANYGREST_IT_ORACLE')) {
    list.push({
      name: 'Oracle',
      client: 'oracle',
      connection: url('ANYGREST_IT_ORACLE')!,
      // `db-anon-role` names a *database role* on Oracle, and `SET ROLE`
      // requires a real one: `web_user` is a user account. `anon` already
      // exists (test/integration/sql/oracle-pdb-sysdba.sql) and is granted
      // to `web_user`, so the fixture grants its tables to `anon`.
      claims: { sub: 'user-1', email: 'ada@example.com', role: 'anon' },
      anonymousRole: 'anon',
      schema: 'app',
      upperCaseSchema: true,
      setReturningRoutine: true,
      // Oracle's fixture is created by the schema owner; `web_user` only reads.
      admin: url('ANYGREST_IT_ORACLE_ADMIN'),
      fixture: () => statementsOf(section(sqlFile('cross-spec-other.sql'), 'oracle'), 'slash'),
    });
  }
  return list;
}

/** The block after `-- ==== <name>`, up to the next marker. */
function section(text: string, name: string): string {
  const start = text.indexOf(`-- ==== ${name}`);
  if (start < 0) return '';
  const rest = text.slice(start);
  const next = rest.slice(1).search(/-- ==== \w+/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

/**
 * Splits a fixture on `;` at end of line. The fixtures avoid `;` inside string
 * literals, so this is enough for them, and it keeps the runner dependency-free.
 * Oracle's `/` terminator is dropped with the surrounding blank lines.
 */
function statementsOf(text: string, terminator: 'semicolon' | 'slash' = 'semicolon'): string[] {
  const body = text
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  // A PL/SQL block carries its own `;`, so Oracle's fixture is split on the
  // `/` that ends a block; the plain DDL elsewhere is split on `;`.
  if (terminator === 'slash') {
    return body
      .split(/^\/\s*$/m)
      .map((statement) => statement.trim())
      .filter((statement) => statement !== '');
  }
  return body
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '' && statement !== '/');
}

function connectionFor(engine: EngineRun): Record<string, unknown> {
  if (engine.client === 'mssql') {
    const parsed = new URL(engine.connection);
    return {
      server: parsed.hostname,
      port: Number(parsed.port || 1433),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: parsed.pathname.slice(1),
      options: { trustServerCertificate: true, encrypt: false },
    };
  }
  if (engine.client === 'oracle') {
    const parsed = new URL(engine.connection);
    return {
      connectString: `${parsed.hostname}:${parsed.port || 1521}${parsed.pathname}`,
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    };
  }
  return { connectionString: engine.connection };
}

/** Applies the fixture as the login the tests use. */
async function loadFixture(engine: EngineRun): Promise<void> {
  const asAdmin = engine.admin !== undefined;
  // The admin login is the same engine, so it takes the same connection
  // shape (`oracledb` needs a connect string, not a `connectionString`).
  const connected = connectDatabase({
    client: engine.client as never,
    connection: connectionFor({ ...engine, connection: engine.admin ?? engine.connection }) as never,
  });
  try {
    for (const statement of engine.fixture()) {
      try {
        await connected.knex.raw(statement);
      } catch (error) {
        // The drops at the top of a fixture fail the first time (nothing to
        // drop) and on Oracle (a PL/SQL block that throws). Both are expected.
        if (/does not exist|doesn't exist|Unknown table|ORA-00942|ORA-01418|no such table/i.test(String(error))) continue;
        throw error;
      }
    }
  } finally {
    await connected.knex.destroy();
  }
}

/** Structural equality that ignores object key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const ak = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
    const bk = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
    if (ak.length !== bk.length) return false;
    return ak.every((key) => sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  }
  return false;
}

async function runCase(app: Anygrest, headers: Record<string, string>, testCase: Case, engine: EngineRun): Promise<Result> {
  const base = { id: testCase.id, spec: testCase.spec };
  if (testCase.unavailable === 'set-returning-routine' && !engine.setReturningRoutine) {
    return { ...base, outcome: 'unavailable', detail: 'the engine has no routine that returns a result set' };
  }

  const response = await app.app.fetch(
    new Request(`http://localhost${testCase.request.path}`, {
      method: testCase.request.method ?? testCase.request.init?.method ?? 'GET',
      ...testCase.request.init,
      headers: {
        ...(testCase.request.init?.anonymous === true ? {} : headers),
        ...((testCase.request.init?.headers as Record<string, string>) ?? {}),
      },
    }),
  );
  const text = await response.text();

  if (response.status !== testCase.status) {
    return { ...base, outcome: 'fail', detail: `status ${response.status} (expected ${testCase.status}): ${text.slice(0, 120)}` };
  }
  for (const [name, wanted] of Object.entries(testCase.headers ?? {})) {
    const got = response.headers.get(name);
    if (got !== wanted) {
      return { ...base, outcome: 'fail', detail: `${name}: ${JSON.stringify(got)} (expected ${JSON.stringify(wanted)})` };
    }
  }
  if (testCase.body !== undefined) {
    const schema = engine.schema === undefined ? '' : engine.upperCaseSchema === true ? engine.schema.toUpperCase() : engine.schema;
    const expected = JSON.parse(JSON.stringify(testCase.body).replace(/\{schema\}/g, schema));
    let parsed: unknown;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      return { ...base, outcome: 'fail', detail: `unparseable body: ${text.slice(0, 120)}` };
    }
    if (!sameJson(parsed, expected)) {
      return { ...base, outcome: 'fail', detail: `body: ${text.slice(0, 160)}` };
    }
  }
  return { ...base, outcome: 'pass' };
}

async function main(): Promise<void> {
  const list = engines();
  if (list.length === 0) {
    console.error('no ANYGREST_IT_* URL set; see test/integration/setup.ts');
    process.exit(1);
  }

  const results: Record<string, Result[]> = {};
  for (const engine of list) {
    await loadFixture(engine);
    const connected = connectDatabase({ client: engine.client as never, connection: connectionFor(engine) as never });
    if (process.env.CROSS_SPEC_DEBUG === '1') {
      connected.knex.on('query-error', (err: Error, obj: { sql?: string }) =>
        console.error('SQLERR |', String(err.message).slice(0, 220), ' SQL:', String(obj?.sql).slice(0, 160)));
    }
    const anygrest: Anygrest = await createAnygrest(
      { knex: connected.knex as Knex, dialect: connected.dialect },
      {
        // `required: false` is the legacy switch that turns a rejected token
        // into an anonymous request, and upstream's `baseCfg` does not set
        // it: ErrorSpec's "works with Jwt error" expects 401 PGRST301 for a
        // malformed token even though a `db-anon-role` is configured.
        jwt: { secret: JWT_SECRET, roleClaimKey: '$.role', anonymousRole: engine.anonymousRole },
        // AggregateFunctionsSpec runs under `dbAggregates = True`.
        dbAggregates: true,
        context: (engine.schema ? { schema: engine.schema } : {}) as never,
      },
    );
    await anygrest.reload();
    const headers = { authorization: `Bearer ${sign(engine.claims)}` };

    results[engine.name] = [];
    for (const testCase of cases) {
      const result = await runCase(anygrest, headers, testCase, engine);
      results[engine.name]!.push(result);
      if (result.outcome === 'fail') console.error(`  FAIL ${engine.name} — ${testCase.id}: ${result.detail}`);
    }
    await anygrest.close();
    await connected.knex.destroy();
    const counts = summarize(results[engine.name]!);
    console.error(`  ${engine.name}: ${counts.pass} pass, ${counts.fail} fail, ${counts.unavailable} unavailable`);
  }

  const out = join(here, '..', '..', 'docs', 'cross-spec-results.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ generatedAt: new Date().toISOString(), cases: cases.map((c) => ({ id: c.id, spec: c.spec })), results }, null, 2)}\n`);
  console.error(`wrote ${out}`);

  const total = list.reduce<Record<Outcome, number>>(
    (acc, engine) => {
      const counts = summarize(results[engine.name]!);
      return { pass: acc.pass + counts.pass, fail: acc.fail + counts.fail, unavailable: acc.unavailable + counts.unavailable };
    },
    { pass: 0, fail: 0, unavailable: 0 },
  );
  console.error(`  TOTAL: ${total.pass} pass, ${total.fail} fail, ${total.unavailable} unavailable`);
  if (total.fail > 0) process.exitCode = 1;
}

function summarize(list: Result[]): Record<Outcome, number> {
  return {
    pass: list.filter((r) => r.outcome === 'pass').length,
    fail: list.filter((r) => r.outcome === 'fail').length,
    unavailable: list.filter((r) => r.outcome === 'unavailable').length,
  };
}

await main();
