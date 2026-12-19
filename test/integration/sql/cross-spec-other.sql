-- Cross-engine PostgREST-spec fixture: SQL Server / Oracle spelling.
-- See cross-spec-postgres.sql for what the tables model.
--
-- The runner splits this on the `-- ==== engine` markers: SQL Server takes the
-- first block, Oracle the second. Both are plain DDL, so no procedural body is
-- needed.

-- ==== mssql
if object_id('dbo.organizations', 'U') is not null drop table dbo.organizations;
if object_id('dbo.projects', 'U') is not null drop table dbo.projects;
if object_id('dbo.items', 'U') is not null drop table dbo.items;
if object_id('dbo.authors_only', 'U') is not null drop table dbo.authors_only;
if object_id('dbo.crud_items', 'U') is not null drop table dbo.crud_items;
if object_id('dbo.auto_items', 'U') is not null drop table dbo.auto_items;
if object_id('dbo.entities', 'U') is not null drop table dbo.entities;
if object_id('dbo.project_invoices', 'U') is not null drop table dbo.project_invoices;

-- All DDL first, then the rows, then the routines and grants. The runner
-- stops at the first `insert` (`afterCreate` in cross-spec.ts) to grant the
-- creating login DML on the tables it just made: `CREATE TABLE` permission
-- does not carry it in SQL Server, and the login cannot grant itself.

-- An insert that names no key. `OUTPUT INSERTED.id` reports one per row, so a
-- multi-row write keeps every key.
create table dbo.auto_items (id int identity(1,1) not null primary key, name nvarchar(100) not null);

create table dbo.items (id int not null primary key);

create table dbo.organizations (
  id         int not null primary key,
  name       nvarchar(100) not null,
  referee    int null,
  auditor    int null,
  manager_id int not null
);

create table dbo.authors_only (
  owner  nvarchar(100) not null,
  secret nvarchar(100) not null
);

create table dbo.projects (
  id        int not null primary key,
  name      nvarchar(100) not null,
  client_id int not null
);

-- AggregateFunctionsSpec: `entities` and `project_invoices`.
create table dbo.entities (id int primary key, name nvarchar(100));

create table dbo.project_invoices (
  id            int primary key,
  -- `numeric` with no scale, like PostgreSQL: a fixed scale makes the cast to
  -- text keep it (`"4100.0000"`) where upstream asserts `"4100"`.
  invoice_total numeric,
  project_id    int
);

-- CRUD fixture.
create table dbo.crud_items (
  id   int primary key,
  name nvarchar(100) not null,
  done bit not null default 0
);

insert into dbo.items (id) values (1), (2), (3), (4), (5);

insert into dbo.organizations (id, name, referee, auditor, manager_id) values
  (1, N'Referee Org', null, null, 1),
  (2, N'Auditor Org', null, null, 2),
  (3, N'Acme', 1, 2, 3),
  (4, N'Umbrella', 1, 2, 4),
  (5, N'Cyberdyne', 3, 4, 5),
  (6, N'Oscorp', 3, 4, 6);

insert into dbo.projects (id, name, client_id) values
  (1, N'Windows 7', 1),
  (2, N'Windows 10', 1),
  (3, N'IOS', 1),
  (4, N'OSX', 2);

insert into dbo.entities (id, name) values (1, N'entity 1'), (2, N'entity 2'), (3, N'entity 3'), (4, NULL);

insert into dbo.project_invoices (id, invoice_total, project_id) values
  (1, 100, 1), (2, 200, 1), (3, 500, 2), (4, 700, 2),
  (5, 1200, 3), (6, 2000, 3), (7, 100, 4), (8, 4000, 4);

insert into dbo.crud_items (id, name, done) values (1, N'first', 0), (2, N'second', 0), (3, N'third', 1);

-- A table-valued function is SQL Server's set-returning routine (the same
-- shape anygrest's probe already covers). `get_projects_below` is what
-- RawOutputTypesSpec calls.
create or alter function dbo.get_projects_below(@id int) returns table as return (
  select id, name, client_id from dbo.projects where id < @id
);

-- The scalar routine RpcSpec calls.
create or alter function dbo.add_them(@a int, @b int) returns int as begin return @a + @b; end;

-- The fixture runs as the non-sysadmin test login (`authenticator`, see
-- test/integration/sql/mssql.sql), which owns the tables it creates; requests
-- impersonate `web_user`, which needs the grants on them. The RPC routines are
-- granted by name below (the login must not hold database-wide EXECUTE):
-- `add_them` is a scalar function (`EXECUTE`); `get_projects_below` is an
-- inline table-valued function, which is queried with `SELECT` and refuses an
-- object-level `GRANT EXECUTE` ("not compatible with object").
grant select on dbo.get_projects_below to web_user;
grant execute on dbo.add_them to web_user;
grant select, insert, update, delete on dbo.auto_items to web_user;
grant select, insert, update, delete on dbo.items to web_user;
grant select, insert, update, delete on dbo.organizations to web_user;
grant select, insert, update, delete on dbo.authors_only to web_user;
grant select, insert, update, delete on dbo.projects to web_user;
grant select, insert, update, delete on dbo.entities to web_user;
grant select, insert, update, delete on dbo.project_invoices to web_user;
grant select, insert, update, delete on dbo.crud_items to web_user;
-- ==== oracle
-- Every statement ends with `/` on its own line, which is how the runner splits
-- this block: a PL/SQL body carries its own `;`.
-- The grants below go to `web_user` and `anon` by name. (Oracle makes new
-- objects executable by PUBLIC by default; the schema owner cannot revoke
-- that — ORA-01927 — so this fixture leaves PUBLIC alone and grants the
-- application roles explicitly.)
begin
  for t in (select table_name from user_tables where table_name in ('ORGANIZATIONS', 'PROJECTS', 'ITEMS', 'AUTHORS_ONLY', 'ENTITIES', 'PROJECT_INVOICES', 'CRUD_ITEMS', 'AUTO_ITEMS')) loop
    execute immediate 'drop table "' || t.table_name || '" cascade constraints';
  end loop;
end;
/

begin
  for f in (select object_name from user_objects where object_type in ('FUNCTION', 'PROCEDURE') and object_name in ('GET_PROJECTS_BELOW', 'ADD_THEM')) loop
    execute immediate 'drop function "' || f.object_name || '"';
  end loop;
end;
/

begin execute immediate 'drop type project_table force'; exception when others then null; end;
/
begin execute immediate 'drop type project_row force'; exception when others then null; end;
/

create table authors_only (
  owner  varchar2(100) not null,
  secret varchar2(100) not null
)
/
create table items (id number(10) not null primary key)
/
insert into items (id) values (1)
/
insert into items (id) values (2)
/
insert into items (id) values (3)
/
insert into items (id) values (4)
/
insert into items (id) values (5)
/

create table organizations (
  id         number(10) not null primary key,
  name       varchar2(100) not null,
  referee    number(10) null,
  auditor    number(10) null,
  manager_id number(10) not null
)
/
insert into organizations (id, name, referee, auditor, manager_id) values (1, 'Referee Org', null, null, 1)
/
insert into organizations (id, name, referee, auditor, manager_id) values (2, 'Auditor Org', null, null, 2)
/
insert into organizations (id, name, referee, auditor, manager_id) values (3, 'Acme', 1, 2, 3)
/
insert into organizations (id, name, referee, auditor, manager_id) values (4, 'Umbrella', 1, 2, 4)
/
insert into organizations (id, name, referee, auditor, manager_id) values (5, 'Cyberdyne', 3, 4, 5)
/
insert into organizations (id, name, referee, auditor, manager_id) values (6, 'Oscorp', 3, 4, 6)
/

create table projects (
  id        number(10) not null primary key,
  name      varchar2(100) not null,
  client_id number(10) not null
)
/
insert into projects (id, name, client_id) values (1, 'Windows 7', 1)
/
insert into projects (id, name, client_id) values (2, 'Windows 10', 1)
/
insert into projects (id, name, client_id) values (3, 'IOS', 1)
/
insert into projects (id, name, client_id) values (4, 'OSX', 2)
/

create or replace type project_row as object (id number, name varchar2(100), client_id number)
/
create or replace type project_table as table of project_row
/
-- `EXECUTE` on the types is what puts them in the *login's* `all_types`,
-- `all_coll_types` and `all_type_attrs`: without it the pipelined function is
-- visible but its row columns are not, and the routine reads as unresolvable.
-- (PUBLIC's default EXECUTE is revoked with the routines at the end.)
grant execute on project_row to web_user, anon
/
grant execute on project_table to web_user, anon
/

create or replace function get_projects_below(id number) return project_table pipelined is
begin
  for r in (select id, name, client_id from projects where id < get_projects_below.id) loop
    pipe row (project_row(r.id, r.name, r.client_id));
  end loop;
  return;
end;
/
grant select on items to web_user, anon
/
grant insert, update, delete on items to web_user, anon
/
grant select on organizations to web_user, anon
/
grant insert, update, delete on organizations to web_user, anon
/
grant select on projects to web_user, anon
/
grant execute on get_projects_below to web_user, anon
/

-- AggregateFunctionsSpec: `entities` and `project_invoices`.
create table entities (id number primary key, name varchar2(100))
/
insert into entities (id, name) values (1, 'entity 1')
/
insert into entities (id, name) values (2, 'entity 2')
/
insert into entities (id, name) values (3, 'entity 3')
/
insert into entities (id, name) values (4, null)
/

create table project_invoices (
  id            number primary key,
  invoice_total number(19,4),
  project_id    number
)
/
insert into project_invoices (id, invoice_total, project_id) values (1, 100, 1)
/
insert into project_invoices (id, invoice_total, project_id) values (2, 200, 1)
/
insert into project_invoices (id, invoice_total, project_id) values (3, 500, 2)
/
insert into project_invoices (id, invoice_total, project_id) values (4, 700, 2)
/
insert into project_invoices (id, invoice_total, project_id) values (5, 1200, 3)
/
insert into project_invoices (id, invoice_total, project_id) values (6, 2000, 3)
/
insert into project_invoices (id, invoice_total, project_id) values (7, 100, 4)
/
insert into project_invoices (id, invoice_total, project_id) values (8, 4000, 4)
/

grant select on entities to web_user, anon
/
grant select on project_invoices to web_user, anon
/

-- CRUD fixture, plus the scalar routine RpcSpec calls.
-- An insert that names no key. Oracle has no multi-row `values`, so one
-- statement per row, each reporting its key through `returning … into`.
create table auto_items (id number generated by default as identity primary key, name varchar2(100) not null)
/
grant select, insert on auto_items to web_user, anon
/

-- Oracle 23ai has a real `boolean` column type; a `number(1)` would make this
-- fixture assert a different value (`0`) than the same case on every other
-- engine (`false`).
create table crud_items (id number primary key, name varchar2(100) not null, done boolean default false not null)
/
insert into crud_items (id, name, done) values (1, 'first', false)
/
insert into crud_items (id, name, done) values (2, 'second', false)
/
insert into crud_items (id, name, done) values (3, 'third', true)
/
create or replace function add_them(a number, b number) return number is
begin
  return a + b;
end;
/
grant select, insert, update, delete on crud_items to web_user, anon
/
-- New routines and types are executable by PUBLIC by default. The owner
-- cannot revoke that (ORA-01927 — only the grantor, the database, can), so
-- this fixture only grants them to the application roles by name; the
-- cross-spec suite connects as `web_user`/`anon`, not PUBLIC.
grant execute on add_them to web_user, anon
/
commit
/
