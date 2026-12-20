# Querying

anygrest accepts the PostgREST query syntax. The full grammar is documented upstream in the [PostgREST API reference](https://docs.postgrest.org/en/v17/references/api/tables_views.html);
this page is the working summary. Where an engine cannot express an operator
the request is refused with `400 PGRST100` (or a 500 when the engine rejects the emitted statement) naming the operator; see
[compatibility.md](compatibility.md) and [postgrest-differences.md](postgrest-differences.md)
for the per-engine gaps.

## HTTP surface

| Method | Path | Behaviour |
| --- | --- | --- |
| `GET` | `/:table` | Rows as a JSON array. `Content-Range` on every response; the total is `*` unless `Prefer: count=exact`. `Accept: application/vnd.pgrst.object+json` returns a single object (or `406 PGRST116` unless exactly one row). |
| `POST` | `/:table` | Insert one row or an array. `201` + rows with `Prefer: return=representation`, otherwise `204`. |
| `PATCH` | `/:table?…` | Update the rows matching the filters. |
| `PUT` | `/:table?…` | Upsert one row addressed by primary key. |
| `DELETE` | `/:table?…` | Delete the rows matching the filters (`return=representation` returns them). |
| `OPTIONS` | `/:table` | `200` with `Allow` from what the table can do (a read-only view has no write methods). CORS preflight is answered `200` for any path. |
| `GET` | `/` | OpenAPI (Swagger 2.0) document generated from the schema cache, when `openapi: true` (off by default). |
| `GET\|POST` | `/rpc/:name` | Stored procedure. `DELETE`/`PUT` are `405 PGRST101`. |

## `select`

```
?select=id,name,posts(title,comments(*))          # columns, aliases (alias:col), embedded relations
?select=*,author:users(name)
?select=id,tasks(count)                           # aggregate per embed
?select=count(),total:amount.sum()::text          # aggregates (needs dbAggregates: true)
?select=*,...tasks(title)                         # spread: the embed's rows are lifted into the parent
?select=id,data->>name                            # JSON path (one segment)
```

Embed a related table by its relation name. A foreign key gives two
relations: forward (many-to-one, the parent row as an object) and reverse
(one-to-many, the children as an array). `!hint` disambiguates when two
relations share a table (`select=users!author_id(name)`); an ambiguous or
unknown embed is `300 PGRST201` / `400 PGRST200`.

## Filters

```
?id=eq.1&name=ilike.*ada*                         # eq neq gt gte lt lte like ilike in is
?id=in.(1,2,3)&name=in.("Ada, Lovelace",Grace)     # quoted list values keep commas
?id=eq(any).{1,2,3}                               # (any) / (all) quantifier
?id=in.(1,2,3)&deleted_at=is.null
?id=not.eq.1&name=not.ilike.*x*                   # any operator takes the `not.` prefix
?id=isdistinct.1&name=match.^Ada                  # isdistinct, match / imatch
?tags=cs.{a,b}&span=adj.[1,5)                     # array/range: cs cd ov sl sr nxr nxl adj
?or=(status.eq.active,views.gt.100)&and=(id.gt.10,id.lt.20)
```

| Group | Operators |
| --- | --- |
| comparison | `eq` `neq` `gt` `gte` `lt` `lte` |
| pattern | `like` `ilike` `match` `imatch` |
| list / membership | `in` `is` (`null`, `true`, `false`, `unknown`) `isdistinct` |
| quantifiers | `eq(any).{…}` / `eq(all).{…}` (and any comparison operator) |
| text search | `fts` `plfts` `phfts` `wfts` (PostgreSQL / CockroachDB only) |
| array / range | `cs` `cd` `ov` `sl` `sr` `nxr` `nxl` `adj` (PostgreSQL / CockroachDB only) |
| JSON path | `data->>name=eq.x` (one segment) |
| type cast | `col::text` |

`fts`, the array/range operators and `match` exist only on engines that can
express them: PostgreSQL, CockroachDB, MySQL, MariaDB, SQL Server 2025 and
Oracle 23 (see [compatibility.md](compatibility.md)).

## Ordering, paging and counts

```
?order=created_at.desc.nullslast,name.asc
?order=created_at.desc&limit=10&offset=20
?comments.body=ilike.*sql*&comments.order=created_at.asc     # filter / order inside an embed
```

`Range: 0-9` pages like `limit`/`offset`. With a known total, a page shorter
than it is `206 Partial Content` and a range past it is `416` (`PGRST103`).

## `Prefer` headers

| Preference | Values | Effect |
| --- | --- | --- |
| `return` | `representation`, `minimal`, `headers-only` | Body returned by writes; `representation` honours `?select=`. |
| `count` | `exact`, `planned`, `estimated` | Sets `Content-Range`; works on reads too. |
| `resolution` | `merge-duplicates`, `ignore-duplicates` | Upsert with `?on_conflict=`. |
| `missing` | `default`, `nulls` | Missing columns on bulk insert. |
| `tx` | `commit`, `rollback` | Transaction outcome (when `txAllowOverride` is on). |
| `max-affected` | `N` | With `handling=strict`, a write touching more rows is `400 PGRST124`. |
| `handling` | `strict`, `lenient` | Unknown preferences are `400 PGRST122` unless `lenient`. |

A preference the server does not know is rejected with `400 PGRST122` unless
`handling=lenient` was sent; `handling=strict` additionally rejects unknown
preference tokens.

## Schemas and profiles

`Accept-Profile` (reads) and `Content-Profile` (writes) select one of the
configured `schemas`; the answer carries the matching `Content-Profile`. A
profile naming a schema that is not served is `406 PGRST106`.

## RPC

Routines are served at `GET|POST /rpc/:name`. Any routine is callable with
either method — volatility only picks the transaction mode, as upstream does.
A set-returning routine honours `Range` / `limit` / `offset`, and
`Accept: text/csv` or `application/vnd.pgrst.object+json` is negotiated after
the call, against the result line. `PGRST202` / `PGRST203` report an unknown
or overloaded routine.

## Query plans

`Accept: application/vnd.pgrst.plan` (or `+json` / `+text`) explains the
statement a read, write or routine call would run, instead of running it
(`options=analyze` does execute it). The media type is off by default, like
PostgREST's `db-plan-enabled`: enable it with `dbPlanEnabled: true` or
`ANYGREST_DB_PLAN_ENABLED=true`, otherwise the request answers `406 PGRST107`.
The response carries the plan media type with the echoed `for` and `options`;
`406 PGRST107` also answers when the engine cannot explain or cannot analyze. See
[postgrest-differences.md](postgrest-differences.md) for the per-engine shape.

## Response headers

- `Content-Range` on every table response; `Content-Profile` when a profile was negotiated.
- `Vary: Accept, Prefer, Range` on every response (success, error, 404) and the CORS
  headers when the request has an `Origin`.
- `Server-Timing` (unless `serverTiming: false`).
- `X-Request-Id` when `traceHeader` is set and the request carries it.

## Errors

Errors follow PostgREST: see [errors.md](errors.md).
