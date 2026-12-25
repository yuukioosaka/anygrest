import type { Dialect } from './db/knex.js';
import { DEFAULT_SCHEMA } from './db/schema.js';
import { mssqlSqlState } from './errors/mssql.js';
import { matchOracleColumn, oracleSqlState } from './errors/oracle.js';
import { sanitizeRaiseHeaders } from './http/guc.js';

/**
 * The `details` field of an error body. PostgREST sends a string for almost
 * every error, but `AmbiguousRelBetween` sends the candidate list as a JSON
 * array (`Error.hs:261` `details (AmbiguousRelBetween _ _ rels) = Just $
 * JSON.toJSONList (compressedRel <$> rels)`).
 */
export type ErrorDetails = string | ReadonlyArray<Record<string, string>> | null;

export interface ErrorBody {
  code: string;
  message: string;
  /**
   * Absent at `minimal` verbosity; `null` when the error has none. Almost every
   * error sends a string, but `AmbiguousRelBetween` sends the candidate list as
   * a JSON array (`Error.hs:261`).
   */
  details?: ErrorDetails;
  hint?: string | null;
}

/**
 * `client-error-verbosity` (`Config.hs` `Verbosity`): `minimal` sends only
 * `code` and `message`; `normal`/`verbose` send all four keys. PostgREST only
 * distinguishes the two, so `normal` shares `verbose`'s shape.
 *
 * anygrest defaults to `minimal` (PostgREST defaults to `verbose`): an error
 * body does not leak PostgreSQL `DETAIL`/`HINT` or connection text unless the
 * operator opts in.
 */
export type ErrorVerbosity = 'minimal' | 'normal' | 'verbose';

/** The upstream `Verbosity` value a configured name maps to. Unset is `minimal`. */
export function errorVerbosity(value: ErrorVerbosity | string | undefined): ErrorVerbosity {
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized === '') return 'minimal';
  return normalized === 'minimal' ? 'minimal' : 'verbose';
}

/**
 * How the HTTP layer renders an `AnygrestError` for a request, before its own
 * finishing headers (`Error.hs:82-90` `errorResponseFor`). `minimal` is the
 * `client-error-verbosity = minimal` body.
 */
export function errorResponseInit(
  error: AnygrestError,
  verbosity: ErrorVerbosity = 'minimal',
): { status: number; statusText?: string; headers: HeadersInit } {
  // `error.headers` may carry a `RAISE PGRST` object (filtered in `pgrstRaise`)
  // or the headers anygrest sets itself (`Allow`, `Content-Range`,
  // `WWW-Authenticate`); the fixed ones are applied last so no error header
  // can relabel the JSON body or its `Proxy-Status`.
  return {
    status: error.status,
    ...(error.statusText === undefined ? {} : { statusText: error.statusText }),
    headers: {
      ...error.headers,
      'content-type': 'application/json; charset=utf-8',
      // `Proxy-Status: PostgREST; error=<code>` (`Error.hs:83-90`): every
      // answer `errorResponseFor` builds carries it, a `5xx` with a status
      // line as well as a `4xx`.
      'proxy-status': `PostgREST; error=${error.errorCode()}`,
    },
  };
}

/** Errors that map directly onto a PostgREST-style JSON error response. */
export class AnygrestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: ErrorDetails;
  readonly hint: string | null;
  /**
   * Extra response headers the error needs. PostgREST sends `Allow` with a
   * `405` (method not allowed), `Content-Range` with a `416` (broken range),
   * and `WWW-Authenticate` with a `401`; the HTTP layer reads them when it
   * renders the error.
   */
  readonly headers?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: ErrorDetails = null,
    hint: string | null = null,
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'AnygrestError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.hint = hint;
    this.headers = headers;
  }

  /**
   * Who raised the error: `hook` for a `db-pre-request` hook that failed. Not
   * part of the body; `Error.hs:583-586` turns a `42501` into a 401 only for
   * the request's own role, never for the hook's decision.
   */
  origin?: 'hook';

  /**
   * The body/`Proxy-Status` code of a custom `PGRST` raise. It is the author's
   * own string (`getCode`, `Error.hs:482-486`) and need not fit
   * {@link responseCode}, so it replaces it.
   */
  customCode?: string;

  /** The status line a `PGRST` raise asked for (`status_text` in its detail). */
  statusText?: string;

  /**
   * The `code` the body carries (`ErrorBody`'s `code`). A `PGRST` raise sets it
   * from the response object it was given (`Error.hs:482-490`), which is not
   * necessarily a PostgREST code (`raise_sqlstate_test1` answers `123`).
   */
  ['errorCode'](): string {
    return this.customCode ?? responseCode(this.code);
  }

  /** The error body at the configured verbosity (`errorPayload`). */
  toJSON(verbosity: ErrorVerbosity = 'minimal'): ErrorBody {
    const code = this.errorCode();
    // `errorPayload` (`Error.hs:61-79`): `minimal` (`client-error-verbosity =
    // minimal`) sends only `code` and `message`, in that order; otherwise
    // `details` and `hint` follow, as `null` when the error has none. JSON
    // preserves this insertion order.
    if (verbosity === 'minimal') return { code, message: this.message } as ErrorBody;
    // Every error body has the same four keys in the same order
    // (`errorPayload`, `Error.hs:61-74`), a `PGRST` raise included: the author
    // only supplies the values.
    const body = {} as ErrorBody;
    Object.assign(body, { code, details: this.details, hint: this.hint, message: this.message });
    return body;
  }

  /**
   * An unknown relation (`PGRST205`). The message names the schema the
   * instance serves (`db-schemas`), not PostgREST's `public` default.
   */
  static notFound(relation: string, schema = DEFAULT_SCHEMA): AnygrestError {
    return new AnygrestError(
      404,
      'PGRST205',
      `Could not find the table '${schema}.${relation}' in the schema cache`,
    );
  }

  /**
   * `Accept-Profile` / `Content-Profile` named a schema this instance does not
   * serve (PostgREST `db-schemas`). `Error.hs`'s `SchemaNotExposed` names the
   * requested schema in the message and lists the served ones in the hint
   * (`MultipleSchemaSpec` pins both).
   */
  static unknownProfile(schemas: string[], name?: string): AnygrestError {
    return new AnygrestError(
      406,
      'PGRST106',
      name === undefined ? 'The schema must be one of the following' : `Invalid schema: ${name}`,
      null,
      `Only the following schemas are exposed: ${schemas.join(', ')}`,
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

  /** A column the schema cache does not know (PostgREST `PGRST204`, 400). */
  static columnNotFound(relation: string, column: string): AnygrestError {
    return new AnygrestError(
      400,
      'PGRST204',
      `Could not find the '${column}' column of '${relation}' in the schema cache`,
    );
  }

  /**
   * A `Range` / `offset` the result cannot satisfy (PostgREST `InvalidRange`,
   * 416 `PGRST103`; `Error.hs:109,149,181,209-215`).
   */
  static rangeNotSatisfiable(
    total: number | undefined,
    options: { negativeLimit?: boolean; lower?: number } = {},
  ): AnygrestError {
    const details = options.negativeLimit
      ? 'Limit should be greater than or equal to zero.'
      : `An offset of ${options.lower ?? 0} was requested, but there are only ${total ?? 0} rows.`;
    return new AnygrestError(416, 'PGRST103', 'Requested range not satisfiable', details, null);
  }

  /**
   * An `Accept` header this endpoint cannot produce (PostgREST
   * `MediaTypeError`, 406 `PGRST107`; `Error.hs:104,153,184`).
   */
  static unsupportedMediaType(available: string[]): AnygrestError {
    return new AnygrestError(
      406,
      'PGRST107',
      `None of these media types are available: ${available.join(', ')}`,
    );
  }

  /**
   * A request body over the server's size limit (anygrest extension, enforced
   * from `Content-Length` and while streaming: `413 PGRST113`). `PGRST113` is
   * not a code PostgREST itself assigns — it is the next unassigned code in
   * its `PGRST1xx` request-error family.
   */
  static payloadTooLarge(maxBytes: number): AnygrestError {
    const limit = Number.isFinite(maxBytes) ? `${maxBytes} bytes` : 'unlimited';
    return new AnygrestError(
      413,
      'PGRST113',
      'Request body is too large',
      `The request body exceeds the maximum size of ${limit}.`,
    );
  }
}

/**
 * The `code` a response body carries. Only a 5-character SQLSTATE and the
 * `PGRST` family (`PGRST001`, `PGRST100`-`PGRST999`, `PGRSTX00`) are
 * PostgREST codes; anything else would be an implementation leak, so it
 * becomes PostgREST's opaque internal error (`code (SQL.ClientError _)` in
 * `Error.hs:490`).
 */
const RESPONSE_CODE = /^(?:[0-9A-Z]{5}|PGRST(?:X|[0-9])[0-9]{2})$/;

export function responseCode(code: string): string {
  return RESPONSE_CODE.test(code) ? code : 'PGRSTX00';
}

/**
 * PostgreSQL SQLSTATE → HTTP status, a faithful port of PostgREST's
 * `mapSQLtoHTTP` (`Error.hs:533-590`). The exact codes are matched before the
 * class prefixes, in the same order, so `57P01` (503) wins over class `57`
 * (500) and `25006` (405) over `25` (500).
 *
 * `message` feeds the two predicates the upstream function carries: `21000` is
 * 500 unless pg-safeupdate refused ("requires a WHERE clause", 400) and `22023`
 * is 401 when the role in the token does not exist. `authed` is whether the
 * request ran as an authenticated role (`42501`: 401 for anonymous, 403
 * otherwise); every other code ignores it. Anything else — a class PostgREST
 * does not list, or an engine whose codes are not PostgreSQL's — is 400.
 */
export function sqlStateStatus(state: string, message = '', authed = true): number {
  const head = state.slice(0, 2);
  switch (state) {
    case '23503':
    case '23505':
      return 409;
    case '25006':
      return 405;
    case '21000':
      return /requires a WHERE clause/.test(message) ? 400 : 500;
    case '22023':
      return /^role/.test(message) && /does not exist$/.test(message) ? 401 : 400;
    case '53400':
      return 500;
    case '57P01':
      return 503;
    case 'P0001':
      return 400;
    case '42883':
      // `xmlagg` called without `ORDER BY` is a client error, not a missing
      // function (`Error.hs:575-579`).
      return message.startsWith('function xmlagg(') ? 406 : 404;
    case '42P01':
      return 404;
    case '42P17':
      return 500;
    case '42501':
      return authed ? 403 : 401;
    default:
      break;
  }
  // `PT<code>` is a custom `RAISE sqlstate` status: the digits are the HTTP
  // status itself (`'P' : 'T' : n -> fromMaybe HTTP.status500 (HTTP.mkStatus
  // <$> readMaybe n <*> pure m)`, `Error.hs:583-584`), e.g. `PT402` → 402. A
  // code that is not a number at all (`PT40A`) falls back to 500.
  if (state.startsWith('PT')) {
    const digits = state.slice(2);
    const status = /^\d+$/.test(digits) ? Number(digits) : NaN;
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500;
  }
  switch (head) {
    case '08':
    case '53':
      return 503;
    case '09':
    case '0L':
    case '0P':
    case '25':
    case '2D':
    case '38':
    case '39':
    case '3B':
    case '40':
    case '54':
    case '55':
    case '57':
    case '58':
    case 'F0':
    case 'HV':
    case 'P0':
    case 'XX':
      return 500;
    case '28':
      return 403;
    default:
      return 400;
  }
}

/**
 * The `message`/`details`/`hint` for a SQLSTATE PostgREST special-cases. It is
 * a fixed text (never the driver's), because drivers prefix their message with
 * the rendered statement, which PostgREST never exposes. Every other SQLSTATE
 * carries the engine's own text verbatim (`Error.hs:490-520`).
 */
function sqlStateBody(
  state: string,
  message?: string,
): { message: string; details: string | null; hint: string | null } | null {
  switch (state) {
    case '23505':
      return { message: 'duplicate key value violates unique constraint', details: null, hint: null };
    case '23503':
      return { message: 'insert or update violates foreign key constraint', details: null, hint: null };
    case '23514':
      return { message: 'value violates a check constraint', details: null, hint: null };
    case '23502':
      // The engine's own text and DETAIL are what PostgREST answers here
      // (`Error.hs:504`), which `constraint` supplies once the driver reports
      // the failed row.
      return {
        message: message ?? 'null value violates not-null constraint',
        details: null,
        hint: null,
      };
    // `22P02` is *not* special-cased: `Error.hs:504-511` forwards every server
    // error's own text, and the specs pin it (`QuerySpec.hs:1600`
    // `invalid input syntax for type integer: ""`, `JsonOperatorSpec.hs:31`
    // `…: "baz"`).
    // `22001` and `22003` are *not* special-cased either: PostgreSQL's own text
    // names the type (`value too long for type character(5)`, `RpcSpec.hs:1671`),
    // and the driver's prefix is stripped before it gets here.
    case '22001':
    case '22003':
      return null;
    case '21000':
      return { message: 'cardinality violation', details: null, hint: null };
    case '42501':
      // PostgREST reports only the object (`Error.hs:520`), never the driver's
      // full text: `permission denied for table authors_only`.
      return { message: permissionTarget(message), details: null, hint: null };
    default:
      return null;
  }
}

/**
 * `42501`'s message names the object the role was denied: PostgreSQL's
 * `permission denied for table authors_only` (and its `sequence` / `function` /
 * `schema` variants). A driver that reports nothing usable keeps the bare
 * `permission denied for table`.
 *
 * The pattern is anchored on both sides, and the target cannot begin with
 * whitespace, so the separator's `\s+` and the target can never match the same
 * characters and the match stays linear in the message's length. Written as
 * `(.+)` the two repetitions overlapped and long runs of spaces backtracked
 * polynomially (CodeQL `js/polynomial-redos`).
 */
const PERMISSION_DENIED =
  /^permission denied for (table|view|materialized view|sequence|function|schema|database|tablespace|type|language|large object|foreign-data wrapper|foreign server|column)\s+(\S[\s\S]*)$/i;

function permissionTarget(message: string | undefined): string {
  const trimmed = message?.trim();
  if (!trimmed) return 'permission denied for table';
  const match = PERMISSION_DENIED.exec(trimmed);
  if (!match) return 'permission denied for table';
  return `permission denied for ${match[1]!.toLowerCase()} ${match[2]!}`;
}

function constraint(state: string, message?: string, error?: DriverError): AnygrestError {
  const body = sqlStateBody(state, message);
  // `Error.hs:490-520` forwards a server error's own text: the constraint
  // errors keep PostgreSQL's message (naming the column and the relation,
  // `InsertSpec.hs:257`) and its DETAIL (`Failing row contains (null, foo).`,
  // `Column ... is a generated column.`), which the drivers report once the
  // statement is stripped.
  // `pg` reports `constraint` for a named constraint, not for a column's NOT
  // NULL (`23502`), whose message and DETAIL are the ones `InsertSpec.hs:295`
  // pins.
  const described = error?.constraint !== undefined || state === '23502';
  return new AnygrestError(
    sqlStateStatus(state, body?.message),
    state,
    described ? stripStatement(message ?? body?.message ?? 'database error') : (body?.message ?? 'database error'),
    described ? stringOrNull(error?.detail) : (body?.details ?? null),
    body?.hint ?? engineText(error?.hint),
  );
}

/** A driver's detail field as text, or `null`. */
function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * A SQLSTATE anygrest does not special-case, rendered the way PostgREST does
 * (`message (SQL.ResultError (SQL.ServerError _ m _ _))`): the engine's own
 * `message`, `details` and `hint` verbatim, with the SQLSTATE as `code` and
 * the status of `mapSQLtoHTTP` (`Error.hs:490-590`).
 */
function engineFailure(
  state: string,
  error: DriverError,
  message: string,
): AnygrestError {
  // The status is `mapSQLtoHTTP`'s, including the `22023` "role ... does not
  // exist" 401 and the `21000`/`42883` message predicates.
  const status = sqlStateStatus(state, message);
  // `detail` is `pg`'s field; Oracle's driver reports `details`.
  return new AnygrestError(status, state, message, engineText(error.detail, error.details), engineText(error.hint));
}

/**
 * The `message` object of a `RAISE sqlstate 'PGRST'` (`PgRaiseErrMessage` in
 * `Error.hs:690-706`): `code` and `message` are obligatory strings, `details`
 * and `hint` optional.
 */
type RaiseMessage = {
  code: string;
  message: string;
  details?: unknown;
  hint?: unknown;
};

/**
 * The `detail` object of a `RAISE sqlstate 'PGRST'` (`PgRaiseErrDetails` in
 * `Error.hs:708-718`): `status` and `headers` are obligatory, `status_text`
 * optional.
 */
type RaiseDetail = {
  status: number;
  statusText?: string;
  headers: Record<string, unknown>;
};

/** Why {@link parseRaisePGRST} refused a raise (`RaiseError`). */
type RaiseError = 'msg-parse' | 'det-parse' | 'no-detail';

/** `pgrstParseErrorDetails` (`Error.hs:439-443`). */
function raiseErrorDetails(kind: RaiseError, raw: string): string {
  switch (kind) {
    case 'msg-parse':
      return `Invalid JSON value for MESSAGE: '${raw}'`;
    case 'det-parse':
      return `Invalid JSON value for DETAIL: '${raw}'`;
    case 'no-detail':
      return 'DETAIL is missing in the RAISE statement';
  }
}

/** `pgrstParseErrorHint` (`Error.hs:445-448`). */
function raiseErrorHint(kind: RaiseError): string {
  return kind === 'msg-parse'
    ? "MESSAGE must be a JSON object with obligatory keys: 'code', 'message' and optional keys: 'details', 'hint'."
    : "DETAIL must be a JSON object with obligatory keys: 'status', 'headers' and optional key: 'status_text'.";
}

/** `PGRSTParseError` (`ApiRequestError`): 500 `PGRST121`. */
function raiseParseError(kind: RaiseError, raw = ''): AnygrestError {
  return new AnygrestError(
    500,
    'PGRST121',
    `Could not parse JSON in the "RAISE SQLSTATE 'PGRST'" error`,
    raiseErrorDetails(kind, raw),
    raiseErrorHint(kind),
  );
}

/**
 * `parseRaisePGRST` (`Error.hs:720-725`): the `MESSAGE` must decode as
 * {@link RaiseMessage} and the `DETAIL` must be present and decode as
 * {@link RaiseDetail}. A failure of either is `PGRST121`, in the order upstream
 * checks them (message first).
 */
function parseRaisePGRST(
  message: string,
  detail: string | null,
): { msg: RaiseMessage; det: RaiseDetail } | AnygrestError {
  // A driver may prefix its message with the statement (`select … - {json}`);
  // PostgreSQL's own text is the JSON the routine raised.
  const rawMessage = stripStatement(message);
  const msg = decodeRaiseMessage(rawMessage);
  if (!msg) return raiseParseError('msg-parse', rawMessage);
  if (detail === null) return raiseParseError('no-detail');
  const det = decodeRaiseDetail(detail);
  if (!det) return raiseParseError('det-parse', detail);
  return { msg, det };
}

function decodeRaiseMessage(raw: string): RaiseMessage | null {
  const parsed = decodeJsonObject(raw);
  if (!parsed) return null;
  const { code, message } = parsed;
  if (typeof code !== 'string' || typeof message !== 'string') return null;
  return { code, message, details: parsed.details, hint: parsed.hint };
}

function decodeRaiseDetail(raw: string): RaiseDetail | null {
  const parsed = decodeJsonObject(raw);
  if (!parsed) return null;
  const { status, status_text: statusText, headers } = parsed;
  if (typeof status !== 'number' || !Number.isFinite(status)) return null;
  if (!isObject(headers)) return null;
  return { status, statusText: typeof statusText === 'string' ? statusText : undefined, headers };
}

function decodeJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The `MESSAGE`/`DETAIL` raw text of a `RAISE sqlstate 'PGRST'` (the `Maybe
 * ByteString` arguments of `parseRaisePGRST`). `pg` reports them as strings on
 * `message`/`detail`; Oracle's driver reports an object on `details`.
 */
function raiseTexts(error: DriverError, message: string): { message: string; detail: string | null } {
  return {
    message,
    detail: firstText(error.detail, typeof error.details === 'string' ? error.details : undefined),
  };
}

/**
 * `RAISE sqlstate 'PGRST'` with a JSON `message` (`{"code","message",…}`) and a
 * JSON `detail` (`{"status","status_text","headers"}`), which lets a routine
 * control the whole response (`Error.hs:471-490` `parseRaisePGRST`). The code,
 * message, details and hint come from the object; the status and any extra
 * headers from the detail. A body that does not parse is PostgREST's
 * `PGRSTParseError` (`PGRST121`, 500).
 */
function pgrstRaise(message: string, error: DriverError): AnygrestError {
  const texts = raiseTexts(error, message);
  const parsed = parseRaisePGRST(texts.message, texts.detail);
  if (parsed instanceof AnygrestError) return parsed;
  const { msg, det } = parsed;
  const statusText = det.statusText === undefined ? undefined : stripHttpReason(det.statusText);
  const raised = new AnygrestError(
    httpStatus(det.status),
    msg.code,
    msg.message,
    msg.details === undefined ? null : stringifyValue(msg.details),
    // The author's `hint` is only meaningful in the body; the SQLSTATE itself
    // carries no hint, so an absent one stays `null` (`Error.hs:519-522`).
    msg.hint === undefined ? null : stringifyValue(msg.hint),
    headerRecord(det.headers),
  );
  raised.customCode = msg.code;
  raised.statusText = statusText;
  return raised;
}

/** `HTTP.mkStatus` keeps a valid code and falls back to 500 otherwise. */
function httpStatus(code: number): number {
  return Number.isInteger(code) && code >= 100 && code <= 599 ? code : 500;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A raise body field kept as given: a string verbatim, a value as JSON text. */
function stringifyValue(value: unknown): string | null {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * The `headers` object of a `RAISE sqlstate 'PGRST'` detail as response
 * headers, filtered by {@link sanitizeRaiseHeaders}: a name that is not a
 * token, a value with a control character, a hop-by-hop/framing/proxy/routing/
 * CSP header and `Content-Type` are dropped (never thrown: the error response
 * is still produced with its message, detail, hint and code). Upstream passes
 * the object through unchanged, which lets a routine split or reframe the
 * response; this keeps the legitimate headers (`WWW-Authenticate`,
 * `Content-Location`, `Preference-Applied`, custom headers, `Set-Cookie`).
 */
function headerRecord(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  const raw: Record<string, string> = {};
  for (const [name, item] of Object.entries(value)) raw[name] = String(item);
  return sanitizeRaiseHeaders(raw).headers;
}

/** Node rejects a `statusText` outside latin-1 or carrying CR/LF; one it cannot send is dropped. */
function stripHttpReason(text: string): string | undefined {
  if (text === '') return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return undefined;
  return /^[\u0000-\u00ff]*$/.test(text) ? text : undefined;
}

/** A driver's `details`/`hint` as text (`detail` on `pg`, an object on Oracle). */
function engineText(...values: unknown[]): string | null {
  const text = firstText(...values);
  if (text !== null) return text;
  for (const value of values) {
    if (value !== null && value !== undefined && typeof value === 'object') return JSON.stringify(value);
  }
  return null;
}

/**
 * The engine's message without the statement knex renders in front of it
 * (`select ... - invalid input syntax for type integer: "x"`; PostgreSQL also
 * uses ` - ` inside a message, but no reason it starts with reads like SQL).
 * PostgREST never echoes the statement.
 */
export function stripStatement(message: string): string {
  // Knex puts the statement first ("<sql> - <reason>"), so the marker is the
  // first one; when the statement itself contains ` - ` (a comparison, say)
  // that marker is the statement's own, and the reason is found by walking
  // back from the end.
  const marker = message.includes(' - ') ? message.lastIndexOf(' - ') : -1;
  if (marker === -1) return message;
  // `SET CONSTRAINTS ALL IMMEDIATE` is the statement anygrest ends a
  // transaction with, and PostgreSQL puts it in front of the deferred check it
  // raises then ("SET CONSTRAINTS ALL IMMEDIATE - duplicate key ...").
  //
  // Only a *leading* command word makes the prefix a statement. A reason is a
  // sentence, and a sentence may hold such a word further in ("temporary file
  // size exceeds \"temp_file_limit\"" reads `file` as `file`, but a reason that
  // mentions `set` or `update` is just as ordinary), so matching the word
  // anywhere in the prefix cut the reason down to its tail.
  if (/^\s*(?:select|insert|update|delete|with|set|call)\b/i.test(message.slice(0, marker))) {
    return message.slice(marker + 3);
  }
  return message;
}

/** The first value that is a non-empty string; `null` otherwise. */
function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

type DriverError = {
  message?: string;
  code?: string;
  errno?: number;
  number?: number;
  errorNum?: number;
  sqlMessage?: string;
  detail?: string;
  details?: unknown;
  hint?: unknown;
  status?: number;
  constraint?: string;
  errors?: Array<{ code?: unknown }>;
  originalError?: { errors?: Array<{ code?: unknown }> };
};

/** Driver codes used when the server cannot be reached at all. */
const CONNECTIVITY_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'EAI_AGAIN',
  'ELOGIN',
  'ESOCKET',
  'PROTOCOL_CONNECTION_LOST',
  'CONNECTION_BROKEN',
  'DPY-6005',
  'DPY-1001',
]);

/** Oracle connection failures (`errorNum`): listener/agent unreachable. */
const CONNECTIVITY_ORA = new Set([1034, 1035, 1089, 3113, 3114, 12170, 12514, 12541]);

const CONNECTIVITY_TEXT =
  /connection refused|connection (?:terminated|closed|reset)|could not connect|connect ECONN|failed to connect|connection timeout|timeout exceeded when trying to connect|timed out acquiring|(?:acquiring|acquire) an? connection|connection pool|no connection available|socket hang up|server closed the connection|database is closed/i;

/** True for a database that is unreachable, i.e. not a client error. */
export function isConnectionError(error: unknown): boolean {
  const err = (error ?? {}) as DriverError;
  if (!err || typeof err !== 'object') return false;
  const code = String(err.code ?? '');
  if (CONNECTIVITY_CODES.has(code) || /^08/.test(code)) return true;
  const nested = [
    ...(Array.isArray(err.errors) ? err.errors : []),
    ...(Array.isArray(err.originalError?.errors) ? err.originalError.errors : []),
  ];
  if (nested.some((inner) => CONNECTIVITY_CODES.has(String(inner?.code ?? '')))) return true;
  if (CONNECTIVITY_ORA.has(Number(err.errorNum ?? 0))) return true;
  return CONNECTIVITY_TEXT.test(firstText(err.message) ?? '');
}

/**
 * Translates driver-level failures into PostgREST-compatible errors: a
 * recognised database error keeps its SQLSTATE (`23505`, …) and status, and
 * every other failure becomes `500 PGRST500 "Internal server error"`, as
 * PostgREST does (`C:\repo\postgrest\src\library\PostgREST\Error.hs:490-590`).
 */
export function translateDbError(
  error: unknown,
  dialect: Dialect,
  /** The exposed table the failed statement ran against, for `PGRST204`. */
  referenceTable?: string,
): AnygrestError {
  if (error instanceof AnygrestError) return error;
  const err = (error ?? {}) as DriverError;
  const rawMessage = error instanceof Error ? error.message : undefined;
  // Some drivers (Oracle) only carry the engine text in `code`.
  const code = firstText(err.code, rawMessage) ?? '';
  const message = firstText(err.message, rawMessage, code) ?? '';
  const errno = Number(err.errno ?? 0);

  // A database that is down must not look like a bad request (`PGRST000`,
  // 503; `pgErrorStatus` in `Error.hs:523-531`).
  if (isConnectionError(error)) {
    return new AnygrestError(503, 'PGRST000', 'Database connection error.');
  }

  // The engine's own SQLSTATE wins when it is reported: PostgreSQL's `code`,
  // and `mssql`'s `number` / `oracledb`'s `errorNum` (E5/E6).
  const state =
    dialect === 'mssql'
      ? mssqlSqlState(err)
      : dialect === 'oracle'
        ? oracleSqlState(err)
        : /^[0-9A-Z]{5}$/.test(code)
          ? code
          : null;
  if (state) {
    // A `RAISE sqlstate 'PGRST'` lets the routine shape the whole response
    // (`Error.hs:471-490` `ServerError "PGRST"`), e.g. `raise_sqlstate_test1`.
    if (state === 'PGRST') return pgrstRaise(message, err);
    // A column the schema cache does not know is PostgREST's `PGRST204`, not
    // the bare `42703` (`Error.hs:234,244,257`).
    if (state === '42703') {
      const unknownColumn =
        matchUnknownColumn(message, referenceTable) ??
        matchUnknownColumn(code, referenceTable) ??
        (dialect === 'oracle' ? matchOracleColumn(code) : null);
      if (unknownColumn) {
        return AnygrestError.columnNotFound(
          unknownColumn.table ?? referenceTable ?? 'unknown',
          unknownColumn.column,
        );
      }
    }
    // pg-safeupdate's refusal is the one cardinality violation PostgREST treats
    // as a client error (`Error.hs:549-553`).
    if (state === '21000' && /requires a WHERE clause/i.test(message)) {
      return new AnygrestError(400, state, 'violates cardinality constraint');
    }
    // Every other SQLSTATE PostgREST does not special-case keeps the engine's
    // own `message`/`details`/`hint` (`Error.hs:490-520`), minus the statement
    // the driver put in front of it.
    if (!sqlStateBody(state)) return engineFailure(state, err, stripStatement(message));
    return constraint(state, stripStatement(message), err);
  }

  // MySQL/MariaDB legacy `errno` values with a unique PostgREST equivalent.
  switch (errno) {
    case 1062:
    case 1586:
    case 1557:
    case 1169:
      return constraint('23505');
    case 1451:
    case 1452:
    case 1216:
    case 1217:
      return constraint('23503');
    case 1048:
      return constraint('23502');
    case 1406:
      return constraint('22001');
    case 1264:
    case 1690:
      return constraint('22003');
    case 1265:
    case 1366:
    case 1411:
      return constraint('22P02');
    case 3819:
      return constraint('23514');
    case 1044:
    case 1142:
    case 1143:
      return constraint('42501');
    default:
      break;
  }

  // A column the schema cache does not know: PostgREST answers `PGRST204`
  // before the statement runs (`Error.hs:234,244,257`). SQLite names only the
  // column, so the failed statement's table fills the gap. A driver that
  // reports the `code` of an unknown-column *table* (`ER_BAD_FIELD_ERROR`,
  // `42S22`) without naming the column keeps the generic translation.
  const unknownColumn =
    matchUnknownColumn(message, referenceTable) ??
    matchUnknownColumn(code, referenceTable);
  if (unknownColumn) {
    return AnygrestError.columnNotFound(unknownColumn.table ?? referenceTable ?? 'unknown', unknownColumn.column);
  }

  // Drivers that only carry the engine text (SQLite, MySQL, `mssql` without
  // `number`, Oracle without `errorNum`).
  const recognized = recognizeSqlState(message);
  if (recognized) return constraint(recognized);

  // Unrecognised engine failure: PostgREST answers `PGRST500` and never echoes
  // the engine text (it can carry the statement).
  return new AnygrestError(500, 'PGRST500', 'Internal server error');
}

/** The SQLSTATE a driver message implies, or `null` for an unknown failure. */
function recognizeSqlState(text: string): string | null {
  const patterns: Array<[RegExp, string]> = [
    [/SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)|UNIQUE constraint failed|duplicate key value violates unique constraint|violation of (?:UNIQUE|PRIMARY) KEY|duplicate key row|duplicate (?:entry|key)/i, '23505'],
    [/SQLITE_CONSTRAINT_FOREIGNKEY|FOREIGN KEY constraint failed|foreign key constraint|integrity constraint .* violated - (?:parent key not found|child record found)|ORA-0229[12]/i, '23503'],
    [/SQLITE_CONSTRAINT_NOTNULL|NOT NULL constraint failed|not-null constraint|null value in column|cannot insert NULL|ORA-0140[07]/i, '23502'],
    [/SQLITE_CONSTRAINT_CHECK|CHECK constraint failed|check constraint .* violated|ORA-02290/i, '23514'],
    [/SQLITE_CONSTRAINT_EXCLUSION|exclusion constraint/i, '23P01'],
    [/SQLITE_(?:CONSTRAINT|MISUSE).*datatype mismatch|invalid input syntax for type|invalid number|ORA-01722|conversion failed when converting/i, '22P02'],
    [/value too long for type|string or binary data would be truncated|data too long for column|value too large for column|ORA-12899/i, '22001'],
    [/numeric value out of range|out of range value for column|arithmetic overflow|ORA-01438/i, '22003'],
    [/permission denied|insufficient privilege|permission was denied|command denied to user|insufficient privileges|ORA-01031/i, '42501'],
    [/\b21000\b|more than one row returned by a subquery/i, '21000'],
  ];
  for (const [pattern, state] of patterns) {
    if (pattern.test(text)) return state;
  }
  return null;
}

/**
 * `table.column` for a driver "unknown column" message, or `null`. Only some
 * engines name the table (PostgreSQL always; SQLite and MySQL when the column
 * is qualified); the caller supplies the route's table when they do not.
 *
 * A driver message may carry the failed statement before the reason, usually
 * prefixed with the table it selected from (`sqlite3`:
 * ``select `nope` from `users` - SQLITE_ERROR: no such column: nope``). That
 * table is the relation PostgREST's schema cache would have named.
 */
export function matchUnknownColumn(
  text: string,
  referenceTable?: string,
): { table: string | null; column: string } | null {
  const fallback = referenceTable ?? statementTable(text);
  // SQLite reports a function call the parser could not resolve as a missing
  // column (`no such column: count(`); it is not a schema-cache miss.
  const lower = text.toLowerCase();
  let missingFunction = false;
  for (const marker of ['no such column', 'unknown column', 'invalid column name']) {
    let start = lower.indexOf(marker);
    while (start >= 0) {
      let position = start + marker.length;
      while (text[position] === ':' || text[position] === ' ') position++;
      if (text[position] === '"' || text[position] === "'" || text[position] === '`') position++;
      while (position < text.length && text[position] !== '"' &&
        text[position] !== "'" && text[position] !== '`' &&
        text[position] !== ' ' && text[position] !== '\t' &&
        text[position] !== '(') position++;
      if (text[position] === '(') {
        missingFunction = true;
        break;
      }
      start = lower.indexOf(marker, start + marker.length);
    }
    if (missingFunction) break;
  }
  if (missingFunction) return null;
  const unquote = (name: string): string => name.replace(/^([`"])(.*)\1$/, '$2');
  const fromQualified = (qualified: string): { table: string | null; column: string } => {
    const dot = qualified.lastIndexOf('.');
    return dot > 0
      ? { table: unquote(qualified.slice(0, dot)), column: unquote(qualified.slice(dot + 1)) }
      : { table: fallback, column: unquote(qualified) };
  };
  const sqlite = /no such column: (\S+)/i.exec(text);
  if (sqlite) return fromQualified(String(sqlite[1]));
  const mysql = /Unknown column '([^']+)'/i.exec(text);
  if (mysql) return fromQualified(String(mysql[1]));
  // PostgreSQL always qualifies: `column "users.nope" does not exist`.
  const postgres = /column ("[^"]+"|[^\s.]+)\.("[^"]+"|[^\s.]+) does not exist/i.exec(text);
  if (postgres) return { table: unquote(String(postgres[1])), column: unquote(String(postgres[2])) };
  const oracle = /ORA-00904: "?([^":\s]+)"?: invalid identifier/i.exec(text);
  if (oracle) return fromQualified(String(oracle[1]));
  const mssql = /Invalid column name '([^']+)'/i.exec(text);
  if (mssql) return fromQualified(String(mssql[1]));
  return null;
}

/** The relation of the failed statement quoted in a driver message, if any. */
function statementTable(text: string): string | null {
  const match = /\bfrom\s+[`"]?([A-Za-z_][\w$]*)[`"]?/i.exec(text);
  return match ? String(match[1]) : null;
}
