-- Fixture for the PostgreSQL integration test.
--
-- Mirrors the PostgREST role model: `authenticator` logs in and nothing else,
-- requests are impersonated with `set local role`, and RLS policies read the
-- request variables (`request.jwt.claims`, `request.method`) that anygrest (and
-- PostgREST) install in the transaction.
--
-- Re-runnable (drops the `api` schema and the three roles first).

-- 1. Roles -------------------------------------------------------------------

drop schema if exists api cascade;

do $$
declare
  role_name text;
begin
  for role_name in select unnest(array['authenticator', 'web_user', 'anon']) loop
    begin
      execute format('revoke all on schema public from %I', role_name);
    exception when others then null;
    end;
    begin
      execute format('reassign owned by %I to postgres', role_name);
    exception when others then null;
    end;
    if exists (select 1 from pg_roles where rolname = role_name) then
      begin
        execute format('drop owned by %I cascade', role_name);
      exception when others then null;
      end;
      execute format('drop role %I', role_name);
    end if;
  end loop;
end
$$;

create role anon nologin;
create role web_user nologin;
create role authenticator login password 'authenticator';

grant anon, web_user to authenticator;
grant usage on schema public to anon, web_user;

-- 2. Schema ------------------------------------------------------------------

create schema api;
grant usage on schema api to anon, web_user;

create table api.users (
  id         serial primary key,
  name       text not null,
  email      text not null unique,
  created_at timestamptz not null default now(),
  profile    jsonb
);

create table api.posts (
  id        serial primary key,
  owner     text not null,
  title     text not null,
  body      text,
  published boolean not null default false
);

create table api.comments (
  id      serial primary key,
  post_id integer not null references api.posts (id),
  body    text not null
);

create index posts_owner_idx on api.posts (owner);

-- Side-effect target for the volatile `api.bump` routine (section 4). It is
-- kept out of `api.posts` because `reads` asserts the seeded post titles, and
-- bumping row 1 would make the suite depend on how often it has run.
create table api.rpc_hits (
  id   integer primary key,
  hits integer not null default 0
);

insert into api.rpc_hits (id) values (1);

insert into api.users (name, email, profile) values
  ('Ada Lovelace', 'ada@example.com', '{"city": "London", "tags": ["math"]}'),
  ('Alan Turing', 'alan@example.com', null),
  ('Grace Hopper', 'grace@example.com', null);

insert into api.posts (owner, title, body, published) values
  ('user-1', 'Hello', 'first', true),
  ('user-2', 'Second', 'second', true),
  ('user-1', 'Draft', 'wip', false);

insert into api.comments (post_id, body) values
  (1, 'nice'),
  (1, 'thanks'),
  (3, 'wip');

-- 3. Grants and RLS ----------------------------------------------------------

grant select on api.users to anon, web_user;
grant select, insert, update, delete on api.posts to web_user;
grant select on api.posts to anon;
grant select on api.comments to anon, web_user;
grant usage, select on all sequences in schema api to anon, web_user;
-- `api.bump` runs as the request role (`web_user`); UPDATE with RETURNING
-- needs SELECT on the returned key too.
grant select, update on api.rpc_hits to web_user;

alter table api.posts enable row level security;

-- Anonymous visitors only see published posts.
create policy posts_anon_read on api.posts
  for select to anon
  using (published);

-- The integration test writes with a token (so as `web_user`) when it has one
-- and without a token (so as `anon`) otherwise, which mirrors PostgREST's
-- "anonymous writes are allowed only if the role may write" rule.
grant insert, update, delete on api.posts to anon;

-- Writes require a claims `sub`: tests write rows they own, and a request
-- without a token cannot prove ownership.
create policy posts_anon_write on api.posts
  for all to anon
  using (owner = (current_setting('request.jwt.claims', true)::json ->> 'sub'))
  with check (owner = (current_setting('request.jwt.claims', true)::json ->> 'sub'));

-- Authenticated users see every published post plus their own drafts.
create policy posts_user_read on api.posts
  for select to web_user
  using (published or owner = (current_setting('request.jwt.claims', true)::json ->> 'sub'));

-- They may only write rows they own.
create policy posts_user_insert on api.posts
  for insert to web_user
  with check (owner = (current_setting('request.jwt.claims', true)::json ->> 'sub'));

create policy posts_user_update on api.posts
  for update to web_user
  using (owner = (current_setting('request.jwt.claims', true)::json ->> 'sub'))
  with check (owner = (current_setting('request.jwt.claims', true)::json ->> 'sub'));

create policy posts_user_delete on api.posts
  for delete to web_user
  using (owner = (current_setting('request.jwt.claims', true)::json ->> 'sub'));

-- 4. Functions (/rpc) --------------------------------------------------------

create or replace function api.add(a integer, b integer) returns integer
  language sql immutable as $$ select a + b $$;

create or replace function api.greet(name text) returns text
  language sql stable as $$ select 'hello ' || name $$;

create or replace function api.defaulted(name text, suffix text default '!') returns text
  language sql stable as $$ select name || suffix $$;

create or replace function api.published_posts() returns setof api.posts
  language sql stable as $$ select * from api.posts where published $$;

create or replace function api.bump(id integer) returns integer
  language plpgsql volatile as $$
  begin
    update api.rpc_hits set hits = hits + 1 where rpc_hits.id = bump.id returning rpc_hits.id into bump.id;
    return bump.id;
  end $$;

grant execute on all functions in schema api to anon, web_user;

-- `db-pre-request` hook: records that it ran and rejects the request when the
-- `x-anygrest-reject` header is present.
create or replace function api.pre_request() returns void
  language plpgsql security definer as $$
  begin
    if current_setting('request.headers', true)::json ->> 'x-anygrest-reject' is not null then
      raise exception 'blocked by pre-request' using errcode = '42501';
    end if;
    perform set_config('request.marker', 'pre-request', true);
  end $$;

grant execute on function api.pre_request() to anon, web_user;
