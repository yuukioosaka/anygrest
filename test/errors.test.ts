import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { translateDbError } from '../src/errors.ts';

const translate = (error: unknown) => translateDbError(error, 'postgres');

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

  it('maps an exclusion constraint to 409 23P01', () => {
    const error = translate({ code: '23P01', message: 'conflicting key value violates exclusion constraint' });
    assert.equal(error.status, 409);
    assert.equal(error.code, '23P01');
  });

  it('maps a check violation to 400 23514', () => {
    const error = translate({ code: '23514', message: 'new row violates check constraint' });
    assert.equal(error.status, 400);
    assert.equal(error.code, '23514');
  });

  it('maps a cardinality violation to 400 21000', () => {
    assert.equal(translate({ code: '21000' }).code, '21000');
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

  it('keeps an unknown failure as 400 PGRST102', () => {
    const error = translate({ message: 'something odd' });
    assert.equal(error.status, 400);
    assert.equal(error.code, 'PGRST102');
    assert.equal(error.message, 'something odd');
  });

  it('fills `details` from the driver text when no detail property exists', () => {
    // The `sqlite3` driver reports the constraint in `message` only.
    const sqlite = translateDbError(
      { code: 'SQLITE_CONSTRAINT', message: 'SQLITE_CONSTRAINT: UNIQUE constraint failed: users.email' },
      'sqlite',
    );
    assert.equal(sqlite.code, '23505');
    assert.equal(sqlite.details, 'SQLITE_CONSTRAINT: UNIQUE constraint failed: users.email');
    const notNull = translateDbError(
      { code: 'SQLITE_CONSTRAINT', message: 'SQLITE_CONSTRAINT: NOT NULL constraint failed: users.email' },
      'sqlite',
    );
    assert.equal(notNull.code, '23502');
    assert.equal(notNull.details, 'SQLITE_CONSTRAINT: NOT NULL constraint failed: users.email');

    // Engines that do provide a detail keep it (and it must never be an object).
    assert.equal(translate({ code: '23505', message: 'failed', detail: 'Key (email)=(a) already exists.' }).details, 'Key (email)=(a) already exists.');
    assert.equal(
      translateDbError({ code: 'ER_DUP_ENTRY', message: 'failed', sqlMessage: "Duplicate entry 'a' for key 'users.email'" }, 'mysql').details,
      "Duplicate entry 'a' for key 'users.email'",
    );
    assert.equal(translate({ code: '23505', message: 'failed', details: { hint: 'x' }, detail: '' }).details, 'failed');

    // A thrown `Error` (no message property of its own shape) still yields text.
    assert.equal(translateDbError(new Error('SQLITE_CONSTRAINT: CHECK constraint failed: x'), 'sqlite').details, 'SQLITE_CONSTRAINT: CHECK constraint failed: x');
  });

  it('translates driver messages without a code', () => {
    assert.equal(translate({ message: 'SQLITE_CONSTRAINT: CHECK constraint failed: x' }).code, '23514');
    assert.equal(translate({ errno: 1062 }).code, '23505');
    assert.equal(translate({ message: 'Cannot add or update a child row: a foreign key constraint fails' }).code, '23503');
  });
});
