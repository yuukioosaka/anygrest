-- anygrest × PostgreSQL: a complete PostgREST-compatible setup
--
-- Use this as a template for "full compatibility" with PostgREST: the same
-- roles, the same request variables, the same row level security.
--
--   psql -d app -f examples/postgres/schema.sql
--
-- Then run the server against it (see server.ts in this folder):
--
--   DATABASE_URL=postgres://authenticator:authenticator@localhost/app \
--   JWT_SECRET="$(openssl rand -hex 32)" node dist/src/server.js
--
--   TOKEN=$(node -e "…")  # any HS256 token, see server.ts
--   curl -H "Authorization: Bearer $TOKEN" "http://localhost:3000/posts?select=id,title"

-- 1. PostgREST-style roles ---------------------------------------------------
-- `authenticator` logs in and may assume the other roles; requests run as the
-- role named in the JWT (`set local role`, applied by anygrest per request).

create role authenticator login password 'authenticator';
create role anon nologin;
create role web_user nologin;

grant anon, web_user to authenticator;

-- 2. Schema ------------------------------------------------------------------

create table users (
  id         serial primary key,
  name       text not null,
  email      text not null unique,
  created_at timestamptz not null default now()
);

create table posts (
  id         serial primary key,
  owner      text not null,                       -- holds the JWT `sub`
  title      text not null,
  body       text,
  published  boolean not null default false,
  created_at timestamptz not null default now()
);

create table comments (
  id      serial primary key,
  post_id integer not null references posts(id) on delete cascade,
  author  text not null,
  body    text not null
);

insert into users (name, email) values
  ('Ada Lovelace', 'ada@example.com'),
  ('Alan Turing', 'alan@example.com');

insert into posts (owner, title, body, published) values
  ('user-1', 'Intro to PostgREST', 'Query your database over HTTP', true),
  ('user-1', 'Notes on SQL', null, false),
  ('user-2', 'On Computable Numbers', 'Halting problem', true);

insert into comments (post_id, author, body) values
  (1, 'Alan', 'Great read!'),
  (1, 'Grace', 'Very useful.'),
  (3, 'Ada', 'Fascinating.');

-- 3. Request-context helpers -------------------------------------------------
-- anygrest sets the PostgREST variables inside the request transaction:
--   request.jwt.claims, request.method, request.path, request.headers,
--   request.cookies, timezone — then `set local role "<role from the JWT>"`.

create schema if not exists extensions;

create or replace function extensions.anygrest_claims()
returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;

create or replace function extensions.anygrest_claim(claim text)
returns text language sql stable as $$
  select extensions.anygrest_claims() ->> claim;
$$;

-- The policies below call the helpers as the requesting role (`anon` /
-- `web_user`): it needs USAGE on the schema and EXECUTE on the functions.
-- EXECUTE is granted to PUBLIC by default, so revoke it first, as
-- `sql/postgres.sql` does.
grant usage on schema extensions to anon, web_user;
revoke all on function extensions.anygrest_claims() from public;
revoke all on function extensions.anygrest_claim(text) from public;
grant execute on function extensions.anygrest_claims() to anon, web_user;
grant execute on function extensions.anygrest_claim(text) to anon, web_user;

-- 4. Row level security ------------------------------------------------------

alter table posts    enable row level security;
alter table comments enable row level security;

-- Anyone may read published posts; the owner also sees their own drafts.
create policy posts_read on posts
  for select to anon, web_user
  using (published or owner = extensions.anygrest_claim('sub'));

create policy posts_write on posts
  for all to web_user
  using (owner = extensions.anygrest_claim('sub'))
  with check (owner = extensions.anygrest_claim('sub'));

create policy comments_read on comments
  for select to anon, web_user
  using (true);

create policy comments_write on comments
  for insert to web_user
  with check (author = extensions.anygrest_claim('sub'));

grant usage on schema public to anon, web_user;
grant select on users to anon, web_user;
grant select, insert, update, delete on posts to web_user;
grant select, insert, update, delete on comments to web_user;
grant usage, select on all sequences in schema public to web_user;

-- 5. Optional: keep the schema cache fresh after DDL
--
--   notify pgrst, 'reload schema';   -- PostgREST
--   -- anygrest: call `await anygrest.reload()` or restart the process.
