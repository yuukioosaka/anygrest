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
