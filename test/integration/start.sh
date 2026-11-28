#!/usr/bin/env bash
# Brings up the live databases for `test/integration`:
#
#   bash test/integration/start.sh
#   npm run test:live
#
# Requires Docker and Node inside WSL (the databases are reachable at
# localhost:PORT there). Ports are bound to all interfaces because WSL's
# localhost forwarding is not always available to the Windows host.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NET=http://localhost

up() {
  local name="$1"
  shift
  if docker ps -a --format '{{.Names}}' | grep -qx "$name"; then
    docker start "$name" >/dev/null
  else
    docker run -d --name "$name" "$@" >/dev/null
  fi
}

up anygrest-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=app -p 55432:5432 postgres:16
# The single node uses CockroachDB's default on-disk store (`--store=type=mem`
# is recreated on every restart, which has been observed to take the WSL Docker
# daemon down with it).
up anygrest-crdb -p 52657:26257 cockroachdb/cockroach:v24.1.0 start-single-node --insecure
up anygrest-mysql -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE=app -p 53306:3306 mysql:8.4
up anygrest-mariadb -e MARIADB_ROOT_PASSWORD=root -e MARIADB_DATABASE=app -p 53307:3306 mariadb:11.4
up anygrest-mssql -e ACCEPT_EULA=Y -e 'MSSQL_SA_PASSWORD=Str0ng!Passw0rd' -e MSSQL_PID=Developer \
  -e MSSQL_MEMORY_LIMIT_MB=2048 -p 51433:1433 mcr.microsoft.com/mssql/server:2022-latest
up anygrest-oracle -e ORACLE_PASSWORD=oracle -e APP_USER=app -e APP_USER_PASSWORD=app \
  -p 51521:1521 gvenzl/oracle-free:23-slim

up anygrest-pgrest \
  --network host \
  -e "PGRST_DB_URI=postgres://authenticator:authenticator@127.0.0.1:55432/app" \
  -e PGRST_DB_SCHEMAS=api -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_SERVER_PORT=3001 \
  -e PGRST_JWT_SECRET=potato1234567890123456789012345678901234567890 \
  postgrest/postgrest:v12.2.3

echo "containers started; waiting for the servers"

wait_port() {
  local label="$1" port="$2"
  for _ in $(seq 1 180); do
    if (echo > "/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      echo "  $label ready"
      return 0
    fi
    sleep 2
  done
  echo "  $label did not open port $port" >&2
  return 1
}

wait_port postgres 55432
wait_port cockroachdb 52657
wait_port mysql 53306
wait_port mariadb 53307
wait_port mssql 51433
wait_port oracle 51521

cd "$here/../.."

echo "ready; run the suite with: npm run test:live"
