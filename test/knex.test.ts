import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import knex, { type Knex } from 'knex';
import {
  DIALECT_ALIASES,
  booleanTypeCast,
  caseInsensitiveKeys,
  clientFromUrl,
  connectDatabase,
  defineSafeProperty,
  dialectCapabilities,
  dialectFamily,
  dialectInfo,
  isCockroach,
  normalizeDialect,
  type Dialect,
  type DialectInfo,
} from '../src/db/knex.ts';

// `PG_TEXT_TYPE_OIDS` in src/db/knex.ts: 8 scalar types and their arrays.
const PG_TEXT_TYPE_COUNT = 16;

describe('dialect names and URL schemes', () => {
  it('normalizes every alias, case-insensitively', () => {
    for (const [alias, dialect] of Object.entries(DIALECT_ALIASES)) {
      assert.equal(normalizeDialect(alias), dialect, alias);
      assert.equal(normalizeDialect(alias.toUpperCase()), dialect, alias);
    }
    assert.equal(normalizeDialect('oracle12c'), undefined);
  });

  it('reads the client a connection URL scheme names', () => {
    assert.equal(clientFromUrl('postgres://u@h/db'), 'postgres');
    assert.equal(clientFromUrl('postgresql://u@h/db'), 'postgres');
    assert.equal(clientFromUrl('POSTGRES://u@h/db'), 'postgres');
    assert.equal(clientFromUrl('mysql://u@h/db'), 'mysql');
    assert.equal(clientFromUrl('mariadb://u@h/db'), 'mariadb');
    assert.equal(clientFromUrl('cockroachdb://u@h/db'), 'cockroachdb');
    assert.equal(clientFromUrl('cockroach://u@h/db'), 'cockroachdb');
    assert.equal(clientFromUrl('sqlserver://u@h/db'), 'mssql');
    assert.equal(clientFromUrl('mssql://u@h/db'), 'mssql');
    assert.equal(clientFromUrl('oracle://u@h/db'), 'oracle');
    // sqlite has no server: the caller handles it, the scheme maps to no client.
    assert.equal(clientFromUrl('sqlite:///tmp/app.db'), undefined);
    assert.equal(clientFromUrl('redis://h:6379'), undefined);
    assert.equal(clientFromUrl('mysql2://u@h/db'), undefined);
    assert.equal(clientFromUrl('not a url'), undefined);
  });

  it('maps each dialect to its SQL family', () => {
    assert.equal(dialectFamily('sqlite'), 'sqlite');
    assert.equal(dialectFamily('postgres'), 'postgres');
    assert.equal(dialectFamily('cockroachdb'), 'postgres');
    assert.equal(dialectFamily('mysql'), 'mysql');
    assert.equal(dialectFamily('mariadb'), 'mysql');
    assert.equal(dialectFamily('mssql'), 'mssql');
    assert.equal(dialectFamily('oracle'), 'oracle');
  });

  it('recognises CockroachDB in every DialectInfo shape', () => {
    assert.equal(isCockroach('cockroachdb'), true);
    assert.equal(isCockroach('postgres'), false);
    assert.equal(isCockroach({ dialect: 'cockroachdb' }), true);
    assert.equal(isCockroach({ dialect: 'postgres', cockroach: true }), true);
    assert.equal(isCockroach({ dialect: 'postgres', cockroach: false }), false);
    assert.equal(isCockroach({ dialect: 'postgres' }), false);
  });

  it('carries the CockroachDB marker into the introspection shape only when set', () => {
    assert.equal(dialectInfo({ dialect: 'postgres' }), 'postgres');
    assert.equal(dialectInfo({ dialect: 'postgres', cockroach: false }), 'postgres');
    assert.deepEqual(dialectInfo({ dialect: 'postgres', cockroach: true }), { dialect: 'postgres', cockroach: true });
  });
});

describe('dialectCapabilities', () => {
  const caps = (dialect: DialectInfo) => dialectCapabilities(dialect);

  it('describes the PostgreSQL family', () => {
    assert.deepEqual(caps('postgres'), {
      nativeIlike: true,
      insertReturning: true,
      booleanLiterals: true,
      upsert: true,
      explainJson: true,
      nullsOrdering: true,
    });
    assert.deepEqual(caps('cockroachdb'), {
      nativeIlike: true,
      insertReturning: true,
      booleanLiterals: true,
      upsert: true,
      explainJson: false,
      nullsOrdering: true,
    });
    assert.deepEqual(caps({ dialect: 'cockroachdb', cockroach: true }), caps('cockroachdb'));
  });

  it('describes SQLite, MySQL, SQL Server and Oracle', () => {
    assert.deepEqual(caps('sqlite'), {
      nativeIlike: false,
      insertReturning: true,
      booleanLiterals: false,
      upsert: true,
      explainJson: false,
      nullsOrdering: false,
    });
    for (const dialect of ['mysql', 'mariadb'] as const) {
      assert.deepEqual(caps(dialect), {
        nativeIlike: false,
        insertReturning: false,
        booleanLiterals: false,
        upsert: true,
        explainJson: false,
        nullsOrdering: false,
      });
    }
    assert.deepEqual(caps('mssql'), {
      nativeIlike: false,
      insertReturning: false,
      booleanLiterals: false,
      upsert: false,
      explainJson: false,
      nullsOrdering: false,
    });
    assert.deepEqual(caps('oracle'), {
      nativeIlike: false,
      insertReturning: false,
      booleanLiterals: false,
      upsert: false,
      explainJson: false,
      nullsOrdering: true,
    });
  });
});

describe('value helpers', () => {
  it('folds every result key to lower case, leaving rows and scalars intact', () => {
    const date = new Date('2024-01-02T03:04:05.000Z');
    const buffer = Buffer.from('ab');
    assert.deepEqual(caseInsensitiveKeys([{ ID: 1, NESTED: { NAME: 'x' } }]), [{ id: 1, nested: { name: 'x' } }]);
    assert.equal(caseInsensitiveKeys(date), date);
    assert.equal(caseInsensitiveKeys(buffer), buffer);
    assert.equal(caseInsensitiveKeys(null), null);
    assert.equal(caseInsensitiveKeys(7), 7);
    assert.equal(caseInsensitiveKeys('TEXT'), 'TEXT');
  });

  it('writes own properties, even for a prototype name', () => {
    const target: Record<string, unknown> = {};
    defineSafeProperty(target, '__proto__', { polluted: true });
    assert.equal(Object.getPrototypeOf(target), Object.prototype);
    assert.equal(Object.hasOwn(target, '__proto__'), true);
    assert.deepEqual(Object.keys(target), ['__proto__']);
    assert.deepEqual(({} as Record<string, unknown>).polluted, undefined);
  });

  it('turns TINYINT(1) into a boolean and leaves every other column to the driver', () => {
    const tiny = { type: 'TINY', length: 1 };
    assert.equal(booleanTypeCast(tiny, () => 1), true);
    assert.equal(booleanTypeCast(tiny, () => 0), false);
    assert.equal(booleanTypeCast(tiny, () => null), null);
    assert.equal(booleanTypeCast(tiny, () => undefined), undefined);
    assert.equal(booleanTypeCast({ type: 'TINY', length: 4 }, () => 1), 1);
    assert.equal(booleanTypeCast({ type: 'LONG', length: 1 }, () => 9), 9);
  });
});

describe('connectDatabase configuration', () => {
  it('rejects an unknown client', () => {
    assert.throws(
      () => connectDatabase({ client: 'nosuchdb' as Dialect }),
      /unsupported client 'nosuchdb'/,
    );
  });

  it('opens SQLite in memory by default and on a file when named', async () => {
    const memory = connectDatabase({ client: 'sqlite' });
    assert.equal(memory.dialect, 'sqlite');
    assert.deepEqual(memory.knex.client.config.connection, { filename: ':memory:' });
    await memory.knex.destroy();

    const file = connectDatabase({ client: 'sqlite', filename: 'app.db' });
    assert.deepEqual(file.knex.client.config.connection, { filename: 'app.db' });
    await file.knex.destroy();
  });

  it('gives MySQL connections decimal numbers and the TINYINT(1) boolean cast', async () => {
    const object = connectDatabase({ client: 'mysql', connection: { host: 'db', user: 'u' } });
    const connection = object.knex.client.config.connection as unknown as Record<string, unknown>;
    assert.equal(connection.host, 'db');
    assert.equal(connection.decimalNumbers, true);
    assert.equal(connection.typeCast, booleanTypeCast);
    await object.knex.destroy();

    const mariadb = connectDatabase({ client: 'mariadb', connection: { host: 'db', user: 'u' } });
    assert.equal((mariadb.knex.client.config.connection as unknown as { decimalNumbers?: boolean }).decimalNumbers, true);
    await mariadb.knex.destroy();

    const bare = connectDatabase({ client: 'mysql' });
    assert.equal(bare.knex.client.config.connection, undefined);
    await bare.knex.destroy();
  });

  it('parses a MySQL connectionString given as an object property', async () => {
    const { knex: instance } = connectDatabase({
      client: 'mysql',
      connection: { connectionString: 'mysql://u:p@h:3307/app' },
    });
    const connection = instance.client.config.connection as unknown as Record<string, unknown>;
    assert.equal(connection.host, 'h');
    assert.equal(connection.port, 3307);
    assert.equal(connection.user, 'u');
    assert.equal(connection.database, 'app');
    assert.equal(connection.decimalNumbers, true);
    await instance.destroy();
  });

  it('fills MySQL URL defaults and the ssl=required mode', async () => {
    const { knex: instance } = connectDatabase({ client: 'mysql', connection: 'mysql://u@db?ssl=required' });
    const connection = instance.client.config.connection as unknown as Record<string, unknown>;
    assert.equal(connection.port, 3306);
    assert.equal(connection.password, undefined);
    assert.equal('database' in connection, false);
    assert.deepEqual(connection.ssl, { rejectUnauthorized: false });
    await instance.destroy();

    const noHost = connectDatabase({ client: 'mysql', connection: 'mysql:///app' });
    const fallback = noHost.knex.client.config.connection as unknown as Record<string, unknown>;
    assert.equal(fallback.host, 'localhost');
    assert.equal(fallback.port, 3306);
    assert.equal(fallback.user, undefined);
    assert.equal(fallback.password, undefined);
    assert.equal(fallback.database, 'app');
    await noHost.knex.destroy();

    const noUser = connectDatabase({ client: 'mysql', connection: 'mysql://:secret@localhost:3306/app' });
    const anonymous = noUser.knex.client.config.connection as unknown as Record<string, unknown>;
    assert.equal(anonymous.user, undefined);
    assert.equal(anonymous.password, 'secret');
    await noUser.knex.destroy();
  });

  it('leaves an MSSQL object connection alone and fills URL defaults', async () => {
    const input = { server: 'db', user: 'u', password: 'p' };
    const object = connectDatabase({ client: 'mssql', connection: input });
    const untouched = object.knex.client.config.connection as unknown as Record<string, unknown>;
    assert.equal(untouched.server, 'db');
    assert.equal(untouched.user, 'u');
    // The object is handed to tedious as it is, not rebuilt from a URL.
    assert.equal('options' in untouched, false);
    assert.equal('password' in input, true);
    await object.knex.destroy();

    const url = connectDatabase({ client: 'mssql', connection: 'sqlserver:///app?encrypt=false&trustServerCertificate=false' });
    const connection = url.knex.client.config.connection as unknown as {
      server: string;
      user?: string;
      password?: string;
      options: { port: number; database?: string; encrypt: boolean; trustServerCertificate: boolean };
    };
    assert.equal(connection.server, 'localhost');
    assert.equal(connection.user, undefined);
    assert.equal(connection.password, undefined);
    assert.deepEqual(connection.options, { port: 1433, database: 'app', encrypt: false, trustServerCertificate: false });
    await url.knex.destroy();

    const noDatabase = connectDatabase({ client: 'mssql', connection: 'sqlserver://u@host' });
    const settings = noDatabase.knex.client.config.connection as unknown as { options: Record<string, unknown> };
    assert.equal('database' in settings.options, false);
    assert.equal(settings.options.encrypt, true);
    assert.equal(settings.options.trustServerCertificate, false);
    await noDatabase.knex.destroy();
  });

  it('upper-cases only the Oracle identifiers Oracle itself folds', async () => {
    const { knex: instance, dialect } = connectDatabase({
      client: 'oracle',
      connection: { user: 'u', password: 'p', connectString: 'localhost/xe' },
    });
    assert.equal(dialect, 'oracle');
    const wrap = (instance.client as unknown as {
      wrapIdentifier: (value: string, context: object) => string;
    }).wrapIdentifier.bind(instance.client);
    assert.equal(wrap('*', {}), '*');
    assert.equal(wrap('posts', {}), '"POSTS"');
    assert.equal(wrap('POSTS', {}), '"POSTS"');
    assert.equal(wrap('myId', {}), '"myId"');
    assert.equal(wrap('field-with_sep', {}), '"field-with_sep"');
    assert.equal(wrap('9lives', {}), '"9lives"');
    await instance.destroy();
  });

  it('seeds the CockroachDB version and builds its native pool from the URL', async () => {
    const { knex: instance, dialect } = connectDatabase({
      client: 'cockroachdb',
      connection: 'postgres://u:p@h:26257/app',
      pool: { max: 4, idleTimeoutMillis: 1234 },
    });
    assert.equal(dialect, 'cockroachdb');
    const client = instance.client as unknown as {
      version?: string;
      config: { connectionPool?: { options?: Record<string, unknown>; connectionString?: string } };
    };
    assert.equal(client.version, '13.0.0');
    const pool = client.config.connectionPool;
    assert.ok(pool);
    const options = pool.options ?? {};
    assert.equal(options.connectionString ?? pool.connectionString, 'postgres://u:p@h:26257/app');
    assert.equal(options.max, 4);
    assert.equal(options.idleTimeoutMillis, 1234);
    assert.equal(options.allowExitOnIdle, true);
    await instance.destroy();
  });

  it('defaults the CockroachDB pool size and idle timeout', async () => {
    const { knex: instance } = connectDatabase({
      client: 'cockroachdb',
      connection: { connectionString: 'postgres://u@h:26257/app' },
    });
    const options = ((instance.client.config as unknown as {
      connectionPool: { options?: Record<string, unknown>; connectionString?: string };
    }).connectionPool.options ?? {}) as Record<string, unknown>;
    assert.equal(options.max, 10);
    assert.equal(options.idleTimeoutMillis, 60000);
    await instance.destroy();
  });

  it('keeps an object connection for CockroachDB without a URL', async () => {
    const { knex: instance } = connectDatabase({
      client: 'cockroachdb',
      connection: { host: 'h', user: 'u', database: 'app' },
    });
    assert.equal((instance.client as unknown as { version?: string }).version, '13.0.0');
    const connection = instance.client.config.connection as unknown as Record<string, unknown>;
    assert.equal(connection.host, 'h');
    assert.equal(typeof connection.client, 'function');
    await instance.destroy();
  });
});

describe('PostgreSQL text parsing', () => {
  type FakeConnection = {
    on(): void;
    connect(): Promise<unknown>;
    setTypeParser(oid: number, parse: (text: string) => string): void;
    query(sql: string, cb?: (err: unknown, resp: { rows: { version: string }[] }) => void): unknown;
  };

  const connectWithFakeDriver = async (Connection: new (settings: unknown) => object) => {
    const { knex: instance } = connectDatabase({
      client: 'postgres',
      connection: { host: 'db', user: 'u', database: 'app' },
    });
    const client = instance.client as unknown as {
      driver: { Client: new (settings: unknown) => object };
      _acquireOnlyConnection(): Promise<unknown>;
      acquireRawConnection(): Promise<unknown>;
    };
    client.driver = { ...client.driver, Client: Connection };
    return { instance, client };
  };

  it('gives every new connection the raw-text parsers', async () => {
    const parsers = new Map<number, (text: string) => string>();
    class FakePg {
      on(): void {}
      connect(): Promise<this> {
        return Promise.resolve(this);
      }
      setTypeParser(oid: number, parse: (text: string) => string): void {
        parsers.set(oid, parse);
      }
      query(_sql: string, cb?: (err: unknown, resp: { rows: { version: string }[] }) => void): unknown {
        if (typeof cb === 'function') {
          cb(null, { rows: [{ version: 'PostgreSQL 16.1' }] });
          return undefined;
        }
        return Promise.resolve({ rows: [] });
      }
    }
    const { instance, client } = await connectWithFakeDriver(FakePg);
    try {
      const connection = await client._acquireOnlyConnection();
      assert.ok(connection instanceof FakePg);
      assert.equal(parsers.size, PG_TEXT_TYPE_COUNT);
      assert.equal(parsers.get(20)?.('9007199254740993'), '9007199254740993');
      assert.equal(parsers.get(1700)?.('1.50'), '1.50');

      parsers.clear();
      const raw = await client.acquireRawConnection();
      assert.ok(raw instanceof FakePg);
      assert.equal(parsers.size, PG_TEXT_TYPE_COUNT);
    } finally {
      await instance.destroy();
    }
  });

  it('leaves a connection without setTypeParser untouched', async () => {
    class BareConnection {
      on(): void {}
      connect(): Promise<this> {
        return Promise.resolve(this);
      }
    }
    const { instance, client } = await connectWithFakeDriver(BareConnection);
    try {
      assert.ok((await client._acquireOnlyConnection()) instanceof BareConnection);
    } finally {
      await instance.destroy();
    }
  });

  it('gives the pg driver class its parsers in its constructor', async () => {
    const { knex: instance } = connectDatabase({ client: 'postgres', connection: { host: 'db', user: 'u' } });
    try {
      const driverClass = (instance.client as unknown as {
        connectionSettings: { client: new (config: object) => FakeConnection };
      }).connectionSettings.client;
      const connection = new driverClass({ host: 'db', user: 'u' });
      const parse = (oid: number) => (connection as unknown as { getTypeParser(oid: number): (text: string) => unknown }).getTypeParser(oid);
      assert.equal(parse(20)('9007199254740993'), '9007199254740993');
      assert.equal(parse(1700)('1.50'), '1.50');
      assert.equal(parse(1184)('2024-01-02 03:04:05+00'), '2024-01-02 03:04:05+00');
      assert.equal(parse(17)('\\x6162'), '\\x6162');
      // Types the serializer handles itself keep the driver's own parser.
      assert.equal(parse(16)('t'), true);
      assert.deepEqual(parse(114)('{"a":1}'), { a: 1 });
    } finally {
      await instance.destroy();
    }
  });
});

describe('an existing Knex instance', () => {
  const fakeKnex = (client: unknown): Knex =>
    Object.assign(function knexInstance() {}, { client: { config: { client } } }) as unknown as Knex;

  it('detects the dialect of a Knex instance passed to connectDatabase', async () => {
    const cases: [unknown, Dialect][] = [
      ['oracledb', 'oracle'],
      ['oracle', 'oracle'],
      ['mssql', 'mssql'],
      ['tedious', 'mssql'],
      ['mysql2', 'mysql'],
      ['mariadb', 'mariadb'],
      ['pg', 'postgres'],
      ['postgresql', 'postgres'],
      ['cockroachdb', 'cockroachdb'],
      ['sqlite3', 'sqlite'],
      ['better-sqlite3', 'sqlite'],
      ['', 'sqlite'],
      [undefined, 'sqlite'],
    ];
    for (const [client, dialect] of cases) {
      const instance = fakeKnex(client);
      const result = connectDatabase(instance);
      assert.equal(result.dialect, dialect, String(client));
      assert.equal(result.knex, instance);
    }
  });

  it('detects the dialect of a real Knex instance', async () => {
    const instance = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
      const result = connectDatabase(instance);
      assert.equal(result.dialect, 'sqlite');
      assert.equal(result.knex, instance);
    } finally {
      await instance.destroy();
    }
  });
});
describe('knex connection branches', () => {
  it('parses a mysql connection string with ssl verify and query options', async () => {
    const { connectDatabase } = await import('../src/db/knex.ts');
    const connected = connectDatabase({
      client: 'mysql',
      connection: 'mysql://user:pass@db.example:3307/app?ssl=verify-ca&charset=utf8mb4',
    });
    const connection = (connected.knex.client as unknown as { config: { connection: Record<string, unknown> } }).config.connection;
    assert.deepEqual(connection.ssl, { rejectUnauthorized: true });
    assert.equal(connection.host, 'db.example');
    assert.equal(connection.port, 3307);
    assert.equal(connection.database, 'app');
    assert.equal(connection.user, 'user');
    assert.equal(connection.password, 'pass');
    await connected.knex.destroy();
  });

  it('parses a postgres connection string without ssl', async () => {
    const { connectDatabase } = await import('../src/db/knex.ts');
    const connected = connectDatabase({
      client: 'postgres',
      connection: 'postgres://user:pass@db.example:5433/app?sslmode=disable',
    });
    const connection = (connected.knex.client as unknown as { config: { connection: Record<string, unknown> } }).config.connection;
    assert.equal(connection.ssl, false);
    assert.equal(Number(connection.port), 5433);
    await connected.knex.destroy();
  });
});