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

-- PostgreSQL grants EXECUTE on a new function to PUBLIC by default, and the
-- helpers read the request's JWT claims: revoke that default explicitly, then
-- grant EXECUTE to the application roles only (the roles the API's tokens ask
-- for and the login, which call them from policies, views and RPC routines).
-- PUBLIC would let any role in the database read the claims of the session it
-- runs in, and `extensions` is a shared schema (PostGIS, Supabase extensions)
-- so only the helpers defined here are touched -- `all functions` would also
-- revoke routines this file does not own.
--
--   create role anon nologin;
--   create role web_user nologin;
--   create role authenticator login password '…';
--   grant anon, web_user to authenticator;
--
--   grant usage on schema extensions to anon, web_user;
--   grant execute on function extensions.anygrest_claims() to anon, web_user;
--   grant execute on function extensions.anygrest_claim(text) to anon, web_user;
--   grant execute on function extensions.anygrest_role() to anon, web_user;
--
-- `authenticator` switches to `anon`/`web_user` with `set local role` before a
-- policy runs, so it needs no EXECUTE of its own (grant it only if the login
-- calls a helper before switching role).
revoke all on function extensions.anygrest_claims() from public;
revoke all on function extensions.anygrest_claim(text) from public;
revoke all on function extensions.anygrest_role() from public;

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
--   -- The policy calls a helper as the requesting role, so that role needs
--   -- EXECUTE (and USAGE on the schema); `anon` too when it reads the table:
--   grant usage on schema extensions to anon, web_user;
--   grant execute on function extensions.anygrest_claim(text) to anon, web_user;
