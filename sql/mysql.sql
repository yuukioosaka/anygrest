-- anygrest — MySQL / MariaDB request-context helpers
--
-- MySQL has no custom GUCs. anygrest stores the request state in
-- connection-scoped user variables inside the request transaction:
--
--   SET @jwt_claims   = '<claims JSON>';
--   SET @request_method = 'GET';
--   SET @request_path   = '/posts?select=id';
--   SET @request_headers = '<headers JSON>';
--   SET @request_cookies = '<cookies JSON>';
--   SET ROLE `app_user`;          -- MySQL 8.0+ / MariaDB 10.0.5+ (grants, not identity)
--
-- The values are cleared and the role reset (`SET ROLE NONE`) when the request
-- finishes because the connection goes back to the pool.
--
-- Roles: `CREATE ROLE app_user; GRANT ... TO app_user; GRANT app_user TO
-- '<login>'@'localhost';` — the login owns nothing, and `SET ROLE app_user`
-- turns the role's grants on and the login's own grants off for the session
-- (the role name is a bare identifier, not a `user@host` account; give the
-- login the host it really connects from, not `%`).
--
-- Read them with JSON functions:
--
--   SELECT JSON_UNQUOTE(JSON_EXTRACT(@jwt_claims, '$.sub'));
--   SELECT @jwt_claims ->> '$.email';
--
-- SQL SECURITY DEFINER functions hide the variables behind a stable API and
-- make it possible to check them from views:

DELIMITER //

CREATE FUNCTION anygrest_claim(p_claim VARCHAR(255))
RETURNS VARCHAR(1024)
DETERMINISTIC
NO SQL
RETURN JSON_UNQUOTE(JSON_EXTRACT(@jwt_claims, CONCAT('$.', p_claim))) //

CREATE FUNCTION anygrest_role()
RETURNS VARCHAR(255)
DETERMINISTIC
NO SQL
RETURN JSON_UNQUOTE(JSON_EXTRACT(@jwt_claims, '$.role')) //

CREATE FUNCTION anygrest_request_method()
RETURNS VARCHAR(16)
DETERMINISTIC
NO SQL
RETURN @request_method //

DELIMITER ;

-- Example: a view that only shows the current user's rows.
--
--   CREATE VIEW my_posts AS
--     SELECT * FROM posts WHERE owner = anygrest_claim('sub');
--
-- MySQL has no row level security: enforce ownership in views plus GRANTs, or
-- switch to a per-role view (role granted via `SET ROLE`).

-- Driver note: use `mysql2` (Knex `client: 'mysql2'`) for both MySQL (5.7+,
-- 8.0+ recommended) and MariaDB (10.5+ recommended).
