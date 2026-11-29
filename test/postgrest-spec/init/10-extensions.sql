-- A clean database for the PostgREST spec port.
--
-- Startup only enables the server extension the upstream suite assumes
-- (`postgis`; `schema.sql` does `CREATE EXTENSION postgis WITH SCHEMA
-- extensions`). No table, role or schema of the fixtures is created here: the
-- loader in `test/spec/fixtures` owns them, so the database stays reproducible.
--
-- `app` is recreated from template0 explicitly, because `schema.sql` starts
-- with `CREATE SCHEMA public` and a template1-derived database already has it.
--
-- `CREATE EXTENSION` needs superuser, and the fixtures also create trusted
-- extensions (`pgcrypto`, `ltree`, `isn`) and roles, so nothing is locked down
-- at this stage.
--
-- `pg_safeupdate` is *not* a regular extension: it is a preloadable module the
-- suite loads per session with `LOAD 'safeupdate'`. The image ships the module
-- and a matching control file (`Dockerfile`), but nothing has to be created in
-- the database for it.

\set ON_ERROR_STOP on

-- The entrypoint creates `POSTGRES_DB` from template1, which always carries a
-- `public` schema, while `schema.sql` needs to create it. Recreate both fixture
-- databases from template0 instead (they hold nothing yet).
\connect postgres
DROP SCHEMA public CASCADE;
\connect app
DROP SCHEMA public CASCADE;

-- Without `public`, PostgreSQL has no default schema: extensions need a home.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS postgis SCHEMA extensions;

-- The login anygrest connects as (`authenticator` in PostgREST terms). Matches
-- `PGUSER` of the upstream nix test harness: no attribute, so it cannot act on
-- its own and only `set local role` into the roles a JWT asks for.
CREATE ROLE "Postgrest_Test_Authenticator" LOGIN NOINHERIT CREATEDB PASSWORD 'postgres';

-- `db-pre-request` (`test.load_safeupdate`, PgSafeUpdateSpec.hs) runs as the
-- connection role, so it needs to reach the function's schema.
CREATE SCHEMA IF NOT EXISTS test;
GRANT USAGE ON SCHEMA test TO "Postgrest_Test_Authenticator";
