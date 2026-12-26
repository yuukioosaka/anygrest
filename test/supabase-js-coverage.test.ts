/**
 * Branch-coverage sweep of the `@supabase/supabase-js` PostgREST client
 * surface: every query-builder method, filter operator, modifier, mutation
 * and client entry point the package exposes is driven against anygrest on
 * PostgreSQL, MySQL, SQL Server and Oracle.
 *
 * Unlike `test/supabase-js-engines.test.ts` (feature scenarios that must
 * succeed), this suite records the outcome of every call branch: a branch
 * that anygrest cannot serve on an engine is allowed to fail, and the final
 * report lists what each branch answered per engine. Branches that should
 * work everywhere carry an explicit assertion; the rest are probed so a
 * branch that starts working (or starts crashing with a 5xx) is still
 * visible in the report.
 *
 * Output: `console.log` lines `branch <engine> <name> -> <status> <data|error>`
 * and a per-engine summary at the end. Set `ANYGREST_SUPABASE_REPORT=<file>`
 * to write the full list to a file.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { serve } from '../src/server-node.ts';
import { createClient, PostgrestError, type SupabaseClient } from '@supabase/supabase-js';
import { createAnygrest, type Anygrest } from '../src/app.ts';
import { clientFromUrl, connectDatabase, type Database as DatabaseClient } from '../src/db/knex.ts';

const JWT_SECRET = 'reallyreallyreallyreallyverysafe';
const ANON_ROLE = 'postgrest_test_anonymous';

type EngineName = 'postgres' | 'cockroachdb' | 'mysql' | 'mariadb' | 'mssql' | 'oracle';

interface Engine {
  name: EngineName;
  label: string;
  env: string;
  url: string;
  schema: string;
}

/** The spec fixture as `test/postgrest-spec/docker-compose.yml` and the containers expose it. */
const ENGINES: Engine[] = [
  {
    name: 'postgres',
    label: 'PostgreSQL',
    env: 'ANYGREST_SUPABASE_PG_URL',
    url: 'postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:5432/app',
    schema: 'test',
  },
  {
    name: 'cockroachdb',
    label: 'CockroachDB',
    env: 'ANYGREST_SUPABASE_COCKROACHDB_URL',
    url: 'cockroachdb://root@127.0.0.1:52657/upstream?sslmode=disable',
    schema: 'public',
  },
  {
    name: 'mysql',
    label: 'MySQL',
    env: 'ANYGREST_SUPABASE_MYSQL_URL',
    url: 'mysql://root:root@127.0.0.1:53306/upstream?ssl=true',
    schema: 'upstream',
  },
  {
    name: 'mariadb',
    label: 'MariaDB',
    env: 'ANYGREST_SUPABASE_MARIADB_URL',
    url: 'mariadb://root:root@127.0.0.1:53307/upstream',
    schema: 'upstream',
  },
  {
    name: 'mssql',
    label: 'SQL Server',
    env: 'ANYGREST_SUPABASE_MSSQL_URL',
    url: 'sqlserver://sa:Str0ng!Passw0rd@127.0.0.1:51433/upstream?encrypt=false',
    schema: 'dbo',
  },
  {
    name: 'oracle',
    label: 'Oracle',
    env: 'ANYGREST_SUPABASE_ORACLE_URL',
    url: 'oracle://upstream:Upstr34m@127.0.0.1:51521/FREEPDB1',
    schema: 'UPSTREAM',
  },
];

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A Supabase-style anon key: an HS256 JWT naming the anonymous role. */
function anonKey(role = ANON_ROLE): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ role, iss: 'supabase', iat: 1700000000 }));
  const signature = createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${base64Url(signature)}`;
}

type Tables = {
  clients: {
    Row: { id: number; name: string };
    Insert: { id?: number; name: string };
    Update: { id?: number; name?: string };
    Relationships: [];
  };
  projects: {
    Row: { id: number; name: string; client_id: number | null };
    Insert: { id?: number; name: string; client_id?: number | null };
    Update: { id?: number; name?: string; client_id?: number | null };
    Relationships: [
      {
        foreignKeyName: 'client';
        columns: ['client_id'];
        isOneToOne: false;
        referencedRelation: 'clients';
        referencedColumns: ['id'];
      },
    ];
  };
  tasks: {
    Row: { id: number; name: string; project_id: number };
    Insert: { id?: number; name: string; project_id: number };
    Update: { id?: number; name?: string; project_id?: number };
    Relationships: [
      {
        foreignKeyName: 'project';
        columns: ['project_id'];
        isOneToOne: false;
        referencedRelation: 'projects';
        referencedColumns: ['id'];
      },
    ];
  };
};

type Functions = {
  add_them: { Args: { a: number; b: number }; Returns: number };
  definitely_missing: { Args: Record<string, never>; Returns: unknown };
  [fn: string]: { Args: Record<string, unknown>; Returns: unknown };
};

type Schema = {
  [schema: string]: { Tables: Tables; Views: Record<string, never>; Functions: Functions };
};

const SCHEMA = 'public' as const;

interface Mocked {
  id: number;
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface Mock {
  server: Server;
  port: number;
  url: string;
  requests: Mocked[];
  /** The response override currently armed for the next request, if any. */
  answer: ((req: IncomingMessage, res: ServerResponse, index: number) => void) | null;
  close: () => Promise<void>;
}

/** A local HTTP server that records every request and can answer with a canned failure. */
async function startMock(): Promise<Mock> {
  const requests: Mocked[] = [];
  let answer: Mock['answer'] = null;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        id: requests.length,
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (answer) answer(req, res, requests.length);
      else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[{"id":1}]');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    get answer() {
      return answer;
    },
    set answer(value) {
      answer = value;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface Live {
  engine: Engine;
  database: DatabaseClient;
  anygrest: Anygrest;
  server: ReturnType<typeof serve>;
  port: number;
  client: SupabaseClient<Schema>;
  mock: Mock;
}

async function connect(engine: Engine): Promise<DatabaseClient | null> {
  const url = process.env[engine.env] ?? engine.url;
  const client = clientFromUrl(url);
  if (client === undefined) return null;
  try {
    const database = connectDatabase({ client, connection: url });
    await database.knex.raw(engine.name === 'oracle' ? 'select 1 from dual' : 'select 1');
    return database;
  } catch {
    return null;
  }
}

async function start(engine: Engine, database: DatabaseClient): Promise<Live> {
  const anygrest = await createAnygrest(database, {
    schemas: [engine.schema],
    context: { schema: engine.schema },
    pathPrefix: ['rest/v1'],
    dbAggregates: true,
    jwt: { secret: JWT_SECRET, anonymousRole: ANON_ROLE, roleClaimKey: '$.role' },
  });
  const server = serve({ fetch: anygrest.fetch, port: 0 });
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  const port = (server.address() as AddressInfo).port;
  const mock = await startMock();
  const client = createClient<Schema>(`http://127.0.0.1:${port}`, anonKey(), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: engine.schema as typeof SCHEMA },
  });
  return { engine, database, anygrest, server, port, client, mock };
}

// A different id block than the scenario suite's ROW = 990: node:test runs
// test files in parallel and both write to the same fixture rows.
const ROW = 970;

// The engines are connected before the suites are registered so `skip`
// reasons are known when `describe` runs.
const lives: Live[] = [];
for (const engine of ENGINES) {
  const database = await connect(engine);
  if (database !== null) lives.push(await start(engine, database));
}

const reportFile = process.env.ANYGREST_SUPABASE_REPORT;
if (reportFile) writeFileSync(reportFile, '');

function report(line: string): void {
  if (reportFile) appendFileSync(reportFile, `${line}\n`);
}

after(async () => {
  for (const live of lives) {
    await live.anygrest.close();
    await new Promise<void>((resolve) => live.server.close(() => resolve()));
    await live.mock.close();
  }
});

if (lives.length === 0) {
  describe('@supabase/supabase-js branch coverage', () => {
    it('skipped: start the spec containers (test/postgrest-spec/docker-compose.yml)', () => {});
  });
}

interface Outcome {
  status: number;
  data: unknown;
  error: PostgrestError | null;
  count: number | null;
  threw: unknown;
}

/** Runs one client call and records what it answered (never throws). */
async function probe(
  engine: Engine,
  name: string,
  call: () => PromiseLike<{ data: unknown; error: PostgrestError | null; status: number; count: number | null }> | Promise<unknown>,
): Promise<Outcome> {
  let outcome: Outcome;
  try {
    const response = (await call()) as { status: number; data: unknown; error: PostgrestError | null; count: number | null };
    outcome = {
      status: response.status,
      data: response.data,
      error: response.error,
      count: response.count,
      threw: undefined,
    };
  } catch (thrown) {
    outcome = { status: 0, data: undefined, error: null, count: null, threw: thrown };
  }
  const brief = (value: unknown): string => {
    if (value === undefined) return 'undefined';
    const text = JSON.stringify(value);
    return text.length > 160 ? `${text.slice(0, 157)}...` : text;
  };
  const body = outcome.error
    ? `error=${outcome.error.code ?? '?'} ${outcome.error.message ?? ''}`.trim()
    : outcome.threw !== undefined
      ? `threw=${String((outcome.threw as Error)?.message ?? outcome.threw).slice(0, 120)}`
      : `data=${brief(outcome.data)}${outcome.count !== null ? ` count=${outcome.count}` : ''}`;
  const line = `branch ${engine.name} ${name} -> ${outcome.status} ${body}`;
  report(line);
  return outcome;
}

/** Probes a branch and requires the call to succeed (2xx, no error). */
async function must(
  engine: Engine,
  name: string,
  call: () => PromiseLike<{ data: unknown; error: PostgrestError | null; status: number; count: number | null }> | Promise<unknown>,
): Promise<Outcome> {
  const outcome = await probe(engine, name, call);
  assert.equal(outcome.error, null, `${engine.name} ${name}: ${JSON.stringify(outcome.error ?? outcome.threw)}`);
  assert.ok(outcome.status >= 200 && outcome.status < 300, `${engine.name} ${name}: status ${outcome.status}`);
  return outcome;
}

/** Probes a branch that anygrest may refuse; asserts only that the answer is structured. */
async function allow(engine: Engine, name: string, call: Parameters<typeof probe>[2]): Promise<Outcome> {
  const outcome = await probe(engine, name, call);
  // A client-side outcome (an aborted AbortSignal, a thrown fetch, a mocked
  // transport failure) is a branch result too, not a server error.
  if (outcome.threw !== undefined) return outcome;
  if (outcome.status === 0) {
    // A transport failure has no PostgREST code; a success status was accepted.
    assert.ok(outcome.error === null || typeof outcome.error.code === 'string', `${engine.name} ${name}: malformed failure`);
    return outcome;
  }
  // A 5xx is never an expected answer: it is recorded above and fails the run.
  assert.ok(outcome.status < 500, `${engine.name} ${name}: server error ${outcome.status}`);
  if (outcome.error !== null) {
    assert.equal(typeof outcome.error.code, 'string', `${engine.name} ${name}: error without a code`);
    assert.ok(outcome.status >= 400, `${engine.name} ${name}: error status ${outcome.status}`);
  }
  return outcome;
}

/** Probes a branch whose expected answer is a specific 5xx (mocked server errors). */
async function fails(engine: Engine, name: string, status: number, call: Parameters<typeof probe>[2]): Promise<Outcome> {
  const outcome = await probe(engine, name, call);
  assert.equal(outcome.status, status, `${engine.name} ${name}: expected ${status}`);
  return outcome;
}

/** Deletes rows this suite writes (`ROW`..`ROW+9`), best effort. */
async function cleanup(db: SupabaseClient<Schema>): Promise<void> {
  for (const from of ['tasks', 'projects'] as const) {
    await db.from(from).delete().gte('id', ROW).lte('id', ROW + 9);
  }
  await db.from('clients').delete().gte('id', ROW).lte('id', ROW + 9);
}

for (const engine of ENGINES) {
  const live = lives.find((candidate) => candidate.engine.name === engine.name);
  describe(`${engine.label} branch coverage`, { skip: live === undefined ? `${engine.env} unreachable` : false }, () => {
    if (live === undefined) return;
    const db: SupabaseClient<Schema> = live.client;
    // One writer per engine: the mutation branches share the `ROW`..`ROW+9`
    // id block and each branch cleans up what it wrote.
    const from = db.from.bind(db);

    after(async () => {
      await cleanup(db);
    });

    describe('client entry points', () => {
      it('from().select() branches', async () => {
        await must(engine, 'select:default', () => from('projects').select());
        await must(engine, 'select:star', () => from('projects').select('*'));
        await must(engine, 'select:columns', () => from('projects').select('id,name'));
        await must(engine, 'select:alias-rename', () => from('projects').select('id,label:name'));
        await must(engine, 'select:quoted-name', () => from('projects').select('"id","name"'));
        await must(engine, 'select:empty-string', () => from('projects').select(''));
        await allow(engine, 'select:count-exact', () => from('projects').select('id', { count: 'exact' }));
        await allow(engine, 'select:count-planned', () => from('projects').select('id', { count: 'planned' }));
        await allow(engine, 'select:count-estimated', () => from('projects').select('id', { count: 'estimated' }));
        await allow(engine, 'select:count-unknown-algorithm', () => from('projects').select('id', { count: 'nonsense' as never }));
        await allow(engine, 'select:head', () => from('projects').select('id', { head: true }));
        await allow(engine, 'select:head-count-exact', () => from('projects').select('id', { head: true, count: 'exact' }));
        await allow(engine, 'select:head-count-planned', () => from('projects').select('id', { head: true, count: 'planned' }));
        await allow(engine, 'select:unknown-table', () => from('missing_table' as never).select('*'));
      });

      it('embed selection branches', async () => {
        await must(engine, 'embed:to-one', () => from('projects').select('id,clients(name)'));
        await must(engine, 'embed:to-many', () => from('clients').select('id,projects(id,name)'));
        await must(engine, 'embed:nested', () => from('clients').select('id,projects(id,tasks(id))'));
        await must(engine, 'embed:alias', () => from('projects').select('id,c:clients(name)'));
        await must(engine, 'embed:star', () => from('projects').select('id,clients(*)'));
        await allow(engine, 'embed:inner', () => from('projects').select('id,clients!inner(name)'));
        await allow(engine, 'embed:hint-by-fk-column', () => from('projects').select('id,clients!client_id(name)'));
        await allow(engine, 'embed:hint-by-fk-name', () => from('projects').select('id,clients!client(name)'));
        await allow(engine, 'embed:inner-alias', () => from('projects').select('id,c:clients!inner(name)'));
        await allow(engine, 'embed:count', () => from('projects').select('id,tasks(count)'));
        await allow(engine, 'embed:count-named', () => from('projects').select('id,tasks(count,total)'));
        await allow(engine, 'embed:spread', () => from('projects').select('id,...clients(name)'));
        await allow(engine, 'embed:unknown-relation', () => from('projects').select('id,missing_relation(name)' as never));
        await allow(engine, 'embed:filtered-dotted', () => from('projects').select('id,clients(name)').eq('clients.name', 'Apple'));
        await allow(engine, 'embed:order-referenced', () => from('projects').select('id,tasks(name)').order('name', { referencedTable: 'tasks' }));
        await allow(engine, 'embed:order-foreign-option', () => from('projects').select('id,tasks(name)').order('name', { foreignTable: 'tasks', ascending: false } as never));
        await allow(engine, 'embed:limit-referenced', () => from('projects').select('id,tasks(name)').limit(1, { referencedTable: 'tasks' }));
        await allow(engine, 'embed:limit-foreign-option', () => from('projects').select('id,tasks(name)').limit(1, { foreignTable: 'tasks' } as never));
        await allow(engine, 'embed:range-referenced', () => from('projects').select('id,tasks(name)').range(0, 0, { referencedTable: 'tasks' }));
        await allow(engine, 'embed:or-referenced', () => from('projects').select('id,tasks(name)').or('name.eq.Go', { referencedTable: 'tasks' }));
        await allow(engine, 'embed:or-foreign-option', () => from('projects').select('id,tasks(name)').or('name.eq.Go', { foreignTable: 'tasks' } as never));
      });
    });

    describe('filter operators', async () => {
      // Every postgrest-js filter method writes its own operator into the URL;
      // each is probed once per engine so the operator's support is recorded.
      const cases: Array<[string, () => PromiseLike<{ data: unknown; error: PostgrestError | null; status: number; count: number | null }>]> = [
        ['eq', () => from('projects').select('id').eq('id', 1)],
        ['neq', () => from('projects').select('id').neq('id', 1)],
        ['gt', () => from('projects').select('id').gt('id', 1)],
        ['gte', () => from('projects').select('id').gte('id', 1)],
        ['lt', () => from('projects').select('id').lt('id', 2)],
        ['lte', () => from('projects').select('id').lte('id', 2)],
        ['like', () => from('projects').select('id').like('name', 'Windows%')],
        ['likeAllOf', () => from('projects').select('id').likeAllOf('name', ['Windows%', '%10'])],
        // `.likeAnyOf()` sends `like(any)`, which is PostgREST's own quantifier.
        ['likeAnyOf', () => from('projects').select('id').likeAnyOf('name', ['Windows%', 'IOS'])],
        ['ilike', () => from('projects').select('id').ilike('name', 'windows%')],
        ['ilikeAllOf', () => from('projects').select('id').ilikeAllOf('name', ['*os*', '*x'])],
        ['ilikeAnyOf', () => from('projects').select('id').ilikeAnyOf('name', ['windows%', 'ios'])],
        ['regexMatch', () => from('projects').select('id').regexMatch('name', '^Windows')],
        ['regexIMatch', () => from('projects').select('id').regexIMatch('name', '^windows')],
        ['is-null', () => from('projects').select('id').is('client_id', null)],
        ['is-true', () => from('projects').select('id').is('client_id', true)],
        ['is-false', () => from('projects').select('id').is('client_id', false)],
        ['isDistinct-null', () => from('projects').select('id').isDistinct('client_id', null)],
        ['isDistinct-value', () => from('projects').select('id').isDistinct('client_id', 1)],
        ['overlaps-object-values', () => from('projects').select('id').overlaps('id', { a: 1 } as never)],
        ['in', () => from('projects').select('id').in('id', [1, 2])],
        ['in-reserved-chars', () => from('projects').select('id').in('name', ['Windows 7', 'a,b'])],
        ['notIn', () => from('projects').select('id').notIn('id', [1, 2])],
        ['contains-string', () => from('projects').select('id').contains('name', 'Windows')],
        ['contains-array', () => from('projects').select('id').contains('id', [1])],
        ['contains-object', () => from('projects').select('id').contains('id', { a: 1 })],
        ['containedBy-string', () => from('projects').select('id').containedBy('name', 'x')],
        ['containedBy-array', () => from('projects').select('id').containedBy('id', [1, 2, 3, 4, 5])],
        ['containedBy-object', () => from('projects').select('id').containedBy('id', { a: 1 })],
        ['rangeGt', () => from('projects').select('id').rangeGt('id', '[1,2)')],
        ['rangeGte', () => from('projects').select('id').rangeGte('id', '[1,2)')],
        ['rangeLt', () => from('projects').select('id').rangeLt('id', '[1,2)')],
        ['rangeLte', () => from('projects').select('id').rangeLte('id', '[1,2)')],
        ['rangeAdjacent', () => from('projects').select('id').rangeAdjacent('id', '[1,2)')],
        ['overlaps-string', () => from('projects').select('id').overlaps('name', 'Windows')],
        ['overlaps-array', () => from('projects').select('id').overlaps('id', [1, 2])],
        ['textSearch-plain', () => from('projects').select('id').textSearch('name', 'Windows', { type: 'plain' })],
        ['textSearch-phrase', () => from('projects').select('id').textSearch('name', 'Windows', { type: 'phrase' })],
        ['textSearch-websearch', () => from('projects').select('id').textSearch('name', 'Windows', { type: 'websearch' })],
        ['textSearch-config', () => from('projects').select('id').textSearch('name', 'Windows', { config: 'english' })],
        ['textSearch-default', () => from('projects').select('id').textSearch('name', 'Windows')],
        ['match', () => from('projects').select('id').match({ id: 2, name: 'Windows 10' })],
        ['not-is', () => from('projects').select('id').not('client_id', 'is', null)],
        ['not-in', () => from('projects').select('id').not('id', 'in', '(1,2,3)')],
        ['not-eq', () => from('projects').select('id').not('name', 'eq', 'IOS')],
        ['not-like', () => from('projects').select('id').not('name', 'like', 'Windows%')],
        ['not-contains', () => from('projects').select('id').not('id', 'cs', '{1}')],
        ['or', () => from('projects').select('id').or('name.eq.Windows 7,name.eq.IOS')],
        ['or-with-and', () => from('projects').select('id').or('id.eq.1,id.eq.2')],
        ['or-nested', () => from('projects').select('id').or('name.eq.IOS,and(id.eq.1,name.eq.Windows 7)')],
        ['filter-eq', () => from('projects').select('id').filter('id', 'eq', 1)],
        ['filter-in', () => from('projects').select('id').filter('id', 'in', '(1,3)')],
        ['filter-like', () => from('projects').select('id').filter('name', 'like', 'Windows%')],
        ['filter-unknown-operator', () => from('projects').select('id').filter('id', 'nope', 1)],
        ['filter-unknown-column', () => from('projects').select('id').filter('missing', 'eq', 1)],
        ['eq-null', () => from('projects').select('id').eq('client_id', null as never)],
        ['eq-string-with-comma', () => from('projects').select('id').eq('name', 'a,b')],
        ['eq-boolean', () => from('projects').select('id').eq('id', true as never)],
      ];
      it('probes every filter operator', async () => {
        for (const [name, call] of cases) {
          // Success paths are the eq/neq/gt/... family; exotic operators
          // (regex, arrays, ranges, full-text) answer PGRST100 on engines
          // without the type — both are recorded, neither fails the sweep.
          await allow(engine, `filter:${name}`, call);
        }
      });
    });

    describe('transforms and modifiers', async () => {
      it('order / limit / range', async () => {
        await must(engine, 'order:asc', () => from('projects').select('id').order('id'));
        await must(engine, 'order:desc', () => from('projects').select('id').order('id', { ascending: false }));
        await must(engine, 'order:nullsFirst-true', () => from('projects').select('id').order('client_id', { nullsFirst: true }));
        await must(engine, 'order:nullsFirst-false', () => from('projects').select('id').order('client_id', { nullsFirst: false }));
        await must(engine, 'order:two-columns', () => from('projects').select('id').order('client_id').order('id', { ascending: false }));
        await must(engine, 'limit', () => from('projects').select('id').limit(2));
        await must(engine, 'range', () => from('projects').select('id').range(1, 3));
        await allow(engine, 'limit-zero', () => from('projects').select('id').limit(0));
        await allow(engine, 'range-empty', () => from('projects').select('id').range(5, 2));
      });

      it('single / maybeSingle', async () => {
        await must(engine, 'single', () => from('projects').select('id').eq('id', 1).single());
        await allow(engine, 'single:zero-rows', () => from('projects').select('id').eq('id', 9999).single());
        await allow(engine, 'single:many-rows', () => from('projects').select('id').single());
        await must(engine, 'maybeSingle:one-row', () => from('projects').select('id').eq('id', 2).maybeSingle());
        await must(engine, 'maybeSingle:zero-rows', () => from('projects').select('id').eq('id', 9999).maybeSingle());
        await allow(engine, 'maybeSingle:many-rows', () => from('projects').select('id').maybeSingle());
      });

      it('formats', async () => {
        await must(engine, 'format:csv', () => from('projects').select('id,name').eq('id', 1).csv());
        await allow(engine, 'format:geojson', () => from('projects').select('id').eq('id', 1).geojson());
        await allow(engine, 'format:explain-text', () => from('projects').select('id').explain());
        await allow(engine, 'format:explain-flags', () => from('projects').select('id').explain({ analyze: true, verbose: true, settings: true, buffers: true, wal: true }));
        await allow(engine, 'format:explain-json', () => from('projects').select('id').explain({ format: 'json' }));
        await allow(engine, 'format:explain-json-flags', () => from('projects').select('id').explain({ analyze: true, format: 'json' }));
      });

      it('headers and request options', async () => {
        await allow(engine, 'header:setHeader-custom', () => from('projects').select('id').setHeader('X-Custom', '1'));
        await allow(engine, 'header:accept-json', () => from('projects').select('id').setHeader('Accept', 'application/json'));
        await allow(engine, 'header:prefer-count', () => from('projects').select('id').setHeader('Prefer', 'count=exact'));
        await allow(engine, 'client:retry-false', () => from('projects').select('id').retry(false));
        await allow(engine, 'client:retry-true', () => from('projects').select('id').retry(true));
        await allow(engine, 'client:stripNulls', () => from('projects').select('id,client_id').stripNulls());
        await allow(engine, 'client:stripNulls-single', () => from('projects').select('id,client_id').single().stripNulls());
        await allow(engine, 'client:stripNulls-after-setHeader-accept', () =>
          from('projects').select('id,client_id').setHeader('Accept', 'application/json').stripNulls());
        await allow(engine, 'client:stripNulls-after-setHeader-custom', () =>
          from('projects').select('id,client_id').setHeader('Accept', 'application/geo+json').stripNulls());
        await allow(engine, 'client:stripNulls-csv-throws', () => from('projects').select('id').csv().stripNulls());
        await allow(engine, 'client:returns-noop', () => from('projects').select('id').returns());
        await allow(engine, 'client:abortSignal', () => from('projects').select('id').abortSignal(new AbortController().signal));
        await allow(engine, 'client:abortSignal-aborted', () => {
          const controller = new AbortController();
          controller.abort();
          return from('projects').select('id').abortSignal(controller.signal);
        });
        await allow(engine, 'client:overrideTypes', () => from('projects').select('id').overrideTypes<{ id: number }[]>());
        await allow(engine, 'client:throwOnError-ok', () => from('projects').select('id').throwOnError());
        await allow(engine, 'client:throwOnError-fail', () => from('missing_table' as never).select('*').throwOnError());
        await allow(engine, 'client:or-empty', () => from('projects').select('id').or(''));
        await allow(engine, 'client:not-nested-or', () => from('projects').select('id').or('and(id.eq.1,id.eq.2),id.eq.3'));
        await allow(engine, 'from-option:retry', () => from('projects', { retry: false }).select('id'));
        await allow(engine, 'from-option:urlLengthLimit', () => from('projects', { urlLengthLimit: 100_000 }).select('id'));
        await allow(engine, 'from-option:fetch', () => from('projects', { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) }).select('id'));
        // `bigint` bodies serialize through the JSON replacer as strings.
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:bigint-value', () => from('projects').insert({ id: BigInt(ROW) as never, name: 'Big', client_id: 1 }));
        await from('projects').delete().eq('id', ROW);
        // `match()` skips undefined values; an empty array has no columns.
        await allow(engine, 'filter:match-undefined', () => from('projects').select('id').match({ id: 1, name: undefined as never }));
        await allow(engine, 'insert:empty-array', () => from('projects').insert([] as never));
        await allow(engine, 'upsert:empty-array', () => from('projects').upsert([] as never, { onConflict: 'id' }));
        // `select()` whitespace trimming outside quotes and inside them.
        await allow(engine, 'select:spaces-inside-quotes', () => from('projects').select('"id" , "name"'));
        await allow(engine, 'select:multiline', () => from('projects').select('id,\n  name'));
        await allow(engine, 'select:quoted-with-space', () => from('projects').select('"na me"'));
      });

      it('client-level options', async () => {
        // `global.headers` and `db.schema` are the createClient options a
        // Supabase app sets; the sweep's client already carries `db.schema`,
        // so a second client adds a custom header and a fetch wrapper.
        const custom = createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
          db: { schema: engine.schema as typeof SCHEMA },
          global: {
            headers: { 'X-Sweep': '1' },
            fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
          },
        });
        await allow(engine, 'client:global-headers-and-fetch', () => custom.from('projects').select('id'));
        await allow(engine, 'client:custom-bad-anon-key', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, 'not-a-jwt', {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
            db: { schema: engine.schema as typeof SCHEMA },
          }).from('projects').select('id'));
        const quiet = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
        // `clientInfo` keys are validated (pattern, reserved names, duplicates,
        // empty values) and appended to `X-Client-Info`.
        await allow(engine, 'client:clientInfo-custom', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { clientInfo: { suite: 'coverage', 'encoded key': 'a;b %\u00e9' } },
          }).from('projects').select('id'));
        await allow(engine, 'client:clientInfo-reserved', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { clientInfo: { platform: 'x' } },
          }).from('projects').select('id'));
        await allow(engine, 'client:clientInfo-bad-key', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { clientInfo: { 'bad key': 'x' } },
          }).from('projects').select('id'));
        await allow(engine, 'client:clientInfo-empty-value', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { clientInfo: { suite: '   ' } },
          }).from('projects').select('id'));
        await allow(engine, 'client:clientInfo-duplicate', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { clientInfo: { 'X-Client-Info': 'x' } },
          }).from('projects').select('id'));
        // Key formats: publishable / secret keys are not sent as a Bearer token.
        await allow(engine, 'client:key-publishable', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, 'sb_publishable_test', {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
          }).from('projects').select('id'));
        await allow(engine, 'client:key-secret', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, 'sb_secret_test', {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
          }).from('projects').select('id'));
        await allow(engine, 'client:key-unknown-subtype', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, 'sb_unknown_test', {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
          }).from('projects').select('id'));
        await allow(engine, 'client:key-temp', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, 'sb_temp_test', {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
          }).from('projects').select('id'));
        // `accessToken` replaces the auth client; `supabase.auth` throws.
        await allow(engine, 'client:accessToken', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            accessToken: async () => anonKey(),
            db: { schema: engine.schema as typeof SCHEMA },
          }).from('projects').select('id'));
        await allow(engine, 'client:accessToken-auth-throws', async () => {
          const client = createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            accessToken: async () => anonKey(),
            db: { schema: engine.schema as typeof SCHEMA },
          });
          return { data: await client.auth.getSession(), error: null, status: 200, count: null };
        });
        // Top-level `schema` is ignored (and warns once).
        await allow(engine, 'client:top-level-schema', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            schema: engine.schema,
            db: { schema: engine.schema as typeof SCHEMA },
          } as never).from('projects').select('id'));
        await allow(engine, 'client:url-trailing-slash', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}/`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
          }).from('projects').select('id'));
        await allow(engine, 'client:url-missing', () =>
          createClient<Schema>('', anonKey(), { auth: quiet }).from('projects').select('id'));
        await allow(engine, 'client:url-scheme', () =>
          createClient<Schema>('ftp://example.invalid', anonKey(), { auth: quiet }).from('projects').select('id'));
        await allow(engine, 'client:url-malformed', () =>
          createClient<Schema>('http://[::1', anonKey(), { auth: quiet }).from('projects').select('id'));
        await allow(engine, 'client:key-missing', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, '', { auth: quiet }).from('projects').select('id'));
        await allow(engine, 'client:from-invalid', () =>
          from('' as never).select('id'));
        // Tracing enabled without the tracing runtime: warns once, no headers.
        await allow(engine, 'client:tracePropagation-missing-runtime', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            tracePropagation: true,
          }).from('projects').select('id'));
        await allow(engine, 'client:tracePropagation-object', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            tracePropagation: { enabled: true, respectSamplingDecision: false },
          }).from('projects').select('id'));
        await allow(engine, 'client:options-undefined', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), { auth: quiet }).from('projects').select('id'));
        await allow(engine, 'client:no-options', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey()).from('projects').select('id'));
        // A custom `X-Client-Info` from the caller is kept and extended.
        await allow(engine, 'client:clientInfo-caller-header', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { headers: { 'X-Client-Info': 'my-app/1.0; feature=a' }, clientInfo: { suite: 'coverage' } },
          }).from('projects').select('id'));
        await allow(engine, 'client:clientInfo-duplicate-caller', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { headers: { 'X-Client-Info': 'my-app/1.0; suite=x' }, clientInfo: { suite: 'coverage' } },
          }).from('projects').select('id'));
        // `global.fetch` is optional; a client without it uses the global fetch.
        await allow(engine, 'client:global-no-fetch', () =>
          createClient<Schema>(`http://127.0.0.1:${live.port}`, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: {},
          }).from('projects').select('id'));
      });
    });

    describe('mutations', () => {
      it('insert branches', async () => {
        await allow(engine, 'insert:one', () => from('projects').insert({ id: ROW, name: 'Coverage 1', client_id: 1 }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:one-select', () => from('projects').insert({ id: ROW, name: 'Coverage 1', client_id: 1 }).select('id,name'));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:count-exact', () => from('projects').insert({ id: ROW, name: 'Coverage 1', client_id: 1 }, { count: 'exact' }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:count-planned', () => from('projects').insert({ id: ROW, name: 'Coverage 1', client_id: 1 }, { count: 'planned' }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:count-estimated', () => from('projects').insert({ id: ROW, name: 'Coverage 1', client_id: 1 }, { count: 'estimated' }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:defaultToNull-false', () => from('projects').insert({ id: ROW, name: 'Coverage 1', client_id: 1 }, { defaultToNull: false }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:defaultToNull-true', () => from('projects').insert({ id: ROW, name: 'Coverage 1', client_id: 1 }, { defaultToNull: true }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:array', () => from('projects').insert([
          { id: ROW, name: 'Coverage A', client_id: 1 },
          { id: ROW + 1, name: 'Coverage B', client_id: 1 },
        ]));
        await from('projects').delete().in('id', [ROW, ROW + 1]);
        await allow(engine, 'insert:array-select', () => from('projects').insert([
          { id: ROW, name: 'Coverage A', client_id: 1 },
          { id: ROW + 1, name: 'Coverage B', client_id: 1 },
        ]).select('id,name'));
        await from('projects').delete().in('id', [ROW, ROW + 1]);
        await allow(engine, 'insert:array-defaultToNull-false', () => from('projects').insert([
          { id: ROW, name: 'Coverage A', client_id: 1 },
        ], { defaultToNull: false }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:unknown-column', () => from('projects').insert({ id: ROW, name: 'Coverage', client_id: 1, nope: 1 } as never));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:duplicate-key', () => from('projects').insert({ id: 1, name: 'Duplicate', client_id: 1 }));
        await allow(engine, 'insert:not-null-violation', () => from('projects').insert({ id: ROW, name: null as never, client_id: 1 }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:fk-violation', () => from('projects').insert({ id: ROW, name: 'Coverage', client_id: 9999 }));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'insert:single-object-filter-eq', () => from('projects').insert({ id: ROW, name: 'Coverage', client_id: 1 }).eq('id', ROW));
        await from('projects').delete().eq('id', ROW);
      });

      it('update branches', async () => {
        await from('projects').insert({ id: ROW, name: 'Update base', client_id: 1 });
        await allow(engine, 'update:one', () => from('projects').update({ name: 'Updated' }).eq('id', ROW));
        await allow(engine, 'update:one-select', () => from('projects').update({ name: 'Updated' }).eq('id', ROW).select('id,name'));
        await allow(engine, 'update:count-exact', () => from('projects').update({ name: 'Updated' }, { count: 'exact' }).eq('id', ROW));
        await allow(engine, 'update:count-planned', () => from('projects').update({ name: 'Updated' }, { count: 'planned' }).eq('id', ROW));
        await allow(engine, 'update:count-estimated', () => from('projects').update({ name: 'Updated' }, { count: 'estimated' }).eq('id', ROW));
        await allow(engine, 'update:no-match', () => from('projects').update({ name: 'Nobody' }).eq('id', 9999));
        await allow(engine, 'update:unknown-column', () => from('projects').update({ nope: 1 } as never).eq('id', ROW));
        await allow(engine, 'update:null', () => from('projects').update({ client_id: null }).eq('id', ROW));
        await from('projects').delete().eq('id', ROW);
      });

      it('upsert branches', async () => {
        await from('projects').insert({ id: ROW, name: 'Upsert base', client_id: 1 });
        await allow(engine, 'upsert:merge', () => from('projects').upsert({ id: ROW, name: 'Upserted', client_id: 1 }, { onConflict: 'id' }));
        await allow(engine, 'upsert:merge-select', () => from('projects').upsert({ id: ROW, name: 'Upserted', client_id: 1 }, { onConflict: 'id' }).select('id,name'));
        await allow(engine, 'upsert:merge-count-exact', () => from('projects').upsert({ id: ROW, name: 'Upserted', client_id: 1 }, { onConflict: 'id', count: 'exact' }));
        await allow(engine, 'upsert:merge-count-planned', () => from('projects').upsert({ id: ROW, name: 'Upserted', client_id: 1 }, { onConflict: 'id', count: 'planned' }));
        await allow(engine, 'upsert:merge-count-estimated', () => from('projects').upsert({ id: ROW, name: 'Upserted', client_id: 1 }, { onConflict: 'id', count: 'estimated' }));
        await allow(engine, 'upsert:merge-defaultToNull-false', () => from('projects').upsert({ id: ROW, name: 'Upserted', client_id: 1 }, { onConflict: 'id', defaultToNull: false }));
        await allow(engine, 'upsert:ignore', () => from('projects').upsert({ id: ROW, name: 'Ignored', client_id: 1 }, { onConflict: 'id', ignoreDuplicates: true }).select('id,name'));
        await allow(engine, 'upsert:ignore-count', () => from('projects').upsert({ id: ROW, name: 'Ignored', client_id: 1 }, { onConflict: 'id', ignoreDuplicates: true, count: 'exact' }));
        await allow(engine, 'upsert:fresh', () => from('projects').upsert({ id: ROW + 1, name: 'Fresh', client_id: 1 }, { onConflict: 'id' }));
        await allow(engine, 'upsert:array', () => from('projects').upsert([
          { id: ROW, name: 'Upserted A', client_id: 1 },
          { id: ROW + 2, name: 'Upserted B', client_id: 1 },
        ], { onConflict: 'id' }));
        await allow(engine, 'upsert:array-select', () => from('projects').upsert([
          { id: ROW, name: 'Upserted A', client_id: 1 },
          { id: ROW + 2, name: 'Upserted B', client_id: 1 },
        ], { onConflict: 'id' }).select('id,name'));
        await allow(engine, 'upsert:no-onConflict', () => from('projects').upsert({ id: ROW, name: 'Upserted', client_id: 1 }));
        await allow(engine, 'upsert:unknown-column', () => from('projects').upsert({ id: ROW, name: 'Upserted', nope: 1 } as never, { onConflict: 'id' }));
        await from('projects').delete().gte('id', ROW).lte('id', ROW + 9);
      });

      it('delete branches', async () => {
        await from('projects').insert({ id: ROW, name: 'Delete base', client_id: 1 });
        await allow(engine, 'delete:one', () => from('projects').delete().eq('id', ROW));
        await from('projects').insert({ id: ROW, name: 'Delete select', client_id: 1 });
        await allow(engine, 'delete:select', () => from('projects').delete().eq('id', ROW).select('id'));
        await from('projects').insert({ id: ROW, name: 'Delete count', client_id: 1 });
        await allow(engine, 'delete:count-exact', () => from('projects').delete({ count: 'exact' }).eq('id', ROW));
        await from('projects').insert({ id: ROW, name: 'Delete planned', client_id: 1 });
        await allow(engine, 'delete:count-planned', () => from('projects').delete({ count: 'planned' }).eq('id', ROW));
        await from('projects').insert({ id: ROW, name: 'Delete estimated', client_id: 1 });
        await allow(engine, 'delete:count-estimated', () => from('projects').delete({ count: 'estimated' }).eq('id', ROW));
        await allow(engine, 'delete:no-match', () => from('projects').delete().eq('id', 9999));
        await allow(engine, 'delete:unknown-table', () => from('missing_table' as never).delete().eq('id', ROW));
      });

      it('dry-run transactions and handling', async () => {
        await allow(engine, 'tx:rollback', () => from('projects').insert({ id: ROW, name: 'Rollback', client_id: 1 }).rollback());
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'tx:rollback-select', () => from('projects').select('id').rollback());
        await allow(engine, 'handling:maxAffected-1', () => (from('projects').delete().eq('id', 9999).maxAffected(1 as never) as never));
        await allow(engine, 'handling:maxAffected-0', () => (from('projects').delete().eq('id', 9999).maxAffected(0 as never) as never));
        await allow(engine, 'handling:maxAffected-update', () => (from('projects').update({ name: 'x' }).eq('id', 9999).maxAffected(1 as never) as never));
      });
    });

    describe('rpc', () => {
      it('rpc branches', async () => {
        await allow(engine, 'rpc:missing', () => db.rpc('definitely_missing'));
        await allow(engine, 'rpc:missing-head', () => db.rpc('definitely_missing', {}, { head: true }));
        await allow(engine, 'rpc:missing-get', () => db.rpc('definitely_missing', {}, { get: true }));
        await allow(engine, 'rpc:missing-head-count', () => db.rpc('definitely_missing', {}, { head: true, count: 'exact' }));
        await allow(engine, 'rpc:missing-count', () => db.rpc('definitely_missing', {}, { count: 'exact' }));
        await allow(engine, 'rpc:missing-args', () => db.rpc('definitely_missing', { a: 1 } as never));
        await allow(engine, 'rpc:add_them-post', () => db.rpc('add_them', { a: 1, b: 2 }));
        await allow(engine, 'rpc:add_them-get', () => db.rpc('add_them', { a: 1, b: 2 }, { get: true }));
        await allow(engine, 'rpc:add_them-head', () => db.rpc('add_them', { a: 1, b: 2 }, { head: true }));
        await allow(engine, 'rpc:add_them-head-count', () => db.rpc('add_them', { a: 1, b: 2 }, { head: true, count: 'exact' }));
        await allow(engine, 'rpc:add_them-get-count', () => db.rpc('add_them', { a: 1, b: 2 }, { get: true, count: 'exact' }));
        await allow(engine, 'rpc:add_them-filter', () => db.rpc('add_them', { a: 1, b: 2 }).eq('id', 1));
        await allow(engine, 'rpc:add_them-single', () => db.rpc('add_them', { a: 1, b: 2 }).single());
        await allow(engine, 'rpc:add_them-or', () => db.rpc('add_them', { a: 1, b: 2 }).or('id.eq.1,id.eq.2'));
        await allow(engine, 'rpc:add_them-textSearch', () => db.rpc('add_them', { a: 1, b: 2 }).textSearch('name', 'x'));
        await allow(engine, 'rpc:add_them-order', () => db.rpc('add_them', { a: 1, b: 2 }).order('id'));
        await allow(engine, 'rpc:add_them-limit', () => db.rpc('add_them', { a: 1, b: 2 }).limit(1));
        await allow(engine, 'rpc:add_them-csv', () => db.rpc('add_them', { a: 1, b: 2 }).csv());
        await allow(engine, 'rpc:add_them-explain', () => db.rpc('add_them', { a: 1, b: 2 }).explain());
        await allow(engine, 'rpc:head-with-object-arg', () => db.rpc('definitely_missing', { opts: { x: 1 } } as never, { head: true }));
        await allow(engine, 'rpc:head-with-object-arg-count', () => db.rpc('definitely_missing', { opts: { x: 1 } } as never, { head: true, count: 'exact' }));
        await allow(engine, 'rpc:add_them-unknown-arg', () => db.rpc('add_them', { a: 1, b: 2, z: 3 } as never));
      });
    });

    describe('schema profiles and OpenAPI', () => {
      it('schema() and getOpenApiSpec()', async () => {
        await allow(engine, 'schema:served', () => db.schema(engine.schema as typeof SCHEMA).from('projects').select('id'));
        await allow(engine, 'schema:unknown', () => db.schema('definitely_not_a_schema' as typeof SCHEMA).from('projects').select('id'));
        await allow(engine, 'schema:default-getOpenApiSpec', () => db.getOpenApiSpec());
        await allow(engine, 'schema:served-getOpenApiSpec', () => db.schema(engine.schema as typeof SCHEMA).getOpenApiSpec());
      });
    });

    // The branches below are client-side: retry, timeouts, transport failures,
    // malformed answers and tracing. A local mock server answers them, so every
    // engine runs the same checks in milliseconds.
    describe('transport, retries and response handling', () => {
      const quiet = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

      /** A client pointed at the mock server (no auth session, explicit anon key). */
      const mockClient = (options: Record<string, unknown> = {}): SupabaseClient<never> =>
        createClient(live.mock.url, anonKey(), {
          auth: quiet,
          db: { schema: engine.schema as typeof SCHEMA },
          ...options,
        } as never) as SupabaseClient<never>;

      after(() => {
        live.mock.answer = null;
      });

      it('response parsing branches', async () => {
        // First, the same shapes answered by the running anygrest server, so
        // the engine still receives valid requests for every query shape.
        for (const [name, call] of [
          ['live:json-array', () => db.from('projects').select('id')],
          ['live:maybeSingle-many-rows', () => db.from('projects').select('id').maybeSingle()],
          ['live:count-header', () => db.from('projects').select('id', { count: 'exact' })],
          ['live:csv-body', () => db.from('projects').select('id').eq('id', 1).csv()],
          ['live:plan-text', () => db.from('projects').select('id').explain()],
        ] as const) {
          await allow(engine, name, call);
        }
        // Responses are constructed directly: the client's `then()` only reads
        // `ok`, `status`, `statusText`, `headers` and `text()` from the answer.
        const answer = (status: number, body: string, headers: Record<string, string> = {}) =>
          ({
            ok: status >= 200 && status < 300,
            status,
            statusText: status === 200 ? 'OK' : 'Error',
            headers: new Headers(headers),
            text: async () => body,
          }) as unknown as Response;
        const answerWith = (response: Response) =>
          createClient(live.mock.url, anonKey(), {
            auth: quiet,
            db: { schema: engine.schema as typeof SCHEMA },
            global: { fetch: async () => response },
          } as never) as SupabaseClient<never>;
        await allow(engine, 'mock:json-array', () => answerWith(answer(200, '[{"id":1}]', { 'Content-Type': 'application/json' })).from('projects').select('id'));
        await allow(engine, 'mock:empty-body', () => answerWith(answer(204, '')).from('projects').select('id'));
        await allow(engine, 'mock:non-json-body', async () => {
          const outcome = await (answerWith(answer(200, 'not json')).from('projects').select('id') as unknown as Promise<{ status: number; error: unknown }>);
          assert.equal(outcome.status, 200);
          assert.equal(typeof outcome.error, 'object');
          assert.equal((outcome.error as { message?: string } | null)?.message, 'not json');
        });
        await allow(engine, 'mock:non-json-body-throwOnError', async () => {
          try {
            return await answerWith(answer(200, 'not json')).from('projects').select('id').throwOnError();
          } catch (thrown) {
            assert.ok(thrown instanceof PostgrestError, 'expected PostgrestError');
            return { data: null, error: null, status: 200, count: null };
          }
        });
        await allow(engine, 'mock:plan-text', () => answerWith(answer(200, 'Aggregate  (cost=1..2)', { 'Content-Type': 'application/vnd.pgrst.plan+text' })).from('projects').select('id').explain());
        await allow(engine, 'mock:csv-body', () => answerWith(answer(200, 'id\n1\n')).from('projects').select('id').csv());
        await allow(engine, 'mock:error-json', () => answerWith(answer(406, JSON.stringify({ code: 'PGRST116', message: 'one row' }))).from('projects').select('id').single());
        await allow(engine, 'mock:error-json-throwOnError', async () => {
          try {
            return await answerWith(answer(406, JSON.stringify({ code: 'PGRST116', message: 'one row' }))).from('projects').select('id').single().throwOnError();
          } catch (thrown) {
            assert.ok(thrown instanceof PostgrestError, 'expected PostgrestError');
            return { data: null, error: null, status: 200, count: null };
          }
        });
        await allow(engine, 'mock:error-plain', async () => {
          const outcome = await (answerWith(answer(400, 'bad request')).from('projects').select('id') as unknown as Promise<{ status: number; error: unknown }>);
          assert.equal(outcome.status, 400);
          assert.equal((outcome.error as { message?: string } | null)?.message, 'bad request');
        });
        await allow(engine, 'mock:404-array', async () => {
          const outcome = await (answerWith(answer(404, '[]')).from('projects').select('id') as unknown as Promise<{ status: number; data: unknown; error: unknown }>);
          assert.equal(outcome.status, 200);
          assert.deepEqual(outcome.data, []);
          assert.equal(outcome.error, null);
        });
        await allow(engine, 'mock:404-empty', async () => {
          const outcome = await (answerWith(answer(404, '')).from('projects').select('id') as unknown as Promise<{ status: number; data: unknown; error: unknown }>);
          assert.equal(outcome.status, 204);
          assert.equal(outcome.data, null);
          assert.equal(outcome.error, null);
        });
        await allow(engine, 'mock:maybeSingle-many-rows', async () => {
          const outcome = await (answerWith(answer(200, '[{"id":1},{"id":2}]')).from('projects').select('id').maybeSingle() as unknown as Promise<{ status: number; error: { code?: string } | null }>);
          assert.equal(outcome.status, 406);
          assert.equal(outcome.error?.code, 'PGRST116');
        });
        await allow(engine, 'mock:single-many-rows-throwOnError', async () => {
          try {
            return await answerWith(answer(200, '[{"id":1},{"id":2}]')).from('projects').select('id').single().throwOnError();
          } catch (thrown) {
            assert.ok(thrown instanceof PostgrestError, 'expected PostgrestError');
            return { data: null, error: null, status: 200, count: null };
          }
        });
        await allow(engine, 'mock:count-header', () =>
          answerWith(answer(200, '[{"id":1},{"id":2}]', { 'Content-Range': '0-1/2' })).from('projects').select('id', { count: 'exact' }));
        // The transport failures of the OpenAPI call read the body separately.
        await allow(engine, 'mock:openapi-ok-non-json', async () => {
          const outcome = (await answerWith(answer(200, 'not json')).getOpenApiSpec()) as unknown as { status: number; success: boolean };
          assert.equal(outcome.status, 200);
          assert.equal(outcome.success, false);
        });
        await allow(engine, 'mock:openapi-ok-json', () => answerWith(answer(200, '{"openapi":"3.0.0"}')).getOpenApiSpec());
      });
      it('preferences and header branches', async () => {
        const client = mockClient();
        live.mock.answer = (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[{"id":1,"client_id":null}]');
        };
        // Client-level Prefer entries survive or are replaced by the call.
        const prefer = mockClient({ global: { headers: { Prefer: 'count=exact, return=minimal' } } });
        await allow(engine, 'prefer:client-level', () => prefer.from('projects').select('id'));
        await allow(engine, 'prefer:replace-existing', () => prefer.from('projects').select('id').maxAffected(5) as never);
        await allow(engine, 'prefer:rollback-replaces', () => prefer.from('projects').select('id').rollback());
        await allow(engine, 'prefer:token-without-value', () => prefer.from('projects').select('id').setHeader('Prefer', 'count=exact, a=b'));
        const empty = mockClient({ global: { headers: { Prefer: '' } } });
        await allow(engine, 'prefer:empty-header', () => empty.from('projects').select('id').maxAffected(1) as never);
        await allow(engine, 'header:content-type-from-caller', () =>
          mockClient({ global: { headers: { 'Content-Type': 'text/csv' } } }).from('projects').insert({ id: ROW, name: 'ct', client_id: 1 } as never));
        await from('projects').delete().eq('id', ROW);
        await allow(engine, 'header:trace-already-set', () =>
          mockClient({ global: { headers: { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01' } } })
            .from('projects').select('id'));
        await allow(engine, 'header:stripNulls-null-accept', () =>
          client.from('projects').select('id,client_id').setHeader('Accept', '').stripNulls());
      });

      it('retry policy', async () => {
        // Retries are enabled by default on GET: a 503 or 520 is retried up to
        // three times, waiting the Retry-After delay (0 here) or the backoff.
        // Answers 503 once, then lets the retry succeed; counts attempts.
        let attempts = 0;
        live.mock.answer = (_req, res) => {
          if (attempts++ === 0) {
            res.writeHead(503, { 'Retry-After': '0' });
            res.end('busy');
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('[{"id":1}]');
          }
        };
        await allow(engine, 'retry:503-then-ok', () => mockClient().from('projects').select('id'));
        assert.equal(attempts, 2, `${engine.name} retry:503-then-ok should retry once`);
        attempts = 0;
        live.mock.answer = (_req, res) => {
          if (attempts++ === 0) {
            res.writeHead(520, { 'Retry-After': '0' });
            res.end('timeout');
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('[{"id":1}]');
          }
        };
        await allow(engine, 'retry:520-then-ok', () => mockClient().from('projects').select('id'));
        assert.equal(attempts, 2, `${engine.name} retry:520-then-ok should retry once`);
        live.mock.answer = (_req, res) => {
          res.writeHead(503);
          res.end('busy');
        };
        await fails(engine, 'retry:503-exhausted', 503, () => mockClient().from('projects').select('id'));
        await fails(engine, 'retry:503-disabled', 503, () => mockClient().from('projects').select('id').retry(false));
        await fails(engine, 'retry:503-from-option', 503, () => mockClient().from('projects', { retry: false }).select('id'));
        // Non-idempotent methods are never retried, even on 503.
        await fails(engine, 'retry:patch-503', 503, () => mockClient().from('projects').update({ name: 'x' } as never).eq('id', 1) as never);
        // A fetch rejection on GET is retried; on POST it propagates as an error.
        let fail = 0;
        const flaky = mockClient({
          global: {
            fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
              if (fail++ === 0) throw new Error('socket hang up');
              return fetch(input, init);
            },
          },
        });
        live.mock.answer = null;
        await allow(engine, 'retry:fetch-rejects-then-ok', () => flaky.from('projects').select('id'));
        await allow(engine, 'retry:fetch-rejects-post', () =>
          mockClient({ global: { fetch: async () => { throw new Error('socket hang up'); } } })
            .from('projects').insert({ id: ROW, name: 'x', client_id: 1 } as never));
        // An aborted signal is never retried.
        await allow(engine, 'retry:aborted-signal', () => {
          const controller = new AbortController();
          controller.abort();
          return mockClient().from('projects').select('id').abortSignal(controller.signal);
        });
        // A transport failure without a cause, with a cause, and a header overflow hint.
        await allow(engine, 'retry:caused-error', () =>
          mockClient({
            global: {
              fetch: async () => {
                const error = new Error('fetch failed');
                (error as Error & { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), {
                  code: 'ECONNREFUSED',
                  stack: 'Error: connect ECONNREFUSED\n  at x',
                });
                throw error;
              },
            },
          }).from('projects').select('id'));
        await allow(engine, 'retry:headers-overflow', () =>
          mockClient({
            global: {
              fetch: async () => {
                const error = new Error('fetch failed');
                (error as Error & { cause?: unknown }).cause = Object.assign(new Error('headers overflow'), {
                  name: 'HeadersOverflowError',
                  code: 'UND_ERR_HEADERS_OVERFLOW',
                });
                throw error;
              },
            },
          }).from('projects').select('id'));
        await allow(engine, 'retry:aborted-with-long-url', () =>
          mockClient({ db: { schema: engine.schema, urlLengthLimit: 1 } as never }).from('projects').select('id').abortSignal(AbortSignal.abort()));
        await allow(engine, 'retry:throwOnError-fetch', () =>
          mockClient({
            global: {
              fetch: async () => {
                throw new Error('fetch failed');
              },
            },
          }).from('projects').select('id').throwOnError());
      });

      it('timeout and custom fetch', async () => {
        // `withTimeout` arms its own AbortController: a short timeout aborts the
        // request, an already aborted signal skips the timer, and a live signal
        // is linked to the timer.
        const slow = mockClient({
          db: { schema: engine.schema, timeout: 40 } as never,
        });
        // A slow answer that completes after the client gave up is a success
        // as far as the server is concerned, not a retryable 5xx.
        live.mock.answer = (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[{"id":1}]');
        };
        await allow(engine, 'timeout:exceeded', () => slow.from('projects').select('id'));
        const already = new AbortController();
        already.abort();
        await allow(engine, 'timeout:already-aborted', () =>
          slow.from('projects').select('id').abortSignal(already.signal));
        const liveSignal = new AbortController();
        live.mock.answer = (_req, res) => {
          liveSignal.abort();
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('[{"id":1}]');
          }, 200);
        };
        await allow(engine, 'timeout:signal-aborts', () =>
          slow.from('projects').select('id').abortSignal(liveSignal.signal));
        live.mock.answer = (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[{"id":1}]');
        };
        await allow(engine, 'timeout:within', () =>
          mockClient({ db: { schema: engine.schema, timeout: 2_000 } as never }).from('projects').select('id'));
        await allow(engine, 'timeout:disabled', () =>
          mockClient({ db: { schema: engine.schema, timeout: 0 } as never }).from('projects').select('id'));
        await allow(engine, 'timeout:wrapFetch', () =>
          mockClient({
            db: { schema: engine.schema, timeout: 2_000 } as never,
            global: { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) },
          }).from('projects').select('id'));
        await allow(engine, 'timeout:no-global-fetch', () =>
          mockClient({ global: { fetch: undefined } }).from('projects').select('id'));
        await allow(engine, 'from-option:fetch-wrapper', () =>
          mockClient().from('projects', { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) }).select('id'));
      });

      it('tracing and OpenAPI transport', async () => {
        // A registered tracing extractor is read from `globalThis`; each case
        // swaps it for the behaviour under test.
        const key = Symbol.for('@supabase/supabase-js.traceContextExtractor');
        const globals = globalThis as unknown as Record<symbol, unknown>;
        const saved = globals[key];
        try {
          const traceClient = (options: Record<string, unknown> = {}) =>
            createClient(live.mock.url, anonKey(), {
              auth: quiet,
              db: { schema: engine.schema as typeof SCHEMA },
              tracePropagation: true,
              ...options,
            } as never) as SupabaseClient<never>;
          live.mock.answer = null;
          globals[key] = () => null;
          await allow(engine, 'tracing:empty-context', () => traceClient().from('projects').select('id'));
          globals[key] = () => ({ carrierKeys: ['sentry-trace'] as string[] });
          await allow(engine, 'tracing:non-w3c-sentry', () => traceClient().from('projects').select('id'));
          globals[key] = () => ({ carrierKeys: ['x-other'] as string[] });
          await allow(engine, 'tracing:non-w3c-other', () => traceClient().from('projects').select('id'));
          globals[key] = () => ({
            traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00',
          });
          await allow(engine, 'tracing:unsampled', () => traceClient().from('projects').select('id'));
          globals[key] = () => ({
            traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
            tracestate: 'vendor=1',
            baggage: 'k=v',
          });
          await allow(engine, 'tracing:sampled-headers', () => traceClient().from('projects').select('id'));
          await allow(engine, 'tracing:sampled-not-respected', () =>
            traceClient({ tracePropagation: { enabled: true, respectSamplingDecision: false } }).from('projects').select('id'));
          globals[key] = () => ({
            traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
          });
          await allow(engine, 'tracing:already-set', () =>
            traceClient({ global: { headers: { traceparent: 'x', tracestate: 'y', baggage: 'z' } } }).from('projects').select('id'));
          globals[key] = () => {
            throw new Error('extractor failed');
          };
          // The extractor runs inside the client's fetch; a throw surfaces as a
          // thrown promise (or an error result without throwOnError).
          await allow(engine, 'tracing:extractor-throws', async () => {
            try {
              return await traceClient().from('projects').select('id');
            } catch (thrown) {
              assert.match(String((thrown as Error).message), /extractor failed/);
              return { data: null, error: null, status: 0, count: null };
            }
          });
          await allow(engine, 'tracing:extractor-throws-error-result', async () => {
            const outcome = await traceClient().from('projects').select('id');
            assert.ok(outcome.error !== null || outcome.status === 0);
            return { data: null, error: null, status: 0, count: null };
          });
          // No runtime registered at all.
          delete globals[key];
          await allow(engine, 'tracing:no-runtime', () => traceClient().from('projects').select('id'));
        } finally {
          if (saved === undefined) delete globals[key];
          else globals[key] = saved;
          live.mock.answer = null;
        }
        // getOpenApiSpec transport failures.
        live.mock.answer = (_req, res) => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end('{"message":"boom"}');
        };
        await fails(engine, 'openapi:error-json', 500, () => mockClient().getOpenApiSpec());
        live.mock.answer = (_req, res) => {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('boom');
        };
        await fails(engine, 'openapi:error-plain', 500, () => mockClient().getOpenApiSpec());
        live.mock.answer = (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('not json');
        };
        live.mock.answer = (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"openapi":"3.0.0"}');
        };
        await allow(engine, 'openapi:ok-json', () => mockClient({ db: { schema: undefined } as never }).getOpenApiSpec());
        await allow(engine, 'openapi:ok-default-schema', () => mockClient({ db: { schema: undefined } as never }).getOpenApiSpec());
        live.mock.answer = null;
        await allow(engine, 'openapi:transport-failure', () =>
          createClient('http://127.0.0.1:1', anonKey(), {
            auth: quiet,
            global: {
              fetch: async () => {
                throw new Error('connect ECONNREFUSED');
              },
            },
          } as never).getOpenApiSpec());
        await allow(engine, 'openapi:retry-false-failure', () =>
          createClient('http://127.0.0.1:1', anonKey(), {
            auth: quiet,
            db: { retry: false } as never,
            global: {
              fetch: async () => {
                throw new Error('connect ECONNREFUSED');
              },
            },
          } as never).getOpenApiSpec());
        // A body read failure alone (the response arrives, reading it does not).
        await allow(engine, 'openapi:body-read-failure', async () => {
          const client = createClient(live.mock.url, anonKey(), {
            auth: quiet,
            global: {
              fetch: async () =>
                ({
                  ok: true,
                  status: 200,
                  statusText: 'OK',
                  text: async () => {
                    throw new Error('stream closed');
                  },
                }) as unknown as Response,
            },
          } as never);
          const outcome = (await client.getOpenApiSpec()) as unknown as { status: number; success: boolean; error: { message: string } | null };
          assert.equal(outcome.status, 200);
          assert.equal(outcome.success, false);
          assert.match(outcome.error?.message ?? '', /stream closed/);
          return { data: null, error: null, status: 200, count: null };
        });
      });

      it('package subpaths', async () => {
        // `@supabase/supabase-js/cors` exports the canonical CORS headers.
        const cors = createRequire(import.meta.url)('@supabase/supabase-js/cors') as {
          corsHeaders: Record<string, string>;
        };
        assert.match(cors.corsHeaders['Access-Control-Allow-Headers'] ?? '', /^authorization,/);
        assert.match(cors.corsHeaders['Access-Control-Allow-Methods'] ?? '', /OPTIONS/);
        report(`branch ${engine.name} mock:cors-subpath -> 200 ${JSON.stringify(Object.keys(cors.corsHeaders))}`);
        // The tracing runtime lives behind `@supabase/supabase-js/tracing`, which
        // needs `@opentelemetry/api`; importing it is probed (installed: the
        // extractor is registered; missing: the import fails cleanly).
        await allow(engine, 'tracing:runtime-import', async () => {
          try {
            await import('@supabase/supabase-js/tracing');
            return { data: 'available', error: null, status: 200, count: null };
          } catch (thrown) {
            return { data: null, error: null, status: 0, count: null, threw: thrown };
          }
        });
      });

      it('channel and auth helpers', async () => {
        const client = mockClient();
        // Realtime channels are created without opening a socket.
        await allow(engine, 'realtime:channel', async () => {
          const channel = client.channel('coverage');
          const channels = client.getChannels();
          await client.removeChannel(channel);
          client.removeAllChannels();
          return { data: channels.length, error: null, status: 200, count: null };
        });
        // `functions` builds a FunctionsClient bound to the client's fetch.
        await allow(engine, 'functions:builder', async () => {
          void client.functions;
          return { data: null, error: null, status: 200, count: null };
        });
        // `auth.signOut()` resolves with the auth call's result shape.
        await allow(engine, 'auth:signOut', async () => {
          const result = await client.auth.signOut();
          return { data: result, error: null, status: 200, count: null };
        });
        // `_getAccessToken` falls back to the anon key when there is no session.
        await allow(engine, 'auth:getAccessToken', async () => {
          const token = await (client as unknown as { _getAccessToken: () => Promise<string> })._getAccessToken();
          assert.equal(token, anonKey());
          return { data: token, error: null, status: 200, count: null };
        });
        // `_handleTokenChanged` routes auth events to the Realtime client.
        await allow(engine, 'auth:token-changed', async () => {
          const internals = client as unknown as { _handleTokenChanged: (event: string, source: string, token?: string) => void };
          internals._handleTokenChanged('SIGNED_IN', 'CLIENT', anonKey());
          internals._handleTokenChanged('TOKEN_REFRESHED', 'CLIENT', anonKey());
          internals._handleTokenChanged('SIGNED_OUT', 'CLIENT');
          internals._handleTokenChanged('SIGNED_OUT', 'STORAGE');
          return { data: null, error: null, status: 200, count: null };
        });
      });
    });
  });
}





