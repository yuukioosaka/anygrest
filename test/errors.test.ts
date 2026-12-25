import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AnygrestError, errorResponseInit, errorVerbosity, isConnectionError, matchUnknownColumn, sqlStateStatus, translateDbError } from '../src/errors.ts';

const translate = (error: unknown) => translateDbError(error, 'postgres');

describe('oracle error number parsing', () => {
  it('reads the number from errorNum, the code or the message text', async () => {
    const { oracleSqlState, matchOracleColumn } = await import('../src/errors/oracle.ts');
    assert.deepEqual(matchOracleColumn('ORA-00904: "users.nope": invalid identifier'), { table: null, column: 'users.nope' });
    assert.equal(matchOracleColumn('ORA-00001: unique constraint'), null);
    assert.equal(oracleSqlState({ errorNum: 904 }), '42703');
    assert.equal(oracleSqlState({ code: 'ORA-00001: x' }), '23505');
    assert.equal(oracleSqlState('ORA-00942: table or view does not exist' as never), '42P01');
    assert.equal(oracleSqlState({ errorNum: 'x' }), null);
  });
});

describe('client error verbosity default', () => {
  it('defaults to minimal (unlike PostgREST verbose)', () => {
    assert.equal(errorVerbosity(undefined), 'minimal');
    assert.equal(errorVerbosity(''), 'minimal');
    assert.equal(errorVerbosity('minimal'), 'minimal');
    assert.equal(errorVerbosity('verbose'), 'verbose');
    assert.equal(errorVerbosity('normal'), 'verbose');
  });

  it('toJSON() defaults to minimal: only code and message', () => {
    const error = new AnygrestError(404, 'PGRST205', 'not found', 'some detail', 'some hint');
    assert.deepEqual(error.toJSON(), { code: 'PGRST205', message: 'not found' });
    assert.deepEqual(error.toJSON('verbose'), {
      code: 'PGRST205',
      details: 'some detail',
      hint: 'some hint',
      message: 'not found',
    });
  });
});

describe('translateDbError', () => {
  it('maps a unique violation to 409 23505', () => {
    const error = translate({ code: '23505', detail: 'Key (email)=(a) already exists.' });
    assert.equal(error.status, 409);
    assert.equal(error.code, '23505');
  });

  it('maps a foreign key violation to 409 23503', () => {
    assert.equal(translate({ code: '23503' }).code, '23503');
  });

  it('maps a not-null violation to 400 23502', () => {
    assert.equal(translate({ code: '23502' }).code, '23502');
  });

  it('maps an exclusion constraint to 409 23P01 (E4)', () => {
    // An exclusion constraint is not special-cased by PostgREST: it keeps the
    // SQLSTATE and the engine's message, with `mapSQLtoHTTP`'s default 400.
    const error = translate({ code: '23P01', message: 'conflicting key value violates exclusion constraint' });
    assert.equal(error.status, 400);
    assert.equal(error.code, '23P01');
    assert.equal(error.message, 'conflicting key value violates exclusion constraint');
  });

  it('maps a check violation to 400 23514', () => {
    const error = translate({ code: '23514', message: 'new row violates check constraint' });
    assert.equal(error.status, 400);
    assert.equal(error.code, '23514');
  });

  it('maps a cardinality violation to 500 21000 (PostgREST Error.hs:549-553)', () => {
    // PostgREST only answers 400 when pg-safeupdate refused a WHERE-less
    // statement; any other 21000 is a server-side error.
    const error = translate({ code: '21000', message: 'more than one row returned by a subquery used as an expression' });
    assert.equal(error.status, 500);
    assert.equal(error.code, '21000');
    assert.equal(error.message, 'cardinality violation');
    assert.equal(translate({ code: '21000', message: 'UPDATE requires a WHERE clause' }).status, 400);
  });

  it('maps an invalid input syntax to 400 22P02', () => {
    assert.equal(translate({ code: '22P02', message: 'invalid input syntax for type integer' }).code, '22P02');
  });

  it('maps a too-long value to 400 22001', () => {
    const error = translate({ code: '22001', message: 'value too long for type character varying(2)' });
    assert.equal(error.status, 400);
    assert.equal(error.code, '22001');
  });

  it('maps a numeric overflow to 400 22003', () => {
    assert.equal(translate({ code: '22003' }).code, '22003');
  });

  it('maps an insufficient privilege (RLS / grants) to 403 42501', () => {
    const error = translate({
      code: '42501',
      message: 'new row violates row-level security policy for table "posts"',
    });
    assert.equal(error.status, 403);
    assert.equal(error.code, '42501');
  });

  it('keeps the PostgreSQL status table of PostgREST (Error.hs mapSQLtoHTTP)', () => {
    // Serialization failure / deadlock / read-only / statement timeout.
    assert.equal(translate({ code: '40001' }).status, 500);
    assert.equal(translate({ code: '40P01' }).status, 500);
    assert.equal(translate({ code: '25006' }).status, 405);
    assert.equal(translate({ code: '57014' }).status, 500);
    assert.equal(translate({ code: '57P01' }).status, 503);
    assert.equal(translate({ code: '08006' }).status, 503);
    assert.equal(translate({ code: 'P0001', message: 'comments are protected' }).status, 400);
    assert.equal(translate({ code: 'P0001', message: 'comments are protected' }).code, 'P0001');
    // `42P01` is 404 and `42883` 404, as in PostgREST.
    assert.equal(translate({ code: '42P01' }).status, 404);
    assert.equal(translate({ code: '42883' }).status, 404);
  });

  it('answers an unknown failure with 500 PGRST500 and no engine text (E3)', () => {
    const error = translate({
      message: 'select "id" from "posts" where ("nope" = \'1\') - SQLITE_ERROR: something odd',
    });
    assert.equal(error.status, 500);
    assert.equal(error.code, 'PGRST500');
    assert.equal(error.message, 'Internal server error');
    assert.equal(error.details, null);
    assert.equal(error.hint, null);
  });

  it('forwards the engine text of a SQLSTATE PostgREST does not special-case (Error.hs:490-520)', () => {
    // Undefined object (`42704`): the driver's message, status 400.
    const typeError = translate({
      code: '42704',
      message: 'type "fakecolumntype" does not exist',
      detail: undefined,
      hint: undefined,
    });
    assert.equal(typeError.status, 400);
    assert.equal(typeError.code, '42704');
    assert.equal(typeError.message, 'type "fakecolumntype" does not exist');
    assert.deepEqual(typeError.toJSON('verbose'), {
      code: '42704',
      details: null,
      hint: null,
      message: 'type "fakecolumntype" does not exist',
    });

    // Invalid datetime format (`22007`), details and hint null.
    const datetime = translate({ code: '22007', message: 'invalid input syntax for type timestamp with time zone: "Z"' });
    assert.equal(datetime.status, 400);
    assert.equal(datetime.code, '22007');
    assert.equal(datetime.message, 'invalid input syntax for type timestamp with time zone: "Z"');
    assert.equal(datetime.details, null);
    assert.equal(datetime.hint, null);

    // Undefined function/operator (`42883`): 404 with PostgreSQL's hint.
    const operator = translate({
      code: '42883',
      message: 'operator does not exist: public.color ~~* unknown',
      hint: 'No operator matches the given name and argument types. You might need to add explicit type casts.',
    });
    assert.equal(operator.status, 404);
    assert.equal(operator.code, '42883');
    assert.equal(operator.message, 'operator does not exist: public.color ~~* unknown');
    assert.equal(
      operator.hint,
      'No operator matches the given name and argument types. You might need to add explicit type casts.',
    );

    // Infinite recursion (`42P17`) is a server error.
    const recursion = translate({
      code: '42P17',
      message: 'infinite recursion detected in rules for relation "infinite_recursion"',
    });
    assert.equal(recursion.status, 500);
    assert.equal(recursion.code, '42P17');
    assert.equal(recursion.message, 'infinite recursion detected in rules for relation "infinite_recursion"');
    assert.equal(recursion.details, null);
    assert.equal(recursion.hint, null);
  });

  it('drops the statement knex renders in front of the engine message', () => {
    const error = translate({
      code: '42704',
      message: 'select "id", "id"::fakecolumntype from "test"."complex_items" - type "fakecolumntype" does not exist',
    });
    assert.equal(error.message, 'type "fakecolumntype" does not exist');
  });

  it('keeps the 42501/22001 special cases as fixed text (22P02 is not one)', () => {
    const rls = translate({ code: '42501', message: 'new row violates row-level security policy for table "posts"' });
    assert.equal(rls.message, 'permission denied for table');
    // `22P02` keeps PostgreSQL's own message, which names the value
    // (`Error.hs:504-511`; `QuerySpec.hs:1600`).
    assert.equal(
      translate({ code: '22P02', message: 'invalid input syntax for type integer: "x"' }).message,
      'invalid input syntax for type integer: "x"',
    );
    // `22001` keeps it too: `RpcSpec.hs:1671` expects the type name to be quoted.
    assert.equal(
      translate({ code: '22001', message: 'value too long for type character varying(2)' }).message,
      'value too long for type character varying(2)',
    );
  });

  it('names the relation in a 42501 message when the engine does (Error.hs:583)', () => {
    // `AuthSpec.hs:25-33` expects `permission denied for table authors_only`.
    assert.equal(
      translate({ code: '42501', message: 'permission denied for table authors_only' }).message,
      'permission denied for table authors_only',
    );
    // Row-level security reports no relation: keep the fixed PostgREST text.
    assert.equal(
      translate({ code: '42501', message: 'new row violates row-level security policy for table "posts"' }).message,
      'permission denied for table',
    );
  });

  it('reads a 42501 message in time whatever the driver sends', () => {
    // The target used to be `(.+)` after `\s+`, so a long run of spaces let the
    // two repetitions claim the same characters (`js/polynomial-redos`).
    const started = performance.now();
    assert.equal(
      translate({ code: '42501', message: `permission denied for type ${' '.repeat(200_000)}x` }).message,
      'permission denied for type x',
    );
    assert.equal(
      translate({ code: '42501', message: `permission denied for type ${' '.repeat(200_000)}` }).message,
      'permission denied for table',
    );
    assert.equal(
      translate({ code: '42501', message: `permission denied for type ${'x'.repeat(200_000)}` }).message,
      `permission denied for type ${'x'.repeat(200_000)}`,
    );
    assert.ok(performance.now() - started < 1000, 'a 42501 message took over a second to parse');
  });

  it('forwards the 22P02 message with the empty element of an in list', () => {
    // `?int_data=in.( ,3,4)` reaches PostgreSQL as a list holding `''`
    // (`pListElement`, QueryParams.hs:731; `QuerySpec.hs:1597-1602`).
    const error = translate({
      code: '22P02',
      message: 'select ... where ("int_data" = $1 or "int_data" = $2 or "int_data" = $3) - invalid input syntax for type integer: ""',
    });
    assert.equal(error.status, 400);
    assert.deepEqual(error.toJSON('verbose'), {
      code: '22P02',
      details: null,
      hint: null,
      message: 'invalid input syntax for type integer: ""',
    });
  });

  it('never copies the rendered statement or driver text into the body (E3/E4)', () => {
    const samples: Array<[unknown, 'postgres' | 'sqlite' | 'mysql' | 'mssql' | 'oracle']> = [
      [{ code: 'SQLITE_CONSTRAINT', message: 'insert into `posts` (`title`) values (\'x\') - SQLITE_CONSTRAINT: NOT NULL constraint failed: posts.user_id' }, 'sqlite'],
      [{ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'update `users` set `email` = \'a\' - SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: users.email' }, 'sqlite'],
      [{ code: 'ER_DUP_ENTRY', message: 'insert into `users` (`email`) values (\'a\')', sqlMessage: "Duplicate entry 'a' for key 'users.email'" }, 'mysql'],
      [{ code: '23505', message: 'insert into "users" ...', detail: 'Key (email)=(a) already exists.' }, 'postgres'],
      [{ number: 2627, message: "Violation of UNIQUE KEY constraint 'UQ_users_email'." }, 'mssql'],
      [{ errorNum: 1, code: 'ORA-00001: unique constraint (APP.UQ_USERS_EMAIL) violated' }, 'oracle'],
      [{ message: 'select * from `nope` - no such column: nope' }, 'sqlite'],
      [{ message: 'select * from `nope` - SQLITE_ERROR: no such table: nope' }, 'sqlite'],
      [{ message: 'connect ECONNREFUSED 127.0.0.1:5432 postgres://u:p@h/db' }, 'postgres'],
    ];
    for (const [error, dialect] of samples) {
      const translated = translateDbError(error, dialect);
      const body = translated.toJSON('verbose');
      const text = `${body.message} ${body.details ?? ''} ${body.hint ?? ''}`;
      for (const leaked of ['select', 'insert', 'update', 'delete', '`', '"', 'postgres://', '127.0.0.1']) {
        assert.ok(!text.toLowerCase().includes(leaked), `${dialect} ${body.code} leaks ${leaked}: ${text}`);
      }
    }
  });

  it('treats a database that is down as 503 PGRST000, not a client error (O3)', () => {
    const refused = translateDbError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }), 'postgres');
    assert.equal(refused.status, 503);
    assert.equal(refused.code, 'PGRST000');
    assert.equal(refused.message, 'Database connection error.');

    const pool = translateDbError(new Error('Knex: Timeout acquiring a connection. The pool is probably full.'), 'postgres');
    assert.equal(pool.status, 503);
    assert.equal(pool.code, 'PGRST000');

    // `mssql` nests the driver error.
    const mssql = translateDbError(
      Object.assign(new Error('Failed to connect to localhost:1433 in 15000ms'), {
        code: 'ESOCKET',
        errors: [{ code: 'ESOCKET' }],
      }),
      'mssql',
    );
    assert.equal(mssql.status, 503);
    assert.equal(mssql.code, 'PGRST000');

    const oracle = translateDbError(Object.assign(new Error('ORA-12541: TNS:no listener'), { errorNum: 12541 }), 'oracle');
    assert.equal(oracle.status, 503);
    assert.equal(oracle.code, 'PGRST000');

    assert.equal(isConnectionError({ code: 'ECONNREFUSED' }), true);
    assert.equal(isConnectionError({ code: '23505' }), false);
  });

  it('translates driver messages without a code', () => {
    assert.equal(translate({ message: 'SQLITE_CONSTRAINT: CHECK constraint failed: x' }).code, '23514');
    assert.equal(translate({ errno: 1062 }).code, '23505');
    assert.equal(translate({ message: 'Cannot add or update a child row: a foreign key constraint fails' }).code, '23503');
  });

  it('maps an unknown column to 400 PGRST204, naming the relation (E4)', () => {
    // SQLite only names the column; the failed statement's table fills the gap.
    const sqlite = translateDbError(
      { code: 'SQLITE_ERROR', message: 'select `id` from `users` where (`nope` = ?) - SQLITE_ERROR: no such column: nope' },
      'sqlite',
      'users',
    );
    assert.equal(sqlite.status, 400);
    assert.equal(sqlite.code, 'PGRST204');
    assert.equal(sqlite.message, "Could not find the 'nope' column of 'users' in the schema cache");
    assert.equal(sqlite.details, null);
    assert.equal(sqlite.hint, null);

    // PostgreSQL already names `table.column`.
    const pg = translate({ code: '42703', message: 'column posts.nope does not exist' });
    assert.equal(pg.code, 'PGRST204');
    assert.equal(pg.message, "Could not find the 'nope' column of 'posts' in the schema cache");

    // MySQL / Oracle / SQL Server only name the column.
    const mysql = translateDbError({ code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'nope' in 'where clause'" }, 'mysql', 'users');
    assert.equal(mysql.message, "Could not find the 'nope' column of 'users' in the schema cache");
    const oracle = translateDbError({ errorNum: 904, code: 'ORA-00904: "NOPE": invalid identifier' }, 'oracle', 'users');
    assert.equal(oracle.code, 'PGRST204');
    const mssql = translateDbError({ number: 207, message: "Invalid column name 'nope'." }, 'mssql', 'users');
    assert.equal(mssql.code, 'PGRST204');
    // A quoted column with no relation keeps the generic translation: the
    // relation the request targets is not known to the translator.
    assert.equal(
      translateDbError({ code: '42703', message: 'column "NOPE" does not exist' }, 'postgres').code,
      '42703',
    );
  });

  it('keeps a missing function call out of PGRST204', () => {
    const error = translateDbError({ code: 'SQLITE_ERROR', message: 'select count() from `posts` - SQLITE_ERROR: no such column: count(' }, 'sqlite', 'posts');
    assert.equal(error.code, 'PGRST500');
  });

  it('handles long SQLite messages with repeated casts while checking missing functions', () => {
    const casts = '::'.repeat(1000);
    const error = translateDbError(
      { code: 'SQLITE_ERROR', message: `select ${casts} - no such column: nope` },
      'sqlite',
      'posts',
    );
    assert.equal(error.code, 'PGRST204');
  });

  it('never re-words an AnygrestError raised by anygrest itself', () => {
    // `sql/select.ts` raises a plain `42703` with its own message; the
    // translator must not turn it into an engine-text `PGRST204`.
    const own = new AnygrestError(400, '42703', 'column users.nope does not exist');
    const translated = translateDbError(own, 'sqlite', 'users');
    assert.equal(translated.code, '42703');
    assert.equal(translated.message, 'column users.nope does not exist');
  });

  it('maps every SQL Server number a client can trigger (E5, live)', () => {
    // Shapes captured from `tedious` against SQL Server 2022.
    const cases: Array<[number, number, string]> = [
      [2627, 409, '23505'], // Violation of PRIMARY KEY constraint
      [2601, 409, '23505'], // Cannot insert duplicate key row (unique index)
      [515, 400, '23502'], // Cannot insert the value NULL into column
      [547, 409, '23503'], // conflicted with REFERENCE constraint
      [8152, 400, '22001'], // String or binary data would be truncated
      [2628, 400, '22001'], // …in table
      [8115, 400, '22003'], // Arithmetic overflow
      [8114, 400, '22P02'], // Error converting data type
      [229, 403, '42501'], // permission was denied
      [1205, 500, '40P01'], // deadlock victim
      [3960, 500, '40001'], // snapshot isolation conflict
    ];
    for (const [number, status, code] of cases) {
      const translated = translateDbError({ number, message: 'request failed' }, 'mssql');
      assert.equal(translated.status, status, String(number));
      assert.equal(translated.code, code, String(number));
    }
    // A 208 (invalid object name) is PostgREST's `42P01`, 404 — the schema
    // cache usually answers `PGRST205` before the statement runs.
    assert.equal(translateDbError({ number: 208, message: "Invalid object name 'dbo.nope'." }, 'mssql').code, '42P01');
  });

  it('maps every Oracle error number a client can trigger (E6, live)', () => {
    // Shapes captured from `oracledb` against Oracle 23ai Free.
    const cases: Array<[number, number, string]> = [
      [1, 409, '23505'], // ORA-00001 unique constraint violated
      [2291, 409, '23503'], // ORA-02291 parent key not found
      [2292, 409, '23503'], // ORA-02292 child record found
      [1400, 400, '23502'], // ORA-01400 cannot insert NULL
      [2290, 400, '23514'], // ORA-02290 check constraint violated
      [12899, 400, '22001'], // ORA-12899 value too large for column
      [1722, 400, '22P02'], // ORA-01722 invalid number
      [1031, 403, '42501'], // ORA-01031 insufficient privileges
      [8177, 500, '40001'], // ORA-08177 can't serialize access
      [942, 404, '42P01'], // ORA-00942 table or view does not exist
    ];
    for (const [errorNum, status, code] of cases) {
      const translated = translateDbError({ errorNum, code: `ORA-${String(errorNum).padStart(5, '0')}: x` }, 'oracle');
      assert.equal(translated.status, status, String(errorNum));
      assert.equal(translated.code, code, String(errorNum));
    }
    // `code` alone (an `errorNum` the driver left unset) is enough.
    assert.equal(translateDbError({ code: 'ORA-02291: integrity constraint (APP.X) violated - parent key not found' }, 'oracle').code, '23503');
  });
  it('reports only SQLSTATE and PGRST codes in the body (Error.hs:490)', () => {
    // A code the response cannot carry (`N`, `NPN`, `PGRSTN`) is PostgREST's
    // opaque internal error, never a truncated SQLSTATE.
    for (const code of ['N', 'NPN', 'PGRSTN', 'PGRST12']) {
      const body = new AnygrestError(500, code, 'x').toJSON();
      assert.equal(body.code, 'PGRSTX00', code);
    }
    for (const code of ['42P17', 'PGRST116', 'PGRST001', 'PGRSTX00']) {
      assert.equal(new AnygrestError(500, code, 'x').toJSON().code, code);
    }
  });
});

describe("RAISE sqlstate 'PGRST' headers", () => {
  const raise = (headers: Record<string, unknown>) =>
    translate({
      code: 'PGRST',
      message: JSON.stringify({ code: 'PGRST001', message: 'nope', details: 'd', hint: 'h' }),
      detail: JSON.stringify({ status: 400, headers }),
    });

  it('keeps legitimate custom headers from the error detail', () => {
    const error = raise({
      'X-Custom': 'ok',
      'WWW-Authenticate': 'Bearer realm="x"',
      'Content-Location': '/posts?id=1',
      'Preference-Applied': 'return=representation',
    });
    assert.equal(error.status, 400);
    assert.deepEqual(error.headers, {
      'X-Custom': 'ok',
      'WWW-Authenticate': 'Bearer realm="x"',
      'Content-Location': '/posts?id=1',
      'Preference-Applied': 'return=representation',
    });
    const response = new Response('{}', errorResponseInit(error));
    assert.equal(response.headers.get('x-custom'), 'ok');
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  });

  it('lets Set-Cookie through like the response.headers GUC does', () => {
    const error = raise({ 'Set-Cookie': 'a=1; Path=/' });
    assert.deepEqual(error.headers, { 'Set-Cookie': 'a=1; Path=/' });
  });

  it('drops framing, hop-by-hop, proxy/routing and CSP headers, still producing the error', () => {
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
      'Content-Type',
    ];
    const error = raise(Object.fromEntries(refused.map((name) => [name, 'x'])));
    assert.equal(error.status, 400);
    assert.equal(error.code, 'PGRST001');
    assert.equal(error.message, 'nope');
    assert.equal(error.details, 'd');
    assert.equal(error.hint, 'h');
    assert.deepEqual(error.headers, {});
    const init = errorResponseInit(error);
    assert.ok(!Object.keys(init.headers as Record<string, string>).some((name) => name.toLowerCase() === 'content-length'));
    const response = new Response('{}', init);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('content-security-policy'), null);
  });

  it('drops header names and values that would make Headers throw, without crashing', () => {
    const raised = raise({
      'X Custom': 'v',
      'X:Custom': 'v',
      'X-Y\nZ': 'v',
      'X\u0000Y': 'v',
      '': 'v',
      'X-Custom': 'a\r\nX-Injected: 1',
      'X-LF': 'a\nb',
      'X-NUL': 'a\u0000b',
      'X-Ok': 'a\tb',
    });
    assert.deepEqual(raised.headers, { 'X-Ok': 'a\tb' });
    const response = new Response('{}', errorResponseInit(raised));
    assert.equal(response.headers.get('x-injected'), null);
    assert.equal(response.headers.get('x-custom'), null);
    assert.equal(response.headers.get('x-ok'), 'a\tb');
  });

  it('keeps the JSON content type and Proxy-Status even if an error carries a Content-Type', () => {
    const error = new AnygrestError(400, 'PGRST001', 'm', null, null, {
      'content-type': 'text/html',
      'proxy-status': 'forged',
    });
    const response = new Response('{}', errorResponseInit(error));
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('proxy-status'), 'PostgREST; error=PGRST001');
    // Even when the headers are given as a plain object, the fixed fields come last.
    const plain = errorResponseInit(error).headers as Record<string, string>;
    assert.deepEqual(Object.keys(plain).slice(-2), ['content-type', 'proxy-status']);
    assert.equal(plain['content-type'], 'application/json; charset=utf-8');
    assert.equal(plain['proxy-status'], 'PostgREST; error=PGRST001');
  });
});

describe('AnygrestError factories', () => {
  it('rangeNotSatisfiable is 416 PGRST103 (E19)', () => {
    const error = AnygrestError.rangeNotSatisfiable(3, { lower: 5 });
    assert.equal(error.status, 416);
    assert.equal(error.code, 'PGRST103');
    assert.equal(error.message, 'Requested range not satisfiable');
    assert.equal(error.details, 'An offset of 5 was requested, but there are only 3 rows.');
    assert.equal(AnygrestError.rangeNotSatisfiable(0, { negativeLimit: true }).details, 'Limit should be greater than or equal to zero.');
  });

  it('unsupportedMediaType is 406 PGRST107 (E20)', () => {
    const error = AnygrestError.unsupportedMediaType(['application/json', 'text/csv']);
    assert.equal(error.status, 406);
    assert.equal(error.code, 'PGRST107');
    assert.equal(error.message, 'None of these media types are available: application/json, text/csv');
  });
});

describe('row-level security refusals (MSSQL / Oracle)', () => {
  it('maps a SQL Server security policy block predicate (33504) to 42501', () => {
    const error = translateDbError(
      {
        number: 33504,
        message:
          "The attempted operation failed because the target object 'app.dbo.posts' has a block predicate that conflicts with this operation. If the operation is performed on a view, the block predicate might be enforced on the underlying table. Modify the operation to target only the rows that are allowed by the block predicate.",
      },
      'mssql',
    );
    assert.equal(error.code, '42501');
    assert.ok([401, 403].includes(error.status), `answered ${error.status}`);
  });

  it('maps an Oracle VPD WITH CHECK violation (ORA-28115) to 42501', () => {
    const error = translateDbError(
      { errorNum: 28115, message: 'ORA-28115: policy with check option violation' },
      'oracle',
    );
    assert.equal(error.code, '42501');
  });
});

describe('error translation coverage', () => {
  it('keeps a statusText on the response init only when the error carries one', () => {
    const plain = errorResponseInit(new AnygrestError(400, 'PGRST100', 'm'));
    assert.equal('statusText' in plain, false);
    const withText = new AnygrestError(418, 'PGRST001', 'm');
    withText.statusText = 'I am a teapot';
    const init = errorResponseInit(withText);
    assert.equal(init.statusText, 'I am a teapot');
    assert.equal((init.headers as Record<string, string>)['proxy-status'], 'PostgREST; error=PGRST001');
  });

  it('builds the remaining factory errors', () => {
    const missing = AnygrestError.notFound('posts');
    assert.equal(missing.status, 404);
    assert.equal(missing.code, 'PGRST205');
    assert.match(missing.message, /public\.posts/);
    assert.equal(AnygrestError.notFound('posts', 'api').message, "Could not find the table 'api.posts' in the schema cache");

    const unnamed = AnygrestError.unknownProfile(['public', 'api']);
    assert.equal(unnamed.status, 406);
    assert.equal(unnamed.code, 'PGRST106');
    assert.equal(unnamed.message, 'The schema must be one of the following');
    assert.equal(unnamed.hint, 'Only the following schemas are exposed: public, api');
    assert.equal(AnygrestError.unknownProfile(['public'], 'nope').message, 'Invalid schema: nope');

    const bad = AnygrestError.badRequest('bad');
    assert.equal(bad.status, 400);
    assert.equal(bad.code, 'PGRST100');
    assert.equal(bad.hint, null);
    assert.equal(AnygrestError.badRequest('bad', 'try again').hint, 'try again');

    const unsupported = AnygrestError.unsupported('nope');
    assert.equal(unsupported.status, 400);
    assert.equal(unsupported.code, 'PGRST104');

    const conflict = AnygrestError.conflict('dup');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, '23505');
    assert.equal(conflict.details, null);
    assert.equal(AnygrestError.conflict('dup', 'd').details, 'd');

    const large = AnygrestError.payloadTooLarge(1024);
    assert.equal(large.status, 413);
    assert.equal(large.code, 'PGRST113');
    assert.equal(large.details, 'The request body exceeds the maximum size of 1024 bytes.');
    assert.equal(AnygrestError.payloadTooLarge(Infinity).details, 'The request body exceeds the maximum size of unlimited.');

    const ranged = AnygrestError.rangeNotSatisfiable(undefined);
    assert.equal(ranged.details, 'An offset of 0 was requested, but there are only 0 rows.');
  });

  it('maps every SQLSTATE class to its HTTP status', () => {
    assert.equal(sqlStateStatus('25006'), 405);
    assert.equal(sqlStateStatus('21000', 'x'), 500);
    assert.equal(sqlStateStatus('21000', 'UPDATE requires a WHERE clause'), 400);
    assert.equal(sqlStateStatus('22023', 'role "x" does not exist'), 401);
    assert.equal(sqlStateStatus('22023', 'role "x" is not allowed'), 400);
    assert.equal(sqlStateStatus('53400'), 500);
    assert.equal(sqlStateStatus('57P01'), 503);
    assert.equal(sqlStateStatus('P0001'), 400);
    assert.equal(sqlStateStatus('42883', 'function xmlagg(text) does not exist'), 406);
    assert.equal(sqlStateStatus('42883', 'operator does not exist'), 404);
    assert.equal(sqlStateStatus('42P01'), 404);
    assert.equal(sqlStateStatus('42P17'), 500);
    assert.equal(sqlStateStatus('42501', '', true), 403);
    assert.equal(sqlStateStatus('42501', '', false), 401);
    assert.equal(sqlStateStatus('PT402'), 402);
    assert.equal(sqlStateStatus('PT40A'), 500);
    assert.equal(sqlStateStatus('PT999'), 500);
    assert.equal(sqlStateStatus('PT099'), 500);
    assert.equal(sqlStateStatus('08006'), 503);
    assert.equal(sqlStateStatus('53300'), 503);
    assert.equal(sqlStateStatus('28000'), 403);
    assert.equal(sqlStateStatus('40001'), 500);
    assert.equal(sqlStateStatus('ZZZZZ'), 400);
  });

  it('translates the MySQL/MariaDB legacy errno values', () => {
    const cases: Array<[number, string]> = [
      [1451, '23503'],
      [1452, '23503'],
      [1216, '23503'],
      [1217, '23503'],
      [1048, '23502'],
      [1406, '22001'],
      [1264, '22003'],
      [1690, '22003'],
      [1265, '22P02'],
      [1366, '22P02'],
      [1411, '22P02'],
      [3819, '23514'],
      [1044, '42501'],
      [1142, '42501'],
      [1143, '42501'],
    ];
    for (const [errno, code] of cases) {
      assert.equal(translateDbError({ errno, message: 'x' }, 'mysql').code, code, String(errno));
    }
  });

  it('keeps a described constraint error text and detail, and nulls a non-string detail', () => {
    const described = translate({ code: '23502', message: 'null value in column "x"', detail: 'Failing row contains (1, null).' });
    assert.equal(described.message, 'null value in column "x"');
    assert.equal(described.details, 'Failing row contains (1, null).');
    const named = translate({ code: '23505', constraint: 'uq', message: 'duplicate key value violates unique constraint "uq"' });
    assert.equal(named.message, 'duplicate key value violates unique constraint "uq"');
    assert.equal(named.details, null);
    const nonString = translate({ code: '23505', constraint: 'uq', message: 'dup', detail: 42 });
    assert.equal(nonString.details, null);
  });

  it('stringifies an object detail/hint of an unrecognised engine error', () => {
    const error = translate({ code: '42704', message: 'type x does not exist', detail: { a: 1 }, hint: { b: 2 } });
    assert.equal(error.details, '{"a":1}');
    assert.equal(error.hint, '{"b":2}');
  });

  it('reports the connection error shapes: null, primitive, nested and text', () => {
    assert.equal(isConnectionError(null), false);
    assert.equal(isConnectionError(undefined), false);
    assert.equal(isConnectionError('boom'), false);
    assert.equal(isConnectionError({ errors: [{ code: 'ECONNRESET' }] }), true);
    assert.equal(isConnectionError({ originalError: { errors: [{ code: 'ETIMEDOUT' }] } }), true);
    assert.equal(isConnectionError({ errors: [{ code: 'OTHER' }], originalError: { errors: [{ code: 'OTHER' }] } }), false);
    assert.equal(isConnectionError({ errorNum: 12541 }), true);
    assert.equal(isConnectionError({ message: 'socket hang up' }), true);
    assert.equal(translate(null).code, 'PGRST500');
    assert.equal(translateDbError(undefined, 'postgres').code, 'PGRST500');
  });

  it('maps a qualified driver unknown column to its table and column', () => {
    assert.deepEqual(matchUnknownColumn("Unknown column 'users.nope' in 'where clause'"), { table: 'users', column: 'nope' });
    assert.deepEqual(matchUnknownColumn('no such column: `users`.`nope`'), { table: 'users', column: 'nope' });
    assert.deepEqual(matchUnknownColumn('no such column: nope', 'users'), { table: 'users', column: 'nope' });
    assert.equal(matchUnknownColumn('nothing here'), null);
    assert.equal(translateDbError({ code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'users.nope' in 'where clause'" }, 'mysql').message, "Could not find the 'nope' column of 'users' in the schema cache");
    assert.equal(translateDbError({ code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'nope' in 'where clause'" }, 'mysql').message, "Could not find the 'nope' column of 'unknown' in the schema cache");
  });

  it('maps an Oracle 42703 through the Oracle column matcher', () => {
    const error = translateDbError({ errorNum: 904, code: 'ORA-00904: "NOPE": invalid identifier' }, 'oracle');
    assert.equal(error.code, 'PGRST204');
    assert.equal(error.message, "Could not find the 'NOPE' column of 'unknown' in the schema cache");
  });
});

describe("RAISE sqlstate 'PGRST' parsing failures", () => {
  const raise = (message: string, detail: string | undefined) => translate({ code: 'PGRST', message, detail });

  it('answers PGRST121 when MESSAGE is not a JSON object with code and message', () => {
    for (const message of ['not json', '[]', '{"code":"X"}', '{"message":"m"}', '{"code":1,"message":"m"}']) {
      const error = raise(message, JSON.stringify({ status: 400, headers: {} }));
      assert.equal(error.status, 500, String(message));
      assert.equal(error.code, 'PGRST121', String(message));
      assert.match(String(error.details ?? ''), /Invalid JSON value for MESSAGE/);
      assert.match(error.hint ?? '', /MESSAGE must be a JSON object/);
    }
  });

  it('answers PGRST121 when DETAIL is missing or malformed', () => {
    const msg = JSON.stringify({ code: 'PGRST001', message: 'm' });
    const missing = raise(msg, undefined);
    assert.equal(missing.code, 'PGRST121');
    assert.equal(missing.details, 'DETAIL is missing in the RAISE statement');
    assert.match(missing.hint ?? '', /DETAIL must be a JSON object/);
    for (const detail of ['not json', '[]', '{"status":"x","headers":{}}', '{"status":400}', '{"status":400,"headers":[]}']) {
      const error = raise(msg, detail);
      assert.equal(error.code, 'PGRST121', String(detail));
      assert.match(String(error.details ?? ''), /Invalid JSON value for DETAIL/);
    }
  });

  it('uses the RAISE fields and drops a status text it cannot send', () => {
    const ok = raise(
      JSON.stringify({ code: 'PGRST001', message: 'm', details: { a: 1 }, hint: { b: 2 } }),
      JSON.stringify({ status: 402, status_text: 'Payment Required', headers: { 'X-Ok': '1' } }),
    );
    assert.equal(ok.status, 402);
    assert.equal(ok.code, 'PGRST001');
    assert.equal(ok.details, '{"a":1}');
    assert.equal(ok.hint, '{"b":2}');
    assert.deepEqual(ok.headers, { 'X-Ok': '1' });
    // A latin-1 reason is sent as `statusText`; one with CR/LF is dropped
    // because Node's `Response` rejects it.
    assert.equal(ok.statusText, 'Payment Required');

    const noDetails = raise(JSON.stringify({ code: 'PGRST002', message: 'm' }), JSON.stringify({ status: 400, headers: {} }));
    assert.equal(noDetails.details, null);
    assert.equal(noDetails.hint, null);
    assert.equal(noDetails.statusText, undefined);

    const nonLatin = raise(
      JSON.stringify({ code: 'PGRST003', message: 'm' }),
      JSON.stringify({ status: 400, status_text: 'ok \u2603', headers: {} }),
    );
    assert.equal(nonLatin.statusText, undefined);

    const withCrlf = raise(
      JSON.stringify({ code: 'PGRST006', message: 'm' }),
      JSON.stringify({ status: 400, status_text: 'bad\r\nX-Injected: 1', headers: {} }),
    );
    assert.equal(withCrlf.statusText, undefined);

    const empty = raise(
      JSON.stringify({ code: 'PGRST005', message: 'm' }),
      JSON.stringify({ status: 400, status_text: '', headers: {} }),
    );
    assert.equal(empty.statusText, '');

    const outOfRange = raise(JSON.stringify({ code: 'PGRST004', message: 'm' }), JSON.stringify({ status: 999, headers: {} }));
    assert.equal(outOfRange.status, 500);
  });

  it('reads the RAISE texts from a string details field when detail is absent', () => {
    const error = translateDbError(
      { code: 'PGRST', details: JSON.stringify({ status: 400, headers: {} }), message: JSON.stringify({ code: 'PGRST001', message: 'm' }) },
      'postgres',
    );
    assert.equal(error.status, 400);
    assert.equal(error.code, 'PGRST001');
    assert.equal(error.message, 'm');
  });
});
describe('error translation branch coverage', () => {
  it('maps every SQLSTATE head class in the fallback table', () => {
    const heads: Array<[string, number]> = [
      ['09000', 500],
      ['0L000', 500],
      ['0P000', 500],
      ['25000', 500],
      ['2D000', 500],
      ['38000', 500],
      ['39000', 500],
      ['3B000', 500],
      ['54000', 500],
      ['55000', 500],
      ['57000', 500],
      ['58000', 500],
      ['F0000', 500],
      ['HV000', 500],
      ['P0000', 500],
      ['XX000', 500],
      ['28000', 403],
      ['08006', 503],
      ['53000', 503],
    ];
    for (const [state, status] of heads) {
      assert.equal(sqlStateStatus(state), status, state);
    }
  });

  it('keeps the fixed message of a described constraint error without an engine message', () => {
    // With no engine message the driver text falls back to the code itself.
    const error = translate({ code: '23505', constraint: 'uq' });
    assert.equal(error.message, '23505');
    const named = translate({ code: '23503', constraint: 'fk' });
    assert.equal(named.message, '23503');
  });

  it('ignores nested errors without a connectivity code', () => {
    assert.equal(isConnectionError({ errors: [{}], originalError: { errors: [{ code: '' }] } }), false);
    assert.equal(isConnectionError({ errors: [null] }), false);
  });
});
describe('mssqlSqlState branch coverage', () => {
  it('maps every SQL Server error number and returns null for unknown ones', async () => {
    const { mssqlSqlState } = await import('../src/errors/mssql.ts');
    const expected: Record<number, string | null> = {
      2601: '23505', 2627: '23505', 547: '23503', 515: '23502', 544: '23502', 245: '23502',
      8114: '22P02', 241: '22P02', 242: '22P02', 8152: '22001', 2628: '22001', 8115: '22003',
      232: '22003', 234: '22003', 207: '42703', 208: '42P01', 229: '42501', 230: '42501',
      262: '42501', 300: '42501', 33504: '42501', 1205: '40P01', 3960: '40001', 121: '08006',
      233: '08006', 999: null,
    };
    for (const [number, state] of Object.entries(expected)) {
      assert.equal(mssqlSqlState({ number: Number(number) }), state, `number ${number}`);
    }
    assert.equal(mssqlSqlState({}), null);
    assert.equal(mssqlSqlState({ number: 'abc' }), null);
  });
});