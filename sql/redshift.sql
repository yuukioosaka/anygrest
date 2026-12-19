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

-- PostgreSQL-derived engines make a new function executable by PUBLIC by
-- default, and the helpers return the request's JWT claims: revoke that
-- default explicitly, then grant EXECUTE to the application roles only.
--
--   grant usage on schema public to anon, web_user;
--   grant execute on function anygrest_ctx_value(varchar) to anon, web_user;
--   grant execute on function anygrest_claims() to anon, web_user;
--   grant execute on function anygrest_claim(varchar) to anon, web_user;
--   grant execute on function anygrest_role() to anon, web_user;
--
-- PUBLIC would let any role in the database read the claims of the session it
-- runs in. `SET SESSION AUTHORIZATION` runs as the target role, so grant
-- `EXECUTE` to that role (and `USAGE` on the schema) as well.
revoke all on function anygrest_ctx_value(varchar) from public;
revoke all on function anygrest_claims() from public;
revoke all on function anygrest_claim(varchar) from public;
revoke all on function anygrest_role() from public;

-- Example: a view filtered by the token subject.
--
--   CREATE VIEW my_posts AS
--     SELECT * FROM posts WHERE owner = anygrest_claim('sub');
--
-- Redshift has no row level security at the time of writing; use views plus
-- GRANTs (or SUPERUSER-only `SET SESSION AUTHORIZATION`).
