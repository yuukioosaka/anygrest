-- anygrest × MySQL / MariaDB: a complete PostgREST-compatible setup
--
--   mysql -u root -p < examples/mysql/schema.sql
--
-- Then run the server against it (see server.ts in this folder):
--
--   DATABASE_URL=mysql://authenticator:authenticator@localhost/app node dist/src/server.js
--
--   curl "http://localhost:3000/posts?select=id,title,comments(author,body)"
--
-- MySQL has no custom GUCs and no row level security, so this template differs
-- from `examples/postgres` in two ways:
--
--   * the request state lives in `@`-variables, not GUCs (`sql/mysql.sql`);
--   * ownership is enforced in views plus `GRANT`s, not policies.
--
-- The query syntax is the same as on PostgreSQL: `select`, embeds, `eq`/`in`/
-- `is`/`like`, `order`, `limit`, `offset` and `Prefer: count=` all work.

CREATE DATABASE IF NOT EXISTS app;
USE app;

-- 1. Roles --------------------------------------------------------------------
-- MySQL `SET ROLE` switches between granted roles; it does not change the
-- session user the way PostgreSQL's `SET LOCAL ROLE` does. anygrest still
-- applies the role from the JWT before the request and reverts afterwards, so
-- privileges can be granted per role.

CREATE ROLE IF NOT EXISTS 'anon';
CREATE ROLE IF NOT EXISTS 'web_user';
CREATE USER IF NOT EXISTS 'authenticator'@'%' IDENTIFIED BY 'authenticator';
GRANT 'anon', 'web_user' TO 'authenticator'@'%';
SET DEFAULT ROLE ALL TO 'authenticator'@'%';

-- 2. Tables -------------------------------------------------------------------

DROP VIEW IF EXISTS my_posts;
DROP TABLE IF EXISTS comments;
DROP TABLE IF EXISTS posts;
DROP TABLE IF EXISTS users;

CREATE TABLE users (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(255) NOT NULL,
  email      VARCHAR(255) NOT NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE posts (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  owner      VARCHAR(255) NOT NULL,          -- holds the JWT `sub`
  title      VARCHAR(255) NOT NULL,
  body       TEXT,
  published  BOOLEAN NOT NULL DEFAULT FALSE,
  INDEX posts_owner (owner)
);

CREATE TABLE comments (
  id      INT AUTO_INCREMENT PRIMARY KEY,
  post_id INT NOT NULL,
  author  VARCHAR(255) NOT NULL,
  body    TEXT NOT NULL,
  CONSTRAINT comments_post_fk FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
  INDEX comments_post (post_id)
);

INSERT INTO users (name, email) VALUES
  ('Ada Lovelace', 'ada@example.com'),
  ('Alan Turing', 'alan@example.com');

INSERT INTO posts (owner, title, body, published) VALUES
  ('user-1', 'Intro to PostgREST', 'Query your database over HTTP', TRUE),
  ('user-1', 'Notes on SQL', NULL, FALSE),
  ('user-2', 'On Computable Numbers', 'Halting problem', TRUE);

INSERT INTO comments (post_id, author, body) VALUES
  (1, 'Alan', 'Great read!'),
  (1, 'Grace', 'Very useful.'),
  (3, 'Ada', 'Fascinating.');

-- 3. Request-context helpers --------------------------------------------------
-- `sql/mysql.sql` creates `anygrest_claim(claim)` over `@jwt_claims`.

DROP FUNCTION IF EXISTS anygrest_claim;

DELIMITER //

CREATE FUNCTION anygrest_claim(p_claim VARCHAR(255))
RETURNS VARCHAR(1024)
DETERMINISTIC
NO SQL
RETURN JSON_UNQUOTE(JSON_EXTRACT(@jwt_claims, CONCAT('$.', p_claim))) //

DELIMITER ;

-- 4. Ownership through views + grants -----------------------------------------
-- MySQL has no row level security. A view whose WHERE clause reads the request
-- state is the equivalent of a policy: the caller may select the view but not
-- the base table.

CREATE VIEW my_posts AS
  SELECT *
  FROM posts
  WHERE owner = anygrest_claim('sub');

GRANT SELECT ON app.posts TO 'anon';
GRANT SELECT ON app.comments TO 'anon';
GRANT SELECT ON app.users TO 'anon';
GRANT SELECT ON app.my_posts TO 'web_user';
GRANT INSERT, UPDATE, DELETE ON app.posts TO 'web_user';
