# g9 handoff — read/select correctness (R7, R1, R9/R10)

Worktree `C:\repo\anygrest-agents\wt\a9`, branch `agent/9`. Status: DONE, committed.

## Baseline probes (before)

```
posts?select=id::int,title&limit=1   -> 400 {"code":"42704","message":"type \"int\" does not exist"}
posts?select=id::jsonb&limit=1       -> 400 42704
posts?select=id::text[]&limit=1      -> 400 42704
posts?select=email:id,id             -> [{"email":1},...]      (id dropped: first projection won)
posts?select=a:id,b:id               -> [{"a":1},...]          (b dropped)
posts?select=note,data->>note        -> 42703 (colliding JSON key shadowed/errored)
posts?select=id,comments(id)&comments.limit=1
                                     -> comments limited globally (one row total, not per post)
```

## Reference reading (PostgREST, read-only at C:\repo\postgrest)

- Aliases: `pgFmtSelectItem` always applies `pgFmtAs (Maybe Alias)` to a *field*
  select; embed aggregates are aliased with their own `rsSelName`
  (`src/library/PostgREST/Query/SqlFragment.hs:303-305`,
  `Query/QueryBuilder.hs:96-101`). Consequence implemented here: a top-level
  alias names the *output key only*, and an existing output name is never
  silently overwritten — duplicates get a `_2` suffix.
- Casts are passed to the engine verbatim: `CAST( <field> AS <cast> )`
  (`SqlFragment.hs:329-334`); the parser only validates the type *shape*, the
  engine reports an unknown type (42704). Our SQLite dialect additionally has
  to translate PostgREST type names to SQLite storage classes, otherwise every
  `::int`/`::jsonb`/`::text[]` was rejected by *our* whitelist instead of the
  engine.
- Embedded limit/offset: `RangeSpec.hs:252-259` turns `rel.limit/rel.offset`
  into a `LIMIT n OFFSET m` on the *embedded sub-select*. PostgREST fetches the
  embedded relation as one flat sub-query, so in practice the range applies to
  the whole embedded result set (a known PostgREST limitation; `EmbedSpec.hs`
  has no per-parent assertions). Per item R1 the assignment explicitly asks for
  **per-parent** semantics, so this branch deliberately diverges: it emits
  `row_number() over (partition by <fk> order by <embed order>)` and pages on
  that rank. That is a superset of PostgREST behaviour (identical output for
  single-parent results) and matches the item's acceptance criteria.

## Changes

### R7 — cast whitelist (`src/sql/select.ts`)

`castExpression()` is now dialect aware. A `CAST_TYPE` grammar check
(`^[A-Za-z_][A-Za-z0-9_ ]*(\[\])?$`) rejects junk with 42704 + hint, and for
SQLite the PostgREST type name is mapped to a SQLite affinity before casting:

| PostgREST type | SQLite cast |
| --- | --- |
| int/integer/bigint/smallint/bool/boolean | integer |
| json/jsonb/timestamp/timestamptz/date/time/varchar/char/text/uuid/inet/citext | text |
| `*[]` arrays | text |
| float4/float8/double precision | real |
| numeric/decimal/money | numeric |

Unknown-but-grammatical types still reach the engine (Postgres reports
`type "x" does not exist`, SQLite its own error) exactly like PostgREST, so
`id::jsonb` succeeds on SQLite and fails on Postgres.

### R1 — embed limit/offset is per parent (`src/sql/read.ts`)

`embedRelation()` no longer calls `.limit()/.offset()` on the child query.
Instead it wraps the child select twice:

```
select * from (
  select * from (
    select ..., row_number() over (partition by <fk> order by <child orders>) as __anygrest_rn
    from child
  ) __anygrest_window where __anygrest_rn > :offset
) __anygrest_page where __anygrest_rn <= :offset + :limit
```

Details:
- The partition key is the child-side foreign key (`childKey`) of the
  relation, so paging restarts for every parent.
- The window `order by` reuses the relation's own `order` terms plus the key as
  a tie-breaker (`childOrders`), so results are deterministic.
- `applyOrders(qb, orders, qualifier?)` now emits one term per column and can
  qualify with a table alias; `clearOrders()` keeps the wrapper's outer query
  free of the now-invalid window ordering.
- `limit=0` skips the child query entirely (empty embed, `!inner` drops the
  parent). `!inner` still drops parents whose paged embed is empty.
- `.limit()` in a sub-query is avoided (TOP is invalid there on MSSQL); the
  wrapper approach is portable across the 4 dialects.
- `count` embeds are unaffected (they aggregate, no window).

### R9/R10 — alias and JSON-key collisions (`src/sql/select.ts`, `src/sql/read.ts`)

`buildSelectList()`:
- `seenKey` is `JSON.stringify([column, cast, jsonPath, target])` so
  `id` and `id::text` coexist while an exact repeat still collapses.
- `*` seeds `JSON.stringify(['*', name])` (previously it seeded bare names,
  which made every later column look "already seen" and silently dropped it —
  that also produced the Postgres `column reference "id" is ambiguous` error).
- A JSON expression whose **output** name is already taken gets a private
  `uniqueAlias()` instead of overwriting (`note,data->>note` returns both).
- A cast item whose output name is taken is renamed the same way.
- A plain column colliding with an earlier output name
  (`outputNameTaken(table, select, node, list)`) is projected under a private
  alias and renamed back in `shapeSelectOrder`, so nothing is dropped.
- Required columns (embed keys, `order`/`filter` columns) are skipped when
  already projected as `*`, under an alias, or present in the list
  (fixes the duplicate `id` in `select=id,comments(id)`).

`shapeSelectOrder(row, select)` (new export) restores the requested key order
and writes each output key (`alias || jsonPath?.key || column`), applying the
`_2` suffix for duplicate output names. `readEntity()` runs it for the
top-level select, and `embedRelation()` runs it for embedded children (then
re-attaches nested embeds).

## Validation

- `npm test` — 176/176 pass (163 baseline + 13 new in `test/select.test.ts`).
- `npx tsc --noEmit` — clean.
- `npm run build` — clean.
- Postgres slot 9 (`postgres://postgres:postgres@127.0.0.1:4099/app`,
  probe `.local/pg1.ts`):
  - `id::int` 200, `id::bigint` 200 `"1"`, `id::boolean` 200 `true`,
    `created_at::timestamp` 200, `id::jsonb` / `id::text[]` 400 (engine casts
    rejected — no longer our 42704), `id::nosuchtype` 400.
  - `select=email:id,id` -> `{"email":1,"id":1}`; `select=a:id,b:id` ->
    `{"a":1,"b":1}`.
  - `comments.limit=2` -> 2 per parent; `+offset=1` -> rows 2..; `limit=1`
    -> 1 per parent; `!inner&limit=1` -> 3 parents; `count` embeds unchanged;
    nested `author:` alias inside an embed unchanged.
  - SQLite probes (`.local/p16.ts`) show the same shapes, plus per-parent
    forward embeds (`users?select=id,posts(id)&posts.limit=1`).

## New tests (`test/select.test.ts`, 13)

R7: `int`/`jsonb`/`bigint`/`boolean`/`timestamp`/`text[]` casts accepted,
unknown type still 42704. R1: per-parent limit, offset, `!inner`, `limit=0`,
forward embed. R9/R10: `email:id,id`, `a:id,b:id`, `note,data->>note`.

## Notes / follow-ups for the integrator

- The per-parent window is a deliberate divergence from PostgREST's flat
  embedded range; if strict parity is preferred, only `embedRelation()` /
  `fetchChildren()` in `src/sql/read.ts` need to change.
- Aliased output shaping for **write** responses and `app.ts` content-range
  handling were not touched (out of g9 scope); `shapeSelectOrder` is exported
  and reusable if the write path needs the same collision rules.
- No dependency or config changes.
