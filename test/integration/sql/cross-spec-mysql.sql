-- Cross-engine PostgREST-spec fixture: MySQL / MariaDB spelling.
-- See cross-spec-postgres.sql for what the tables model.

drop table if exists organizations;
drop table if exists projects;
drop table if exists items;
drop table if exists authors_only;
drop table if exists entities;
drop table if exists project_invoices;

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

grant select, insert, update, delete on items to 'web_user'@'%';
grant select, insert, update, delete on organizations to 'web_user'@'%';
grant select on projects to 'web_user'@'%';
grant select, insert, update, delete on authors_only to 'web_user'@'%';
grant select on entities to 'web_user'@'%';
grant select on project_invoices to 'web_user'@'%';

-- AggregateFunctionsSpec: `entities` and `project_invoices`.
create table entities (id int primary key, name varchar(100));
insert into entities (id, name) values (1, 'entity 1'), (2, 'entity 2'), (3, 'entity 3'), (4, null);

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
