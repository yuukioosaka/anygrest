-- anygrest — Amazon Redshift request-context helpers
--
-- Redshift accepts no custom GUCs and no user variables. anygrest writes the
-- request state to a temporary table that lives for the session:
--
--   CREATE TEMP TABLE IF NOT EXISTS anygrest_ctx (key VARCHAR(64) PRIMARY KEY, value VARCHAR(65535));
--   DELETE FROM anygrest_ctx;
--   INSERT INTO anygrest_ctx (key, value) VALUES ('jwt_claims', '<claims JSON>'), ('request_method', 'GET'), …
--   SET SESSION AUTHORIZATION "app_user";   -- needs superuser; prefer GRANT + roles
--
-- Read it with a scalar subquery or the helper function below:
--
--   SELECT (SELECT value FROM anygrest_ctx WHERE key = 'jwt_claims')::json;
--   SELECT anygrest_claim('sub');

CREATE OR REPLACE FUNCTION anygrest_ctx_value(p_key VARCHAR)
RETURNS VARCHAR
STABLE
AS $$
  SELECT value FROM anygrest_ctx WHERE key = p_key
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION anygrest_claims()
RETURNS VARCHAR
STABLE
AS $$
  SELECT COALESCE((SELECT value FROM anygrest_ctx WHERE key = 'jwt_claims'), '{}')
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION anygrest_claim(p_claim VARCHAR)
RETURNS VARCHAR
STABLE
AS $$
  SELECT json_extract_path_text(anygrest_claims()::json, p_claim)
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION anygrest_role()
RETURNS VARCHAR
STABLE
AS $$
  SELECT json_extract_path_text(anygrest_claims()::json, 'role')
$$ LANGUAGE sql;

-- Example: a view filtered by the token subject.
--
--   CREATE VIEW my_posts AS
--     SELECT * FROM posts WHERE owner = anygrest_claim('sub');
--
-- Redshift has no row level security at the time of writing; use views plus
-- GRANTs (or SUPERUSER-only `SET SESSION AUTHORIZATION`).
