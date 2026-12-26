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
| `types.ts` | `DialectSpec`, `DialectCapabilities`, `DialectSql`, `DialectSessionSpec`, `DialectConnectionSpec` |
| `shared.ts` | `BASE_CAPABILITIES`, `withCapabilities`, `postgresSql`, `mysqlSql`, `SESSION_SUPPORTED` |
| `errors.ts` | SQL Server / Oracle SQLSTATE tables (`mssqlSqlState`, `oracleSqlState`, `matchOracleColumn`) |
| `<engine>.ts` | One `DialectSpec` per engine: `postgres`, `cockroachdb`, `mysql`, `mariadb`, `mssql`, `oracle`, `sqlite` |
| `specs.ts` | The list of every spec (`DIALECT_SPECS`) |
| `registry.ts` | `SPECS` (`Record<Dialect, DialectSpec>`), `specFor`, `capabilitiesOf`, `dialectLabel`, `isKnownDialect`, `DEFAULT_DIALECT` |
| `casts.ts` | `CAST(x AS …)` target per engine (`CAST_DIALECTS`, `castTargetOf`) |
| `connections.ts` | Driver-side connection parsing (`mysqlConnection`, `mssqlConnection`), `fileUrlTarget`, `isMemoryUrl` |
| `catalogue.ts` | Which engine's view/column catalogue query is read (`viewCatalog`) |
| `introspection.ts` | Which schema / routine reader is used (`schemaReader`, `functionsReader`) |
| `privileges.ts` | OpenAPI privilege filtering per engine (`accessibleNames`) |
| `explain.ts` | `EXPLAIN` plan readers and `explainFor` |
| `sessions.ts` | Per-request session dispatch (`createSession`, `SESSION_CONTEXT_DIALECTS`) |
| `oracle-driver.ts` | Oracle `RETURNING … INTO` OUT-bind driver call |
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
4. Add the engine's entries in `introspection.ts`, `catalogue.ts`,
   `privileges.ts`, `casts.ts`, `explain.ts` and `sessions.ts`, plus its
   error-code translation (`errors.ts`). Connection setup comes from the
   spec's `connection` field (`connections.ts`).
5. Extend `test/knex.test.ts` / `test/dialects-sql.test.ts` with the new
   engine's expectations.

## Guidance

- Prefer the narrowest expression: a capability flag when a boolean decides
  the difference, a `DialectSql` function when the SQL text differs. Callers
  outside this directory do not compare engine names; selection tables that
  need a name (`introspection.ts`, `catalogue.ts`, `privileges.ts`, …) live
  here.
- New capability flags default to the PostgreSQL-family behaviour in
  `BASE_CAPABILITIES`; a new engine sets them explicitly in
  `withCapabilities`.
- `specFor()` accepts a dialect name (`'postgres'`), an alias (`'pg'`) or a
  `DialectInfo` object, and falls back to the SQLite spec for names it does
  not know (a database handed in by a test may carry an arbitrary dialect).
