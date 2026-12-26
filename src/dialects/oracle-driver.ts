/**
 * Oracle `RETURNING … INTO` OUT-bind execution: the `oracledb` driver call
 * lives here so the SQL builders carry no driver import.
 */
import type { Knex } from 'knex';

export async function oracleExecute(
  knex: Knex,
  sql: string,
  binds: unknown[],
  key: string,
): Promise<unknown> {
  // The bind direction is a numeric constant in `oracledb`; the string form is
  // rejected with `NJS-013`.
  const oracledb = (await import('oracledb')).default;
  type OracleConnection = {
    executeAsync: (sql: string, binds: unknown, options?: unknown) => Promise<{ outBinds?: unknown[] }>;
  };
  const client = knex.client as unknown as {
    acquireConnection: () => Promise<OracleConnection>;
    releaseConnection: (connection: OracleConnection) => Promise<void>;
  };
  const connection = await client.acquireConnection();
  try {
    const response = await connection.executeAsync(
      sql,
      [...binds.slice(0, -1), { dir: oracledb.BIND_OUT, type: oracledb.STRING }],
      { autoCommit: false },
    );
    const out = response.outBinds?.[0];
    return [[{ [key]: out }], []];
  } finally {
    await client.releaseConnection(connection);
  }
}
