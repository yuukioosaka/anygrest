-- anygrest — Oracle request-context setup
--
-- Oracle is the only engine here where application context must be declared by
-- a DBA: a namespace plus a trusted package is the only supported way to store
-- arbitrary (JSON) values that PL/SQL, VPD policies and views can read.
--
-- Run once as a DBA, *inside the target PDB* (a root package is not resolvable
-- from a PDB, and the context then rejects every write with ORA-01031):
--
--   sqlplus sys/<pwd>@localhost/FREEPDB1 as sysdba @oracle.sql
--
-- anygrest then runs, per request:
--
--   begin anygrest_ctx.set_value('anygrest', 'jwt_claims',   '<claims JSON>'); end;
--   begin anygrest_ctx.set_value('anygrest', 'request_method', 'GET'); end;
--   begin anygrest_ctx.set_value('anygrest', 'request_path',   '/posts'); end;
--   begin anygrest_ctx.set_value('anygrest', 'request_headers', '<headers JSON>'); end;
--   set role app_user;
--
-- and reads it back with:
--
--   select sys_context('anygrest', 'jwt_claims') from dual;
--   select json_value(sys_context('anygrest', 'jwt_claims'), '$.email') from dual;
--
-- The role (`SET ROLE`) applies to the session, which is why the service must
-- run against a dedicated pool where roles are enabled per connection.

create or replace package anygrest_ctx as
  procedure set_value(p_namespace in varchar2, p_key in varchar2, p_value in varchar2);
  procedure clear;
  function claim(p_key in varchar2) return varchar2;
end anygrest_ctx;
/

create or replace package body anygrest_ctx as
  procedure set_value(p_namespace in varchar2, p_key in varchar2, p_value in varchar2) is
  begin
    dbms_session.set_context(p_namespace, p_key, p_value);
  end set_value;

  procedure clear is
  begin
    dbms_session.clear_context('anygrest', null, null);
  end clear;

  function claim(p_key in varchar2) return varchar2 is
  begin
    return sys_context('anygrest', p_key);
  end claim;
end anygrest_ctx;
/

create or replace context anygrest using anygrest_ctx accessed globally
/

-- Allow application schemas to call it.
grant execute on anygrest_ctx to public;

-- Example: a view that filters by the JWT `sub` claim.
--
--   create or replace view my_posts as
--     select * from posts
--     where owner = json_value(sys_context('anygrest', 'jwt_claims'), '$.sub');
--
-- Example: a role-based row filter (12c+)
--
--   create or replace function posts_policy(schema in varchar2, object in varchar2)
--     return varchar2 as
--   begin
--     return 'owner = json_value(sys_context(''anygrest'', ''jwt_claims''), ''$.sub'')';
--   end;
--   /
--   begin
--     dbms_rls.add_policy('APP', 'POSTS', 'POSTS_POLICY', 'APP', 'POSTS_POLICY');
--   end;
--   /
