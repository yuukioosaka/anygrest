/**
 * OpenAPI privilege filtering per engine: the names the request's role may
 * reach. PostgreSQL reads `pg_catalog` privilege functions; MySQL/MariaDB,
 * SQL Server and Oracle read their own catalogs; the caller decides whether
 * privilege filtering runs at all (`openapi.ts` `visibleSchema`).
 */
import type { Knex } from 'knex';
import type { DialectInfo } from './names.js';
import { specFor } from './registry.js';

interface Row {
  [key: string]: unknown;
}

/** Results of a raw query, across the drivers (pg/mssql `rows`, mysql2 `[rows]`, oracledb `rows`). */
async function rawRows(knex: Knex, sql: string, bindings: string[] = []): Promise<Row[]> {
  const result = (await knex.raw(sql, bindings)) as { rows?: Row[] } | [Row[], unknown] | Row[];
  if (Array.isArray(result)) {
    // mysql2 returns `[rows, fields]`; the other drivers a plain row array.
    return Array.isArray(result[0]) ? (result[0] as Row[]) : (result as Row[]);
  }
  return result.rows ?? [];
}

/** The relation names of a catalogue query; the driver may spell the alias `NAME`. */
function nameSet(rows: Row[], key = 'name'): Set<string> {
  return new Set(rows.map((row) => String(row[key] ?? row[key.toUpperCase()] ?? row[key.toLowerCase()] ?? '')));
}

/**
 * A privilege filter's result: the names the request's role may reach. When
 * the engine cannot answer (no privilege catalogue, or the query fails), the
 * filter throws and the caller serves an empty document instead of the full
 * cache.
 */
export interface AccessibleNames {
  tables: Set<string>;
  functions: Set<string>;
}

/** The names a dialect's privilege catalog lets the request's role reach. */
export async function accessibleNames(knex: Knex, dialect: DialectInfo | string, schema: string): Promise<AccessibleNames> {
  return specFor(dialect).capabilities.searchPath
    ? postgresAccessible(knex, schema)
    : otherAccessible(knex, dialect, schema);
}

/*
 * `CatalogQuery.accessibleTables` / `accessibleFuncs` (`Catalog/Query.hs`): the
 * names the *current* role may reach. PostgREST runs them inside the request's
 * transaction (`openApiBody`, `MainTx.hs:289-297`), so the document lists
 * exactly what that role could query. The table test is the query's own
 * `pg_has_role(relowner, 'USAGE') OR has_*_privilege(...)` disjunction — a
 * SELECT-rights check alone would hide `authors_only` from the owner.
 *
 * `relispartition` is `NULL` on CockroachDB rather than `false`, and a bare
 * `NOT c.relispartition` is `NULL` for it, which dropped every table and left
 * the document with nothing but `/` and the routines.
 */
const ACCESSIBLE_TABLES_SQL = `
  SELECT c.relname AS "name"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('v', 'r', 'm', 'f', 'p')
    AND c.relnamespace = quote_ident(?)::regnamespace
    AND (
      pg_has_role(c.relowner, 'USAGE')
      OR has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      OR has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
    )
    AND NOT coalesce(c.relispartition, false)
  ORDER BY c.relname
`;

const ACCESSIBLE_FUNCTIONS_SQL = `
  SELECT DISTINCT p.proname AS "name"
  FROM pg_proc p
  WHERE p.pronamespace = quote_ident(?)::regnamespace
    AND (p.prokind <> 'f' OR has_function_privilege(p.oid, 'EXECUTE'))
`;

/** PostgreSQL: the owner / privilege / EXECUTE checks PostgREST runs, as the request's role. */
async function postgresAccessible(knex: Knex, schema: string): Promise<AccessibleNames> {
  const [tableRows, functionRows] = await Promise.all([
    rawRows(knex, ACCESSIBLE_TABLES_SQL, [schema]),
    rawRows(knex, ACCESSIBLE_FUNCTIONS_SQL, [schema]),
  ]);
  return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
}

/**
 * MySQL/MariaDB, MSSQL and Oracle read their own privilege catalogs, as the
 * request's role (the session has applied `SET ROLE` / `EXECUTE AS USER`):
 *
 * - MySQL/MariaDB: `information_schema` reports the *current* user's grants
 *   (`TABLE_PRIVILEGES`, `COLUMN_PRIVILEGES`). Neither engine has a
 *   `ROUTINE_PRIVILEGES` table, so routine EXECUTE is checked per routine
 *   with `information_schema.ROUTINES`: a routine is callable when the user
 *   holds the database-wide `EXECUTE` (or `ALL`) privilege, the login owns it
 *   (the definer), or — on MariaDB — the role's own grants apply. MySQL and
 *   MariaDB disagree on `ROUTINE_PRIVILEGES` and on role grants, so the two
 *   have their own branches.
 * - MSSQL: `information_schema` does not expose routine privileges at all
 *   (`ROUTINE_PRIVILEGES` does not exist); `sys.database_permissions` and
 *   `HAS_PERMS_BY_NAME` do, scoped to the `EXECUTE AS USER` identity.
 * - Oracle reads `USER_TAB_PRIVS` / `USER_COL_PRIVS` (grants to the user, its
 *   enabled roles, and `PUBLIC` through `SESSION_ROLES`). `USER_TAB_PRIVS`
 *   names the granted object `TABLE_NAME` (there is no `OBJECT_NAME`).
 *
 * SQLite has no roles or privileges at all, so there is nothing to filter (it
 * is handled in `visibleSchema`).
 */
async function otherAccessible(knex: Knex, dialect: DialectInfo | string, schema: string): Promise<AccessibleNames> {
  switch (specFor(dialect).family) {
    case 'mysql': {
      // MySQL/MariaDB's `information_schema` privilege views only report the
      // *login's own* grants to a session (`TABLE_PRIVILEGES`,
      // `COLUMN_PRIVILEGES`, `USER_PRIVILEGES`), not the grants of the roles
      // `SET ROLE` enabled — and neither engine has a `ROUTINE_PRIVILEGES`
      // table. The role's grants come from a different catalog per engine:
      // MySQL 8 lists them in `ROLE_TABLE_GRANTS` / `ROLE_COLUMN_GRANTS` /
      // `ROLE_ROUTINE_GRANTS` (matched against `ENABLED_ROLES`); MariaDB has
      // no such tables and its `SHOW GRANTS` expands the enabled roles' grants
      // as `GRANT … ON db.tbl TO role` lines.
      const bare = (expr: string): string => `SUBSTRING_INDEX(REPLACE(REPLACE(REPLACE(${expr}, '''', ''), '"', ''), '\`', ''), '@', 1)`;
      const user = bare('CURRENT_USER()');
      if (specFor(dialect).capabilities.roleGrantsViaShowGrants) {
        // MariaDB: `SHOW GRANTS` lists the login's grants and, for every role
        // the session enabled, the role's grants (`GRANT … ON db.tbl TO
        // role`). Parse the lines whose grantee is the login or an enabled
        // role (`ENABLED_ROLES`).
        const [grantRows, enabledRows, userRows, dbRows] = await Promise.all([
          rawRows(knex, 'SHOW GRANTS'),
          rawRows(knex, 'SELECT ROLE_NAME AS name FROM information_schema.ENABLED_ROLES'),
          rawRows(knex, `SELECT ${user} AS name`),
          rawRows(knex, 'SELECT DATABASE() AS name'),
        ]);
        const enabled = nameSet(enabledRows);
        for (const row of userRows) enabled.add(String(row.name ?? row.NAME ?? ''));
        const database = String(dbRows[0]?.name ?? dbRows[0]?.NAME ?? '');
        const tables = new Set<string>();
        const functions = new Set<string>();
        const unquote = (name: string): string => name.replace(/`/g, '').replace(/^'|'$/g, '');
        for (const row of grantRows) {
          const line = String(Object.values(row)[0] ?? '');
          const grant = /^GRANT (.+) ON (.+?) TO (.+?)(?: IDENTIFIED BY .*)?$/i.exec(line);
          if (!grant) continue;
          const privs = grant[1] ?? '';
          const target = grant[2] ?? '';
          const grantee = grant[3] ?? '';
          if (!enabled.has(unquote(grantee).replace(/@.*$/, ''))) continue;
          const fn = /^FUNCTION (.+?)\.(.+)$/i.exec(target);
          if (fn) {
            if (unquote(fn[1] ?? '') === database && /EXECUTE|ALL/i.test(privs)) functions.add(unquote(fn[2] ?? ''));
            continue;
          }
          if (/^(PROCEDURE|TABLE) /i.test(target)) continue;
          const table = /^(.+?)\.(.+)$/.exec(target);
          if (!table) continue;
          const owner = unquote(table[1] ?? '');
          if (owner !== '*' && owner !== database) continue;
          const name = unquote(table[2] ?? '');
          if (name === '*') tables.add('*');
          else if (/SELECT|INSERT|UPDATE|DELETE|REFERENCES|ALL/i.test(privs)) tables.add(name);
        }
        const tableRows = tables.has('*')
          ? await rawRows(knex, 'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()')
          : [...tables].map((name) => ({ name }));
        return { tables: nameSet(tableRows), functions };
      }
      // MySQL 8: direct grants from the privilege views, role grants from the
      // `ROLE_*` tables joined with `ENABLED_ROLES`.
      const [tableRows, functionRows] = await Promise.all([
        rawRows(knex, `
          SELECT DISTINCT TABLE_NAME AS name
          FROM information_schema.TABLE_PRIVILEGES
          WHERE TABLE_SCHEMA = DATABASE()
            AND ${bare('GRANTEE')} = ${user}
            AND PRIVILEGE_TYPE IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES')
          UNION
          SELECT DISTINCT TABLE_NAME
          FROM information_schema.COLUMN_PRIVILEGES
          WHERE TABLE_SCHEMA = DATABASE()
            AND ${bare('GRANTEE')} = ${user}
            AND PRIVILEGE_TYPE IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
          UNION
          SELECT DISTINCT rt.TABLE_NAME
          FROM information_schema.ROLE_TABLE_GRANTS rt
          JOIN information_schema.ENABLED_ROLES er ON er.ROLE_NAME = ${bare('rt.GRANTEE')}
          WHERE rt.TABLE_SCHEMA = DATABASE()
            AND (FIND_IN_SET('SELECT', UPPER(rt.PRIVILEGE_TYPE)) OR FIND_IN_SET('INSERT', UPPER(rt.PRIVILEGE_TYPE))
              OR FIND_IN_SET('UPDATE', UPPER(rt.PRIVILEGE_TYPE)) OR FIND_IN_SET('DELETE', UPPER(rt.PRIVILEGE_TYPE))
              OR FIND_IN_SET('REFERENCES', UPPER(rt.PRIVILEGE_TYPE)) OR rt.PRIVILEGE_TYPE = 'ALL')
          UNION
          SELECT DISTINCT rc.TABLE_NAME
          FROM information_schema.ROLE_COLUMN_GRANTS rc
          JOIN information_schema.ENABLED_ROLES er ON er.ROLE_NAME = ${bare('rc.GRANTEE')}
          WHERE rc.TABLE_SCHEMA = DATABASE()
            AND (FIND_IN_SET('SELECT', UPPER(rc.PRIVILEGE_TYPE)) OR FIND_IN_SET('INSERT', UPPER(rc.PRIVILEGE_TYPE))
              OR FIND_IN_SET('UPDATE', UPPER(rc.PRIVILEGE_TYPE)) OR FIND_IN_SET('REFERENCES', UPPER(rc.PRIVILEGE_TYPE)))
        `),
        rawRows(knex, `
          SELECT DISTINCT r.ROUTINE_NAME AS name
          FROM information_schema.ROUTINES r
          WHERE r.ROUTINE_SCHEMA = DATABASE()
            AND r.ROUTINE_TYPE = 'FUNCTION'
            AND (r.DEFINER = CURRENT_USER()
              OR EXISTS (SELECT 1 FROM information_schema.USER_PRIVILEGES up
                         WHERE up.PRIVILEGE_TYPE IN ('EXECUTE', 'ALL PRIVILEGES')
                           AND ${bare('up.GRANTEE')} = ${user})
              OR EXISTS (SELECT 1 FROM information_schema.ROLE_ROUTINE_GRANTS rr
                         JOIN information_schema.ENABLED_ROLES er ON er.ROLE_NAME = ${bare('rr.GRANTEE')}
                         WHERE rr.ROUTINE_SCHEMA = DATABASE()
                           AND rr.ROUTINE_NAME = r.ROUTINE_NAME
                           AND rr.PRIVILEGE_TYPE = 'EXECUTE'))
        `),
      ]);
      return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
    }
    case 'mssql': {
      // `EXECUTE AS USER` makes `CURRENT_USER` the request's user. Tables are
      // filtered by the `information_schema` privilege views, which are
      // scoped to `CURRENT_USER` (a fixed database role bypasses the
      // per-object rows: `db_owner`, the data reader/writer roles). SQL Server
      // has no `information_schema.ROUTINE_PRIVILEGES`, so routines use
      // `HAS_PERMS_BY_NAME` on the routines the catalogue lists for the
      // current user: a scalar function (`FN`) is callable with `EXECUTE`,
      // while a table-valued function (`IF`/`TF`) is queried with `SELECT`
      // (SQL Server refuses an object-level `GRANT EXECUTE` on them).
      // SQL Server has no schema namespace at the request level (`Accept-Profile`
      // answers to `public`); the exposed tables live in the login's default
      // schema, which `SCHEMA_NAME()` names (as the introspection queries use).
      const [tableRows, functionRows] = await Promise.all([
        rawRows(knex, `
          SELECT DISTINCT t.TABLE_NAME AS name
          FROM information_schema.TABLES t
          WHERE t.TABLE_SCHEMA = ISNULL(SCHEMA_NAME(), 'dbo')
            AND (IS_MEMBER('db_owner') = 1
              OR IS_ROLEMEMBER('db_datareader') = 1 OR IS_ROLEMEMBER('db_datawriter') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'SELECT') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'INSERT') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'UPDATE') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'DELETE') = 1)
        `),
        rawRows(knex, `
          SELECT DISTINCT r.ROUTINE_NAME AS name
          FROM information_schema.ROUTINES r
          WHERE r.ROUTINE_SCHEMA = ISNULL(SCHEMA_NAME(), 'dbo')
            AND (HAS_PERMS_BY_NAME(QUOTENAME(r.ROUTINE_SCHEMA) + '.' + QUOTENAME(r.ROUTINE_NAME), 'OBJECT', 'EXECUTE') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(r.ROUTINE_SCHEMA) + '.' + QUOTENAME(r.ROUTINE_NAME), 'OBJECT', 'SELECT') = 1)
        `),
      ]);
      return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
    }
    case 'oracle': {
      // `SESSION_ROLES` is the role set the request's session holds (`SET ROLE`
      // changed it); `USER` and `PUBLIC` are always grant recipients.
      const grantees = `(SELECT USER FROM dual UNION SELECT role FROM session_roles UNION SELECT 'PUBLIC' FROM dual)`;
      const [tableRows, functionRows] = await Promise.all([
        rawRows(knex, `
          SELECT DISTINCT TABLE_NAME AS name
          FROM user_tab_privs
          WHERE GRANTEE IN ${grantees}
            AND PRIVILEGE IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'READ', 'REFERENCES')
          UNION
          SELECT DISTINCT TABLE_NAME
          FROM user_col_privs
          WHERE GRANTEE IN ${grantees}
            AND PRIVILEGE IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
        `),
        rawRows(knex, `
          SELECT DISTINCT TABLE_NAME AS name
          FROM user_tab_privs
          WHERE GRANTEE IN ${grantees} AND PRIVILEGE = 'EXECUTE'
        `),
      ]);
      return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
    }
    default:
      throw new Error(`privilege filtering is not implemented for '${dialect}'`);
  }
}