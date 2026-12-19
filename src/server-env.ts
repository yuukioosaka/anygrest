/**
 * Environment parsing for the `anygrest` launcher (`src/server.ts`).
 *
 * The launcher is a module with top-level side effects (it connects, seeds and
 * listens), so the parsing lives here: pure functions over the raw env strings
 * that the launcher — and the tests — can call without starting a server.
 *
 * Every value is parsed strictly. A malformed setting fails the start with a
 * `RangeError` that names the variable and shows the offending value, rather
 * than being coerced into something that looks plausible: `Number('abc')` is
 * `NaN` (which would silently disable a limit), `Number('')` is `0`, and
 * `Number('1e3')` is `1000` — none of those is what an operator meant to type.
 */

/**
 * How a setting is spelled in the environment when it is off. `ANYGREST_DEBUG`
 * follows the `true`/`false` string booleans of the other `ANYGREST_*`/`PGRST_*`
 * flags (`ANYGREST_DEBUG=true` in `examples/postgrest-spec/server.ts`); a bare
 * `1`/`0` is accepted too, the way shell scripts and container envs write them.
 */
export type EnvBoolean = boolean;

/** The canonical decimal form of a non-negative integer: digits only, no sign, no exponent, no `.` */
const DECIMAL_INTEGER = /^\d+$/;

function describe(value: string): string {
  return JSON.stringify(value);
}

/**
 * A port number from `PORT`: an integer from `1` to `65535` (`0` would bind an
 * ephemeral port the banner could not advertise; `65536` is not a port).
 * Unset keeps `fallback`. Whitespace around the digits is tolerated.
 */
export function parsePort(raw: string | undefined, fallback = 3000): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!DECIMAL_INTEGER.test(trimmed)) {
    throw new RangeError(`anygrest: PORT must be an integer from 1 to 65535 (got ${describe(raw)})`);
  }
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`anygrest: PORT must be an integer from 1 to 65535 (got ${describe(raw)})`);
  }
  return port;
}

/**
 * `ANYGREST_DEBUG`: turns on the `debug` option (`false` by default).
 *
 * With `debug` on, `createAnygrest` writes to stderr the SQL a transaction
 * issued together with its bound values, and logs unexpected failures in full.
 * Bound values are the request's data — JWT-derived claims, row values, PII —
 * so the launcher must not turn it on for the operator: it is opt-in per run.
 *
 * Accepted: unset/empty → `false`; `true`/`false`, `1`/`0` (case-insensitive,
 * whitespace trimmed). Anything else is a typo that fails the start instead of
 * being read as `false` (or worse, truthy).
 */
export function parseDebug(raw: string | undefined): EnvBoolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'false' || value === '0') return false;
  if (value === 'true' || value === '1') return true;
  throw new RangeError(`anygrest: ANYGREST_DEBUG must be true/false or 1/0 (got ${describe(raw)})`);
}

/**
 * `MAX_BODY_BYTES`: the launcher's `maxBodyBytes` (the request body size limit,
 * an anygrest extension). Unset keeps the `createAnygrest` default (10 MiB).
 *
 * Accepted: a positive safe integer in plain decimal — digits only, no sign,
 * no `.`, no exponent — or the literal `Infinity` to lift the limit, the same
 * spelling `maxBodyBytes: Infinity` uses in code. `0` is refused: in code it
 * means unlimited, and an env var that reads `0` is far more likely to be a
 * missing count or an unset template than a deliberate "no limit"; write
 * `Infinity` for that. Negative, NaN, fractional (`1.5`), exponential (`1e3`)
 * and non-numeric values all throw.
 */
export function parseMaxBodyBytes(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  const invalid = (): RangeError =>
    new RangeError(
      `anygrest: MAX_BODY_BYTES must be a positive integer number of bytes, or Infinity to lift the limit (got ${describe(raw)})`,
    );
  if (!DECIMAL_INTEGER.test(value)) throw invalid();
  const bytes = Number(value);
  // `0` is "unlimited" in code, never what an env var means; a value past
  // `Number.MAX_SAFE_INTEGER` would silently round to a different limit.
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw invalid();
  return bytes;
}

/**
 * `MAX_ROWS`: the launcher's `maxRows` (`db-max-rows`). Unset keeps the
 * launcher's long-standing default of 1000. Accepted: a non-negative safe
 * integer in plain decimal (`0` caps every read at zero rows, which is a
 * deliberate PostgREST setting). Negative, fractional and non-numeric values
 * throw.
 */
export function parseMaxRows(raw: string | undefined, fallback = 1000): number {
  if (raw === undefined) return fallback;
  const value = raw.trim();
  const invalid = (): RangeError =>
    new RangeError(`anygrest: MAX_ROWS must be a non-negative integer (got ${describe(raw)})`);
  if (!DECIMAL_INTEGER.test(value)) throw invalid();
  const rows = Number(value);
  if (!Number.isSafeInteger(rows)) throw invalid();
  return rows;
}
