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
--   begin anygrest_ctx.set_value('anygrest', 'jwt_claims',      '<claims JSON>'); end;
--   begin anygrest_ctx.set_value('anygrest', 'request_method',  'GET'); end;
--   begin anygrest_ctx.set_value('anygrest', 'request_path',    '/posts'); end;
--   begin anygrest_ctx.set_value('anygrest', 'request_headers', '<headers JSON>'); end;
--   begin anygrest_ctx.set_value('anygrest', 'request_cookies', '<cookies JSON>'); end;
--   set role app_user;
--
-- and, before the connection returns to the pool:
--
--   begin anygrest_ctx.clear_namespace('anygrest'); end;
--
-- and reads it back with:
--
--   select sys_context('anygrest', 'jwt_claims') from dual;
--   select json_value(sys_context('anygrest', 'jwt_claims'), '$.email') from dual;
--
-- The role (`SET ROLE`) applies to the session, which is why the service must
-- run against a dedicated pool where roles are enabled per connection. The
-- context lives on the session too: `clear_namespace` is what stops a pooled
-- connection from showing the previous request's claims to the next request's
-- VPD policy.

create or replace package anygrest_ctx as
  procedure set_value(p_namespace in varchar2, p_key in varchar2, p_value in varchar2);
  procedure clear_namespace(p_namespace in varchar2);
  procedure clear;
  function claim(p_key in varchar2) return varchar2;
end anygrest_ctx;
/

create or replace package body anygrest_ctx as
  procedure set_value(p_namespace in varchar2, p_key in varchar2, p_value in varchar2) is
  begin
    dbms_session.set_context(p_namespace, p_key, p_value);
  end set_value;

  -- `DBMS_SESSION.CLEAR_CONTEXT(ns, attribute, value)`: in a 12c+ database a
  -- null `attribute` clears only the *default* attribute of the namespace, not
  -- the individually named keys `set_value` writes — those stay readable
  -- through `SYS_CONTEXT` (and so by a VPD policy) across pooled requests.
  -- `CLEAR_ALL_CONTEXT(ns)` (12c+) clears every attribute of the namespace.
  -- On an older server (11g) `CLEAR_ALL_CONTEXT` does not exist and raises
  -- PLS-00302, so the exception handler falls back to clearing each key
  -- anygrest writes. The package is AUTHID DEFINER and owned by the schema that
  -- created the context, which is what Oracle requires to clear it.
  procedure clear_namespace(p_namespace in varchar2) is
  begin
    begin
      dbms_session.clear_all_context(p_namespace);
    exception
      -- `CLEAR_ALL_CONTEXT` is 12c+: on an older server (or any error) fall
      -- back to clearing each key anygrest writes.
      when others then
        dbms_session.clear_context(p_namespace, 'jwt_claims', null);
        dbms_session.clear_context(p_namespace, 'request_method', null);
        dbms_session.clear_context(p_namespace, 'request_path', null);
        dbms_session.clear_context(p_namespace, 'request_headers', null);
        dbms_session.clear_context(p_namespace, 'request_cookies', null);
    end;
  end clear_namespace;

  procedure clear is
  begin
    clear_namespace('anygrest');
  end clear;

  function claim(p_key in varchar2) return varchar2 is
  begin
    return sys_context('anygrest', p_key);
  end claim;
end anygrest_ctx;
/

create or replace context anygrest using anygrest_ctx accessed globally
/

-- Allow application schemas to call it. The trusted package is the only code
-- Oracle lets write the context (`DBMS_SESSION.SET_CONTEXT`), so EXECUTE on it
-- is equivalent to "may set the JWT claims a VPD policy trusts": grant it to
-- the application roles (and the connecting user) only.
--
--   grant execute on anygrest_ctx to authenticator, app_user;
--
-- The anygrest login calls `anygrest_ctx.set_value` before it switches role
-- (`SET ROLE`) and `anygrest_ctx.clear_namespace` after the request, so the
-- login needs EXECUTE directly and each role granted to it needs it too. To
-- grant it to every role the login holds:
--
--   begin
--     for r in (select grantee from dba_role_privs
--                where granted_role = 'AUTHENTICATOR') loop
--       execute immediate 'grant execute on anygrest_ctx to "' || r.grantee || '"';
--     end loop;
--   end;
--   /
--
-- PUBLIC is not granted here: it would let any database user overwrite the
-- claims of the session it runs in, bypassing the row filter.
--
--   grant execute on anygrest_ctx to public;   -- only for throwaway setups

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
