/**
 * Request logging: one Apache common-log line per response, the way PostgREST
 * writes it (`PostgREST.Logger` `ResponseObs` -> `Logger/Apache.hs`).
 *
 * The access log is an Apache common-log line (not JSON, which v13 emitted),
 * and the `log-level` setting decides which responses are logged at all
 * (`Logger.hs` `shouldLogResponse`):
 *
 * | `log-level` | access log                                              |
 * | ----------- | ------------------------------------------------------- |
 * | `crit`      | nothing                                                 |
 * | `error`     | `5xx` only                                              |
 * | `warn`      | `4xx` and `5xx`                                         |
 * | `info`      | every response                                          |
 * | `debug`     | every response                                          |
 *
 * The line is
 *
 * ```text
 * 127.0.0.1 - postgrest_test_anonymous [05/Dec/2026:18:06:05 +0900] "GET /projects?select=id HTTP/1.1" 200 26 "" "curl/8.0"
 * ```
 *
 * — client address, `-`, the role the request ran as (`-` outside a
 * transaction), the time in `%d/%b/%Y:%T %z`, the method, the raw path with its
 * query string, the HTTP version, the status, the body length (`-` when the
 * response carried none), the `Referer` and the `User-Agent`.
 *
 * The logger is passed in (`AnygrestOptions.logger`), never global, so a host
 * can send the lines elsewhere and a test can collect them.
 */

/** PostgREST `LogLevel` (`Config.hs:138`), ordered as `LogCrit < … < LogDebug`. */
export type LogLevel = 'crit' | 'error' | 'warn' | 'info' | 'debug';

/**
 * The log level PostgREST reads from `log-level`, defaulting to `error`
 * (`Config.hs:433-443`). Any other value is that default.
 */
export function parseLogLevel(value: string | undefined): LogLevel {
  switch (value) {
    case 'crit':
    case 'error':
    case 'warn':
    case 'info':
    case 'debug':
      return value;
    default:
      return 'error';
  }
}

/** One access record: what the response said about the request. */
export interface AccessLogRecord {
  /** The client address, as `getSourceFromSocket` reports it. */
  remoteAddress: string;
  /** The role the request ran as, when it hit the database. */
  role?: string | undefined;
  /** The formatted time, already in `%d/%b/%Y:%T %z`. */
  timestamp: string;
  method: string;
  /** The raw path and query string, exactly as requested. */
  path: string;
  /** The HTTP version the request carried. */
  httpVersion: string;
  status: number;
  /** The bytes of the body; `null` when the response carried none. */
  contentLength: number | null;
  referer: string | null;
  userAgent: string | null;
}

/** Where access lines go; the default writes each one to stdout. */
export type Logger = (line: string) => void;

/**
 * The logger a server gets without `AnygrestOptions.logger`.
 *
 * PostgREST writes the access line to stdout. anygrest sends it to stderr
 * instead: `console.log` on the server is the startup banner, and in Node both
 * go to the same terminal, so stderr keeps a piped/redirected stdout the
 * banner's and — unlike PostgREST over HTTP/2 — `node --test` reads its test
 * stream from stdout, so a per-request line there would corrupt it. A host that
 * wants PostgREST's exact stream passes `process.stdout.write` as `logger`.
 */
export const stderrLogger: Logger = (line) => {
  process.stderr.write(`${line}\n`);
};

/**
 * `shouldLogResponse` (`Logger.hs:53-58`): `crit` logs nothing, `error` only
 * `5xx`, `warn` also `4xx`, and `info`/`debug` every response.
 */
export function shouldLogResponse(level: LogLevel, status: number): boolean {
  switch (level) {
    case 'crit':
      return false;
    case 'error':
      return status >= 500;
    case 'warn':
      return status >= 400;
    default:
      // `info` and `debug` log every response.
      return true;
  }
}

/**
 * One field of the access line with control characters escaped. The path,
 * Referer, User-Agent and (with `trusted-proxy`) the forwarded client address
 * come from the request, so a bare CR/LF would inject a second log line
 * (CWE-117). `\r`/`\n` become `\r`/`\n`, every other C0 control `\xNN`.
 */
function logField(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, (char) => {
    switch (char) {
      case '\r':
        return '\\r';
      case '\n':
        return '\\n';
      case '\t':
        return '\\t';
      default:
        return `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
    }
  });
}

/** `apacheFormat` (`Logger/Apache.hs:16-48`), as one line without the newline. */
export function apacheLogLine(record: AccessLogRecord): string {
  const size = record.contentLength === null ? '-' : String(record.contentLength);
  return (
    `${logField(record.remoteAddress)} - ${logField(record.role ?? '-')} [${record.timestamp}] ` +
    `"${logField(record.method)} ${logField(record.path)} ${logField(record.httpVersion)}" ${record.status} ${size} ` +
    `"${logField(record.referer ?? '')}" "${logField(record.userAgent ?? '')}"`
  );
}

/** `%d/%b/%Y:%T %z` — the Apache time that `defaultTimeLocale` formatting gives. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function apacheTimestamp(now: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  const day = pad(now.getDate());
  const month = MONTHS[now.getMonth()];
  const year = now.getFullYear();
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  // `%z` is `+0900`; `getTimezoneOffset` is minutes *behind* UTC, hence the flip.
  const offset = -now.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
  return `${day}/${month}/${year}:${time} ${zone}`;
}

/**
 * Writes the access line of one response when `level` admits it. The record is
 * built even when the level drops it, which keeps the caller free of the level
 * check and costs only a string when logging is off.
 */
export function logAccess(
  log: Logger,
  level: LogLevel,
  record: AccessLogRecord,
): void {
  if (!shouldLogResponse(level, record.status)) return;
  log(apacheLogLine(record));
}

/**
 * The client address `getSourceFromSocket` (`Logger/Apache.hs:47-48`) renders.
 *
 * `X-Forwarded-For` is only believed when `trustForwardedFor` is set, the way
 * `server-trusted-proxies` lets it choose `X-Real-IP` for `request.headers`.
 * Without it the socket address is used — Node's `IncomingMessage.socket`, which
 * `fromNodeRequest` keeps as `request.raw` — or the fallback, `-` like the
 * Apache log's absent fields.
 */
export function clientAddress(request: Request, trustForwardedFor: boolean, fallback: string): string {
  if (trustForwardedFor) {
    const forwarded = request.headers.get('x-forwarded-for');
    const first = forwarded?.split(',')[0]?.trim();
    if (first) return first;
  }
  // `remoteAddressNormalized` is the IPv4 address an IPv4-mapped IPv6 socket
  // reports, so a local client logs `127.0.0.1` rather than `::ffff:127.0.0.1`.
  const raw = (request as { raw?: { socket?: { remoteAddress?: string; remoteAddressNormalized?: string } } }).raw;
  return raw?.socket?.remoteAddressNormalized ?? raw?.socket?.remoteAddress ?? fallback;
}

/**
 * The HTTP version the request carried (`"1.1"`, `"2.0"`). Node's
 * `IncomingMessage.httpVersion` is the source when the host kept the raw one;
 * otherwise the request itself, or `1.1` as wai's `httpVersion` reports for an
 * HTTP/1 request.
 */
export function httpVersionOf(raw: { httpVersion?: string } | undefined): string {
  const version = raw?.httpVersion;
  return typeof version === 'string' && version !== '' ? version : '1.1';
}
