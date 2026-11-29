-- The connection role has to reach the schema the `db-pre-request` routines
-- live in. The fixtures grant the API roles their privileges on tables, but
-- nothing grants schema usage to the login anygrest connects as, so that is
-- added here (idempotent, safe after every fixture reload).
\set ON_ERROR_STOP on

GRANT USAGE ON SCHEMA test TO "Postgrest_Test_Authenticator";
GRANT USAGE ON SCHEMA public TO "Postgrest_Test_Authenticator";
