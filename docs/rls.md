# Row-level security per engine

anygrest applies the token's role and exposes the PostgREST request variables
([authentication](authentication.md)) — it does not filter rows itself. Row
scoping is the database's job. This guide shows, engine by engine, how to
write the same rule: **a user sees published rows and their own rows, and can
only write their own rows**.

If you come from PostgREST, the PostgreSQL section is the identical setup —
existing policies work unchanged. The other engines have their own mechanisms:
the PostgreSQL, SQL Server, Oracle, MySQL/MariaDB and CockroachDB sections are
exercised by the live integration suite (`test/integration/live.test.ts`,
`RLS` section); the SQLite recipe is checked against SQLite directly.

| Engine | Native row policy | Mechanism | Write check | Refusal code |
| --- | --- | --- | --- | --- |
| PostgreSQL | yes | `CREATE POLICY` + `SET LOCAL ROLE` | `WITH CHECK` | `42501` |
| SQL Server (2016+) | yes | security policy: predicate functions + `SESSION_CONTEXT` | `BLOCK PREDICATE` | error 33504 → `42501` |
| Oracle (Enterprise) | yes | VPD / `DBMS_RLS` + application context | `update_check => true` | ORA-28115 → `42501` |
| MySQL / MariaDB | no | claims-reading view + grants | view `WITH CHECK OPTION` | refused by the view |
| SQLite | no | view calling an application-defined function + `INSTEAD OF` triggers | `RAISE(ABORT)` in the trigger | `forbidden` error |
| CockroachDB | no | none (write it in a view / the app) | — | — |

## Common setup: the claims and the role

Every engine except SQLite gets the same two things from anygrest per request,
inside the request's transaction:

1. the JWT claims as JSON — `${claim}` is the `sub` used below;
2. the database role from the token's `role` claim (`SET [LOCAL] ROLE`,
   `EXECUTE AS USER`, `SET ROLE`).

SQLite has neither: no session variables and no role switch. There anygrest
still hands the request's claims and role to the application's own functions
(`sqliteFunctions`, see the [SQLite](#sqlite-view--application-defined-function)
section): the host registers a 0-argument function such as `app_user()`, and
anygrest calls the host's `context(...)` before each request and clears it
afterwards.

The helper names differ per engine (they live in [`sql/`](../sql)):

| Engine | Read the `sub` claim |
| --- | --- |
| PostgreSQL | `extensions.anygrest_claim('sub') #>> '{}'` or `current_setting('request.jwt.claims', true)::json ->> 'sub'` |
| MSSQL | `dbo.anygrest_claim(N'sub')` or `json_value(session_context(N'jwt_claims'), '$.sub')` |
| Oracle | `json_value(sys_context('anygrest', 'jwt_claims'), '$.sub')` |
| MySQL / MariaDB | `anygrest_claim('sub')` (an `SQL SECURITY DEFINER` function over `@jwt_claims`) |
| SQLite | the app's own function (e.g. `app_user()`), fed the `sub` by anygrest through `sqliteFunctions` |

With `anonymousRole` (`db-anon-role`) the token may have no `sub`: decide what
"no subject" means. The examples below treat it as "published rows only, and
nothing writable". Special roles (DBA/owner) that bypass the policy must be
kept out of the application's login: the policy is only as good as the grants.

## PostgreSQL

```sql
create table posts (
  id        serial primary key,
  owner     text not null,
  title     text not null,
  published boolean not null default false
);

alter table posts enable row level security;

-- Reads: published rows or your own. Writes: your own rows only.
create policy posts_select on posts for select
  using (published or owner = current_setting('request.jwt.claims', true)::json ->> 'sub');

create policy posts_write on posts for all
  using (owner = current_setting('request.jwt.claims', true)::json ->> 'sub')
  with check (owner = current_setting('request.jwt.claims', true)::json ->> 'sub');

-- Tables are accessed through the role the token asks for, not the login:
grant select, insert, update, delete on posts to web_user;
grant web_user to authenticator;   -- the login anygrest connects as

-- Nothing is granted to PUBLIC; `anon` only gets what an anonymous user needs.
grant select on posts to anon;

-- The helper functions (`sql/postgres.sql`) are executable by the role the
-- policy runs as. `sql/postgres.sql` revokes the default PUBLIC EXECUTE; grant
-- it back to the roles the API uses (and USAGE on the helper schema, which is
-- not granted to PUBLIC):
grant usage on schema extensions to anon, web_user;
grant execute on function extensions.anygrest_claims() to anon, web_user;
grant execute on function extensions.anygrest_claim(text) to anon, web_user;
grant execute on function extensions.anygrest_role() to anon, web_user;
```

- `sql/postgres.sql` revokes `PUBLIC`'s default `EXECUTE` on its three helpers
  (`extensions.anygrest_claims()`, `anygrest_claim(text)`, `anygrest_role()`):
  they read the request's JWT claims, and every role in the database could
  otherwise call them on a session it runs in. Grant `EXECUTE` to the
  application roles (`anon`, `web_user`) as above — a policy runs with the
  privileges of the role the request switched to (`SET LOCAL ROLE`), so the
  login `authenticator` needs none of its own. If you changed the helper
  schema (`context.extraSearchPath` / a `public`-only setup), grant `USAGE` on
  that schema too. `USAGE` alone is not enough: `EXECUTE` on a function starts
  out granted to `PUBLIC`, and the `REVOKE` in `sql/postgres.sql` takes that
  away, so each role also needs the `EXECUTE` grant above.
- `SET LOCAL ROLE` is transaction-local, so the pool connection is never left
  in a role.
- A `WITH CHECK` refusal is `42501` → `401` when the request ran as the
  anonymous role, `403` otherwise (the PostgREST `Error.hs:583-586` rule,
  which anygrest reproduces).
- Without claims the expression is `null`, so `published or null` leaves only
  the published rows.
- `FOR ALL` policies act as both `USING` (visible rows) and `WITH CHECK`
  (writable rows): a `FOR ALL` policy with `with check (owner = sub)` also
  lets a user see their own published row — that is how the integration
  fixture's `anon` sees its own draft.

## SQL Server (2016+)

A security policy binds inline table-valued **predicate functions** to the
table. The claims come from `SESSION_CONTEXT(N'jwt_claims')`, which anygrest
sets per request with `sp_set_session_context` and clears afterwards.
anygrest's `EXECUTE AS USER` switches the login to the request's database user,
and the policy applies to that user (`sa`/`db_owner` bypass it — connect as a
non-privileged login in production, e.g. `authenticator` with `IMPERSONATE` on
`web_user`/`anon`, as the integration fixture and `sql/mssql.sql` do).

```sql
-- 1. Predicate functions: return a row (1) when the row passes.
create function dbo.posts_visible(@owner nvarchar(100), @published bit)
  returns table with schemabinding
as
  return select 1 as ok
  where @published = 1
     or @owner = json_value(cast(session_context(N'jwt_claims') as nvarchar(max)), '$.sub');
go

create function dbo.posts_writable(@owner nvarchar(100))
  returns table with schemabinding
as
  return select 1 as ok
  where @owner = json_value(cast(session_context(N'jwt_claims') as nvarchar(max)), '$.sub');
go

-- 2. The security policy: FILTER decides what is readable, BLOCK decides what
-- is writable (the check on the new row, like PostgreSQL's WITH CHECK).
create security policy posts_rls
  add filter predicate dbo.posts_visible(owner, published) on dbo.posts,
  add block predicate dbo.posts_writable(owner) on dbo.posts after insert,
  add block predicate dbo.posts_writable(owner) on dbo.posts after update,
  add block predicate dbo.posts_writable(owner) on dbo.posts before delete
  with (state = on);
go
```

- `FILTER` applies to what a statement can see (SELECT and the rows an
  UPDATE/DELETE may touch). `BLOCK` operations are `AFTER INSERT`,
  `AFTER UPDATE`, `AFTER INSERT, UPDATE`, `BEFORE UPDATE` and `BEFORE DELETE`
  (no `BEFORE INSERT` and no `AFTER DELETE`).
- A blocked write raises SQL Server error **33504** ("has a block predicate
  that conflicts with this operation"); anygrest maps it to `42501` → `401` /
  `403` like PostgreSQL's `WITH CHECK` refusal.
- Deleting another user's *published* row is a block predicate error; deleting
  another user's *unpublished* row deletes nothing and answers `204` (the row
  was filtered out first). PostgreSQL silently deletes nothing in both cases.
- Predicate functions need `WITH SCHEMABINDING`, and the columns they read
  cannot be altered without dropping the policy (`DROP SECURITY POLICY` first).
- Grant table privileges to the database users the token roles map to; the
  policy only decides which rows those privileges reach.
- `dbo.anygrest_claim(N'sub')` (`sql/mssql.sql`) is a scalar wrapper for
  readability; the inline form above avoids a function call per row. The
  helpers are not executable by `PUBLIC` by default, but they are not granted
  to anyone either: `GRANT EXECUTE ON dbo.anygrest_claims TO web_user` (and
  `anygrest_claim`, `anygrest_role`) for the users the token roles map to —
  never to `PUBLIC` or `db_datareader`, or every login could read the claims
  of the session it runs in.

## Oracle (Virtual Private Database)

VPD attaches a **predicate function** to a table through `DBMS_RLS`. The
function returns a `WHERE` clause (or `NULL` for no restriction), evaluated
against the request's claims from the `anygrest` application context
(`SYS_CONTEXT('anygrest', 'jwt_claims')`). The context package and namespace
must be created by a DBA in the target PDB — see
[`sql/oracle.sql`](../sql/oracle.sql).

Oracle passes the policy function only `(p_schema, p_object)` — this build
does not pass the statement type as a third argument. The read and write
rules differ, so use two policies with two functions:

```sql
-- Read rule: published rows or the claims `sub`'s own.
create or replace function posts_rls_read(
  p_schema in varchar2, p_object in varchar2
) return varchar2 as
  l_claims varchar2(4000) := sys_context('anygrest', 'jwt_claims');
  l_sub    varchar2(1000);
begin
  if l_claims is not null then
    l_sub := json_value(l_claims, '$.sub');
  end if;
  if l_sub is null then
    return 'published = 1';
  end if;
  return 'published = 1 or owner = ''' || replace(l_sub, '''', '''''') || '''';
end;
/

-- Write rule: the claims `sub`'s own rows only (1 = 0 without a subject).
create or replace function posts_rls_write(
  p_schema in varchar2, p_object in varchar2
) return varchar2 as
  l_claims varchar2(4000) := sys_context('anygrest', 'jwt_claims');
  l_sub    varchar2(1000);
begin
  if l_claims is not null then
    l_sub := json_value(l_claims, '$.sub');
  end if;
  if l_sub is null then
    return '1 = 0';
  end if;
  return 'owner = ''' || replace(l_sub, '''', '''''') || '''';
end;
/

begin
  dbms_rls.add_policy(
    object_schema   => 'APP',
    object_name     => 'POSTS',
    policy_name     => 'POSTS_RLS_SELECT',
    function_schema => 'APP',
    policy_function => 'POSTS_RLS_READ',
    statement_types => 'SELECT',
    policy_type     => dbms_rls.dynamic);
end;
/

begin
  dbms_rls.add_policy(
    object_schema   => 'APP',
    object_name     => 'POSTS',
    policy_name     => 'POSTS_RLS_WRITE',
    function_schema => 'APP',
    policy_function => 'POSTS_RLS_WRITE',
    statement_types => 'INSERT, UPDATE, DELETE',
    policy_type     => dbms_rls.dynamic,
    update_check    => true);
end;
/
```

- `update_check => true` makes an INSERT/UPDATE whose new row fails the
  predicate raise **ORA-28115** ("policy with check option violation");
  anygrest maps it to `42501` → `401` / `403`. DELETE silently deletes only the
  rows that match the predicate (another user's row: zero rows, not an error),
  like PostgreSQL's `USING`.
- The predicate runs with its owner's (`APP`) rights: the application roles do
  not need `EXECUTE` on the function. `APP` owns the table and is exempt as
  the owner; anygrest logs in as a different user (e.g. `web_user`) and
  `SET ROLE anon`/`web_user` applies the policy.
- `sql/oracle.sql` creates the trusted package (`anygrest_ctx`) and grants
  `EXECUTE` on it to the application roles, not to `PUBLIC`: EXECUTE on the
  package is the ability to set the `anygrest` context (the claims the
  policies read), so grant it to the anygrest login and the roles it can
  switch to. Granting it to `PUBLIC` lets any database user overwrite the
  claims of the session it runs in.
- The `sub` is interpolated into SQL text: quote it by doubling `'` (done
  above with `replace`). Never build the clause from unquoted input.
- DBMS_RLS is an Enterprise Edition feature; on Standard Edition the
  application context plus a view (as in the MySQL section) is the usual
  substitute.
- `SELECT` from a view owned by the table owner is not filtered by the VPD
  policy (the owner is exempt); a view under the same schema that reads
  `SYS_CONTEXT` itself is filtered by its own `WHERE` clause.

## MySQL / MariaDB (no native RLS)

MySQL and MariaDB have no row policy. The supported pattern is **views +
grants**: the application role gets access to a view, not to the table, and the
view's `WHERE` clause reads the claims. anygrest sets the connection-scoped
`@jwt_claims` per request; `anygrest_claim('sub')` is the `SQL SECURITY
DEFINER` function over it from [`sql/mysql.sql`](../sql/mysql.sql) that hides
the variable behind a stable API and returns the JSON string unquoted.

```sql
create or replace view posts_scoped as
  select p.*
  from posts p
  where p.published = 1
     or p.owner = anygrest_claim('sub')   -- JSON_EXTRACT(@jwt_claims, '$.sub')
  with check option;

-- The view only — never the base table — and only to the role, not to the
-- login: `web_user` is a role (`CREATE ROLE`), so it is a bare name, not a
-- `'user'@'host'` account. `SET ROLE web_user` turns these grants on.
grant select, insert, update, delete on app.posts_scoped to web_user;

-- The login `authenticator` owns nothing, so it has no direct access to
-- revoke. If you did grant the table to the login, revoke it: `SET ROLE`
-- adds the role's privileges to the login's own, it does not replace them.
-- revoke all on app.posts from 'authenticator'@'localhost';
```

- `WITH CHECK OPTION` rejects writes whose new row does not satisfy the view's
  `WHERE` (the closest equivalent of `WITH CHECK`).
- Without `WITH CHECK OPTION` the view is a read filter only: writes go
  through to the base table wherever the grants allow it (the integration
  suite records exactly that).
- `SQL SECURITY DEFINER` on the view keeps the base-table grants with the
  view's definer; the caller needs only the privilege on the view.
- Do not rely on `@jwt_claims` directly in grants design: a client that can
  run its own SQL could set the variable. The `SQL SECURITY DEFINER` function
  pins the API, and the connection account must not hold `UPDATE` on tables
  that users should not modify.
- Roles: anygrest switches the session to the token's `role` with
  `SET ROLE <role>` on every request and back to no role with `SET ROLE NONE`
  afterwards (MySQL 8.0+ / MariaDB 10.0.5+). A role is a bare name — the same
  name the token's `role` claim carries — not a `'user'@'host'` account:
  `CREATE ROLE web_user; GRANT SELECT, INSERT, UPDATE, DELETE ON app.posts_scoped
  TO web_user; CREATE USER 'authenticator'@'localhost' IDENTIFIED BY '…';
  GRANT web_user TO 'authenticator'@'localhost';`. Create the roles with
  `CREATE ROLE`, grant each its table/view privileges, grant the roles to the
  login (`GRANT anon, web_user TO 'authenticator'@'localhost'` — match the
  host the login really connects from, not `%`) and give the login no grants
  of its own — MySQL adds the active role's privileges to the login's own, so
  a direct grant cannot be removed by `SET ROLE`. The login needs `SHOW VIEW`
  on the schema to connect with it as its default database, and a default role
  (`SET DEFAULT ROLE`) so introspection sees the tables; on MySQL 8.0.20+ the
  roles also need `GRANT SHOW_ROUTINE ON *.*` for `/rpc` introspection to list
  the functions.
- MariaDB 10.0.5+ supports roles and `SET ROLE` the same way; its
  `information_schema` honours the active role's `EXECUTE` for routines, and
  `SET DEFAULT ROLE ... FOR` is its spelling.

## CockroachDB

CockroachDB (like MySQL) has no row policy mechanism. The scope must be
written by the application or through a view that reads the session settings
(`extensions.anygrest_claim('sub')` from
[`sql/cockroachdb.sql`](../sql/cockroachdb.sql)):

```sql
create view my_posts as
  select * from posts
  where owner = extensions.anygrest_claim('sub') #>> '{}';

grant select on my_posts to web_user;
-- The helper schema is not PUBLIC, and the helpers are revoked from PUBLIC
-- (`sql/cockroachdb.sql`): grant them to the role the view runs as.
grant usage on schema extensions to web_user;
grant execute on function extensions.anygrest_claim(text) to web_user;
```

## SQLite (view + application-defined function)

SQLite has no row policy and no session variables, and a view's `SELECT`
cannot take a parameter (`parameters are not allowed in views` — `@jwt_claims`
would be a named parameter, not a variable). The closest equivalent is the
MySQL view approach — a view whose `WHERE` calls an **application-defined
function** that returns the current user for the connection. Reads go through
the view; writes need `INSTEAD OF` triggers, because SQLite views have no
`WITH CHECK OPTION`.

The function and the view (run as the database owner):

```sql
CREATE TABLE orders (
  order_id  INTEGER PRIMARY KEY,
  sales_rep TEXT NOT NULL,
  amount    REAL
);

CREATE VIEW v_orders AS
SELECT order_id, sales_rep, amount
FROM orders
WHERE sales_rep = app_user();

-- INSERT: only your own rows (the view predicate does not guard writes).
CREATE TRIGGER v_orders_ins INSTEAD OF INSERT ON v_orders
BEGIN
  SELECT RAISE(ABORT, 'forbidden') WHERE NEW.sales_rep <> app_user();
  INSERT INTO orders (order_id, sales_rep, amount)
  VALUES (NEW.order_id, NEW.sales_rep, NEW.amount);
END;

-- UPDATE: your own rows only, and the sales_rep cannot be reassigned.
CREATE TRIGGER v_orders_upd INSTEAD OF UPDATE ON v_orders
BEGIN
  SELECT RAISE(ABORT, 'forbidden') WHERE NEW.sales_rep <> app_user();
  UPDATE orders SET amount = NEW.amount
  WHERE order_id = OLD.order_id AND sales_rep = app_user();
END;

-- DELETE: your own rows only (another user's row matches nothing → no-op).
CREATE TRIGGER v_orders_del INSTEAD OF DELETE ON v_orders
BEGIN
  DELETE FROM orders
  WHERE order_id = OLD.order_id AND sales_rep = app_user();
END;
```

The application registers `app_user()` on the connection and hands anygrest a
`SqliteFunctions` object (`sqliteFunctions`, an option of `createSqliteKnex`
and `connectDatabase`). anygrest calls `define(connection)` once per
connection, and `context({ claims, role, user })` before every request — `user`
is the verified JWT `sub` (or `null` for anonymous) — and clears it to
`{ claims: {}, user: null }` after the response. The driver must support
user-defined functions: `createSqliteKnex` switches to Node's built-in
`node:sqlite` (`DatabaseSync.function`) when `sqliteFunctions` is given, since
the `sqlite3` npm package has no `function`. The `node:sqlite` driver needs
Node 22.5+ (22.13+ without a flag).

```ts
import { createAnygrest, createSqliteKnex } from 'anygrest';

let currentUser: string | null = null;

const sqliteFunctions = {
  define(connection: { function: (name: string, fn: () => unknown) => void }) {
    connection.function('app_user', () => currentUser);   // 0-argument function
  },
  context({ user }: { user: string | null }) {
    currentUser = user;
  },
};

const knex = createSqliteKnex('app.db', sqliteFunctions);
const app = await createAnygrest(
  { knex, dialect: 'sqlite', sqliteFunctions },
  { jwt: { secret: process.env.JWT_SECRET, anonymousRole: 'anon' } },
);
```

`connectDatabase({ client: 'sqlite', filename: 'app.db', sqliteFunctions })`
returns the same `{ knex, dialect, sqliteFunctions }` bundle. (With a Knex
instance you built yourself, register the functions per connection as the
driver allows; `createSqliteKnex` is the supported path.)

- **The rule lives in the application**: nothing stops a caller from using the
  `orders` table directly; the view is the contract the app must use. Do not
  expose `orders` through anygrest — serve `v_orders` instead (or both, but
  remember the base table has no filter).
- **The connection is the identity boundary**: `app_user()` reads a value
  bound to the connection, so never share one connection between users. With
  SQLite there is only one connection anyway (Knex's pool is a single
  connection), so anygrest sets the context per request and clears it after
  the response — a request that fails or throws still leaves the connection
  anonymous for the next one.
- **Do not set the context yourself** in a hook: anygrest does it from the
  verified JWT `sub`/`role`/claims, and overwriting it in a hook races with
  the clear after the response.
- `RAISE(ABORT, 'forbidden')` surfaces as a SQLite error; `v_orders` only
  sees your rows, so an `UPDATE`/`DELETE` by another user's id changes 0 rows
  rather than raising.

## Checking the policy yourself

The integration suite's `RLS` section asserts the same three things on every
engine that supports policies:

1. **Reads** — `web_user` with `sub = user-2` sees published rows + its own
   draft (and not another user's draft); without `sub` only published rows.
2. **Writes** — a user inserts their own row (`201`), is refused
   (`42501`) when inserting a row owned by someone else, updates/deletes
   another user's unpublished row as a no-op.
3. **Anonymous** — a token without `sub` cannot insert (`42501`) and sees only
   published rows.

A quick manual check on PostgreSQL/MySQL is `EXPLAIN` on the policy predicate;
on SQL Server the security policy is visible in `sys.security_policies` and
`sys.security_predicates`; on Oracle in `DBA_POLICIES`.

## Common pitfalls

- **Grants decide what exists; the policy decides which rows.** A role
  without `SELECT` never reaches the predicate (`42501` from the grant, not
  the policy).
- **Owner/sysadmin bypasses the policy.** PostgreSQL table owner and
  superuser, SQL Server `sa`/`db_owner`, Oracle table owner (and
  `EXEMPT ACCESS POLICY`). The login anygrest uses must be an ordinary role
  that owns nothing.
- **No claims is a state of its own.** `null` comparisons never match — spell
  out the "no `sub`" branch (`published` only) or it may leak every row
  (`NULL` handling differs per engine).
- **Keep the predicate cheap**: read the claim once into a local variable
  (Oracle/MSSQL), index the column it compares (`owner`, `sales_rep`).
- **Errors are a side channel**: a policy refusal and a missing row should not
  tell the caller which rows exist. The `42501` refusal is the same whatever
  the row.
