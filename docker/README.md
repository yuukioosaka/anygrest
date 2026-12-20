# anygrest

PostgREST-compatible REST API auto-generated from any SQL database (PostgreSQL, CockroachDB, Redshift, MySQL/MariaDB, MSSQL, Oracle, SQLite).

Repository: https://github.com/yuukioosaka/anygrest

This image runs the anygrest server (`src/server.ts`) in a container. The image is built
from the repository root with the [`Dockerfile`](https://github.com/yuukioosaka/anygrest/blob/main/Dockerfile); every
`createAnygrest` option can be set through environment variables (see
[docs/getting-started.md](https://github.com/yuukioosaka/anygrest/blob/main/docs/getting-started.md)).

## Build

```bash
docker build -t anygrest .
```

## Run

### Zero-config demo (in-memory SQLite)

```bash
docker run --rm -p 3000:3000 anygrest
```

This starts the seeded demo database (tables `users`, `posts`, `comments`) on
port 3000.

### PostgreSQL

Start a database (or reuse one) and pass `DATABASE_URL`:

```bash
docker run --rm -d --name anygrest-pg -p 5432:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=app \
  postgres:17

docker run --rm -d --name anygrest \
  --network host \
  -e DATABASE_URL=postgres://authenticator:authenticator@localhost:5432/app \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e CORS_ALLOWED_ORIGINS=http://localhost:3000 \
  anygrest
```

Prepare the database with [`examples/postgres/schema.sql`](https://github.com/yuukioosaka/anygrest/blob/main/examples/postgres/schema.sql)
first (roles `authenticator`/`anon`/`web_user`, RLS policies and seed data):

```bash
psql "postgres://postgres:postgres@localhost:5432/app" -f examples/postgres/schema.sql
```

`--network host` lets the container reach the PostgreSQL container on
`localhost`; with a user-defined Docker network, use the database container's
name instead (`postgres://authenticator:authenticator@anygrest-pg:5432/app`).

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Listen port. |
| `HOST` | all interfaces | Bind address (e.g. `127.0.0.1`). |
| `DATABASE_URL` | in-memory SQLite | `postgres://…`, `mysql://…`, `mssql://…`, `sqlite:./file.db`, … |
| `JWT_SECRET` | unset | HS* shared secret; setting any `JWT_*` enables JWT auth. |
| `JWT_PUBLIC_KEY` | unset | PEM public key for RS/ES tokens. |
| `JWT_ANONYMOUS_ROLE` | unset | Role for tokenless requests (e.g. `anon`). |
| `CORS_ALLOWED_ORIGINS` | any origin | Comma-separated allowed origins. |
| `ANYGREST_OPENAPI` | `false` | `true` serves the OpenAPI document at `/`. |
| `MAX_ROWS` | `1000` | `db-max-rows` limit. |
| `ANYGREST_READ_ONLY` | `false` | `true` refuses every write. |
| `ANYGREST_DEBUG` | `false` | Log SQL with bound values (dev only). |

The full list (transaction, logging, schema cache, OpenAPI, path prefix, …) is
in [docs/getting-started.md](https://github.com/yuukioosaka/anygrest/blob/main/docs/getting-started.md).

## Verify

```bash
curl "http://localhost:3000/posts?select=id,title"
```

With JWT enabled, send a token signed with `JWT_SECRET` and a `role` claim:

```bash
TOKEN=$(node -e '
  const c = require("node:crypto");
  const b = (s) => Buffer.from(s).toString("base64url");
  const h = b(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b(JSON.stringify({ role: "anon" }));
  const sig = c.createHmac("sha256", process.env.JWT_SECRET).update(h + "." + p).digest("base64url");
  process.stdout.write(h + "." + p + "." + sig);
')
curl -H "Authorization: Bearer $TOKEN" "http://localhost:3000/posts?select=id,title"
```

## Publishing to Docker Hub

The [`docker.yml`](https://github.com/yuukioosaka/anygrest/blob/main/.github/workflows/docker.yml) workflow builds and pushes
the image on every `v*` tag, and can be run manually from Actions
(`workflow_dispatch`, with a `force` input to rebuild an existing tag). It
checks whether `<image>:v<version>` already exists on Docker Hub and skips the
build when it does.

Add environment secrets on the `prod` environment (Settings > Environments > prod):

- `DOCKERHUB_USERNAME` — Docker Hub account.
- `DOCKERHUB_TOKEN` — Docker Hub access token with push permission.

Optionally set the repository variable `DOCKERHUB_IMAGE` to override the image
name (default `anygrest`). The image is published as
`<DOCKERHUB_USERNAME>/<image>:v<version>` and `:latest`. The tag must match
`package.json` `version`.

## Notes

- The image runs as an unprivileged `anygrest` user on Node 26 Alpine.
- The schema cache is in-memory unless `ANYGREST_SCHEMA_CACHE_PATH` /
  `ANYGREST_SCHEMA_CACHE_LOAD` / `ANYGREST_SCHEMA_CACHE_SAVE` are set.
- Optional database drivers (`pg`, `mysql2`, `mssql`, `oracledb`, `sqlite3`)
  are installed in the image, so any supported `DATABASE_URL` works.
