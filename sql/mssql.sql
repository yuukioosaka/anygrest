-- anygrest — Microsoft SQL Server request-context helpers
--
-- MSSQL stores the request state with `sp_set_session_context` (read-only, so
-- user code cannot overwrite it for the rest of the connection):
--
--   EXEC sp_set_session_context @key = N'jwt_claims',      @value = N'<claims JSON>', @read_only = 1;
--   EXEC sp_set_session_context @key = N'request_method',  @value = N'GET',           @read_only = 1;
--   EXEC sp_set_session_context @key = N'request_path',    @value = N'/posts',        @read_only = 1;
--   EXEC sp_set_session_context @key = N'request_headers', @value = N'<headers JSON>',@read_only = 1;
--   EXECUTE AS USER = N'app_user';   -- impersonation, undone by REVERT
--
-- anygrest clears the keys when the request finishes. Read them with
-- SESSION_CONTEXT and JSON functions:
--
--   SELECT JSON_VALUE(SESSION_CONTEXT(N'jwt_claims'), '$.sub');
--
-- This file adds convenience functions and a row-level security predicate.

CREATE OR ALTER FUNCTION dbo.anygrest_claims()
RETURNS nvarchar(max)
AS
BEGIN
  RETURN COALESCE(CAST(SESSION_CONTEXT(N'jwt_claims') AS nvarchar(max)), N'{}');
END;
GO

CREATE OR ALTER FUNCTION dbo.anygrest_claim(@claim nvarchar(400))
RETURNS nvarchar(4000)
AS
BEGIN
  RETURN JSON_VALUE(dbo.anygrest_claims(), CONCAT(N'$.', @claim));
END;
GO

CREATE OR ALTER FUNCTION dbo.anygrest_role()
RETURNS nvarchar(400)
AS
BEGIN
  RETURN JSON_VALUE(dbo.anygrest_claims(), N'$.role');
END;
GO

-- The helpers are read by policies, views and the roles that query, not only
-- by the owner. Grant them to the application role(s) (the login switches to
-- them with `EXECUTE AS USER`; e.g. `web_user` as in the integration fixture):
--
--   GRANT EXECUTE ON dbo.anygrest_claims TO web_user;
--   GRANT EXECUTE ON dbo.anygrest_claim TO web_user;
--   GRANT EXECUTE ON dbo.anygrest_role TO web_user;
--
-- Do not grant the helpers to PUBLIC (or to `db_datareader`): every login in
-- the database could then read the claims of the session it runs in.

-- Example: row level security filtered by the token subject.
--
--   -- Security predicate: rows are visible when owner matches the claim.
--   CREATE SCHEMA Security;
--   GO
--   CREATE FUNCTION Security.posts_predicate(@owner AS nvarchar(400))
--     RETURNS TABLE
--   AS
--     RETURN SELECT 1 AS result
--            WHERE @owner = dbo.anygrest_claim(N'sub');
--   GO
--   CREATE SECURITY POLICY Security.posts_filter
--     ADD FILTER PREDICATE Security.posts_predicate(owner) ON dbo.posts,
--     ADD BLOCK PREDICATE Security.posts_predicate(owner) ON dbo.posts AFTER INSERT
--     WITH (STATE = ON);
--   GO
--
-- See https://learn.microsoft.com/sql/relational-databases/security/row-level-security
-- for details on security predicates and blocking.

-- Driver note: Knex `client: 'mssql'` uses the `tedious` driver by default.
