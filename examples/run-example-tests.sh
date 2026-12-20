#!/usr/bin/env bash
# Runs the end-to-end HTTP test for every framework example.
# The examples connect to PostgreSQL (`examples/postgres/schema.sql`):
#
#   DATABASE_URL=postgres://authenticator:authenticator@localhost/app \
#   JWT_SECRET=dev-secret ./run-example-tests.sh [name...]
# Each example needs `npm install` to have been run in its directory.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
FAILED=()

run() {
  local name="$1" port="$2" prefix="$3" start="${4-}"
  if [ -n "$start" ]; then
    "$ROOT/run-example-test.sh" "$name" "$port" "$prefix" "$start"
  else
    "$ROOT/run-example-test.sh" "$name" "$port" "$prefix"
  fi || FAILED+=("$name")
}

want() {
  local candidate="$1"; shift
  [ "$#" -eq 0 ] && return 1
  for n in "$@"; do [ "$n" = "$candidate" ] && return 0; done
  return 1
}

selected=("$@")
should_run() {
  [ "${#selected[@]}" -eq 0 ] && return 0
  want "$1" "${selected[@]}"
}

if should_run hono; then run hono 3401 /rest/v1; fi
if should_run node-http; then run node-http 3402 /rest/v1; fi
if should_run express; then run express 3403 /rest/v1; fi
if should_run fastify; then run fastify 3404 /rest/v1; fi
if should_run nextjs; then
  ( cd "$ROOT/nextjs" && npx --no-install next build --webpack > /tmp/anygrest-nextjs-build.log 2>&1 ) || {
    echo "nextjs build failed"; tail -20 /tmp/anygrest-nextjs-build.log; FAILED+=(nextjs)
  }
  run nextjs 3405 /rest/v1 "npx --no-install next start -p \$PORT"
fi

echo
if [ "${#FAILED[@]}" -eq 0 ]; then
  echo "All example tests passed."
  exit 0
fi
echo "Failed: ${FAILED[*]}"
exit 1
