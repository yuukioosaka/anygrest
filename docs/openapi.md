# OpenAPI

`GET /` serves a Swagger 2.0 document generated from the schema cache,
mirroring PostgREST's document: schema, table and column comments, column
`format` and `enum` labels, and the `/rpc/<name>` paths are all emitted.

```bash
curl http://localhost:3000/
```

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `openapi` | `false` | Serve the document at `GET /`. Off by default (`GET /` is unauthenticated and publishes the schema); without it the root is `404 PGRST125` (not routed). |
| `openApiMode` | `'follow-privileges'` | `follow-privileges` lists only what the request's role may use; `ignore-privileges` lists every relation of the served schema (see the warning below); `disabled` answers the root with `404 PGRST126`. |
| `openApiTitle` | schema comment, else `PostgREST API` | `info.title`. |
| `openApiDescription` | schema comment, else a default sentence | `info.description`. |
| `openApiVersion` | package version | `info.version` (and the documentation URL). |
| `openApiServerProxyUri` | — | Describe a proxy host (`host` / `basePath` / `schemes`) instead of this server (`PGRST_OPENAPI_SERVER_PROXY_URI`). |
| `openApiSecurityActive` | — | Add `security` / `securityDefinitions` for the JWT header. |
| `rootSpec` | — | A routine whose single-row result replaces the generated document at `/` (`db-root-spec`). Resolved like `db-pre-request` through `search_path`. |

## Privileges and `openApiMode`

`GET /` is served without authentication: the document it returns is the one
for the request's role (`db-anon-role` when the request carries no token, or the
token's role).

- **`follow-privileges` (default)** runs the privilege lookup as the request's
  role inside the request's transaction. PostgreSQL checks the relation owner,
  table/column privileges and routine `EXECUTE` (`pg_has_role`,
  `has_table_privilege`, `has_any_column_privilege`, `has_function_privilege`);
  MySQL/MariaDB, MSSQL and Oracle read their privilege catalogs
  (`information_schema.TABLE_PRIVILEGES` / `COLUMN_PRIVILEGES` /
  `ROUTINE_PRIVILEGES`, `USER_TAB_PRIVS` / `USER_COL_PRIVS`); SQLite has no roles
  or grants.
  - Only the tables and routines the role may use are listed, with their
    columns, types and comments.
  - **Fails closed.** If the privilege query errors, the role switch is refused,
    or the engine cannot answer the privilege question, the document is
    **empty** (no tables, no routines — only `/`). It never falls back to the
    full schema cache. Set `debug: true` to log the failure.
- **`ignore-privileges`** lists every relation and routine of the served schema
  for every caller. That includes table and column names, types, defaults (and
  their literals), enum labels and **SQL comments** (`COMMENT ON SCHEMA` /
  `TABLE` / `COLUMN` / `FUNCTION`), which often describe internal systems. Only
  choose it when the document is itself public or is served behind
  authentication of its own. It is an explicit opt-in, never the default.

`options.tables` applies in **both** modes: a table excluded from the API is
never listed in the document, not even with `ignore-privileges`.

## Reading the document from code

`anygrest.openapi` is the synchronous document, or `null` unless `openapi: true`.
Because it cannot run privilege queries, in the default `follow-privileges` mode
it is an **empty** document; use `await anygrest.openapiAsync()`, which applies
the same privilege filtering and comments as `GET /` (there is no request role,
so the privilege lookup runs as the connection's role).

## Caching

`GET /` (and `openapiAsync()`) caches the generated document instead of
rebuilding it on every request (an anygrest extension; PostgREST rebuilds it
each time). The cache is keyed by the schema cache's content digest, the
`openApiMode`, and the role the document was filtered for — under
`follow-privileges` a document lists only what that role may reach, so it is
never shared across roles. `await anygrest.reload()` clears the cache, and a
cache hit issues no database query.

`openApiCacheMaxEntries` sets the number of entries (default `32`, one per
role; the oldest entry is evicted when full). `0` disables the cache and
restores the per-request rebuild. `anygrest.openapiCacheSize` reports the
entries currently held.

## Which schema

With several schemas (`schemas: ['a', 'b']`), `GET /` is built from the
request's profile schema (`Accept-Profile`, default the first schema).
