/**
 * Scalar JSON serialization: numbers as JSON numbers, temporal values and
 * `bytea` as the text PostgreSQL produced (report section 1).
 *
 * The unit rules are checked without a database; the wire format is checked
 * against a live PostgreSQL when `ANYGREST_IT_POSTGRES` is set (the fixtures it
 * needs are created in a throwaway schema).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Knex } from 'knex';
import { createAnygrest, type Anygrest, type AnygrestApp } from '../src/app.ts';
import { connectDatabase } from '../src/db/knex.ts';
import type { DialectInfo } from '../src/db/knex.ts';
import type { TableMeta } from '../src/db/schema.ts';
import {
  isCompositeType,
  isPostgresFamily,
  pgJsonTemporal,
  rowSerializer,
  serializerFor,
  serializeValue,
  serializeWrittenRow,
} from '../src/sql/serialize.ts';

function tableOf(dataTypes: Record<string, string>): TableMeta {
  return {
    name: 't',
    primaryKey: ['id'],
    forward: [],
    reverse: [],
    columns: Object.entries(dataTypes).map(([name, dataType]) => ({
      name,
      dataType,
      nullable: true,
      defaultValue: null,
      isGenerated: false,
      isPrimaryKey: name === 'id',
      isUnique: false,
      foreignKey: null,
    })),
  };
}

const serialize = (dataTypes: Record<string, string>, row: Record<string, unknown>): Record<string, unknown> => {
  rowSerializer('postgres', tableOf(dataTypes))(row);
  return row;
};

describe('scalar serialization (unit)', () => {
  it('renders int8 and numeric text as JSON numbers', () => {
    const row = serialize(
      { id: 'bigint', amount: 'numeric', ratio: 'double precision', count: 'integer' },
      { id: '1', amount: '1000.31', ratio: '0.1', count: '7' },
    );
    assert.deepEqual(row, { id: 1, amount: 1000.31, ratio: 0.1, count: 7 });
  });

  it('keeps a number that a JS number cannot hold exactly as its text', () => {
    // 2^53 + 1 rounds to 2^53 as a double (`JSON.stringify` would say 9007…92).
    const [id, amount, nan] = [
      serializeValue({ dataType: 'bigint' }, '9007199254740993'),
      serializeValue({ dataType: 'numeric' }, '0.12345678901234567890'),
      serializeValue({ dataType: 'numeric' }, 'NaN'),
    ];
    assert.equal(id, '9007199254740993');
    assert.equal(amount, '0.12345678901234567890');
    assert.equal(nan, 'NaN');
    // The safe bound itself is exact.
    assert.equal(serializeValue({ dataType: 'bigint' }, '9007199254740991'), 9007199254740991);
  });

  it('renders temporal values in the form to_json writes', () => {
    const row = serialize(
      { created_at: 'timestamp with time zone', local: 'timestamp without time zone', day: 'date', at: 'time with time zone' },
      {
        created_at: '2023-10-18 12:37:59.611+00',
        local: '2025-01-01 10:00:00',
        day: '2025-01-01',
        at: '06:00:00+00',
      },
    );
    assert.deepEqual(row, {
      created_at: '2023-10-18T12:37:59.611+00:00',
      local: '2025-01-01T10:00:00',
      day: '2025-01-01',
      at: '06:00:00+00:00',
    });
    // A zone offset keeps its own minutes (`+05:30`), and an `interval`'s
    // quoted timestamp gets the `T` too.
    assert.equal(pgJsonTemporal('2023-10-18 12:37:59.611+05:30'), '2023-10-18T12:37:59.611+05:30');
    assert.equal(pgJsonTemporal('-07:00'), '-07:00');
    assert.equal(pgJsonTemporal('"1 day 02:03:04"'), '"1 day 02:03:04"');
  });

  it('renders bytea as \\x hex text and leaves json/jsonb objects alone', () => {
    const row = serialize(
      { img: 'bytea', settings: 'jsonb', data: 'json', ok: 'boolean' },
      { img: '\\x0123ab', settings: { a: [1, true] }, data: [1, 2], ok: true },
    );
    assert.deepEqual(row, { img: '\\x0123ab', settings: { a: [1, true] }, data: [1, 2], ok: true });
    // A driver that still hands over a Buffer renders it the same way.
    const buffers = serialize({ img: 'bytea' }, { img: Buffer.from([0x01, 0x23, 0xab]) });
    assert.equal(buffers.img, '\\x0123ab');
  });

  it('does not touch the other engines', () => {
    const row = { id: 1, at: new Date('2025-01-01T10:00:00Z'), amount: 1.5 };
    rowSerializer('sqlite', tableOf({ id: 'bigint', at: 'timestamp with time zone', amount: 'numeric' }))(row);
    assert.deepEqual(row, { id: 1, at: new Date('2025-01-01T10:00:00Z'), amount: 1.5 });
  });

  it('turns the bigint text SQL Server hands back into a JSON number', () => {
    const row = { id: '5', big: '9007199254740993', label: '5' };
    rowSerializer('mssql', tableOf({ id: 'bigint', big: 'bigint', label: 'nvarchar' }))(row);
    assert.deepEqual(row, { id: 5, big: '9007199254740993', label: '5' });
  });
});

const SERVER_URL = process.env.ANYGREST_IT_POSTGRES;
const SCHEMA = 'spec1_scalars';
/** A throwaway database: the test login may create databases but not schemas. */
const THROWAWAY_DB = 'anygrest_spec1_scalars';

/** `<server-url>/<database>`: the fixtures' server, one database of its own. */
function databaseUrl(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

const DDL = `
  create schema ${SCHEMA};
  create table ${SCHEMA}.scalars (
    id bigint primary key,
    big bigint,
    amount numeric,
    precise numeric,
    label text,
    created_at timestamptz,
    local_at timestamp,
    day date,
    at time with time zone,
    img bytea,
    doc jsonb,
    tags integer[]
  );
  insert into ${SCHEMA}.scalars values (
    1, 9007199254740993, 1000.31, 0.12345678901234567890, 'one',
    '2023-10-18 12:37:59.611+00', '2025-01-01 10:00:00', '2025-01-01', '06:00:00+00',
    '\\x0123ab', '{"a":[1,true]}', '{1,2}'
  ), (2, 2, 1.0, 1, 'two', null, null, null, null, null, null, null);
  create function ${SCHEMA}.scalar_big() returns bigint language sql immutable as $$ select 9007199254740993::bigint $$;
  create table ${SCHEMA}.numbers (
    id bigint primary key,
    amount numeric
  );
  insert into ${SCHEMA}.numbers values (4000000000000001, 1000.31);
  create table ${SCHEMA}.links (
    id bigint primary key,
    number_id bigint references ${SCHEMA}.numbers(id),
    label text
  );
  insert into ${SCHEMA}.links values (1, 4000000000000001, 'the one');
  grant usage on schema ${SCHEMA} to postgrest_test_anonymous;
  grant select, insert, update, delete on ${SCHEMA}.scalars to postgrest_test_anonymous;
  grant select on ${SCHEMA}.numbers, ${SCHEMA}.links to postgrest_test_anonymous;
  grant execute on function ${SCHEMA}.scalar_big() to postgrest_test_anonymous;
`;

if (!SERVER_URL) {
  describe('scalar serialization over HTTP (PostgreSQL)', () => {
    it('skipped: set ANYGREST_IT_POSTGRES to run the PostgreSQL serialization suite', () => {
      assert.ok(true);
    });
  });
} else {
  describe('scalar serialization over HTTP (PostgreSQL)', () => {
    let knex: Knex;
    let anygrest: Anygrest;
    let app: AnygrestApp;

    before(async () => {
      const admin = connectDatabase({ client: 'postgres', connection: { connectionString: SERVER_URL }, pool: { min: 1, max: 1 } });
      await admin.knex.raw(`drop database if exists ${THROWAWAY_DB}`);
      await admin.knex.raw(`create database ${THROWAWAY_DB}`);
      await admin.knex.destroy();

      const connected = connectDatabase({
        client: 'postgres',
        connection: { connectionString: databaseUrl(SERVER_URL, THROWAWAY_DB) },
        pool: { min: 1, max: 4 },
      });
      knex = connected.knex;
      await knex.raw(DDL);
      // The anonymous role the fixtures' login may switch to, like the spec's
      // `PGRST_DB_ANON_ROLE`; it owns nothing, so every table needs a grant.
      anygrest = await createAnygrest({ knex, dialect: 'postgres' }, {
        context: { schema: SCHEMA },
        jwt: { secret: 'secret', anonymousRole: 'postgrest_test_anonymous', required: false },
      });
      app = anygrest.app;
    });

    after(async () => {
      await anygrest?.close();
      await knex?.destroy();
      const admin = connectDatabase({ client: 'postgres', connection: { connectionString: SERVER_URL }, pool: { min: 1, max: 1 } });
      await admin.knex.raw(`drop database if exists ${THROWAWAY_DB}`).catch(() => undefined);
      await admin.knex.destroy();
    });

    async function request(path: string, init: RequestInit = {}) {
      const response = await app.fetch(new Request(`http://localhost${path}`, init));
      const text = await response.text();
      return { status: response.status, text, body: text ? JSON.parse(text) : null };
    }

    it('returns int8 as a JSON number (the reported bug: [{"id":"1"}])', async () => {
      const { body, text } = await request('/scalars?select=id&order=id');
      assert.deepEqual(body, [{ id: 1 }, { id: 2 }]);
      // The raw JSON, not only the parsed value.
      assert.equal(text, '[{"id":1},{"id":2}]');
    });

    it('renders numeric and keeps an inexact one as its text', async () => {
      const { body } = await request('/scalars?select=big,amount,precise&id=eq.1');
      assert.deepEqual(body, [{ big: '9007199254740993', amount: 1000.31, precise: '0.12345678901234567890' }]);
      const whole = await request('/scalars?select=amount&id=eq.2');
      // `numeric` 1.0 is the JSON number 1, like PostgreSQL's `to_json`.
      assert.deepEqual(whole.body, [{ amount: 1 }]);
    });

    it('keeps the text PostgreSQL produced for temporal columns', async () => {
      const { body } = await request('/scalars?select=created_at,local_at,day,at&id=eq.1');
      assert.deepEqual(body, [{
        created_at: '2023-10-18 12:37:59.611+00',
        local_at: '2025-01-01 10:00:00',
        day: '2025-01-01',
        at: '06:00:00+00',
      }]);
    });

    it('returns bytea as \\x hex, jsonb as an object and an int array as numbers', async () => {
      const { body, text } = await request('/scalars?select=img,doc,tags,label&id=eq.1');
      assert.deepEqual(body, [{ img: '\\x0123ab', doc: { a: [1, true] }, tags: [1, 2], label: 'one' }]);
      assert.ok(text.includes('"img":"\\\\x0123ab"'), text);
    });

    it('serializes a `(*)` embed with the child table\'s types', async () => {
      // PostgREST expands the embed's `*` into the child's columns and renders
      // them through `json_agg` like a top-level row (`Plan.hs` `expandStars`),
      // so `id` is the JSON number, not the driver's text. The value is beyond
      // 2^53 so a lost conversion would show as a rounded number.
      const { body } = await request('/links?select=id,number:numbers(*)');
      assert.deepEqual(body, [{ id: 1, number: { id: 4000000000000001, amount: 1000.31 } }]);
    });

    it('drops an alias written next to a `*`, at the top level and in an embed', async () => {
      // PostgREST compiles each item of the select (`pgFmtSelectItem` always
      // emits `AS <alias>`) and expands `*` into the table's columns in place
      // (`Plan.hs` `expandStars`), so `select=*,nid:id` is `{id, amount, nid}`.
      // anygrest expands `*` in `buildSelectList` but `shapeSelectOrder` returns
      // the row as fetched whenever a `*` is present, which drops the alias.
      // This pins the gap so closing it is a deliberate change.
      const top = await request('/numbers?select=*,nid:id');
      assert.deepEqual(top.body, [{ id: 4000000000000001, amount: 1000.31 }]);

      const embed = await request('/links?select=id,number:numbers(nid:id,*)');
      assert.deepEqual(embed.body, [{ id: 1, number: { id: 4000000000000001, amount: 1000.31 } }]);

      // Without the `*` the alias is honoured, which is what the gap hides.
      const aliased = await request('/links?select=id,number:numbers(nid:id)');
      assert.deepEqual(aliased.body, [{ id: 1, number: { nid: 4000000000000001 } }]);
    });

    it('applies the same conversion to a write representation and an RPC result', async () => {
      const created = await request('/scalars', {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        // `big` is sent as text: a JS number literal would lose its last digit
        // before the server saw it.
        body: JSON.stringify({ id: 3, big: '9007199254740993', created_at: '2026-01-02T03:04:05+00:00', img: '\\x0123ab' }),
      });
      assert.equal(created.status, 201);
      const [row] = created.body as [Record<string, unknown>];
      assert.deepEqual(
        { id: row.id, big: row.big, created_at: row.created_at, img: row.img },
        { id: 3, big: '9007199254740993', created_at: '2026-01-02 03:04:05+00', img: '\\x0123ab' },
      );

      const patched = await request('/scalars?id=eq.3', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify({ amount: 12.5, local_at: '2025-05-06T07:08:09' }),
      });
      assert.equal(patched.status, 200);
      const [updated] = patched.body as [Record<string, unknown>];
      assert.deepEqual({ amount: updated.amount, local_at: updated.local_at }, { amount: 12.5, local_at: '2025-05-06 07:08:09' });

      // A scalar result is unbounded: the value beyond `MAX_SAFE_INTEGER` keeps
      // its exact text, like a column of that type.
      const rpc = await request('/rpc/scalar_big');
      assert.deepEqual(rpc.body, '9007199254740993');
    });
  });
}

describe('boolean serialization on engines without a boolean type (unit)', () => {
  // Oracle is a number(1) and MySQL/MariaDB a tinyint(1): the driver hands
  // back 1 and 0, where PostgreSQL writes true and false.
  const numeric = (dialect: string, row: Record<string, unknown>): Record<string, unknown> => {
    rowSerializer(dialect as DialectInfo, tableOf({ id: 'number(5)', done: 'number(1)', n: 'tinyint(1)', big: 'tinyint(4)', name: 'varchar2(50)' }))(row);
    return row;
  };

  it('renders a boolean column as true and false', () => {
    for (const dialect of ['oracle', 'mysql', 'mariadb']) {
      assert.deepEqual(
        numeric(dialect, { id: 1, done: 1, n: 0, big: 1, name: 'x' }),
        { id: 1, done: true, n: false, big: 1, name: 'x' },
      );
    }
  });

  it('leaves a non-boolean number and a null alone', () => {
    assert.deepEqual(numeric('oracle', { done: null, big: 0 }), { done: null, big: 0 });
  });

  it('converts nothing on MSSQL, which has a boolean type, or on an engine with no boolean', () => {
    const plain = tableOf({ done: 'number(1)', n: 'tinyint(1)' });
    for (const dialect of ['mssql', 'sqlite']) {
      const row = { done: 1, n: 0 };
      rowSerializer(dialect as DialectInfo, plain)(row);
      assert.deepEqual(row, { done: 1, n: 0 });
    }
  });
});


describe('serialization helpers (unit)', () => {
  const computedTable = (
    columns: Array<{ name: string; dataType?: string }>,
    computedColumns: Array<{ name: string; returnType?: string }> = [],
  ): TableMeta => ({ name: 't', columns, computedColumns } as unknown as TableMeta);

  it('serializes a table by its columns and its computed columns', () => {
    const table = computedTable(
      [{ name: 'id', dataType: 'bigint' }, { name: 'label', dataType: 'text' }, { name: 'bare' }],
      [{ name: 'total', returnType: 'numeric' }],
    );
    const row: Record<string, unknown> = { id: '5', label: 'x', bare: '1', total: '1.50', other: '1' };
    rowSerializer('postgres', table)(row);
    assert.deepEqual(row, { id: 5, label: 'x', bare: '1', total: 1.5, other: '1' });
  });

  it('leaves rows alone when the table is missing or knows no convertible type', () => {
    const row = { a: '5' };
    serializerFor(undefined)(row);
    rowSerializer('postgres', undefined)(row);
    assert.deepEqual(row, { a: '5' });

    const unknown = computedTable([{ name: 'a', dataType: 'uuid' }]);
    serializerFor(unknown)(row);
    assert.deepEqual(row, { a: '5' });
  });

  it('keeps an array column as the text the engine wrote', () => {
    const row = serialize(
      {
        a: 'text[]',
        b: 'boolean[]',
        c: 'integer[]',
        d: 'numeric[]',
        e: 'timestamp[]',
        f: 'bytea[]',
        g: 'uuid[]',
        h: 'tsvector',
      },
      {
        a: '{x,y}',
        b: '{t,f}',
        c: '{1,2}',
        d: '{1.5,2}',
        e: '{"2025-01-01 10:00:00+00"}',
        f: '{a,b}',
        g: '{u}',
        h: 'x',
      },
    );
    assert.deepEqual(row, {
      a: '{x,y}',
      b: '{t,f}',
      c: '{1,2}',
      d: '{1.5,2}',
      e: '{"2025-01-01 10:00:00+00"}',
      f: '{a,b}',
      g: '{u}',
      h: 'x',
    });
  });

  it('lets the projected type win over the column type and drops a projection with no kind', () => {
    const table = tableOf({ id: 'text', n: 'integer' });
    const row: Record<string, unknown> = { id: '5', n: '7' };
    serializerFor(table, new Map([['id', 'bigint'], ['n', 'uuid']]))(row);
    assert.deepEqual(row, { id: 5, n: '7' });
  });

  it('uses the column type for a name the projection does not mention', () => {
    const table = tableOf({ id: 'bigint', n: 'integer' });
    const row: Record<string, unknown> = { id: '5', n: '7', extra: '1' };
    serializerFor(table, new Map([['id', 'text']]))(row);
    assert.deepEqual(row, { id: '5', n: 7, extra: '1' });
  });

  it('types a lifted name by the child column rather than the table column of that name', () => {
    const table = tableOf({ n: 'integer', tags: 'text' });
    const row: Record<string, unknown> = { n: '5', tags: '{a}' };
    serializerFor(table, null, new Map([['n', 'bigint'], ['tags', 'uuid']]))(row);
    assert.deepEqual(row, { n: 5, tags: '{a}' });
  });

  it('reads json text back as the value it spells and leaves a parsed value alone', () => {
    assert.deepEqual(serializeValue({ dataType: 'jsonb' }, { a: 1 }), { a: 1 });
    assert.equal(serializeValue({ dataType: 'jsonb' }, '42'), 42);
    assert.deepEqual(serializeValue({ dataType: 'jsonb' }, '{"a":[4,5]}'), { a: [4, 5] });
    assert.equal(serializeValue({ dataType: 'jsonb' }, 'not json'), 'not json');
  });

  it('leaves a null text value alone and treats an empty type as no type', () => {
    assert.equal(serializeValue({ dataType: 'tsvector' }, null), null);
    assert.equal(serializeValue({ dataType: '' }, '5'), '5');
    assert.equal(serializeValue(undefined, '5'), '5');
  });

  it('converts SQL Server bigint text for the columns and computed columns that declare it', () => {
    const table = computedTable(
      [{ name: 'id', dataType: 'bigint' }, { name: 'name', dataType: 'nvarchar' }, { name: 'plain' }],
      [{ name: 'total', returnType: 'money' }],
    );
    const row: Record<string, unknown> = { id: '5', name: 'x', plain: '5', total: '1.50', other: '7' };
    rowSerializer('mssql', table)(row);
    assert.deepEqual(row, { id: 5, name: 'x', plain: '5', total: 1.5, other: '7' });

    const plain = computedTable([{ name: 'name', dataType: 'nvarchar' }]);
    const untouched = { name: 'x' };
    rowSerializer('mssql', plain)(untouched);
    assert.deepEqual(untouched, { name: 'x' });
  });

  it('turns a numeric boolean column and computed column into true and false', () => {
    const table = computedTable(
      [{ name: 'flag', dataType: 'tinyint(1)' }, { name: 'n', dataType: 'int' }, { name: 'x' }],
      [{ name: 'computed', returnType: 'number(1)' }],
    );
    const row: Record<string, unknown> = { flag: 1, n: 1, x: 'y', computed: '0', other: 1 };
    rowSerializer({ dialect: 'mysql' }, table)(row);
    assert.deepEqual(row, { flag: true, n: 1, x: 'y', computed: false, other: 1 });

    const plain = computedTable([{ name: 'n', dataType: 'int' }]);
    const untouched = { n: 1 };
    rowSerializer('mariadb', plain)(untouched);
    assert.deepEqual(untouched, { n: 1 });
  });

  it('treats the postgres family and the cockroach flag as PostgreSQL', () => {
    assert.equal(isPostgresFamily('postgres'), true);
    assert.equal(isPostgresFamily('cockroachdb'), true);
    assert.equal(isPostgresFamily({ dialect: 'cockroachdb' }), true);
    assert.equal(isPostgresFamily('cockroachdb'), true);
    assert.equal(isPostgresFamily({ dialect: 'postgres', cockroach: true }), true);
    assert.equal(isPostgresFamily('mysql'), false);
    assert.equal(isPostgresFamily({ dialect: 'mysql' }), false);
  });

  it('recognises a schema-qualified composite type name', () => {
    assert.equal(isCompositeType('test.complex'), true);
    assert.equal(isCompositeType(' integer '), false);
    assert.equal(isCompositeType(undefined), false);
  });

  it('serializes the row a write returned on the PostgreSQL family only', () => {
    const table = tableOf({ id: 'bigint' });
    const row: Record<string, unknown> = { id: '5' };
    serializeWrittenRow('postgres', table, row);
    assert.deepEqual(row, { id: 5 });
    const untouched: Record<string, unknown> = { id: '5' };
    serializeWrittenRow('mysql', table, untouched);
    assert.deepEqual(untouched, { id: '5' });
  });
});
