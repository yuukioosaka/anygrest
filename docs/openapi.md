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
| `openapi` | `true` | Serve the document at `GET /`. `false` makes the root `404 PGRST126`. |
| `openApiMode` | `'follow-privileges'` | `follow-privileges` lists only what the request's role may use; `ignore-privileges` lists every relation of the served schema; `disabled` answers the root with `404 PGRST126`. |
| `openApiTitle` | schema comment, else capitalized table name | `info.title`. |
| `openApiDescription` | schema comment, else a default sentence | `info.description`. |
| `openApiVersion` | package version | `info.version` (and the documentation URL). |
| `openApiServerProxyUri` | — | Describe a proxy host (`host` / `basePath` / `schemes`) instead of this server (`PGRST_OPENAPI_SERVER_PROXY_URI`). |
| `openApiSecurityActive` | — | Add `security` / `securityDefinitions` for the JWT header. |
| `rootSpec` | — | A routine whose single-row result replaces the generated document at `/` (`db-root-spec`). Resolved like `db-pre-request` through `search_path`. |

## Reading the document from code

`anygrest.openapi` is the document as loaded so far, or `null` when
`openapi: false`. The synchronous getter can only read what the first request
loaded; a host that needs the document up front awaits
`await anygrest.openapiAsync()`.

## Which schema

With several schemas (`schemas: ['a', 'b']`), `GET /` is built from the
request's profile schema (`Accept-Profile`, default the first schema).
