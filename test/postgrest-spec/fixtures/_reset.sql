-- The part of the upstream `database.sql` that matters for a re-load:
-- every fixture schema is dropped so the load is reproducible.
--
-- The database itself is created with `TEMPLATE template0`, so `public` does
-- not exist yet on the first run and `schema.sql` can create it. Dropping the
-- remaining schemas keeps re-runs working the same way.
--
-- A single `DROP SCHEMA ... CASCADE` is not enough on a database that has been
-- loaded before. Dropping `file_fdw` (installed into `test` by `schema.sql`)
-- leaves a `pg_proc` row behind that references the schema, and every later
-- drop aborts with `cache lookup failed for function <oid>`. `DROP SCHEMA`
-- also commits the objects it removed before it fails, so the abort leaves a
-- half-dropped schema: `private.labels` survives while `private.screens` does
-- not, `data.sql` then inserts `private.labels` on top of the old rows and
-- fails at its `(SELECT id FROM labels WHERE name = ...)` subquery, and every
-- table after that point — `touched_files` among them — stays empty.
--
-- So: drop each schema in its own transaction, swallow the failure, and then
-- strip whatever is still owned by a surviving schema before trying again.
--
-- `file_fdw` needs special handling because `schema.sql` installs it *into*
-- `test`: line 47 does `SET search_path = test, pg_catalog` and the
-- `create extension file_fdw` at line 1530 inherits it. (Upstream never hits
-- this — it builds the database once. We reload.) Dropping `test` while the
-- extension lives there leaves the dangling `pg_proc` row above and poisons
-- every later reload, so the extension is dropped first and re-created by the
-- next `schema.sql`.
\set ON_ERROR_STOP on

DO $$
DECLARE
  pass integer := 0;
  r record;
  remaining integer;
BEGIN
  BEGIN
    DROP EXTENSION IF EXISTS file_fdw CASCADE;
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  LOOP
    pass := pass + 1;

    FOR r IN SELECT nspname FROM pg_namespace
              WHERE nspname NOT LIKE 'pg\_%'
                AND nspname <> 'information_schema'
    LOOP
      BEGIN
        EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', r.nspname);
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END LOOP;

    SELECT count(*) INTO remaining FROM pg_namespace
     WHERE nspname NOT LIKE 'pg\_%'
       AND nspname <> 'information_schema';

    EXIT WHEN remaining = 0 OR pass >= 5;

    -- A schema survived the drop. Remove what it owns one object at a time so
    -- the next `DROP SCHEMA` has nothing left to cascade into. Partitions go
    -- before their parents: `car_models` and friends are partitioned tables
    -- whose `relkind` is 'p', and dropping a parent first fails on the child.
    FOR r IN
      SELECT c.relname, c.relkind, n.nspname
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname NOT LIKE 'pg\_%'
         AND n.nspname <> 'information_schema'
         AND c.relkind IN ('r', 'v', 'm', 'p', 'f', 'S')
       ORDER BY CASE c.relkind WHEN 'v' THEN 0 WHEN 'm' THEN 1
                               WHEN 'r' THEN 2 WHEN 'f' THEN 3
                               WHEN 'p' THEN 4 ELSE 5 END
    LOOP
      BEGIN
        EXECUTE format('DROP %s IF EXISTS %I.%I CASCADE',
          CASE r.relkind WHEN 'v' THEN 'VIEW'
                         WHEN 'm' THEN 'MATERIALIZED VIEW'
                         WHEN 'f' THEN 'FOREIGN TABLE'
                         WHEN 'S' THEN 'SEQUENCE'
                         ELSE 'TABLE' END,
          r.nspname, r.relname);
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END LOOP;

    -- Composite types ('c') survive the table drops that used them, and a
    -- schema holding one cannot be dropped.
    FOR r IN
      SELECT t.typname, n.nspname
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname NOT LIKE 'pg\_%'
         AND n.nspname <> 'information_schema'
         AND t.typtype = 'c'
    LOOP
      BEGIN
        EXECUTE format('DROP TYPE IF EXISTS %I.%I CASCADE', r.nspname, r.typname);
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END LOOP;

    FOR r IN
      SELECT p.oid, p.proname, n.nspname
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT LIKE 'pg\_%'
         AND n.nspname <> 'information_schema'
    LOOP
      BEGIN
        EXECUTE format('DROP ROUTINE IF EXISTS %I.%I(%s) CASCADE',
          r.nspname, r.proname, pg_get_function_identity_arguments(r.oid));
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END LOOP;

    -- Last resort for the `pg_proc` row the earlier `file_fdw` drops leave
    -- behind: a `pg_depend` entry pointing at a function that no longer exists.
    -- Nothing references such a row, but it makes `DROP SCHEMA` abort, so it
    -- is deleted directly. This touches a system catalogue; it is safe only
    -- for rows whose object is already gone, which the `NOT EXISTS` enforces.
    DELETE FROM pg_depend d
     WHERE d.classid = 'pg_proc'::regclass
       AND d.refclassid = 'pg_namespace'::regclass
       AND d.refobjid IN (SELECT oid FROM pg_namespace
                           WHERE nspname NOT LIKE 'pg\_%'
                             AND nspname <> 'information_schema')
       AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = d.objid);
  END LOOP;

  IF remaining > 0 THEN
    RAISE EXCEPTION 'could not drop every fixture schema; % left', remaining;
  END IF;
END $$;
