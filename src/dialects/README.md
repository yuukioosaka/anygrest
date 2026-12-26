# Database dialects

Everything anygrest knows about a database engine lives in this directory:
its aliases and URL schemes, its Knex client, the capability flags that change
the SQL it emits, the engine-specific SQL spellings (regex, `IS DISTINCT
FROM`, JSON paths, `ILIKE`, full-text search, row ids…), request-context
support, and its error-code translation.

Code elsewhere must not switch on an engine name; it asks the registry:

```ts
import { capabilitiesOf, specFor } from '../dialects/registry.js';

if (capabilitiesOf(dialect).insertReturning) { … }
const alias = specFor(dialect).sql.subqueryAlias;
```

## Files

| File | What it holds |
|---|---|
| `names.ts` | `Dialect` union, `DialectFamily`, `DIALECT_ALIASES`, `URL_SCHEMES`, `KNEX_CLIENTS`, `normalizeDialect`, `clientFromUrl`, `dialectFamily`, `isCockroach`, `dialectName` |
| `types.ts` | `DialectSpec`, `DialectCapabilities`, `DialectSql`, `DialectSessionSpec` |
| `shared.ts` | `BASE_CAPABILITIES`, `withCapabilities`, `postgresSql`, `mysqlSql`, `SESSION_SUPPORTED` |
| `errors.ts` | SQL Server / Oracle SQLSTATE tables (`mssqlSqlState`, `oracleSqlState`, `matchOracleColumn`) |
| `<engine>.ts` | One `DialectSpec` per engine: `postgres`, `cockroachdb`, `mysql`, `mariadb`, `mssql`, `oracle`, `sqlite` |
| `specs.ts` | The list of every spec (`DIALECT_SPECS`) |
| `registry.ts` | `SPECS` (`Record<Dialect, DialectSpec>`), `specFor`, `capabilitiesOf`, `dialectLabel` |
| `index.ts` | Public entry point of this module |

## Engines at a glance

| Dialect | Family | `insertReturning` | `upsert` | `nativeIlike` | `nullsOrdering` | `caseInsensitiveNames` | `session` | `EXPLAIN` |
|---|---|---|---|---|---|---|---|---|
| `postgres` | postgres | ✓ | ✓ | ✓ | ✓ | – | ✓ | JSON |
| `cockroachdb` | postgres | ✓ | ✓ | ✓ | ✓ | – | ✓ (no deferred) | text |
| `mysql` | mysql | – | ✓ | – | – | ✓ | ✓ | JSON |
| `mariadb` | mysql | – | ✓ | – | – | ✓ | ✓ | JSON |
| `mssql` | mssql | – | – (MERGE) | – | – | ✓ | ✓ | text |
| `oracle` | oracle | – | – (MERGE) | – | ✓ | ✓ | ✓ | text |
| `sqlite` | sqlite | ✓ | ✓ | – | – | ✓ | – | text |

## Adding an engine

1. Add the name to the `Dialect` union in `names.ts`, plus its aliases and URL
   scheme (`DIALECT_ALIASES`, `URL_SCHEMES`, `KNEX_CLIENTS`).
2. Write `src/dialects/<name>.ts` exporting a `DialectSpec`. Start from
   `postgresSql()` or `mysqlSql()` in `shared.ts` and override only the SQL
   wordings that differ; set every capability explicitly with
   `withCapabilities`.
3. Register it in `specs.ts` (`DIALECT_SPECS`). `SPECS` is typed
   `Record<Dialect, DialectSpec>`, so a missing registration fails to compile.
4. Add any engine-specific introspection (`src/db/schema.ts`), error-code
   translation (`errors.ts`), and connection setup (`src/db/knex.ts`).
5. Extend `test/knex.test.ts` / `test/dialects-sql.test.ts` with the new
   engine's expectations.

## Guidance

- Prefer the narrowest expression: a capability flag when a boolean decides
  the difference, a `DialectSql` function when the SQL text differs, and a
  `family` check only when the behaviour belongs to the whole engine family
  (e.g. PostgreSQL's `pg_proc` routine catalog).
- `specFor()` accepts a dialect name (`'postgres'`), an alias (`'pg'`) or a
  `DialectInfo` object, and falls back to the SQLite spec for names it does
  not know (a database handed in by a test may carry an arbitrary dialect).
