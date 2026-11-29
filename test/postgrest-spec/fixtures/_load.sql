-- Mirrors the upstream `test/spec/fixtures/load.sql` for the anygrest port.
--
-- Upstream runs (nix/tools/withTools.nix) with `PGUSER=Postgrest_Test_Authenticator`,
-- `PGDATABASE=postgres` and `PGOPTIONS='-c search_path=public,test'`:
--
--   orioledb.sql, database.sql, roles.sql, schema.sql, jwt.sql,
--   jsonschema.sql, privileges.sql, data.sql
--
-- Two steps cannot run unchanged when the loader connects as a superuser
-- instead of as `postgres` (which is how this stack connects), so they are
-- replaced here:
--
--   database.sql  only needs `DROP SCHEMA public CASCADE`, which `_reset.sql`
--                 does, plus the database-level JWT default applied at the end.
--   roles.sql     ends with `GRANT ... TO :"PGUSER"`, i.e. to whichever role
--                 loaded the fixtures; `_roles.sql` grants explicitly.
--
-- `_post_load.sql` then gives the connection role the schema usage it needs.
--
-- Everything else is the upstream file, unmodified.

\set ON_ERROR_STOP on

\ir _reset.sql
\ir _roles.sql
\ir schema.sql
\ir jwt.sql
\ir jsonschema.sql
\ir privileges.sql
\ir data.sql
\ir _post_load.sql

ALTER DATABASE postgres SET request.jwt.claim.id = '-1';
