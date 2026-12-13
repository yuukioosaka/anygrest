-- PostgREST-spec fixtures, reduced to what the cross-engine runner replays.
--
-- These are the tables the upstream suite's examples address, written in each
-- engine's own spelling. They exist so that a *portable* example -- one whose
-- expectation does not depend on PostgreSQL -- can be replayed off PostgreSQL
-- and compared to the same expected body upstream asserts.
--
-- `test/integration/cross-spec.ts` is the consumer; this file is the fixture.
-- Every table is dropped and rebuilt, so the runner can reload between engines.

-- Upstream (test/spec/fixtures/schema.sql):
--   organizations(id, name, referee int, auditor int, manager_id int) with
--   organizations_referee_fkey2 / _auditor_fkey2 self-references.
-- Only `referee` and `auditor` are nullable, which is what NullsStripSpec reads.

-- ---------------------------------------------------------------- PostgreSQL
-- Anygrest connects as `authenticator`, so the tables live in a schema it can
-- read and the JWT role is granted on them.

drop schema if exists spec cascade;
create schema spec;
grant usage on schema spec to public;

create table spec.organizations (
  id         integer primary key,
  name       text not null,
  referee    integer null,
  auditor    integer null,
  manager_id integer not null
);
alter table spec.organizations
  add constraint organizations_referee_fkey2 foreign key (referee) references spec.organizations (id),
  add constraint organizations_auditor_fkey2 foreign key (auditor) references spec.organizations (id),
  add constraint organizations_manager_fkey2 foreign key (manager_id) references spec.organizations (id);

insert into spec.organizations (id, name, referee, auditor, manager_id) values
  (1, 'Referee Org', null, null, 1),
  (2, 'Auditor Org', null, null, 2),
  (3, 'Acme', 1, 2, 3),
  (4, 'Umbrella', 1, 2, 4),
  (5, 'Cyberdyne', 3, 4, 5),
  (6, 'Oscorp', 3, 4, 6);

-- Upstream `items` is a one-column table, read by RawOutputTypesSpec.
create table spec.items (id integer primary key);
insert into spec.items (id) values (1), (2), (3), (4), (5);

-- ErrorSpec's JWT case reads `/authors_only`: the 401 is decided before the
-- table is looked up, but the table still has to exist for the case to be
-- the one upstream wrote.
create table spec.authors_only (
  owner  varchar(100) not null,
  secret varchar(100) not null
);

grant select, insert, update, delete on all tables in schema spec to public;
grant usage, select on all sequences in schema spec to public;

-- RawOutputTypesSpec calls `/rpc/get_projects_below?id=3`, which upstream
-- defines over `projects`. The cross-engine fixture carries the routine but
-- not the whole projects table: the example asserts the *JSON* the routine
-- answers for two rows, so a two-row table with the same shape is enough.
create table spec.projects (
  id        integer primary key,
  name      text not null,
  client_id integer not null
);
insert into spec.projects (id, name, client_id) values
  (1, 'Windows 7', 1),
  (2, 'Windows 10', 1),
  (3, 'IOS', 1),
  (4, 'OSX', 2);
grant select on spec.projects to public;

create or replace function spec.get_projects_below(id integer) returns setof spec.projects as $$
  select * from spec.projects where projects.id < $1 order by id
$$ language sql stable;
grant execute on function spec.get_projects_below(integer) to public;

-- ---------------------------------------------------------------- aggregates
-- AggregateFunctionsSpec addresses `entities` and `project_invoices`. Both are
-- scalar-only, so every engine can host them; the numeric columns are the ones
-- upstream sums, and `count()` only needs a row set.

create table spec.entities (id integer primary key, name text);
insert into spec.entities (id, name) values (1, 'entity 1'), (2, 'entity 2'), (3, 'entity 3'), (4, null);

create table spec.project_invoices (
  id            integer primary key,
  invoice_total numeric,
  project_id    integer
);
insert into spec.project_invoices (id, invoice_total, project_id) values
  (1, 100, 1), (2, 200, 1), (3, 500, 2), (4, 700, 2),
  (5, 1200, 3), (6, 2000, 3), (7, 100, 4), (8, 4000, 4);

grant select on spec.entities, spec.project_invoices to public;

-- ---------------------------------------------------------------- CRUD / RPC
-- `crud_items` is a plain table the write specs mutate; `InsertSpec`,
-- `UpdateSpec` and `DeleteSpec` all address a table of this shape, and the
-- runner rolls every request back (`db-tx-rollback-all`), so the seed rows are
-- what each case starts from.
create table spec.crud_items (
  id   integer primary key,
  name text not null,
  done boolean not null default false
);
insert into spec.crud_items (id, name, done) values
  (1, 'first', false), (2, 'second', false), (3, 'third', true);

-- An insert that names no key: the engine reports the new one per row, and a
-- multi-row write is one statement per row on every engine but PostgreSQL and
-- CockroachDB, so the keys have to be collected from every result
-- (`InsertSpec` "accepts an array of rows").
create table spec.auto_items (
  id   integer generated by default as identity primary key,
  name text not null
);
grant select, insert on spec.auto_items to public;

-- RpcSpec: a scalar routine and one that returns a row set.
create function spec.add_them(a integer, b integer) returns integer
language sql immutable as $$ select a + b $$;

grant select, insert, update, delete on spec.crud_items to public;
grant execute on function spec.add_them(integer, integer) to public;
