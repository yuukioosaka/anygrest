-- Runs as SYSDBA inside the PDB (FREEPDB1).
--
-- Oracle keeps application context in a namespace created with
-- `CREATE CONTEXT anygrest USING <package> ACCESSED GLOBALLY`; only that trusted
-- package may write it. The package and the context must be created in the same
-- container: a root package is not resolvable from the PDB (PLS-00201) and the
-- context then rejects every write (ORA-01031).
--
-- The `anon` role is also created here, not in CDB$ROOT: a role created from the
-- root is a *common* role, and Oracle rejects object privileges on common roles
-- (ORA-00990). Created inside the PDB, the role is local and `SET ROLE anon`
-- works exactly as on PostgreSQL.
--
-- Re-runnable; run after oracle.sql (the grants reference its tables).

-- 1. Trusted package and context --------------------------------------------

begin
  execute immediate 'drop context anygrest';
exception
  when others then
    if sqlcode not in (-1383, -1380, -4043, -4045) then raise; end if;
end;
/
begin
  execute immediate 'drop package app.anygrest_ctx';
exception
  when others then
    if sqlcode not in (-4043, -942) then raise; end if;
end;
/

create or replace package app.anygrest_ctx as
  procedure set_value(p_namespace in varchar2, p_key in varchar2, p_value in varchar2);
  procedure clear_namespace(p_namespace in varchar2);
end anygrest_ctx;
/

create or replace package body app.anygrest_ctx as
  procedure set_value(p_namespace in varchar2, p_key in varchar2, p_value in varchar2) is
  begin
    dbms_session.set_context(p_namespace, p_key, p_value);
  end set_value;

  -- `DBMS_SESSION.CLEAR_CONTEXT(ns, null, null)` only clears the default
  -- attribute; the named keys `set_value` writes need `CLEAR_ALL_CONTEXT(ns)`
  -- (12c+), with the 11g fallback that clears each key explicitly. Mirrors
  -- `sql/oracle.sql`.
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
end anygrest_ctx;
/

create context anygrest using app.anygrest_ctx accessed globally;

-- The `EXECUTE` grant on the trusted package is in section 2, after the
-- application roles exist: it goes to the login (`web_user`) and the `anon`
-- role only, never to PUBLIC.
--
-- Oracle also makes a new package executable by PUBLIC by default, so the
-- fixture revokes that before granting it to the application roles.

-- 2. Roles and privileges ----------------------------------------------------

-- The login must not own the schema: `SET ROLE` drops the *owner's* implicit
-- privileges, so a schema-owning login loses access to its own tables. This
-- mirrors PostgREST's `authenticator` login, which only holds role memberships.
begin
  execute immediate 'drop user web_user cascade';
exception
  when others then
    if sqlcode != -1918 then raise; end if;
end;
/

create user web_user identified by "web_user";

grant create session to web_user;

begin
  execute immediate 'drop role anon';
exception
  when others then
    if sqlcode != -1919 then raise; end if;
end;
/

create role anon;

grant anon to web_user;

-- anygrest sets the request context through the trusted package before it
-- switches role (`SET ROLE`), so the login calls `set_value`/`clear_namespace`
-- directly; the role is granted too, not PUBLIC (the package writes the claims
-- any VPD policy trusts). `REVOKE` first: a new package is executable by
-- PUBLIC by default, and granting to `web_user, anon` does not take that away.
revoke execute on app.anygrest_ctx from public;
grant execute on app.anygrest_ctx to web_user, anon;

-- The role carries the request privileges; the login only receives memberships.
-- (`SET ROLE` then limits the session to exactly these grants.)
grant select on app.users to anon;
grant select on app.comments to anon;
grant select, insert, update, delete on app.posts to anon;

-- Writes need the sequences that back the identity columns.
grant select on app.users to web_user;
grant select on app.comments to web_user;
grant select, insert, update, delete on app.posts to web_user;

-- 3. Row-level security on app.posts ------------------------------------------

-- Virtual Private Database: two policies on app.posts, one per rule.
-- `posts_rls_read` (oracle.sql) is the `WHERE` clause Oracle appends to
-- SELECT: published rows, or the claims `sub`'s own. `posts_rls_write` is the
-- clause for INSERT/UPDATE/DELETE: the `sub`'s own rows only, and with
-- `update_check => true` a new row that fails it raises ORA-28115 (the way
-- PostgreSQL's WITH CHECK does); DELETE silently deletes nothing else, as
-- PostgreSQL's USING does. The predicate runs with its owner's (`app`)
-- rights, so the roles need no `EXECUTE` on it. `app` owns the table and is
-- exempt as the owner; the login is `web_user` (not `app`), so the policy
-- applies. As on PostgreSQL, the role does not change the predicate — only
-- the claims do (both roles carry the same table grants, so the role only
-- decides whether the statement is allowed at all).
-- Dropped first so a re-run keeps one of each (ORA-28101 otherwise).
begin
  dbms_rls.drop_policy(
    object_schema => 'APP', object_name => 'POSTS', policy_name => 'POSTS_RLS_SELECT');
exception
  when others then
    if sqlcode not in (-28102, -28101) then raise; end if;
end;
/
begin
  dbms_rls.drop_policy(
    object_schema => 'APP', object_name => 'POSTS', policy_name => 'POSTS_RLS_WRITE');
exception
  when others then
    if sqlcode not in (-28102, -28101) then raise; end if;
end;
/
begin
  dbms_rls.add_policy(
    object_schema => 'APP',
    object_name => 'POSTS',
    policy_name => 'POSTS_RLS_SELECT',
    function_schema => 'APP',
    policy_function => 'POSTS_RLS_READ',
    statement_types => 'SELECT',
    policy_type => dbms_rls.dynamic);
end;
/
begin
  dbms_rls.add_policy(
    object_schema => 'APP',
    object_name => 'POSTS',
    policy_name => 'POSTS_RLS_WRITE',
    function_schema => 'APP',
    policy_function => 'POSTS_RLS_WRITE',
    statement_types => 'INSERT, UPDATE, DELETE',
    policy_type => dbms_rls.dynamic,
    update_check => true);
end;
/

-- The routines of oracle.sql. `EXECUTE` on the types is what makes them visible
-- in `all_coll_types`/`all_type_attrs`, where anygrest reads the pipelined
-- function's output columns; `"add"` is quoted because it is a keyword.
grant execute on app."add" to anon, web_user;
grant execute on app.published_posts to anon, web_user;
grant execute on app.posts_row to anon, web_user;
grant execute on app.posts_table to anon, web_user;

exit
