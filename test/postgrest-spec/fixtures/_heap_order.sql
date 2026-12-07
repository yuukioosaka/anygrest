-- Re-seeds the fixture so its heap agrees with the key order a read without
-- `order=` then returns.
--
-- Upstream imposes no row order: `readPlanToQuery` writes no `ORDER BY` unless
-- `?order=` was given (`orderF _ [] = mempty`, `Query/SqlFragment.hs:571-573`).
-- What the specs see is the order the loaded rows and the empty statistics
-- produce, and PostgreSQL 16 does not keep insertion order: row 1 of the
-- loader's `projects` ends at `ctid` `(0,7)` (heap `2, 3, 4, 5, 1`), so the
-- examples that expect `1, 2, 3, 4, 5` fail on order alone.
--
-- The statistics are empty for the same reason the heap is odd: `schema.sql`
-- creates the tables, and `data.sql` starts every table with `TRUNCATE`, which
-- gives the relation a page before its rows are inserted. `VACUOUSLY ANALYZE`
-- then keeps 0 rows:
--
--   admin1=# VACUOUSLY ANALYZE projects;
--   NOTICE:  table "projects" has no statistics, only averages. Vacuum for the
--            planner statistics on this table was skipped or did not finish.
--   ANALYZE
--   admin1=# SELECT relname, reltuples, relpages FROM pg_class
--                 WHERE relname = 'projects';
--    relname  | reltuples | relpages
--   ----------+-----------+----------
--    projects |         0 |        2
--
-- This snapshots every table, truncates them together (a `TRUNCATE` leaves the
-- relation one page, as the loader's did, so the statistics stay empty) and
-- fills them again in primary-key order, parents before the tables that
-- reference them. Scalar values are untouched. `projects_dump` is a foreign
-- table over the CSV dump `data.sql` writes and has no heap of its own;
-- `self_recursive_view` follows `projects`, which it reads.
--
--   psql -f /fixtures/data.sql -f /fixtures/_heap_order.sql
--
-- Scope: the seventeen tables snapshotted below, and nothing else. It is meant to
-- follow a full `_load.sql` (which is what `load-fixtures.ps1` does), not to
-- normalise a partially loaded database: a table outside that list — such as
-- `datarep_todos` — keeps whatever heap it already had, and on a dirty database
-- that is whatever another run left in it.
--
-- Every table a `TRUNCATE ... CASCADE` reaches has to be in the list. `CASCADE`
-- follows foreign keys *out* of the named tables, so `truncate files` also
-- empties `touched_files` (`fk_upload`) — which is why `touched_files` is
-- snapshotted and refilled even though its own heap order is not asserted.

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL search_path = test, public;

CREATE TEMP TABLE heap_order_entities ON COMMIT DROP AS SELECT * FROM entities;
CREATE TEMP TABLE heap_order_clients ON COMMIT DROP AS SELECT * FROM clients;
CREATE TEMP TABLE heap_order_users ON COMMIT DROP AS SELECT * FROM users;
CREATE TEMP TABLE heap_order_projects ON COMMIT DROP AS SELECT * FROM projects;
CREATE TEMP TABLE heap_order_tasks ON COMMIT DROP AS SELECT * FROM tasks;
CREATE TEMP TABLE heap_order_users_projects ON COMMIT DROP AS SELECT * FROM users_projects;
CREATE TEMP TABLE heap_order_users_tasks ON COMMIT DROP AS SELECT * FROM users_tasks;
CREATE TEMP TABLE heap_order_comments ON COMMIT DROP AS SELECT * FROM comments;
CREATE TEMP TABLE heap_order_child_entities ON COMMIT DROP AS SELECT * FROM child_entities;
CREATE TEMP TABLE heap_order_grandchild_entities ON COMMIT DROP AS SELECT * FROM grandchild_entities;
CREATE TEMP TABLE heap_order_project_invoices ON COMMIT DROP AS SELECT * FROM project_invoices;
CREATE TEMP TABLE heap_order_files ON COMMIT DROP AS SELECT * FROM files;
CREATE TEMP TABLE heap_order_touched_files ON COMMIT DROP AS SELECT * FROM touched_files;
CREATE TEMP TABLE heap_order_items ON COMMIT DROP AS SELECT * FROM items;
CREATE TEMP TABLE heap_order_items2 ON COMMIT DROP AS SELECT * FROM items2;
CREATE TEMP TABLE heap_order_items3 ON COMMIT DROP AS SELECT * FROM items3;
CREATE TEMP TABLE heap_order_simple_pk ON COMMIT DROP AS SELECT * FROM simple_pk;
CREATE TEMP TABLE heap_order_article_stars ON COMMIT DROP AS SELECT * FROM private.article_stars;

TRUNCATE
  entities, clients, users, projects, tasks, users_projects, users_tasks, comments,
  child_entities, grandchild_entities, project_invoices, files, items, items2, items3, simple_pk
  CASCADE;

INSERT INTO entities SELECT * FROM heap_order_entities ORDER BY id;
INSERT INTO clients SELECT * FROM heap_order_clients ORDER BY id;
INSERT INTO users SELECT * FROM heap_order_users ORDER BY id;
INSERT INTO projects SELECT * FROM heap_order_projects ORDER BY id;
INSERT INTO tasks SELECT * FROM heap_order_tasks ORDER BY id;
INSERT INTO users_projects SELECT * FROM heap_order_users_projects ORDER BY project_id, user_id;
INSERT INTO users_tasks SELECT * FROM heap_order_users_tasks ORDER BY task_id, user_id;
INSERT INTO comments SELECT * FROM heap_order_comments ORDER BY id;
INSERT INTO child_entities SELECT * FROM heap_order_child_entities ORDER BY id;
INSERT INTO grandchild_entities SELECT * FROM heap_order_grandchild_entities ORDER BY id;
INSERT INTO project_invoices SELECT * FROM heap_order_project_invoices ORDER BY id;
INSERT INTO files SELECT * FROM heap_order_files ORDER BY project_id, filename;
INSERT INTO touched_files SELECT * FROM heap_order_touched_files ORDER BY user_id, task_id, project_id, filename;
INSERT INTO items SELECT * FROM heap_order_items ORDER BY id;
INSERT INTO items2 SELECT * FROM heap_order_items2 ORDER BY id;
INSERT INTO items3 SELECT * FROM heap_order_items3 ORDER BY id;
INSERT INTO simple_pk SELECT * FROM heap_order_simple_pk ORDER BY k;
INSERT INTO private.article_stars SELECT * FROM heap_order_article_stars ORDER BY article_id, user_id;

COMMIT;
