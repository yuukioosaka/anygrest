import type { Dialect } from './db/knex.js';

export interface ErrorBody {
  code: string;
  details: string | null;
  hint: string | null;
  message: string;
}

/** Errors that map directly onto a PostgREST-style JSON error response. */
export class AnygrestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: string | null;
  readonly hint: string | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details: string | null = null,
    hint: string | null = null,
  ) {
    super(message);
    this.name = 'AnygrestError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.hint = hint;
  }

  toJSON(): ErrorBody {
    return { code: this.code, details: this.details, hint: this.hint, message: this.message };
  }

  static notFound(relation: string): AnygrestError {
    return new AnygrestError(
      404,
      'PGRST205',
      `Could not find the table 'public.${relation}' in the schema cache`,
    );
  }

  /**
   * `Accept-Profile` / `Content-Profile` named a schema this instance does not
   * serve (PostgREST `db-schemas`).
   */
  static unknownProfile(schemas: string[]): AnygrestError {
    return new AnygrestError(
      406,
      'PGRST106',
      `The schema must be one of the following: ${schemas.join(', ')}`,
    );
  }

  static badRequest(message: string, hint: string | null = null): AnygrestError {
    return new AnygrestError(400, 'PGRST100', message, null, hint);
  }

  static unsupported(message: string): AnygrestError {
    return new AnygrestError(400, 'PGRST104', message);
  }

  static conflict(message: string, details: string | null = null): AnygrestError {
    return new AnygrestError(409, '23505', message, details);
  }
}

/** The first value that is a non-empty string; `null` otherwise. */
function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

/** Translates driver-level failures into PostgREST-compatible errors. */
export function translateDbError(error: unknown, dialect: Dialect): AnygrestError {
  const err = error as {
    message?: string;
    code?: string;
    errno?: number;
    sqlMessage?: string;
    detail?: string;
    details?: unknown;
    constraint?: string;
  };
  const message = err?.message ?? String(error);
  // PostgREST sends the constraint detail as text: MySQL's `sqlMessage`,
  // PostgreSQL's `detail`, else whatever the driver calls `details`. SQLite's
  // `sqlite3` reports it in `message` only (`UNIQUE constraint failed: ...`).
  const details =
    firstText(err?.sqlMessage, err?.detail, err?.details) ?? (firstText(err?.message) ? message : null);
  const code = String(err?.code ?? '');
  const errno = Number(err?.errno ?? 0);
  const text = `${message} ${details ?? ''}`;

  const isUnique =
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    code === '23505' ||
    /unique constraint/i.test(text) ||
    /duplicate (entry|key)/i.test(text) ||
    errno === 1062 ||
    errno === 1555 ||
    errno === 2601 ||
    errno === 2627;

  if (isUnique) {
    return new AnygrestError(409, '23505', 'duplicate key value violates unique constraint', details, null);
  }

  const isForeignKey =
    code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
    code === '23503' ||
    /foreign key constraint/i.test(text) ||
    errno === 1451 ||
    errno === 1452 ||
    errno === 547;

  if (isForeignKey) {
    return new AnygrestError(409, '23503', 'insert or update violates foreign key constraint', details, null);
  }

  const isExclusion =
    code === '23P01' ||
    /exclusion constraint/i.test(text);

  if (isExclusion) {
    return new AnygrestError(409, '23P01', 'conflicting key value violates exclusion constraint', details, null);
  }

  const isCheck =
    code === 'SQLITE_CONSTRAINT_CHECK' ||
    code === '23514' ||
    /check constraint/i.test(text) ||
    errno === 3819;

  if (isCheck) {
    return new AnygrestError(400, '23514', 'value violates a check constraint', details, null);
  }

  const isNotNull =
    code === 'SQLITE_CONSTRAINT_NOTNULL' ||
    code === '23502' ||
    /not null constraint/i.test(text) ||
    errno === 1048 ||
    errno === 515;

  if (isNotNull) {
    return new AnygrestError(400, '23502', 'null value violates not-null constraint', details, null);
  }

  // A `WHERE`-less write that the engine protects against (`UPDATE`/`DELETE`
  // without a filter, `RETURNING` a virtual table on SQLite, ...).
  const isCardinality = code === '21000' || /21000\b/.test(message) || /subquery returns more than one row/i.test(text);

  if (isCardinality) {
    return new AnygrestError(400, '21000', 'cardinality violation', details, null);
  }

  // `22P02` (invalid text representation) and `22007` (invalid datetime format,
  // what PostgreSQL raises for a filter literal such as `?created_at=eq.x`) are
  // both invalid values for the column. PostgREST forwards the SQLSTATE of the
  // server error (`Error.hs:498`): answer `22P02` like the numeric case and keep
  // the driver text out of the body.
  const isInvalidText =
    (code === 'SQLITE_CONSTRAINT' && /datatype mismatch/i.test(message)) ||
    code === '22P02' ||
    code === '22007' ||
    /22P02|22007/.test(message);

  if (isInvalidText) {
    return new AnygrestError(400, '22P02', 'invalid input syntax', details, null);
  }

  const isTooLong = code === '22001' || /22001/.test(message) || /value too long for type/i.test(text);

  if (isTooLong) {
    return new AnygrestError(400, '22001', 'value too long for type', details, null);
  }

  const isNumericRange = code === '22003' || /22003/.test(message) || errno === 1264 || errno === 1690;

  if (isNumericRange) {
    return new AnygrestError(400, '22003', 'numeric value out of range', details, null);
  }

  // RLS and grants both surface as `42501`; the row is forbidden to the role.
  const isForbidden =
    code === '42501' ||
    /42501/.test(message) ||
    /permission denied/i.test(text) ||
    /insufficient privilege/i.test(text) ||
    /denied to user/i.test(text) ||
    errno === 1142 ||
    errno === 1044;

  if (isForbidden) {
    return new AnygrestError(403, '42501', 'permission denied for table', details, null);
  }

  void dialect;
  return new AnygrestError(400, 'PGRST102', message, details, null);
}
