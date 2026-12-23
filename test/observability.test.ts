/**
 * The structured access log (`src/log.ts`), the `server-trace-header`
 * (`ObservabilitySpec.hs`) and the `response.headers` / `response.status` GUCs a
 * `db-pre-request` hook sets (`Response.hs:241-258`, `RpcPreRequestGucsSpec.hs`).
 *
 * The GUCs are read in PostgreSQL only, so the end-to-end cases run against the
 * spec database when `DATABASE_URL` is set; the decoding and merging are tested
 * on plain `Response` objects here.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createAnygrest } from '../src/app.ts';
import { createSqliteKnex } from '../src/db/sqlite.ts';
import { seedDemo } from '../src/demo.ts';
import { AnygrestError } from '../src/errors.ts';
import { applyGucHeaders, applyGucStatus, decodeGucHeaders, decodeGucStatus, sanitizeRaiseHeaders } from '../src/http/guc.ts';
import {
  apacheLogLine,
  apacheTimestamp,
  clientAddress,
  httpVersionOf,
  logAccess,
  parseLogLevel,
  shouldLogResponse,
  stderrLogger,
  type AccessLogRecord,
} from '../src/log.ts';

const record: AccessLogRecord = {
  remoteAddress: '127.0.0.1',
  role: 'postgrest_test_anonymous',
  timestamp: '05/Dec/2026:18:06:05 +0900',
  method: 'GET',
  path: '/projects?select=id',
  httpVersion: '1.1',
  status: 200,
  contentLength: 26,
  referer: null,
  userAgent: 'curl/8.22.0',
};

describe('access log (Logger/Apache.hs)', () => {
  it('renders one Apache common-log line', () => {
    assert.equal(
      apacheLogLine(record),
      '127.0.0.1 - postgrest_test_anonymous [05/Dec/2026:18:06:05 +0900] "GET /projects?select=id 1.1" 200 26 "" "curl/8.22.0"',
    );
  });

  it('writes - for an absent role, body, referer and user agent', () => {
    assert.equal(
      apacheLogLine({
        ...record,
        role: undefined,
        contentLength: null,
        referer: null,
        userAgent: null,
      }),
      '127.0.0.1 - - [05/Dec/2026:18:06:05 +0900] "GET /projects?select=id 1.1" 200 - "" ""',
    );
  });

  it('escapes control characters so a request cannot forge a second log line', () => {
    const line = apacheLogLine({
      ...record,
      path: '/posts\r\n127.0.0.1 - - [01/Jan/2026:00:00:00 +0000] "GET /admin 1.1" 200 1',
      referer: 'http://x/\n',
      userAgent: 'curl\t1.0',
    });
    assert.equal(line.includes('\r'), false);
    assert.equal(line.includes('\n'), false);
    assert.equal(line.includes('\t'), false);
    assert.match(line, /\\r\\n127\.0\.0\.1/);
    assert.match(line, /"http:\/\/x\/\\n"/);
    assert.match(line, /"curl\\t1\.0"/);
  });

  it('formats the time as %d/%b/%Y:%T %z', () => {
    // Constructed in local time, so the zone offset is the machine's.
    const local = new Date(2026, 11, 5, 18, 6, 5);
    const text = apacheTimestamp(local);
    assert.match(text, /^05\/Dec\/2026:18:06:05 [+-]\d{4}$/);
  });

  it('reads log-level with error as the default (Config.hs:433-443)', () => {
    assert.equal(parseLogLevel(undefined), 'error');
    assert.equal(parseLogLevel('nonsense'), 'error');
    for (const level of ['crit', 'error', 'warn', 'info', 'debug'] as const) {
      assert.equal(parseLogLevel(level), level);
    }
  });

  it('logs by status as shouldLogResponse does (Logger.hs:53-58)', () => {
    assert.equal(shouldLogResponse('crit', 500), false);
    assert.equal(shouldLogResponse('error', 499), false);
    assert.equal(shouldLogResponse('error', 500), true);
    assert.equal(shouldLogResponse('warn', 499), true);
    assert.equal(shouldLogResponse('warn', 200), false);
    assert.equal(shouldLogResponse('info', 200), true);
    assert.equal(shouldLogResponse('debug', 200), true);
  });

  it('logAccess writes the line only when the level admits the status', () => {
    const lines: string[] = [];
    const logger = (line: string): void => {
      lines.push(line);
    };
    logAccess(logger, 'error', record);
    assert.deepEqual(lines, []);
    logAccess(logger, 'error', { ...record, status: 503 });
    assert.equal(lines.length, 1);
    assert.match(String(lines[0]), /" 503 26 /);
  });

  it('stderrLogger writes the line to stderr with a trailing newline', () => {
    const writes: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      stderrLogger('one line');
    } finally {
      process.stderr.write = original;
    }
    assert.deepEqual(writes, ['one line\n']);
  });

  it('formats a negative UTC offset with a minus sign', () => {
    class WestDate extends Date {
      override getTimezoneOffset(): number {
        return 540;
      }
    }
    assert.equal(apacheTimestamp(new WestDate(2026, 11, 5, 18, 6, 5)), '05/Dec/2026:18:06:05 -0900');
  });

  it('clientAddress believes X-Forwarded-For only when trusted and falls back to the socket', () => {
    const forwarded = new Request('http://localhost/', { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' } });
    assert.equal(clientAddress(forwarded, true, '-'), '203.0.113.7');
    assert.equal(clientAddress(forwarded, false, '-'), '-');

    // An empty X-Forwarded-For falls back to the socket address.
    const blank = new Request('http://localhost/', { headers: { 'x-forwarded-for': ' , ' } });
    assert.equal(clientAddress(blank, true, '-'), '-');

    const normalized = Object.assign(new Request('http://localhost/'), {
      raw: { socket: { remoteAddressNormalized: '127.0.0.1', remoteAddress: '::ffff:127.0.0.1' } },
    });
    assert.equal(clientAddress(normalized, false, '-'), '127.0.0.1');

    const bare = Object.assign(new Request('http://localhost/'), { raw: { socket: { remoteAddress: '::1' } } });
    assert.equal(clientAddress(bare, false, '-'), '::1');
  });

  it('httpVersionOf reads the raw HTTP version, defaulting to 1.1', () => {
    assert.equal(httpVersionOf({ httpVersion: '2.0' }), '2.0');
    assert.equal(httpVersionOf({ httpVersion: '' }), '1.1');
    assert.equal(httpVersionOf(undefined), '1.1');
  });
});

describe('response.headers guc (Response.hs:241-258)', () => {
  it('decodes the array of single-key string objects', () => {
    assert.deepEqual(
      decodeGucHeaders('[{"Cache-Control": "no-cache"}, {"X-Custom": "a"}]'),
      [
        { name: 'Cache-Control', value: 'no-cache' },
        { name: 'X-Custom', value: 'a' },
      ],
    );
    assert.deepEqual(decodeGucHeaders(undefined), []);
    assert.deepEqual(decodeGucHeaders('[]'), []);
  });

  it('rejects anything else with 500 PGRST111', () => {
    for (const raw of ['{"a": "b"}', '[{"a": 1}]', '[{"a": "b", "c": "d"}]', '[["a"]]', 'not json', '["x"]']) {
      assert.throws(
        () => decodeGucHeaders(raw),
        (error: unknown) => error instanceof AnygrestError && error.status === 500 && error.code === 'PGRST111',
        raw,
      );
    }
  });

  it('keeps the response headers over the guc ones but lets a guc replace Content-Type', () => {
    const response = new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-range': '0-0/*' },
    });
    const merged = applyGucHeaders(response, [
      { name: 'content-type', value: 'application/custom+json' },
      { name: 'Content-Range', value: 'from the guc' },
      { name: 'X-Custom-Header', value: 'mykey=myval' },
    ]);
    // The media type is negotiated after the GUC is known, so the GUC wins.
    assert.equal(merged.headers.get('content-type'), 'application/custom+json');
    // A page header the response already carries wins (`addHeadersIfNotIncluded`).
    assert.equal(merged.headers.get('content-range'), '0-0/*');
    assert.equal(merged.headers.get('x-custom-header'), 'mykey=myval');
  });

  it('adds a guc Content-Type to a bodiless write that has none', () => {
    const merged = applyGucHeaders(new Response(null, { status: 204 }), [
      { name: 'Content-Type', value: 'application/custom+json' },
      { name: 'X-Custom-Header', value: 'mykey=myval' },
    ]);
    assert.equal(merged.status, 204);
    assert.equal(merged.headers.get('content-type'), 'application/custom+json');
    assert.equal(merged.headers.get('x-custom-header'), 'mykey=myval');
  });

  it('never lets a guc frame the body itself', () => {
    assert.throws(
      () =>
        applyGucHeaders(new Response('{}', { status: 200, headers: { 'content-length': '2' } }), [
          { name: 'Content-Length', value: '999' },
        ]),
      (error: unknown) => error instanceof AnygrestError && error.status === 500 && error.code === 'PGRST111',
    );
  });

  it('refuses an invalid header name with 500 PGRST111 instead of a TypeError', () => {
    for (const name of ['X Custom', 'X:Custom', 'X-Y\nZ', 'X\u0000Y', '', 'X\u00e9', 'Content-Type ']) {
      assert.throws(
        () => decodeGucHeaders(JSON.stringify([{ [name]: 'v' }])),
        (error: unknown) => error instanceof AnygrestError && error.status === 500 && error.code === 'PGRST111',
        JSON.stringify(name),
      );
      assert.throws(
        () => applyGucHeaders(new Response('{}', { status: 200 }), [{ name, value: 'v' }]),
        (error: unknown) => error instanceof AnygrestError && error.status === 500 && error.code === 'PGRST111',
        `apply ${JSON.stringify(name)}`,
      );
    }
  });

  it('refuses a header value with a control character (CR/LF) with 500 PGRST111', () => {
    for (const value of ['a\r\nX-Injected: 1', 'a\nb', 'a\rb', 'a\u0000b', 'a\u007fb', 'a\u0085b']) {
      assert.throws(
        () => decodeGucHeaders(JSON.stringify([{ 'X-Custom': value }])),
        (error: unknown) => error instanceof AnygrestError && error.status === 500 && error.code === 'PGRST111',
        JSON.stringify(value),
      );
      assert.throws(
        () => applyGucHeaders(new Response('{}', { status: 200 }), [{ name: 'X-Custom', value }]),
        (error: unknown) => error instanceof AnygrestError && error.status === 500 && error.code === 'PGRST111',
        JSON.stringify(value),
      );
    }
    // HTAB is a valid field value and is kept.
    const merged = applyGucHeaders(new Response('{}', { status: 200 }), [
      { name: 'X-Custom', value: 'a\tb' },
    ]);
    assert.equal(merged.headers.get('x-custom'), 'a\tb');
  });

  it('refuses hop-by-hop, framing and proxy/routing headers with 500 PGRST111', () => {
    const refused = [
      'Content-Length',
      'Transfer-Encoding',
      'Connection',
      'Keep-Alive',
      'Upgrade',
      'TE',
      'Trailer',
      'Trailers',
      'Proxy-Authorization',
      'Proxy-Connection',
      'X-Accel-Redirect',
      'X-Accel-Buffering',
      'X-Sendfile',
      'Content-Security-Policy',
      'Content-Security-Policy-Report-Only',
      'PROXY-CONNECTION',
    ];
    for (const name of refused) {
      assert.throws(
        () => decodeGucHeaders(JSON.stringify([{ [name]: 'x' }])),
        (error: unknown) => error instanceof AnygrestError && error.status === 500 && error.code === 'PGRST111',
        name,
      );
    }
  });

  it('still applies legitimate custom headers, Content-Type and Set-Cookie', () => {
    const merged = applyGucHeaders(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }), [
      { name: 'Content-Type', value: 'text/plain' },
      { name: 'Cache-Control', value: 'no-store' },
      { name: 'X-Custom-Header', value: 'mykey=myval' },
      { name: 'Set-Cookie', value: 'a=1; Path=/' },
      { name: 'Set-Cookie', value: 'b=2; Path=/' },
    ]);
    assert.equal(merged.headers.get('content-type'), 'text/plain');
    assert.equal(merged.headers.get('cache-control'), 'no-store');
    assert.equal(merged.headers.get('x-custom-header'), 'mykey=myval');
    assert.deepEqual(merged.headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/']);
  });

  it('sanitizes RAISE PGRST headers with the same policy, dropping what it cannot send', () => {
    const { headers, dropped } = sanitizeRaiseHeaders({
      'X-Custom': 'ok',
      'Set-Cookie': 'a=1; Path=/',
      'WWW-Authenticate': 'Bearer realm="x"',
      'Content-Type': 'text/html',
      'Content-Length': '9999',
      'X-Accel-Redirect': '/x',
      Connection: 'close',
      'X-Bad Name': 'v',
      'X-CR': 'a\r\nX-Injected: 1',
    });
    assert.deepEqual(headers, {
      'X-Custom': 'ok',
      'Set-Cookie': 'a=1; Path=/',
      'WWW-Authenticate': 'Bearer realm="x"',
    });
    assert.deepEqual(
      dropped.map((entry) => entry.reason),
      ['refused', 'refused', 'refused', 'refused', 'invalid-name', 'invalid-value'],
    );
  });

  it('decodes response.status with a leading integer and rejects the rest', () => {
    assert.equal(decodeGucStatus(undefined), null);
    assert.equal(decodeGucStatus('401'), 401);
    assert.equal(decodeGucStatus('201 Created'), 201);
    for (const raw of ['', 'Created', 'abc', '99', '600']) {
      assert.throws(
        () => decodeGucStatus(raw),
        (error: unknown) => error instanceof AnygrestError && error.code === 'PGRST112',
        raw,
      );
    }
  });

  it('applies the guc status and drops the body headers of a 204', () => {
    const response = new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': '2' },
    });
    const overridden = applyGucStatus(response, 204);
    assert.equal(overridden.status, 204);
    assert.equal(overridden.headers.get('content-length'), null);
    assert.equal(overridden.headers.get('content-type'), null);
  });
});

describe('access log of a request', () => {
  let knex: ReturnType<typeof createSqliteKnex>;
  let close: () => Promise<void>;

  it('writes one line per request at info, and none at the default error level', async () => {
    knex = createSqliteKnex();
    await seedDemo(knex);
    const lines: string[] = [];
    const app = await createAnygrest({ knex, dialect: 'sqlite' }, { logLevel: 'info', logger: (line) => lines.push(line) });
    close = () => app.close();
    const ok = await app.fetch(new Request('http://localhost/posts?select=id', { headers: { 'user-agent': 'node-test' } }));
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
    assert.equal(lines.length, 1);
    // A `Request` built in-process has no socket or role, so both are `-`.
    assert.match(lines[0]!, /^- - - \[[^\]]+\] "GET \/posts\?select=id 1\.1" 200 (\d+) "" "node-test"$/);

    const missing = await app.fetch(new Request('http://localhost/missing_table'));
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();
    assert.equal(lines.length, 2);
    assert.match(lines[1]!, /" 404 /);

    // The default level only logs a 5xx, so a 200 writes nothing.
    const quiet: string[] = [];
    const defaultApp = await createAnygrest({ knex, dialect: 'sqlite' }, { logger: (line) => quiet.push(line) });
    const quietOk = await defaultApp.fetch(new Request('http://localhost/posts?select=id'));
    await quietOk.arrayBuffer();
    assert.equal(quiet.length, 0);
    await defaultApp.close();
    await close();
  });

  it('echoes the trace header of the request (ObservabilitySpec.hs)', async () => {
    const knex = createSqliteKnex();
    await seedDemo(knex);
    const app = await createAnygrest({ knex, dialect: 'sqlite' }, { logLevel: 'crit', traceHeader: 'X-Request-Id' });
    try {
      const withId = await app.fetch(new Request('http://localhost/posts', { headers: { 'x-request-id': '42' } }));
      assert.equal(withId.status, 200);
      assert.equal(withId.headers.get('x-request-id'), '42');
      await withId.arrayBuffer();
      const without = await app.fetch(new Request('http://localhost/posts'));
      assert.equal(without.headers.get('x-request-id'), null);
      await without.arrayBuffer();
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// PostgreSQL: the response.* GUCs need a transaction-local setting
// ---------------------------------------------------------------------------

const databaseUrl = process.env.OBSERVABILITY_PG_URL;

describe('response.headers guc end to end (PostgreSQL)', { skip: databaseUrl === undefined ? 'set OBSERVABILITY_PG_URL' : false }, () => {
  let app: Awaited<ReturnType<typeof createAnygrest>>;
  let sql: import('knex').Knex;
  /** The table the session was built with; `test.items` of the spec fixtures. */
  const schemaName = process.env.OBSERVABILITY_PG_SCHEMA ?? 'test';

  after(async () => {
    if (app) await app.close();
    else if (sql) await sql.destroy();
  });

  it('applies what a pre-request hook set, and Content-Range still wins', async () => {
    const { connectDatabase } = await import('../src/db/knex.ts');
    const database = connectDatabase({ client: 'postgres', connection: databaseUrl! });
    sql = database.knex;
    // The server runs the spec fixtures' own `test.custom_headers`, the
    // `RpcPreRequestGucsSpec` hook (`custom_headers` in
    // `test/spec/fixtures/schema.sql`): an `MSIE 6.0` user agent gets a
    // `Cache-Control` no other part of a read sets.
    app = await createAnygrest(database, {
      context: { schema: schemaName },
      preRequest: 'custom_headers',
      // A pre-request only runs for a request with a role, which `db-anon-role`
      // gives an anonymous one; `items` is readable by `postgrest_test_anonymous`.
      jwt: {
        secret: 'reallyreallyreallyreallyverysafe',
        anonymousRole: 'postgrest_test_anonymous',
        roleClaimKey: '$.role',
      },
      logLevel: 'crit',
    });
    const cached = await app.fetch(
      new Request('http://localhost/items?id=eq.1', { headers: { 'user-agent': 'MSIE 6.0' } }),
    );
    assert.equal(cached.status, 200);
    assert.equal(cached.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
    await cached.arrayBuffer();

    // A request the hook does not match has no override at all.
    const plain = await app.fetch(new Request('http://localhost/items?id=eq.1'));
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get('cache-control'), null);
    await plain.arrayBuffer();
  });

  it('gives request.path without the query string, so `PATCH /items?id=eq.1` matches the hook', async () => {
    // `custom_headers` sets `X-Custom-Header` for `request.path = '/items'` and a
    // mutation; with the query string in the GUC the branch never matched
    // (`similar to '/(items|projects)'`), which is what `RpcPreRequestGucsSpec`
    // exercises through `PATCH`/`PUT`/`DELETE /items?id=eq.1`.
    const mutation = await app.fetch(
      new Request('http://localhost/items?id=eq.1', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ id: 11111 }]),
      }),
    );
    assert.equal(mutation.status, 204);
    assert.equal(mutation.headers.get('x-custom-header'), 'mykey=myval');
    await mutation.arrayBuffer();
  });
});
describe('guc branch coverage', () => {
  it('lets a guc replace content-type and keeps repeated guc names', async () => {
    const { applyGucHeaders } = await import('../src/http/guc.ts');
    const base = new Response('{}', { status: 200, headers: { 'content-type': 'application/json', 'x-a': '0' } });
    const replaced = applyGucHeaders(base, [{ name: 'Content-Type', value: 'text/plain' }]);
    assert.equal(replaced.headers.get('content-type'), 'text/plain');
    assert.equal(replaced.headers.get('x-a'), '0');
    const repeated = applyGucHeaders(new Response('{}'), [
      { name: 'set-cookie', value: 'a=1' },
      { name: 'set-cookie', value: 'b=2' },
    ]);
    assert.deepEqual(repeated.headers.getSetCookie(), ['a=1', 'b=2']);
    const added = applyGucHeaders(new Response('{}'), [{ name: 'x-new', value: 'v' }]);
    assert.equal(added.headers.get('x-new'), 'v');
  });

  it('keeps the status when the guc matches and drops framing on 204/304', async () => {
    const { applyGucStatus } = await import('../src/http/guc.ts');
    const same = new Response('{}', { status: 200 });
    assert.equal(applyGucStatus(same, 200), same);
    const noContent = applyGucStatus(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }), 204);
    assert.equal(noContent.status, 204);
    assert.equal(noContent.headers.get('content-type'), null);
    const notModified = applyGucStatus(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }), 304);
    assert.equal(notModified.status, 304);
  });

  it('sanitizes raise headers with dropped reasons', async () => {
    const { sanitizeRaiseHeaders } = await import('../src/http/guc.ts');
    const result = sanitizeRaiseHeaders({
      'Content-Type': 'text/plain',
      'bad name': 'x',
      'x-bad-value': 'a\nb',
      'Content-Length': '5',
      'x-ok': 'yes',
    });
    assert.deepEqual(result.headers, { 'x-ok': 'yes' });
    assert.deepEqual(result.dropped, [
      { name: 'Content-Type', reason: 'refused' },
      { name: 'bad name', reason: 'invalid-name' },
      { name: 'x-bad-value', reason: 'invalid-value' },
      { name: 'Content-Length', reason: 'refused' },
    ]);
  });

  it('decodes guc headers with null, non-array and non-string entries', async () => {
    const { decodeGucHeaders, decodeGucStatus } = await import('../src/http/guc.ts');
    assert.deepEqual(decodeGucHeaders(undefined), []);
    assert.throws(() => decodeGucHeaders('null'), /JSON array/);
    assert.throws(() => decodeGucHeaders('{}'), /JSON array/);
    assert.throws(() => decodeGucHeaders('[null]'), /JSON array/);
    assert.throws(() => decodeGucHeaders('[[]]'), /JSON array/);
    assert.throws(() => decodeGucHeaders('[{"a": 1}]'), /JSON array/);
    assert.equal(decodeGucStatus(undefined), null);
    assert.equal(decodeGucStatus('201 Created'), 201);
    assert.throws(() => decodeGucStatus('abc'), /status code/);
  });
});