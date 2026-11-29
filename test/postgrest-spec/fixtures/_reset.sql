-- The part of the upstream `database.sql` that matters for a re-load:
-- every fixture schema is dropped so the load is reproducible.
--
-- The database itself is created with `TEMPLATE template0`, so `public` does
-- not exist yet on the first run and `schema.sql` can create it. Dropping the
-- remaining schemas keeps re-runs working the same way.
\set ON_ERROR_STOP on

DROP SCHEMA IF EXISTS public, test, private, postgrest, jwt, تست, extensions, v1, v2 CASCADE;
