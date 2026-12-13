-- Cross-engine PostgREST-spec fixture: CockroachDB spelling.
-- See cross-spec-postgres.sql for what the tables model.

drop table if exists organizations cascade;
drop table if exists projects cascade;
drop table if exists items cascade;
drop table if exists authors_only cascade;

create table items (id int primary key);
insert into items (id) values (1), (2), (3), (4), (5);

create table organizations (
  id         int primary key,
  name       string not null,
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
  name      string not null,
  client_id int not null
);
insert into projects (id, name, client_id) values
  (1, 'Windows 7', 1),
  (2, 'Windows 10', 1),
  (3, 'IOS', 1),
  (4, 'OSX', 2);

-- CockroachDB carries set-returning functions, so this one ports as it is.
create or replace function public.get_projects_below(id int) returns setof public.projects as $$
  select * from public.projects where projects.id < $1 order by id
$$ language sql stable;

create table authors_only (
  owner  string not null,
  secret string not null
);

grant select, insert, update, delete on items to anon;
grant select, insert, update, delete on organizations to anon;
grant select on projects to anon;
grant execute on function public.get_projects_below(int) to anon;
