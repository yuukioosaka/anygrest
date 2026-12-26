/**
 * Catalogue-SQL selection per engine: each engine's relation/column catalogue
 * query lives in `db/introspect/views.ts`; which one a dialect reads is
 * decided here.
 */
import {
  bindEachPlaceholder,
  MYSQL_RELATIONS_SQL,
  MSSQL_RELATIONS_SQL,
  MSSQL_OBJECT_COLUMNS_SQL,
  ORACLE_RELATIONS_SQL,
  ORACLE_OBJECT_COLUMNS_SQL,
  type ViewCatalog,
} from '../db/introspect/views.js';
import { specFor } from './registry.js';

export function viewCatalog(dialect: string): ViewCatalog | undefined {
  switch (specFor(dialect).family) {
    case 'mysql':
      return { relationsSql: MYSQL_RELATIONS_SQL };
    case 'mssql':
      return { relationsSql: MSSQL_RELATIONS_SQL, columnsSql: MSSQL_OBJECT_COLUMNS_SQL };
    case 'oracle':
      return {
        relationsSql: ORACLE_RELATIONS_SQL,
        relationsBindings: bindEachPlaceholder(ORACLE_RELATIONS_SQL),
        columnsSql: ORACLE_OBJECT_COLUMNS_SQL,
        columnsBindings: (schema) => [schema],
      };
    default:
      return undefined;
  }
}

