-- Fixture for the MSSQL integration test.
--
-- MSSQL has no per-transaction settings; `sp_set_session_context` stores the
-- PostgREST request variables on the connection (anygrest clears them before
-- the connection is released) and `SESSION_CONTEXT(N'key')` reads them.
--
-- Re-runnable.

use master;
go

if db_id('app') is not null
begin
  alter database app set single_user with rollback immediate;
  drop database app;
end
go

create database app;
go

use app;
go

-- anygrest connects as a login that owns nothing: `authenticator`, which only
-- holds `IMPERSONATE` on the request users (`web_user`, `anon`) and a
-- `SELECT` on the schema that lets it introspect it — the way PostgreSQL's
-- `authenticator` only holds role memberships and reads no table rows. A
-- request switches identity with `EXECUTE AS USER = 'web_user'` and `REVERT`s
-- afterwards; the security policy below is evaluated as that user.
--
-- This file is run by `sa` (a sysadmin) to build the fixture; the *test's* login
-- is the non-sysadmin `authenticator` (see `test/integration/setup.ts`).
if not exists (select 1 from sys.server_principals where name = 'authenticator')
  create login authenticator with password = 'Authenticator!Passw0rd', check_policy = off;
-- A re-run of the fixture against a server that kept the login: make sure the
-- password is the one the test connects with.
alter login authenticator with password = 'Authenticator!Passw0rd';
go

if not exists (select 1 from sys.database_principals where name = 'web_user')
  create user web_user without login;
if not exists (select 1 from sys.database_principals where name = 'anon')
  create user anon without login;
if not exists (select 1 from sys.database_principals where name = 'authenticator')
  create user authenticator for login authenticator;
go

grant select on schema::dbo to anon;
grant select on schema::dbo to web_user;
grant insert, update, delete on schema::dbo to web_user;
grant insert, update, delete on schema::dbo to anon;
-- EXECUTE on the schema is what lets the request users call a scalar
-- function; a table-valued function is queried with SELECT (above) and
-- refuses an object-level `GRANT EXECUTE` ("not compatible with object").
grant execute on schema::dbo to web_user;
grant execute on schema::dbo to anon;
-- `SET SHOWPLAN_XML ON` / `SET STATISTICS XML ON` (the Explain media type)
-- need the database `SHOWPLAN` permission, not a schema grant.
grant showplan to web_user;
grant showplan to anon;
go

-- `authenticator` reads the catalogue with `SELECT` on the schema (schema
-- metadata and object names; it is not a `db_datareader`, which would also
-- read every user table's rows) and nothing else: no write grant and no
-- `db_owner`, which would bypass the security policy. `EXECUTE` on the schema
-- lets it list the routines it introspects (`sys.objects` hides a function
-- the login holds no EXECUTE/SELECT on). `IMPERSONATE` is what
-- `EXECUTE AS USER` checks. `CREATE TABLE` plus `ALTER` on the schema lets
-- the cross-spec fixture create and drop tables in `dbo` as this login (it
-- then owns the tables it creates; the owner is only exempt from a security
-- policy, and those tables have none).
grant select on schema::dbo to authenticator;
grant execute on schema::dbo to authenticator;
grant create table to authenticator;
grant alter on schema::dbo to authenticator;
grant impersonate on user::web_user to authenticator;
grant impersonate on user::anon to authenticator;
go

create table users (
  id         int identity(1,1) primary key,
  name       nvarchar(100) not null,
  email      nvarchar(200) not null unique,
  created_at datetime2 not null default sysutcdatetime()
);
go

create table posts (
  id        int identity(1,1) primary key,
  owner     nvarchar(100) not null,
  title     nvarchar(200) not null,
  body      nvarchar(max) null,
  published bit not null default 0
);
go

create table comments (
  id      int identity(1,1) primary key,
  post_id int not null references posts (id),
  body    nvarchar(500) not null
);
go

create index posts_owner_idx on posts (owner);
go

insert into users (name, email) values
  (N'Ada Lovelace', N'ada@example.com'),
  (N'Alan Turing', N'alan@example.com'),
  (N'Grace Hopper', N'grace@example.com');

insert into posts (owner, title, body, published) values
  (N'user-1', N'Hello', N'first', 1),
  (N'user-2', N'Second', N'second', 1),
  (N'user-1', N'Draft', N'wip', 0);

insert into comments (post_id, body) values
  (1, N'nice'),
  (1, N'thanks'),
  (3, N'wip');
go

-- Row-level security: a security policy (SQL Server 2016+) filters rows on
-- read and rejects writes that break the predicate, the same way the
-- PostgreSQL policies on `api.posts` do. The claims are read from
-- `SESSION_CONTEXT`, which anygrest sets per request (`sp_set_session_context`)
-- and clears before the connection is reused. The login `authenticator` owns
-- nothing, so the policy applies to every user it impersonates rather than to
-- an owner who would be exempt (a sysadmin or `db_owner` bypasses the policy;
-- the test deliberately does not use one). The FILTER predicate leaves
-- published rows and the claims `sub`'s own (only published rows without a
-- `sub`); the BLOCK predicates accept a write only when `owner` is the `sub`
-- (a refused write raises error 33504, mapped to `42501`).
create or alter function dbo.posts_visible(@owner nvarchar(100), @published bit)
  returns table with schemabinding
as
  return select 1 as ok
  where @published = 1
     or @owner = json_value(cast(session_context(N'jwt_claims') as nvarchar(max)), '$.sub');
go

create or alter function dbo.posts_writable(@owner nvarchar(100))
  returns table with schemabinding
as
  return select 1 as ok
  where @owner = json_value(cast(session_context(N'jwt_claims') as nvarchar(max)), '$.sub');
go

create security policy posts_rls
  add filter predicate dbo.posts_visible(owner, published) on dbo.posts,
  add block predicate dbo.posts_writable(owner) on dbo.posts after insert,
  add block predicate dbo.posts_writable(owner) on dbo.posts after update,
  add block predicate dbo.posts_writable(owner) on dbo.posts before delete
  with (state = on);
go

-- Routines for `/rpc`: a scalar function and an inline table-valued function
-- (SQL Server's set-returning routine). `add` is a reserved word, so the
-- routine is created and called bracketed. The scalar function is called
-- through the schema-level `EXECUTE` grant to `web_user` and `anon` above; the
-- inline table-valued function is queried, so its `SELECT` comes from the
-- schema `SELECT` grant. Neither takes an object-level `grant execute`: SQL
-- Server refuses it on a table-valued function ("Granted or revoked privilege
-- EXECUTE is not compatible with object").
create or alter function dbo.[add](@a int, @b int) returns int as begin return @a + @b; end;
go

create or alter function dbo.published_posts() returns table as
  return (select id, title from dbo.posts where published = 1);
go
