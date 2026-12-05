-- Fixture for the CockroachDB integration test (single-node insecure).
--
-- CockroachDB speaks the PostgreSQL wire protocol but has no RLS and no
-- `SET ROLE`; custom session variables work through `set_config`.
--
-- Run against `defaultdb` (`app` is the database being recreated).
-- Re-runnable.

drop database if exists app cascade;
create database app;

create user if not exists crawler;

-- The fixture fixes each id explicitly so the read and write suites can refer
-- to the same rows on every engine.
create table app.users (
  id         int8 primary key default unique_rowid(),
  name       string not null,
  email      string not null unique,
  created_at timestamptz not null default now()
);

create table app.posts (
  id        int8 primary key default unique_rowid(),
  owner     string not null,
  title     string not null,
  body      string null,
  published bool not null default false,
  index posts_owner_idx (owner)
);

create table app.comments (
  id      int8 primary key default unique_rowid(),
  post_id int8 not null references app.posts (id),
  body    string not null
);

-- The anonymous role, created before the tables so the grants below stick
-- (CockroachDB re-creates defaults on every table). `SET ROLE` is supported
-- since v22.2; the login (`root`) is its member because it is the admin.
create role if not exists anon;

grant select on app.users to anon;
grant select on app.comments to anon;
grant select, insert, update, delete on app.posts to anon;

-- A scalar routine for the RPC suite. CockroachDB has no `name := value`
-- named-argument syntax, so anygrest calls it positionally.
use app;
create function public.add(a int8, b int8) returns int8
  language sql immutable as $$ select a + b $$;
grant execute on function public.add(int8, int8) to anon;
use defaultdb;
