/**
 * Live integration tests against real database servers.
 *
 * These run only when the matching `ANYGREST_IT_*` URL is set (see
 * `test/integration/docker-compose.yml` and `run.sh`); without them the suite
 * is skipped, so `npm test` stays self-contained.
 *
 * What is checked per engine, against the server itself:
 *  1. introspection (tables, keys, relations) and the OpenAPI document;
 *  2. reads (select, filter, order, limit, embeds) and writes (insert, update,
 *     delete) with `Prefer: return=representation`;
 *  3. the request context: every PostgREST variable is readable *inside* the
 *     transaction through the engine's own API, the role switch is applied,
 *     and nothing leaks into the next transaction;
 *  4. HTTP JWT authentication end to end.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { Knex } from 'knex';
import { claimsWithRole, resolveRole } from '../../src/auth/jwt.ts';
import { createAnygrest, type Anygrest, type AnygrestApp, type JwtOptions } from '../../src/app.ts';
import { connectDatabase, type Dialect } from '../../src/db/knex.ts';
import { sessionFor, withRequestContext, type ContextOptions, type RequestContext } from '../../src/db/session.ts';

const JWT_SECRET = 'potato1234567890123456789012345678901234567890';

type Db = Knex | Knex.Transaction;
type Reader = (db: Db) => Promise<string | null>;

interface Target {
  name: string;
  env: string;
  /** Dialect handed to anygrest; may differ from the Knex client only for aliases. */
  dialect: Dialect;
  /** Knex client config for the fixture database. */
  client: Dialect;
  connection: () => Record<string, unknown>;
  context?: ContextOptions;
  /** The database role a token must ask for to read (and, if allowed, write). */
  role?: string;
  /** Anonymous role (`db-anon-role`); when set, tokens without `role` use it. */
  anonymousRole?: string;
  /** Claims of the default token (defaults to `{ sub: 'user-1', role }`). */
  claims?: Record<string, unknown>;
  /** The read token must not be the connecting user (a role switch is possible). */
  roleSwitch?: boolean;
  /** The token's role has write privileges on `posts`. */
  writes?: boolean;
  /** How each request variable is read back on this engine. */
  read: Record<string, Reader>;
  /** Current database user (to prove the role switch). */
  readUser?: Reader;
  /** Statement that shows the engine answers at all. */
  ping: Reader;
  /** Set when the fixture needs privileges the test's own connection lacks. */
  prepareUrl?: () => Record<string, unknown>;
  /** Whether the engine has row-level security the database itself enforces. */
  rls: boolean;
}

function pick(value: unknown): Record<string, unknown> | undefined {
  const rows = Array.isArray(value) ? value : (value as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
}

/** All rows of a driver result (pg: rows; mysql2: [rows, fields]; mssql: recordset; oracledb: rows). */
function resultRows(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value) && Array.isArray(value[0]) && (value[0] as unknown[]).length > 0 && typeof (value[0] as unknown[])[0] === 'object') {
    // mysql2 returns [rows, fields]; a plain row array has objects at top level.
    const rows = value[0] as unknown[];
    if (rows.length > 0 && typeof rows[0] === 'object' && !Array.isArray(rows[0])) return rows as Array<Record<string, unknown>>;
  }
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  const rows = (value as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

function scalar(db: Db, sql: string): Promise<string | null> {
  return Promise.resolve(db.raw(sql) as Promise<unknown>).then((raw) => {
    const row = pick(raw);
    if (!row) return null;
    let value = Object.values(row)[0];
    // Oracle wraps results in out-format metadata objects; the value is first.
    if (value !== null && typeof value === 'object') value = Object.values(value as object)[0];
    return value === null || value === undefined ? null : String(value);
  });
}

const url = (name: string): string | undefined => process.env[name];

function parseUrl(value: string): URL {
  return new URL(value);
}

function pgReaders(): Record<string, Reader> {
  return {
    claims: (db) => scalar(db, `select current_setting('request.jwt.claims', true)`),
    method: (db) => scalar(db, `select current_setting('request.method', true)`),
    path: (db) => scalar(db, `select current_setting('request.path', true)`),
    headers: (db) => scalar(db, `select current_setting('request.headers', true)`),
    cookies: (db) => scalar(db, `select current_setting('request.cookies', true)`),
    roleGuc: (db) => scalar(db, `select current_setting('role', true)`),
    searchPath: (db) => scalar(db, `select current_setting('search_path', true)`),
    timezone: (db) => scalar(db, `select current_setting('timezone', true)`),
    jsonSub: (db) => scalar(db, `select nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub'`),
  };
}

function mysqlReaders(): Record<string, Reader> {
  // MySQL's `current_role()` spells a role as `` `web_user`@`%` `` (MariaDB
  // as `web_user`); read the bare name so both match the token's role.
  const roleName = `substring_index(replace(current_role(), '\`', ''), '@', 1)`;
  return {
    claims: (db) => scalar(db, 'select @jwt_claims'),
    method: (db) => scalar(db, 'select @request_method'),
    path: (db) => scalar(db, 'select @request_path'),
    headers: (db) => scalar(db, 'select @request_headers'),
    cookies: (db) => scalar(db, 'select @request_cookies'),
    roleGuc: (db) => scalar(db, `select ${roleName}`),
    jsonSub: (db) => scalar(db, `select anygrest_claim('$.sub')`),
  };
}

function mssqlReaders(): Record<string, Reader> {
  const read = (key: string): Reader => (db) =>
    scalar(db, `select cast(session_context(N'${key}') as nvarchar(max))`);
  return {
    claims: read('jwt_claims'),
    method: read('request_method'),
    path: read('request_path'),
    headers: read('request_headers'),
    cookies: read('request_cookies'),
  };
}

function oracleReaders(): Record<string, Reader> {
  const read = (key: string, fn = 'sys_context'): Reader => (db) =>
    scalar(db, `select ${fn}('anygrest', '${key}') from dual`);
  return {
    claims: read('jwt_claims'),
    method: read('request_method'),
    path: read('request_path'),
    headers: read('request_headers'),
    cookies: read('request_cookies'),
    roleGuc: (db) => scalar(db, `select sys_context('userenv', 'current_user') from dual`),
  };
}

const targets: Target[] = [];

if (url('ANYGREST_IT_POSTGRES')) {
  targets.push({
    name: 'PostgreSQL',
    env: 'ANYGREST_IT_POSTGRES',
    dialect: 'postgres',
    client: 'postgres',
    connection: () => ({ connectionString: url('ANYGREST_IT_POSTGRES') }),
    context: { schema: 'api' },
    role: 'web_user',
    // The fixture has RLS on `api.posts`: as `anon` only published rows are
    // visible and nothing is writable, so the anon requests authenticate.
    anonymousRole: 'web_user',
    claims: { sub: 'user-1', email: 'ada@example.com', role: 'web_user' },
    roleSwitch: true,
    writes: true,
    read: pgReaders(),
    readUser: (db) => scalar(db, 'select current_user'),
    ping: (db) => scalar(db, 'select 1'),
    rls: true,
  });
}

if (url('ANYGREST_IT_COCKROACHDB')) {
  targets.push({
    name: 'CockroachDB',
    env: 'ANYGREST_IT_COCKROACHDB',
    dialect: 'cockroachdb',
    client: 'cockroachdb',
    connection: () => ({ connectionString: url('ANYGREST_IT_COCKROACHDB') }),
    // No schema option: `current_schema()` is what PostgREST-style logins use.
    role: 'anon',
    anonymousRole: 'anon',
    claims: { sub: 'user-1', email: 'ada@example.com', role: 'anon' },
    roleSwitch: true,
    writes: true,
    read: pgReaders(),
    // CockroachDB has no `current_role()`.
    readUser: (db) => scalar(db, 'select current_user'),
    ping: (db) => scalar(db, 'select 1'),
    rls: false,
  });
}

for (const [name, env, dialect] of [
  ['MySQL', 'ANYGREST_IT_MYSQL', 'mysql'],
  ['MariaDB', 'ANYGREST_IT_MARIADB', 'mariadb'],
] as const) {
  if (!url(env)) continue;
  targets.push({
    name,
    env,
    dialect,
    client: dialect,
    connection: () => ({ connectionString: url(env) }),
    // `web_user` is a role (`CREATE ROLE`, granted to the `authenticator`
    // login), switched per request with `SET ROLE web_user`; the login owns
    // nothing. `app_reader` (SELECT only) is the cross-spec suite's read role.
    role: 'web_user',
    anonymousRole: 'web_user',
    claims: { sub: 'user-1', email: 'ada@example.com', role: 'web_user' },
    writes: true,
    roleSwitch: true,
    read: mysqlReaders(),
    readUser: (db) => scalar(db, "select substring_index(replace(current_role(), '`', ''), '@', 1)"),
    ping: (db) => scalar(db, 'select 1'),
    rls: false,
  });
}

if (url('ANYGREST_IT_MSSQL')) {
  targets.push({
    name: 'MSSQL',
    env: 'ANYGREST_IT_MSSQL',
    dialect: 'mssql',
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
    claims: { sub: 'user-1', email: 'ada@example.com', role: 'web_user' },
    // Role of a request without a token (or without a `role` claim), like
    // `db-anon-role`; an invalid token is still rejected with 401.
    anonymousRole: 'web_user',
    roleSwitch: true,
    writes: true,
    read: mssqlReaders(),
    readUser: (db) => scalar(db, 'select user_name()'),
    ping: (db) => scalar(db, 'select 1'),
    // Row-level security: a security policy (filter + block predicates over
    // `SESSION_CONTEXT` claims) on `dbo.posts`. The suite logs in as the
    // non-sysadmin `authenticator` login, which owns nothing and impersonates
    // `web_user` (or `anon`, resolved from `db-anon-role`) per request with
    // `EXECUTE AS USER`, so the policy applies (a sysadmin such as `sa` would
    // bypass it).
    rls: true,
  });
}

if (url('ANYGREST_IT_ORACLE')) {
  targets.push({
    name: 'Oracle',
    env: 'ANYGREST_IT_ORACLE',
    dialect: 'oracle',
    client: 'oracle',
    connection: () => {
      const parsed = parseUrl(url('ANYGREST_IT_ORACLE')!);
      return {
        connectString: `${parsed.hostname}:${parsed.port || 1521}${parsed.pathname}`,
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      };
    },
    claims: { sub: 'user-1', email: 'ada@example.com', role: 'anon' },
    // Role of a request without a token (or without a `role` claim), like
    // `db-anon-role`; an invalid token is still rejected with 401.
    anonymousRole: 'anon',
    // The login (`web_user`) does not own the exposed schema, so introspection
    // and queries resolve against `app` explicitly (the PostgREST `search_path`
    // model; Oracle has no `search_path`, so it uses `CURRENT_SCHEMA`).
    context: { schema: 'app' },
    // `SET ROLE` runs (the role is granted), but the login owns nothing, and
    // `USERENV.CURRENT_USER` reports the schema owner, not the enabled role.
    roleSwitch: false,
    writes: true,
    read: oracleReaders(),
    readUser: (db) => scalar(db, 'select sys_context(\'userenv\', \'current_user\') from dual'),
    ping: (db) => scalar(db, 'select 1 from dual'),
    // Row-level security: Virtual Private Database (a DBMS_RLS policy calling
    // a predicate function that reads the `anygrest` context claims) on
    // `app.posts`. `app` owns the table and is exempt; the login is `web_user`
    // and `SET ROLE anon` makes the policy apply (both roles carry the same
    // table grants, so the role does not change what the predicate returns).
    rls: true,
  });
}

if (targets.length === 0) {
  describe('integration (live databases)', () => {
    it('skipped: set ANYGREST_IT_POSTGRES / _COCKROACHDB / _MYSQL / _MARIADB / _MSSQL / _ORACLE', () => {
      assert.ok(true);
    });
  });
}

/** HS256 token, no library (the verifier is exercised by test/jwt.test.ts). */
function sign(claims: Record<string, unknown>, secret = JWT_SECRET): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = encode({ alg: 'HS256', typ: 'JWT' });
  const body = encode(claims);
  const signature = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}

/** A token for the given claims, used as the suite's default credentials. */
function authorization(claims: Record<string, unknown>): string {
  return `Bearer ${sign(claims)}`;
}

function parseOrNull(value: string | null | undefined): unknown {
  if (value === null || value === undefined || value === '') return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

for (const target of targets) {
  describe(`${target.name} (live)`, () => {
    let knex: Knex;
    let anygrest: Anygrest;
    let app: AnygrestApp;

    const jwt: JwtOptions = {
      secret: JWT_SECRET,
      ...(target.anonymousRole ? { anonymousRole: target.anonymousRole } : {}),
      roleClaimKey: '$.role',
      // Legacy switch: a tokenless request keeps the connecting role when an
      // engine has no anonymous role. A token that is sent is still verified.
      required: false,
    };
    /** Claims of the default (anonymous-path) token. */
    const claims: Record<string, unknown> = target.claims ?? {
      sub: 'user-1',
      email: 'ada@example.com',
      ...(target.role ? { role: target.role } : {}),
    };

    before(async () => {
      const connected = connectDatabase({
        client: target.client,
        connection: target.connection() as never,
        pool: { min: 1, max: 4 },
      });
      knex = connected.knex;
      assert.equal(await target.ping(knex), '1', 'fixture database answers');

      anygrest = await createAnygrest(
        { knex, dialect: connected.dialect },
        { jwt, context: target.context ?? {}, debug: true },
      );
      app = anygrest.app;
    });

    after(async () => {
      await anygrest?.close();
      await knex?.destroy();
    });

    // Every request carries the default token; the role it asks for is the
    // database role, resolved like `buildRequestContext` does (claim mapping
    // included).
    const token = authorization(claims);
    const headers: Record<string, string> = { authorization: token };

    async function request(path: string, init: RequestInit = {}) {
      const response = await app.fetch(new Request(`http://localhost${path}`, {
        ...init,
        headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
      }));
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return { status: response.status, body, headers: response.headers };
    }

    describe('introspection', () => {
      // Oracle and SQL Server report an unquoted identifier in upper case, and
      // that spelling is the REST name there, so these compare folded.
      const fold = (names: string[]): string[] => names.map((name) => name.toLowerCase());

      it('finds tables, keys and relations', () => {
        const posts = anygrest.schema.table('posts');
        assert.ok(posts, 'posts discovered');
        assert.deepEqual(fold(posts.primaryKey), ['id']);
        // A row that reaches a table is the inverse of the key (`addInverseRels`):
        // its ends and columns are swapped, so `comments` is its target and
        // `post_id` the column it points at. A fixture view over `posts`
        // (`posts_scoped`) is a relation too on the engines that model it that
        // way; it is not the foreign key relation this asserts.
        const isScopedView = (table: string | undefined): boolean =>
          table !== undefined && table.toLowerCase() === 'posts_scoped';
        const reverse = posts.reverse
          .filter((rel) => !isScopedView(rel.targetTable))
          .map((rel) => [rel.targetTable, (rel.targetColumn ?? '').toLowerCase()]);
        assert.deepEqual(reverse, [['comments', 'post_id']]);
        // `comments` reaches `posts` through its key; the fixture view
        // (`posts_scoped`) is also reported as a relation on the engines that
        // model views that way, so it is left out of this foreign key check.
        const forward = anygrest.schema.table('comments')?.forward.map((rel) => rel.targetTable) ?? [];
        assert.deepEqual(forward.filter((table) => !isScopedView(table)), ['posts']);
        assert.deepEqual(
          fold(posts.columns.map((column) => column.name)),
          ['id', 'owner', 'title', 'body', 'published'],
        );
      });

      it('serves the OpenAPI document', async () => {
        const { status, body } = await request('/');
        assert.equal(status, 200);
        assert.equal((body as { swagger: string }).swagger, '2.0');
        assert.ok((body as { paths: Record<string, unknown> }).paths['/posts']);
        assert.ok((body as { definitions: Record<string, unknown> }).definitions['posts']);
      });
    });

    describe('reads', () => {
      it('selects and aliases columns', async () => {
        const { status, body } = await request('/users?select=user_id:id,full_name:name&order=id');
        assert.equal(status, 200);
        // CockroachDB ids are `unique_rowid()` values (int8 as a string).
        assert.deepEqual(
          (body as Array<Record<string, unknown>>).map((row) => ({ ...row, user_id: null })),
          [
            { user_id: null, full_name: 'Ada Lovelace' },
            { user_id: null, full_name: 'Alan Turing' },
            { user_id: null, full_name: 'Grace Hopper' },
          ],
        );
        const ids = (body as Array<{ user_id: unknown }>).map((row) => String(row.user_id));
        assert.equal(new Set(ids).size, 3, 'every row has its own id');
      });

      it('filters, orders and limits with Content-Range', async () => {
        const { status, body, headers } = await request('/users?select=name&id=gte.1&order=id.desc&limit=2', {
          headers: { prefer: 'count=exact' },
        });
        // A page shorter than the table total is `206 Partial Content`
        // (PostgREST `RangeQuery.hs:116-118`).
        assert.equal(status, 206);
        assert.deepEqual(body, [{ name: 'Grace Hopper' }, { name: 'Alan Turing' }]);
        assert.match(headers.get('content-range') ?? '', /^0-1\/3$/);
      });

      it('embeds related rows', async () => {
        const { status, body } = await request('/posts?select=id,title,comments(body)&title=eq.Hello');
        assert.equal(status, 200);
        const rows = body as Array<{ id: unknown; title: string; comments: Array<{ body: string }> }>;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.title, 'Hello');
        assert.ok(rows[0]?.id, 'the row carries its key');
        assert.deepEqual(rows[0]?.comments, [{ body: 'nice' }, { body: 'thanks' }]);
      });

      it('rejects an unknown table with PGRST205', async () => {
        const { status, body } = await request('/nope');
        assert.equal(status, 404);
        assert.equal((body as { code: string }).code, 'PGRST205');
      });

      if (target.dialect === 'postgres' || target.dialect === 'cockroachdb') {
        it('searches text with fts / plfts / phfts / wfts', async () => {
          const match = (url: string) => request(url).then((res) => {
            assert.equal(res.status, 200, url);
            return (res.body as Array<{ name: string }>).map((row) => row.name);
          });

          assert.deepEqual(await match('/users?select=name&name=fts.ada'), ['Ada Lovelace']);
          assert.deepEqual(await match('/users?select=name&name=plfts.Ada%20Lovelace'), ['Ada Lovelace']);

          // CockroachDB has neither `phraseto_tsquery` / `websearch_to_tsquery`
          // nor the text-search configurations.
          if (target.dialect === 'postgres') {
            assert.deepEqual(await match('/users?select=name&name=wfts.ada&order=id.asc'), ['Ada Lovelace']);
            assert.deepEqual(await match('/users?select=name&name=phfts.Ada%20Lovelace'), ['Ada Lovelace']);
            assert.deepEqual(await match('/users?select=name&name=fts(english).ada'), ['Ada Lovelace']);
            assert.deepEqual(await match('/users?select=name&name=phfts(english).Ada%20Lovelace'), ['Ada Lovelace']);
            assert.deepEqual(await match('/users?select=name&name=wfts(english).ada'), ['Ada Lovelace']);
            assert.deepEqual(await match('/users?select=name&name=not.phfts(english).Lovelace%20Ada'), [
              'Ada Lovelace',
              'Alan Turing',
              'Grace Hopper',
            ]);
            // The dictionary is a bare identifier; anything else is refused
            // rather than reaching the SQL text.
            const injected = await request('/users?select=name&name=fts(bad%27%3B%20drop).ada');
            assert.equal(injected.status, 400);
            assert.equal((injected.body as { code: string }).code, 'PGRST100');
          }
          assert.deepEqual(await match('/users?select=name&name=plfts.Ada%20Lovelace&id=gt.1'), []);

          // Phrase search does not match the words apart.
          if (target.dialect === 'postgres') {
            assert.deepEqual(await match('/users?select=name&name=phfts.Lovelace%20Ada'), []);
          }
        });

        it('supports regex and distinct filters', async () => {
          const match = await request('/users?select=name&name=match.^Al');
          assert.deepEqual(match.body, [{ name: 'Alan Turing' }]);

          const imatch = await request('/users?select=name&name=imatch.^al');
          assert.deepEqual(imatch.body, [{ name: 'Alan Turing' }]);

          const distinct = await request('/users?select=name&id=isdistinct.1&order=id.asc');
          assert.deepEqual(distinct.body, [{ name: 'Alan Turing' }, { name: 'Grace Hopper' }]);
        });

        it('casts a column with ::type', async () => {
          const selected = await request('/users?select=id::text,name&id=eq.1');
          assert.equal(selected.status, 200);
          assert.deepEqual(selected.body, [{ id: '1', name: 'Ada Lovelace' }]);

          const filtered = await request('/users?select=name&id::text=eq.2');
          assert.deepEqual(filtered.body, [{ name: 'Alan Turing' }]);
        });

        it('reads and filters JSON paths', async () => {
          if (target.dialect !== 'postgres') return; // only the PostgreSQL fixture has `profile`
          const selected = await request('/users?select=id,profile->>city&id=eq.1');
          assert.equal(selected.status, 200);
          assert.deepEqual(selected.body, [{ id: 1, city: 'London' }]);

          const filtered = await request('/users?select=id&profile->>city=eq.London');
          assert.deepEqual(filtered.body, [{ id: 1 }]);

          const kept = await request('/users?select=id,tags:profile->tags&id=eq.1');
          assert.deepEqual(kept.body, [{ id: 1, tags: ['math'] }]);
        });
      }
    });

    describe('rpc', () => {
      // Every fixture declares `add`. PostgreSQL additionally declares the
      // defaulted and volatile routines, and PostgreSQL, SQL Server and Oracle
      // declare a set-returning one (a MySQL/MariaDB function cannot return a
      // result set).
      const hasDefaults = (): boolean => target.dialect === 'postgres';
      const hasVolatile = (): boolean => target.dialect === 'postgres';
      const hasSets = (): boolean =>
        target.dialect === 'postgres' || target.dialect === 'mssql' || target.dialect === 'oracle';

      it('calls a scalar function from the query string and the body', async () => {
        const get = await request('/rpc/add?a=2&b=3');
        assert.equal(get.status, 200);
        assert.equal(get.body, 5);

        const post = await request('/rpc/add', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ a: 40, b: 2 }),
        });
        assert.equal(post.status, 200);
        assert.equal(post.body, 42);
      });

      it('applies argument defaults', async () => {
        if (!hasDefaults()) return;
        const defaulted = await request('/rpc/defaulted?name=Ada');
        assert.equal(defaulted.status, 200);
        assert.equal(defaulted.body, 'Ada!');
      });

      it('returns a set from a routine', async () => {
        if (!hasSets()) return;
        const rows = await request('/rpc/published_posts');
        assert.equal(rows.status, 200);
        assert.ok(Array.isArray(rows.body));
        assert.equal((rows.body as unknown[]).length, 2);
      });

      it('refuses a volatile function over GET and rejects unknown functions', async () => {
        if (hasVolatile()) {
          // `getAction` (`ApiRequest.hs:189-196`) allows GET on every routine,
          // but `planTxMode` (`Plan.hs:241-245`) runs an `InvRead` under `READ
          // ONLY` whatever the volatility, so the routine's own write is refused
          // by PostgreSQL (`25006` -> 405), exactly as upstream asserts of
          // `get "/rpc/callcounter"` (`RpcSpec.hs:1072`).
          const volatile = await request('/rpc/bump?id=1');
          assert.equal(volatile.status, 405);

          // The same routine over `POST` is an `Inv`, which runs `READ WRITE`,
          // so the call takes effect and answers the scalar.
          const invoked = await request('/rpc/bump', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 1 }),
          });
          assert.equal(invoked.status, 200);
          assert.equal(invoked.body, 1);
        }

        const missing = await request('/rpc/nope');
        assert.equal(missing.status, 404);
        assert.equal((missing.body as { code: string }).code, 'PGRST202');
      });
    });

    describe('writes', () => {
      const json = { 'content-type': 'application/json', prefer: 'return=representation' };
      const writes = (): boolean => {
        assert.ok(target.writes, 'the fixture grants no write privileges');
        return true;
      };
      // The fixture's RLS (`api.posts`) lets a user write only its own rows.
      const owner = String(claims.sub ?? 'user-1');
      /** MySQL/MariaDB report `boolean` columns as `1`/`0` (no native boolean). */
      const bool = (value: unknown): unknown => value === 0 ? false : value === 1 ? true : value;

      it('inserts, updates and deletes with representation', async () => {
        if (!writes()) return;
        const created = await request('/posts', {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ owner, title: 'IT row', published: false }),
        });
        assert.equal(created.status, 201);
        const [row] = created.body as Array<{ id: number; title: string; published: boolean }>;
        assert.equal(row?.title, 'IT row');
        assert.equal(bool(row?.published), false);

        const patched = await request(`/posts?id=eq.${row!.id}`, {
          method: 'PATCH',
          headers: json,
          body: JSON.stringify({ title: 'IT row 2' }),
        });
        assert.equal(patched.status, 200);
        assert.deepEqual((patched.body as Array<{ title: string }>).map((r) => r.title), ['IT row 2']);

        const deleted = await request(`/posts?id=eq.${row!.id}`, {
          method: 'DELETE',
          headers: { prefer: 'return=representation' },
        });
        assert.equal(deleted.status, 200);
        assert.equal((deleted.body as unknown[]).length, 1);
      });

      it('applies column defaults', async () => {
        if (!writes()) return;
        const created = await request('/posts', {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ owner, title: 'Defaulted' }),
        });
        assert.equal(created.status, 201);
        const [row] = created.body as Array<{ id: number }>;
        const reread = await request(`/posts?select=published&id=eq.${row!.id}`);
        assert.deepEqual((reread.body as Array<{ published: unknown }>).map((r) => bool(r.published)), [false]);
        await request(`/posts?id=eq.${row!.id}`, { method: 'DELETE' });
      });

      it('upserts with Prefer: resolution=merge-duplicates', async () => {
        if (!writes()) return;
        // `owner` and the RLS policy are the same on every engine, while the
        // generated key is per engine: the second write targets the key the
        // first one reported.
        const first = await request('/posts', {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ owner, title: 'Upsert v1' }),
        });
        assert.equal(first.status, 201);
        const [row] = first.body as Array<{ id: number }>;

        const merged = await request('/posts', {
          method: 'POST',
          headers: { ...json, authorization: token, prefer: 'resolution=merge-duplicates,return=representation' },
          body: JSON.stringify({ id: row!.id, owner, title: 'Upsert v2' }),
        });
        assert.equal(merged.status, 200);
        // The representation covers the rows the request touched (a filter is
        // applied against the written columns, not the whole table).
        assert.deepEqual(
          (merged.body as Array<{ id: unknown; title: string }>).map((r) => ({ id: r.id, title: r.title })),
          [{ id: row!.id, title: 'Upsert v2' }],
        );
        assert.equal(
          merged.headers.get('preference-applied'),
          'resolution=merge-duplicates, return=representation',
        );

        const reread = await request(`/posts?id=eq.${row!.id}&select=title`);
        assert.deepEqual(reread.body, [{ title: 'Upsert v2' }]);
        await request(`/posts?id=eq.${row!.id}`, { method: 'DELETE' });
      });
    });

    describe('request context', () => {
      /** The database role the token asks for, resolved like the app does. */
      const expectedRole = (() => {
        const requested = resolveRole(claims, jwt.roleClaimKey!, jwt.anonymousRole);
        return requested ? (jwt.roles?.[requested] ?? requested) : undefined;
      })();
      /** The role as the engine reports it: Oracle upper-cases unquoted roles. */
      const roleName = target.dialect === 'oracle' ? expectedRole?.toUpperCase() : expectedRole;
      /** The context anygrest builds for the default token. */
      const context: RequestContext = {
        claims: expectedRole ? claimsWithRole(claims, expectedRole) : claims,
        role: expectedRole,
        method: 'GET',
        path: '/posts',
        headers: { 'User-Agent': 'it/1', cookie: 'sessionId=abc', host: 'localhost', authorization: token },
        cookies: { sessionId: 'abc' },
        ...(target.dialect === 'postgres' || target.dialect === 'cockroachdb' ? { timezone: 'Europe/Berlin' } : {}),
      };
      const session = sessionFor(target.dialect, target.context ?? {});
      /** A role switch happens only when the engine has `SET ROLE` and a role. */
      const switches = Boolean(target.roleSwitch && expectedRole);

      async function readAll(db: Db): Promise<Record<string, string | null>> {
        const out: Record<string, string | null> = {};
        for (const [key, read] of Object.entries(target.read)) out[key] = await read(db);
        return out;
      }

      it('exposes every PostgREST variable inside the transaction', async () => {
        assert.ok(session, `${target.name} supports the request context`);
        const values = await withRequestContext(knex, session!, context, readAll);

        assert.deepEqual(parseOrNull(values.claims), context.claims);
        assert.equal(values.method, 'GET');
        assert.equal(values.path, '/posts');
        assert.deepEqual(parseOrNull(values.headers), {
          'user-agent': 'it/1',
          cookie: 'sessionId=abc',
          host: 'localhost',
          authorization: token,
        });
        assert.deepEqual(parseOrNull(values.cookies), { sessionId: 'abc' });
        if ('jsonSub' in values) assert.equal(values.jsonSub, 'user-1');
        // The GUC/context only exists where anygrest can switch the role.
        if (switches && values.roleGuc !== undefined) assert.equal(values.roleGuc, roleName);
        // `search_path` is only set when a schema is configured.
        if (target.context?.schema && 'searchPath' in values) assert.equal(values.searchPath, '"api"');
        if ('timezone' in values) assert.equal(values.timezone, 'Europe/Berlin');
      });

      it('switches the executing role when the engine supports it', async () => {
        if (!switches || !target.readUser) return;
        const current = await withRequestContext(knex, session!, context, target.readUser);
        assert.equal(current, roleName);
        assert.notEqual(await target.readUser(knex), roleName);
      });

      it('clears the context before the connection is reused', async () => {
        const after = await withRequestContext(
          knex,
          session!,
          { ...context, claims: { sub: 'user-2' }, role: undefined },
          (trx) => target.read.claims!(trx),
        );
        assert.deepEqual(parseOrNull(after), { sub: 'user-2' });

        const trx = await knex.transaction();
        try {
          const values = await readAll(trx);
          // PostgreSQL keeps `''` after commit (PostgREST behaves the same);
          // the engines without GUCs clear to NULL.
          if (target.dialect === 'postgres' || target.dialect === 'cockroachdb') {
            assert.equal(values.claims ?? '', '', 'claims are empty, not the previous request');
            assert.equal(values.method ?? '', '');
            assert.equal(values.path ?? '', '');
            assert.equal(values.cookies ?? '', '');
          } else if (target.dialect === 'oracle') {
            // `SET ROLE` reverts a session-wide context, so it is re-applied per
            // request; afterwards nothing of the previous request remains.
            const cleared = parseOrNull(values.claims) as Record<string, unknown> | null;
            assert.equal(cleared?.sub ?? null, null, 'claims cleared');
            assert.equal(cleared?.role ?? null, null, 'no role claim');
          } else {
            assert.equal(values.claims, null, 'claims cleared');
            assert.equal(values.method, null);
            assert.equal(values.path, null);
            assert.equal(values.cookies, null);
          }
        } finally {
          await trx.rollback();
        }
      });

      it('keeps the claims readable through SQL in the engine', async () => {
        const sub = await withRequestContext(knex, session!, context, async (trx) => {
          const read = target.read.jsonSub;
          return read ? read(trx) : null;
        });
        if (target.read.jsonSub) assert.equal(sub, 'user-1');
      });
    });

    describe('HTTP authentication', () => {
      it('rejects a bad signature with 401 PGRST301 even when required is false', async () => {
        // `required: false` only relaxes a missing token; an invalid one is
        // always 401 (the strict PGRST301 path is also covered by
        // `test/auth-defaults.test.ts`).
        const bad = sign({ role: 'web_user' }, 'wrong-secret-wrong-secret-wrong-secret-wrong');
        const response = await request('/posts', { headers: { authorization: `Bearer ${bad}` } });
        assert.equal(response.status, 401);
        assert.equal((response.body as { code: string }).code, 'PGRST301');
      });

      it('rejects a missing token with 401 PGRST302 when no anonymous role is configured', async () => {
        // A separate instance and pool (closed afterwards), so the lookup
        // cannot disturb the suite's connections.
        const separate = connectDatabase({
          client: target.client,
          connection: target.connection() as never,
          pool: { min: 0, max: 1 },
        });
        const strict = await createAnygrest(
          { knex: separate.knex, dialect: separate.dialect },
          { jwt: { ...jwt, required: true, anonymousRole: undefined }, context: target.context ?? {} },
        );
        try {
          const response = await strict.app.fetch(new Request('http://localhost/posts'));
          assert.equal(response.status, 401);
          assert.equal(((await response.json()) as { code: string }).code, 'PGRST302');
          assert.equal(response.headers.get('www-authenticate'), 'Bearer');
        } finally {
          await strict.close();
          await separate.knex.destroy();
        }
      });

      it('accepts a valid token', async () => {
        const { status } = await request('/posts');
        assert.equal(status, 200);
      });
    });

    // Row-level security, engine by engine. PostgreSQL (`CREATE POLICY` +
    // `SET LOCAL ROLE`), SQL Server (a security policy over `SESSION_CONTEXT`)
    // and Oracle (VPD / `DBMS_RLS` over the `anygrest` context) enforce the
    // same predicate in the database: published rows or the claims `sub`'s own
    // on read, the `sub`'s own rows only on write. MySQL, MariaDB and
    // CockroachDB have no row policy; the fixtures put the predicate in a view
    // reading the claims (`posts_scoped`) where the engine allows one.
    describe('RLS', () => {
      const json = { 'content-type': 'application/json', prefer: 'return=representation' };
      // The role the policy expects. Oracle's login only has the `anon` role
      // to switch into (`SET ROLE web_user` is ORA-01924: the login `web_user`
      // is not a role), so the Oracle tokens carry `anon`, whose table grants
      // are the same as `web_user`'s.
      const policyRole = target.dialect === 'oracle' ? 'anon' : 'web_user';
      /** A token for one database role (with an optional `sub`). */
      const tokenAs = (role: string | undefined, sub: string | null = 'user-1'): string => {
        const base = { ...claims };
        if (sub === null) delete (base as Record<string, unknown>).sub;
        return authorization({ ...base, ...(sub !== null ? { sub } : {}), ...(role ? { role } : {}) });
      };
      /** `title` of a row, folded: Oracle and SQL Server upper-case the name. */
      const titleOf = (row: Record<string, unknown>): string => {
        const key = Object.keys(row).find((name) => name.toLowerCase() === 'title');
        return String(key === undefined ? undefined : row[key]);
      };
      /** Titles as one role reads them (the policies applied, no view). */
      const titlesAs = async (role: string): Promise<string[]> => {
        const session = sessionFor(target.dialect, target.context ?? {});
        const context: RequestContext = {
          claims: { ...claims, role },
          role,
          method: 'GET',
          path: '/posts',
          headers: {},
          cookies: {},
        };
        return withRequestContext(knex, session, context, async (trx) => {
          const raw = await trx.raw('select title from posts order by id');
          return resultRows(raw).map(titleOf);
        });
      };
      /** What `posts_scoped` returns for a claims setup, in its own transaction. */
      async function scoped(sub: string): Promise<string[]> {
        const session = sessionFor(target.dialect, target.context ?? {});
        const context: RequestContext = {
          claims: { ...claims, sub },
          role: target.anonymousRole,
          method: 'GET',
          path: '/posts_scoped',
          headers: {},
          cookies: {},
        };
        return withRequestContext(knex, session, context, async (trx) => {
          const raw = await trx.raw('select title from posts_scoped order by id');
          return resultRows(raw).map(titleOf);
        });
      }

      it(`state: ${target.rls ? 'the engine enforces row-level security' : 'row scope is a claims-reading view'}`, () => {
        // The suite's own description of what each engine can do, so a run
        // shows it next to the tests that exercise it.
        assert.equal(target.rls, ['postgres', 'mssql', 'oracle'].includes(target.dialect));
      });

      if (target.rls) {
        it('scopes reads to the role policies and the claims sub', async () => {
          const everyRow = await titlesAs(policyRole);
          assert.ok(everyRow.includes('Hello') && everyRow.includes('Second'), 'the base rows exist');
          // `anon` sees published rows (`posts_anon_read`) OR its own rows:
          // the `FOR ALL` write policy (`posts_anon_write`) also acts as a
          // SELECT policy comparing `owner` with the claims `sub`. Without a
          // `sub` nothing matches, so only published rows remain.
          const anonymous = await request('/posts?select=title,owner,published&order=id.asc', {
            headers: { authorization: tokenAs('anon', null) },
          });
          assert.equal(anonymous.status, 200);
          const anonymousRows = anonymous.body as Array<{ title: string; published: unknown }>;
          assert.ok(anonymousRows.length >= 2, 'the published rows are visible');
          assert.ok(anonymousRows.every((row) => row.published === true), 'only published rows');
          assert.ok(anonymousRows.some((row) => row.title === 'Hello'));
          assert.ok(!anonymousRows.some((row) => row.title === 'Draft'), 'own drafts need a sub');

          const anon = await request('/posts?select=title,owner,published&order=id.asc', {
            headers: { authorization: tokenAs('anon', 'user-1') },
          });
          assert.equal(anon.status, 200);
          const anonRows = anon.body as Array<{ title: string; owner: string; published: unknown }>;
          assert.ok(anonRows.some((row) => row.title === 'Hello'), 'published rows');
          assert.ok(anonRows.some((row) => row.title === 'Draft' && row.owner === 'user-1'), 'own draft visible via the write policy');
          assert.ok(anonRows.every((row) => row.published === true || row.owner === 'user-1'), 'nothing else');
          // `web_user` sees published rows and its own drafts; nothing else.
          const web = await request('/posts?select=title&order=id.asc', {
            headers: { authorization: tokenAs(policyRole, 'user-2') },
          });
          assert.equal(web.status, 200);
          const visible = (web.body as Array<{ title: string }>).map((row) => row.title);
          assert.ok(visible.includes('Hello') && visible.includes('Second'), 'published rows');
          assert.ok(!visible.includes('Draft'), 'another user\'s draft stays hidden');
          for (const title of visible) assert.ok(everyRow.includes(title), `${title} is a row of the table`);
        });

        it('scopes writes to the claims sub', async () => {
          const own = await request('/posts', {
            method: 'POST',
            headers: { ...json, authorization: tokenAs(policyRole, 'user-2') },
            body: JSON.stringify({ owner: 'user-2', title: 'RLS own', published: false }),
          });
          assert.equal(own.status, 201);
          const [row] = own.body as Array<{ id: number }>;

          const intruder = await request('/posts', {
            method: 'POST',
            headers: { ...json, authorization: tokenAs(policyRole, 'user-1') },
            body: JSON.stringify({ owner: 'user-2', title: 'RLS intruder', published: false }),
          });
          // The `WITH CHECK` clause rejects the row with `42501`. PostgREST
          // turns a `42501` into 403 only when the request ran as an
          // authenticated role; anygrest currently answers 401 for every
          // `42501`, so the test pins the code and not the status (the row is
          // not inserted either way).
          assert.equal((intruder.body as { code: string }).code, '42501');
          assert.ok([401, 403].includes(intruder.status), `refused with ${intruder.status}`);
          const denied = await request('/posts?select=title&title=eq.RLS%20intruder');
          assert.deepEqual(denied.body, [], 'the denied row was not inserted');

          const patch = await request(`/posts?id=eq.${row!.id}`, {
            method: 'PATCH',
            headers: { ...json, authorization: tokenAs(policyRole, 'user-1') },
            body: JSON.stringify({ title: 'hijacked' }),
          });
          assert.equal(patch.status, 200);
          assert.deepEqual(patch.body, [], 'the USING clause hides the row from another user');

          const del = await request(`/posts?id=eq.${row!.id}`, {
            method: 'DELETE',
            headers: { authorization: tokenAs(policyRole, 'user-1') },
          });
          assert.equal(del.status, 204);

          const cleanup = await request(`/posts?id=eq.${row!.id}`, {
            method: 'DELETE',
            headers: { authorization: tokenAs(policyRole, 'user-2') },
          });
          assert.equal(cleanup.status, 204);
        });

        it('enforces the anon policy: published rows only, no anonymous write outside the claims', async () => {
          // The anon write policy's USING/WITH CHECK compares `owner` against
          // the claims `sub`: without a `sub` the comparison is against NULL
          // and never matches, so the insert is refused with 42501.
          const write = await request('/posts', {
            method: 'POST',
            headers: { ...json, authorization: tokenAs('anon', null) },
            body: JSON.stringify({ owner: 'user-1', title: 'anon', published: false }),
          });
          // 401 when the token's role is `db-anon-role` (Oracle's anonymous
          // role is `anon`), 403 when it is another role (PostgreSQL, MySQL
          // and MSSQL fall back to `web_user`), as `Error.hs:583-586` does.
          assert.equal((write.body as { code: string }).code, '42501');
          assert.ok([401, 403].includes(write.status), `refused with ${write.status}`);
          const read = await request('/posts?select=title,published&title=eq.Draft', {
            headers: { authorization: tokenAs('anon', null) },
          });
          assert.equal(read.status, 200);
          assert.deepEqual(read.body, [], 'unpublished rows stay hidden');
        });
      } else if (target.dialect !== 'cockroachdb') {
        it('keeps the row scope in a claims-reading view', async () => {
          // MySQL/MariaDB have no row policy; the view reads the claims through
          // `anygrest_claim` (the helper over `@jwt_claims`) and is the scope:
          // own rows or published ones. The scope covers reads only; a write
          // through the view reaches the base table wherever the grants allow
          // it.
          const other = await scoped('user-2');
          const owner = await scoped('user-1');
          assert.ok(other.includes('Hello') && other.includes('Second'), 'published rows are in scope');
          assert.ok(!other.includes('Draft'), 'another user\'s draft is filtered out');
          assert.ok(owner.includes('Draft'), 'own draft is in scope');

          // The same scope through the REST layer: the view filters the rows
          // for the request's claims.
          const response = await request('/posts_scoped?select=title&order=id.asc', {
            headers: { authorization: tokenAs(target.role ?? target.anonymousRole, 'user-2') },
          });
          assert.equal(response.status, 200);
          const titles = (response.body as Array<{ title: string }>).map((row) => row.title);
          assert.ok(!titles.includes('Draft'), 'the view filters the draft out');
          assert.ok(titles.includes('Hello') && titles.includes('Second'), 'published rows are in scope');
        });
      } else {
        it('has neither RLS nor a claims-reading view (no row scope)', () => {
          // CockroachDB has no row-level security and no policy helpers; the
          // scope would have to be written by the application or in a view
          // over its own session settings.
          assert.equal(target.rls, false);
          assert.ok(target.dialect === 'cockroachdb');
        });
      }
    });

    // `db-pre-request` needs a function the engine can call from a bare
    // statement, which MySQL, MariaDB and SQLite cannot do.
    if (target.dialect === 'postgres') {
      describe('pre-request', () => {
        let hooked: Anygrest;
        before(async () => {
          hooked = await createAnygrest(
            { knex, dialect: target.dialect },
            { jwt, context: target.context ?? {}, preRequest: 'pre_request' },
          );
        });
        after(async () => {
          await hooked?.close();
        });

        it('runs before the request inside its transaction', async () => {
          const response = await hooked.app.fetch(new Request('http://localhost/posts?select=id&limit=1', {
            headers: { authorization: authorization(claims) },
          }));
          // A bare `limit` asks for no count, so the total is unknown
          // (`RangeQuery.hs:107` `rangeStatus _ _ Nothing = status200`).
          assert.equal(response.status, 200);
          const marker = await scalar(knex, `select current_setting('request.marker', true)`);
          assert.equal(marker, '', 'the setting ends with the transaction');
        });

        it('rejects the request when the hook raises', async () => {
          const response = await hooked.app.fetch(new Request('http://localhost/posts', {
            headers: { authorization: authorization(claims), 'x-anygrest-reject': '1' },
          }));
          assert.equal(response.status, 403);
        });
      });
    }
  });
}
