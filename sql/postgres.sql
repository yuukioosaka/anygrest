-- anygrest — PostgreSQL request-context helpers
--
-- anygrest stores the PostgREST variables itself (inside the request
-- transaction, see below), so this file is optional: it only adds convenience
-- functions for policies and triggers.
--
-- Variables set for every request, exactly as PostgREST does it:
--
--   select set_config('request.jwt.claims', '<claims JSON>', true)
--        , set_config('request.method',     'GET', true)
--        , set_config('request.path',       '/posts?select=id', true)
--        , set_config('request.headers',    '<headers JSON>', true)
--        , set_config('request.cookies',    '<cookies JSON>', true)
--        , set_config('timezone',           '<Prefer: timezone>', true);
--   set local role "authenticated";
--
-- Everything is transaction-local, so the settings become '' after commit,
-- which is exactly the PostgREST behaviour.
--
-- Read them with the built-ins:
--
--   current_setting('request.jwt.claims', true)::json -> 'email'
--   current_setting('request.method', true)
--
-- …or with the functions below, which return NULL instead of '' after commit.

create schema if not exists extensions;

create or replace function extensions.anygrest_claims()
returns jsonb
language sql
stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;

create or replace function extensions.anygrest_claim(claim text)
returns jsonb
language sql
stable
as $$
  select extensions.anygrest_claims() -> claim;
$$;

create or replace function extensions.anygrest_role()
returns text
language sql
stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'role';
$$;

-- Only the helpers defined here: `extensions` is a shared schema (PostGIS,
-- Supabase extensions) and `all functions` would also expose (or in a
-- re-run, revoke from PUBLIC) routines this file does not own.
grant usage on schema extensions to public;
grant execute on function extensions.anygrest_claims() to public;
grant execute on function extensions.anygrest_claim(text) to public;
grant execute on function extensions.anygrest_role() to public;

-- Example policy using the context:
--
--   create table posts (id serial primary key, owner text not null, title text);
--
--   alter table posts enable row level security;
--
--   create policy posts_owner on posts
--     using (owner = extensions.anygrest_claim('sub') #>> '{}')
--     with check (owner = extensions.anygrest_claim('sub') #>> '{}');
--
--   grant select, insert, update, delete on posts to web_user;
--   -- Let web_user assume the role it is granted:
--   grant web_user to authenticator;
