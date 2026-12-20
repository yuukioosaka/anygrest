# Options

`createAnygrest(database, options)` returns an `Anygrest` instance:

```ts
const anygrest = await createAnygrest(database, options);
```

| Member | Description |
| --- | --- |
| `anygrest.fetch` | `(Request) => Promise<Response>` — the handler to mount anywhere |
| `anygrest.app` | Same function as `fetch` |
| `anygrest.schema` | The introspected schema cache (tables, columns, keys, relations) |
| `anygrest.schemaName` | The default schema this instance serves |
| `anygrest.openapi` | The OpenAPI document, or `null` unless `openapi: true`. It is synchronous: under the default `openApiMode: 'follow-privileges'` it is an **empty** document (privileges cannot be checked synchronously); call `await anygrest.openapiAsync()` for the filtered document with comments |
| `await anygrest.reload()` | Re-introspect after DDL changes (always introspects; never writes a snapshot) |
| `await anygrest.close()` | Destroy the Knex pool (graceful shutdown, tests) |

### SQLite: `sqliteFunctions`

`createAnygrest(database, options)` takes the database as a Knex instance, or
as the bundle `connectDatabase()` returns: `{ knex, dialect }` — plus
`sqliteFunctions` on SQLite when you pass it to `connectDatabase({ client:
'sqlite', filename, sqliteFunctions })` or `createSqliteKnex(filename,
sqliteFunctions)`. It registers the application's own SQL functions on each
connection and is fed the request context by anygrest (see
[rls.md](rls.md#sqlite-view--application-defined-function)):

```ts
interface SqliteFunctions {
  /** Called once per driver connection; register functions here. */
  define(connection: unknown): void;   // e.g. connection.function('app_user', () => currentUser)
  /** Called before each request (user = JWT sub, or null) and cleared after it. */
  context(context: { claims: Record<string, unknown>; role?: string; user: string | null }): void;
}
```

With `sqliteFunctions`, `createSqliteKnex` uses Node's built-in `node:sqlite`
driver (Node 22.5+), because the `sqlite3` package has no `function`.

## `AnygrestOptions`

All options are optional. "PostgREST" names the setting that means the same
thing upstream.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxRows` | `number` | — | Hard cap on `limit` (`db-max-rows`). |
| `dbAggregates` | `boolean` | `false` | Serve aggregate selects (`count()`, `col.sum()`, …) (`db-aggregates-enabled`). Off: `400 PGRST123`. |
| `dbPlanEnabled` | `boolean` | `false` | Offer the query-plan media type `application/vnd.pgrst.plan` (`db-plan-enabled`; the dev server reads `ANYGREST_DB_PLAN_ENABLED`). Off answers `406 PGRST107`. See [querying.md](querying.md#query-plans). |
| `tables` | `string[] \| (table: TableMeta) => boolean` | all tables | Expose only these tables (or those the predicate accepts). Excluded tables are never served at `/<table>` and never listed by the OpenAPI document (`GET /`), whatever `openApiMode` is. |
| `schemas` | `string[]` | `['public']` | Serve several schemas (`db-schemas`); the first is the default. `Accept-Profile` (reads) / `Content-Profile` (writes) picks one; an unexposed name is `406 PGRST106`. Schema names are bound as query parameters, not spliced into SQL, so on PostgreSQL any schema name (mixed case, quotes, spaces) is accepted. On Oracle a name must be a plain identifier (`[A-Za-z_$][A-Za-z0-9_$]*`), since Oracle cannot bind identifiers; a bad name fails `createAnygrest` with `invalid Oracle schema name`. |
| `readOnly` | `boolean` | `false` | Refuse every write with `405 PGRST117` (`db-read-only`). A runtime layer, not a DB grant: a `STABLE` routine that writes still writes. |
| `jwt` | `JwtOptions` | — | JWT authentication and request context; see [authentication.md](authentication.md). |
| `context` | `ContextOptions` | — | Per-engine names and extras for the request context; see below and [authentication.md](authentication.md). |
| `authenticate` | `(req: Request) => boolean \| Promise<boolean>` | — | Called for every request; return `false` for `401 PGRST302` (`WWW-Authenticate: Bearer`). |
| `preRequest` | `string` | — | SQL routine run inside every request's transaction before the request (`db-pre-request`). |
| `serverTiming` | `boolean` | `true` | Send `Server-Timing` (`server-timing-enabled`). |
| `openapi` | `boolean` | `false` | Serve the OpenAPI (Swagger 2.0) document at `GET /`. Off by default: `GET /` is unauthenticated and publishes the schema; set `true` to expose it. |
| `openApiMode` | `'follow-privileges' \| 'ignore-privileges' \| 'disabled'` | `'follow-privileges'` | Which tables/routines `GET /` lists. `follow-privileges` lists only what the request's role may use (fails closed — an error or an engine that cannot filter lists nothing); `ignore-privileges` lists every relation of the served schema with its column types and comments, anonymously; `disabled` is `404 PGRST126`. `tables` applies in both modes. |
| `openApiCacheMaxEntries` | `number` | `32` | **anygrest extension**: entries of the generated-document cache for `GET /` / `openapiAsync()`, keyed by schema-cache content digest, `openApiMode` and role (never shared across roles); `reload()` clears it. `0` disables the cache. See [openapi.md](openapi.md#caching). |
| `openApiTitle` | `string` | schema comment, else `PostgREST API` | `info.title` of `GET /`. |
| `openApiVersion` | `string` | package version | `info.version` of `GET /`. |
| `openApiServerProxyUri` | `string` | — | Describe a proxy host in the document instead of this server (`PGRST_OPENAPI_SERVER_PROXY_URI`). |
| `openApiSecurityActive` | `boolean` | — | Add `securityDefinitions` for the JWT header. |
| `rootSpec` | `string` | — | Routine whose single-row result replaces the generated document at `/` (`db-root-spec`). |
| `clientErrorVerbosity` | `'minimal' \| 'normal' \| 'verbose'` | `'minimal'` | `minimal` sends only `code` and `message`; `normal`/`verbose` add `details` and `hint` (`client-error-verbosity`). Unlike PostgREST (default `verbose`), anygrest defaults to `minimal`. |
| `maxBodyBytes` | `number` | `10485760` (10 MiB) | **anygrest extension**: largest request body accepted, in bytes. A `Content-Length` over the limit is refused before the body is read; a body without one (chunked) is read up to the limit and no further. Either way the answer is `413 PGRST113 "Request body is too large"`, on every route (table writes, `/rpc/<name>`, custom routes, `beforeRequest`). `0` or `Infinity` disables the limit. A negative or `NaN` value fails `createAnygrest` (`RangeError`). The dev server reads `MAX_BODY_BYTES` as a positive whole number of bytes or `Infinity`; anything else fails the start. |
| `txRollbackAll` | `boolean` | `false` | Roll every request's transaction back unless it asked for `Prefer: tx=commit` (`db-tx-rollback-all`). |
| `txAllowOverride` | `boolean` | `true` | Honour `Prefer: tx=commit\|rollback` in the request (`db-tx-allow-override`). Off: only `txRollbackAll` decides. |
| `urlUseLegacyTargetNames` | `boolean` | `true` | Allow `tasks.order` on `the_tasks:tasks` with `Warning: 299` (`url-use-legacy-target-names`); off is `400 PGRST108`. |
| `trustForwardedFor` | `boolean` | `false` | Derive `x-real-ip` from the leftmost `X-Forwarded-For` entry (`server-trusted-proxies`). |
| `pathPrefix` | `string[]` | — | Serve under a prefix, e.g. `['rest', 'v1']` serves `/rest/v1/posts`. Requests without the prefix are not routed. For `supabase-js`, which always asks for `/rest/v1/...`. |
| `cors` | `CorsOptions` | any origin (`*`) | `{ allowedOrigins?: string[]; maxAge?: number }` (`server-cors-allowed-origins`). `[]` or `['*']` reflects any origin; `maxAge` defaults to 86400 s. A preflight's `Access-Control-Request-Headers` list is reflected into `Access-Control-Allow-Headers` only for entries that are valid header-name tokens. |
| `logLevel` | `'crit' \| 'error' \| 'warn' \| 'info' \| 'debug'` | `'error'` | Lowest level logged (`log-level`); `crit` logs nothing. |
| `logger` | `(line: string) => void` | `process.stderr.write` | Where access lines go. |
| `traceHeader` | `string` | — | Echo this request header back as `X-Request-Id` (`server-trace-header`). The name must be a valid header token (RFC 9110); a request without the header (or with an invalid value) gets no echoed header. |
| `debug` | `boolean` | `false` | Diagnostic logging to stderr: logs every transaction's SQL **with its bound values** (request data, JWT-derived claims, PII) and unexpected failures in full. For a debugging session only. The dev server reads `ANYGREST_DEBUG` (`true`/`1`; off unless set). |
| `schemaCache` | `SchemaCacheOptions` | — | **anygrest extension**: save/load the introspection result; see [extensions/schema-cache.md](extensions/schema-cache.md). |
| `hooks` | `Hooks` | — | **anygrest extension**: TypeScript lifecycle hooks; see [extensions/hooks.md](extensions/hooks.md). |
| `routes` | `Routes` | — | **anygrest extension**: your own endpoints beside the generated API; see [extensions/hooks.md](extensions/hooks.md). |

### `ContextOptions`

Per-engine names and extras for the request context (see
[authentication.md](authentication.md)):

| Field | Type | Description |
| --- | --- | --- |
| `appSettings` | `Record<string, string>` | `app.settings.*` written on every request (`app.settings`). |
| `schema` | `string` | Exposed schema (`db-schemas`); on PostgreSQL applied as transaction-local `search_path` (each name is a quoted identifier). On Oracle it must be a plain identifier: a name containing a quote, dot, space or other character fails the start (`invalid Oracle schema name`). |
| `extraSearchPath` | `string[]` | Extra schemas appended to `search_path` (`db-extra-search-path`). Quoted on PostgreSQL; on Oracle each name must be a plain identifier. |
| `namespace` | `string` | Oracle context namespace (`CREATE CONTEXT`); must be a plain identifier (checked at the session's construction). |
| `package` | `string` | Oracle trusted package exposing the context setters; must be a plain identifier (checked at the session's construction). |

### `JwtOptions`

See [authentication.md](authentication.md#options) for the full table
(`secret`, `publicKey`, `algorithms`, `audience`, `anonymousRole`, `roles`,
`roleClaimKey`, `required`, `verifier`, `cacheMaxEntries`).

## Engine capabilities

`dialectCapabilities(dialect)` and `dialectFamily(dialect)` are exported for
callers that need to know what a connection can express. The measured
per-engine feature table is in [compatibility.md](compatibility.md).
