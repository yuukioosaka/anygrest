-- Cross-engine PostgREST-spec fixture: MySQL / MariaDB spelling.
-- See cross-spec-postgres.sql for what the tables model.

drop table if exists organizations;
drop table if exists projects;
drop table if exists items;
drop table if exists authors_only;
drop table if exists entities;
drop table if exists project_invoices;
drop table if exists crud_items;
drop table if exists auto_items;

create table items (id int primary key);
insert into items (id) values (1), (2), (3), (4), (5);

-- MySQL/MariaDB enforce a foreign key, so the self-references are added after
-- the rows are in: `manager_id` points at the row itself, which cannot be
-- inserted while the constraint is live.
create table organizations (
  id         int primary key,
  name       varchar(100) not null,
  referee    int null,
  auditor    int null,
  manager_id int not null
);

insert into organizations (id, name, referee, auditor, manager_id) values
  (1, 'Referee Org', null, null, 1),
  (2, 'Auditor Org', null, null, 2),
  (3, 'Acme', 1, 2, 3),
  (4, 'Umbrella', 1, 2, 4),
  (5, 'Cyberdyne', 3, 4, 5),
  (6, 'Oscorp', 3, 4, 6);

create table projects (
  id        int primary key,
  name      varchar(100) not null,
  client_id int not null
);
insert into projects (id, name, client_id) values
  (1, 'Windows 7', 1),
  (2, 'Windows 10', 1),
  (3, 'IOS', 1),
  (4, 'OSX', 2);

-- A function is the only callable object, and it cannot return a result set,
-- so `get_projects_below` has no equivalent: the runner records
-- `/rpc/get_projects_below` as unavailable rather than failing it.

create table authors_only (
  owner  varchar(100) not null,
  secret varchar(100) not null
);

-- The grants go to the roles the tokens ask for (`app_reader` for reads,
-- `web_user` for writes), not to the `web_user` login: anygrest switches the
-- session with `SET ROLE` per request, and the roles are granted to the login
-- in `mysql.sql`.
grant select, insert, update, delete on items to app_reader, web_user;
grant select, insert, update, delete on organizations to app_reader, web_user;
grant select on projects to app_reader, web_user;
grant select, insert, update, delete on authors_only to app_reader, web_user;

-- AggregateFunctionsSpec: `entities` and `project_invoices`. The grants come
-- after the tables exist: MySQL rejects a grant on a table that is not there
-- (`Table 'app.entities' doesn't exist`), and the runner skips such a
-- statement like a failed drop.
create table entities (id int primary key, name varchar(100));
insert into entities (id, name) values (1, 'entity 1'), (2, 'entity 2'), (3, 'entity 3'), (4, null);
grant select on entities to app_reader, web_user;

create table project_invoices (
  id            int primary key,
  -- `numeric` with no scale, like PostgreSQL: a fixed scale makes the driver
  -- return a string sum() (`"8800.0000"`) where upstream asserts a number.
  invoice_total numeric,
  project_id    int
);
insert into project_invoices (id, invoice_total, project_id) values
  (1, 100, 1), (2, 200, 1), (3, 500, 2), (4, 700, 2),
  (5, 1200, 3), (6, 2000, 3), (7, 100, 4), (8, 4000, 4);
grant select on project_invoices to app_reader, web_user;

-- CRUD fixture: the same shape as `crud_items` in the PostgreSQL file.
create table crud_items (
  id   int primary key,
  name varchar(100) not null,
  done boolean not null default false
);
insert into crud_items (id, name, done) values
  (1, 'first', false), (2, 'second', false), (3, 'third', true);

-- An insert that names no key. MySQL reports one `insertId` per statement, and
-- a multi-row write is one statement per row, so every result has to be read
-- (`InsertSpec` "accepts an array of rows").
create table auto_items (
  id   int auto_increment primary key,
  name varchar(100) not null
);

-- RpcSpec: a scalar function, the only callable object both engines have.
drop function if exists add_them;
create function add_them(a int, b int) returns int deterministic return a + b;

grant select, insert, update, delete on crud_items to app_reader, web_user;
grant select, insert, update, delete on auto_items to app_reader, web_user;
-- `app_reader` is the read role, but the spec suite calls RPCs with it (a
-- function grant does not widen table access, so it stays the read role).
grant execute on function add_them to app_reader, web_user;
-- MySQL 8's `information_schema.ROUTINES` needs the global `SHOW_ROUTINE`
-- privilege (8.0.20+) to list a routine the login reaches through a role;
-- MariaDB shows it from the role's EXECUTE, so this line is MySQL-only.
/*!80020 GRANT SHOW_ROUTINE ON *.* TO app_reader */;
/*!80020 GRANT SHOW_ROUTINE ON *.* TO web_user */;
-- The cross-spec runner introspects as the login itself (no active role), so
-- the scalar routine it calls has to be visible to `authenticator`.
-- The login's host is `%`: the runner connects from the host (Docker's bridge
-- address), not from `localhost` inside the container.
grant execute on function add_them to 'authenticator'@'%';
/*!80020 GRANT SHOW_ROUTINE ON *.* TO 'authenticator'@'%' */;