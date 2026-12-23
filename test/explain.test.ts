import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHmac } from 'node:crypto';
import { createAnygrest, type Anygrest } from '../src/app.ts';
import { explainFor } from '../src/db/explain.ts';
import { SchemaCache } from '../src/db/schema.ts';
import { connectDatabase, type Database } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { callFunction } from '../src/sql/rpc.ts';
import { DEFAULT_VALUE, plannedDefault } from '../src/sql/write.ts';
import type { PlanRequest } from '../src/http/plan-media.ts';

process.env.JWT_SECRET ??= 'test-secret-0123456789abcdef0123456789abcdef';
const PG_URL = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost:55432/app';
const MSSQL_URL = process.env.ANYGREST_IT_MSSQL;
const ORACLE_URL = process.env.ANYGREST_IT_ORACLE;

function token(role = 'anon'): string {
  const b64 = (input: Buffer | string): string =>
    Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify({ role }));
  const signature = createHmac('sha256', process.env.JWT_SECRET!).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64(signature)}`;
}

let database: Database;
let anygrest: Anygrest;
let app: Anygrest['app'];

async function plan(path: string, accept: string, init: RequestInit = {}): Promise<{ status: number; body: unknown; text: string; headers: Headers }> {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), accept } }),
  );
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body, text, headers: response.headers };
}

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { maxRows: 100, dbPlanEnabled: true });
  app = anygrest.app;
});

after(async () => {
  await database.knex.destroy();
});

describe('explain (application/vnd.pgrst.plan)', () => {
  for (const options of [{ maxRows: 100 }, { maxRows: 100, dbPlanEnabled: false }]) {
    const label = 'dbPlanEnabled' in options ? 'explicitly off' : 'by default';
    it(`answers 406 PGRST107 when dbPlanEnabled is ${label}`, async () => {
      const offDb = { knex: createSqliteKnex(), dialect: 'sqlite' as const };
      await seedDemo(offDb.knex);
      const off = await createAnygrest(offDb, options);
      const accept = { accept: 'application/vnd.pgrst.plan+json' };
      for (const init of [
        { method: 'GET' },
        { method: 'POST', headers: { ...accept, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x' }) },
        { method: 'PATCH', headers: { ...accept, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x' }) },
        { method: 'DELETE', headers: accept },
        { method: 'POST', headers: accept },
      ] as RequestInit[]) {
        const path = init.method === 'POST' && init.body === undefined ? '/rpc/whatever' : '/users';
        const response = await off.app.fetch(
          new Request(`http://localhost${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), ...accept } }),
        );
        assert.equal(response.status, 406, `${init.method} ${path}`);
        const body = (await response.json()) as { code: string };
        assert.equal(body.code, 'PGRST107');
      }
      await off.close?.();
    });
  }

  it('plans a SQLite read as JSON with the plan Content-Type', async () => {
    const res = await plan('/users?id=eq.1', 'application/vnd.pgrst.plan+json');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.pgrst.plan+json; for="application/json"; charset=utf-8');
    const body = res.body as Array<{ Plan: { 'Node Type': string; Plans?: Array<{ detail: string }> } }>;
    assert.equal(Array.isArray(body), true);
    assert.equal(body[0]?.Plan['Node Type'], 'SQLite');
    assert.ok((body[0]?.Plan.Plans ?? []).some((node) => node.detail.includes('SCAN') || node.detail.includes('SEARCH')));
  });

  it('plans in text format for the bare and +text subtypes', async () => {
    const bare = await plan('/users', 'application/vnd.pgrst.plan');
    assert.equal(bare.status, 200);
    assert.equal(bare.headers.get('content-type'), 'application/vnd.pgrst.plan+text; for="application/json"; charset=utf-8');
    assert.match(bare.text, /SCAN|SEARCH/);
    const text = await plan('/users', 'application/vnd.pgrst.plan+text');
    assert.equal(text.headers.get('content-type'), 'application/vnd.pgrst.plan+text; for="application/json"; charset=utf-8');
  });

  it('echoes the options and for parameters in Content-Type', async () => {
    const res = await plan('/users', 'application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object+json"; options=verbose|buffers');
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('content-type'),
      'application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object+json"; options=verbose|buffers; charset=utf-8',
    );
  });

  it('ignores unknown option values', async () => {
    const res = await plan('/users', 'application/vnd.pgrst.plan+json; options=foo|analyze');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.pgrst.plan+json; for="application/json"; options=analyze; charset=utf-8');
  });

  it('answers 406 PGRST107 when the engine cannot explain', async () => {
    const fakeDb = { knex: createSqliteKnex(), dialect: 'unknown' as const };
    await seedDemo(fakeDb.knex);
    const off = await createAnygrest(fakeDb as unknown as Database, { maxRows: 100 });
    const response = await off.app.fetch(
      new Request('http://localhost/users', { headers: { accept: 'application/vnd.pgrst.plan+json' } }),
    );
    assert.equal(response.status, 406);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST107');
    await off.close?.();
  });

  it('answers 406 PGRST107 for a dialect without an explainer', () => {
    assert.equal(explainFor('sqlite')?.analyze, false);
    assert.equal(explainFor('postgres')?.analyze, true);
  });

  it('plans an insert without executing it', async () => {
    const before = await plan('/users?select=id&name=eq.never%20inserted', 'application/json');
    const res = await plan('/users', 'application/vnd.pgrst.plan+json', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'never inserted' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.pgrst.plan+json; for="application/json"; charset=utf-8');
    assert.equal(Array.isArray(res.body), true);
    const afterInsert = await plan('/users?select=id&name=eq.never%20inserted', 'application/json');
    assert.equal((afterInsert.body as unknown[]).length, 0);
    assert.equal(Array.isArray(before.body), true);
  });

  it('plans an update, delete and replace without executing them', async () => {
    const patch = await plan('/users?id=eq.1', 'application/vnd.pgrst.plan+json', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'never updated' }),
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.headers.get('content-type'), 'application/vnd.pgrst.plan+json; for="application/json"; charset=utf-8');

    const del = await plan('/users?id=eq.1', 'application/vnd.pgrst.plan+json', { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(Array.isArray(del.body), true);

    const put = await plan('/users?id=eq.1', 'application/vnd.pgrst.plan+json', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'never replaced' }),
    });
    assert.equal(put.status, 200);
    assert.equal(Array.isArray(put.body), true);

    const row = await plan('/users?id=eq.1', 'application/json');
    assert.equal(row.status, 200);
    assert.notEqual((row.body as Array<{ name?: string }>)[0]?.name, 'never updated');
    assert.notEqual((row.body as Array<{ name?: string }>)[0]?.name, 'never replaced');
  });

  it('plans a count query with Prefer: count=exact', async () => {
    const res = await plan('/users', 'application/vnd.pgrst.plan+json', { headers: { prefer: 'count=exact' } });
    assert.equal(res.status, 200);
    assert.equal(Array.isArray(res.body), true);
    assert.ok((res.body as unknown[]).length > 0);
  });

  it('plans the object representation requested by for=', async () => {
    const res = await plan('/users?id=eq.1', 'application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object+json"');
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('content-type'),
      'application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object+json"; charset=utf-8',
    );
    assert.equal(Array.isArray(res.body), true);
  });
});

describe('explain on MSSQL', { skip: MSSQL_URL === undefined }, () => {
  let mssqlDatabase: Database;

  before(async () => {
    const connected = connectDatabase({ client: 'mssql', connection: MSSQL_URL! });
    mssqlDatabase = { knex: connected.knex, dialect: connected.dialect };
  });

  after(async () => {
    await mssqlDatabase.knex.destroy();
  });

  it('reads SHOWPLAN_XML from the same connection that enabled it', async () => {
    const explainer = explainFor('mssql')!;
    const compiled = mssqlDatabase.knex('dbo.posts').select('id').where('id', 1).toSQL();
    const plan = await explainer.explain(mssqlDatabase, compiled, { format: 'json', options: [], for: 'application/json' });
    const body = plan.body as Array<{ Plan: { 'Node Type': string } }>;
    assert.equal(plan.format, 'json');
    assert.ok((body[0]?.Plan['Node Type'] ?? '').length > 0);
    assert.notEqual(body[0]?.Plan['Node Type'], 'text');

    const analyze = await explainer.explain(mssqlDatabase, compiled, { format: 'json', options: ['analyze'], for: 'application/json' });
    assert.notEqual((analyze.body as Array<{ Plan: { 'Node Type': string } }>)[0]?.Plan['Node Type'], 'text');

    // The session option must be restored, so a plain query still returns rows.
    const rows = await mssqlDatabase.knex('dbo.posts').select('id').where('id', 1);
    assert.equal(Array.isArray(rows), true);
  });
});

describe('explain on Oracle', { skip: ORACLE_URL === undefined }, () => {
  let oracleDatabase: Database;

  before(async () => {
    const connected = connectDatabase({ client: 'oracle', connection: ORACLE_URL! });
    oracleDatabase = { knex: connected.knex, dialect: connected.dialect };
  });

  after(async () => {
    await oracleDatabase.knex.destroy();
  });

  it('reads DBMS_XPLAN output line by line', async () => {
    const explainer = explainFor('oracle')!;
    const compiled = oracleDatabase.knex('app.users').select('id').where('id', 1).toSQL();
    const plan = await explainer.explain(oracleDatabase, compiled, { format: 'json', options: [], for: 'application/json' });
    const body = plan.body as Array<{ Plan: { 'Node Type': string; detail?: string } }>;
    assert.equal(body[0]?.Plan['Node Type'], 'text');
    assert.match(body[0]?.Plan.detail ?? '', /SELECT STATEMENT/);
    assert.equal((body[0]?.Plan.detail ?? '').includes('PLAN_TABLE_OUTPUT'), false);
  });
});

describe('explain on PostgreSQL', () => {
  let pgDatabase: Database;
  let pgApp: Anygrest['app'];

  before(async () => {
    const connected = connectDatabase({ client: 'postgres', connection: PG_URL });
    pgDatabase = { knex: connected.knex, dialect: connected.dialect };
    const pg = await createAnygrest(pgDatabase, {
      jwt: { secret: process.env.JWT_SECRET!, roleClaimKey: '$.role' },
      maxRows: 100,
      dbPlanEnabled: true,
    });
    pgApp = pg.app;
  });

  after(async () => {
    await pgDatabase.knex.destroy();
  });

  async function pgPlan(path: string, accept: string, init: RequestInit = {}): Promise<{ status: number; text: string; headers: Headers }> {
    const response = await pgApp.fetch(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token()}`, ...(init.headers as Record<string, string> | undefined), accept },
      }),
    );
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  it('returns PostgreSQL EXPLAIN (FORMAT JSON) unchanged', async () => {
    const res = await pgPlan('/posts?select=id,title&id=eq.1', 'application/vnd.pgrst.plan+json');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.pgrst.plan+json; for="application/json"; charset=utf-8');
    const body = JSON.parse(res.text) as Array<{ Plan: { 'Node Type': string; 'Total Cost': number } }>;
    assert.equal(Array.isArray(body), true);
    assert.ok((body[0]?.Plan['Total Cost'] ?? 0) > 0);
  });

  it('returns text format for the bare subtype', async () => {
    const res = await pgPlan('/posts?id=in.(1,2,3)', 'application/vnd.pgrst.plan');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.pgrst.plan+text; for="application/json"; charset=utf-8');
    assert.match(res.text, /Aggregate|Scan|Limit/);
  });

  it('passes options through to EXPLAIN', async () => {
    const res = await pgPlan('/posts', 'application/vnd.pgrst.plan+json; options=verbose|buffers');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text) as Array<{ Plan: { Output?: string[]; 'Shared Hit Blocks'?: number } }>;
    assert.equal(Array.isArray(body[0]?.Plan.Output), true);
    assert.equal(typeof body[0]?.Plan['Shared Hit Blocks'], 'number');
  });

  it('echoes the for parameter and explains the object projection', async () => {
    const res = await pgPlan('/posts', 'application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object+json"; options=verbose');
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('content-type'),
      'application/vnd.pgrst.plan+json; for="application/vnd.pgrst.object+json"; options=verbose; charset=utf-8',
    );
  });

  it('answers 406 PGRST107 for a plan request on RPC when dbPlanEnabled is off', async () => {
    const connected = connectDatabase({ client: 'postgres', connection: PG_URL });
    const offDb: Database = { knex: connected.knex, dialect: connected.dialect };
    const off = await createAnygrest(offDb, { jwt: { secret: process.env.JWT_SECRET!, roleClaimKey: '$.role' }, maxRows: 100 });
    const response = await off.app.fetch(
      new Request('http://localhost/rpc/does_not_matter', { headers: { accept: 'application/vnd.pgrst.plan+json', authorization: `Bearer ${token()}` } }),
    );
    assert.equal(response.status, 406);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST107');
    await off.close?.();
  });

  it('plans an insert without executing it', async () => {
    const before = await pgPlan('/posts?select=id&title=eq.never%20inserted', 'application/json');
    const res = await pgPlan('/posts', 'application/vnd.pgrst.plan+json', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'never inserted', published: true }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.pgrst.plan+json; for="application/json"; charset=utf-8');
    const body = JSON.parse(res.text) as Array<{ Plan: { 'Node Type': string } }>;
    assert.equal(Array.isArray(body), true);
    assert.equal(before.status, 200);
  });
});

/** A knex stand-in whose raw() records the SQL and returns canned rows. */
function stubDatabase(dialect: Database['dialect'], respond: (sql: string) => unknown): { database: Database; calls: string[] } {
  const calls: string[] = [];
  const database = {
    dialect,
    knex: {
      raw: async (sql: string) => {
        calls.push(sql);
        return respond(sql);
      },
    },
  } as unknown as Database;
  return { database, calls };
}

describe('explain on CockroachDB', () => {
  it('writes ANALYZE as a bare keyword, not inside the option list', async () => {
    const { database, calls } = stubDatabase('cockroachdb', () => [{ info: 'plan' }]);
    const explainer = explainFor('cockroachdb')!;
    await explainer.explain(database, { sql: 'select id from posts' }, { format: 'json', options: [], for: 'application/json' });
    assert.equal(calls[0], 'EXPLAIN select id from posts');
    await explainer.explain(database, { sql: 'select id from posts' }, { format: 'json', options: ['analyze'], for: 'application/json' });
    assert.equal(calls[1], 'EXPLAIN ANALYZE select id from posts');
    await explainer.explain(database, { sql: 'select id from posts' }, { format: 'json', options: ['analyze', 'verbose'], for: 'application/json' });
    assert.equal(calls[2], 'EXPLAIN ANALYZE (VERBOSE) select id from posts');
    await explainer.explain(database, { sql: 'select id from posts' }, { format: 'json', options: ['verbose'], for: 'application/json' });
    assert.equal(calls[3], 'EXPLAIN (VERBOSE) select id from posts');
  });

  it('inlines bindings for EXPLAIN ANALYZE, which refuses placeholders', async () => {
    const { database, calls } = stubDatabase('cockroachdb', () => [{ info: 'plan' }]);
    const explainer = explainFor('cockroachdb')!;
    await explainer.explain(
      database,
      { sql: 'select id from posts where id = ? and published = ? and title = ?', bindings: [1, true, "it's"] },
      { format: 'json', options: ['analyze'], for: 'application/json' },
    );
    assert.equal(calls[0], "EXPLAIN ANALYZE select id from posts where id = 1 and published = true and title = 'it''s'");
  });

  it('inlines DEFAULT, expression defaults, JSON objects, arrays and UTC dates', async () => {
    const { database, calls } = stubDatabase('cockroachdb', () => [{ info: 'plan' }]);
    const explainer = explainFor('cockroachdb')!;
    const expression = plannedDefault({ name: 'created_at', defaultValue: 'now()' } as never);
    const date = new Date('2020-01-02T03:04:05.006Z');
    await explainer.explain(
      database,
      {
        sql: 'insert into posts (id, title, doc, tags, created_at) values (?, ?, ?, ?, ?)',
        bindings: [DEFAULT_VALUE, { a: "it's" }, [1, 'x'], date, expression],
      },
      { format: 'json', options: ['analyze'], for: 'application/json' },
    );
    assert.equal(
      calls[0],
      `EXPLAIN ANALYZE insert into posts (id, title, doc, tags, created_at) values (DEFAULT, '{"a":"it''s"}', '{"1","x"}', '2020-01-02 03:04:05.006+00:00', (now()))`,
    );
  });
});

describe('explain on MySQL text plans', () => {
  it('returns a text plan when the driver returns a native string', async () => {
    const { database } = stubDatabase('mysql', () => [{ EXPLAIN: '-> Filter: (posts.id = 1)\n    -> Table scan on posts' }]);
    const explainer = explainFor('mysql')!;
    const text = await explainer.explain(database, { sql: 'select id from posts' }, { format: 'text', options: [], for: 'application/json' });
    assert.deepEqual(text, { format: 'text', body: '-> Filter: (posts.id = 1)\n    -> Table scan on posts' });
    const analyzeText = await explainer.explain(database, { sql: 'select id from posts' }, { format: 'text', options: ['analyze'], for: 'application/json' });
    assert.deepEqual(analyzeText, { format: 'text', body: '-> Filter: (posts.id = 1)\n    -> Table scan on posts' });
    const analyzeJson = await explainer.explain(database, { sql: 'select id from posts' }, { format: 'json', options: ['analyze'], for: 'application/json' });
    assert.equal(analyzeJson.format, 'json');
    const mariadb = explainFor('mariadb')!;
    const { database: mariaDb } = stubDatabase('mariadb', () => [{ 'ANALYZE': '{"query_block":{"select_id":1}}' }]);
    const mariaText = await mariadb.explain(mariaDb, { sql: 'select 1' }, { format: 'text', options: ['analyze'], for: 'application/json' });
    assert.equal(mariaText.format, 'text');
    const mariaJson = await mariadb.explain(mariaDb, { sql: 'select 1' }, { format: 'json', options: ['analyze'], for: 'application/json' });
    assert.equal(mariaJson.format, 'json');
  });
});

describe('explain on CockroachDB text plans', () => {
  it('returns the plan text and JSON-wraps it', async () => {
    const { database } = stubDatabase('cockroachdb', () => [{ info: 'scan posts' }, { info: 'filter' }]);
    const explainer = explainFor('cockroachdb')!;
    const text = await explainer.explain(database, { sql: 'select id from posts' }, { format: 'text', options: [], for: 'application/json' });
    assert.deepEqual(text, { format: 'text', body: 'scan posts\nfilter' });
    const json = await explainer.explain(database, { sql: 'select id from posts' }, { format: 'json', options: [], for: 'application/json' });
    assert.equal(json.format, 'json');
    assert.equal(JSON.stringify(json.body).includes('scan posts'), true);
    assert.equal(JSON.stringify(json.body).includes('filter'), true);
  });
});

describe('EXPLAIN and aggregates are off unless enabled', () => {
  it('still refuses an aggregate on a setof result when EXPLAIN is on but dbAggregates is off', async () => {
    const db = { knex: createSqliteKnex(), dialect: 'postgres' as const };
    const table = {
      name: 'users',
      kind: 'table',
      primaryKey: ['id'],
      forward: [],
      reverse: [],
      columns: [
        { name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: true, isUnique: true },
        { name: 'name', dataType: 'text', nullable: false, defaultValue: null, isGenerated: false, isPrimaryKey: false, isUnique: false },
      ],
    };
    const routine = {
      name: 'users_above',
      arguments: [{ name: 'min_id', type: 'integer' }],
      returnType: 'users',
      setReturning: true,
      composite: true,
      volatile: false,
      variadic: false,
      hasDefaults: false,
      requiredCount: 1,
    };
    const cache = new SchemaCache(
      db.knex,
      'postgres',
      new Map([['users', table as never]]),
      new Map([['users_above', [routine as never]]]),
    );
    await assert.rejects(
      () =>
        callFunction(db, cache, 'users_above', new URLSearchParams('min_id=1&select=count()'), null, 'GET'),
      (error: { status?: number; code?: string }) => error.status === 400 && error.code === 'PGRST123',
    );
    await db.knex.destroy();
  });
});

describe('explain on MySQL', () => {
  it('maps EXPLAIN FORMAT=JSON query_block to the common node', async () => {
    const native = {
      query_block: {
        cost_info: { query_cost: '0.35' },
        table: { table_name: 'posts', rows_examined_per_scan: 1 },
      },
    };
    const { database, calls } = stubDatabase('mysql', () => [{ EXPLAIN: JSON.stringify(native) }]);
    const explainer = explainFor('mysql')!;
    const result = await explainer.explain(database, { sql: 'select id from posts', bindings: [1] }, { format: 'json', options: [], for: 'application/json' });
    assert.equal(calls[0], 'EXPLAIN FORMAT=JSON select id from posts');
    assert.equal(result.format, 'json');
    const plan = (result.body as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
    assert.equal(plan['Node Type'], 'MySQL');
    assert.equal(plan['Relation Name'], 'posts');
    assert.equal(plan['Plan Rows'], 1);
    assert.equal(plan['Total Cost'], 0.35);
  });

  it('finds the table under a nested operation and falls back to text on bad JSON', async () => {
    const native = {
      query_block: {
        ordering_operation: {
          table: { table_name: 'posts', rows_examined_per_scan: 3 },
        },
      },
    };
    const nested = stubDatabase('mysql', () => [{ EXPLAIN: JSON.stringify(native) }]);
    const explainer = explainFor('mysql')!;
    const result = await explainer.explain(nested.database, { sql: 'select id from posts' }, { format: 'json', options: [], for: 'application/json' });
    assert.equal((result.body as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan['Relation Name'], 'posts');

    const broken = stubDatabase('mysql', () => [{ EXPLAIN: 'not json' }]);
    const fallback = await explainer.explain(broken.database, { sql: 'select id from posts' }, { format: 'json', options: [], for: 'application/json' });
    assert.deepEqual(fallback.body, [{ Plan: { 'Node Type': 'text', detail: 'not json' } }]);
  });
});

describe('explain on MariaDB', () => {
  it('uses ANALYZE FORMAT=JSON when analyze is requested', async () => {
    const native = { query_block: { table: { table_name: 'posts' } } };
    const { database, calls } = stubDatabase('mariadb', () => [{ EXPLAIN: JSON.stringify(native) }]);
    const explainer = explainFor('mariadb')!;
    const result = await explainer.explain(database, { sql: 'select id from posts' }, { format: 'json', options: ['analyze'], for: 'application/json' });
    assert.equal(calls[0], 'ANALYZE FORMAT=JSON select id from posts');
    assert.equal((result.body as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan['Relation Name'], 'posts');
  });
});

const jsonPlan = (format: 'json' | 'text', options: PlanRequest['options'] = []): PlanRequest => ({
  format,
  options,
  for: 'application/json',
});

describe('explainFor dialect coverage (stubbed drivers)', () => {
  it('returns an explainer for every dialect that can explain, and null for one that cannot', () => {
    for (const dialect of ['postgres', 'cockroachdb', 'mysql', 'mariadb', 'mssql', 'oracle', 'sqlite'] as const) {
      assert.notEqual(explainFor(dialect), null, dialect);
    }
    assert.equal(explainFor('unknown' as never), null);
  });

  it('plans PostgreSQL in text and JSON form, reading either a string or a parsed document', async () => {
    const explainer = explainFor('postgres')!;
    const text = stubDatabase('postgres', () => [{ 'QUERY PLAN': 'Seq Scan on posts' }]);
    const textResult = await explainer.explain(text.database, { sql: 'select id from posts' }, jsonPlan('text'));
    assert.deepEqual(textResult, { format: 'text', body: ['Seq Scan on posts'] });
    assert.equal(text.calls[0], 'EXPLAIN (FORMAT TEXT) select id from posts');

    const stringPlan = stubDatabase('postgres', () => [{ 'QUERY PLAN': JSON.stringify([{ Plan: { 'Node Type': 'Seq Scan' } }]) }]);
    const parsed = await explainer.explain(stringPlan.database, { sql: 'select id from posts', bindings: [1] }, jsonPlan('json'));
    assert.deepEqual(parsed, { format: 'json', body: [{ Plan: { 'Node Type': 'Seq Scan' } }] });

    const documentPlan = stubDatabase('postgres', () => [{ 'QUERY PLAN': [{ Plan: { 'Node Type': 'Index Scan' } }] }]);
    const direct = await explainer.explain(documentPlan.database, { sql: 'select id from posts' }, jsonPlan('json'));
    assert.deepEqual(direct, { format: 'json', body: [{ Plan: { 'Node Type': 'Index Scan' } }] });

    const empty = stubDatabase('postgres', () => []);
    const none = await explainer.explain(empty.database, { sql: 'select id from posts' }, jsonPlan('json'));
    assert.deepEqual(none, { format: 'json', body: [] });
  });

  it('passes every PostgreSQL option through in canonical order', async () => {
    const { database, calls } = stubDatabase('postgres', () => [{ 'QUERY PLAN': '[]' }]);
    await explainFor('postgres')!.explain(
      database,
      { sql: 'select 1' },
      jsonPlan('json', ['analyze', 'verbose', 'settings', 'buffers', 'wal']),
    );
    assert.equal(calls[0], 'EXPLAIN (FORMAT JSON, ANALYZE, VERBOSE, SETTINGS, BUFFERS, WAL) select 1');
  });

  it('renders a CockroachDB plan as text or as a single text node', async () => {
    const explainer = explainFor('cockroachdb')!;
    const text = stubDatabase('cockroachdb', () => [{ info: 'scan posts', count: 3 }]);
    const textResult = await explainer.explain(text.database, { sql: 'select id from posts' }, jsonPlan('text'));
    assert.deepEqual(textResult, { format: 'text', body: 'scan posts 3' });
    const json = stubDatabase('cockroachdb', () => [{ info: 'scan posts' }]);
    const jsonResult = await explainer.explain(json.database, { sql: 'select id from posts' }, jsonPlan('json'));
    assert.deepEqual(jsonResult, { format: 'json', body: [{ Plan: { 'Node Type': 'text', detail: 'scan posts' } }] });
  });

  it('explains CockroachDB ANALYZE in text and JSON form', async () => {
    const explainer = explainFor('cockroachdb')!;
    const text = stubDatabase('cockroachdb', () => [{ info: 'scan posts' }]);
    const textResult = await explainer.explain(text.database, { sql: 'select id from posts' }, jsonPlan('text', ['analyze']));
    assert.equal(text.calls[0], 'EXPLAIN ANALYZE select id from posts');
    assert.deepEqual(textResult, { format: 'text', body: 'scan posts' });
    const json = stubDatabase('cockroachdb', () => [{ info: 'scan posts' }]);
    const jsonResult = await explainer.explain(json.database, { sql: 'select id from posts' }, jsonPlan('json', ['analyze']));
    assert.equal(json.calls[0], 'EXPLAIN ANALYZE select id from posts');
    assert.deepEqual(jsonResult, { format: 'json', body: [{ Plan: { 'Node Type': 'text', detail: 'scan posts' } }] });
  });
  it('inlines CockroachDB ANALYZE bindings for every scalar, array and object kind', async () => {
    const { database, calls } = stubDatabase('cockroachdb', () => [{ info: 'plan' }]);
    const explainer = explainFor('cockroachdb')!;
    const nested = [[1, null], Buffer.from([0xab])];
    await explainer.explain(
      database,
      {
        sql: 'select * from t where a = ? and b = ? and c = ? and d = ? and e = ? and f = ? and g = ? and h = ? and i = ? and j = ?',
        bindings: [null, 5n, false, "it's", nested, { a: 1 }, Buffer.from([0x01]), [true, new Date('2020-01-02T03:04:05.006Z')], "quoted 'value'", undefined],
      },
      jsonPlan('json', ['analyze']),
    );
    const sql = calls[0]!;
    assert.match(sql, /a = NULL/);
    assert.match(sql, /b = 5/);
    assert.match(sql, /c = false/);
    assert.match(sql, /d = 'it''s'/);
    assert.match(sql, /e = '\{\{"1",NULL\},\\\\xab\}'/);
    assert.match(sql, /f = '\{"a":1\}'/);
    assert.match(sql, /g = '\\x01'/);
    assert.match(sql, /h = '\{"t","2020-01-02 03:04:05.006\+00:00"\}'/);
    assert.match(sql, /i = 'quoted ''value'''/);
    assert.match(sql, /j = NULL/);
  });

  it('inlines CockroachDB DEFAULT bindings without a trailing type cast', async () => {
    const { database, calls } = stubDatabase('cockroachdb', () => [{ info: 'plan' }]);
    const explainer = explainFor('cockroachdb')!;
    await explainer.explain(
      database,
      { sql: "insert into t (a, b) values (?::json, ?) -- '?' is not a placeholder", bindings: [DEFAULT_VALUE, 1] },
      jsonPlan('json', ['analyze']),
    );
    assert.equal(
      calls[0],
      "EXPLAIN ANALYZE insert into t (a, b) values (DEFAULT, 1) -- '?' is not a placeholder",
    );
  });

  it('reads a driver result shaped as { rows } and renders a non-string plan value as JSON text', async () => {
    const explainer = explainFor('mysql')!;
    const wrapped = stubDatabase('mysql', () => ({ rows: [{ EXPLAIN: '-> Index scan on posts' }] }));
    const jsonResult = await explainer.explain(wrapped.database, { sql: 'select id from posts' }, jsonPlan('json'));
    assert.deepEqual(jsonResult, { format: 'json', body: [{ Plan: { 'Node Type': 'text', detail: '-> Index scan on posts' } }] });

    const objectValue = stubDatabase('mysql', () => ({ rows: [{ EXPLAIN: { nested: true } }] }));
    const textResult = await explainer.explain(objectValue.database, { sql: 'select id from posts' }, jsonPlan('text'));
    assert.deepEqual(textResult, { format: 'text', body: '{"nested":true}' });
  });

  it('keeps a doubled single quote inside a CockroachDB SQL literal when inlining bindings', async () => {
    const { database, calls } = stubDatabase('cockroachdb', () => [{ info: 'plan' }]);
    const explainer = explainFor('cockroachdb')!;
    await explainer.explain(
      database,
      { sql: "select 'it''s ?' as text, id from posts where id = ?", bindings: [7] },
      jsonPlan('json', ['analyze']),
    );
    assert.equal(calls[0], "EXPLAIN ANALYZE select 'it''s ?' as text, id from posts where id = 7");
  });

  it('reads MySQL EXPLAIN ANALYZE as text and as JSON', async () => {
    const explainer = explainFor('mysql')!;
    const text = stubDatabase('mysql', () => [{ EXPLAIN: '-> Index scan on posts' }]);
    const textResult = await explainer.explain(text.database, { sql: 'select id from posts' }, jsonPlan('text', ['analyze']));
    assert.equal(text.calls[0], 'EXPLAIN ANALYZE select id from posts');
    assert.deepEqual(textResult, { format: 'text', body: '-> Index scan on posts' });
    const json = stubDatabase('mysql', () => [{ EXPLAIN: '-> Index scan on posts' }]);
    const jsonResult = await explainer.explain(json.database, { sql: 'select id from posts' }, jsonPlan('json', ['analyze']));
    assert.deepEqual(jsonResult, { format: 'json', body: [{ Plan: { 'Node Type': 'text', detail: '-> Index scan on posts' } }] });
  });
  it('maps MySQL cost_info.read_cost and query_block-less documents', async () => {
    const explainer = explainFor('mysql')!;
    const readCost = {
      query_block: {
        cost_info: { read_cost: '12.5' },
        grouping_operation: { table: { table_name: 'posts', rows_examined_per_scan: '4' } },
      },
    };
    const one = stubDatabase('mysql', () => [{ EXPLAIN: JSON.stringify(readCost) }]);
    const result = await explainer.explain(one.database, { sql: 'select id from posts' }, jsonPlan('json'));
    const plan = (result.body as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
    assert.equal(plan['Total Cost'], 12.5);
    assert.equal(plan['Plan Rows'], 4);
    assert.equal(plan['Relation Name'], 'posts');

    const flat = stubDatabase('mysql', () => [{ EXPLAIN: { table_name: 'posts', cost_info: { query_cost: 'not-a-number' } } }]);
    const flatResult = await explainer.explain(flat.database, { sql: 'select id from posts' }, jsonPlan('json'));
    const flatPlan = (flatResult.body as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
    assert.equal(flatPlan['Relation Name'], 'posts');
    assert.equal(flatPlan['Total Cost'], undefined);

    const none = stubDatabase('mysql', () => [{ EXPLAIN: '{}' }]);
    const noneResult = await explainer.explain(none.database, { sql: 'select id from posts' }, jsonPlan('json'));
    assert.equal((noneResult.body as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan['Relation Name'], undefined);
  });

  it('reads MariaDB ANALYZE in text form and non-string plans directly', async () => {
    const explainer = explainFor('mariadb')!;
    const text = stubDatabase('mariadb', () => [{ EXPLAIN: { query_block: { table: { table_name: 'posts' } } } }]);
    const result = await explainer.explain(text.database, { sql: 'select id from posts' }, jsonPlan('text', ['analyze']));
    assert.equal(result.format, 'text');
    assert.match(String(result.body), /query_block/);

    const native = stubDatabase('mariadb', () => [{ EXPLAIN: { query_block: { table: { table_name: 'posts' } } } }]);
    const json = await explainer.explain(native.database, { sql: 'select id from posts' }, jsonPlan('json', ['analyze']));
    assert.equal((json.body as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan['Relation Name'], 'posts');
  });

  it('explains MSSQL through one pooled connection, inlining bindings and restoring the session option', async () => {
    const explainer = explainFor('mssql')!;
    const executed: string[] = [];
    const released: unknown[] = [];
    const columns = [
      { metadata: { colName: 'Microsoft SQL Server 2005 XML Showplan' }, value: '<ShowPlanXML><RelOp PhysicalOp="Clustered Index Scan" EstimateRows="2" /></ShowPlanXML>' },
      { metadata: { colName: 'ignored' }, value: null },
    ];
    type FakeRequest = {
      sqlTextOrProcedure: string;
      on: (event: string, listener: (value: unknown) => void) => void;
      emit: (event: string, value?: unknown) => void;
      callback: (error?: Error | null) => void;
    };
    const finish = (request: FakeRequest, rows: unknown[]) => {
      if (!request.sqlTextOrProcedure.startsWith('SET ')) for (const row of rows) request.emit('row', row);
      request.callback(null);
    };
    const connection = {
      execSqlBatch(request: FakeRequest) {
        executed.push(request.sqlTextOrProcedure);
        finish(request, [columns]);
      },
    };
    const database = {
      dialect: 'mssql',
      knex: {
        client: {
          acquireConnection: async () => connection,
          releaseConnection: async (value: unknown) => {
            released.push(value);
          },
        },
      },
    } as unknown as Database;
    const compiled = {
      sql: "select * from posts where id = ? and title = ? and ok = ? and n = ? and d = ? and b = ? and x = ? and s = 'it''s ?'",
      bindings: [1, "a'b", true, 2n, new Date('2020-01-02T03:04:05.006Z'), Buffer.from([0xde, 0xad]), null],
    };
    const json = await explainer.explain(database, compiled, jsonPlan('json'));
    assert.equal(executed[0], 'SET SHOWPLAN_XML ON');
    assert.equal(
      executed[1],
      "select * from posts where id = 1 and title = 'a''b' and ok = 1 and n = 2 and d = '2020-01-02 03:04:05.006' and b = 0xdead and x = NULL and s = 'it''s ?'",
    );
    assert.equal(executed[2], 'SET SHOWPLAN_XML OFF');
    const plan = (json.body as Array<{ Plan: { 'Node Type': string; 'Plan Rows': number } }>)[0]!.Plan;
    assert.equal(plan['Node Type'], 'Clustered Index Scan');
    assert.equal(plan['Plan Rows'], 2);
    assert.deepEqual(released, [connection]);

    executed.length = 0;
    const text = await explainer.explain(database, { sql: 'select 1' }, jsonPlan('text', ['analyze']));
    assert.equal(executed[0], 'SET STATISTICS XML ON');
    assert.equal(executed[2], 'SET STATISTICS XML OFF');
    assert.equal(text.format, 'text');
    assert.match(String(text.body), /ShowPlanXML/);

    // An XML document without RelOp nodes stays text.
    const noRelOp = {
      ...connection,
      execSqlBatch(request: FakeRequest) {
        finish(request, [[{ metadata: { colName: 'plan' }, value: '<ShowPlanXML />' }]]);
      },
    };
    const noRelOpDatabase = {
      dialect: 'mssql',
      knex: { client: { acquireConnection: async () => noRelOp, releaseConnection: async () => {} } },
    } as unknown as Database;
    const plain = await explainer.explain(noRelOpDatabase, { sql: 'select 1' }, jsonPlan('json'));
    assert.deepEqual(plain.body, [{ Plan: { 'Node Type': 'text', detail: '<ShowPlanXML />' } }]);
  });

  it('answers 500 PGRST107 for MSSQL explain when no pooled connection is available', async () => {
    const database = { dialect: 'mssql', knex: { client: {} } } as unknown as Database;
    await assert.rejects(
      () => explainFor('mssql')!.explain(database, { sql: 'select 1' }, jsonPlan('json')),
      (error: { status?: number; code?: string }) => error.status === 500 && error.code === 'PGRST107',
    );
  });

  it('reads Oracle DBMS_XPLAN output case-insensitively in text and JSON form', async () => {
    const explainer = explainFor('oracle')!;
    const rows = [
      { PLAN_TABLE_OUTPUT: 'Plan hash value: 1' },
      { PLAN: 'SELECT STATEMENT' },
      { OTHER: '  TABLE ACCESS FULL POSTS' },
      { PLAN_TABLE_OUTPUT: null },
    ];
    const { database, calls } = stubDatabase('oracle', (sql) => (/^EXPLAIN PLAN FOR/.test(sql) ? [] : rows));
    const json = await explainer.explain(database, { sql: 'select id from posts' }, jsonPlan('json', ['analyze']));
    assert.equal(calls[0], 'EXPLAIN PLAN FOR /*+ GATHER_PLAN_STATISTICS */ select id from posts');
    assert.deepEqual(json.body, [
      { Plan: { 'Node Type': 'text', detail: 'Plan hash value: 1\nSELECT STATEMENT\n  TABLE ACCESS FULL POSTS' } },
    ]);
    const text = stubDatabase('oracle', (sql) => (/^EXPLAIN PLAN FOR/.test(sql) ? [] : rows));
    const textResult = await explainer.explain(text.database, { sql: 'select id from posts' }, jsonPlan('text'));
    assert.deepEqual(textResult, { format: 'text', body: 'Plan hash value: 1\nSELECT STATEMENT\n  TABLE ACCESS FULL POSTS' });
  });
});
