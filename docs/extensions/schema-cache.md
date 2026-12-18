# Schema cache snapshots (anygrest extension)

> PostgREST has no on-disk schema cache; this is an anygrest extension.

Introspect a database once, write the result to a JSON file at build time,
and at runtime serve requests from the file without introspecting the database
again. A package can ship the snapshot with its own output, so the host does
not have to name a path.

## Save at build time, load at runtime

```ts
// build step (needs a reachable database)
await createAnygrest(database, { schemaCache: { path: 'schema-cache.json', save: true } });

// runtime (no schema queries at startup)
const anygrest = await createAnygrest(database, { schemaCache: { path: 'schema-cache.json', load: true } });
```

## Options

`schemaCache: { path?, load?, save?, bundled? }`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `path` | `string \| URL` | `schema-cache.json` in the working directory | JSON file the snapshot is written to and read from. A `URL` is read as a `file:` URL, so `new URL('./schema-cache.json', import.meta.url)` locates a snapshot shipped beside the module that loads it. |
| `load` | `boolean` | `false` | Read the snapshot from `path` instead of introspecting. |
| `save` | `boolean` | `false` | Write the snapshot to `path` after the startup introspection. Applies to startup only; `reload()` does not write. |
| `bundled` | `boolean` | `false` | Serve from a snapshot beside the calling module without naming its path: `schemaCache.json` next to the module that called `createAnygrest` (the entry the build/bundler produced, e.g. `dist/server.js`), then `schema-cache.json` beside it. Searched only when that module is a real file on disk; otherwise `cwd`'s names are tried. Equivalent to `load: true` with automatic path resolution; `save` still honours `path`. |

When `path` is unset and `load` or `save` is set, the file is
`schema-cache.json` in the working directory.

## File format

The file is JSON (`format: "anygrest.schema-cache"`, `formatVersion`,
`version`, `dialect`, and a `schemas` list with one snapshot — `schema`,
tables, functions, relations — per served schema). A single-schema snapshot
whose tables sit at the top level (the first format) is still accepted.
`schemas: ['a', 'b']` is served from one document that holds both entries.

## Fallback and `reload()`

When a snapshot cannot be used, anygrest logs the reason to stderr and falls
back to introspecting the database (per schema — the other schemas still come
from the snapshot). A snapshot is rejected when:

- the file is missing or unparsable,
- it was written for another `dialect`,
- it was written for another `formatVersion`,
- it was written by another anygrest `version`,
- it names a schema that is not one of the served schemas.

`reload()` always introspects and does not rewrite the file. `tables` is still
applied to a loaded cache.

## Helpers for hosts that manage the file

These are exported from `anygrest`:

- `serializeSchemaCache(cache)` / `deserializeSchemaCache(snapshot, dialect, schema, db)`
- `serializeSchemaCaches(schemas)` / `deserializeSchemaCaches(snapshot, dialect, declared, db)`
- `snapshotEntries(snapshot)`
- `SCHEMA_CACHE_FORMAT_VERSION`
- types `SchemaCacheSnapshot`, `SchemaCache`, `TableMeta`, `ColumnMeta`, `RelationMeta`

`serializeSchemaCache` takes a `SchemaCache`; `deserializeSchemaCache` returns
one built from a snapshot, or `null` when it cannot be used.

## In your own CI

Generate the snapshot as a step of your build and ship it with your package:

```json
{
  "scripts": {
    "schema:cache": "tsx scripts/save-schema.ts"
  }
}
```

```ts
// scripts/save-schema.ts
import { createAnygrest, connectDatabase } from 'anygrest';

const database = connectDatabase({ client: 'postgres', connection: process.env.DATABASE_URL });
await createAnygrest(database, { schemaCache: { path: 'dist/schema-cache.json', save: true } });
// exit: close the pool
```

At runtime, load it with `bundled: true` so the host does not have to know the
file name:

```ts
const anygrest = await createAnygrest(database, { schemaCache: { bundled: true } });
```
