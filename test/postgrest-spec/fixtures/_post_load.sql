-- The connection role has to reach the schema the `db-pre-request` routines
-- live in. The fixtures grant the API roles their privileges on tables, but
-- nothing grants schema usage to the login anygrest connects as, so that is
-- added here (idempotent, safe after every fixture reload).
\set ON_ERROR_STOP on

GRANT USAGE ON SCHEMA test TO "Postgrest_Test_Authenticator";
GRANT USAGE ON SCHEMA public TO "Postgrest_Test_Authenticator";

-- Leave the database fit for the *next* reload.
--
-- `schema.sql:3835` deliberately rewrites a `pg_proc` oid onto a table's oid to
-- test a collision (PostgREST issue #4052). That leaves one `pg_depend` row
-- (`classid = pg_proc`, pointing at `test`) whose object no longer exists, and
-- `DROP SCHEMA test CASCADE` aborts with `cache lookup failed for function`
-- because of it -- *after* committing the objects it already removed. The abort
-- is what leaves the half-dropped schema `_reset.sql` warns about.
--
-- `_reset.sql` deletes this row, but it runs before `schema.sql` recreates it,
-- and its own call sits at the bottom of a loop that exits early on success, so
-- the row survived every clean reload. Stripping it here, once the load is done,
-- is what actually keeps the database reloadable.
DELETE FROM pg_depend d
 WHERE d.classid = 'pg_proc'::regclass
   AND d.refclassid = 'pg_namespace'::regclass
   AND d.refobjid IN (SELECT oid FROM pg_namespace
                       WHERE nspname NOT LIKE 'pg\_%'
                         AND nspname <> 'information_schema')
   AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = d.objid);
