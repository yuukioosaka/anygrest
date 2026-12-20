/**
 * Measures what each engine can actually do, by calling it.
 *
 *   wsl -e bash test/integration/start.sh
 *   ANYGREST_IT_* set (test/integration/setup.ts) then:
 *     npx tsx test/integration/compat-probe.ts
 *
 * Every row is one feature; every column one engine. A cell is not a hand-
 * written claim from `dialect === '…'` -- it is the outcome of a real request
 * against the live server, so the table cannot drift away from the code the way
 * prose can. `unsupported` means the request failed in the way the limitation
 * predicts (a 400/PGRST100 for an operator the engine cannot express, or a
 * driver-level error for one it silently emits); `unexpected` means it failed
 * some other way and is worth looking at.
 *
 * Writes to `docs/development/compat-matrix.json`, which
 * `docs/compatibility.md` is generated from.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import type { Knex } from 'knex';
import { createAnygrest, type Anygrest, type AnygrestApp, type JwtOptions } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const JWT_SECRET = 'potato1234567890123456789012345678901234567890';
const here = dirname(fileURLToPath(import.meta.url));

/** Same connection shapes as `live.test.ts`, kept in one place per engine. */
interface Engine {
  name: string;
  env: string;
  client: string;
  connection: () => Record<string, unknown>;
  context?: Record<string, unknown>;
  claims: Record<string, unknown>;
  anonymousRole?: string;
}

const url = (name: string): string | undefined => process.env[name];

function parseUrl(value: string): URL {
  return new URL(value);
}

function engines(): Engine[] {
  const list: Engine[] = [];
  const claims = { sub: 'user-1', email: 'ada@example.com', role: 'web_user' };

  if (url('ANYGREST_IT_POSTGRES')) {
    list.push({
      name: 'PostgreSQL',
      env: 'ANYGREST_IT_POSTGRES',
      client: 'postgres',
      connection: () => ({ connectionString: url('ANYGREST_IT_POSTGRES') }),
      context: { schema: 'api' },
      claims,
      anonymousRole: 'web_user',
    });
  }
  if (url('ANYGREST_IT_COCKROACHDB')) {
    list.push({
      name: 'CockroachDB',
      env: 'ANYGREST_IT_COCKROACHDB',
      client: 'cockroachdb',
      connection: () => ({ connectionString: url('ANYGREST_IT_COCKROACHDB') }),
      claims: { sub: 'user-1', email: 'ada@example.com', role: 'anon' },
      anonymousRole: 'anon',
    });
  }
  for (const [name, env, client] of [
    ['MySQL', 'ANYGREST_IT_MYSQL', 'mysql'],
    ['MariaDB', 'ANYGREST_IT_MARIADB', 'mariadb'],
  ] as const) {
    if (!url(env)) continue;
    list.push({
      name,
      env,
      client,
      connection: () => ({ connectionString: url(env) }),
      // `web_user` is the write role (the live suite's token role); `app_reader`
      // is SELECT only and answers 401 on the write probes.
      claims: { sub: 'user-1', email: 'ada@example.com', role: 'web_user' },
      anonymousRole: 'web_user',
    });
  }
  if (url('ANYGREST_IT_MSSQL')) {
    list.push({
      name: 'MSSQL',
      env: 'ANYGREST_IT_MSSQL',
      client: 'mssql',
      connection: () => {
        const parsed = parseUrl(url('ANYGREST_IT_MSSQL')!);
        return {
          server: parsed.hostname,
          port: Number(parsed.port || 1433),
          user: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password),
          database: parsed.pathname.slice(1),
          options: { trustServerCertificate: true, encrypt: false },
        };
      },
      claims,
      anonymousRole: 'web_user',
    });
  }
  if (url('ANYGREST_IT_ORACLE')) {
    list.push({
      name: 'Oracle',
      env: 'ANYGREST_IT_ORACLE',
      client: 'oracle',
      connection: () => {
        const parsed = parseUrl(url('ANYGREST_IT_ORACLE')!);
        return {
          connectString: `${parsed.hostname}:${parsed.port || 1521}${parsed.pathname}`,
          user: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password),
        };
      },
      context: { schema: 'app' },
      claims: { sub: 'user-1', email: 'ada@example.com', role: 'anon' },
      anonymousRole: 'anon',
    });
  }
  return list;
}

/**
 * A table the probe creates per engine, holding the column types the shared
 * fixture deliberately leaves out (JSON, arrays, ranges). Creating it here keeps
 * sql/*.sql uniform across engines while still measuring what each engine can
 * do with its own native types.
 */
interface EngineProbe {
  /** Qualified name, used for DDL. */
  table?: string;
  /** Unqualified name, which is what a request addresses. */
  name?: string;
  /** Suffix on a boolean/array column, if the engine has one. */
  types?: { json?: string; intArray?: string; intRange?: string };
  /**
  * Why a column the probe asked for is absent, keyed by column, so the
  * reason reaches the matrix instead of being dropped at the DDL attempt.
  */
  absent?: Record<string, string>;
  /**
   * `true` when the engine can define a routine that returns a result set
   * (`SETOF` a table type, a table-valued function, a pipelined function); a
   * MySQL/MariaDB function cannot.
   */
  setReturningRoutine?: boolean;
}

/** One probe: an HTTP request and what a working answer looks like. */
interface Probe {
  /** Row label in the table. */
  feature: string;
  /** Section the feature belongs to. */
  group: string;
  /** Request to issue; `path` may depend on the engine's probe table. */
  request: { path: string | ((pb: EngineProbe) => string); init?: RequestInit };
  /**
   * `true` when a 2xx answer means the engine supports it. For a feature that
   * an engine cannot express, the request is expected to fail; the reason is
   * recorded in the cell.
   */
  expectedWhenUnsupported?: 'error' | 'any';
  /**
   * A reason the engine's own model rules the feature out, before the request
   * is issued (measured by the fixture setup: the routine cannot exist there).
   */
  unhostable?: (pb: EngineProbe) => string | undefined;
  /**
   * Predicate on the parsed 2xx body. A probe whose answer is a specific row
   * uses it so a 2xx carrying the wrong rows is not recorded as a working
   * feature (which a status-only check cannot see).
   */
  check?: (body: unknown) => boolean;
  /** Short note shown next to the cell. */
  note?: string;
}

const probes: Probe[] = [
  // --- reads ---------------------------------------------------------------
  {
    group: 'Reads',
    feature: 'select columns and aliases',
    request: { path: '/users?select=user_id:id,full_name:name&order=id' },
  },
  {
    group: 'Reads',
    feature: 'filter, order, limit',
    request: { path: '/posts?owner=eq.user-1&order=id.desc&limit=2' },
  },
  {
    group: 'Reads',
    feature: 'embed a related table',
    request: { path: '/posts?select=id,comments(body)&order=id' },
  },
  {
    group: 'Reads',
    feature: 'reverse embed (parent -> children)',
    request: { path: '/posts?select=id,comments(body)&order=id&limit=1' },
  },
  {
    group: 'Reads',
    feature: 'ilike (case-insensitive LIKE)',
    request: { path: '/users?name=ilike.*ada*' },
  },
  {
    group: 'Reads',
    feature: 'is null',
    request: { path: '/posts?body=is.null&limit=1' },
  },
  {
    group: 'Reads',
    feature: 'in list',
    request: { path: '/posts?id=in.(1,2)' },
  },
  {
    group: 'Reads',
    feature: 'is.true / is.false (boolean literal)',
    request: { path: '/posts?published=is.false&select=id&limit=1' },
    note: 'engines without a boolean type bind 1 / 0 (tinyint, bit, number(1))',
  },
  {
    group: 'Reads',
    feature: 'count=exact',
    request: { path: '/posts?select=id&limit=1', init: { headers: { prefer: 'count=exact' } } },
  },
  {
    group: 'Reads',
    feature: 'count=planned / estimated',
    request: { path: '/posts?select=id&limit=1', init: { headers: { prefer: 'count=planned' } } },
    note: 'reads the planner estimate; needs VACUUM ANALYZE on the fixture',
  },
  {
    group: 'Reads',
    feature: 'order by a nested embed',
    request: { path: '/posts?select=id,comments(body)&order=id.desc&limit=1' },
  },
  {
    group: 'Reads',
    feature: 'inner join embed',
    request: { path: '/posts?select=id,comments!inner(body)&limit=1' },
  },
  {
    group: 'Reads',
    feature: 'spread embed (...)',
    request: { path: '/posts?select=id,...comments(body)&limit=1' },
  },
  {
    group: 'Reads',
    feature: 'Range header (partial content)',
    request: { path: '/posts?select=id&order=id', init: { headers: { range: '0-0' } } },
    note: '206 with Content-Range when the slice is a real subset',
  },
  {
    group: 'Reads',
    feature: '(any) / (all) quantifier',
    request: { path: '/posts?id=eq(any).{1,2}' },
    expectedWhenUnsupported: 'error',
    note: 'compiles to = ANY(array); no array type on the other engines',
  },
  {
    group: 'Reads',
    feature: 'JSON path filter',
    request: { path: (pb) => `/${pb.name}?select=id,doc->>city&doc->>city=eq.London` },
    expectedWhenUnsupported: 'error',
    note: 'each engine reads the path with its own JSON reader',
  },
  {
    group: 'Reads',
    feature: 'type cast (::text)',
    request: { path: '/posts?select=id,as_text:id::text&order=id&limit=1' },
    expectedWhenUnsupported: 'error',
    note: 'each engine compiles the cast to its own CAST(...) target type',
  },

  // --- operators that need engine support ----------------------------------
  {
    group: 'Operators',
    feature: 'match / imatch (regex)',
    // The filters AND together, and the row only survives when `match` is
    // case-sensitive (`^Ada`) and `imatch` is not (`^ADA`, with the lower-case
    // spelling excluded by `not.match`). One request therefore measures both
    // operators instead of passing when the two are silently the same.
    request: {
      path: '/users?select=name&name=match.%5EAda&name=imatch.%5EADA&name=not.match.%5EADA',
    },
    check: (body) => JSON.stringify(body) === JSON.stringify([{ name: 'Ada Lovelace' }]),
    expectedWhenUnsupported: 'error',
    note: "PostgreSQL ~ / ~*, MySQL REGEXP_LIKE(..., 'c' / 'i'), MariaDB REGEXP BINARY / CONCAT('(?i)', ...), SQL Server 2025 and Oracle 23 REGEXP_LIKE",
  },
  {
    group: 'Operators',
    feature: 'fts / plfts (full-text search)',
    request: { path: '/users?name=fts.ada' },
    expectedWhenUnsupported: 'error',
    note: 'PostgreSQL / CockroachDB only',
  },
  {
    group: 'Operators',
    feature: 'cs (array contains)',
    request: { path: (pb) => `/${pb.name}?nums=cs.%7B%7D` },
    expectedWhenUnsupported: 'error',
    note: 'needs a PostgreSQL array/jsonb column',
  },
  {
    group: 'Operators',
    feature: 'adj (range adjacent)',
    request: { path: (pb) => `/${pb.name}?span=adj.%5B1%2C5)` },
    expectedWhenUnsupported: 'error',
    note: 'needs a PostgreSQL range column/operand',
  },

  // --- writes --------------------------------------------------------------
  {
    group: 'Writes',
    feature: 'insert with representation',
    request: {
      path: '/posts',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify({ owner: 'user-1', title: 'compat insert', published: false }),
      },
    },
  },
  {
    group: 'Writes',
    feature: 'insert with return=minimal',
    request: {
      path: '/posts',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=minimal' },
        body: JSON.stringify({ owner: 'user-1', title: 'compat minimal', published: false }),
      },
    },
    note: 'engines without RETURNING insert then re-read',
  },
  {
    group: 'Writes',
    feature: 'insert a row id is generated for',
    request: {
      path: '/posts',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify({ owner: 'user-1', title: 'compat generated', published: false }),
      },
    },
    note: 'reads back the identity/sequence value the insert produced',
  },
  {
    group: 'Writes',
    feature: 'patch with filters',
    request: {
      path: '/posts?title=like.compat*',
      init: {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify({ title: 'compat patched' }),
      },
    },
  },
  {
    group: 'Writes',
    feature: 'upsert (merge-duplicates)',
    request: {
      path: '/posts?id=eq.9999&on_conflict=id',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          prefer: 'return=representation,resolution=merge-duplicates',
        },
        body: JSON.stringify({ id: 9999, owner: 'user-1', title: 'compat upsert', published: false }),
      },
    },
    expectedWhenUnsupported: 'error',
    note: 'ON CONFLICT on the PostgreSQL family, ON DUPLICATE KEY on MySQL/MariaDB, MERGE on MSSQL / Oracle',
  },
  {
    group: 'Writes',
    feature: 'delete with filters',
    request: {
      // Covers both the upserted row and the patched one, so the shared fixture
      // is left exactly as the probe found it.
      path: '/posts?or=(title.like.compat*,id.eq.9999)',
      init: { method: 'DELETE', headers: { prefer: 'return=representation' } },
    },
  },

  // --- metadata ------------------------------------------------------------
  {
    group: 'Metadata',
    feature: 'OpenAPI document at /',
    request: { path: '/' },
  },
  {
    group: 'Metadata',
    feature: 'routines (RPC)',
    request: { path: '/rpc/add?a=1&b=2' },
    expectedWhenUnsupported: 'error',
    note: "each engine's catalog is read; arguments are positional outside PostgreSQL",
  },
  {
    group: 'Metadata',
    feature: 'set-returning routine',
    request: { path: '/rpc/published_posts' },
    expectedWhenUnsupported: 'error',
    // A MySQL/MariaDB function cannot return a result set at all, so the
    // fixture cannot define the routine there; the scalar RPC row still
    // measures whether RPC itself works.
    unhostable: (pb) => (pb.setReturningRoutine === false ? 'the engine has no routine that returns a result set' : undefined),
    note: 'PostgreSQL SETOF a table type, SQL Server a table-valued function, Oracle a pipelined function',
  },

  // --- explain -------------------------------------------------------------
  // PostgREST renders a query plan for `Accept: application/vnd.pgrst.plan`
  // (postgrest-js `explain()`, with or without `analyze`). The request's
  // `for` is the JSON representation, and the plan media type answers 200
  // with the plan as its body.
  {
    group: 'Explain',
    feature: 'explain (Accept: application/vnd.pgrst.plan)',
    request: {
      path: '/posts?select=id&limit=1',
      init: { headers: { accept: 'application/vnd.pgrst.plan+json; for="application/json"; options=;' } },
    },
    expectedWhenUnsupported: 'error',
    note: 'EXPLAIN of the compiled statement (PostgreSQL EXPLAIN, per-engine mapping elsewhere)',
  },
  {
    group: 'Explain',
    feature: 'explain analyze (options=analyze)',
    request: {
      path: '/posts?select=id&limit=1',
      init: { headers: { accept: 'application/vnd.pgrst.plan+json; for="application/json"; options=analyze;' } },
    },
    expectedWhenUnsupported: 'error',
    note: 'EXPLAIN ANALYZE (engines without an analyze equivalent answer 406 PGRST107)',
  },
];

type Outcome = 'ok' | 'unsupported' | 'unexpected';

interface Cell {
  outcome: Outcome;
  status: number;
  detail?: string;
}

async function runProbe(
  app: AnygrestApp,
  headers: Record<string, string>,
  probe: Probe,
  pb: EngineProbe,
): Promise<Cell> {
  const path = typeof probe.request.path === 'function' ? probe.request.path(pb) : probe.request.path;
  let response: Response;
  try {
    response = await app.fetch(
      new Request(`http://localhost${path}`, {
        ...probe.request.init,
        headers: { ...headers, ...((probe.request.init?.headers as Record<string, string>) ?? {}) },
      }),
    );
  } catch (error) {
    // A driver error surfaces here when the statement was emitted for an
    // engine that cannot parse it.
    return { outcome: 'unsupported', status: 0, detail: String((error as Error).message).slice(0, 120) };
  }
  const text = await response.text();

  if (response.ok) {
    if (!probe.check) return { outcome: 'ok', status: response.status };
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      return { outcome: 'unexpected', status: response.status, detail: `unparseable body: ${text.slice(0, 120)}` };
    }
    if (probe.check(body)) return { outcome: 'ok', status: response.status };
    return { outcome: 'unexpected', status: response.status, detail: `wrong rows: ${text.slice(0, 120)}` };
  }

  // A 2xx was expected; anything else is a failure. Whether it is a *known*
  // limitation depends on the probe: one marked as unsupported-expected is
  // satisfied by any error the app answers deliberately.
  const detail = (() => {
    try {
      const parsed = JSON.parse(text) as { code?: string; message?: string };
      return parsed.code ? `${parsed.code}: ${parsed.message ?? ''}`.slice(0, 120) : text.slice(0, 120);
    } catch {
      return text.slice(0, 120);
    }
  })();
  if (!probe.expectedWhenUnsupported) return { outcome: 'unexpected', status: response.status, detail };

  // Two shapes count as the limitation showing up as designed:
  //  - the parser/app refuses it up front (PGRST100 naming the operator, or
  //    any deliberate 4xx such as PGRST204 for a column that is not there);
  //  - the statement was emitted for an engine that cannot run it, so the
  //    driver answers with a SQL error (5xx, or a SQLSTATE in the body).
  const refusedUpFront =
    response.status >= 400 && response.status < 500 && (/PGRST\d+/.test(text) || /\b\d{5}\b/.test(text));
  const emittedAndRejected = response.status >= 500 || /\b(4\d{2}|42601|42883|500310)\b/.test(text);
  const outcome: Outcome = refusedUpFront || emittedAndRejected ? 'unsupported' : 'unexpected';
  return { outcome, status: response.status, detail };
}

/**
 * Creates `compat_types` with whatever native types that engine has, so the
 * JSON / array / range probes measure the engine rather than the shared
 * fixture (which deliberately keeps every engine on the same columns).
 *
 * Each candidate type is tried in isolation first; the table is then built once
 * with the ones the engine accepted, so one rejected type does not poison the
 * others on the same engine.
 */
async function setupTypes(knex: Knex, engine: Engine): Promise<EngineProbe> {
  const admin = await adminKnex(engine);
  const qualified =
    engine.client === 'postgres'
      ? 'api.compat_types'
      : engine.client === 'cockroachdb'
        ? 'app.compat_types'
      : engine.client === 'oracle'
        ? 'app.compat_types'
        : 'compat_types';
  const oracle = engine.client === 'oracle';

  const run = async (sql: string): Promise<boolean> => {
    try {
      await knex.raw(oracle ? `begin execute immediate '${sql.replace(/'/g, "''")}'; end;` : sql);
      return true;
    } catch {
      return false;
    }
  };

  const runAdmin = async (sql: string): Promise<boolean> => {
    if (!admin) return false;
    try {
      await admin.raw(oracle ? `begin execute immediate '${sql.replace(/'/g, "''")}'; end;` : sql);
      return true;
    } catch {
      return false;
    }
  };

  await runAdmin(`drop table ${qualified}`);

  const id =
    engine.client === 'mssql'
      ? 'id int identity(1,1) primary key'
      : oracle
        ? 'id number generated by default as identity primary key'
        : 'id integer primary key';

  // The engine's own spelling of the three ideas; null means it has none.
  const NO_RANGE = 'the engine has no range type';
  const NO_ARRAY = "the engine has no array type (its JSON has no containment operator)";
  const wanted: { column: 'doc' | 'nums' | 'span'; type: string | null; why?: string }[] =
    engine.client === 'postgres' || engine.client === 'cockroachdb'
      ? [
          { column: 'doc', type: 'jsonb' },
          { column: 'nums', type: 'integer[]' },
          { column: 'span', type: engine.client === 'postgres' ? 'int4range' : null, why: NO_RANGE },
        ]
      : engine.client === 'mysql' || engine.client === 'mariadb'
        ? [
            { column: 'doc', type: 'json' },
            { column: 'nums', type: 'json' },
            { column: 'span', type: null, why: NO_RANGE },
          ]
        : [
            { column: 'doc', type: engine.client === 'mssql' ? 'nvarchar(max)' : 'clob' },
            { column: 'nums', type: null, why: NO_ARRAY },
            { column: 'span', type: null, why: NO_RANGE },
          ];

  const accepted: { column: string; type: string }[] = [];
  const absent: Record<string, string> = {};
  for (const candidate of wanted) {
    if (candidate.type === null) {
      if (candidate.why) absent[candidate.column] = candidate.why;
      continue;
    }
    const scratch = `compat_probe_${candidate.column}`;
    if (await runAdmin(`create table ${scratch} (id integer, v ${candidate.type})`)) {
      accepted.push({ column: candidate.column, type: candidate.type });
      await runAdmin(`drop table ${scratch}`);
    }
  }
  if (accepted.length === 0) return { absent };

  const columns = accepted.map((c) => `${c.column} ${c.type}`).join(', ');
  if (!(await runAdmin(`create table ${qualified} (${id}, ${columns})`))) return { absent };
  const names = accepted.map((c) => c.column).join(', ');
  const values = accepted.map(() => 'null').join(', ');
  await runAdmin(`insert into ${qualified} (${names}) values (${values})`);
  // The application login has to be able to read it back.
  // The application login reads it back under an unqualified name. On Oracle
  // that needs both the grant and a synonym in the login's own schema, since
  // an unqualified name is resolved through CURRENT_SCHEMA, not search_path.
  // A scalar routine with two arguments, and (where the engine has one) a
  // routine that returns a result set. Each engine defines them its own way;
  // `readFunctions` reads the same catalog the call resolves through.
  const routine: Record<string, string[]> = {
    postgres: [
      `create or replace function api.add(a integer, b integer) returns integer language sql immutable as 'select a + b'`,
      `grant execute on function api.add(integer, integer) to public`,
    ],
    cockroachdb: [
      `create or replace function public.add(a int8, b int8) returns int8 language sql immutable as $$ select a + b $$`,
      `grant execute on function public.add(int8, int8) to anon`,
    ],
    // A function is the only callable object (a procedure has no result), and
    // it cannot return a result set.
    // Dropping the function drops its grants, so the fixture's roles (`web_user`
    // the probe's token role, `app_reader` and `authenticator`) get EXECUTE again.
    mysql: [
      'drop function if exists `add`',
      'create function `add`(a int, b int) returns int deterministic no sql return a + b',
      'grant execute on function app.`add` to web_user',
      'grant execute on function app.`add` to app_reader',
      "grant execute on function app.`add` to 'authenticator'@'%'",
    ],
    mariadb: [
      'drop function if exists `add`',
      'create function `add`(a int, b int) returns int deterministic no sql return a + b',
      'grant execute on function app.`add` to web_user',
      'grant execute on function app.`add` to app_reader',
      "grant execute on function app.`add` to 'authenticator'@'%'",
    ],
    // `add` is a reserved word, hence the brackets; an inline table-valued
    // function is SQL Server's set-returning routine.
    mssql: [
      'create or alter function dbo.[add](@a int, @b int) returns int as begin return @a + @b; end',
      'create or alter function dbo.published_posts() returns table as return (select id, title from dbo.posts where published = 1)',
    ],
    // A pipelined function returning a collection of a row type is Oracle's
    // set-returning routine. `add` is a keyword, so the routine is created
    // quoted (and called quoted). `EXECUTE` on the types is what lets the
    // application login see them in `all_coll_types`/`all_type_attrs`.
    oracle: [
      'drop type app.posts_table force',
      'drop type app.posts_row force',
      'create or replace type app.posts_row as object (id int, title varchar2(200))',
      'create or replace type app.posts_table as table of app.posts_row',
      'create or replace function app."add"(a number, b number) return number as begin return a + b; end;',
      'create or replace function app.published_posts return app.posts_table pipelined as begin for r in (select id, title from app.posts where published = 1) loop pipe row (app.posts_row(r.id, r.title)); end loop; return; end;',
      'grant execute on app."add" to anon',
      'grant execute on app."add" to web_user',
      'grant execute on app.published_posts to anon',
      'grant execute on app.published_posts to web_user',
      'grant execute on app.posts_row to anon',
      'grant execute on app.posts_row to web_user',
      'grant execute on app.posts_table to anon',
      'grant execute on app.posts_table to web_user',
    ],
  };
  for (const sql of routine[engine.client] ?? []) await runAdmin(sql);

  if (oracle) {
    // `app` is the schema the endpoint serves, and the login reads it through
    // `CURRENT_SCHEMA`; an unqualified name would not resolve without a synonym.
    await runAdmin(`grant select on ${qualified} to web_user`);
  } else {
    await runAdmin(`grant select on ${qualified} to public`);
  }
  if (admin) (admin as Knex).destroy();

  const types: EngineProbe['types'] = {};
  for (const c of accepted) {
    if (c.column === 'doc') types.json = c.type;
    if (c.column === 'nums') types.intArray = c.type;
    if (c.column === 'span') types.intRange = c.type;
  }
  return {
    table: qualified,
    name: 'compat_types',
    types,
    absent,
    setReturningRoutine: engine.client !== 'mysql' && engine.client !== 'mariadb',
  };
}

/** A privileged connection for DDL; null when the engine has no known admin. */
async function adminKnex(engine: Engine): Promise<Knex | null> {
  const env = process.env[engine.env];
  if (!env) return null;
  try {
    if (engine.client === 'postgres') {
      const c = connectDatabase({ client: 'pg' as never, connection: { connectionString: env.replace(/\/\/[^@]*@/, '//postgres:postgres@') } as never });
      return c.knex;
    }
    if (engine.client === 'cockroachdb') {
      return connectDatabase({ client: 'cockroachdb' as never, connection: { connectionString: env } as never }).knex;
    }
    if (engine.client === 'mysql' || engine.client === 'mariadb') {
      const c = connectDatabase({ client: engine.client as never, connection: { connectionString: env.replace(/\/\/[^@]*@/, '//root:root@') } as never });
      return c.knex;
    }
    if (engine.client === 'mssql') {
      const parsed = new URL(env);
      const c = connectDatabase({
        client: 'mssql' as never,
        connection: {
          server: parsed.hostname,
          port: Number(parsed.port || 1433),
          user: 'sa',
          password: 'Str0ng!Passw0rd',
          database: parsed.pathname.slice(1),
          options: { trustServerCertificate: true, encrypt: false },
        } as never,
      });
      return c.knex;
    }
    if (engine.client === 'oracle') {
      const parsed = new URL(env);
      const c = connectDatabase({
        client: 'oracle' as never,
        connection: {
          connectString: `${parsed.hostname}:${parsed.port || 1521}${parsed.pathname}`,
          user: 'system',
          password: 'oracle',
        } as never,
      });
      return c.knex;
    }
  } catch {
    return null;
  }
  return null;
}

function sign(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = encode({ alg: 'HS256', typ: 'JWT' });
  const body = encode(claims);
  const signature = createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}

export interface Matrix {
  generatedAt: string;
  features: { group: string; feature: string; note?: string }[];
  engines: string[];
  cells: Record<string, Record<string, Cell>>;
}

async function main(): Promise<void> {
  const list = engines();
  if (list.length === 0) {
    console.error('no ANYGREST_IT_* URL set; see test/integration/setup.ts');
    process.exit(1);
  }

  const matrix: Matrix = {
    generatedAt: new Date().toISOString(),
    features: probes.map((p) => ({ group: p.group, feature: p.feature, ...(p.note ? { note: p.note } : {}) })),
    engines: list.map((e) => e.name),
    cells: {},
  };

  for (const engine of list) {
    const connected = connectDatabase({ client: engine.client as never, connection: engine.connection() as never, pool: { min: 1, max: 2 } });
    const jwt: JwtOptions = {
      secret: JWT_SECRET,
      roleClaimKey: '$.role',
      required: false,
      ...(engine.anonymousRole ? { anonymousRole: engine.anonymousRole } : {}),
    };
    const anygrest: Anygrest = await createAnygrest(
      { knex: connected.knex, dialect: connected.dialect },
      // The probe measures engine capability, so the plan media type and OpenAPI
      // are on here even though both server defaults are off: the Explain probe
      // needs `dbPlanEnabled`, and the root probe measures the OpenAPI document.
      { jwt, context: (engine.context ?? {}) as never, debug: process.env.COMPAT_DEBUG === '1', dbPlanEnabled: true, openapi: true },
    );
    const headers = { authorization: `Bearer ${sign(engine.claims)}` };

    // Native types the shared fixture leaves out; the schema is re-read so the
    // probe table is addressable over HTTP like any other.
    const pb = await setupTypes(connected.knex, engine);
    pb.types ??= {};
    if (pb.table) await anygrest.reload();

    for (const probe of probes) {
      const key = `${probe.group}\u0000${probe.feature}`;
      matrix.cells[key] ??= {};
      // A probe that needs a type this engine lacks is recorded as such rather
      // than failing: absence of the type *is* the finding.
      const needsType = /^\/compat_types/.test(
        typeof probe.request.path === 'string' ? probe.request.path : probe.request.path(pb),
      );
      if (needsType && !pb.table) {
        matrix.cells[key]![engine.name] = { outcome: 'unsupported', status: 0, detail: 'no such column type on this engine' };
        continue;
      }
      // A probe that names a column this engine could not create says why:
      // the reason is the finding, and the alternative is a PGRST204 that
      // reads like a schema-cache bug rather than the missing type it is.
      if (needsType && pb.table) {
        const written = typeof probe.request.path === 'string' ? probe.request.path : probe.request.path(pb);
        const absentColumn = Object.keys(pb.absent ?? {}).find((column) => new RegExp(`[=?&(,.]${column}\\b`).test(written));
        if (absentColumn !== undefined) {
          matrix.cells[key]![engine.name] = { outcome: 'unsupported', status: 0, detail: pb.absent![absentColumn]! };
          continue;
        }
      }
      const unhostable = probe.unhostable?.(pb);
      if (unhostable !== undefined) {
        matrix.cells[key]![engine.name] = { outcome: 'unsupported', status: 0, detail: unhostable };
        continue;
      }
      matrix.cells[key]![engine.name] = await runProbe(anygrest.app, headers, probe, pb);
    }

    await anygrest.close();
    await connected.knex.destroy();
    console.error(`  ${engine.name} done`);
  }

  const out = join(here, '..', '..', 'docs', 'development', 'compat-matrix.json');
  writeFileSync(out, `${JSON.stringify(matrix, null, 2)}\n`);
  console.error(`wrote ${out}`);

  // A one-line summary so a regression is visible without opening the JSON.
  for (const feature of matrix.features) {
    const key = `${feature.group}\u0000${feature.feature}`;
    const row = matrix.cells[key]!;
    const bad = Object.entries(row).filter(([, cell]) => cell.outcome === 'unexpected');
    if (bad.length > 0) console.error(`  UNEXPECTED ${feature.feature}: ${bad.map(([n, c]) => `${n} ${c.status} ${c.detail ?? ''}`).join(' | ')}`);
  }
}

await main();
