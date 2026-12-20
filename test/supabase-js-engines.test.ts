/**
 * Scenario suite for the official `@supabase/supabase-js` client against
 * anygrest serving real databases: PostgreSQL, MySQL, SQL Server and Oracle.
 *
 * The fixture is the PostgREST spec suite's (`test/postgrest-spec`), loaded in
 * each engine's container (see `test/postgrest-spec/docker-compose.yml`), so
 * the same rows and relationships exist everywhere:
 *
 *   clients   1 Microsoft, 2 Apple
 *   projects  1 Windows 7 (client 1), 2 Windows 10 (client 1),
 *             3 IOS (client 2), 4 OSX (client 2), 5 Orphan (client null)
 *   tasks     1..8 — two per project (Design/Code w7, w10, IOS, OSX)
 *
 * A server is started in-process per engine (`serve` + `anygrest.fetch`, with
 * `pathPrefix: ['rest/v1']` so `createClient(url, key)` works as it does
 * against Supabase). The anon key is a JWT signed for the fixture's
 * `postgrest_test_anonymous` role, the same shape Supabase hands out.
 *
 * The engines are only exercised when their database is reachable; without
 * Docker the suite reports them skipped, so `npm test` stays self-contained.
 * The URLs can be overridden with `ANYGREST_SUPABASE_{PG,MYSQL,MSSQL,ORACLE}_URL`.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { serve } from '../src/server-node.ts';
import { createClient, type PostgrestError, type SupabaseClient } from '@supabase/supabase-js';
import { createAnygrest, type Anygrest } from '../src/app.ts';
import { clientFromUrl, connectDatabase, type Database as DatabaseClient } from '../src/db/knex.ts';

const JWT_SECRET = 'reallyreallyreallyreallyverysafe';
const ANON_ROLE = 'postgrest_test_anonymous';

type EngineName = 'postgres' | 'mysql' | 'mssql' | 'oracle';

interface Engine {
  name: EngineName;
  label: string;
  env: string;
  url: string;
  schema: string;
}

/** The spec fixture as `test/postgrest-spec/docker-compose.yml` exposes it. */
const ENGINES: Engine[] = [
  {
    name: 'postgres',
    label: 'PostgreSQL',
    env: 'ANYGREST_SUPABASE_PG_URL',
    url: 'postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:5432/app',
    schema: 'test',
  },
  {
    name: 'mysql',
    label: 'MySQL',
    env: 'ANYGREST_SUPABASE_MYSQL_URL',
    url: 'mysql://root:root@127.0.0.1:53306/upstream',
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

/** The typed client schema: the fixture tables this suite drives. */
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

type Schema = {
  [schema: string]: { Tables: Tables; Views: Record<string, never>; Functions: Record<string, { Args: Record<string, unknown>; Returns: unknown }> };
};

const SCHEMA = 'public' as const;

interface Live {
  engine: Engine;
  database: DatabaseClient;
  anygrest: Anygrest;
  server: ReturnType<typeof serve>;
  port: number;
  client: SupabaseClient<Schema>;
}

/** Resolves the engine URL (env override or default) and connects, or `null`. */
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
  // `db: { schema }` makes the client send `Accept-Profile`/`Content-Profile`
  // for the schema anygrest serves (PostgREST's `db-schemas`), the way a
  // Supabase project exposes `public`.
  const client = createClient<Schema>(`http://127.0.0.1:${port}`, anonKey(), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: engine.schema as typeof SCHEMA },
  });
  return { engine, database, anygrest, server, port, client };
}

/** Narrows a `{ data, error }` response, failing with the PostgREST error when set. */
function expectOk<T>(response: { data: T; error: PostgrestError | null }): T {
  assert.equal(response.error, null, JSON.stringify(response.error));
  return response.data;
}

/** Ids above the fixture's own rows; every write test cleans them up. */
const ROW = 990;

// The engines are connected before the suites are registered, so the `skip`
// reasons `describe` takes are known when `describe` runs (it runs at
// registration, before any `before` hook would).
const lives: Live[] = [];
for (const engine of ENGINES) {
  const database = await connect(engine);
  if (database !== null) lives.push(await start(engine, database));
}

after(async () => {
  for (const live of lives) {
    await live.anygrest.close();
    await new Promise<void>((resolve) => live.server.close(() => resolve()));
  }
});

if (lives.length === 0) {
  describe('@supabase/supabase-js against anygrest on real engines', () => {
    it('skipped: start the spec containers (test/postgrest-spec/docker-compose.yml)', () => {});
  });
}

for (const engine of ENGINES) {
  const live = lives.find((candidate) => candidate.engine.name === engine.name);
  describe(engine.label, { skip: live === undefined ? `${engine.env} unreachable` : false }, () => {
    if (live === undefined) return;
    const db: SupabaseClient<Schema> = live.client;

    describe('select', () => {
      it('selects named columns', async () => {
        const rows = expectOk(await db.from('projects').select('id,name').order('id').limit(2));
        assert.deepEqual(rows, [
          { id: 1, name: 'Windows 7' },
          { id: 2, name: 'Windows 10' },
        ]);
      });

      it('selects *', async () => {
        const rows = expectOk(await db.from('clients').select('*').order('id'));
        assert.deepEqual(rows, [
          { id: 1, name: 'Microsoft' },
          { id: 2, name: 'Apple' },
        ]);
      });

      it('aliases a column', async () => {
        const rows = expectOk(await db.from('clients').select('id,label:name').order('id').limit(1));
        assert.deepEqual(rows, [{ id: 1, label: 'Microsoft' }]);
      });
    });

    describe('embeds', () => {
      it('embeds a to-one relation (project → client)', async () => {
        const row = expectOk(await db.from('projects').select('id,name,clients(name)').eq('id', 1).single());
        assert.deepEqual(row, { id: 1, name: 'Windows 7', clients: { name: 'Microsoft' } });
      });

      it('embeds a to-many relation (client → projects)', async () => {
        const rows = expectOk(await db.from('clients').select('id,projects(id,name)').order('id'));
        assert.deepEqual(rows, [
          { id: 1, projects: [{ id: 1, name: 'Windows 7' }, { id: 2, name: 'Windows 10' }] },
          { id: 2, projects: [{ id: 3, name: 'IOS' }, { id: 4, name: 'OSX' }] },
        ]);
      });

      it('embeds nested relations (client → projects → tasks)', async () => {
        const row = expectOk(await db.from('clients').select('id,projects(id,tasks(id))').eq('id', 1).single());
        assert.deepEqual(row, {
          id: 1,
          projects: [
            { id: 1, tasks: [{ id: 1 }, { id: 2 }] },
            { id: 2, tasks: [{ id: 3 }, { id: 4 }] },
          ],
        });
      });

      it('filters on an embedded relation (!inner join)', async () => {
        const rows = expectOk(
          await db.from('projects').select('id,clients!inner(name)').eq('clients.name', 'Apple').order('id'),
        );
        assert.deepEqual(rows, [
          { id: 3, clients: { name: 'Apple' } },
          { id: 4, clients: { name: 'Apple' } },
        ]);
      });

      it('orders and limits the embedded rows', async () => {
        const row = expectOk(
          await db
            .from('projects')
            .select('id,tasks(name)')
            .eq('id', 1)
            .order('name', { referencedTable: 'tasks', ascending: false })
            .limit(1, { referencedTable: 'tasks' })
            .single(),
        );
        assert.deepEqual(row, { id: 1, tasks: [{ name: 'Design w7' }] });
      });

      it('counts an embedded relation', async () => {
        const rows = expectOk(await db.from('projects').select('id,tasks(count)').eq('id', 1));
        assert.deepEqual(rows, [{ id: 1, tasks: [{ count: 2 }] }]);
      });
    });

    describe('filters', () => {
      const ids = async (query: PromiseLike<{ data: unknown; error: PostgrestError | null }>): Promise<number[]> => {
        const rows = expectOk((await query) as { data: { id: number }[]; error: PostgrestError | null });
        return rows.map((row) => row.id);
      };

      it('eq / neq / gt / gte / lt / lte', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').eq('id', 1)), [1]);
        assert.deepEqual(await ids(db.from('projects').select('id').neq('id', 1).order('id')), [2, 3, 4, 5]);
        assert.deepEqual(await ids(db.from('projects').select('id').gt('id', 3).order('id')), [4, 5]);
        assert.deepEqual(await ids(db.from('projects').select('id').gte('id', 3).order('id')), [3, 4, 5]);
        assert.deepEqual(await ids(db.from('projects').select('id').lt('id', 3).order('id')), [1, 2]);
        assert.deepEqual(await ids(db.from('projects').select('id').lte('id', 2).order('id')), [1, 2]);
      });

      it('like / ilike', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').like('name', 'Windows%').order('id')), [1, 2]);
        assert.deepEqual(await ids(db.from('projects').select('id').ilike('name', 'windows%').order('id')), [1, 2]);
        assert.deepEqual(await ids(db.from('projects').select('id').like('name', 'windows%').order('id')), []);
      });

      it('likeAnyOf / likeAllOf / ilikeAnyOf / ilikeAllOf', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').likeAnyOf('name', ['Windows%', 'IOS']).order('id')), [1, 2, 3]);
        assert.deepEqual(await ids(db.from('projects').select('id').likeAllOf('name', ['*w*', '*7']).order('id')), [1]);
        assert.deepEqual(await ids(db.from('projects').select('id').ilikeAnyOf('name', ['windows%', 'ios']).order('id')), [1, 2, 3]);
        assert.deepEqual(await ids(db.from('projects').select('id').ilikeAllOf('name', ['*os*', '*x']).order('id')), [4]);
      });

      it('is null / is not null', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').is('client_id', null).order('id')), [5]);
        assert.deepEqual(await ids(db.from('projects').select('id').not('client_id', 'is', null).order('id')), [1, 2, 3, 4]);
      });

      it('in', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').in('id', [2, 4]).order('id')), [2, 4]);
      });

      it('not', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').not('id', 'in', '(1,2,3)').order('id')), [4, 5]);
      });

      it('or', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').or('name.eq.Windows 7,name.eq.IOS').order('id')), [1, 3]);
      });

      it('filter', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').filter('id', 'in', '(1,3)').order('id')), [1, 3]);
      });

      it('match', async () => {
        assert.deepEqual(await ids(db.from('projects').select('id').match({ id: 2, name: 'Windows 10' })), [2]);
        assert.deepEqual(await ids(db.from('projects').select('id').match({ id: 2, name: 'Nope' })), []);
      });
    });

    describe('ordering and paging', () => {
      it('orders ascending and descending', async () => {
        const asc = expectOk(await db.from('clients').select('id').order('id'));
        assert.deepEqual(asc, [{ id: 1 }, { id: 2 }]);
        const desc = expectOk(await db.from('clients').select('id').order('id', { ascending: false }));
        assert.deepEqual(desc, [{ id: 2 }, { id: 1 }]);
      });

      it('orders with nulls first / last', async () => {
        const first = expectOk(await db.from('projects').select('id').order('client_id', { nullsFirst: true }).limit(3));
        assert.deepEqual(first, [{ id: 5 }, { id: 1 }, { id: 2 }]);
        const last = expectOk(await db.from('projects').select('id').order('client_id', { nullsFirst: false }).limit(3));
        assert.deepEqual(last, [{ id: 1 }, { id: 2 }, { id: 3 }]);
      });

      it('orders by a second column', async () => {
        const rows = expectOk(await db.from('tasks').select('id,project_id').order('project_id').order('id', { ascending: false }).limit(2));
        assert.deepEqual(rows, [{ id: 2, project_id: 1 }, { id: 1, project_id: 1 }]);
      });

      it('limits', async () => {
        const rows = expectOk(await db.from('projects').select('id').order('id').limit(2));
        assert.deepEqual(rows, [{ id: 1 }, { id: 2 }]);
      });

      it('ranges (inclusive 0-based offset/length)', async () => {
        const rows = expectOk(await db.from('projects').select('id').order('id').range(1, 3));
        assert.deepEqual(rows, [{ id: 2 }, { id: 3 }, { id: 4 }]);
      });
    });

    describe('single', () => {
      it('single on one row', async () => {
        const row = expectOk(await db.from('projects').select('id,name').eq('id', 1).single());
        assert.deepEqual(row, { id: 1, name: 'Windows 7' });
      });

      it('single on no rows is PGRST116 (406)', async () => {
        const { data, error, status } = await db.from('projects').select('id').eq('id', 9999).single();
        assert.equal(data, null);
        assert.equal(status, 406);
        assert.equal(error?.code, 'PGRST116');
      });

      it('single on several rows is PGRST116 (406)', async () => {
        const { data, error, status } = await db.from('projects').select('id').single();
        assert.equal(data, null);
        assert.equal(status, 406);
        assert.equal(error?.code, 'PGRST116');
      });

      it('maybeSingle returns null for no row', async () => {
        const { data, error } = await db.from('projects').select('id').eq('id', 9999).maybeSingle();
        assert.equal(error, null);
        assert.equal(data, null);
      });

      it('maybeSingle returns the row for one row', async () => {
        const { data, error } = await db.from('projects').select('id').eq('id', 2).maybeSingle();
        assert.equal(error, null);
        assert.deepEqual(data, { id: 2 });
      });
    });

    describe('count and head', () => {
      it('reports an exact count on select', async () => {
        const { data, count, error, status } = await db.from('projects').select('id', { count: 'exact' });
        assert.equal(error, null);
        assert.equal(status, 200);
        assert.equal(count, 5);
        assert.equal(data?.length, 5);
      });

      it('reports the count with head: true and no body', async () => {
        const { data, count, error, status } = await db.from('projects').select('id', { head: true, count: 'exact' });
        assert.equal(error, null);
        assert.equal(status, 200);
        assert.equal(count, 5);
        assert.equal(data, null);
      });

      it('reports a count with a filter', async () => {
        const { count, error } = await db.from('projects').select('id', { count: 'exact' }).eq('client_id', 1);
        assert.equal(error, null);
        assert.equal(count, 2);
      });
    });

    describe('formats', () => {
      it('csv()', async () => {
        const { data, error } = await db.from('projects').select('id,name').eq('id', 1).csv();
        assert.equal(error, null);
        assert.equal(data, 'id,name\n1,Windows 7');
      });
    });

    describe('writes', () => {
      it('inserts one row and returns it with .select()', async () => {
        const { data, error, status } = await db
          .from('projects')
          .insert({ id: ROW, name: 'From supabase-js', client_id: 1 })
          .select('id,name,client_id');
        assert.equal(error, null);
        assert.equal(status, 201);
        assert.deepEqual(data, [{ id: ROW, name: 'From supabase-js', client_id: 1 }]);
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('inserts several rows at once', async () => {
        const { data, error } = await db
          .from('projects')
          .insert([
            { id: ROW, name: 'Batch 1', client_id: 1 },
            { id: ROW + 1, name: 'Batch 2', client_id: 1 },
          ])
          .select('id,name')
          .order('id');
        assert.equal(error, null);
        assert.deepEqual(data, [
          { id: ROW, name: 'Batch 1' },
          { id: ROW + 1, name: 'Batch 2' },
        ]);
        expectOk(await db.from('projects').delete().in('id', [ROW, ROW + 1]));
      });

      it('inserts without .select() and returns no representation', async () => {
        const { data, error, status } = await db
          .from('projects')
          .insert({ id: ROW, name: 'Silent', client_id: 1 });
        assert.equal(error, null);
        assert.equal(status, 201);
        assert.equal(data, null);
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('reports the count of an insert with { count: "exact" }', async () => {
        const { data, count, error } = await db
          .from('projects')
          .insert({ id: ROW, name: 'Counted', client_id: 1 }, { count: 'exact' })
          .select('id');
        assert.equal(error, null);
        assert.equal(count, 1);
        assert.equal(data?.length, 1);
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('updates matching rows and returns the representation', async () => {
        expectOk(await db.from('projects').insert({ id: ROW, name: 'Before', client_id: 1 }));
        const updated = expectOk(
          await db.from('projects').update({ name: 'After' }).eq('id', ROW).select('id,name'),
        );
        assert.deepEqual(updated, [{ id: ROW, name: 'After' }]);
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('updates without .select() as 204 and reports count', async () => {
        expectOk(await db.from('projects').insert({ id: ROW, name: 'Before', client_id: 1 }));
        const { data, error, status, count } = await db
          .from('projects')
          .update({ name: 'After' }, { count: 'exact' })
          .eq('id', ROW);
        assert.equal(error, null);
        assert.equal(status, 204);
        assert.equal(data, null);
        assert.equal(count, 1);
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('upserts with onConflict (merge-duplicates)', async () => {
        expectOk(await db.from('projects').insert({ id: ROW, name: 'Original', client_id: 1 }));
        const merged = expectOk(
          await db
            .from('projects')
            .upsert({ id: ROW, name: 'Merged', client_id: 1 }, { onConflict: 'id' })
            .select('id,name'),
        );
        assert.deepEqual(merged, [{ id: ROW, name: 'Merged' }]);
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('upserts with ignoreDuplicates', async () => {
        expectOk(await db.from('projects').insert({ id: ROW, name: 'Original', client_id: 1 }));
        const ignored = await db
          .from('projects')
          .upsert({ id: ROW, name: 'Ignored', client_id: 1 }, { onConflict: 'id', ignoreDuplicates: true })
          .select('id,name');
        assert.equal(ignored.error, null);
        assert.deepEqual(ignored.data ?? [], []);
        const stored = expectOk(await db.from('projects').select('name').eq('id', ROW).single());
        assert.deepEqual(stored, { name: 'Original' });
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('upserts a new row (merge-duplicates inserts it)', async () => {
        const { data, error } = await db
          .from('projects')
          .upsert({ id: ROW, name: 'Fresh', client_id: 1 }, { onConflict: 'id' })
          .select('id,name');
        assert.equal(error, null);
        assert.deepEqual(data, [{ id: ROW, name: 'Fresh' }]);
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('deletes matching rows and returns them with .select()', async () => {
        expectOk(await db.from('projects').insert({ id: ROW, name: 'Doomed', client_id: 1 }));
        const deleted = expectOk(await db.from('projects').delete().eq('id', ROW).select('id'));
        assert.deepEqual(deleted, [{ id: ROW }]);
        const remaining = expectOk(await db.from('projects').select('id').eq('id', ROW));
        assert.deepEqual(remaining, []);
      });

      it('reports the count of a delete with { count: "exact" }', async () => {
        expectOk(await db.from('projects').insert({ id: ROW, name: 'Doomed', client_id: 1 }));
        const { data, count, error, status } = await db.from('projects').delete({ count: 'exact' }).eq('id', ROW);
        assert.equal(error, null);
        assert.equal(status, 204);
        assert.equal(data, null);
        assert.equal(count, 1);
      });
    });

    describe('errors', () => {
      it('surfaces PGRST205 for an unknown table (404)', async () => {
        const { data, error, status } = await db.from('missing_table' as never).select('*');
        assert.equal(data, null);
        assert.equal(status, 404);
        assert.equal(error?.code, 'PGRST205');
      });

      it('surfaces an unknown select column as 42703 (400)', async () => {
        const { data, error, status } = await db.from('projects').select('id,missing_col' as never);
        assert.equal(data, null);
        assert.equal(status, 400);
        assert.equal(error?.code, '42703');
      });

      it('surfaces PGRST204 for a column the insert body names and the table lacks (400)', async () => {
        const { data, error, status } = await db
          .from('projects')
          .insert({ id: ROW, name: 'x', client_id: 1, missing_col: 1 } as never);
        assert.equal(data, null);
        assert.equal(status, 400);
        assert.equal(error?.code, 'PGRST204');
      });

      it('surfaces a constraint violation (409) on a duplicate key', async () => {
        const { data, error, status } = await db
          .from('projects')
          .insert({ id: 1, name: 'Duplicate', client_id: 1 });
        assert.equal(data, null);
        assert.equal(status, 409);
        assert.ok(error);
        assert.equal(error.code, '23505');
      });

      it('surfaces a not-null violation (400) on an insert', async () => {
        const { data, error, status } = await db
          .from('projects')
          .insert({ id: ROW, name: null as never, client_id: 1 });
        assert.equal(data, null);
        assert.equal(status, 400);
        assert.equal(error?.code, '23502');
        expectOk(await db.from('projects').delete().eq('id', ROW));
      });

      it('throwOnError() rejects with a PostgrestError', async () => {
        const query = db.from('projects').insert({ id: 1, name: 'Duplicate', client_id: 1 }).throwOnError();
        await assert.rejects(async () => await query, (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.name, 'PostgrestError');
          assert.equal((error as PostgrestError).code, '23505');
          return true;
        });
      });
    });

    describe('rpc', () => {
      it('reports PGRST202 for a function the schema cache does not know (404)', async () => {
        const { data, error, status } = await db.rpc('definitely_missing' as never);
        assert.equal(data, null);
        assert.equal(status, 404);
        assert.equal(error?.code, 'PGRST202');
      });

      it('calls a scalar function the fixture defines (PostgreSQL)', { skip: engine.name === 'postgres' ? false : 'the fixture routines exist on PostgreSQL only' }, async () => {
        const { data, error } = await db.rpc('add_them' as never, { a: 1, b: 2 } as never);
        assert.equal(error, null);
        assert.equal(data, 3);
      });
    });

    describe('schema profile', () => {
      it('serves the schema named by the client', async () => {
        const rows = expectOk(await db.from('clients').select('id').order('id'));
        assert.deepEqual(rows, [{ id: 1 }, { id: 2 }]);
      });

      it('rejects an unknown profile with PGRST106 (406)', async () => {
        const response = await fetch(`http://127.0.0.1:${live.port}/rest/v1/clients?select=id`, {
          headers: { 'accept-profile': 'definitely_not_a_schema' },
        });
        assert.equal(response.status, 406);
        const body = (await response.json()) as { code: string };
        assert.equal(body.code, 'PGRST106');
      });
    });
  });
}

