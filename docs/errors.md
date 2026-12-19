# Errors

anygrest answers errors in PostgREST's shape: a JSON object with `code`,
`message`, `details` and `hint`.

```json
{
  "code": "PGRST116",
  "message": "Cannot coerce the result to a single JSON object",
  "details": "The result contains 2 rows",
  "hint": null
}
```

- `details` is a string for almost every error (the driver's constraint text,
  the invalid tokens, `"The result contains N rows"`…), an array for an
  ambiguous relation (`PGRST201`), or `null`.
- `hint` is a string or `null`.
- `clientErrorVerbosity: 'minimal'` (default) sends only `code` and `message`;
  `'normal'` / `'verbose'` add `details` and `hint`. (PostgREST defaults to
  `verbose`; anygrest defaults to `minimal` so error bodies do not leak
  PostgreSQL `DETAIL`/`HINT` or connection text unless opted in.)
- `401` errors carry `WWW-Authenticate: Bearer` (with
  `error="invalid_token", error_description="…"` for token errors).
- `405` answers carry `Allow`; `416` carries `Content-Range`.
- `413` answers (`PGRST113`, body over `maxBodyBytes`) carry the same JSON
  shape: `{ "code": "PGRST113", "message": "Request body is too large",
  "details": "The request body exceeds the maximum size of <N> bytes.", "hint": null }`.
- Every error carries `Proxy-Status: PostgREST; error=<code>`.
- Every response (success, error or 404) carries `Vary: Accept, Prefer, Range`
  and the CORS headers when the request has an `Origin`.

## PostgREST error codes

| Code | HTTP | Meaning |
| --- | --- | --- |
| `PGRST000` | 503 | Database connection error |
| `PGRST001` | 503 | Database connection lost |
| `PGRST100` | 400 | Query / filter parse error (an operator the engine cannot express names it) |
| `PGRST101` | 405 | Method not allowed on `/rpc/:name` (`DELETE`/`PUT`) |
| `PGRST102` | 400 | Invalid request body (JSON, keys, lines) |
| `PGRST103` | 416 | Requested range not satisfiable |
| `PGRST104` | 400 | Unsupported feature / value in the query (`unsupported`) |
| `PGRST105` | 405 | `PUT` filters must name exactly the primary key with `eq` |
| `PGRST106` | 406 | Invalid schema (`Accept-Profile` / `Content-Profile`) |
| `PGRST107` | 406 | Media type not acceptable (`Accept`), e.g. `application/vnd.pgrst.plan` |
| `PGRST108` | 400 | Legacy target name when `urlUseLegacyTargetNames` is off |
| `PGRST111` | 500 | Invalid `response.headers` override: malformed JSON, a header name that is not an RFC 9110 token, a value with a control character, or a header the HTTP layer owns (`content-length`, `transfer-encoding`, `connection`, `keep-alive`, `upgrade`, `te`, `trailer`, `proxy-*`, `x-accel-*`, `x-sendfile`, `content-security-policy*`) |
| `PGRST112` | 500 | `response.status` GUC is not a valid status code |
| `PGRST113` | 413 | Request body exceeds `maxBodyBytes` (anygrest extension, not a PostgREST code) |
| `PGRST114` | 400 | `limit` / `offset` are not allowed on `PUT` |
| `PGRST115` | 400 | `PUT` payload does not match the URL's primary key |
| `PGRST116` | 406 | Cannot coerce the result to a single JSON object |
| `PGRST117` | 405 | Unsupported HTTP method (also `readOnly` writes) |
| `PGRST118` | 400 | Related `order` names a relation that is not many-to-one / one-to-one |
| `PGRST121` | 500 | Could not parse JSON in `RAISE SQLSTATE 'PGRST'` |
| `PGRST122` | 400 | Unknown `Prefer` token (without `handling=lenient`) |
| `PGRST123` | 400 | Aggregate functions not allowed (`dbAggregates` off) |
| `PGRST124` | 400 | `max-affected` exceeded with `handling=strict` (or limit/offset/order on a write without a primary key) |
| `PGRST125` | 404 | Invalid path in the request URL (e.g. missing `pathPrefix`) |
| `PGRST126` | 404 | Root endpoint metadata disabled (`openApiMode: 'disabled'`) |
| `PGRST200` | 400 | Embed not found |
| `PGRST201` | 300 | Ambiguous embed |
| `PGRST202` | 404 | Routine not found |
| `PGRST203` | 300 | Overloaded routine (ambiguous arguments) |
| `PGRST204` | 400 | Column not found |
| `PGRST205` | 404 | Table not found |
| `PGRST300` | 500 | Server lacks JWT secret |
| `PGRST301` | 401 | JWT could not be decoded / verified |
| `PGRST302` | 401 | Anonymous access is disabled |
| `PGRST303` | 401 | JWT claims invalid (expired, not yet valid, audience…) |
| `PGRST500` | 500 | Internal server error |
| `PGRST999` | 400 | Unknown / other PostgREST error |

## SQLSTATE codes

Driver errors are translated to SQLSTATE codes where possible, with the
driver's constraint text in `details`:

| SQLSTATE | Meaning |
| --- | --- |
| `23505` | Unique violation |
| `23503` | Foreign key violation |
| `23502` | Not null violation |
| `22P02` | Invalid input syntax |
| `42501` | Insufficient privilege (401 `WWW-Authenticate: Bearer` when it reaches a request) |

MSSQL error numbers → SQLSTATE (`src/errors/mssql.ts`) and Oracle `ORA-`
codes → SQLSTATE (`src/errors/oracle.ts`) are applied before the response.

## Hook errors

A hook throwing turns into an error response. `hookError(status, code, message, details?, hint?)`
sets `customCode` so any code you choose is kept verbatim; without it an
unknown code is normalised to `PGRSTX00` (valid codes match
`/^(?:[0-9A-Z]{5}|PGRST(?:X|[0-9])[0-9]{2})$/`). An `AnygrestError` thrown from
a hook keeps its status and code. See [extensions/hooks.md](extensions/hooks.md).
