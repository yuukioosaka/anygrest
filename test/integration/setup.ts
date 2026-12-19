/**
 * Prepares the live databases and runs `test/integration/live.test.ts`.
 *
 *   wsl -e docker compose -f test/integration/docker-compose.yml up -d
 *   npm run test:integration
 *
 * Fixtures live in `sql/`. The parts that need privileges the test's own login
 * does not have (PostgreSQL roles, the Oracle context) run as the server's
 * superuser inside the container.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sql = (name: string): string => readFileSync(join(here, 'sql', name), 'utf8').replace(/\r\n/g, '\n');

const PORTS = { postgres: 55432, cockroachdb: 52657, mysql: 53306, mariadb: 53307, mssql: 51433, oracle: 51521, postgrest: 53000 };
const CONTAINERS = {
  postgres: 'anygrest-pg',
  cockroachdb: 'anygrest-crdb',
  mysql: 'anygrest-mysql',
  mariadb: 'anygrest-mariadb',
  mssql: 'anygrest-mssql',
  oracle: 'anygrest-oracle',
  postgrest: 'anygrest-pgrest',
};
const SA_PASSWORD = 'Str0ng!Passw0rd';

export const ENV: Record<string, string> = {
  ANYGREST_IT_POSTGRES: `postgres://authenticator:authenticator@localhost:${PORTS.postgres}/app`,
  ANYGREST_IT_COCKROACHDB: `postgres://root@localhost:${PORTS.cockroachdb}/app?sslmode=disable`,
  // The fixture fixes each id explicitly so the suites can refer to them.
  ANYGREST_IT_MYSQL: `mysql://authenticator:authenticator@localhost:${PORTS.mysql}/app`,
  ANYGREST_IT_MARIADB: `mysql://authenticator:authenticator@localhost:${PORTS.mariadb}/app`,
  // Root only runs the fixtures (`sql/mysql.sql`, `sql/cross-spec-mysql.sql`):
  // the test login `authenticator` owns nothing, its privileges come from the
  // `SET ROLE` `app_reader`/`web_user` the tokens ask for.
  ANYGREST_IT_MYSQL_ADMIN: `mysql://root:root@localhost:${PORTS.mysql}/app`,
  ANYGREST_IT_MARIADB_ADMIN: `mysql://root:root@localhost:${PORTS.mariadb}/app`,
  // `authenticator` owns nothing: it impersonates `web_user`/`anon` per request
  // (`EXECUTE AS USER`), so the security policy on `dbo.posts` is not bypassed
  // as it would be for `sa` (a sysadmin).
  ANYGREST_IT_MSSQL: `sqlserver://authenticator:${encodeURIComponent('Authenticator!Passw0rd')}@localhost:${PORTS.mssql}/app`,
  // `sa` only runs the cross-spec fixture's grants (SQL Server's `CREATE TABLE`
  // permission does not give the creator DML on the table it creates, and the
  // test login cannot grant itself); the tests connect as `authenticator`.
  ANYGREST_IT_MSSQL_ADMIN: `sqlserver://sa:${encodeURIComponent(SA_PASSWORD)}@localhost:${PORTS.mssql}/app?encrypt=false`,
  ANYGREST_IT_ORACLE: `oracle://web_user:web_user@localhost:${PORTS.oracle}/FREEPDB1`,
  // The reference PostgREST (`test/integration/docker-compose.yml`, port
  // 53000), only used by the parity test when it is running.
  ANYGREST_IT_POSTGREST_REFERENCE: `http://localhost:${PORTS.postgrest}`,
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function docker(args: string[], input?: string): void {
  // Runs inside WSL when Node is installed there, from Windows otherwise.
  const wsl = process.platform === 'linux' ? 'docker' : 'wsl';
  const argv = process.platform === 'linux' ? args : ['-e', 'docker', ...args];
  execFileSync(wsl, argv, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

async function waitFor(label: string, probe: () => Promise<unknown>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      await probe();
      return;
    } catch (error) {
      last = error;
    }
    await sleep(2000);
  }
  throw new Error(`${label} not ready after ${timeoutMs / 1000}s: ${String((last as Error)?.message ?? last)}`);
}

/** Sends a SQL file into a container's client, as the container's own user. */
function runFile(container: string, command: string[], file: string): void {
  docker(['exec', '-i', container, ...command], sql(file).replace(/\r\n/g, '\n'));
}

/**
 * Runs `sqlplus` through `/bin/sh -l` so the command line is expanded inside
 * the container. The Oracle image's `sqlplus` sometimes exits without flushing
 * its history file, after which `docker exec` never returns even though the
 * statement ran; the login shell lets that exit path finish.
 */
function runOracleFile(user: string, file: string): void {
  const input = sql(file).replace(/\r\n/g, '\n');
  const command = `sqlplus -s '${user}' <<'ANYGREST_SQL'\n${input}\nANYGREST_SQL\n`;
  const oracleArgv = process.platform === 'linux' ? ['exec', '-i', CONTAINERS.oracle, '/bin/sh', '-l', '-c', command] : ['-e', 'docker', 'exec', '-i', CONTAINERS.oracle, '/bin/sh', '-l', '-c', command];
  execFileSync(process.platform === 'linux' ? 'docker' : 'wsl', oracleArgv, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
}

/**
 * The docker network a container is attached to, ignoring docker's defaults.
 * A container started by hand on the default bridge has no user network: the
 * reference PostgREST then reaches it through the host instead.
 */
function dockerNetwork(container: string): string | undefined {
  const wsl = process.platform === 'linux' ? 'docker' : 'wsl';
  const argv = process.platform === 'linux'
    ? ['inspect', container, '--format', '{{json .NetworkSettings.Networks}}']
    : ['-e', 'docker', 'inspect', container, '--format', '{{json .NetworkSettings.Networks}}'];
  const names = Object.keys(JSON.parse(execFileSync(wsl, argv, { encoding: 'utf8' })) as Record<string, unknown>);
  return names.find((name) => name !== 'host' && name !== 'bridge' && name !== 'none');
}

/** The containers already on a docker network, by container name. */
function networkMembers(network: string): string[] {
  const wsl = process.platform === 'linux' ? 'docker' : 'wsl';
  const argv = process.platform === 'linux'
    ? ['network', 'inspect', network, '--format', '{{json .Containers}}']
    : ['-e', 'docker', 'network', 'inspect', network, '--format', '{{json .Containers}}'];
  const containers = JSON.parse(execFileSync(wsl, argv, { encoding: 'utf8' })) as Record<string, { Name: string }>;
  return Object.values(containers).map((entry) => entry.Name);
}

async function main(): Promise<void> {
  const knex = (await import('knex')).default;
  const oracledb = (await import('oracledb')).default;

  // The reference PostgREST must reach `postgres` by its container name, so it
  // is joined to the database's own network instead of a compose one. When both
  // come from `docker-compose.yml` compose has already done this.
  const attached = dockerNetwork(CONTAINERS.postgres);
  if (attached && !networkMembers(attached).includes(CONTAINERS.postgrest)) {
    docker(['network', 'connect', '--alias', 'postgres', attached, CONTAINERS.postgrest]);
  }

  // -------------------------------------------------------------------------
  // PostgreSQL (roles + RLS) and the reference PostgREST
  // -------------------------------------------------------------------------

  const pgAdmin = { client: 'pg', connection: `postgres://postgres:postgres@localhost:${PORTS.postgres}/app` };
  await waitFor('postgres', () => knex(pgAdmin).raw('select 1'), 120000);
  runFile(CONTAINERS.postgres, ['psql', '-U', 'postgres', '-d', 'app', '-q', '-v', 'ON_ERROR_STOP=1'], 'postgres.sql');

  // -------------------------------------------------------------------------
  // CockroachDB
  // -------------------------------------------------------------------------

  await waitFor(
    'cockroachdb',
    async () => {
      const { Pool } = await import('pg');
      const pool = new Pool({ connectionString: ENV.ANYGREST_IT_COCKROACHDB, max: 1 });
      try {
        await pool.query('select 1');
      } finally {
        await pool.end();
      }
    },
    180000,
  );
  const crdb = ['exec', '-i', CONTAINERS.cockroachdb, 'cockroach', 'sql', '--insecure', '--database=defaultdb'];
  docker(crdb, sql('cockroachdb.sql'));
  docker(
    crdb,
    [
      `insert into app.users (id, name, email) values (1,'Ada Lovelace','ada@example.com'),(2,'Alan Turing','alan@example.com'),(3,'Grace Hopper','grace@example.com');`,
      `insert into app.posts (id, owner, title, body, published) values (1,'user-1','Hello','first',true),(2,'user-2','Second','second',true),(3,'user-1','Draft','wip',false);`,
      `insert into app.comments (id, post_id, body) values (1,1,'nice'),(2,1,'thanks'),(3,3,'wip');`,
    ].join('\n'),
  );

  // -------------------------------------------------------------------------
  // MySQL / MariaDB (the fixture recreates the database)
  // -------------------------------------------------------------------------

  for (const name of ['mysql', 'mariadb'] as const) {
    await waitFor(
      name,
      () => knex({ client: 'mysql2', connection: { host: 'localhost', port: PORTS[name], user: 'root', password: 'root' } }).raw('select 1'),
      180000,
    );
    runFile(CONTAINERS[name], [name === 'mysql' ? 'mysql' : 'mariadb', '-uroot', '-proot', '-e', 'source /dev/stdin'], 'mysql.sql');
  }

  // -------------------------------------------------------------------------
  // MSSQL (the fixture drops/recreates `app` from master)
  // -------------------------------------------------------------------------

  await waitFor(
    'mssql',
    () =>
      knex({
        client: 'mssql',
        connection: {
          server: 'localhost',
          port: PORTS.mssql,
          user: 'sa',
          password: SA_PASSWORD,
          database: 'master',
          options: { trustServerCertificate: true },
        },
      }).raw('select 1'),
    240000,
  );
  runFile(
    CONTAINERS.mssql,
    ['/opt/mssql-tools18/bin/sqlcmd', '-S', 'localhost', '-U', 'sa', '-P', SA_PASSWORD, '-C', '-b'],
    'mssql.sql',
  );

  // -------------------------------------------------------------------------
  // Oracle: schema as `app`, context namespace as SYSDBA in CDB$ROOT
  // -------------------------------------------------------------------------

  await waitFor(
    'oracle',
    async () => {
      const connection = await oracledb.getConnection({
        connectString: `localhost:${PORTS.oracle}/FREEPDB1`,
        user: 'app',
        password: 'app',
      });
      await connection.close();
    },
    360000,
  );
  runOracleFile('/ as sysdba', 'oracle-sysdba.sql');
  // Schema first: `oracle-pdb-sysdba.sql` grants on the tables `oracle.sql`
  // creates (and on the owner schema, which `SET ROLE` needs).
  runOracleFile('app/app@localhost:1521/FREEPDB1', 'oracle.sql');
  runOracleFile('sys/oracle@localhost:1521/FREEPDB1 as sysdba', 'oracle-pdb-sysdba.sql');

  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'test/integration/live.test.ts'], {
    stdio: 'inherit',
    env: { ...process.env, ...ENV },
  });
  process.exit(result.status ?? 1);
}

await main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
