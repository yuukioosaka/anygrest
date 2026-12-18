# Hooks and custom routes (anygrest extension)

> PostgREST only has the database-side `db-pre-request` and `db-post-request`
> (SQL). The TypeScript hooks and custom routes below are an anygrest
> extension.

anygrest runs your TypeScript at fixed points of a request and serves your own
endpoints beside the generated API.

```ts
import { createAnygrest, hookError } from 'anygrest';

const anygrest = await createAnygrest(database, {
  hooks: {
    // Before auth, profile and routing: answer (return a Response) or refuse (throw).
    beforeRequest: async (ctx) => {
      if (ctx.path === '/posts' && ctx.method === 'POST') throw hookError(429, 'RATE1', 'slow down');
    },
    // On a table read, inside the request's transaction, after the rows were fetched.
    afterRead: async (ctx, rows) => rows.map((row) => ({ ...row, email: '***' })),
    // On a table write, before the statement runs: validate or rewrite the payload.
    beforeWrite: async (ctx, payload) => {
      if (payload.op === 'insert') {
        for (const row of payload.rows ?? []) {
          if (typeof row.title === 'string' && row.title.length > 200) {
            throw hookError(422, 'TITLE1', 'title is too long');
          }
        }
      }
      return payload;
    },
    // On a table write, after it ran, with the rows it returns.
    afterWrite: async (ctx, rows) => rows,
    // On every finished response (errors included); a throwing hook is ignored.
    afterResponse: async (ctx, response) => response,
  },
  // Custom endpoints under the same pathPrefix, CORS, profiles, JWT and errors.
  routes: {
    'GET /custom/search/:term': async (ctx) => Response.json({ term: ctx.params.term }),
  },
});
```

## Hooks

| Hook | When it runs | Receives | Returns |
| --- | --- | --- | --- |
| `beforeRequest` | Before JWT / profile / routing | `HookContext` | A `Response` to short-circuit (e.g. 429), or nothing to continue |
| `afterRead` | After a table read (inside the request transaction) | `HookContext`, `rows` | The rows to send (filter or shape them) |
| `afterRead` (RPC) | After a routine result | `HookContext`, `rows` | The rows to send (set-returning routines only) |
| `beforeWrite` | Before an insert / update / upsert / replace / delete | `HookContext`, `WritePayload` | The payload to use (validate or rewrite) |
| `afterWrite` | After a write, with the rows it returns | `HookContext`, `rows` | The rows to send |
| `afterResponse` | After the response is built (errors included) | `HookContext`, `Response` | The response to send (errors are ignored) |

Hook order: `beforeRequest` → JWT / profile / route → `afterRead` (reads) or
`beforeWrite` → statement → `afterWrite` → response → `afterResponse`.

### `HookContext`

`request`, `method`, `path`, `resource`, `kind` (`'table' | 'rpc' | 'root' | 'route'`),
`schema`, `claims`, `role`, `database` (the request's `DbHandle`, i.e. its
transaction when the engine has one), `schemaCache`, and for reads/writes
`query` and `body`. `role` is the running role (`state.vars.role ?? claims.role`).
Route handlers receive `HookRouteContext` with `params` and `search` as well.

### `WritePayload`

`{ op: 'insert' | 'upsert' | 'update' | 'replace' | 'delete', rows?, patch? }`.

- `insert` / `upsert` carry `rows` (the array of rows); `upsert` is an insert
  with `onConflict`.
- `update` carries `patch` (the column → value map); replacing `patch`
  changes what is written.
- `delete` carries no payload.

### Errors

- A `beforeRequest` returning a `Response` short-circuits the request.
- Any hook throwing turns into a PostgREST-shaped error response.
- `hookError(status, code, message, details?, hint?)` builds one with any
  `code` you like (it sets `customCode` so the code is kept verbatim rather
  than normalised to `PGRSTX00`).
- A `HookAbort` (thrown value) also becomes an error response; an
  `AnygrestError` keeps its status/code.

## Custom routes

`routes` keys are `'<METHOD> <path>'`:

- `*` matches any method; `:name` segments capture into `ctx.params`.
- `HEAD` matches a `GET` route (and the body is dropped).
- A malformed key (not `'<METHOD> <path>'`) throws at `createAnygrest`.
- Handlers run inside the request's transaction (where the engine has one)
  and return a `Response`.
- Routes sit under `pathPrefix`, share CORS, profiles, JWT and error handling
  with the generated routes, and run after `beforeRequest`.
- A route that does not match falls through to the generated API (so a `POST`
  to a custom `GET`-only path is a normal 404 / method error).

## Transaction caveat

SQLite has no request transaction; on PostgreSQL, MySQL, MSSQL and Oracle the
hooks' `database` writes commit or roll back with the request.
