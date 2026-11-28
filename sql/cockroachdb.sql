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
