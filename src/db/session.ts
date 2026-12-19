/**
 * Per-request database session state: the PostgREST transaction variables
 * (`request.jwt.claims`, `role`, `request.method`, `request.path`,
 * `request.headers`, `request.cookies`, `timezone`) and the role switch.
 *
 * Every engine holds request-local state in a transaction, but only some have
 * variables that carry arbitrary JSON, and only some can switch the executing
 * role. This table is the contract implemented here (`sql/*.sql` has the
 * database-side helpers):
 *
 * | Engine        | Role switch                          | Claims storage                               | Scope |
 * | ------------- | ------------------------------------ | -------------------------------------------- | ----- |
 * | PostgreSQL    | `SET LOCAL ROLE`                     | `set_config('request.jwt.claims', $1, true)` | tx    |
 * | CockroachDB   | `SET LOCAL ROLE`                     | `set_config(…, true)`, GUC fallback          | tx    |
 * | MySQL/MariaDB | `SET ROLE` / `SET ROLE NONE` (8.0 / 10.0.5+) | `SET @jwt_claims = ?` (cleared after) | conn  |
 * | MSSQL         | `EXECUTE AS USER` / `REVERT`         | `sp_set_session_context @read_only = 1`      | conn  |
 * | Oracle        | `SET ROLE` (or proxy auth)           | `DBMS_SESSION.SET_CONTEXT` (trusted package) | sess  |
 * | Redshift      | `SET SESSION AUTHORIZATION` (super)  | temp table `anygrest_ctx`                    | sess  |
 *
 * SQLite has no variables and is therefore not supported.
 */
import type { Knex } from 'knex';
import { defineSafeProperty, dialectFamily, isCockroach, type Dialect, type DialectInfo } from './knex.js';
import { assertOracleIdentifier } from './schema.js';

/** Dialects that can hold request context (everything but SQLite). */
export const SESSION_CONTEXT_DIALECTS: readonly Dialect[] = [
  'postgres',
  'cockroachdb',
  'redshift',
  'mysql',
  'mariadb',
  'mssql',
  'oracle',
];

export function supportsSessionContext(dialect: DialectInfo): boolean {
  return dialectFamily(typeof dialect === 'string' ? dialect : dialect.dialect) !== 'sqlite';
}

/** Everything PostgREST exposes to the database for one request. */
export interface RequestContext {
  /** Claims with `role` inserted, as `request.jwt.claims` holds them. */
  claims: Record<string, unknown>;
  /** Role to impersonate; `undefined` keeps the connecting role. */
  role: string | undefined;
  method: string;
  /** Path including the query string (`/posts?select=id`). */
  path: string;
  /** Header names lowercased, values as sent. */
  headers: Record<string, string>;
  cookies: Record<string, string>;
  /** `Prefer: timezone=…`, when present. */
  timezone?: string;
  /**
   * The schema this request is served from (`db-schemas`), when it differs
   * from the one the session was built with. It becomes the first entry of
   * `search_path`, which is how PostgREST serves several schemas from one
   * instance (`ApiRequest.hs` `getSchemaName`).
   */
  schema?: string;
}

export const DEFAULT_CONTEXT_TABLE = 'anygrest_ctx';
export const DEFAULT_CONTEXT_NAMESPACE = 'anygrest';
export const DEFAULT_CONTEXT_PACKAGE = 'anygrest_ctx';

export interface ContextOptions {
  /**
   * `app.settings.*` (PostgREST `app.settings`): written on every request with
   * `set_config(…, true)` before the request's own SQL, so a routine or a
   * trigger reads them through `current_setting` (`PreQuery.hs:57`
   * `appSettingsSql`).
   */
  appSettings?: Record<string, string>;
  /**
   * Exposed schema (PostgREST `db-schemas`). On PostgreSQL it is applied as the
   * transaction-local `search_path`, exactly like PostgREST.
   */
  schema?: string;
  /** Extra schemas appended to `search_path` (PostgREST `db-extra-search-path`). */
  extraSearchPath?: string[];
  /** Temp table name on Redshift. */
  contextTable?: string;
  /** Oracle context namespace (`CREATE CONTEXT`). */
  namespace?: string;
  /** Oracle trusted package exposing the context setters. */
  package?: string;
}

/**
 * One engine's implementation. `apply` runs inside the request transaction,
 * before the handler; `reset` runs after it (in the same transaction) for the
 * engines whose state is connection- or session-scoped and must be cleared.
 */
export interface DialectSession {
  /** How the state is scoped. */
  readonly scope: 'transaction' | 'connection' | 'session';
  /**
   * A fresh tracker for one request's connection/session state. A session is
   * shared by every request the app serves concurrently, so the state of a
   * request (which keys were written, whether a role was switched) must live
   * in the tracker `withRequestContext` creates per attempt, never in fields
   * of the session object: two overlapping requests on different connections
   * would otherwise clear each other's flags and one connection would return
   * to the pool with the request's role or claims still on it.
   *
   * Omitted for transaction-scoped engines (PostgreSQL, CockroachDB), whose
   * state the transaction itself reverts.
   */
  track?(): SessionTracker;
  apply(trx: Knex.Transaction, context: RequestContext, tracker?: SessionTracker): Promise<void>;
  /**
   * PostgREST opens the request transaction `READ ONLY` when its plan mode is
   * `Read` (`MainTx.hs:183` `planTxMode`, `Hasql/Transaction/Sessions.hs:50-51`
   * `beginStmt`), so a routine that writes raises PostgreSQL's `25006`
   * instead of taking effect. Only PostgreSQL and CockroachDB have the mode.
   */
  begin?(trx: Knex.Transaction, mode: TransactionMode): Promise<void>;
  /**
   * Clears connection/session state. Only for non-transactional engines.
   * Throws when the state could not be cleared; `withRequestContext` then
   * discards the connection instead of returning it to the pool.
   */
  reset?(trx: Knex.Transaction, tracker?: SessionTracker): Promise<void>;
  /**
   * `true` when the session state is still present after `reset` returned
   * without throwing (e.g. a reset flag that a partial reset left behind).
   * `withRequestContext` then discards the connection instead of returning it
   * to the pool: an unknown session state must never serve another request.
   */
  dirty?(tracker?: SessionTracker): boolean;
  /**
   * `true` when a failed attempt may be retried in a fresh transaction on a
   * fresh connection. Only the CockroachDB settings probe is retryable: an
   * aborted transaction is retried there with the `anygrest.*` GUCs. The
   * retry never reuses the connection of an attempt whose `apply` was
   * entered.
   */
  readonly retryable?: boolean;
  /**
   * Reads the response overrides a `db-pre-request` hook wrote with `SET LOCAL`
   * (`response.headers`, `response.status`). PostgREST selects them with the
   * request (`Query/Statements.hs:55-56,117-118,164-165` and
   * `Query/SqlFragment.hs:555`), so the values leave the transaction with the
   * result. Only PostgreSQL has the GUCs. The reads must precede
   * `SET CONSTRAINTS ALL IMMEDIATE` / `COMMIT`: a failed constraint check ends
   * the transaction, and after `COMMIT` a transaction-local setting is `''`.
   */
  capture?(trx: Knex.Transaction): Promise<GucOverrides>;
}

/**
 * The `response.*` settings a pre-request hook left behind: the raw GUC text,
 * decoded by the app the way `Response.hs:242-250` `overrideStatusHeaders`
 * decodes them (`PGRST111` / `PGRST112` when malformed).
 */
export interface GucOverrides {
  headers?: string;
  status?: string;
}

/**
 * The connection/session state one request wrote on one connection. Created
 * by `withRequestContext` per attempt (`session.track()`), so concurrent
 * requests never share it. The fields are the union of what the
 * connection-scoped engines track: MySQL's user variables and role, MSSQL's
 * session-context keys and impersonation, Oracle's context keys, identifier
 * and role, Redshift's session-authorization switch.
 */
export interface SessionTracker {
  /** MySQL: `SET @…` ran; MSSQL: the `sp_set_session_context` keys written. */
  resetNeeded: boolean;
  /** MySQL/Oracle: `SET ROLE` ran. */
  roleSwitched: boolean;
  /** MSSQL: `EXECUTE AS USER` ran. */
  impersonating: boolean;
  /** MSSQL: the `sp_set_session_context` keys to clear. */
  keys: string[];
  /** Oracle: the context keys the request wrote. */
  pendingKeys: Set<string>;
  /** Oracle: `SET_IDENTIFIER` ran. */
  identifierWritten: boolean;
  /** Redshift: `SET SESSION AUTHORIZATION` ran. */
  switchRole: boolean;
}

function newTracker(): SessionTracker {
  return {
    resetNeeded: false,
    roleSwitched: false,
    impersonating: false,
    keys: [],
    pendingKeys: new Set<string>(),
    identifierWritten: false,
    switchRole: false,
  };
}

/** `Hasql.Transaction.Config.Mode`: a transaction that permits writes, or one that does not. */
export type TransactionMode = 'read' | 'write';

export function sessionFor(dialect: DialectInfo, options: ContextOptions = {}): DialectSession {
  const name = typeof dialect === 'string' ? dialect : dialect.dialect;
  switch (dialectFamily(name)) {
    case 'postgres':
      if (name === 'redshift') return new RedshiftSession(options);
      return new PostgresSession(isCockroach(dialect), options);
    case 'mysql':
      return new MysqlSession();
    case 'mssql':
      return new MssqlSession();
    case 'oracle':
      return new OracleSession(options);
    case 'sqlite':
      throw new Error('SQLite has no session variables and does not support request context');
  }
}

/**
 * Runs `work` in a transaction with the request context applied.
 *
 * The transaction is what makes the state request-local on PostgreSQL (with
 * `set_config(…, true)` and `SET LOCAL ROLE`), but the engines without custom
 * GUCs keep their values on the *connection*. Those are cleared before the
 * transaction commits/releases the connection, so a pooled connection never
 * carries the previous request's claims into the next one.
 *
 * `reset` is attempted again when the commit (or the deferred constraint
 * check) fails, and a reset that throws marks the connection `__knex__disposed`
 * instead of releasing it for reuse: a role or session variable that could not
 * be reverted must never reach another request.
 */
export async function withRequestContext<T>(
  knex: Knex,
  session: DialectSession,
  context: RequestContext,
  work: (query: Knex) => Promise<T>,
  options: {
    rollback?: boolean;
    deferredConstraints?: boolean;
    capture?: (overrides: GucOverrides) => void;
    /** The plan's `SQL.Mode`; omitted leaves the transaction writable. */
    mode?: TransactionMode;
  } = {},
): Promise<T> {
  // CockroachDB rejects custom settings until the first round trip has told the
  // session which form it accepts, and a refused statement aborts the
  // transaction, so that one failure is retried in a fresh transaction.
  const attempts = 2;
  for (let attempt = 1; ; attempt++) {
    // The work runs on a connection this request holds, so the transaction can
    // end after it has finished: a deferred constraint is checked then, and a
    // rollback discards what the work wrote (`MainTx.hs` `applySteps`, `dbBody`).
    const connection = await knex.client.acquireConnection();
    // One tracker per attempt, so the state of this request lives on this
    // connection only: two requests served concurrently on the same session
    // object must not share (or clear) each other's reset flags.
    const tracker = session.track?.();
    // A connection whose role switch or session state could not be reverted
    // must never serve another request: it is marked disposed and destroyed on
    // its next acquire instead of being handed to another request.
    let discard = false;
    let retry = false;
    // Set once `apply` was entered: from then on the connection may carry this
    // request's role/user/session state, so a retry must never run on it again.
    let applyAttempted = false;
    let applyFailed = false;
    let transaction: Knex.Transaction | undefined;
    try {
      transaction = await (knex as unknown as {
        transaction: (
          container: undefined,
          config: { connection: unknown },
        ) => Promise<Knex.Transaction>;
      }).transaction(undefined, { connection });
      if (session.begin && options.mode !== undefined) await session.begin(transaction, options.mode);
      applyAttempted = true;
      try {
        await session.apply(transaction, context, tracker);
      } catch (error) {
        applyFailed = true;
        throw error;
      }
      const result = await work(transaction);
      // The `response.*` GUCs only exist until the transaction ends, so they
      // are read before the reset/commit below. PostgREST reads them with the
      // request; a read that fails on an engine that does not support them must
      // not turn the request into an error, so a failure is no overrides.
      if (session.capture && options.capture) {
        const overrides = await session.capture(transaction).catch((error: unknown) => {
          if (isUnknownSettingError(error)) return {};
          throw error;
        });
        options.capture(overrides);
      }
      // Connection-scoped engines: clear before the connection is released. A
      // reset that did not succeed leaves the request's role or state on the
      // connection, so the connection is discarded rather than reused.
      if (session.reset) {
        if (!(await revert(session, transaction, tracker))) discard = true;
        // A reset that ran part-way (e.g. a role that could not be reverted)
        // leaves the session state unknown; once no reset flag is left there is
        // nothing further to try, so the connection is dropped.
        else if (session.dirty?.(tracker)) discard = true;
      }
      // A deferred constraint is checked when the transaction ends, which is
      // what `COMMIT AND CHAIN` does in PostgREST (`Hasql.Transaction.Sessions`,
      // `MainTx.hs`). Checking it first leaves the request's abort to the failed
      // commit; a driver that ends the transaction with a plain `COMMIT` does
      // not raise the check there, so it has to be asked for (`Main.hs`).
      if (options.deferredConstraints) await transaction.raw('SET CONSTRAINTS ALL IMMEDIATE');
      // `db-tx-rollback-all`: the work happened, but nothing is kept.
      if (options.rollback === true) await transaction.rollback();
      else await transaction.commit();
      return result;
    } catch (error) {
      // The reset is repeated on the error path (a commit that failed may have
      // ended the transaction); it is skipped only when the reset already ran
      // and failed, since it must not be attempted twice on one request.
      if (session.reset && transaction && !discard) {
        if (!(await revert(session, transaction, tracker))) discard = true;
        else if (session.dirty?.(tracker)) discard = true;
      }
      if (transaction && !transaction.isCompleted()) await transaction.rollback().catch(() => undefined);
      // A connection whose `apply` itself failed may carry a role switch or
      // session state the server applied before the error reached the driver
      // (a lost reply, a partial `SET ROLE`), and the reset statements may
      // have been rejected by the now-aborted transaction. For the engines
      // whose state lives on the connection or session, the reset's success
      // therefore proves nothing here: the connection is discarded rather than
      // trusted to another request. (Transaction-scoped engines roll the state
      // back with the transaction.)
      if (applyFailed && session.reset && !discard) discard = true;
      // The retry is for an attempt that failed on an aborted transaction (the
      // CockroachDB settings probe). It always gets a fresh connection: when
      // `apply` was entered the connection may carry this request's
      // role/user/session state (a role switch that half-applied, or a reset
      // that could not run because the transaction was aborted), so the
      // attempt is disposed rather than reused. A connection that `apply` was
      // never reached on is clean and is released normally.
      if (session.retryable && attempt < attempts && isAbortedTransaction(error)) {
        // A connection whose state the failed attempt may have touched is
        // disposed before the next attempt, which then acquires a fresh one.
        if (session.reset || applyAttempted) discard = true;
        retry = true;
      }
      if (!retry) throw error;
    } finally {
      if (discard) await discardConnection(knex, connection);
      else await knex.client.releaseConnection(connection as never);
    }
    if (retry) continue;
  }
}

/**
 * Clears connection/session-scoped state. `true` when the state is gone (or
 * there was nothing to clear); `false` when the reset threw, so the caller
 * must discard the connection instead of returning it to the pool.
 */
async function revert(
  session: DialectSession,
  transaction: Knex.Transaction,
  tracker?: SessionTracker,
): Promise<boolean> {
  if (!session.reset) return true;
  try {
    await session.reset(transaction, tracker);
    return true;
  } catch {
    return false;
  }
}

/**
 * Marks a connection whose session state could not be reverted (or whose
 * previous attempt left state behind) as unusable and returns it to the pool.
 *
 * The pool destroys a marked connection instead of handing it to another
 * request:
 * - a Knex pool (`KnexPool`/tarn) runs its `validate` on the release and
 *   destroys the connection then, and `guardDisposedConnections` makes a
 *   tarn-backed pool reject the mark as well;
 * - a native driver pool adapted by Knex (`wrapNativePool`, e.g. the `pg`
 *   pool used for CockroachDB) has no `validate` hook, but its `release`
 *   checks `__knex__disposed` and destroys the connection (`release(true)`).
 */
async function discardConnection(knex: Knex, connection: unknown): Promise<void> {
  const client = knex.client as unknown as {
    releaseConnection?: (connection: never) => Promise<unknown> | unknown;
    pool?: DisposablePool;
  };
  const pool = client.pool;
  if (pool) guardDisposedConnections(pool);
  if (connection && typeof connection === 'object') {
    (connection as { __knex__disposed?: unknown }).__knex__disposed = true;
  }
  await (client.releaseConnection?.(connection as never) ?? Promise.resolve());
}

/** The parts of the Knex/tarn pool this module touches. */
interface DisposablePool {
  validate?: (connection: unknown) => boolean;
  __anygrestDisposedValidation?: boolean;
}

/**
 * Makes the pool's `validate` reject connections marked `__knex__disposed`, so
 * they are destroyed instead of handed to another request. Idempotent.
 * Knex pools destroy a marked connection in their own `validate` (and native
 * driver pools in `release`), so this is a defence in depth for pools that do
 * not.
 */
export function guardDisposedConnections(pool: DisposablePool): void {
  if (pool.__anygrestDisposedValidation || typeof pool.validate !== 'function') return;
  const validate = pool.validate.bind(pool);
  pool.validate = (connection: unknown) =>
    !(connection as { __knex__disposed?: unknown } | undefined)?.__knex__disposed && validate(connection);
  pool.__anygrestDisposedValidation = true;
}

/** True when the statement ran inside an already-aborted transaction. */
function isAbortedTransaction(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  return code === '25P02' || /current transaction is aborted/i.test(String((error as Error)?.message ?? ''));
}

// ---------------------------------------------------------------------------
// PostgreSQL (and CockroachDB, Redshift)
// ---------------------------------------------------------------------------

/** Prefix for custom GUCs, used when `request.*` settings are rejected. */
const GUC_FALLBACK_PREFIX = 'anygrest.';

const GUC_SUFFIXES: Record<string, string> = {
  'request.jwt.claims': 'jwt_claims',
  'request.method': 'request_method',
  'request.path': 'request_path',
  'request.headers': 'request_headers',
  'request.cookies': 'request_cookies',
};

/**
 * PostgreSQL gets full PostgREST behaviour: one `select set_config(…, true)`
 * (transaction-local, so settings become `''` after commit, exactly like
 * PostgREST) followed by `SET LOCAL ROLE`. On CockroachDB, custom settings may
 * be rejected; the same values are then stored as `anygrest.*` GUCs.
 */
export class PostgresSession implements DialectSession {
  readonly scope = 'transaction';
  /**
   * CockroachDB rejects custom settings until the first round trip told the
   * session which form it accepts; that refusal aborts the transaction and is
   * retried with the `anygrest.*` GUCs in a fresh transaction.
   */
  readonly retryable: boolean;
  /** `null` until the first attempt tells us which form the server accepts. */
  private customGuc: boolean | null = null;

  constructor(
    private readonly alternate: boolean,
    private readonly options: ContextOptions = {},
  ) {
    this.retryable = alternate;
  }

  /**
   * `BEGIN … READ ONLY` (`Hasql/Transaction/Sessions.hs:50-51` `beginStmt`):
   * the driver has already opened the transaction, so its mode is set on it.
   * Either engine rejects a write from it with `25006`.
   */
  async begin(trx: Knex.Transaction, mode: TransactionMode): Promise<void> {
    if (mode === 'write') return;
    await trx.raw('set transaction read only');
  }

  async apply(trx: Knex.Transaction, context: RequestContext): Promise<void> {
    await this.setConfig(trx, context);
    if (context.role) {
      const role = quotePostgres(context.role);
      // Transaction-local, reverted on commit/rollback like PostgREST.
      await trx.raw(`set local role ${role}`);
    }
  }

  /**
   * `current_setting('response.headers'/'response.status', true)`: a setting
   * the request never wrote is `NULL`, and one it wrote is the text.
   */
  async capture(trx: Knex.Transaction): Promise<GucOverrides> {
    const raw = (await trx.raw(
      "select current_setting('response.headers', true) as headers, current_setting('response.status', true) as status",
    )) as unknown;
    return readGucRow(raw);
  }

  /**
   * The complete variable bundle in a single round trip, in PostgREST's order
   * (`search_path`, claims, method, path, headers, cookies, timezone). The role
   * is applied separately with `SET LOCAL ROLE`.
   */
  private async setConfig(trx: Knex.Transaction, context: RequestContext): Promise<void> {
    const values: Array<[string, string]> = [
      // `db-schemas`: the request's own schema leads `search_path`, so the
      // same instance serves every exposed schema (`ApiRequest.hs`
      // `getSchemaName`). Set even without `options.schema` when a request
      // named one, which is the multi-schema case.
      ...((this.options.schema ?? context.schema)
        ? ([['search_path', searchPath(this.options, context.schema)]] as Array<[string, string]>)
        : []),
      // `role` is applied with `SET LOCAL ROLE` (see `apply`), not as a GUC:
      // `set_config('role', …)` writes the *session* role attribute for the
      // transaction but does NOT impersonate the role, so RLS and privilege
      // checks keep running as the login. PostgREST does the same.
      ['request.jwt.claims', stringifyJson(context.claims)],
      ['request.method', context.method],
      ['request.path', context.path],
      ['request.headers', stringifyJson(lowercaseKeys(context.headers))],
      ['request.cookies', stringifyJson(context.cookies)],
      ...(context.timezone ? ([['timezone', context.timezone]] as Array<[string, string]>) : []),
      // `app.settings.*` (`PreQuery.hs:57` `appSettingsSql`): the instance's own
      // settings, written on every request so a routine can read them with
      // `current_setting('app.settings.…')`.
      ...Object.entries(this.options.appSettings ?? {}),
    ];

    const custom = this.customGuc === true;
    const calls = values.map(() => 'set_config(?, ?, true)').join(', ');
    const bindings = values.flatMap(([name, value]) => [custom ? customGucName(name) : name, value]);

    try {
      await trx.raw(`select ${calls}`, bindings);
      this.customGuc ??= false;
    } catch (error) {
      if (this.customGuc !== null || !isUnknownSettingError(error)) throw error;
      this.customGuc = true;
      await this.setConfig(trx, context);
    }
  }
}

/** PostgREST's `search_path` setting: `"schema", extra...`. */
function searchPath(options: ContextOptions, requested?: string): string {
  const schemas = [requested ?? options.schema ?? 'public', ...(options.extraSearchPath ?? [])];
  return schemas.map((schema) => quotePostgres(schema)).join(', ');
}

/**
 * The first row of a driver result, whatever shape the driver returns it in
 * (`pg` gives `{ rows }`, `mysql2` `[rows, fields]`, SQL Server a recordset).
 * A setting of `''` is one the transaction reverted, which reads as unset.
 */
function readGucRow(result: unknown): GucOverrides {
  const list = Array.isArray(result) ? result[0] : (result as { rows?: unknown })?.rows;
  const row = Array.isArray(list) ? list[0] : undefined;
  if (!row || typeof row !== 'object') return {};
  const { headers, status } = row as { headers?: unknown; status?: unknown };
  const out: GucOverrides = {};
  if (typeof headers === 'string' && headers !== '') out.headers = headers;
  if (typeof status === 'string' && status !== '') out.status = status;
  return out;
}

function customGucName(name: string): string {
  const suffix = GUC_SUFFIXES[name];
  return suffix ? GUC_FALLBACK_PREFIX + suffix : name;
}

function isUnknownSettingError(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  const message = String((error as { message?: unknown })?.message ?? '');
  return (
    code === '22023' ||
    code === '42704' ||
    /invalid configuration parameter|unrecognized configuration parameter|unsupported setting|unknown setting|invalid.*parameter/i.test(
      message,
    )
  );
}

/**
 * Redshift accepts session variables through temporary tables only.
 * `sql/redshift.sql` documents the read side.
 *
 * `SET SESSION AUTHORIZATION` changes the session user for the rest of the
 * session, and Redshift does not guarantee it rolls back with the transaction,
 * so `reset` restores the original session user with `RESET SESSION
 * AUTHORIZATION` before the connection returns to the pool.
 */
export class RedshiftSession implements DialectSession {
  readonly scope = 'session';

  constructor(private readonly options: ContextOptions = {}) {}

  track(): SessionTracker {
    return newTracker();
  }

  async reset(trx: Knex.Transaction, tracker?: SessionTracker): Promise<void> {
    if (!tracker?.switchRole) return;
    // Kept set on failure so the error path retries the reset after the
    // failed commit; cleared once the statement ran.
    await trx.raw('RESET SESSION AUTHORIZATION');
    tracker.switchRole = false;
  }

  dirty(tracker?: SessionTracker): boolean {
    return tracker?.switchRole === true;
  }

  async apply(trx: Knex.Transaction, context: RequestContext, tracker?: SessionTracker): Promise<void> {
    // The name is quoted as one identifier, so a configured table name is never
    // SQL text of its own.
    const table = quotePostgres(this.options.contextTable ?? DEFAULT_CONTEXT_TABLE);
    await trx.raw(`CREATE TEMP TABLE IF NOT EXISTS ${table} (key VARCHAR(64) PRIMARY KEY, value VARCHAR(65535))`);
    const entries: Array<[string, string]> = [
      ['jwt_claims', stringifyJson(context.claims)],
      ['request_method', context.method],
      ['request_path', context.path],
      ['request_headers', stringifyJson(lowercaseKeys(context.headers))],
      ['request_cookies', stringifyJson(context.cookies)],
      ...(context.timezone ? ([['timezone', context.timezone]] as Array<[string, string]>) : []),
    ];
    await trx.raw(`DELETE FROM ${table}`);
    for (const [key, value] of entries) {
      await trx.raw(`INSERT INTO ${table} (key, value) VALUES (?, ?)`, [key, value]);
    }
    if (context.role) {
      // Requires a superuser; otherwise grant roles through GRANT instead.
      assertPlainIdentifier(context.role, 'Redshift role');
      // Marked before the statement runs: a `SET SESSION AUTHORIZATION` that
      // fails (or whose reply is lost) may still have switched the session
      // user, so the reset must try `RESET SESSION AUTHORIZATION` and, if that
      // fails too, the connection is discarded.
      if (tracker) tracker.switchRole = true;
      await trx.raw(`SET SESSION AUTHORIZATION ${quotePostgres(context.role)}`);
    }
  }
}

function quotePostgres(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// MySQL / MariaDB
// ---------------------------------------------------------------------------

/**
 * MySQL has no custom GUCs, but connection-scoped user variables
 * (`SET @jwt_claims = ?`) are available everywhere. Connections return to the
 * pool, so `reset` clears them and returns the session to its default roles.
 *
 * MySQL 8.0+ / MariaDB 10.0.5+ roles are switched with `SET ROLE <role>`: a
 * role is created with `CREATE ROLE`, granted to the login (`GRANT <role> TO
 * <login>`) and then enabled for the session, which turns its grants on. `SET
 * ROLE` names a bare role, never a `user@host` account, and works with
 * backquoted names (`'web_user'` created by `CREATE ROLE` is the role
 * `web_user`). The login should hold no direct table grants: in MySQL those
 * always apply, so only a role-less login is isolated by `SET ROLE`.
 *
 * The claims come first: `SET ROLE` does not clear user variables, and the
 * order keeps `@jwt_claims` visible to the role's `anygrest_claim` helper. The
 * reset uses `SET ROLE NONE` (both MySQL 8.0 and MariaDB 11.4 accept it;
 * `SET ROLE DEFAULT` is a MySQL-only spelling kept as a fallback if `NONE` is
 * rejected), so a pooled connection never keeps the previous request's role.
 */
export class MysqlSession implements DialectSession {
  readonly scope = 'connection';

  track(): SessionTracker {
    return newTracker();
  }

  async apply(trx: Knex.Transaction, context: RequestContext, tracker?: SessionTracker): Promise<void> {
    // Marked before the variables are written: a statement that fails may have
    // taken effect on the server (or its reply may be lost), so the reset must
    // run and, if it cannot clear everything, the connection is discarded.
    if (tracker) tracker.resetNeeded = true;
    await trx.raw(
      'SET @jwt_claims = ?, @request_method = ?, @request_path = ?, @request_headers = ?, @request_cookies = ?',
      [
        stringifyJson(context.claims),
        context.method,
        context.path,
        stringifyJson(lowercaseKeys(context.headers)),
        stringifyJson(context.cookies),
      ],
    );
    if (context.role !== undefined) {
      assertPlainIdentifier(context.role, 'MySQL role');
      // Marked before the statement runs: a failed or half-applied `SET ROLE`
      // (driver error after the server applied it) still leaves the session
      // role unknown, so the reset must issue `SET ROLE NONE` before the
      // connection can return to the pool.
      if (tracker) tracker.roleSwitched = true;
      await trx.raw(`SET ROLE ${quoteMysql(context.role)}`);
    }
  }

  dirty(tracker?: SessionTracker): boolean {
    return tracker?.resetNeeded === true || tracker?.roleSwitched === true;
  }

  async reset(trx: Knex.Transaction, tracker?: SessionTracker): Promise<void> {
    if (!tracker || (!tracker.resetNeeded && !tracker.roleSwitched)) return;
    const errors: unknown[] = [];
    if (tracker.roleSwitched) {
      try {
        await resetMysqlRole(trx);
        // Cleared only once the role reset ran: a failure keeps the flag so
        // the error path retries and, if that also fails, the connection is
        // discarded. With both `SET ROLE NONE` and `SET ROLE DEFAULT` refused
        // the session role is unknown, which is as unsafe as a switched one.
        tracker.roleSwitched = false;
      } catch (error) {
        errors.push(error);
      }
    }
    if (tracker.resetNeeded) {
      try {
        await trx.raw(
          'SET @jwt_claims = NULL, @request_method = NULL, @request_path = NULL, @request_headers = NULL, @request_cookies = NULL',
        );
        tracker.resetNeeded = false;
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }
}

/** Returns the connection to its default roles (`SET ROLE DEFAULT` is the MySQL-only spelling of `NONE`). */
async function resetMysqlRole(trx: Knex.Transaction): Promise<void> {
  await trx.raw('SET ROLE NONE').catch(() => trx.raw('SET ROLE DEFAULT'));
}

function quoteMysql(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

// ---------------------------------------------------------------------------
// MSSQL
// ---------------------------------------------------------------------------

/**
 * `sp_set_session_context` stores a value on the connection, so `reset` clears
 * every key it wrote before the connection returns to the pool (followed by
 * `sp_reset_connection`, which also clears keys a stored procedure may have
 * set). The keys are deliberately *not* marked `@read_only = 1`: SQL Server
 * locks a read-only key for the rest of the connection, so a pooled connection
 * could never serve a second request. `EXECUTE AS USER` impersonates a database
 * user and is undone by `REVERT` (also done by the transaction's rollback).
 */
export class MssqlSession implements DialectSession {
  readonly scope = 'connection';

  track(): SessionTracker {
    return newTracker();
  }

  async apply(trx: Knex.Transaction, context: RequestContext, tracker?: SessionTracker): Promise<void> {
    const values: Array<[string, string]> = [
      ['jwt_claims', stringifyJson(context.claims)],
      ['request_method', context.method],
      ['request_path', context.path],
      ['request_headers', stringifyJson(lowercaseKeys(context.headers))],
      ['request_cookies', stringifyJson(context.cookies)],
    ];
    if (tracker) tracker.keys = values.map(([key]) => key);
    for (const [key, value] of values) {
      await trx.raw('EXEC sp_set_session_context @key = ?, @value = ?', [key, value]);
    }
    if (context.role) {
      assertPlainIdentifier(context.role, 'MSSQL user');
      // Marked before the statement runs: an `EXECUTE AS USER` that fails (or
      // whose reply is lost) may still have started impersonating, so the
      // reset must issue `REVERT` and, if that fails too, the connection is
      // discarded instead of returning an impersonated one to the pool.
      if (tracker) tracker.impersonating = true;
      await trx.raw(`EXECUTE AS USER = ${quoteMssqlString(context.role)}`);
    }
  }

  dirty(tracker?: SessionTracker): boolean {
    return tracker?.impersonating === true || (tracker?.keys.length ?? 0) > 0;
  }

  /**
   * `REVERT` is attempted whenever impersonation was started (also when the
   * `IF ORIGINAL_LOGIN() <> USER_NAME()` guard would skip it) and a failure is
   * thrown rather than swallowed: `withRequestContext` then discards the
   * connection instead of returning an impersonated one to the pool.
   */
  async reset(trx: Knex.Transaction, tracker?: SessionTracker): Promise<void> {
    if (!tracker) return;
    const errors: unknown[] = [];
    if (tracker.impersonating) {
      try {
        await trx.raw('IF ORIGINAL_LOGIN() <> USER_NAME() REVERT');
        // Cleared only once the REVERT ran: a failure keeps the flag so the
        // error path retries and, if that also fails, discards the connection.
        tracker.impersonating = false;
      } catch (error) {
        errors.push(error);
      }
    }
    const keys = [...tracker.keys];
    for (const key of keys) {
      try {
        await trx.raw('EXEC sp_set_session_context @key = ?, @value = NULL', [key]);
        // Each key leaves the list only once its clear ran: a failure keeps
        // it so the error path retries and, if that also fails, `dirty()`
        // discards the connection.
        tracker.keys = tracker.keys.filter((pending) => pending !== key);
      } catch (error) {
        errors.push(error);
      }
    }
    // No `sp_reset_connection`: it aborts the open transaction, so the request's
    // own writes would be rolled back before anygrest commits them. The session
    // context keys and the impersonation are cleared above, which is what leaks
    // across pooled requests.
    if (errors.length > 0) throw errors[0];
  }
}

function quoteMssqlString(value: string): string {
  return `N'${value.replace(/'/g, "''")}'`;
}

// ---------------------------------------------------------------------------
// Oracle
// ---------------------------------------------------------------------------

/**
 * Oracle keeps application context in a namespace created with
 * `CREATE CONTEXT anygrest USING anygrest_ctx ACCESSED GLOBALLY`; the trusted
 * package (`sql/oracle.sql`, created in the target PDB) is the only code
 * allowed to write it. The package's `clear_namespace` clears all of it
 * (`CLEAR_ALL_CONTEXT`, or `CLEAR_CONTEXT` per key before 12c).
 * Values are read with `SYS_CONTEXT('anygrest', 'jwt_claims')`. Without the
 * package, `CLIENT_IDENTIFIER` (`SYS_CONTEXT('USERENV',
 * 'CLIENT_IDENTIFIER')`) carries the claims.
 */
export class OracleSession implements DialectSession {
  readonly scope = 'session';
  /** `false` once the database reported the package as missing. */
  private hasPackage = true;
  // Session state this request wrote that only `reset` clears is tracked per
  // request on the tracker (see `SessionTracker`): the context keys
  // (`clear_namespace`), the fallback identifier (`CLEAR_IDENTIFIER`) and the
  // role (`SET ROLE NONE`). Each leaks across pooled requests if left behind,
  // so `reset` attempts each pending kind and only clears its tracking once
  // the paired statement succeeded — a failure keeps it so the error path
  // retries and, if that also fails, `withRequestContext` discards the
  // connection.

  constructor(private readonly options: ContextOptions = {}) {
    // `ALTER SESSION SET CURRENT_SCHEMA`, the context package call and the
    // catalog reads take no bind placeholder for an identifier: the configured
    // names are written into SQL unquoted, so a value that is not a plain
    // identifier fails the start instead of reaching the database as SQL.
    if (options.schema) assertOracleIdentifier(options.schema, 'schema');
    if (options.namespace) assertOracleIdentifier(options.namespace, 'namespace');
    if (options.package) assertOracleIdentifier(options.package, 'package');
  }

  track(): SessionTracker {
    return newTracker();
  }

  async apply(trx: Knex.Transaction, context: RequestContext, tracker?: SessionTracker): Promise<void> {
    const namespace = this.options.namespace ?? DEFAULT_CONTEXT_NAMESPACE;
    const pkg = this.options.package ?? DEFAULT_CONTEXT_PACKAGE;

    // The `search_path` equivalent first: `SET ROLE` resets the session's
    // schema as well as the context, so both must follow it (the context is set
    // below).
    await this.applyRole(trx, context.role, tracker);

    // Unqualified queries then resolve against the exposed schema, which the
    // login does not own. This runs once per request because `SET ROLE` resets
    // both the session's schema and the context, and a pooled connection may
    // carry the previous request's state.
    if (this.options.schema) {
      assertOracleIdentifier(this.options.schema, 'schema');
      await trx.raw(`ALTER SESSION SET CURRENT_SCHEMA = ${this.options.schema.toUpperCase()}`);
    }

    if (this.hasPackage) {
      try {
        const entries: Array<[string, string]> = [
          ['jwt_claims', stringifyJson(context.claims)],
          ['request_method', context.method],
          ['request_path', context.path],
          ['request_headers', stringifyJson(lowercaseKeys(context.headers))],
          ['request_cookies', stringifyJson(context.cookies)],
        ];
        for (const [key, value] of entries) {
          // Recorded before the statement can fail: a `set_value` that landed
          // leaves the claims in the session even when a later one throws (or
          // the transaction aborts right after), so `reset` has to clear them.
          tracker?.pendingKeys.add(key);
          await trx.raw(`BEGIN ${pkg}.set_value(?, ?, ?); END;`, [namespace, key, value]);
        }
        return;
      } catch (error) {
        if (!/ORA-06550|ORA-04063|ORA-00904|PL\/SQL/i.test(String((error as Error)?.message ?? ''))) throw error;
        // The package is missing or the old one, without `clear_namespace`:
        // writes failed, but `reset` still has to try clearing whatever
        // landed and must not assume there is nothing to clear.
        this.hasPackage = false;
      }
    }

    // Fallback: the identifier is the only writable session slot by default.
    // Its 64-byte limit rejects a Supabase-shaped claim set (`iss`, `iat`, ...)
    // with ORA-28264; the request still runs, just without SQL-visible claims.
    if (tracker) tracker.identifierWritten = true;
    await trx.raw('BEGIN DBMS_SESSION.SET_IDENTIFIER(?); END;', [stringifyJson(context.claims)]).catch((error: unknown) => {
      if (!/ORA-28264/.test(String((error as Error)?.message ?? ''))) throw error;
      return undefined;
    });
  }

  dirty(tracker?: SessionTracker): boolean {
    return tracker?.roleSwitched === true || (tracker?.pendingKeys.size ?? 0) > 0 || tracker?.identifierWritten === true;
  }

  /**
   * Clears the context keys, the identifier and the role this request wrote.
   * All are session-scoped: they stay readable through `SYS_CONTEXT` — by the
   * next request's VPD policy — or active until they are cleared, so a reset
   * that fails is thrown, not swallowed, and `withRequestContext` discards the
   * connection instead of returning it to the pool.
   */
  async reset(trx: Knex.Transaction, tracker?: SessionTracker): Promise<void> {
    if (!tracker) return;
    const namespace = this.options.namespace ?? DEFAULT_CONTEXT_NAMESPACE;
    const pkg = this.options.package ?? DEFAULT_CONTEXT_PACKAGE;
    const errors: unknown[] = [];
    const keys = [...tracker.pendingKeys];
    if (keys.length > 0) {
      try {
        // The package clears the whole namespace: `CLEAR_CONTEXT(ns, NULL)` in
        // Oracle only clears the *default* attribute, which anygrest never
        // writes. If the installed package lacks the procedure (ORA-06550: the
        // procedure is not declared), each key the request wrote is cleared
        // directly: the context was created `USING <pkg>`, so the package owner
        // may clear it.
        await trx.raw(`BEGIN ${pkg}.clear_namespace(?); END;`, [namespace]).catch(async (error: unknown) => {
          if (!/ORA-06550|PLS-00302/i.test(String((error as Error)?.message ?? ''))) throw error;
          for (const key of keys) {
            await trx.raw('BEGIN DBMS_SESSION.CLEAR_CONTEXT(?, ?, NULL); END;', [namespace, key]);
          }
        });
        // Cleared only once the context was: a failure keeps the keys so the
        // error path retries and, if that also fails, discards the connection.
        for (const key of keys) tracker.pendingKeys.delete(key);
      } catch (error) {
        errors.push(error);
      }
    }
    if (tracker.identifierWritten) {
      try {
        await trx.raw('BEGIN DBMS_SESSION.CLEAR_IDENTIFIER(); END;');
        tracker.identifierWritten = false;
      } catch (error) {
        errors.push(error);
      }
    }
    if (tracker.roleSwitched) {
      try {
        await trx.raw('SET ROLE NONE');
        tracker.roleSwitched = false;
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }

  private async applyRole(trx: Knex.Transaction, role: string | undefined, tracker?: SessionTracker): Promise<void> {
    if (!role) return;
    assertPlainIdentifier(role, 'Oracle role');
    // Marked before the statement runs: a `SET ROLE` that fails (or whose
    // reply is lost) may still have enabled the role, so `reset` must issue
    // `SET ROLE NONE` before the session can return to the pool.
    if (tracker) tracker.roleSwitched = true;
    // Oracle matches role names case-insensitively in `SET ROLE`, but a quoted
    // identifier matches a *role* named literally in lower case, which no
    // Oracle role is. The identifier is unquoted (validated above), so the
    // role name is resolved case-insensitively.
    await trx.raw(`SET ROLE ${role.toUpperCase()}`);
  }
}

function quoteOracle(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function assertPlainIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z_$][\w$]*$/.test(value)) throw new Error(`invalid ${label} name '${value}'`);
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function lowercaseKeys(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) defineSafeProperty(out, key.toLowerCase(), value);
  return out;
}

/** Reads `Cookie:` headers into a plain object, as PostgREST does. */
export function parseCookies(headers: Record<string, string>): Record<string, string> {
  const cookieHeader = headers.cookie;
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    try {
      defineSafeProperty(cookies, name, decodeURIComponent(part.slice(index + 1).trim()));
    } catch {
      defineSafeProperty(cookies, name, part.slice(index + 1).trim());
    }
  }
  return cookies;
}
