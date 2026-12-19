#!/usr/bin/env bash
# Reloads the converted upstream fixture into a container that serves one of
# the non-PostgreSQL engines, from scratch.
#
#   bash test/postgrest-spec/reload-fixtures.sh <engine> <schema.sql> <data.sql>
#
# Driver: `reload-fixtures.ps1` (generates the two files with
# `test/integration/upstream-fixtures.ts <engine> --write` and calls this).
#
# The suite writes to its fixture. `PGRST_DB_TX_ROLLBACK_ALL=true` makes those
# writes roll back, but a run with the setting off commits them and the next
# run reads drifted rows; reloading puts the fixture back to one known state.
set -u

engine=${1:-}
schema=${2:-}
data=${3:-}
if [ -z "$engine" ] || [ -z "$schema" ] || [ -z "$data" ]; then
  echo "usage: $0 <mysql|mariadb|mssql|oracle> <schema.sql> <data.sql>" >&2
  exit 2
fi

container="anygrest-$engine"
tmp="/tmp/anygrest-reload-$engine"
mkdir -p "$tmp"
fail() { echo "reload $engine: $*" >&2; exit 1; }

case "$engine" in
  mysql|mariadb)
    db=upstream
    # The MariaDB image ships the client as `mariadb`, not `mysql`.
    cli=$(docker exec "$container" sh -c 'command -v mysql || command -v mariadb' 2>/dev/null | tr -d '\r')
    [ -n "$cli" ] || fail "no mysql/mariadb client in $container"
    # The fixture's literals are PostgreSQL's, where a backslash is one
    # character (`'\'`). MySQL's client reads `\` as its own command escape
    # (`/\Slash/\Beast/\` -> `Unknown command '\S'`) and its default sql_mode
    # reads it as a string escape, so the load runs with NO_BACKSLASH_ESCAPES
    # and --binary-mode.
    docker exec "$container" "$cli" -uroot -proot -e "DROP DATABASE IF EXISTS $db; CREATE DATABASE $db CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;" > "$tmp/setup.log" 2>&1 \
      || fail "cannot create database $db in $container (is the container running?)"
    printf "SET SESSION sql_mode='NO_BACKSLASH_ESCAPES';\n" > "$tmp/head.sql"
    cat "$tmp/head.sql" "$schema" | docker exec -i "$container" "$cli" --binary-mode -uroot -proot "$db" > "$tmp/schema.log" 2>&1 \
      || fail "schema load failed: $(grep -v 'Using a password' "$tmp/schema.log" | tail -1)"
    cat "$tmp/head.sql" "$data" | docker exec -i "$container" "$cli" --binary-mode -uroot -proot "$db" > "$tmp/data.log" 2>&1 \
      || fail "data load failed: $(grep -v 'Using a password' "$tmp/data.log" | tail -1)"
    counts=$(docker exec "$container" "$cli" -uroot -proot -N -e "select (select count(*) from information_schema.tables where table_schema='$db'), (select count(*) from $db.items), (select count(*) from $db.authors)" 2>/dev/null | tr -d '\r')
    # The suite's anonymous role: anygrest issues `SET ROLE <role>` on MySQL
    # and MariaDB like on the other engines, and an ungranted role is an error
    # on every anonymous request. The test's login is the container's `root`,
    # which keeps its superuser privileges (the suite checks query behaviour,
    # not isolation), so the role only has to exist and be granted to it.
    docker exec "$container" "$cli" -uroot -proot -e "CREATE ROLE IF NOT EXISTS postgrest_test_anonymous; GRANT postgrest_test_anonymous TO 'root'@'localhost'; GRANT postgrest_test_anonymous TO 'root'@'%';" > "$tmp/anon.log" 2>&1 \
      || fail "cannot create the anonymous role: $(grep -v 'Using a password' "$tmp/anon.log" | tail -1)"
    echo "$engine: tables rows items authors = $counts"
    ;;
  mssql)
    sq=/opt/mssql-tools18/bin/sqlcmd
    # `-I` turns QUOTED_IDENTIFIER on, which SQL Server requires for indexes on
    # computed columns (`CREATE TABLE failed ... QUOTED_IDENTIFIER` on `foo`).
    cred="-S localhost -U sa -P Str0ng!Passw0rd -C -I"
    docker cp "$schema" "$container:/tmp/fixture-schema.sql" > /dev/null || fail "cannot copy the schema into $container"
    docker cp "$data" "$container:/tmp/fixture-data.sql" > /dev/null || fail "cannot copy the data into $container"
    # PostgreSQL compares text case-sensitively; SQL Server's default collation
    # is case-insensitive (`like` matched `xYYx` for `xyyx`, `~` too). The
    # database collation decides the comparison of every column created under
    # it, so it is case-sensitive from the start.
    docker exec "$container" $sq $cred -Q "ALTER DATABASE upstream SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE upstream; CREATE DATABASE upstream COLLATE Latin1_General_CS_AS;" > "$tmp/setup.log" 2>&1 \
      || fail "cannot recreate database upstream in $container"
    # No `-b`: the converted fixture still carries statements SQL Server
    # refuses (its own error list is what the run records), and `-b` would stop
    # the load at the first of them and leave an empty schema.
    docker exec "$container" $sq $cred -d upstream -i /tmp/fixture-schema.sql > "$tmp/schema.log" 2>&1
    docker exec "$container" $sq $cred -d upstream -i /tmp/fixture-data.sql > "$tmp/data.log" 2>&1
    # The spec suite's `baseCfg` runs every anonymous request as
    # `postgrest_test_anonymous` (`SpecHelper.hs`: `configDbAnonRole`), which
    # anygrest reaches with `EXECUTE AS USER`. PostgreSQL's fixture creates
    # that role; the converted fixture has no roles, so it is created here and
    # given the fixture's tables and routines. Without it every anonymous
    # request is 500 (Msg 15151 / `Cannot find the object ...`).
    docker exec "$container" $sq $cred -d upstream -Q "IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = 'postgrest_test_anonymous') BEGIN CREATE USER postgrest_test_anonymous WITHOUT LOGIN; ALTER ROLE db_datareader ADD MEMBER postgrest_test_anonymous; ALTER ROLE db_datawriter ADD MEMBER postgrest_test_anonymous; GRANT EXECUTE ON SCHEMA::dbo TO postgrest_test_anonymous; END" > "$tmp/anon.log" 2>&1
    counts=$(docker exec "$container" $sq $cred -d upstream -h -1 -Q "set nocount on; select (select count(*) from sys.tables), (select count(*) from sys.foreign_keys), (select count(*) from items), (select count(*) from authors)" 2>/dev/null | tr -d ' \r')
    echo "$engine: tables fks items authors = $counts (schema errors $(grep -c 'Msg ' "$tmp/schema.log"), data errors $(grep -c 'Msg ' "$tmp/data.log"))"
    ;;
  oracle)
    cred="upstream/Upstr34m@//localhost:1521/FREEPDB1"
    # A blank line inside a statement ends it in SQL*Plus; the fixture's
    # statements carry blank lines, so the load keeps reading past them.
    { printf 'set sqlblanklines on\nset define off\n'; cat "$schema"; } > "$tmp/oracle-schema.sql"
    { printf 'set sqlblanklines on\nset define off\n'; cat "$data"; } > "$tmp/oracle-data.sql"
    docker cp "$tmp/oracle-schema.sql" "$container:/tmp/fixture-schema.sql" > /dev/null || fail "cannot copy the schema into $container"
    docker cp "$tmp/oracle-data.sql" "$container:/tmp/fixture-data.sql" > /dev/null || fail "cannot copy the data into $container"
    # Oracle's schema is the login (`upstream`), so a reload drops every object
    # the login owns. Views, routines and sequences go before their tables.
    cat > "$tmp/drop-all.sql" <<'SQL'
set heading off feedback off pagesize 0 verify off define off trimspool on
spool /tmp/drop-objects.sql
select 'drop view "' || object_name || '";' from user_objects where object_type = 'VIEW';
select 'drop synonym "' || object_name || '";' from user_objects where object_type = 'SYNONYM';
select 'drop trigger "' || object_name || '";' from user_objects where object_type = 'TRIGGER';
select 'drop function "' || object_name || '";' from user_objects where object_type = 'FUNCTION';
select 'drop procedure "' || object_name || '";' from user_objects where object_type = 'PROCEDURE';
select 'drop package "' || object_name || '";' from user_objects where object_type = 'PACKAGE';
select 'drop type "' || object_name || '" force;' from user_objects where object_type = 'TYPE';
select 'drop sequence "' || object_name || '";' from user_objects where object_type = 'SEQUENCE' and object_name not like 'ISEQ$$%';
select 'drop table "' || object_name || '" cascade constraints;' from user_objects where object_type = 'TABLE' and object_name not like 'BIN$%';
spool off
@/tmp/drop-objects.sql
exit
SQL
    docker cp "$tmp/drop-all.sql" "$container:/tmp/drop-all.sql" > /dev/null
    docker exec "$container" sh -c "cd /tmp && sqlplus -S -L $cred @/tmp/drop-all.sql" > "$tmp/drop.log" 2>&1 \
      || fail "could not drop the objects in $container"
    # SQL*Plus re-runs its buffer on a bare `/` or lone `;` line, so the load
    # must be a file on disk (`@file`), never a stdin pipe (the fixture has one
    # such line at the end of `datarep_todos_computed`).
    docker exec "$container" sh -c "cd /tmp && sqlplus -S -L $cred @/tmp/fixture-schema.sql" > "$tmp/schema.log" 2>&1
    docker exec "$container" sh -c "cd /tmp && sqlplus -S -L $cred @/tmp/fixture-data.sql" > "$tmp/data.log" 2>&1
    # `configDbAnonRole` again: Oracle's session switches with `SET ROLE`, so
    # the role has to exist and be granted to the login. Creating a role needs
    # sysdba (`upstream` is not allowed to, ORA-01031); the grants are the
    # fixture owner's. Both are idempotent.
    cat > "$tmp/anon-role.sql" <<'SQL'
set linesize 4000 heading off feedback off pagesize 0 verify off define off trimspool on
begin
  execute immediate 'create role postgrest_test_anonymous';
exception when others then
  if sqlcode != -1921 then raise; end if;
end;
/
grant postgrest_test_anonymous to upstream;
exit
SQL
    docker cp "$tmp/anon-role.sql" "$container:/tmp/anon-role.sql" > /dev/null
    docker exec "$container" sh -c 'cd /tmp && sqlplus -S -L "sys/oracle@//localhost:1521/FREEPDB1 as sysdba" @/tmp/anon-role.sql' > "$tmp/anon-role.log" 2>&1
    cat > "$tmp/anon-grants.sql" <<'SQL'
set linesize 4000 heading off feedback off pagesize 0 verify off define off trimspool on
spool /tmp/anon-grants-run.sql
select 'grant select, insert, update, delete on "' || table_name || '" to postgrest_test_anonymous;' from user_tables where table_name not like 'BIN$%';
select 'grant select on "' || view_name || '" to postgrest_test_anonymous;' from user_views;
select 'grant execute on "' || object_name || '" to postgrest_test_anonymous;' from user_objects where object_type in ('PROCEDURE', 'FUNCTION', 'PACKAGE');
spool off
@/tmp/anon-grants-run.sql
exit
SQL
    docker cp "$tmp/anon-grants.sql" "$container:/tmp/anon-grants.sql" > /dev/null
    docker exec "$container" sh -c "cd /tmp && sqlplus -S -L $cred @/tmp/anon-grants.sql" > "$tmp/anon-grants.log" 2>&1
    cat > "$tmp/counts.sql" <<'SQL'
set heading off feedback off pagesize 0
select (select count(*) from user_tables) || ' ' || (select count(*) from user_views) || ' ' || (select count(*) from user_constraints where constraint_type = 'R') || ' ' || (select count(*) from items) || ' ' || (select count(*) from authors) from dual;
exit
SQL
    docker cp "$tmp/counts.sql" "$container:/tmp/counts.sql" > /dev/null
    counts=$(docker exec "$container" sh -c "cd /tmp && sqlplus -S -L $cred @/tmp/counts.sql" 2>/dev/null | tr -d '\r' | grep -E '^[0-9 ]+$' | tail -1)
    echo "$engine: tables views fks items authors = $counts (schema errors $(grep -c '^ORA-' "$tmp/schema.log"), data errors $(grep -c '^ORA-' "$tmp/data.log"))"
    ;;
  *)
    fail "unknown engine '$engine' (known: mysql, mariadb, mssql, oracle)"
    ;;
esac