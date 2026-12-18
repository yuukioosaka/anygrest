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

  procedure clear_namespace(p_namespace in varchar2) is
  begin
    dbms_session.clear_context(p_namespace);
  end clear_namespace;
end anygrest_ctx;
/

create context anygrest using app.anygrest_ctx accessed globally;

grant execute on app.anygrest_ctx to public;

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

-- The role carries the request privileges; the login only receives memberships.
-- (`SET ROLE` then limits the session to exactly these grants.)
grant select on app.users to anon;
grant select on app.comments to anon;
grant select, insert, update, delete on app.posts to anon;

-- Writes need the sequences that back the identity columns.
grant select on app.users to web_user;
grant select on app.comments to web_user;
grant select, insert, update, delete on app.posts to web_user;

-- The scoped read of oracle.sql.
grant select on app.posts_scoped to anon, web_user;

-- The routines of oracle.sql. `EXECUTE` on the types is what makes them visible
-- in `all_coll_types`/`all_type_attrs`, where anygrest reads the pipelined
-- function's output columns; `"add"` is quoted because it is a keyword.
grant execute on app."add" to anon, web_user;
grant execute on app.published_posts to anon, web_user;
grant execute on app.posts_row to anon, web_user;
grant execute on app.posts_table to anon, web_user;

exit
