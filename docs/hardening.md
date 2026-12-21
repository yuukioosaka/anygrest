# Hardening for internet exposure

anygrest is a PostgREST-compatible API: **without `jwt` every request runs with
the database role of the connection** and can read and write whatever that role
can. The defaults are PostgREST's (compatible, not locked down), so a server
reachable from the internet needs the settings below. This page collects them
in one place; each option is documented in [options.md](options.md),
[authentication.md](authentication.md) and [rls.md](rls.md).

## Checklist

| Area | What to set | Why |
| --- | --- | --- |
| Authentication | `jwt: { secret \| publicKey \| verifier, anonymousRole?, audience? }` | Without `jwt` every request is the connecting role. See [Authentication](#authentication). |
| Anonymous access | No `anonymousRole` unless you need it; never `jwt.required: false` | Without `anonymousRole` a tokenless request is `401 PGRST302` and never falls back to the connecting role. `required: false` is the legacy switch that lets a tokenless request keep the connecting role. |
| Database role | Connect with a low-privilege login role (e.g. `authenticator`), grant it only the API roles | The connecting role is the ceiling of every request; RLS and grants decide what a token's role may do. |
| Exposed schema | `schemas: ['api']` (a dedicated schema) | Keeps internal schemas (`auth`, `storage`, …) out of the API. |
| Exposed tables | `tables: ['posts', 'comments']` (or a predicate) | Excluded tables are never served at `/<table>` and never listed by `GET /`. |
| Read-only | `readOnly: true` when the API only reads | Refuses writes with `405 PGRST117` before the database is touched. A runtime layer, not a DB grant: a `STABLE` routine that writes still writes, and a custom route can write — enforce writes with grants/RLS too. |
| Row access | Database grants + RLS (PostgreSQL), VPD (Oracle), views (MySQL/MariaDB) | anygrest passes the role and claims; row filtering is the database's job. See [rls.md](rls.md). |
| Row/body limits | `maxRows: 1000`, `maxInsertRows: 1000`, `maxBodyBytes: 1_048_576` | `maxRows` caps `limit` (table and `/rpc` reads); `maxInsertRows` caps the rows one insert statement carries; `maxBodyBytes` (default 10 MiB) refuses oversized bodies before reading them. |
| CORS | `cors: { allowedOrigins: ['https://app.example.com'] }` | The default allows any origin (`*`), and preflight reflects `Access-Control-Request-Headers` for any origin. With a list, an unlisted origin gets no CORS headers. `[]` or `['*']` keeps "any origin". |
| OpenAPI | off by default (`openapi: false`); keep it off, use `openApiMode: 'disabled'`, or block `/` at the proxy | `GET /` is served without authentication (as PostgREST does), so the document is opt-in. `follow-privileges` (default) lists only what the request's role may reach and is cached per role (`openApiCacheMaxEntries`, default 32); `ignore-privileges` lists the whole schema to everyone — never use it on a public server. |
| Response cache | Default `Cache-Control: no-store` (or set `cacheControl: 'private, max-age=60'`) | Keeps authenticated answers out of shared caches. A `response.headers` GUC or a routine's own header still wins. |
| Error verbosity | Default `clientErrorVerbosity: 'minimal'` | Error bodies carry only `code` and `message`; `normal`/`verbose` add `details`/`hint` (PostgreSQL `DETAIL`/`HINT`). Keep `minimal` in public deployments. |
| Timing headers | `serverTiming: false` | `Server-Timing` (default on) exposes per-phase timings. |
| Logging | `debug: false` (default) and `ANYGREST_DEBUG` unset | `debug` logs every SQL statement **with its bound values** (request data, JWT claims, PII). |
| Transport | TLS at a reverse proxy (nginx/ALB/CloudFront) in front of the server | anygrest speaks plain HTTP. Do not bind the process to a public interface; let the proxy reach it on a private network. |
| Proxy headers | `trustForwardedFor: true` only behind a proxy that overwrites `X-Forwarded-For` | With it on, the leftmost `X-Forwarded-For` entry becomes `x-real-ip` in `request.headers`; a direct client could forge it. |
| Rate limiting | At the proxy / gateway | anygrest has no built-in rate limiter. `/` (the document) is the cheapest endpoint to hit. |

## Authentication

```ts
import { createAnygrest } from 'anygrest';

const anygrest = await createAnygrest(database, {
  jwt: {
    // Never hardcode a secret: read it from the environment or a secret manager.
    secret: process.env.JWT_SECRET, // or publicKey: process.env.JWT_PUBLIC_KEY (RS*/ES*)
    audience: 'my-api', // require `aud` to include this value
    // anonymousRole: 'anon', // omit to reject tokenless requests with 401 PGRST302
    // roles: { anon: 'c##anon' }, // rename map only (Oracle); not an allow-list
  },
});
```

- A token is verified before routing: `alg: none` and unsigned tokens are
  always rejected, `exp`/`nbf`/`iat`/`aud` are checked, and an invalid token is
  always `401` — it is never downgraded to `anonymousRole` or the connecting
  role.
- The token's `role` claim becomes the database role. **The token issuer
  chooses the role**: the database's grants and RLS are the only bounds, so
  issue tokens only from your own auth service.
- A `jwt` with no `secret`, `publicKey` or `verifier` verifies nothing: a
  request that sends a token gets `500 PGRST300`.
- `jwt.required: false` is the legacy PostgREST-compatible switch that lets a
  request with **no** token run as the connecting role when `anonymousRole` is
  unset. Do not set it in production.
- `authenticate: (req) => boolean` runs before auth for every request and can
  reject it with `401 PGRST302` (e.g. an IP allow-list or a maintenance switch).
- `preRequest: 'api.check_request'` runs a SQL routine inside every request's
  transaction (with the request's role and claims) and can raise an error to
  reject the request.

## Example: a hardened public deployment

```ts
import { serve } from 'anygrest/server';
import knex from 'knex';
import { createAnygrest } from 'anygrest';

const anygrest = await createAnygrest(
  { knex: knex({ client: 'pg', connection: process.env.DATABASE_URL }), dialect: 'postgres' },
  {
    // Only the API schema (the first is the default; Accept-Profile /
    // Content-Profile picks another exposed one), only the public tables.
    schemas: ['api'],
    tables: ['posts', 'comments'],
    // Reads only, capped and size-limited.
    readOnly: true,
    maxRows: 1000,
    maxInsertRows: 1000,
    maxBodyBytes: 1_048_576,
    // Authenticated callers only: no anonymousRole, so no token is 401 PGRST302.
    jwt: {
      secret: process.env.JWT_SECRET,
      audience: 'my-api',
    },
    // Only the web app may call the API from a browser.
    cors: { allowedOrigins: ['https://app.example.com'] },
    // No unauthenticated schema document; minimal errors; no timing header.
    openapi: false, // the default: GET / (the schema document) is not served
    clientErrorVerbosity: 'minimal',
    serverTiming: false,
    // Behind a reverse proxy that terminates TLS and sets X-Forwarded-For.
    trustForwardedFor: true,
  },
);

// Listen on the loopback/private interface only; the proxy is the public edge.
serve({ fetch: anygrest.fetch, port: 3000 }); // the default bind is 127.0.0.1
```

The bundled server (`src/server-node.ts`, `npx anygrest serve`) reads every `createAnygrest`
option from the environment (see the table in [Getting started](getting-started.md)).
It binds loopback (`127.0.0.1`) unless `HOST` is set (`HOST=0.0.0.0` in a container);
put it behind a reverse proxy for public traffic. `serve()` also streams request
bodies through the `maxBodyBytes` limit, ignores the `Host` header when building
the request URL, answers handler errors with an opaque `500`, and applies
`headersTimeout` (15 s) and `requestTimeout` (300 s) by default. For a public deployment configure it through the environment
(`CORS_ALLOWED_ORIGINS`, `JWT_SECRET`, `ANYGREST_OPENAPI=false`) or construct
`createAnygrest` in your own entry point as above.

## What is already safe by default

- SQL identifiers come from the schema cache or dialect-aware quoting; values
  are bound parameters; RPC arguments are bound and type-checked.
- `like`/`ilike`/`match`/`imatch` are linear-time, and embed negation does not
  build a `RegExp`, so user patterns cannot stall the event loop.
- View-based embeds resolve only between exposed tables: a table excluded by
  `tables` is not reachable through an embed.
- Insert statements are chunked (bounded by the 65535 bind-parameter limit, or
  `maxInsertRows`) and run in the request's single transaction.
- Responses default to `Cache-Control: no-store`; `OPTIONS`/preflight CORS
  headers are scoped to the configured policy and `Allow` lists only the
  methods of a known table.
- Session state (role/claims) is per request attempt, so concurrent requests
  cannot share role flags on engines that switch roles per session.
- Schema-cache snapshots are checksummed (SHA-256, format v2); a missing or
  mismatched digest falls back to introspection.

## Known gaps

- `GET /` is unauthenticated (PostgREST parity). Disable it or block it at
  the proxy if the schema must not be disclosed.
- `POST` on a `STABLE` routine that writes still writes even with
  `readOnly: true`; grants/RLS are the real write boundary.
- Custom routes (`routes`) are not covered by `readOnly`.
- No built-in rate limiting, query timeout or request-abort cancellation — put
  those at the proxy/gateway or the database.

The static review behind these fixes (43 findings, status per item) is in
[`SECURITY-REVIEW.md`](../SECURITY-REVIEW.md).
