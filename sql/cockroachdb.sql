-- anygrest — CockroachDB request-context helpers
--
-- CockroachDB speaks the PostgreSQL wire protocol but is stricter about custom
-- GUCs: `request.*` settings may be rejected depending on version and cluster
-- settings. anygrest detects this and falls back to `anygrest.*` GUCs
-- (transaction-local in both cases), so policies should read through the
-- helpers below, which work either way:
--
--   select set_config('request.jwt.claims', '<claims JSON>', true);   -- preferred
--   select set_config('anygrest.jwt_claims', '<claims JSON>', true);  -- fallback
--   set local role "app_user";

create schema if not exists extensions;

create or replace function extensions.anygrest_claims()
returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), ''),
    nullif(current_setting('anygrest.jwt_claims', true), ''),
    '{}'
  )::jsonb;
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
  select extensions.anygrest_claims() ->> 'role';
$$;

create or replace function extensions.anygrest_request_method()
returns text
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.method', true), ''),
    nullif(current_setting('anygrest.request_method', true), '')
  );
$$;

-- New functions are executable by PUBLIC by default, and the helpers read the
-- request's JWT claims: revoke that default explicitly, then grant EXECUTE to
-- the application roles only (the roles the API's tokens ask for, e.g.
-- `anon`, `web_user`). PUBLIC would let any role in the cluster read the
-- claims of the session it runs in. `extensions` is a shared schema, so only
-- the helpers defined here are touched -- `all functions` would also revoke
-- routines this file does not own.
--
--   create role anon;
--   create role web_user;
--   grant anon, web_user to root;   -- or to the login anygrest connects as
--
--   grant usage on schema extensions to anon, web_user;
--   grant execute on function extensions.anygrest_claims() to anon, web_user;
--   grant execute on function extensions.anygrest_claim(text) to anon, web_user;
--   grant execute on function extensions.anygrest_role() to anon, web_user;
--   grant execute on function extensions.anygrest_request_method() to anon, web_user;
--
-- Like PostgreSQL, the login switches to the requesting role with
-- `set local role` before a policy or view calls a helper, so it needs no
-- EXECUTE of its own (grant it only if the login calls a helper directly).
revoke all on function extensions.anygrest_claims() from public;
revoke all on function extensions.anygrest_claim(text) from public;
revoke all on function extensions.anygrest_role() from public;
revoke all on function extensions.anygrest_request_method() from public;

-- Example: a view that reads the request claims. The role querying it needs
-- USAGE on `extensions` and EXECUTE on the helpers (see the grants above).
--
--   create view my_posts as
--     select * from posts
--     where owner = extensions.anygrest_claim('sub') #>> '{}';
--
--   grant select on my_posts to web_user;
--   grant usage on schema extensions to web_user;
--   grant execute on function extensions.anygrest_claim(text) to web_user;
