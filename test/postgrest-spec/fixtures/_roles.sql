-- `roles.sql` from the upstream fixtures, with the final `GRANT ... TO
-- :"PGUSER"` made explicit.
--
-- Upstream connects as `Postgrest_Test_Authenticator`, so `:"PGUSER"` is that
-- role. This loader connects as `postgres`, so the grant names the role it
-- actually needs: the login anygrest uses to switch to the roles a JWT asks
-- for (`set local role`), which is the PostgREST `authenticator` model.
\set ON_ERROR_STOP on

DROP ROLE IF EXISTS postgrest_test_anonymous, postgrest_test_default_role, postgrest_test_author, postgrest_test_superuser;
CREATE ROLE postgrest_test_anonymous;
CREATE ROLE postgrest_test_default_role;
CREATE ROLE postgrest_test_author;
CREATE ROLE postgrest_test_superuser WITH SUPERUSER;

GRANT postgrest_test_anonymous, postgrest_test_default_role, postgrest_test_author, postgrest_test_superuser TO "Postgrest_Test_Authenticator";
