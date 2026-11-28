#!/usr/bin/env bash
# End-to-end smoke test for one framework example.
#   ./run-example-test.sh <dir> <port> <prefix> [start-command]
# Starts the example, checks CRUD + head/OPTIONS semantics, then shuts it down.
# Without a start command it runs `tsx server.ts` (the Node examples).
set -uo pipefail

DIR="${1:?usage: run-example-test.sh <dir> <port> <prefix> [start-command]}"
PORT="${2:?port}"
PREFIX="${3-}"            # '' means the app owns the root
START="${4:-npx --no-install tsx server.ts}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
BASE="http://127.0.0.1:${PORT}${PREFIX}"
LOG="$(mktemp)"
FAILURES=0
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null
    wait "$SERVER_PID" 2>/dev/null
  fi
  rm -f "$LOG"
}
trap cleanup EXIT

pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAILURES=$((FAILURES + 1)); }

start_server() {
  ( cd "$ROOT/$1" && PORT="$2" ANYGREST_SERVE=true sh -c "$START" ) >"$LOG" 2>&1 &
  SERVER_PID=$!
}

wait_for_server() {
  local attempts="${WAIT_ATTEMPTS:-150}"
  local delay="${WAIT_DELAY:-0.2}"
  for _ in $(seq 1 "$attempts"); do
    if curl -sS -o /dev/null "${BASE}/posts" 2>/dev/null; then return 0; fi
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
    sleep "$delay"
  done
  echo "--- server log ($1) ---"
  cat "$LOG"
  return 1
}

echo "== $DIR ($BASE)"

start_server "$DIR" "$PORT"
if ! wait_for_server "$DIR"; then
  echo "server failed to start"
  exit 1
fi

status() { curl -sS -o /dev/null -w '%{http_code}' "$@"; }
# header <Name> <curl args...>
header() {
  local name="$1"; shift
  curl -sS -D - -o /dev/null "$@" | tr -d '\r' \
    | awk -F': ' -v k="$(printf '%s' "$name" | tr 'A-Z' 'a-z')" 'tolower($1)==k {print $2}'
}

# 1. Embedded select
BODY="$(curl -sS "${BASE}/posts?select=id,title,users(name)&order=id&limit=1")"
if printf '%s' "$BODY" | grep -q 'Intro to PostgREST'; then
  pass "GET /posts with embed"
else
  fail "GET /posts with embed -> $BODY"
fi

# 2. Content-Range on a limited GET with an exact count
RANGE="$(header 'Content-Range' "${BASE}/posts?select=id&limit=1" -H 'Prefer: count=exact')"
case "$RANGE" in
  0-0/3) pass "GET /posts Content-Range -> $RANGE" ;;
  *) fail "GET /posts Content-Range -> ${RANGE:-<none>}" ;;
esac

# 3. POST + representation
CREATED="$(curl -sS -X POST "${BASE}/posts" -H 'Content-Type: application/json' \
  -H 'Prefer: return=representation' -d '{"title":"From example test","user_id":3}')"
NEW_ID="$(printf '%s' "$CREATED" | sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -n 1)"
if [ -n "$NEW_ID" ]; then
  pass "POST /posts created id=$NEW_ID"
else
  fail "POST /posts -> $CREATED"
fi

# 4. PATCH
if [ -n "$NEW_ID" ]; then
  PATCHED="$(curl -sS -X PATCH "${BASE}/posts?id=eq.${NEW_ID}" -H 'Content-Type: application/json' \
    -H 'Prefer: return=representation' -d '{"title":"Patched"}')"
  case "$PATCHED" in
    *Patched*) pass "PATCH /posts?id=eq.${NEW_ID}" ;;
    *) fail "PATCH /posts?id=eq.${NEW_ID} -> $PATCHED" ;;
  esac

  # 5. DELETE with representation + exact count
  DEL_RANGE="$(header 'Content-Range' -X DELETE "${BASE}/posts?id=eq.${NEW_ID}" \
    -H 'Prefer: return=representation,count=exact')"
  case "$DEL_RANGE" in
    0-0/1) pass "DELETE /posts?id=eq.${NEW_ID} content-range=$DEL_RANGE" ;;
    *) fail "DELETE content-range -> ${DEL_RANGE:-<none>}" ;;
  esac
fi

# 6. Unknown table -> PostgREST error code
UNKNOWN="$(curl -sS -w '\n%{http_code}' "${BASE}/nope")"
case "$UNKNOWN" in
  *PGRST205*404*|*404*PGRST205*) pass "GET /nope -> 404 PGRST205" ;;
  *) fail "GET /nope -> $(printf '%s' "$UNKNOWN" | tr '\n' ' ')" ;;
esac

# 7. OpenAPI document at the app root (`/` or the bare mount point)
OPENAPI="$(curl -sS "${BASE}")"
case "$OPENAPI" in
  *'"openapi"'*) pass "GET ${PREFIX:-/} OpenAPI document" ;;
  *)
    OPENAPI="$(curl -sS "${BASE}/")"
    case "$OPENAPI" in
      *'"openapi"'*) pass "GET ${PREFIX}/ OpenAPI document" ;;
      *) fail "GET ${PREFIX}/ OpenAPI document -> $(printf '%s' "$OPENAPI" | head -c 120)" ;;
    esac
    ;;
esac

if [ "$FAILURES" -eq 0 ]; then
  echo "== $DIR: all checks passed"
  exit 0
fi
echo "== $DIR: $FAILURES check(s) failed"
echo "--- server log ---"
cat "$LOG"
exit 1
