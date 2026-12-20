# Getting started with Docker

This guide takes you from a published image to a working PostgREST-compatible
API. No Node.js installation is needed on the host.

## 1. Pull the image

```bash
docker pull yukiosaka/anygrest:latest
```

Images are published on every `v*` release tag (see
[docker/README.md](../docker/README.md#publishing-to-docker-hub)).

## 2. Try the zero-config demo

```bash
docker run --rm -p 3000:3000 yukiosaka/anygrest:latest
```

With no `DATABASE_URL` the server starts on an in-memory SQLite database seeded
with `users`, `posts` and `comments`, so you can query it right away:

```bash
curl "http://localhost:3000/posts?select=id,title,users(name),comments(body)"
```

> The demo has no JWT configured: every request runs with the connecting role.
> That is fine for a local try, but never expose it to others.

## 3. Run against PostgreSQL

Start PostgreSQL and load the example schema (roles, row-level security and
seed data):

```bash
docker run -d --name anygrest-pg \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=app \
  postgres:17

# wait until it accepts connections, then:
psql "postgres://postgres:postgres@localhost:5432/app" -f examples/postgres/schema.sql
```

`examples/postgres/schema.sql` is in the
[repository](https://github.com/yuukioosaka/anygrest/blob/main/examples/postgres/schema.sql).
Then start anygrest on the same Docker network:

```bash
docker run -d --name anygrest \
  --network container:anygrest-pg \
  -e DATABASE_URL=postgres://authenticator:authenticator@localhost:5432/app \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e CORS_ALLOWED_ORIGINS=http://localhost:3000 \
  -p 3000:3000 \
  yukiosaka/anygrest:latest
```

`--network container:anygrest-pg` lets the server reach PostgreSQL on
`localhost`. With a user-defined network use the container name instead
(`postgres://authenticator:authenticator@anygrest-pg:5432/app`).

## 4. Authenticate

The example schema has no `anonymousRole`, so tokenless requests are rejected
with `401 PGRST302` — like PostgREST. Sign an HS256 token with the same
`JWT_SECRET` and send it as a Bearer token:

```bash
export JWT_SECRET=...   # the value passed to the container above
TOKEN=$(node -e '
  const c = require("node:crypto");
  const b = (s) => Buffer.from(s).toString("base64url");
  const h = b(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b(JSON.stringify({ role: "anon" }));
  const sig = c.createHmac("sha256", process.env.JWT_SECRET).update(h + "." + p).digest("base64url");
  process.stdout.write(h + "." + p + "." + sig);
')

curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:3000/posts?select=id,title&limit=2"
```

To allow anonymous reads instead, add `-e JWT_ANONYMOUS_ROLE=anon` to the
container and send no token.

## 5. Configure with environment variables

Every `createAnygrest` option has an environment variable; the full table is in
[docs/getting-started.md](getting-started.md#2-configure). Common ones:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | in-memory SQLite | `postgres://…`, `mysql://…`, `sqlserver://…`, `sqlite:./file.db`, … |
| `PORT` | `3000` | Listen port. |
| `JWT_SECRET` | unset | HS* secret; setting any `JWT_*` enables JWT auth. |
| `JWT_ANONYMOUS_ROLE` | unset | Role for tokenless requests (e.g. `anon`). |
| `CORS_ALLOWED_ORIGINS` | any origin | Comma-separated allowed origins. |
| `ANYGREST_OPENAPI` | `false` | `true` serves the OpenAPI document at `/`. |
| `MAX_ROWS` | `1000` | `db-max-rows` limit. |
| `ANYGREST_READ_ONLY` | `false` | `true` refuses every write. |
| `ANYGREST_DEBUG` | `false` | Log SQL with bound values (development only). |

## 6. Persist the schema cache (optional)

Introspection runs once at startup. To reuse it across container restarts,
mount a volume and point the schema cache at it:

```bash
docker run -d --name anygrest \
  -v anygrest-cache:/cache \
  -e DATABASE_URL=postgres://authenticator:authenticator@host:5432/app \
  -e ANYGREST_SCHEMA_CACHE_PATH=/cache/schema-cache.json \
  -e ANYGREST_SCHEMA_CACHE_LOAD=true \
  -e ANYGREST_SCHEMA_CACHE_SAVE=true \
  -p 3000:3000 \
  yukiosaka/anygrest:latest
```

## 7. Harden for production

- Set `JWT_SECRET` (or `JWT_PUBLIC_KEY` for RS/ES tokens) and avoid a
  permissive `JWT_ANONYMOUS_ROLE`.
- Restrict `CORS_ALLOWED_ORIGINS` to your app's origin.
- Leave `ANYGREST_OPENAPI=false` unless you want to publish the schema.
- Terminate TLS at a reverse proxy and put the container behind it; set
  `ANYGREST_TRUST_FORWARDED_FOR=true` only when the proxy sets
  `X-Forwarded-For`.
- See [docs/hardening.md](hardening.md) for the full checklist.

## Docker Compose

```yaml
services:
  db:
    image: postgres:17
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: app
    volumes:
      - ./examples/postgres/schema.sql:/docker-entrypoint-initdb.d/schema.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d app"]
      interval: 5s
      retries: 10

  anygrest:
    image: yukiosaka/anygrest:latest
    depends_on:
      db:
        condition: service_healthy
    environment:
      DATABASE_URL: postgres://authenticator:authenticator@db:5432/app
      JWT_SECRET: ${JWT_SECRET:?set JWT_SECRET}
      CORS_ALLOWED_ORIGINS: http://localhost:3000
    ports:
      - "3000:3000"
```

```bash
JWT_SECRET="$(openssl rand -hex 32)" docker compose up -d
```

## Building the image yourself

```bash
docker build -t anygrest .
docker run --rm -p 3000:3000 anygrest
```

See [docker/README.md](../docker/README.md) for build details, publishing and
troubleshooting.
