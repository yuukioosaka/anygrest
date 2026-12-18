-- Fixture for the MySQL / MariaDB integration test.
--
-- MySQL has no custom GUCs and no RLS. The PostgREST request context is stored
-- in connection-scoped user variables (`@jwt_claims`, `@request_method`, …) by
-- anygrest, so `anygrest_claim()` reads the current user where a PostgreSQL
-- policy would read `request.jwt.claims`.
--
-- Expected to run inside the `app` database with privileges to create users and
-- replace the function (the container's root login does both).

use app;

-- Re-runnable: replace the tables and the helper.
drop table if exists comments;
drop table if exists posts;
drop table if exists users;

create table users (
  id         int auto_increment primary key,
  name       varchar(100) not null,
  email      varchar(200) not null unique,
  created_at datetime not null default current_timestamp
);

create table posts (
  id        int auto_increment primary key,
  owner     varchar(100) not null,
  title     varchar(200) not null,
  body      text null,
  published boolean not null default false,
  key posts_owner_idx (owner)
);

create table comments (
  id      int auto_increment primary key,
  post_id int not null,
  body    varchar(500) not null,
  constraint comments_post_fk foreign key (post_id) references posts (id)
);

insert into users (name, email) values
  ('Ada Lovelace', 'ada@example.com'),
  ('Alan Turing', 'alan@example.com'),
  ('Grace Hopper', 'grace@example.com');

insert into posts (owner, title, body, published) values
  ('user-1', 'Hello', 'first', true),
  ('user-2', 'Second', 'second', true),
  ('user-1', 'Draft', 'wip', false);

insert into comments (post_id, body) values
  (1, 'nice'),
  (1, 'thanks'),
  (3, 'wip');

-- The claims are JSON, and `@jwt_claims` is the connection-scoped variable
-- anygrest sets for the request. MySQL forbids user variables inside views
-- (ERROR 1351), so the current user is exposed through a function instead of a
-- PostgreSQL-style policy.
delimiter $$

drop function if exists anygrest_claim$$

create function anygrest_claim(p_path varchar(200))
returns varchar(500)
no sql
deterministic
begin
  return json_unquote(json_extract(@jwt_claims, p_path));
end$$

delimiter ;

-- Row scope: the PostgreSQL policy's predicate (own rows or published ones
-- with claims; every row without claims). MySQL forbids user variables in
-- views (ERROR 1351), so the predicate goes through the helper function above,
-- which returns NULL when `@jwt_claims` is unset.
create or replace view posts_scoped as
  select p.*
  from posts p
  where p.owner = anygrest_claim('$.sub')
     or (p.published = true and coalesce(anygrest_claim('$.sub'), '') <> '')
     or anygrest_claim('$') is null;

grant select on app.posts_scoped to 'web_user'@'%';
grant select on app.posts_scoped to app_reader;

-- A scalar routine for `/rpc/add`. MySQL/MariaDB functions cannot return a
-- result set, so there is no set-returning counterpart here.
drop function if exists `add`;
create function `add`(a int, b int) returns int deterministic no sql return a + b;

create user if not exists 'web_user'@'%' identified by 'web_user';
grant select, insert, update, delete on app.* to 'web_user'@'%';
grant execute on app.* to 'web_user'@'%';

-- The read role. `SET ROLE` cannot be used here: a role is a `user@host`
-- account, so `SET ROLE app_reader` fails with "not granted"/"invalid role
-- specification". The grants therefore both go to `web_user`; the role is
-- kept for the claim mapping (`jwt.roles`) and documentation.
create role if not exists app_reader;
grant select on app.* to app_reader;
grant app_reader to web_user;
