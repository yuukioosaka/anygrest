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

-- Re-runnable: an earlier fixture created the login as `'authenticator'@'localhost'`.
-- MySQL picks the more specific `'authenticator'@'%'` (below) for a connection
-- from the host, but the old `localhost` account would still be a way in from
-- inside the container with a known password, so drop it. (MariaDB's
-- `DROP USER IF EXISTS` is the same syntax.)
drop user if exists 'authenticator'@'localhost';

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

-- A scalar routine for `/rpc/add`. MySQL/MariaDB functions cannot return a
-- result set, so there is no set-returning counterpart here.
drop function if exists `add`;
create function `add`(a int, b int) returns int deterministic no sql return a + b;

-- The application login. The grants are on the roles below, and the login
-- owns nothing: anygrest's per-request `SET ROLE` (from the token's `role`
-- claim, `app_reader` here) turns the role's grants on and the login's own
-- grants off. The login is `authenticator` (the PostgREST model), not
-- `web_user`: MySQL refuses to grant a role to an account with the same name
-- (it would create a loop). The host is `%`: the suite and the reference
-- PostgREST reach the container through docker's port mapping, so the client
-- address is the docker bridge (`172.17.0.1`), not `localhost`.
create user if not exists 'authenticator'@'%' identified by 'authenticator';
revoke all privileges, grant option from 'authenticator'@'%';
-- `SHOW VIEW` is the smallest database-level privilege that lets the login
-- connect with `app` as its default database; it reads no table data, so the
-- table privileges still come only from the role `SET ROLE` enables.
grant show view on app.* to 'authenticator'@'%';

-- `app_reader` is the SELECT-only role the cross-spec suite's tokens ask for.
-- A role is a bare name (`CREATE ROLE`), not a `user@host` account, and it
-- becomes the session's privileges with `SET ROLE app_reader` when it is
-- granted to the login.
create role if not exists app_reader;
grant select on app.posts to app_reader;
grant select on app.comments to app_reader;
grant select on app.users to app_reader;
grant select on app.posts_scoped to app_reader;
-- The claims helper (`anygrest_claim`) and the scalar RPC (`add`) are
-- routines: call them through EXECUTE on the routine (`anygrest_claim` only
-- reads `@jwt_claims`; `add` reads no table).
grant execute on function app.anygrest_claim to app_reader;
grant execute on function app.`add` to app_reader;

-- `authenticator` needs to read claims through `anygrest_claim` even outside a
-- request's role (the live suite's connection-reuse check) and to list the
-- scalar RPC for introspection; EXECUTE on either reads the variable or does
-- arithmetic and touches no table.
grant execute on function app.anygrest_claim to 'authenticator'@'%';
grant execute on function app.`add` to 'authenticator'@'%';

-- `web_user` is the write role (the live suite's default token and the
-- cross-spec suite run as it). It reads and writes, through the view as well.
create role if not exists web_user;
grant select, insert, update, delete on app.posts to web_user;
grant select, insert, update, delete on app.comments to web_user;
grant select, insert, update, delete on app.users to web_user;
grant select on app.posts_scoped to web_user;
grant execute on function app.anygrest_claim to web_user;
grant execute on function app.`add` to web_user;

grant app_reader to 'authenticator'@'%';
grant web_user to 'authenticator'@'%';

-- MySQL's `information_schema` hides tables and columns the current user has
-- no privilege on, and anygrest introspects the schema as the login (outside
-- any request's `SET ROLE`). A default role gives new connections the read
-- role's visibility; each request's `SET ROLE <role>` replaces it, so the
-- request still runs with exactly the token's role.
-- The syntax differs per engine: MySQL takes `TO`, MariaDB `FOR` (MySQL skips
-- the `/*M! ... */` block, MariaDB skips the versioned `/*!80000 ... */` one).
/*!80000 SET DEFAULT ROLE app_reader TO 'authenticator'@'%' */;
/*M! SET DEFAULT ROLE app_reader FOR 'authenticator'@'%' */;

-- MySQL 8 only lists a routine in `information_schema.ROUTINES` when the
-- login has a direct EXECUTE on it or the global `SHOW_ROUTINE` privilege
-- (8.0.20+); EXECUTE through an active role is not enough for visibility
-- (MariaDB does count the role's EXECUTE, so its block is MySQL-only). The
-- privilege only exposes routine metadata: calling a routine still needs the
-- active role's EXECUTE.
/*!80020 GRANT SHOW_ROUTINE ON *.* TO app_reader */;
/*!80020 GRANT SHOW_ROUTINE ON *.* TO web_user */;
-- The login introspects as itself (no active role), so it needs the same
-- routine metadata visibility to list the scalar RPC for `/rpc/add`.
/*!80020 GRANT SHOW_ROUTINE ON *.* TO 'authenticator'@'%' */;
