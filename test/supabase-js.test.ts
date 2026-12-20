/**
 * Smoke test ("疎通試験") for the official Supabase client: `supabase.from()`,
 * `.select()` with embeds, filters, `.single()`, writes, and `.rpc()` are
 * driven against a real anygrest HTTP server (in-memory SQLite + demo seed), so
 * the scenario proves that unmodified `@supabase/supabase-js` code works.
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { serve } from '@hono/node-server';
import { createClient, type PostgrestError, type SupabaseClient } from '@supabase/supabase-js';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import type { Database as DbHandle } from '../src/db/knex.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { mountAt } from '../examples/_shared/mount.ts';

// `createClient` mounts its REST client at `<url>/rest/v1` (Supabase's gateway
// path). PostgREST itself serves `/posts`, so the Supabase-style path is
// stripped before anygrest sees the request, exactly like a Supabase proxy.
const MOUNT = '/rest/v1';

const ANON_KEY = 'anygrest-smoke-anon-key';

// `createClient` always builds the Realtime client, which needs a global
// WebSocket. That exists from Node 22 on; on Node 20 construction throws
// before any PostgREST call is made. This suite never opens a channel, so a
// never-connecting stand-in is enough to keep the client constructible.
class InertWebSocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly readyState = 3;
  readonly protocol = '';
  readonly url: string;
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(address: string | URL) {
    this.url = String(address);
    throw new Error('Realtime is not part of this suite');
  }

  close(): void {}
  send(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

type Tables = {
  users: {
    Row: { id: number; name: string; email: string; bio: string | null; created_at: string };
    Insert: { id?: number; name: string; email: string; bio?: string | null; created_at?: string };
    Update: { id?: number; name?: string; email?: string; bio?: string | null; created_at?: string };
    Relationships: [];
  };
  posts: {
    Row: {
      id: number;
      user_id: number;
      title: string;
      body: string | null;
      published: number;
      created_at: string;
    };
    Insert: { id?: number; user_id: number; title: string; body?: string | null; published?: number; created_at?: string };
    Update: { id?: number; user_id?: number; title?: string; body?: string | null; published?: number; created_at?: string };
    Relationships: [
      {
        foreignKeyName: string;
        columns: string[];
        isOneToOne: boolean;
        referencedRelation: 'users';
        referencedColumns: string[];
      },
    ];
  };
  comments: {
    Row: { id: number; post_id: number; author_name: string; body: string; created_at: string };
    Insert: { id?: number; post_id: number; author_name: string; body: string; created_at?: string };
    Update: { id?: number; post_id?: number; author_name?: string; body?: string; created_at?: string };
    Relationships: [
      {
        foreignKeyName: string;
        columns: string[];
        isOneToOne: boolean;
        referencedRelation: 'posts';
        referencedColumns: string[];
      },
    ];
  };
};

// The schema must be a type alias, not an interface: postgrest-js resolves
// table/relationship shapes with a type-level AST that only sees object types,
// and an interface silently degrades every table to `never`.
type Schema = { public: { Tables: Tables; Views: Record<string, never>; Functions: Record<string, never> } };

let database: DbHandle;
let anygrest: Anygrest;
let server: ReturnType<typeof serve>;
let client: SupabaseClient<Schema>;
let boundPort = 0;

const port = (): number => boundPort;

before(async () => {
  database = { knex: createSqliteKnex(), dialect: 'sqlite' };
  await seedDemo(database.knex);
  anygrest = await createAnygrest(database, { maxRows: 100, clientErrorVerbosity: 'verbose', openapi: true });

  const fetch = mountAt(anygrest.app.fetch, { prefix: MOUNT });
  const bound = await new Promise<number>((resolve, reject) => {
    server = serve({ fetch, port: 0 }, (info) => resolve(info.port));
    server.once('error', reject);
  });
  boundPort = (server.address() as AddressInfo).port;
  assert.equal(boundPort, bound);
  assert.ok(boundPort > 0);

  client = createClient<Schema>(`http://127.0.0.1:${boundPort}`, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    realtime: { transport: InertWebSocket },
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  await anygrest?.close();
});

/** Narrows a `{ data, error }` response, failing with the PostgREST error when set. */
function expectOk<T>(response: { data: T; error: PostgrestError | null }): T {
  assert.equal(response.error, null, JSON.stringify(response.error));
  return response.data;
}

describe('@supabase/supabase-js against anygrest (SQLite)', () => {
  it('selects columns: data populated, error null', async () => {
    const { data, error, status, count } = await client.from('posts').select('id,title');
    assert.equal(error, null);
    assert.equal(status, 200);
    assert.equal(count, null);
    assert.deepEqual(data, [
      { id: 1, title: 'Intro to PostgREST' },
      { id: 2, title: 'Notes on SQL' },
      { id: 3, title: 'On Computable Numbers' },
    ]);
  });

  it('embeds a to-one relation (posts → users)', async () => {
    const data = expectOk(
      await client.from('posts').select('id,title,users(name,email)').eq('id', 1).single(),
    );
    assert.deepEqual(data, {
      id: 1,
      title: 'Intro to PostgREST',
      users: { name: 'Ada Lovelace', email: 'ada@example.com' },
    });
  });

  it('embeds a to-many relation (posts → comments)', async () => {
    const rows = expectOk(
      await client.from('posts').select('id,comments(body)').in('id', [1, 3]).order('id'),
    );
    assert.deepEqual(rows, [
      { id: 1, comments: [{ body: 'Great read!' }, { body: 'Very useful.' }] },
      { id: 3, comments: [{ body: 'Fascinating.' }] },
    ]);
  });

  it('filters with eq / in / order / limit', async () => {
    const first = expectOk(await client.from('users').select('id,name').eq('id', 2).single());
    assert.deepEqual(first, { id: 2, name: 'Alan Turing' });

    const inList = expectOk(
      await client.from('users').select('id,name').in('id', [1, 3]).order('id', { ascending: false }),
    );
    assert.deepEqual(inList, [
      { id: 3, name: 'Grace Hopper' },
      { id: 1, name: 'Ada Lovelace' },
    ]);

    const limited = expectOk(await client.from('posts').select('id').order('id').limit(2));
    assert.deepEqual(limited, [{ id: 1 }, { id: 2 }]);
  });

  it('reports the exact count header via { count: "exact" }', async () => {
    const { data, count, error } = await client
      .from('posts')
      .select('*', { count: 'exact' })
      .eq('published', 1);
    assert.equal(error, null);
    assert.equal(count, 2);
    assert.equal(data?.length, 2);
  });

  it('surfaces the PostgREST error for .single() with no rows (PGRST116)', async () => {
    const { data, error, status } = await client.from('posts').select('id').eq('id', 9999).single();
    assert.equal(data, null);
    assert.ok(error);
    assert.equal(status, 406);
    assert.equal(error.code, 'PGRST116');
    assert.equal(error.message, 'Cannot coerce the result to a single JSON object');
    assert.equal(error.details, 'The result contains 0 rows');
    // 406s are passed through verbatim, so a JSON `null` hint stays `null`
    // (postgrest-js only defaults a missing `hint` to "").
    assert.equal(error.hint, null);
  });

  it('resolves .maybeSingle() to null instead of failing', async () => {
    const { data, error } = await client.from('posts').select('id').eq('id', 9999).maybeSingle();
    assert.equal(error, null);
    assert.equal(data, null);
  });

  it('inserts a row and returns it with .select()', async () => {
    const { data, error, status } = await client
      .from('posts')
      .insert({ user_id: 3, title: 'From the Supabase client', body: 'inserted', published: 1 })
      .select('id,title,user_id,published');
    assert.equal(error, null);
    assert.equal(status, 201);
    assert.deepEqual(data, [{ id: 4, title: 'From the Supabase client', user_id: 3, published: 1 }]);

    // `.eq('id', 4)` does not prove the row exists to the type system, so the
    // client's `.single()` result is `T | null`.
    const stored = expectOk(await client.from('posts').select('title').eq('id', 4).single());
    assert.equal(stored?.title, 'From the Supabase client');
  });

  it('inserts without .select() and returns no representation', async () => {
    const { data, error } = await client
      .from('comments')
      .insert({ post_id: 2, author_name: 'Tester', body: 'No representation' });
    assert.equal(error, null);
    assert.equal(data, null);
  });

  it('updates a row and returns only the selected columns', async () => {
    const updated = expectOk(
      await client.from('posts').update({ title: 'Notes on SQL (revised)' }).eq('id', 2).select('id,title'),
    );
    // `select` restricts the PATCH representation, like PostgREST.
    assert.deepEqual(updated, [{ id: 2, title: 'Notes on SQL (revised)' }]);
  });

  it('returns the whole row when a PATCH selects everything', async () => {
    const updated = expectOk(await client.from('users').update({ bio: 'Analytical Engine' }).eq('id', 1).select('*'));
    assert.equal(updated?.length, 1);
    // `*` keeps every column (including the ones the patch did not name).
    assert.deepEqual(Object.keys(updated?.[0] ?? {}).sort(), ['bio', 'created_at', 'email', 'id', 'name']);
    assert.equal(updated?.[0]?.bio, 'Analytical Engine');
    assert.equal(updated?.[0]?.email, 'ada@example.com');
  });

  it('upserts with onConflict (merge-duplicates)', async () => {
    const upserted = expectOk(
      await client
        .from('users')
        .upsert({ id: 3, name: 'Grace Hopper', email: 'grace@example.com', bio: 'COBOL' }, { onConflict: 'id' })
        .select('id,bio'),
    );
    assert.deepEqual(upserted, [{ id: 3, bio: 'COBOL' }]);
  });

  it('deletes a row', async () => {
    const deleted = expectOk(await client.from('comments').delete().eq('id', 4).select('id'));
    assert.deepEqual(deleted, [{ id: 4 }]);

    const remaining = expectOk(await client.from('comments').select('id').eq('id', 4));
    assert.deepEqual(remaining, []);
  });

  it('returns PostgREST-shaped errors for real database failures', async () => {
    const duplicate = await client
      .from('users')
      .insert({ name: 'Clone', email: 'ada@example.com' });
    assert.equal(duplicate.data, null);
    assert.ok(duplicate.error);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.error.code, '23505');
    assert.equal(duplicate.error.message, 'duplicate key value violates unique constraint');
    // The driver's text (which knex prefixes with the rendered statement) is
    // never echoed: a recognised SQLSTATE answers with a fixed message and no
    // details, exactly like PostgREST (E3).
    assert.equal(duplicate.error.details, null);
    assert.equal(duplicate.error.hint, null);

    // `email` is NOT NULL; the generated-types cast keeps the value typed.
    const notNull = await client
      .from('users')
      .insert({ name: 'Nameless', email: null as unknown as string });
    assert.ok(notNull.error);
    assert.equal(notNull.status, 400);
    assert.equal(notNull.error.code, '23502');
    assert.equal(notNull.error.message, 'null value violates not-null constraint');
    assert.equal(notNull.error.details, null);

    const unknownTable = await client.from('missing_table').select('*');
    assert.equal(unknownTable.data, null);
    assert.ok(unknownTable.error);
    assert.equal(unknownTable.status, 404);
    assert.equal(unknownTable.error.code, 'PGRST205');
    assert.equal(
      unknownTable.error.message,
      "Could not find the table 'public.missing_table' in the schema cache",
    );
    assert.deepEqual(Object.keys(unknownTable.error).sort(), ['code', 'details', 'hint', 'message']);
  });

  it('reports mutation counts with { count: "exact" }', async () => {
    const inserted = await client
      .from('users')
      .insert({ name: 'Counted', email: 'counted@example.com' }, { count: 'exact' })
      .select('id');
    assert.equal(inserted.error, null);
    assert.equal(inserted.count, 1);
    assert.equal(inserted.data?.length, 1);

    const updated = await client.from('posts').update({ title: 'Counted' }, { count: 'exact' }).eq('id', 2);
    assert.equal(updated.error, null);
    assert.equal(updated.status, 204);
    assert.equal(updated.count, 1);

    // A user without posts: `posts.user_id` references `users`, and foreign
    // keys are enforced by the seed.
    const deleted = await client
      .from('users')
      .delete({ count: 'exact' })
      .eq('email', 'counted@example.com')
      .select('id');
    assert.equal(deleted.error, null);
    assert.equal(deleted.count, 1);
    assert.equal(deleted.data?.length, 1);

    // A bodiless insert is `201`; a bodiless update or delete is `204`. All
    // carry `Content-Range: */<count>`, which
    // postgrest-js parses into `count` exactly like PostgREST's.
    const silentInsert = await client
      .from('users')
      .insert({ name: 'Silent', email: 'silent@example.com' }, { count: 'exact' });
    assert.equal(silentInsert.error, null);
    assert.equal(silentInsert.status, 201);
    assert.equal(silentInsert.count, 1);

    const silentUpdate = await client.from('posts').update({ title: 'Counted twice' }, { count: 'exact' }).eq('id', 2);
    assert.equal(silentUpdate.error, null);
    assert.equal(silentUpdate.status, 204);
    assert.equal(silentUpdate.count, 1);

    const silentDelete = await client.from('users').delete({ count: 'exact' }).eq('email', 'silent@example.com');
    assert.equal(silentDelete.error, null);
    assert.equal(silentDelete.status, 204);
    assert.equal(silentDelete.count, 1);
  });

  it('translates thrown failures when using .throwOnError()', async () => {
    const query = client.from('users').insert({ name: 'Clone', email: 'alan@example.com' }).throwOnError();
    await assert.rejects(async () => await query, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'PostgrestError');
      assert.equal((error as PostgrestError).code, '23505');
      assert.equal((error as PostgrestError).hint, null);
      return true;
    });
  });

  it('serves only the schema named by `Accept-Profile`/`Content-Profile` (PGRST106)', async () => {
    // postgrest-js always rewrites the profile header from its own `db.schema`
    // (or defaults to `public`), so an unknown profile is checked at the wire.
    const unknownRead = await fetch(`http://127.0.0.1:${port()}${MOUNT}/users?select=id`, {
      headers: { 'accept-profile': 'definitely_not_a_schema' },
    });
    assert.equal(unknownRead.status, 406);
    assert.deepEqual(await unknownRead.json(), {
      code: 'PGRST106',
      details: null,
      hint: 'Only the following schemas are exposed: public',
      message: 'Invalid schema: definitely_not_a_schema',
    });

    const unknownWrite = await fetch(`http://127.0.0.1:${port()}${MOUNT}/users?id=eq.1`, {
      method: 'PATCH',
      body: JSON.stringify({ bio: 'x' }),
      headers: { 'content-type': 'application/json', 'content-profile': 'definitely_not_a_schema' },
    });
    assert.equal(unknownWrite.status, 406);
    assert.equal(((await unknownWrite.json()) as { code: string }).code, 'PGRST106');

    // The client sends `Accept-Profile: public` / `Content-Profile: public` by
    // default; `db: { schema: 'public' }` sends the same: behaviour unchanged.
    const schemaClient = createClient<Schema>(`http://127.0.0.1:${port()}`, ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      db: { schema: 'public' },
      realtime: { transport: InertWebSocket },
    });
    const read = expectOk(await schemaClient.from('users').select('id').eq('id', 1).single());
    assert.deepEqual(read, { id: 1 });
    const written = expectOk(
      await schemaClient.from('users').update({ bio: 'Compiler' }).eq('id', 3).select('id,bio'),
    );
    assert.deepEqual(written, [{ id: 3, bio: 'Compiler' }]);
  });

  it('serves the OpenAPI document at the server root', async () => {
    // `createClient` only talks to `/rest/v1/...`, which `mountAt` strips; the
    // document itself stays at `/`, so it is checked directly.
    const response = await fetch(`http://127.0.0.1:${port()}/`);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { swagger: string }).swagger, '2.0');
  });

  it('does not support .rpc() on SQLite (functions are a PostgreSQL-only feature)', async () => {
    // anygrest introspects /rpc functions only for PostgreSQL/CockroachDB/
    // Redshift (src/db/schema.ts), so every call fails with PGRST202 here. A
    // live `.rpc()` scenario needs the PostgreSQL container from
    // test/integration/live.test.ts.
    assert.equal(anygrest.schema.functionCandidates('add').length, 0);
    // The typed client has no function to call, so the request is checked at
    // the wire level: an unknown function is PostgREST's PGRST202.
    const response = await fetch(`http://127.0.0.1:${port()}/rest/v1/rpc/add`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: ANON_KEY },
      body: JSON.stringify({ a: 1, b: 2 }),
    });
    assert.equal(response.status, 404);
    assert.equal(((await response.json()) as { code: string }).code, 'PGRST202');
  });
});


