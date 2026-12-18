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

-- POSTGRES is a fixed server role and is far too privileged for a web login,
-- but it makes `EXECUTE AS USER` on an empty server workable. A deployment
-- would instead have `authenticator` and `web_user` logins: anygrest logs in as
-- `authenticator`, then `EXECUTE AS USER = 'web_user'`, then `REVERT`.
if not exists (select 1 from sys.database_principals where name = 'web_user')
  create user web_user without login;
if not exists (select 1 from sys.database_principals where name = 'anon')
  create user anon without login;
go

grant select on schema::dbo to anon;
grant select on schema::dbo to web_user;
grant insert, update, delete on schema::dbo to web_user;
grant execute to web_user;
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

-- `sa` is a sysadmin, so it can already impersonate database users; no extra
-- `IMPERSONATE` grant is needed (that permission only applies to non-admins).

-- Row scope (the PostgreSQL RLS policies' closest equivalent): the claims are
-- read like a policy would read `request.jwt.claims`. The view is the policy's
-- predicate for a user role (own rows or published ones; every row while no
-- claims were set) and is granted to both database users.
create or alter view posts_scoped as
  select p.*
  from posts p
  where p.owner = json_value(cast(session_context(N'jwt_claims') as nvarchar(max)), '$.sub')
     or p.published = 1
     or cast(session_context(N'jwt_claims') as nvarchar(max)) is null;
go

grant select on dbo.posts_scoped to web_user;
grant select on dbo.posts_scoped to anon;
go

-- Routines for `/rpc`: a scalar function and an inline table-valued function
-- (SQL Server's set-returning routine). `add` is a reserved word, so the
-- routine is created and called bracketed. `grant execute to web_user` above is
-- database-wide, so both are callable.
create or alter function dbo.[add](@a int, @b int) returns int as begin return @a + @b; end;
go

create or alter function dbo.published_posts() returns table as
  return (select id, title from dbo.posts where published = 1);
go
